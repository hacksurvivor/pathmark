import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { loadConfig } from "../dist/config.js";
import { reviewPending } from "../dist/review.js";
import { projectNameFromCwd, projectTagFromCwd } from "../dist/codex/capture.js";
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
      'for (const id of ["p-good", "p-noevidence", "p-stale"]) if (input.includes(`proposal ${id}`)) verdicts.push({ id, verdict: "approve", reason: "Supported." });',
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
    pending("p-transient", "The alpha build is running now.", { evidenceIds: ["ev-1"] }),
    pending("p-noevidence", "Alpha uses Redis.", { evidenceIds: ["gone"] }),
    pending("p-stale", "Alpha runs in Oslo.", { evidenceIds: ["ev-1"], supersedes: "missing-fact" }),
    pending("p-undecided", "Alpha has a logo.", { evidenceIds: ["ev-1"] }),
  ]);
  assert.equal((await reviewPending(store, config, {})).status, "synthesis_provider_required");

  const preview = await reviewPending(store, reviewConfig, {});
  assert.equal(preview.status, "preview");
  assert.equal(preview.reviewed, 4);
  assert.equal((await store.get("p-good")).approval.status, "pending", "a preview decides nothing");

  const result = await reviewPending(store, reviewConfig, { apply: true });
  assert.deepEqual(result.errors, []);
  assert.equal(result.undecided, 1, "a proposal the reviewer skipped stays pending");
  const status = async (id) => (await store.get(id)).approval;
  assert.equal((await status("p-good")).status, "approved");
  assert.equal((await status("p-good")).decidedBy, "pathmark review");
  assert.match((await status("p-good")).note, /^Agent review: Supported/);
  assert.equal((await status("p-transient")).status, "rejected");
  assert.equal((await status("p-noevidence")).status, "rejected", "nothing to check it against: never approved");
  assert.equal((await status("p-stale")).status, "rejected", "a replacement of a fact that is gone is rejected, not guessed at");
  assert.equal((await status("p-undecided")).status, "pending");
  assert.equal(result.pendingLeft, 1);
  console.log("review tests passed");
} finally {
  await rm(temp, { recursive: true, force: true });
}
