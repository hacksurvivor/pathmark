import assert from "node:assert/strict";
import { createServer } from "node:http";
import { appendFile, chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { loadConfig } from "../dist/config.js";
import { synthesizeWithCommand, SynthesisUnavailableError } from "../dist/chat.js";
import { embedTexts } from "../dist/embeddings.js";
import { answerMemory } from "../dist/memory-query.js";
import { selectRelevantResultsByIntent } from "../dist/relevance.js";
import { buildMemorySnapshot } from "../dist/snapshot.js";
import { PathmarkStore } from "../dist/store.js";
import { dreamMemory } from "../dist/dream.js";
import { reviewPending } from "../dist/review.js";

const temp = await mkdtemp(path.join(os.tmpdir(), "pathmark-v03-test-"));

try {
  await testAntigravitySynthesisIsolationAndFallback();
  await testEpipeDoesNotCrashSynthesisOrEmbedder();
  await testDreamAndReviewFailFast();
  await testDreamDedupePreservesVerifiedOwnerEvidence();
  await testAntigravityHooksAndSetup();
  await testSnapshotPrioritySurvivesLargeHistory();
  await testApplyAliasesPreservesMalformedLinesAndVacuums();
  await testHybridSemanticSearchRecallNamespacesAndInvalidation();
  console.log("v0.3 upgrade tests passed");
} finally {
  await rm(temp, { recursive: true, force: true });
}

async function testAntigravitySynthesisIsolationAndFallback() {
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

  // Source home with hooks.json + mcp_config.json + auth token; isolated run must NOT inherit hooks/mcp.
  const sourceHome = path.join(temp, "user-home");
  await mkdir(path.join(sourceHome, ".gemini", "config"), { recursive: true });
  await mkdir(path.join(sourceHome, ".gemini", "antigravity-cli"), { recursive: true });
  await writeFile(path.join(sourceHome, ".gemini", "config", "hooks.json"), '{"pathmark":{}}');
  await writeFile(path.join(sourceHome, ".gemini", "config", "mcp_config.json"), '{"mcpServers":{}}');
  await writeFile(path.join(sourceHome, ".gemini", "antigravity-cli", "antigravity-oauth-token"), "token-placeholder");

  const agyCapture = path.join(temp, "agy-capture.json");
  const fakeAgy = path.join(temp, "fake-agy.mjs");
  await writeFile(
    fakeAgy,
    [
      "#!/usr/bin/env node",
      'import { existsSync, writeFileSync } from "node:fs";',
      'import path from "node:path";',
      'let stdin = "";',
      "for await (const chunk of process.stdin) stdin += String(chunk);",
      `writeFileSync(${JSON.stringify(agyCapture)}, JSON.stringify({`,
      "  argv: process.argv.slice(2),",
      "  home: process.env.HOME,",
      '  hasHooks: existsSync(path.join(process.env.HOME, ".gemini", "config", "hooks.json")),',
      '  hasMcp: existsSync(path.join(process.env.HOME, ".gemini", "config", "mcp_config.json")),',
      '  hasToken: existsSync(path.join(process.env.HOME, ".gemini", "antigravity-cli", "antigravity-oauth-token")),',
      "}));",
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
    antigravityHome: sourceHome,
  });

  const first = await synthesizeWithCommand({
    config: cfg,
    question: "Check fallback",
    context: [sampleResult("fallback-memory-marker")],
    disabledProviders: disabled,
  });
  assert.equal(first, "agy-ok");
  assert.equal(disabled.has("claude"), true, "rate-limited primary is marked disabled for the rest of the run");

  const captured = JSON.parse(await readFile(agyCapture, "utf8"));
  assert.notEqual(captured.home, sourceHome, "antigravity synthesis runs in an isolated temp HOME");
  assert.equal(captured.hasHooks, false, "user hooks.json is never mounted in synthesis HOME");
  assert.equal(captured.hasMcp, false, "user mcp_config.json is never mounted in synthesis HOME");
  assert.equal(captured.hasToken, true, "oauth token is linked into isolated HOME");
  assert.equal(captured.argv.includes("--sandbox"), true);
  const settingsIdx = captured.argv.indexOf("--settings");
  assert.ok(settingsIdx >= 0);
  const settings = JSON.parse(captured.argv[settingsIdx + 1]);
  assert.equal(settings.toolPermission, "strict");
  assert.deepEqual(settings.permissions.deny, [
    "command(*)",
    "read_file(*)",
    "write_file(*)",
    "read_url(*)",
    "execute_url(*)",
    "mcp(*)",
  ]);

  // Second call skips claude immediately and goes straight to antigravity.
  const second = await synthesizeWithCommand({
    config: cfg,
    question: "Check second call",
    context: [sampleResult("fallback-memory-marker")],
    disabledProviders: disabled,
  });
  assert.equal(second, "agy-ok");
  const claudeCalls = (await readFile(claudeCountFile, "utf8")).trim().split("\n").length;
  assert.equal(claudeCalls, 1, "disabled provider is not invoked again");

  // Real auth error ("authentication required") disables provider; empty reply advances to next fallback.
  const fakeAuthErr = path.join(temp, "fake-auth-err.mjs");
  await writeFile(fakeAuthErr, '#!/usr/bin/env node\nprocess.stderr.write("authentication required");\nprocess.exit(1);\n');
  await chmod(fakeAuthErr, 0o755);

  const fakeEmpty = path.join(temp, "fake-empty.mjs");
  await writeFile(fakeEmpty, '#!/usr/bin/env node\nprocess.stdout.write(JSON.stringify({ is_error: false, result: "   " }));\n');
  await chmod(fakeEmpty, 0o755);

  const authDisabled = new Set();
  const afterAuthAndEmpty = await synthesizeWithCommand({
    config: baseConfig({
      synthesisProvider: "antigravity",
      synthesisFallbacks: ["claude", "command"],
      antigravityCommand: fakeAuthErr,
      claudeCommand: fakeEmpty,
      chatCommand: `${JSON.stringify(process.execPath)} -e 'process.stdout.write("cmd-fallback-ok")'`,
    }),
    question: "Advance past auth error and blank reply",
    context: [sampleResult("x")],
    disabledProviders: authDisabled,
  });
  assert.equal(afterAuthAndEmpty, "cmd-fallback-ok");
  assert.equal(authDisabled.has("antigravity"), true, "'authentication required' marks provider unavailable");

  // When every configured provider hits quota/auth, SynthesisUnavailableError is thrown.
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

async function testEpipeDoesNotCrashSynthesisOrEmbedder() {
  const earlyExit = path.join(temp, "early-exit.mjs");
  await writeFile(earlyExit, '#!/usr/bin/env node\nprocess.stderr.write("authentication required\\n");\nprocess.exit(1);\n');
  await chmod(earlyExit, 0o755);

  const okFallback = path.join(temp, "ok-fallback.mjs");
  await writeFile(okFallback, '#!/usr/bin/env node\nprocess.stdin.resume();\nprocess.stdout.write("survived-epipe");\n');
  await chmod(okFallback, 0o755);

  // Large 512 KB prompt forces EPIPE if child exits before reading stdin.
  const hugeText = "A".repeat(512 * 1024);
  const answer = await synthesizeWithCommand({
    config: baseConfig({
      synthesisProvider: "antigravity",
      synthesisFallbacks: ["command"],
      antigravityCommand: earlyExit,
      chatCommand: okFallback,
    }),
    question: "Survive EPIPE",
    context: [sampleResult(hugeText)],
  });
  assert.equal(answer, "survived-epipe");

  await assert.rejects(
    () =>
      embedTexts(
        baseConfig({ embeddingProvider: "command", embeddingCommand: earlyExit }),
        [hugeText],
        { purpose: "document", timeoutMs: 3_000 },
      ),
    /exited with 1/,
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
  assert.equal((await readFile(callsFile, "utf8")).trim().split("\n").length, 1);

  await store.proposeConclusion({ text: "Pending alpha fact", tags: ["project:alpha"], source: "test" });
  await store.proposeConclusion({ text: "Pending beta fact", tags: ["project:beta"], source: "test" });
  const reviewRes = await reviewPending(store, cfg, { apply: true });
  assert.equal(reviewRes.errors.length, 1, "review aborts on first SynthesisUnavailableError");
  assert.equal(reviewRes.undecided, 2, "remaining pending items stay undecided");
}

async function testDreamDedupePreservesVerifiedOwnerEvidence() {
  const storeDir = path.join(temp, "dream-dedupe-promote");
  const now = new Date().toISOString();
  const store = new PathmarkStore(baseConfig({ storeDir }));
  const { record: pendingUncited } = await store.proposeConclusion({
    text: "Always deploy Pathmark via squash PRs.",
    tags: ["project:delta", "decision"],
    source: "old-run",
  });
  const ev1 = await store.add({
    kind: "memory",
    text: "Always deploy Pathmark via squash PRs.",
    tags: ["project:delta", "role-user", "codex-raw"],
    source: "hook",
    createdAt: now,
  });
  const ev2 = await store.add({
    kind: "memory",
    text: "Yes, squash PRs only for Pathmark.",
    tags: ["project:delta", "role-user", "codex-raw"],
    source: "hook",
    createdAt: now,
  });

  const fakeSynth = path.join(temp, "fake-dream-promote.mjs");
  await writeFile(
    fakeSynth,
    [
      "#!/usr/bin/env node",
      'let stdin = "";',
      "for await (const chunk of process.stdin) stdin += String(chunk);",
      'if (stdin.includes("Verification task.")) {',
      '  process.stdout.write(JSON.stringify({ supported: true }));',
      "} else {",
      `  process.stdout.write(JSON.stringify({ conclusions: [{ text: "Always deploy Pathmark via squash PRs.", tags: ["decision"], evidenceIds: [${JSON.stringify(ev1.id)}, ${JSON.stringify(ev2.id)}], confidence: 0.95 }] }));`,
      "}",
    ].join("\n"),
    "utf8",
  );
  await chmod(fakeSynth, 0o755);

  const cfg = baseConfig({ storeDir, synthesisProvider: "command", chatCommand: fakeSynth });
  const res = await dreamMemory(store, cfg, { apply: true, autoApprove: true });
  assert.equal(res.projects[0].changes[0].action, "approved", "verified owner evidence promotes identical pending conclusion");
  const approved = await store.listConclusions({ status: "approved", tags: ["project:delta"] });
  assert.equal(approved.length, 1);
  assert.equal(approved[0].evidenceIds?.includes(ev1.id), true, "new verified evidence citation is preserved");
  assert.ok(await store.get(pendingUncited.id), "existing pending proposal is never retired by dream");

  // Also verify when a pending replacement matches a verified candidate, the original approved fact is retired
  // (no contradictory approved facts coexist), while the pending proposal stays untouched.
  const orig = await store.add({
    kind: "conclusion",
    text: "Use port 3000 for delta.",
    tags: ["project:delta2", "decision"],
    source: "seed",
    approval: { status: "approved", proposedAt: now, decidedAt: now },
  });
  const pendingReplace = (
    await store.proposeConclusion({
      text: "Use port 4000 for delta.",
      tags: ["project:delta2", "decision"],
      source: "old-dream",
      supersedes: orig.id,
    })
  ).record;
  // Add a standalone pending duplicate with identical text BEFORE/AFTER to prove it never hides the replacement target.
  await store.proposeConclusion({
    text: "Use port 4000 for delta.",
    tags: ["project:delta2", "decision", "extra-tag"],
    source: "standalone-dup",
  });
  const evPort1 = await store.add({
    kind: "memory",
    text: "We switched delta to port 4000.",
    tags: ["project:delta2", "role-user", "codex-raw"],
    source: "hook",
    createdAt: now,
  });
  const evPort2 = await store.add({
    kind: "memory",
    text: "Confirmed, delta runs on port 4000 now.",
    tags: ["project:delta2", "role-user", "codex-raw"],
    source: "hook",
    createdAt: now,
  });
  const fakeReplace = path.join(temp, "fake-dream-replace.mjs");
  await writeFile(
    fakeReplace,
    [
      "#!/usr/bin/env node",
      'let stdin = "";',
      "for await (const chunk of process.stdin) stdin += String(chunk);",
      'if (stdin.includes("Verification task.")) {',
      '  process.stdout.write(JSON.stringify({ supported: true }));',
      "} else {",
      `  process.stdout.write(JSON.stringify({ conclusions: [{ text: "Use port 4000 for delta.", tags: ["decision"], evidenceIds: [${JSON.stringify(evPort1.id)}, ${JSON.stringify(evPort2.id)}], confidence: 0.95 }] }));`,
      "}",
    ].join("\n"),
    "utf8",
  );
  await chmod(fakeReplace, 0o755);
  const repRes = await dreamMemory(store, baseConfig({ storeDir, synthesisProvider: "command", chatCommand: fakeReplace }), {
    apply: true,
    autoApprove: true,
    projects: ["delta2"],
  });
  assert.equal(repRes.projects[0].changes[0].action, "superseded");
  const liveDelta2 = await store.listConclusions({ status: "approved", tags: ["project:delta2"] });
  assert.equal(liveDelta2.length, 1, "original approved fact is retired so no contradictory approved facts coexist");
  assert.equal(liveDelta2[0].text, "Use port 4000 for delta.");
  assert.equal(await store.get(orig.id), undefined, "original contradictory fact is tombstoned");
  assert.ok(await store.get(pendingReplace.id), "pending replacement itself is never retired by dream");
}

async function testAntigravityHooksAndSetup() {
  const storeDir = path.join(temp, "agy-hooks");
  const cwd = path.join(temp, "agy-workspace");
  const env = { ...process.env, PATHMARK_STORE_DIR: storeDir, PATHMARK_CODEX_PROACTIVE_RECALL: "0", PATHMARK_CODEX_PROACTIVE_CONSOLIDATION: "0" };

  const setupRes = spawnSync(process.execPath, ["dist/index.js", "setup", "antigravity", "--json"], {
    cwd: process.cwd(),
    env,
    encoding: "utf8",
  });
  assert.equal(setupRes.status, 0, setupRes.stderr);
  const setupJson = JSON.parse(setupRes.stdout);
  assert.equal(setupJson.target, "antigravity");
  assert.ok(setupJson.config.mcp_config.mcpServers.pathmark);
  assert.equal(
    setupJson.config.hooks.pathmark.SessionStart[0].command.includes(storeDir),
    true,
    "setup antigravity passes configured PATHMARK_STORE_DIR to hook commands too",
  );
  // Literal $HOME in store dir must be single-quoted so the shell does not expand it.
  const dollarRes = spawnSync(process.execPath, ["dist/index.js", "setup", "antigravity", "--json"], {
    cwd: process.cwd(),
    env: { ...env, PATHMARK_STORE_DIR: "/tmp/$HOME/literal-store" },
    encoding: "utf8",
  });
  assert.equal(dollarRes.status, 0, dollarRes.stderr);
  const dollarCmd = JSON.parse(dollarRes.stdout).config.hooks.pathmark.SessionStart[0].command;
  assert.equal(dollarCmd.includes("'/tmp/$HOME/literal-store'"), true, "paths containing $ are single-quoted literally");

  const pre0 = runHook("before-agent", {
    conversationId: "conv-agy-1",
    workspacePaths: [cwd],
    lastUserInput: "Keep Antigravity hooks fast and non-blocking.",
    invocationNum: 0,
    hookEventName: "PreInvocation",
  }, env, ["--client=antigravity"]);
  assert.equal(pre0.status, 0, pre0.stderr);
  const pre0Out = JSON.parse(pre0.stdout);
  assert.equal("hookSpecificOutput" in pre0Out, false);
  assert.equal("suppressOutput" in pre0Out, false);

  const pre2 = runHook("before-agent", {
    conversationId: "conv-agy-1",
    workspacePaths: [cwd],
    lastUserInput: "Should NOT be captured on follow-up tool invocation.",
    invocationNum: 2,
    hookEventName: "PreInvocation",
  }, env, ["--client=antigravity"]);
  assert.equal(pre2.status, 0, pre2.stderr);
  assert.deepEqual(JSON.parse(pre2.stdout), {});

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

async function testSnapshotPrioritySurvivesLargeHistory() {
  const storeDir = path.join(temp, "snap-priority");
  const store = new PathmarkStore(baseConfig({ storeDir }));
  const approved = { status: "approved", proposedAt: "2026-12-01T00:00:00.000Z", decidedAt: "2026-12-01T00:00:00.000Z" };

  await store.add({
    kind: "conclusion",
    text: "PINNED_CORE_RULE: never merge without running validate.sh",
    tags: ["project:demo", "pinned"],
    source: "test",
    createdAt: "2026-10-01T00:00:00.000Z",
    updatedAt: "2026-10-01T00:00:00.000Z",
    approval: approved,
  });
  await store.add({
    kind: "conclusion",
    text: "DECISION_CORE: production runs on port 3100 behind Tailscale",
    tags: ["project:demo", "decision"],
    source: "test",
    createdAt: "2026-10-02T00:00:00.000Z",
    updatedAt: "2026-10-02T00:00:00.000Z",
    approval: approved,
  });
  await store.add({
    kind: "conclusion",
    text: "USER_PREF_KEEP: always reply concisely",
    tags: ["user-profile"],
    source: "test",
    createdAt: "2026-10-03T00:00:00.000Z",
    updatedAt: "2026-10-03T00:00:00.000Z",
    approval: approved,
  });
  await store.add({
    kind: "conclusion",
    text: "AGENT_UNSCOPED_KEEP: verify build before reporting done",
    tags: ["decision"],
    source: "test",
    createdAt: "2026-10-04T00:00:00.000Z",
    updatedAt: "2026-10-04T00:00:00.000Z",
    approval: approved,
  });
  // Insert 220 newer routine conclusions in project:demo + 220 high-priority decisions in an unrelated project.
  const bulk = [];
  for (let i = 0; i < 220; i += 1) {
    const ts = new Date(Date.parse("2026-12-01T00:00:00.000Z") + i * 60_000).toISOString();
    bulk.push({
      kind: "conclusion",
      text: `HISTORY_NOISE_${i}: routine note entry`,
      tags: ["project:demo", "section:history"],
      source: "test",
      createdAt: ts,
      updatedAt: ts,
      approval: approved,
    });
    bulk.push({
      kind: "conclusion",
      text: `OTHER_PROJECT_DECISION_${i}: unrelated high priority`,
      tags: ["project:other", "decision"],
      source: "test",
      createdAt: ts,
      updatedAt: ts,
      approval: approved,
    });
  }
  await store.addRecords(bulk);

  const snap = await buildMemorySnapshot(store, { scopeTags: ["project:demo"], charLimit: 800 });
  assert.equal(snap.context.includes("USER_PREF_KEEP"), true, "unrelated project decisions never crowd out USER section");
  assert.equal(snap.context.includes("PINNED_CORE_RULE"), true, "pinned fact survives >200 newer routine facts");
  assert.equal(snap.context.includes("DECISION_CORE"), true, "decision fact survives >200 newer routine facts");
  const projOnly = snap.records.filter((r) => r.tags.includes("project:demo"));
  assert.equal(projOnly[0].text.includes("PINNED_CORE_RULE"), true, "pinned ranks first in PROJECT section");
  assert.equal(projOnly[1].text.includes("DECISION_CORE"), true, "decision ranks second in PROJECT section");

  // Add 205 short user-profile records (no project tag) and verify AGENT unscoped SQL excludes USER tags before LIMIT.
  const userBulk = [];
  for (let i = 0; i < 205; i += 1) {
    const ts = new Date(Date.parse("2026-12-05T00:00:00.000Z") + i * 60_000).toISOString();
    userBulk.push({
      id: `u${i}`,
      kind: "conclusion",
      text: `U${i}`,
      tags: ["user-profile", "decision"],
      source: "test",
      createdAt: ts,
      updatedAt: ts,
      approval: approved,
    });
  }
  await store.addRecords(userBulk);
  const agentSnap = await buildMemorySnapshot(store, { scopeTags: [], charLimit: 12_000 });
  assert.equal(agentSnap.context.includes("AGENT_UNSCOPED_KEEP"), true, "unscoped AGENT fact is not crowded out by 205 USER-tagged records");
}

async function testApplyAliasesPreservesMalformedLinesAndVacuums() {
  const storeDir = path.join(temp, "aliases-vacuum");
  const cfg = baseConfig({ storeDir });
  const store = new PathmarkStore(cfg);
  await store.ensureReady();
  await writeFile(path.join(storeDir, "project-aliases.json"), JSON.stringify({ "co-ode": "co-od", "call-center": "grafit-call-center" }));

  const r1 = await store.add({ kind: "memory", text: "Legacy co-ode record", tags: ["project:co-ode", "role-user"], source: "t" });
  await store.add({ kind: "memory", text: "Already canonical record", tags: ["project:co-od", "role-user"], source: "t" });
  // Append an unrelated malformed line that must NOT be dropped by applyAliases.
  await appendFile(cfg.memoryFile, "{not-valid-json-preserve-me\n", "utf8");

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
  const rawAfter = await readFile(cfg.memoryFile, "utf8");
  assert.equal(rawAfter.includes("{not-valid-json-preserve-me"), true, "applyAliases preserves unrelated malformed lines");

  const vac = await store.compact({ dryRun: false, vacuum: true });
  assert.equal(vac.vacuumed, true);
}

async function testHybridSemanticSearchRecallNamespacesAndInvalidation() {
  const storeDir = path.join(temp, "hybrid-embed");
  const seenBatches = [];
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
    seenBatches.push(inputs);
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
  const simRec = await store.add({
    kind: "conclusion",
    text: "Shut down booted iOS simulator after tests finish",
    tags: ["project:fleet", "decision"],
    source: "test",
    approval: approved,
  });
  await store.add({
    kind: "conclusion",
    text: "Client Alpha secret quota schedule",
    tags: ["project:fleet", "namespace:client-a", "decision"],
    source: "test",
    approval: approved,
  });
  await store.add({
    kind: "conclusion",
    text: "Client Beta secret quota schedule",
    tags: ["project:fleet", "namespace:client-b", "decision"],
    source: "test",
    approval: approved,
  });
  await store.proposeConclusion({ text: "Pending unapproved quota note", tags: ["project:fleet"], source: "test" });

  // Ambiguous multi-namespace record must NOT consume the limit slot or stall eligible records behind it.
  await store.add({
    kind: "conclusion",
    text: "Ambiguous dual-namespace high-priority record",
    tags: ["project:fleet", "namespace:client-a", "namespace:client-b", "decision"],
    source: "test",
    approval: approved,
  });
  const alphaEligible = await store.add({
    kind: "conclusion",
    text: "Client Alpha eligible quota schedule",
    tags: ["project:fleet", "namespace:client-a"],
    source: "test",
    approval: approved,
  });
  // Inherited-scope conclusion (no project:fleet tag directly, inherits project:fleet from evidence).
  const scopedEv = await store.add({
    kind: "memory",
    text: "fleet evidence note",
    tags: ["project:fleet", "role-user"],
    source: "test",
  });
  const inheritedConc = await store.add({
    kind: "conclusion",
    text: "Shut down booted iOS simulator immediately after verification",
    tags: ["decision"],
    evidenceIds: [scopedEv.id],
    source: "test",
    approval: approved,
  });
  // Add 60 equally relevant simulator conclusions in another project to prove effective-scope filtering happens before limit.
  const otherSimBulk = [];
  for (let i = 0; i < 60; i += 1) {
    otherSimBulk.push({
      kind: "conclusion",
      text: `Other project simulator rule #${i}: shut down simulator`,
      tags: ["project:other", "decision"],
      source: "test",
      approval: approved,
    });
  }
  await store.addRecords(otherSimBulk);

  // Default embed only embeds unnamespaced records (never sends client-a or client-b).
  const defaultSynced = await store.syncEmbeddings({ limit: 200 });
  assert.equal(defaultSynced.embedded, 64);
  assert.equal(seenBatches.flat().some((t) => t.includes("Client Alpha") || t.includes("Client Beta")), false);

  // Ambiguous record must not stall --namespace=client-a --limit=1.
  const alphaOne = await store.syncEmbeddings({ namespace: "client-a", limit: 1 });
  assert.equal(alphaOne.embedded, 1, "ambiguous multi-namespace row does not consume the limit slot");
  assert.equal(alphaOne.remaining, 1, "remaining excludes ambiguous records");
  const alphaTwo = await store.syncEmbeddings({ namespace: "client-a", limit: 1 });
  assert.equal(alphaTwo.embedded, 1);
  assert.equal(alphaTwo.remaining, 0);
  assert.ok(alphaEligible.id);

  // --all-namespaces groups by namespace so client-a and client-b are never in the same batch.
  seenBatches.length = 0;
  const allSynced = await store.syncEmbeddings({ limit: 50, allNamespaces: true });
  assert.equal(allSynced.embedded, 1);
  assert.equal(allSynced.remaining, 0, "ambiguous record is never counted as remaining");

  // Remote non-loopback endpoint refuses --all-namespaces without explicit opt-in.
  const remoteStore = new PathmarkStore(
    baseConfig({ storeDir, embeddingProvider: "openai-compatible", embeddingUrl: "https://api.example.com/v1", embeddingModel: "m" }),
  );
  await assert.rejects(() => remoteStore.syncEmbeddings({ allNamespaces: true }), /non-loopback/);

  // Cross-lingual Russian -> English survives BOTH store.search AND relevance / answerMemory (including inherited scope
  // behind 60 equally relevant records in another project)!
  const crossResults = await store.search({ query: "когда сброс лимита квот", tags: ["project:fleet"] });
  assert.equal(crossResults.some((r) => r.record.id === quotaRec.id && r.retrieval === "hybrid" && r.semanticScore >= 0.9), true);
  const filtered = selectRelevantResultsByIntent(crossResults, "когда сброс лимита квот", 5);
  assert.equal(filtered.some((r) => r.record.id === quotaRec.id), true, "relevance filter preserves strong semantic hits");
  const answered = await answerMemory(store, cfg, "когда сброс лимита квот", { tags: ["project:fleet"] });
  assert.equal(
    answered.records.some((r) => r.id === quotaRec.id),
    true,
    "answerMemory returns cross-lingual semantic conclusion",
  );
  const inheritedAnswer = await answerMemory(store, cfg, "выключать симулятор после проверки", { tags: ["project:fleet"] });
  assert.equal(
    inheritedAnswer.records.some((r) => r.id === inheritedConc.id),
    true,
    "answerMemory preserves inherited-scope cross-lingual semantic matches behind 60 unrelated project hits",
  );

  // Reranker must never receive records from a foreign namespace during namespace-scoped recall.
  const rerankLog = path.join(temp, "rerank-seen.json");
  const fakeRerank = path.join(temp, "fake-rerank.mjs");
  await writeFile(
    fakeRerank,
    [
      "#!/usr/bin/env node",
      'import { writeFileSync } from "node:fs";',
      'let stdin = "";',
      "for await (const chunk of process.stdin) stdin += String(chunk);",
      "const payload = JSON.parse(stdin);",
      `writeFileSync(${JSON.stringify(rerankLog)}, JSON.stringify(payload.candidates.map((c) => ({ text: c.text, tags: c.tags }))));`,
      "process.stdout.write(JSON.stringify({ ids: payload.candidates.map((c) => c.id) }));",
    ].join("\n"),
    "utf8",
  );
  await chmod(fakeRerank, 0o755);
  const rerankCfg = { ...cfg, rerankCommand: fakeRerank };
  const rerankStore = new PathmarkStore(rerankCfg);
  await answerMemory(rerankStore, rerankCfg, "quota schedule", { tags: ["namespace:client-a"] });
  const rerankSeen = JSON.parse(await readFile(rerankLog, "utf8"));
  assert.equal(rerankSeen.some((c) => c.text.includes("Client Beta")), false, "reranker never receives foreign namespace records");

  // Editing a conclusion invalidates its stale vector immediately (even without re-embedding).
  await store.update(quotaRec.id, { text: "Completely unrelated gardening note" });
  const afterEdit = await store.search({ query: "когда сброс лимита квот", tags: ["project:fleet"] });
  assert.equal(afterEdit.some((r) => r.record.id === quotaRec.id), false, "edited conclusion no longer matches old vector");

  // Hard purge removes derived embedding rows from SQLite.
  await store.purge({ id: simRec.id, dryRun: false });
  const afterPurge = await store.search({ query: "выключать симулятор", tags: ["project:fleet"] });
  assert.equal(afterPurge.some((r) => r.record.id === simRec.id), false, "purged conclusion vector is removed");

  // Shut down embedding server and verify lexical search degrades gracefully.
  await new Promise((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
  const fallbackResults = await store.search({ query: "gardening note", tags: ["project:fleet"] });
  assert.equal(fallbackResults[0]?.record.id, quotaRec.id);
  assert.equal(fallbackResults[0]?.retrieval, "lexical");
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
