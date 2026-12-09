import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { auditMemory } from "./audit.js";
import { consolidateMemory } from "./consolidate.js";
import { dreamMemory } from "./dream.js";
import { reviewPending } from "./review.js";
import { recordRecallFeedback } from "./feedback.js";
import { loadConfig } from "./config.js";
import { answerMemory } from "./memory-query.js";
import { redactSecrets } from "./redact.js";
import { decryptPortableExport } from "./portable.js";
import { namespaceTag, parseMergeRecord, PathmarkStore } from "./store.js";
import type { PathmarkActivity, PathmarkApproval, PathmarkRecordDraft, PathmarkRecordKind } from "./types.js";

const USAGE = [
  "Usage:",
  "  pathmark chat QUESTION [--namespace=NAME] [--tag=TAG] [--limit=N] [--kind=memory|conclusion]",
  "  pathmark feedback --recall-id=ID [--relevant=ID] [--irrelevant=ID] [--note=TEXT]",
  "  pathmark consolidate [--days=N] [--namespace=NAME] [--tag=TAG] [--limit=N] [--cursor=ID] [--max-proposals=N] [--apply]",
  "  pathmark dream [--apply] [--project=NAME] [--auto-approve] [--days=N] [--max-projects=N] [--batch-size=N] [--max-batches=N] [--retention-days=N] [--tombstone-days=N] [--no-compact] [--digest=FILE]",
  "  pathmark audit [--days=N] [--namespace=NAME] [--tag=TAG]",
  "  pathmark doctor",
  "  pathmark compact [--apply] [--retention-days=N] [--tombstone-days=N] [--keep-deleted] [--no-dedupe] [--vacuum]",
  "  pathmark apply-aliases [--apply]",
  "  pathmark embed [--limit=N] [--batch-size=N] [--kind=memory|conclusion] [--namespace=NAME|--all-namespaces] [--allow-remote-multi-namespace] [--dry-run]",
  "  pathmark backup [--output=FILE]",
  "  pathmark export [--output=FILE] [--namespace=NAME] [--tag=TAG] [--kind=memory|conclusion] [--include-deleted] [--encrypted]",
  "  pathmark import FILE [--namespace=NAME] [--dry-run]",
  "  pathmark import FILE --merge [--dry-run]   (newer updatedAt wins; carries approvals and deletes between copies)",
  "  pathmark import-native claude-code [--root=DIR] [--project=SLUG] [--namespace=NAME] [--dry-run]",
  "  pathmark ingest --client=NAME [--namespace=NAME] [--dry-run] < transcript.json",
  "  pathmark purge [--id=ID] [--namespace=NAME] [--tag=TAG] [--source=SOURCE] [--before=ISO] [--apply]",
].join("\n");

export async function runManagementCommand(command: string, args: string[]): Promise<void> {
  const config = loadConfig();
  const store = new PathmarkStore(config);
  const options = parseOptions(args);

  if (command === "chat") {
    const question = option(options, "question") ?? options.positionals.join(" ").trim();
    if (!question) throw new Error(`Chat requires a question.\n${USAGE}`);
    const kind = option(options, "kind");
    if (kind && kind !== "memory" && kind !== "conclusion") throw new Error("--kind must be memory or conclusion");
    console.log(
      JSON.stringify(
        await answerMemory(store, config, question, {
          limit: numberOption(options, "limit", config.maxSearchResults),
          tags: scopedTags(options.values.get("tag") ?? [], option(options, "namespace")),
          kind: kind as PathmarkRecordKind | undefined,
        }),
        null,
        2,
      ),
    );
    return;
  }
  if (command === "feedback") {
    const recallId = option(options, "recall-id") ?? options.positionals[0];
    if (!recallId) throw new Error(`Feedback requires --recall-id=ID.\n${USAGE}`);
    console.log(
      JSON.stringify(
        await recordRecallFeedback(store, config, {
          recallId,
          relevantIds: options.values.get("relevant"),
          irrelevantIds: options.values.get("irrelevant"),
          note: option(options, "note"),
        }),
        null,
        2,
      ),
    );
    return;
  }
  if (command === "consolidate") {
    console.log(
      JSON.stringify(
        await consolidateMemory(store, config, {
          days: numberOption(options, "days", 90),
          evidenceLimit: numberOption(options, "limit", 24),
          maxProposals: numberOption(options, "max-proposals", 5),
          cursor: option(options, "cursor"),
          tags: scopedTags(options.values.get("tag") ?? [], option(options, "namespace")),
          apply: options.flags.has("apply"),
        }),
        null,
        2,
      ),
    );
    return;
  }
  if (command === "dream") {
    const result = await dreamMemory(store, config, {
      apply: options.flags.has("apply"),
      projects: options.values.get("project"),
      autoApprove: options.flags.has("auto-approve") ? true : undefined,
      days: numberOption(options, "days", 30),
      maxProjects: numberOption(options, "max-projects", 20),
      batchSize: numberOption(options, "batch-size", 40),
      maxBatchesPerProject: numberOption(options, "max-batches", 5),
      retentionDays: numberOption(options, "retention-days", config.retentionDays),
      tombstoneDays: numberOption(options, "tombstone-days", 30),
      compact: !options.flags.has("no-compact"),
      digestFile: option(options, "digest"),
    });
    console.log(JSON.stringify(result, null, 2));
    // A scheduler must see a partly failed dream: failed batches stay unreviewed for the next run.
    if (Array.isArray(result.projects) && result.projects.some((project) => (project as { errors?: unknown[] }).errors?.length)) {
      process.exitCode = 1;
    }
    return;
  }
  if (command === "review") {
    // review scopes by --project and --namespace only; any other filter would be ignored and widen an --apply run.
    // Values only as --name=value: a bare `--namespace client-b` would silently review the unnamespaced set instead.
    const unsupported = [
      ...[...options.values.keys()].filter((key) => !["max", "batch-size", "project", "namespace"].includes(key)).map((key) => `--${key}`),
      ...[...options.flags].filter((flag) => flag !== "apply").map((flag) => `--${flag}`),
      ...[...options.values.entries()].filter(([, values]) => values.some((value) => !value.trim())).map(([key]) => `--${key}=`),
      ...options.positionals,
    ];
    if (unsupported.length > 0) {
      console.error(`pathmark review: unsupported argument ${unsupported.join(", ")} (options: --apply, --max=N, --batch-size=N, --project=NAME, --namespace=NAME)`);
      process.exitCode = 2;
      return;
    }
    const result = await reviewPending(store, config, {
      apply: options.flags.has("apply"),
      max: numberOption(options, "max", 100),
      batchSize: numberOption(options, "batch-size", 8),
      projects: options.values.get("project"),
      namespace: option(options, "namespace"),
    });
    console.log(JSON.stringify(result, null, 2));
    if (Array.isArray(result.errors) && result.errors.length > 0) process.exitCode = 1;
    return;
  }
  if (command === "audit") {
    console.log(
      JSON.stringify(
        await auditMemory(store, {
          days: numberOption(options, "days", 30),
          tags: scopedTags(options.values.get("tag") ?? [], option(options, "namespace")),
          rawRecallDays: config.codexRawRecallDays,
          rawRecallLimit: config.codexRawRecallLimit,
        }),
        null,
        2,
      ),
    );
    return;
  }
  if (command === "doctor") {
    console.log(JSON.stringify(await store.diagnose(), null, 2));
    return;
  }
  if (command === "compact") {
    console.log(
      JSON.stringify(
        await store.compact({
          dedupe: !options.flags.has("no-dedupe"),
          dropDeleted: !options.flags.has("keep-deleted"),
          retentionDays: numberOption(options, "retention-days", config.retentionDays),
          tombstoneDays: numberOption(options, "tombstone-days", 0),
          vacuum: options.flags.has("vacuum"),
          dryRun: !options.flags.has("apply"),
        }),
        null,
        2,
      ),
    );
    return;
  }
  if (command === "apply-aliases") {
    console.log(
      JSON.stringify(
        await store.applyAliases({
          dryRun: !options.flags.has("apply"),
        }),
        null,
        2,
      ),
    );
    return;
  }
  if (command === "embed") {
    const kind = option(options, "kind");
    if (kind && kind !== "memory" && kind !== "conclusion") throw new Error("--kind must be memory or conclusion");
    const namespace = option(options, "namespace");
    const allNamespaces = options.flags.has("all-namespaces");
    if (namespace && allNamespaces) throw new Error("--namespace and --all-namespaces cannot be combined");
    console.log(
      JSON.stringify(
        await store.syncEmbeddings({
          limit: numberOption(options, "limit", 500),
          batchSize: numberOption(options, "batch-size", 32),
          kind: kind as PathmarkRecordKind | undefined,
          namespace,
          allNamespaces,
          allowRemoteMultiNamespace: options.flags.has("allow-remote-multi-namespace"),
          dryRun: options.flags.has("dry-run"),
        }),
        null,
        2,
      ),
    );
    return;
  }
  if (command === "backup") {
    console.log(JSON.stringify({ file: await store.backup(option(options, "output")) }, null, 2));
    return;
  }
  if (command === "export") {
    const destination = option(options, "output") ?? defaultExportFile();
    const kind = option(options, "kind");
    if (kind && kind !== "memory" && kind !== "conclusion") throw new Error("--kind must be memory or conclusion");
    console.log(
      JSON.stringify(
        await store.exportTo(destination, {
          namespace: option(options, "namespace"),
          tags: options.values.get("tag"),
          kind: kind as PathmarkRecordKind | undefined,
          includeDeleted: options.flags.has("include-deleted"),
          encrypted: options.flags.has("encrypted"),
        }),
        null,
        2,
      ),
    );
    return;
  }
  if (command === "purge") {
    console.log(
      JSON.stringify(
        await store.purge({
          id: option(options, "id"),
          namespace: option(options, "namespace"),
          tags: options.values.get("tag"),
          source: option(options, "source"),
          before: option(options, "before"),
          dryRun: !options.flags.has("apply"),
        }),
        null,
        2,
      ),
    );
    return;
  }
  if (command === "import") {
    const inputFile = options.positionals[0];
    if (!inputFile) throw new Error(`Import requires a JSONL file.\n${USAGE}`);
    if (options.flags.has("merge")) {
      const records = await mergeableRecords(inputFile, config.redactMcpWrites, config.exportEncryptionKey);
      if (options.flags.has("dry-run")) {
        console.log(JSON.stringify({ applied: false, recordCount: records.length }, null, 2));
        return;
      }
      const backupFile = await store.backup();
      console.log(JSON.stringify({ applied: true, ...(await store.mergeRecords(records)), backupFile }, null, 2));
      return;
    }
    const drafts = await importDrafts(
      inputFile,
      option(options, "namespace"),
      config.redactMcpWrites,
      config.exportEncryptionKey,
    );
    if (options.flags.has("dry-run")) {
      console.log(JSON.stringify({ applied: false, recordCount: drafts.length }, null, 2));
      return;
    }
    const backupFile = await store.backup();
    const results = await store.addRecords(drafts, { dedupe: true });
    console.log(
      JSON.stringify(
        { applied: true, imported: results.filter((result) => result.created).length, skipped: results.filter((result) => !result.created).length, backupFile },
        null,
        2,
      ),
    );
    return;
  }
  if (command === "import-native") {
    const source = options.positionals[0];
    if (source !== "claude-code") throw new Error(`import-native supports: claude-code.\n${USAGE}`);
    const { defaultClaudeProjectsDir, importClaudeCodeMemories, readClaudeCodeMemories } = await import("./native-memory.js");
    const root = path.resolve(option(options, "root") ?? defaultClaudeProjectsDir());
    const memories = await readClaudeCodeMemories(root, option(options, "project"));
    const result = await importClaudeCodeMemories(store, memories, {
      namespace: option(options, "namespace"),
      redact: config.redactMcpWrites,
      dryRun: options.flags.has("dry-run"),
    });
    console.log(JSON.stringify({ source, root, ...result }, null, 2));
    return;
  }
  if (command === "ingest") {
    const client = option(options, "client");
    if (!client) throw new Error(`Ingest requires --client=NAME.\n${USAGE}`);
    const raw = await readStdin();
    const drafts = transcriptDrafts(raw, client, option(options, "namespace"), config.redactMcpWrites);
    if (options.flags.has("dry-run")) {
      console.log(JSON.stringify({ applied: false, recordCount: drafts.length }, null, 2));
      return;
    }
    const results = await store.addRecords(drafts, { dedupe: true });
    console.log(
      JSON.stringify(
        { applied: true, imported: results.filter((result) => result.created).length, skipped: results.filter((result) => !result.created).length },
        null,
        2,
      ),
    );
    return;
  }

  throw new Error(USAGE);
}

interface ParsedOptions {
  flags: Set<string>;
  values: Map<string, string[]>;
  positionals: string[];
}

function parseOptions(args: string[]): ParsedOptions {
  const parsed: ParsedOptions = { flags: new Set(), values: new Map(), positionals: [] };
  for (const arg of args) {
    if (!arg.startsWith("--")) {
      parsed.positionals.push(arg);
      continue;
    }
    const [name, value] = arg.slice(2).split("=", 2);
    if (value === undefined) parsed.flags.add(name);
    else parsed.values.set(name, [...(parsed.values.get(name) ?? []), value]);
  }
  return parsed;
}

function option(options: ParsedOptions, name: string): string | undefined {
  return options.values.get(name)?.at(-1);
}

function numberOption(options: ParsedOptions, name: string, fallback: number): number {
  const raw = option(options, name);
  if (raw === undefined) return fallback;
  const value = Number.parseInt(raw, 10);
  if (!Number.isFinite(value) || value < 0) throw new Error(`--${name} must be a non-negative integer`);
  return value;
}

function defaultExportFile(): string {
  return path.resolve(`pathmark-export-${new Date().toISOString().replace(/[:.]/g, "-")}.jsonl`);
}

// Full records for a merge: ids, timestamps, approval, supersession and tombstones are kept as exported.
// The store validates each one with its canonical reader before writing anything.
async function mergeableRecords(file: string, redact: boolean, encryptionKey: string | undefined): Promise<unknown[]> {
  const raw = await decryptPortableExport(await readFile(path.resolve(file), "utf8"), encryptionKey);
  const records: unknown[] = [];
  for (const [index, line] of raw.split("\n").entries()) {
    if (!line.trim()) continue;
    let value: unknown;
    try {
      value = JSON.parse(line);
    } catch {
      throw new Error(`Invalid JSON on line ${index + 1}`);
    }
    if (!parseMergeRecord(value)) {
      throw new Error(`Invalid Pathmark record for --merge on line ${index + 1} (export with --include-deleted from Pathmark)`);
    }
    records.push(redact && isObject(value) && typeof value.text === "string" ? { ...value, text: redactSecrets(value.text).text } : value);
  }
  return records;
}

async function importDrafts(
  file: string,
  namespace: string | undefined,
  redact: boolean,
  encryptionKey: string | undefined,
): Promise<PathmarkRecordDraft[]> {
  const raw = await decryptPortableExport(await readFile(path.resolve(file), "utf8"), encryptionKey);
  const drafts: PathmarkRecordDraft[] = [];
  for (const [index, line] of raw.split("\n").entries()) {
    if (!line.trim()) continue;
    let value: unknown;
    try {
      value = JSON.parse(line);
    } catch {
      throw new Error(`Invalid JSON on line ${index + 1}`);
    }
    if (!isObject(value) || (value.kind !== "memory" && value.kind !== "conclusion") || typeof value.text !== "string") {
      throw new Error(`Invalid Pathmark record on line ${index + 1}`);
    }
    drafts.push({
      id: typeof value.id === "string" ? value.id : undefined,
      kind: value.kind,
      text: redact ? redactSecrets(value.text).text : value.text,
      tags: scopedTags(Array.isArray(value.tags) ? value.tags.filter((tag): tag is string => typeof tag === "string") : [], namespace),
      source: typeof value.source === "string" ? value.source : "pathmark-import",
      createdAt: typeof value.createdAt === "string" ? value.createdAt : undefined,
      updatedAt: typeof value.updatedAt === "string" ? value.updatedAt : undefined,
      expiresAt: typeof value.expiresAt === "string" ? value.expiresAt : undefined,
      supersedes: typeof value.supersedes === "string" ? value.supersedes : undefined,
      activity: importedActivity(value.activity),
      approval: value.kind === "conclusion" ? importedApproval(value.approval) : undefined,
      evidenceIds:
        value.kind === "conclusion" && Array.isArray(value.evidenceIds)
          ? value.evidenceIds.filter((id): id is string => typeof id === "string" && Boolean(id.trim()))
          : undefined,
    });
  }
  return drafts;
}

function importedApproval(value: unknown): PathmarkApproval | undefined {
  if (!isObject(value)) return undefined;
  if (value.status !== "pending" && value.status !== "approved" && value.status !== "rejected") return undefined;
  if (typeof value.proposedAt !== "string" || !value.proposedAt.trim()) return undefined;
  if (!optionalStrings(value, ["decidedAt", "decidedBy", "note"])) return undefined;
  return {
    status: value.status,
    proposedAt: value.proposedAt,
    ...(typeof value.decidedAt === "string" ? { decidedAt: value.decidedAt } : {}),
    ...(typeof value.decidedBy === "string" ? { decidedBy: value.decidedBy } : {}),
    ...(typeof value.note === "string" ? { note: value.note } : {}),
  };
}

function importedActivity(value: unknown): PathmarkActivity | undefined {
  if (!isObject(value)) return undefined;
  if (
    value.type === "recall" &&
    typeof value.queryHash === "string" &&
    Array.isArray(value.memoryIds) &&
    value.memoryIds.every((id) => typeof id === "string") &&
    Number.isInteger(value.memoryCount) &&
    Number(value.memoryCount) >= 0
  ) {
    return value as unknown as PathmarkActivity;
  }
  if (
    value.type === "recall_feedback" &&
    typeof value.recallId === "string" &&
    Array.isArray(value.relevantIds) &&
    value.relevantIds.every((id) => typeof id === "string") &&
    Array.isArray(value.irrelevantIds) &&
    value.irrelevantIds.every((id) => typeof id === "string") &&
    (value.note === undefined || typeof value.note === "string")
  ) {
    return value as unknown as PathmarkActivity;
  }
  if (
    value.type === "tool" &&
    typeof value.toolName === "string" &&
    (value.status === "success" || value.status === "error" || value.status === "unknown") &&
    (value.filesChanged === true || value.filesChanged === false || value.filesChanged === "unknown") &&
    optionalStrings(value, ["callId", "commandPreview", "commandHash", "inputPreview", "inputHash", "outputPreview", "outputHash"]) &&
    optionalNumbers(value, ["exitCode", "durationMs"]) &&
    (value.changedFiles === undefined || (Array.isArray(value.changedFiles) && value.changedFiles.every((file) => typeof file === "string")))
  ) {
    return value as unknown as PathmarkActivity;
  }
  return undefined;
}

function optionalStrings(value: Record<string, unknown>, keys: string[]): boolean {
  return keys.every((key) => value[key] === undefined || typeof value[key] === "string");
}

function optionalNumbers(value: Record<string, unknown>, keys: string[]): boolean {
  return keys.every((key) => value[key] === undefined || (typeof value[key] === "number" && Number.isFinite(value[key])));
}

function transcriptDrafts(raw: string, client: string, namespace: string | undefined, redact: boolean): PathmarkRecordDraft[] {
  const parsed = JSON.parse(raw) as unknown;
  const messages = Array.isArray(parsed) ? parsed : isObject(parsed) && Array.isArray(parsed.messages) ? parsed.messages : [parsed];
  const now = new Date().toISOString();
  return messages.flatMap((message, index) => {
    if (!isObject(message)) return [];
    const role = typeof message.role === "string" ? message.role.toLowerCase() : "unknown";
    const content = typeof message.text === "string" ? message.text : typeof message.content === "string" ? message.content : undefined;
    if (!content?.trim()) return [];
    const text = redact ? redactSecrets(content).text : content;
    const session = typeof message.session_id === "string" ? message.session_id : typeof message.sessionId === "string" ? message.sessionId : "import";
    const at = typeof message.createdAt === "string" ? message.createdAt : typeof message.timestamp === "string" ? message.timestamp : now;
    return [
      {
        id: createHash("sha256").update(`${client}\0${session}\0${index}\0${text}`).digest("hex"),
        kind: "memory" as const,
        text,
        tags: scopedTags(["transcript-import", `client:${client}`, `role-${role}`, `session:${session}`], namespace),
        source: `${client}:session:${session}`,
        createdAt: at,
        updatedAt: at,
      },
    ];
  });
}

function scopedTags(tags: string[], namespace: string | undefined): string[] {
  return [...new Set([...tags, ...(namespace ? [namespaceTag(namespace)] : [])])];
}

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
  const raw = Buffer.concat(chunks).toString("utf8").trim();
  if (!raw) throw new Error("No transcript JSON received on stdin");
  return raw;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
