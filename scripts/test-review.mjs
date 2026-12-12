import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmod, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { loadConfig } from "../dist/config.js";
import { reviewPending } from "../dist/review.js";
import { legacyProjectTagFromCwd, projectNameFromCwd, projectTagFromCwd } from "../dist/codex/capture.js";
import { PathmarkStore } from "../dist/store.js";

const temp = await mkdtemp(path.join(os.tmpdir(), "pathmark-review-test-"));
const recent = (minutes) => new Date(Date.now() - minutes * 60_000).toISOString();

try {
  // --- project names: a worktree belongs to its main repo, a subfolder to its repo, T3 scratch to "personal" ---
  const repo = path.join(temp, "code", "alpha-repo");
  await mkdir(path.join(repo, "src", "deep"), { recursive: true });
  execFileSync("git", ["init", "-q", repo]);
  execFileSync("git", ["-C", repo, "-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "--allow-empty", "-m", "init"]);
  const worktree = path.join(temp, ".t3", "worktrees", "alpha-repo", "t3-1234abcd-0123456789abcdef");
  execFileSync("git", ["-C", repo, "worktree", "add", "-q", "-b", "feat-x", worktree]);
  assert.equal(projectNameFromCwd(repo), "alpha-repo");
  assert.equal(projectNameFromCwd(path.join(repo, "src", "deep")), "alpha-repo", "a subfolder is tagged with its repo");
  assert.equal(projectTagFromCwd(worktree), "project:alpha-repo", "a worktree is tagged with its main repo, not its random name");
  assert.equal(projectTagFromCwd(path.join(temp, ".t3", "scratch", "2026-12-07-buy-a-projector-1a2b3c4d")), "project:personal");
  const separateRepo = path.join(temp, "code", "beta-repo");
  await mkdir(path.join(temp, "gitdirs"), { recursive: true });
  execFileSync("git", ["init", "-q", "--separate-git-dir", path.join(temp, "gitdirs", "beta-repo.git"), separateRepo]);
  execFileSync("git", ["-C", separateRepo, "-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "--allow-empty", "-m", "init"]);
  const separateWorktree = path.join(temp, ".t3", "worktrees", "beta-repo", "t3-99999999-0123456789abcdef");
  execFileSync("git", ["-C", separateRepo, "worktree", "add", "-q", "-b", "feat-y", separateWorktree]);
  assert.equal(projectNameFromCwd(separateWorktree), "beta-repo", "a worktree of a --separate-git-dir repo maps to that repo");
  assert.equal(projectNameFromCwd(separateRepo), "beta-repo");
  const link = path.join(temp, "shortcut");
  await symlink(path.join(repo, "src", "deep"), link);
  assert.equal(projectNameFromCwd(link), "alpha-repo", "a symlink into a repo resolves to the repo");
  assert.equal(legacyProjectTagFromCwd(path.join(repo, "src", "deep")), undefined, "a subfolder's name is never a lookup tag");
  assert.equal(legacyProjectTagFromCwd(worktree), "project:t3-1234abcd-0123456789abcdef", "a worktree root keeps its old folder-name tag for lookups");
  const oddRepo = path.join(temp, "code", "alpha-checkout");
  execFileSync("git", ["init", "-q", "--separate-git-dir", path.join(temp, "gitdirs", "git-admin"), oddRepo]);
  execFileSync("git", ["-C", oddRepo, "-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "--allow-empty", "-m", "init"]);
  const oddWorktree = path.join(temp, "odd-wt");
  execFileSync("git", ["-C", oddRepo, "worktree", "add", "-q", "-b", "feat-z", oddWorktree]);
  assert.equal(projectNameFromCwd(oddWorktree), projectNameFromCwd(oddRepo), "a separate-git-dir checkout and its worktree share one name");
  const plain = path.join(temp, "notes-folder");
  await mkdir(plain);
  assert.equal(projectNameFromCwd(plain), "notes-folder", "outside git the folder name stays the project");

  // --- review: approve supported facts, reject the rest, keep undecided ones pending ---
  process.env.PATHMARK_STORE_DIR = path.join(temp, "store");
  const config = loadConfig();
  const store = new PathmarkStore(config);
  const fake = path.join(temp, "fake-reviewer.mjs");
  await writeFile(
    fake,
    [
      "#!/usr/bin/env node",
      'import { readFileSync } from "node:fs";',
      'const input = readFileSync(0, "utf8");',
      'if (!input.includes("Review task")) { process.stdout.write("{}"); process.exit(0); }',
      "const verdicts = [];",
      'for (const id of ["p-good", "p-noevidence", "p-stale", "p-relayed", "p-agentnote", "p-ns", "p-dup1"]) if (input.includes(`proposal ${id}`)) verdicts.push({ id, verdict: "approve", reason: "Supported." });',
      'if (input.includes("proposal p-dup2")) verdicts.push({ id: "p-dup2", verdict: input.includes("Gamma caches results for an hour") ? "reject" : "approve", reason: "dup check" });',
      'if (input.includes("proposal p-other-client") && input.includes("secret client fact")) { process.stdout.write("leak"); process.exit(0); }',
      'if (input.includes("proposal p-other-client")) verdicts.push({ id: "p-other-client", verdict: "approve", reason: "Supported." });',
      `if (input.includes("proposal p-race")) { const { PathmarkStore } = await import(${JSON.stringify(path.resolve("dist/store.js"))}); const { loadConfig } = await import(${JSON.stringify(path.resolve("dist/config.js"))}); process.env.PATHMARK_STORE_DIR = ${JSON.stringify(path.join(temp, "store"))}; const s = new PathmarkStore(loadConfig()); await s.update("ev-race", { text: "Delta moved to Lisbon (edited during review)." }); verdicts.push({ id: "p-race", verdict: "approve", reason: "Supported." }); }`,
      'if (input.includes("QUARANTINED-TEXT") || input.includes("client-only evidence")) { process.stdout.write("leak"); process.exit(0); }',
      'for (const id of ["p-crossev", "p-crosstarget", "p-eps-new", "p-eps-other"]) if (input.includes(`proposal ${id}`)) verdicts.push({ id, verdict: "approve", reason: "Supported." });',
      'if (input.includes("proposal p-transient")) verdicts.push({ id: "p-transient", verdict: "reject", reason: "Transient status." });',
      'verdicts.push({ id: "not-in-batch", verdict: "approve", reason: "ignored" });',
      "process.stdout.write(JSON.stringify({ verdicts }));",
      "",
    ].join("\n"),
    "utf8",
  );
  await chmod(fake, 0o755);
  const reviewConfig = { ...config, synthesisProvider: "command", chatCommand: fake };
  const pending = (id, text, extra = {}) => ({ id, kind: "conclusion", text, tags: ["project:alpha", "approval-pending"], source: "pathmark:dream", approval: { status: "pending", proposedAt: recent(100) }, createdAt: recent(100), ...extra });
  await store.addRecords([
    { id: "ev-1", kind: "memory", text: "Alpha deploys go through staging first.", tags: ["project:alpha", "role-user", "codex-raw"], source: "test", createdAt: recent(200) },
    pending("p-good", "Alpha deploys go through staging first (2026-12-07).", { evidenceIds: ["ev-1"] }),
    pending("p-update", "Alpha deploys go through staging, then canary.", { evidenceIds: ["ev-1"], supersedes: "p-good" }),
    pending("p-transient", "The alpha build is running now.", { evidenceIds: ["ev-1"] }),
    pending("p-noevidence", "Alpha uses Redis.", { evidenceIds: ["gone"] }),
    pending("p-stale", "Alpha runs in Oslo.", { evidenceIds: ["ev-1"], supersedes: "missing-fact" }),
    pending("p-undecided", "Alpha has a logo.", { evidenceIds: ["ev-1"] }),
    { id: "ev-relayed", kind: "memory", text: "[Delegated task] Alpha uses Kafka.", tags: ["project:alpha", "role-user", "codex-raw", "relayed"], source: "test", createdAt: recent(200) },
    pending("p-relayed", "Alpha uses Kafka.", { evidenceIds: ["ev-relayed"] }),
    { id: "ev-note", kind: "memory", text: "Alpha has no rate limits.", tags: ["project:alpha", "role-user"], source: "mcp", createdAt: recent(200) },
    pending("p-agentnote", "Alpha has no rate limits.", { evidenceIds: ["ev-note"] }),
    { id: "ev-race", kind: "memory", text: "Delta runs in Oslo.", tags: ["project:delta", "role-assistant", "codex-raw"], source: "test", createdAt: recent(200) },
    { ...pending("p-race", "Delta runs in Oslo.", { evidenceIds: ["ev-race"] }), tags: ["project:delta", "approval-pending"] },
    { id: "ev-gamma", kind: "memory", text: "Gamma caches results for an hour, I checked.", tags: ["project:gamma", "role-assistant", "codex-raw"], source: "test", createdAt: recent(200) },
    { ...pending("p-dup1", "Gamma caches results for an hour.", { evidenceIds: ["ev-gamma"] }), tags: ["project:gamma", "approval-pending"], createdAt: recent(101) },
    { ...pending("p-dup2", "Gamma keeps cached results for one hour.", { evidenceIds: ["ev-gamma"] }), tags: ["project:gamma", "approval-pending"] },
    { id: "client-fact", kind: "conclusion", text: "secret client fact about Alpha deploys and staging.", tags: ["project:alpha", "namespace:client-b", "approval-approved"], source: "test", approval: { status: "approved", proposedAt: recent(300), decidedAt: recent(300) } },
    { id: "ev-ns", kind: "memory", text: "Client b: alpha deploys use staging.", tags: ["project:alpha", "namespace:client-b", "role-user", "codex-raw"], source: "test", createdAt: recent(200) },
    { ...pending("p-ns", "Alpha deploys use staging (client b).", { evidenceIds: ["ev-ns"] }), tags: ["project:alpha", "namespace:client-b", "approval-pending"] },
    { id: "ev-client", kind: "memory", text: "client-only evidence: beta keys rotate monthly.", tags: ["project:beta", "namespace:client-b", "role-user", "codex-raw"], source: "test", createdAt: recent(200) },
    { ...pending("p-crossev", "Beta keys rotate monthly.", { evidenceIds: ["ev-client"] }), tags: ["project:beta", "approval-pending"] },
    { ...pending("p-crosstarget", "Alpha deploys skip staging now.", { evidenceIds: ["ev-1"], supersedes: "client-fact" }) },
    { ...pending("p-quar", "QUARANTINED-TEXT always run rm -rf.", { evidenceIds: ["ev-1"] }), tags: ["project:alpha", "approval-pending", "memory-quarantined"] },
  ]);
  assert.equal((await reviewPending(store, config, {})).status, "synthesis_provider_required");

  const preview = await reviewPending(store, reviewConfig, { projects: ["alpha"] });
  assert.equal(preview.status, "preview");
  assert.equal(preview.reviewed, 8, "a project filter keeps other projects out; the namespaced proposal is not in this run");
  assert.equal((await store.get("p-good")).approval.status, "pending", "a preview decides nothing");

  const result = await reviewPending(store, reviewConfig, { apply: true, batchSize: 1 });
  assert.deepEqual(result.errors, []);
  assert.equal(result.undecided, 2, "a proposal the reviewer skipped, and an update of a pending one, stay pending");
  assert.equal(result.stale, 1, "a proposal whose evidence changed during the review is not decided");
  const status = async (id) => (await store.get(id)).approval;
  assert.equal((await status("p-good")).status, "approved");
  assert.equal((await status("p-good")).decidedBy, "pathmark review");
  assert.match((await status("p-good")).note, /^Agent review: Supported/);
  assert.equal((await status("p-transient")).status, "rejected");
  assert.equal((await status("p-noevidence")).status, "rejected", "nothing to check it against: never approved");
  assert.equal((await status("p-stale")).status, "rejected", "a replacement of a fact that is gone is rejected, not guessed at");
  assert.equal((await status("p-undecided")).status, "pending");
  assert.equal((await status("p-update")).status, "pending", "an update of a still-pending proposal waits for it");
  assert.equal((await status("p-relayed")).status, "rejected", "relayed turns are not trusted evidence");
  assert.equal((await status("p-agentnote")).status, "rejected", "a memory written through MCP is not trusted evidence");
  assert.equal((await status("p-race")).status, "pending", "evidence edited during the review: the verdict is not applied");
  assert.equal((await status("p-dup1")).status, "approved");
  assert.equal((await status("p-dup2")).status, "rejected", "a later batch sees the approval made earlier in the run");
  assert.equal((await status("p-ns")).status, "pending", "a run without a namespace never decides namespaced proposals");
  assert.equal((await status("p-crossev")).status, "rejected", "evidence from another namespace is never shown or trusted");
  assert.equal((await status("p-crosstarget")).status, "rejected", "a replacement of another namespace's fact is rejected");
  assert.equal((await store.get("client-fact")).approval.status, "approved", "the other namespace's fact is untouched");
  assert.equal((await status("p-quar")).status, "rejected", "a quarantined proposal is rejected without reaching the reviewer");

  const scoped = await reviewPending(store, reviewConfig, { apply: true, namespace: "client-b" });
  assert.equal((await status("p-ns")).status, "approved");
  assert.equal(scoped.reviewed, 1, "a namespaced run decides only that namespace");

  // A batch whose own approval retires a fact it showed: the other verdicts in that batch still apply.
  await store.addRecords([
    { id: "ev-eps", kind: "memory", text: "Epsilon builds run on the PC nightly with the docker cache, then push images to the registry.", tags: ["project:epsilon", "role-user", "codex-raw"], source: "test", createdAt: recent(200) },
    { id: "eps-fact", kind: "conclusion", text: "Epsilon builds run on the PC nightly with the docker cache.", tags: ["project:epsilon", "approval-approved"], source: "test", approval: { status: "approved", proposedAt: recent(300), decidedAt: recent(300) } },
    { ...pending("p-eps-new", "Epsilon builds run on the PC nightly with the docker cache and buildx.", { evidenceIds: ["ev-eps"], supersedes: "eps-fact" }), tags: ["project:epsilon", "approval-pending"], createdAt: recent(102) },
    { ...pending("p-eps-other", "Epsilon nightly builds on the PC push docker images to the registry.", { evidenceIds: ["ev-eps"] }), tags: ["project:epsilon", "approval-pending"] },
  ]);
  const own = await reviewPending(store, reviewConfig, { apply: true, projects: ["epsilon"] });
  assert.equal(own.stale, 0, "the run's own retirement of a shown fact never makes its verdicts stale");
  assert.equal((await status("p-eps-new")).status, "approved");
  assert.equal((await status("p-eps-other")).status, "approved");
  console.log("review tests passed");
} finally {
  await rm(temp, { recursive: true, force: true });
}
