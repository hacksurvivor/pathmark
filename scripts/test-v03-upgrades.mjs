import assert from "node:assert/strict";
import { createServer } from "node:http";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { loadConfig } from "../dist/config.js";
import { synthesizeWithCommand, SynthesisUnavailableError } from "../dist/chat.js";
import { buildMemorySnapshot } from "../dist/snapshot.js";
import { PathmarkStore } from "../dist/store.js";
import { dreamMemory } from "../dist/dream.js";
import { reviewPending } from "../dist/review.js";

const temp = await mkdtemp(path.join(os.tmpdir(), "pathmark-v03-test-"));

try {
  await testAntigravitySynthesisAndFallback();
  await testDreamAndReviewFailFast();
  await testAntigravityHooksAndSetup();
  await testSnapshotPriorityRanking();
  await testApplyAliasesAndVacuum();
  await testHybridSemanticSearchAndFallback();
  console.log("v0.3 upgrade tests passed");
} finally {
  await rm(temp, { recursive: true, force: true });
}

async function testAntigravitySynthesisAndFallback() {
  const claudeCountFile = path.join(temp, "claude-calls.txt");
  const fakeClaude = path.join(temp, "fake-claude-limit.mjs");
  await writeFile(
    fakeClaude,
    [
      "#!/usr/bin/env node",
      'import { appendFileSync } from "node:fs";',
      `appendFileSync(${JSON.stringify(claudeCountFile)}, "1\\n");`,
      'process.stdout.write(JSON.stringify({ is_error: true, result: "You\\x27ve hit your weekly limit" }));',
      "process.exit(1);",
    ].join("\n"),
    "utf8",
  );
  await chmod(fakeClaude, 0o755);

  const fakeAgy = path.join(temp, "fake-agy.mjs");
  await writeFile(
    fakeAgy,
    [
      "#!/usr/bin/env node",
      'let stdin = "";',
      "for await (const chunk of process.stdin) stdin += String(chunk);",
      'const ok = stdin.includes("fallback-memory-marker");',
      'process.stdout.write(JSON.stringify({ status: "SUCCESS", response: ok ? "agy-ok" : "missing" }));',
    ].join("\n"),
    "utf8",
  );
  await chmod(fakeAgy, 0o755);

  const disabled = new Set();
  const cfg = baseConfig({
    synthesisProvider: "claude",
    synthesisFallbacks: ["antigravity"],
    claudeCommand: fakeClaude,
    antigravityCommand: fakeAgy,
  });

  const first = await synthesizeWithCommand({
    config: cfg,
    question: "Check fallback",
    context: [sampleResult("fallback-memory-marker")],
    disabledProviders: disabled,
  });
  assert.equal(first, "agy-ok");
  assert.equal(disabled.has("claude"), true, "rate-limited primary is marked disabled for the rest of the run");

  // Second call skips claude immediately and goes straight to antigravity.
  const second = await synthesizeWithCommand({
    config: cfg,
    question: "Check second call",
    context: [sampleResult("fallback-memory-marker")],
    disabledProviders: disabled,
  });
  assert.equal(second, "agy-ok");
  const claudeCalls = (await import("node:fs")).readFileSync(claudeCountFile, "utf8").trim().split("\n").length;
  assert.equal(claudeCalls, 1, "disabled provider is not invoked again");

  // When every configured provider hits quota, SynthesisUnavailableError is thrown.
  await assert.rejects(
    () =>
      synthesizeWithCommand({
        config: baseConfig({ synthesisProvider: "claude", claudeCommand: fakeClaude }),
        question: "All dead",
        context: [sampleResult("x")],
      }),
    SynthesisUnavailableError,
  );
}

async function testDreamAndReviewFailFast() {
  const storeDir = path.join(temp, "failfast-store");
  const callsFile = path.join(temp, "failfast-calls.txt");
  const fakeClaude = path.join(temp, "fake-claude-ff.mjs");
  await writeFile(
    fakeClaude,
    [
      "#!/usr/bin/env node",
      'import { appendFileSync } from "node:fs";',
      `appendFileSync(${JSON.stringify(callsFile)}, "1\\n");`,
      'process.stdout.write(JSON.stringify({ is_error: true, result: "You\\x27ve hit your weekly limit" }));',
      "process.exit(1);",
    ].join("\n"),
    "utf8",
  );
  await chmod(fakeClaude, 0o755);

  const cfg = baseConfig({ storeDir, synthesisProvider: "claude", claudeCommand: fakeClaude });
  const store = new PathmarkStore(cfg);
  const now = new Date().toISOString();
  for (const proj of ["project:alpha", "project:beta", "project:gamma"]) {
    await store.add({ kind: "memory", text: `Owner said use ${proj} rule one`, tags: [proj, "role-user", "codex-raw"], source: "t", createdAt: now });
    await store.add({ kind: "memory", text: `Owner said use ${proj} rule two`, tags: [proj, "role-user", "codex-raw"], source: "t", createdAt: now });
  }
  const dreamRes = await dreamMemory(store, cfg, { apply: true });
  assert.equal(dreamRes.projects.length, 1, "dream aborts after the first project hits SynthesisUnavailableError");
  assert.equal((await import("node:fs")).readFileSync(callsFile, "utf8").trim().split("\n").length, 1);

  // Also test reviewPending fail-fast across multiple projects.
  await store.proposeConclusion({ text: "Pending alpha fact", tags: ["project:alpha"], source: "test" });
  await store.proposeConclusion({ text: "Pending beta fact", tags: ["project:beta"], source: "test" });
  const reviewRes = await reviewPending(store, cfg, { apply: true });
  assert.equal(reviewRes.errors.length, 1, "review aborts on first SynthesisUnavailableError");
  assert.equal(reviewRes.undecided, 2, "remaining pending items stay undecided");
}

async function testAntigravityHooksAndSetup() {
  const storeDir = path.join(temp, "agy-hooks");
  const cwd = path.join(temp, "agy-workspace");
  const env = { ...process.env, PATHMARK_STORE_DIR: storeDir, PATHMARK_CODEX_PROACTIVE_RECALL: "0", PATHMARK_CODEX_PROACTIVE_CONSOLIDATION: "0" };

  // Setup command includes antigravity.
  const setupRes = spawnSync(process.execPath, ["dist/index.js", "setup", "antigravity", "--json"], {
    cwd: process.cwd(),
    env,
    encoding: "utf8",
  });
  assert.equal(setupRes.status, 0, setupRes.stderr);
  const setupJson = JSON.parse(setupRes.stdout);
  assert.equal(setupJson.target, "antigravity");
  assert.ok(setupJson.config.mcp_config.mcpServers.pathmark);
  assert.ok(setupJson.config.hooks.pathmark.SessionStart);

  // PreInvocation with invocationNum === 0 captures user input with harness:antigravity.
  const pre0 = runHook("before-agent", {
    conversationId: "conv-agy-1",
    workspacePaths: [cwd],
    lastUserInput: "Keep Antigravity hooks fast and non-blocking.",
    invocationNum: 0,
    hookEventName: "PreInvocation",
  }, env, ["--client=antigravity"]);
  assert.equal(pre0.status, 0, pre0.stderr);
  const pre0Out = JSON.parse(pre0.stdout);
  assert.equal("hookSpecificOutput" in pre0Out, false, "antigravity hook never emits unknown keys");
  assert.equal("suppressOutput" in pre0Out, false);

  // PreInvocation with invocationNum > 0 is a no-op {}.
  const pre2 = runHook("before-agent", {
    conversationId: "conv-agy-1",
    workspacePaths: [cwd],
    lastUserInput: "Should NOT be captured on follow-up tool invocation.",
    invocationNum: 2,
    hookEventName: "PreInvocation",
  }, env, ["--client=antigravity"]);
  assert.equal(pre2.status, 0, pre2.stderr);
  assert.deepEqual(JSON.parse(pre2.stdout), {});

  // Stop hook extracts assistant reply from Antigravity PLANNER_RESPONSE transcript.
  const transcriptPath = path.join(temp, "agy-transcript.jsonl");
  await writeFile(
    transcriptPath,
    [
      JSON.stringify({ step_index: 0, source: "USER_EXPLICIT", type: "USER_INPUT", content: "hi" }),
      JSON.stringify({ step_index: 1, source: "MODEL", type: "PLANNER_RESPONSE", content: "Antigravity final assistant reply." }),
    ].join("\n") + "\n",
    "utf8",
  );
  const stop = runHook("after-agent", {
    conversationId: "conv-agy-1",
    cwd,
    transcriptPath,
    hookEventName: "Stop",
  }, env, ["--client=antigravity"]);
  assert.equal(stop.status, 0, stop.stderr);
  assert.deepEqual(JSON.parse(stop.stdout), {});

  const store = new PathmarkStore(baseConfig({ storeDir }));
  const all = await store.all();
  assert.equal(all.some((r) => r.text.includes("Keep Antigravity hooks fast") && r.tags.includes("harness:antigravity")), true);
  assert.equal(all.some((r) => r.text.includes("Should NOT be captured")), false);
  assert.equal(all.some((r) => r.text.includes("Antigravity final assistant reply") && r.tags.includes("role-assistant") && r.tags.includes("harness:antigravity")), true);

  // Add an approved conclusion for this project and verify SessionStart emits strict injectSteps protojson.
  const projTag = all[0].tags.find((t) => t.startsWith("project:"));
  await store.add({
    kind: "conclusion",
    text: "Antigravity always uses strict protojson injectSteps.",
    tags: [projTag, "decision"],
    source: "test",
    approval: { status: "approved", proposedAt: "2026-12-09T00:00:00.000Z", decidedAt: "2026-12-09T00:00:00.000Z" },
  });
  const start = runHook("session-start", { conversationId: "conv-agy-2", cwd, hookEventName: "SessionStart" }, env, ["--client=antigravity"]);
  assert.equal(start.status, 0, start.stderr);
  const startOut = JSON.parse(start.stdout);
  assert.equal(Array.isArray(startOut.injectSteps), true);
  assert.equal(startOut.injectSteps[0].systemMessage.systemMessage.includes("Antigravity always uses strict protojson"), true);
}

async function testSnapshotPriorityRanking() {
  const storeDir = path.join(temp, "snap-priority");
  const store = new PathmarkStore(baseConfig({ storeDir }));
  const approved = { status: "approved", proposedAt: "2026-12-01T00:00:00.000Z", decidedAt: "2026-12-01T00:00:00.000Z" };

  // Older pinned and decision facts must beat newer low-priority history notes under a tight budget.
  await store.add({
    kind: "conclusion",
    text: "PINNED_CORE_RULE: never merge without running validate.sh",
    tags: ["project:demo", "pinned"],
    source: "test",
    createdAt: "2026-11-01T00:00:00.000Z",
    updatedAt: "2026-11-01T00:00:00.000Z",
    approval: approved,
  });
  await store.add({
    kind: "conclusion",
    text: "DECISION_CORE: production runs on port 3100 behind Tailscale",
    tags: ["project:demo", "decision"],
    source: "test",
    createdAt: "2026-11-02T00:00:00.000Z",
    updatedAt: "2026-11-02T00:00:00.000Z",
    approval: approved,
  });
  for (let i = 0; i < 10; i += 1) {
    await store.add({
      kind: "conclusion",
      text: `HISTORY_NOISE_${i}: ${"routine log note ".repeat(12)}`,
      tags: ["project:demo", "section:history"],
      source: "test",
      createdAt: `2026-12-09T00:0${i}:00.000Z`,
      updatedAt: `2026-12-09T00:0${i}:00.000Z`,
      approval: approved,
    });
  }

  const snap = await buildMemorySnapshot(store, { scopeTags: ["project:demo"], charLimit: 600 });
  assert.equal(snap.context.includes("PINNED_CORE_RULE"), true, "pinned fact beats newer history");
  assert.equal(snap.context.includes("DECISION_CORE"), true, "decision fact beats newer history");
  assert.equal(snap.records[0].text.includes("PINNED_CORE_RULE"), true, "pinned ranks first");
  assert.equal(snap.records[1].text.includes("DECISION_CORE"), true, "decision ranks second");
}

async function testApplyAliasesAndVacuum() {
  const storeDir = path.join(temp, "aliases-vacuum");
  const cfg = baseConfig({ storeDir });
  const store = new PathmarkStore(cfg);
  await store.ensureReady();
  await writeFile(path.join(storeDir, "project-aliases.json"), JSON.stringify({ "co-ode": "co-od", "call-center": "grafit-call-center" }));

  const r1 = await store.add({ kind: "memory", text: "Legacy co-ode record", tags: ["project:co-ode", "role-user"], source: "t" });
  await store.add({ kind: "memory", text: "Already canonical record", tags: ["project:co-od", "role-user"], source: "t" });
  const preview = await store.applyAliases({ dryRun: true });
  assert.equal(preview.applied, false);
  assert.equal(preview.updatedRecords, 1);

  const applied = await store.applyAliases({ dryRun: false });
  assert.equal(applied.applied, true);
  assert.equal(applied.updatedRecords, 1);
  assert.equal(applied.byAlias["co-ode->co-od"], 1);
  const reloaded = await store.get(r1.id);
  assert.equal(reloaded?.tags.includes("project:co-od"), true);
  assert.equal(reloaded?.tags.includes("project:co-ode"), false);

  const vac = await store.compact({ dryRun: false, vacuum: true });
  assert.equal(vac.vacuumed, true);
}

async function testHybridSemanticSearchAndFallback() {
  const storeDir = path.join(temp, "hybrid-embed");
  // Deterministic mock embeddings: quota/лимиты -> [1, 0, 0], simulator/симулятор -> [0, 1, 0], other -> [0, 0, 1]
  const vecFor = (text) => {
    const lower = text.toLowerCase();
    if (lower.includes("quota") || lower.includes("limit") || lower.includes("лимит") || lower.includes("квот")) return [1, 0, 0];
    if (lower.includes("simulator") || lower.includes("симулятор")) return [0, 1, 0];
    return [0, 0, 1];
  };

  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += String(chunk);
    const parsed = JSON.parse(body);
    const inputs = Array.isArray(parsed.input) ? parsed.input : [parsed.input];
    res.writeHead(200, { "content-type": "application/json" });
    res.end(
      JSON.stringify({
        data: inputs.map((text, index) => ({ index, embedding: vecFor(text) })),
      }),
    );
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();

  const cfg = baseConfig({
    storeDir,
    embeddingProvider: "openai-compatible",
    embeddingUrl: `http://127.0.0.1:${port}/v1`,
    embeddingModel: "test-multilingual-e5",
    embeddingTimeoutMs: 2_000,
  });
  const store = new PathmarkStore(cfg);
  const approved = { status: "approved", proposedAt: "2026-12-01T00:00:00.000Z", decidedAt: "2026-12-01T00:00:00.000Z" };
  const quotaRec = await store.add({
    kind: "conclusion",
    text: "Claude weekly quota resets Saturday morning",
    tags: ["project:fleet", "decision"],
    source: "test",
    approval: approved,
  });
  await store.add({
    kind: "conclusion",
    text: "Shut down booted iOS simulator after tests finish",
    tags: ["project:fleet", "decision"],
    source: "test",
    approval: approved,
  });
  // Pending conclusion must NOT be embedded or returned.
  await store.proposeConclusion({
    text: "Pending unapproved quota note",
    tags: ["project:fleet"],
    source: "test",
  });

  const synced = await store.syncEmbeddings({ limit: 50 });
  assert.equal(synced.embedded, 2, "only live recallable records are embedded (pending excluded)");
  assert.equal(synced.remaining, 0);

  // Cross-lingual query (Russian -> English) with zero shared lexical tokens!
  const crossResults = await store.search({ query: "когда сброс лимита квот", tags: ["project:fleet"] });
  assert.equal(crossResults.length, 1);
  assert.equal(crossResults[0].record.id, quotaRec.id);
  assert.equal(crossResults[0].retrieval, "hybrid");

  // Shut down embedding server and verify lexical search degrades gracefully with no error!
  await new Promise((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
  const fallbackResults = await store.search({ query: "weekly quota resets", tags: ["project:fleet"] });
  assert.equal(fallbackResults.length, 1);
  assert.equal(fallbackResults[0].record.id, quotaRec.id);
  assert.equal(fallbackResults[0].retrieval, "lexical");
}

function runHook(event, input, env, args = []) {
  return spawnSync(process.execPath, ["dist/index.js", "hook", event, ...args], {
    cwd: process.cwd(),
    env,
    input: JSON.stringify(input),
    encoding: "utf8",
  });
}

function sampleResult(text) {
  return {
    record: {
      id: "mem-1",
      kind: "memory",
      text,
      tags: ["test"],
      source: "test",
      createdAt: "2026-12-09T00:00:00.000Z",
      updatedAt: "2026-12-09T00:00:00.000Z",
    },
    score: 1,
    matchedTerms: ["test"],
  };
}

function baseConfig(overrides = {}) {
  const prev = process.env.PATHMARK_STORE_DIR;
  if (overrides.storeDir) process.env.PATHMARK_STORE_DIR = overrides.storeDir;
  const cfg = loadConfig();
  if (prev === undefined) delete process.env.PATHMARK_STORE_DIR;
  else process.env.PATHMARK_STORE_DIR = prev;
  return { ...cfg, ...overrides };
}
