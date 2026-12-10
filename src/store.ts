import { createHash, randomUUID } from "node:crypto";
import { appendFile, copyFile, mkdir, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { isUnsafeMemoryText, QUARANTINED_MEMORY_TAG } from "./memory-safety.js";
import {
  APPROVAL_PENDING_TAG,
  APPROVAL_REJECTED_TAG,
  APPROVAL_STATE_TAGS,
  conclusionApprovalStatus,
  isRecallableRecord,
  withApprovalTag,
} from "./approval.js";
import { projectAliases } from "./aliases.js";
import {
  cosineSimilarityNormalized,
  decodeVector,
  effectiveEmbeddingModel,
  embedTexts,
  encodeVector,
  isEmbeddingConfigured,
} from "./embeddings.js";
import { tokenizeSearchText } from "./tokenize.js";
import { rerankWithCommand } from "./retrieval.js";
import { encryptPortableExport } from "./portable.js";
import type {
  PathmarkConfig,
  PathmarkApprovalStatus,
  ActivityRetentionResult,
  PathmarkActivity,
  PathmarkRecord,
  PathmarkRecordDraft,
  PathmarkRecordKind,
  PathmarkRecordVersion,
  SearchResult,
  StoreDiagnosis,
  StoreMaintenanceResult,
} from "./types.js";

const DEFAULT_LOCK_RETRY_MS = 10;
const DEFAULT_LOCK_TIMEOUT_MS = 5000;
const DEFAULT_INDEX_LOCK_TIMEOUT_MS = 120000;
const DEFAULT_STALE_LOCK_MS = 10 * 60 * 1000;
const DEFAULT_NO_OWNER_STALE_LOCK_MS = 5000;
const LOCK_OWNER_FILE = "owner.json";
const WRITE_LOCK_DIR = ".memory.lock";
const INDEX_LOCK_DIR = ".memory.index.lock";
const INDEX_SCHEMA_VERSION = "5";
const INDEX_FILE = `memory.index.v${INDEX_SCHEMA_VERSION}.sqlite`;
const SEARCH_CANDIDATE_LIMIT = 2000;
const ACTIVITY_TAG = "pathmark-activity";
const ACTIVITY_PRUNE_INTERVAL_MS = 60 * 60 * 1_000;
const ACTIVITY_PRUNED_AT_KEY = "activity_pruned_at_ms";

interface LockHandle {
  dir: string;
  token: string;
}

interface LockOwner {
  pid?: number;
  token?: string;
  createdAtMs?: number;
}

interface IndexedRow {
  row_id: number;
  id: string;
  kind: PathmarkRecordKind;
  text: string;
  tags_json: string;
  source: string;
  created_at: string;
  updated_at: string;
  deleted_at: string | null;
  expires_at: string | null;
  priority: number;
  tags_key: string;
  content_hash: string;
  record_json: string;
}

interface StoreHealth {
  indexFile: string;
  invalidRecordCount: number;
}

interface AddRecordsOptions {
  backupFile?: string;
  dedupe?: boolean;
}

export interface PurgeOptions {
  id?: string;
  tags?: string[];
  namespace?: string;
  source?: string;
  before?: string;
  dryRun?: boolean;
}

export interface CompactOptions {
  dedupe?: boolean;
  dropDeleted?: boolean;
  retentionDays?: number;
  /** Keep tombstones (deleted or superseded records) this many days so a merge can carry the delete to other copies. 0 drops them all. */
  tombstoneDays?: number;
  /** Force SQLite VACUUM even if no JSONL records were removed. */
  vacuum?: boolean;
  dryRun?: boolean;
}

export interface AliasApplyResult {
  applied: boolean;
  updatedRecords: number;
  aliasesLoaded: number;
  byAlias: Record<string, number>;
  backupFile?: string;
}

export interface EmbeddingSyncResult {
  model: string;
  embedded: number;
  skipped: number;
  pruned: number;
  remaining: number;
  dryRun: boolean;
}

// Short-lived hook processes (`pathmark codex observe`, etc.) each open an index
// connection. Nothing closed them, so they lingered holding a read snapshot and
// SQLite could never checkpoint the WAL. Tracking open stores lets the CLI drain
// and close them before exiting.
const openStores = new Set<PathmarkStore>();

export async function closeOpenStores(): Promise<void> {
  await Promise.all([...openStores].map((store) => store.close()));
}

export class PathmarkStore {
  private db?: DatabaseSync;
  private syncPromise?: Promise<void>;

  constructor(private readonly config: PathmarkConfig) {
    openStores.add(this);
  }

  // Checkpoint on the way out so the WAL is folded back into the db file rather
  // than growing across process generations. Best effort: a busy checkpoint must
  // never fail the command that happens to be closing the store.
  async close(): Promise<void> {
    openStores.delete(this);
    const db = this.db;
    if (!db) return;
    this.db = undefined;
    try {
      db.exec("PRAGMA wal_checkpoint(TRUNCATE);");
    } catch {
      // another connection holds a snapshot; the next close will get it
    }
    try {
      db.close();
    } catch {
      // already closed
    }
  }

  async ensureReady(): Promise<void> {
    await mkdir(this.config.storeDir, { recursive: true });
    await appendFile(this.config.memoryFile, "", "utf8");
  }

  async add(input: PathmarkRecordDraft, options: AddRecordsOptions = {}): Promise<PathmarkRecord> {
    const { record } = await this.addRecord(input, options);
    return record;
  }

  async addRecord(input: PathmarkRecordDraft, options: AddRecordsOptions = {}): Promise<{ record: PathmarkRecord; created: boolean }> {
    const [result] = await this.addRecords([input], options);
    return result;
  }

  async addRecords(
    inputs: PathmarkRecordDraft[],
    options: AddRecordsOptions = {},
  ): Promise<{ record: PathmarkRecord; created: boolean }[]> {
    await this.ensureReady();
    const now = new Date().toISOString();
    const drafts = inputs.map((input) => {
      const normalizedText = input.text.trim();
      if (!normalizedText) throw new Error("text is required");
      return { input, normalizedText };
    });

    return this.withWriteLock(async () => {
      const db = await this.database();
      if (options.backupFile) {
        await mkdir(path.dirname(options.backupFile), { recursive: true });
        await copyFile(this.config.memoryFile, options.backupFile);
      }

      const findRecord = db.prepare("SELECT * FROM records WHERE id = ?");
      const findDuplicates = options.dedupe
        ? db.prepare("SELECT * FROM records WHERE content_hash = ? AND deleted_at IS NULL ORDER BY updated_at DESC")
        : undefined;
      const results: { record: PathmarkRecord; created: boolean }[] = [];
      const createdRecords: PathmarkRecord[] = [];
      const pending = new Map<string, PathmarkRecord>();
      const pendingHashes = new Map<string, PathmarkRecord[]>();

      for (const { input, normalizedText } of drafts) {
        const id = input.id?.trim() || randomUUID();
        const pendingRecord = pending.get(id);
        if (pendingRecord) {
          results.push({ record: pendingRecord, created: false });
          continue;
        }
        const existing = findRecord.get(id) as IndexedRow | undefined;
        if (existing) {
          results.push({ record: rowToRecord(existing), created: false });
          continue;
        }

        const approval = input.kind === "conclusion" ? input.approval : undefined;
        const baseTags = normalizeTags([
          ...(input.tags ?? []),
          ...(isUnsafeMemoryText(normalizedText) ? [QUARANTINED_MEMORY_TAG] : []),
        ]);
        const record: PathmarkRecord = {
          id,
          kind: input.kind,
          text: normalizedText,
          tags: approval ? normalizeTags(withApprovalTag(baseTags, approval.status)) : baseTags,
          source: input.source?.trim() || "mcp",
          createdAt: input.createdAt ?? now,
          updatedAt: input.updatedAt ?? input.createdAt ?? now,
          ...(input.expiresAt ? { expiresAt: input.expiresAt } : {}),
          ...(input.supersedes ? { supersedes: input.supersedes } : {}),
          ...(input.activity ? { activity: input.activity } : {}),
          ...(approval ? { approval } : {}),
          ...(input.kind === "conclusion" && input.evidenceIds
            ? { evidenceIds: normalizeEvidenceIds(input.evidenceIds) }
            : {}),
        };
        if (findDuplicates) {
          const hash = contentHash(record);
          const pendingDuplicate = pendingHashes.get(hash)?.find((candidate) => canDedupeRecord(record, candidate));
          if (pendingDuplicate) {
            results.push({ record: pendingDuplicate, created: false });
            continue;
          }
          const duplicate = (findDuplicates.all(hash) as unknown as IndexedRow[])
            .map(rowToRecord)
            .find((candidate) => canDedupeRecord(record, candidate));
          if (duplicate) {
            results.push({ record: duplicate, created: false });
            continue;
          }
          pendingHashes.set(hash, [...(pendingHashes.get(hash) ?? []), record]);
        }
        pending.set(id, record);
        createdRecords.push(record);
        results.push({ record, created: true });
      }

      await this.appendMany(createdRecords);
      if (createdRecords.length > 0) {
        indexRecords(db, createdRecords);
        await updateIndexMetadata(db, this.config.memoryFile, currentInvalidRecordCount(db));
      }
      return results;
    });
  }

  async all(options: { includeDeleted?: boolean; kind?: PathmarkRecordKind } = {}): Promise<PathmarkRecord[]> {
    const db = await this.database();
    const clauses: string[] = [];
    const parameters: Array<string | number> = [];
    if (!options.includeDeleted) {
      clauses.push("deleted_at IS NULL");
      clauses.push("(expires_at IS NULL OR expires_at > ?)");
      parameters.push(new Date().toISOString());
    }
    if (options.kind) {
      clauses.push("kind = ?");
      parameters.push(options.kind);
    }
    const where = clauses.length > 0 ? ` WHERE ${clauses.join(" AND ")}` : "";
    const rows = db.prepare(`SELECT * FROM records${where} ORDER BY created_at DESC`).all(...parameters) as unknown as IndexedRow[];
    return rows.map(rowToRecord);
  }

  async listConclusions(input: {
    status?: PathmarkApprovalStatus;
    tags?: string[];
    anyTags?: string[];
    excludeTags?: string[];
    excludeTagPrefixes?: string[];
    limit?: number;
    offset?: number;
    orderBy?: "updatedAt" | "snapshotPriority";
  } = {}): Promise<PathmarkRecord[]> {
    const db = await this.database();
    const status = input.status ?? "approved";
    const tagFilter = normalizeTags(input.tags ?? []);
    const anyTagFilter = normalizeTags(input.anyTags ?? []);
    const excludeTagFilter = normalizeTags(input.excludeTags ?? []);
    const excludePrefixes = (input.excludeTagPrefixes ?? []).map((prefix) => prefix.trim().toLowerCase()).filter(Boolean);
    const clauses = ["kind = 'conclusion'", "deleted_at IS NULL", "(expires_at IS NULL OR expires_at > ?)"];
    const parameters: Array<string | number> = [new Date().toISOString()];
    if (status === "pending") {
      clauses.push("instr(tags_key, ?) > 0");
      parameters.push(`\u001f${APPROVAL_PENDING_TAG}\u001f`);
    } else if (status === "rejected") {
      clauses.push("instr(tags_key, ?) > 0");
      parameters.push(`\u001f${APPROVAL_REJECTED_TAG}\u001f`);
    } else {
      clauses.push("instr(tags_key, ?) = 0", "instr(tags_key, ?) = 0");
      parameters.push(`\u001f${APPROVAL_PENDING_TAG}\u001f`, `\u001f${APPROVAL_REJECTED_TAG}\u001f`);
    }
    for (const tag of tagFilter) {
      clauses.push("instr(tags_key, ?) > 0");
      parameters.push(`\u001f${tag}\u001f`);
    }
    if (anyTagFilter.length > 0) {
      clauses.push(`(${anyTagFilter.map(() => "instr(tags_key, ?) > 0").join(" OR ")})`);
      for (const tag of anyTagFilter) parameters.push(`\u001f${tag}\u001f`);
    }
    for (const tag of excludeTagFilter) {
      clauses.push("instr(tags_key, ?) = 0");
      parameters.push(`\u001f${tag}\u001f`);
    }
    for (const prefix of excludePrefixes) {
      clauses.push("instr(tags_key, ?) = 0");
      parameters.push(`\u001f${prefix}`);
    }
    const limit = Math.max(1, Math.min(input.limit ?? 50, 501));
    const offset = Math.max(0, Math.min(input.offset ?? 0, 1_000_000));
    const orderSql =
      input.orderBy === "snapshotPriority"
        ? `CASE
             WHEN instr(tags_key, char(31)||'pinned'||char(31)) > 0 THEN 4
             WHEN instr(tags_key, char(31)||'decision'||char(31)) > 0
               OR instr(tags_key, char(31)||'constraint'||char(31)) > 0
               OR instr(tags_key, char(31)||'gotcha'||char(31)) > 0
               OR instr(tags_key, char(31)||'section:decisions'||char(31)) > 0
               OR instr(tags_key, char(31)||'section:gotchas'||char(31)) > 0 THEN 3
             WHEN instr(tags_key, char(31)||'architecture'||char(31)) > 0
               OR instr(tags_key, char(31)||'preference'||char(31)) > 0
               OR instr(tags_key, char(31)||'account'||char(31)) > 0
               OR instr(tags_key, char(31)||'section:architecture'||char(31)) > 0
               OR instr(tags_key, char(31)||'section:preferences'||char(31)) > 0
               OR instr(tags_key, char(31)||'section:accounts'||char(31)) > 0 THEN 2
             ELSE 1
           END DESC, updated_at DESC`
        : "updated_at DESC";
    const rows = db
      .prepare(`SELECT * FROM records WHERE ${clauses.join(" AND ")} ORDER BY ${orderSql} LIMIT ? OFFSET ?`)
      .all(...parameters, limit, offset) as unknown as IndexedRow[];
    return rows.map(rowToRecord);
  }

  async proposeConclusion(
    input: Omit<PathmarkRecordDraft, "kind" | "approval">,
    options: AddRecordsOptions = {},
  ): Promise<{ record: PathmarkRecord; created: boolean }> {
    const proposedAt = input.createdAt ?? new Date().toISOString();
    return this.addRecord(
      {
        ...input,
        kind: "conclusion",
        createdAt: proposedAt,
        approval: { status: "pending", proposedAt },
      },
      options,
    );
  }

  async decideConclusion(
    id: string,
    status: "approved" | "rejected",
    patch: {
      text?: string;
      tags?: string[];
      evidenceIds?: string[];
      decidedBy?: string;
      note?: string;
      inheritPlacement?: boolean;
      /** Decide only if the proposal and these records (id -> updatedAt) are still the revisions the decider saw. */
      expect?: { updatedAt: string; records?: Record<string, string> };
    } = {},
  ): Promise<PathmarkRecord | undefined> {
    await this.ensureReady();
    return this.withWriteLock(async () => {
      const db = await this.database();
      const row = db.prepare("SELECT * FROM records WHERE id = ? AND deleted_at IS NULL").get(id) as IndexedRow | undefined;
      if (!row) return undefined;
      const existing = rowToRecord(row);
      if (existing.kind !== "conclusion") throw new Error("Only conclusions can be approved or rejected");
      if (patch.expect) {
        if (existing.updatedAt !== patch.expect.updatedAt) throw new StaleDecisionError(`${id} changed after it was reviewed`);
        for (const [recordId, seen] of Object.entries(patch.expect.records ?? {})) {
          const current = db.prepare("SELECT updated_at FROM records WHERE id = ? AND deleted_at IS NULL").get(recordId) as { updated_at: string } | undefined;
          if (current?.updated_at !== seen) throw new StaleDecisionError(`${recordId} changed after the review saw it`);
        }
      }
      const currentStatus = conclusionApprovalStatus(existing);
      if (currentStatus === status) return existing;
      if (currentStatus !== "pending") throw new Error(`Conclusion is ${currentStatus}; only pending conclusions can be decided`);

      const text = patch.text === undefined ? existing.text : patch.text.trim();
      if (!text) throw new Error("text is required");
      if (status === "approved" && isUnsafeMemoryText(text)) {
        throw new Error("Unsafe or instruction-like text cannot be approved as durable memory");
      }
      const now = new Date().toISOString();
      const baseTags = patch.tags === undefined ? existing.tags : patch.tags;
      const safeTags = memorySafetyTags(baseTags, text);
      const tags = normalizeTags(withApprovalTag(safeTags, status));
      const changed = text !== existing.text || tags.join("\u001f") !== existing.tags.join("\u001f");
      const previous: PathmarkRecordVersion = {
        text: existing.text,
        tags: existing.tags,
        source: existing.source,
        updatedAt: existing.updatedAt,
      };
      const mergedEvidenceIds =
        patch.evidenceIds !== undefined
          ? normalizeEvidenceIds([...(existing.evidenceIds ?? []), ...patch.evidenceIds])
          : existing.evidenceIds;
      const updated: PathmarkRecord = {
        ...existing,
        text,
        tags,
        updatedAt: now,
        ...(mergedEvidenceIds && mergedEvidenceIds.length > 0 ? { evidenceIds: mergedEvidenceIds } : {}),
        approval: {
          status,
          proposedAt: existing.approval?.proposedAt ?? existing.createdAt,
          decidedAt: now,
          ...(patch.decidedBy?.trim() ? { decidedBy: patch.decidedBy.trim() } : {}),
          ...(patch.note?.trim() ? { note: patch.note.trim() } : {}),
        },
        ...(changed ? { history: [...(existing.history ?? []), previous].slice(-50) } : {}),
      };
      const replacements = new Map<string, PathmarkRecord>([[id, updated]]);
      if (status === "approved" && existing.supersedes) {
        const originalRow = db.prepare("SELECT * FROM records WHERE id = ? AND deleted_at IS NULL").get(existing.supersedes) as IndexedRow | undefined;
        // The conclusion this replaces is gone (replaced by another approval, deleted, or never synced here):
        // approving would act on a stale view, so it needs a fresh review instead.
        if (!originalRow) {
          // Name the live fact that took its place, so the proposal can be re-staged against it.
          let current = existing.supersedes;
          for (let hop = 0; hop < 20; hop += 1) {
            const row = db.prepare("SELECT * FROM records WHERE id = ?").get(current) as IndexedRow | undefined;
            const next = row ? rowToRecord(row).supersededBy : undefined;
            if (!next) break;
            current = next;
          }
          const live = current !== existing.supersedes ? ` It was replaced by ${current}; re-stage the proposal against that one.` : "";
          throw new Error(`The conclusion this proposal replaces (${existing.supersedes}) is no longer live; review it again.${live}`);
        }
        const original = rowToRecord(originalRow);
        if (patch.inheritPlacement ?? patch.tags === undefined) {
          // Without explicit tags from the reviewer, the replacement takes the original's current placement (wiki
          // page, client page, section), read under this lock: a move made after the proposal was written is kept.
          const isPlacement = (tag: string) => /^(wiki|wiki-private|section):/.test(tag);
          const placed = normalizeTags([...updated.tags.filter((tag) => !isPlacement(tag)), ...original.tags.filter(isPlacement)]);
          replacements.set(id, { ...updated, tags: placed });
        }
        replacements.set(original.id, { ...original, supersededBy: id, deletedAt: now, updatedAt: now });
      }
      await this.rewriteRecords(replacements);
      indexRecords(db, [...replacements.values()]);
      deleteEmbeddingsForIds(db, [...replacements.keys()]);
      await updateIndexMetadata(db, this.config.memoryFile, currentInvalidRecordCount(db));
      return replacements.get(id) ?? updated;
    });
  }

  async count(): Promise<number> {
    const db = await this.database();
    const row = db.prepare("SELECT COUNT(*) AS count FROM records").get() as { count: number };
    return Number(row.count);
  }

  async recordsWithTags(tags: string[], options: { kind?: PathmarkRecordKind; limit?: number } = {}): Promise<PathmarkRecord[]> {
    const db = await this.database();
    const tagFilter = normalizeTags(tags);
    const { sql: filterSql, parameters } = recordFilters({ tagFilter, kind: options.kind });
    const limit = Math.max(1, Math.min(options.limit ?? 5000, 10_000));
    const rows = db
      .prepare(`SELECT records.* FROM records WHERE deleted_at IS NULL AND (expires_at IS NULL OR expires_at > ?)${filterSql} ORDER BY created_at DESC LIMIT ?`)
      .all(new Date().toISOString(), ...parameters, limit) as unknown as IndexedRow[];
    return rows.map(rowToRecord);
  }

  async enforceActivityRetention(options: {
    retentionDays: number;
    maxRecords: number;
  }): Promise<ActivityRetentionResult> {
    const retentionDays = Math.max(0, options.retentionDays);
    const maxRecords = Math.max(0, Math.min(options.maxRecords, 100_000));
    const db = await this.database();
    const now = Date.now();
    const lastPrunedAt = Number.parseInt(getMeta(db, ACTIVITY_PRUNED_AT_KEY) ?? "0", 10);
    const countRow = db
      .prepare("SELECT COUNT(*) AS count FROM records WHERE instr(tags_key, ?) > 0")
      .get(`\u001f${ACTIVITY_TAG}\u001f`) as { count: number };
    const count = Number(countRow.count);
    const overLimit = maxRecords > 0 && count > maxRecords;
    const due = !Number.isFinite(lastPrunedAt) || now - lastPrunedAt >= ACTIVITY_PRUNE_INTERVAL_MS;
    if (!overLimit && !due) return { applied: false, removedRecords: 0 };

    return this.withWriteLock(async () => {
      const raw = await readFile(this.config.memoryFile, "utf8");
      const parsed = parseJsonl(raw);
      const cutoff = retentionDays > 0 ? now - retentionDays * 24 * 60 * 60 * 1_000 : undefined;
      const eligible = parsed.records
        .filter((record) => record.tags.includes(ACTIVITY_TAG))
        .filter((record) => !record.deletedAt)
        .filter((record) => !record.expiresAt || Date.parse(record.expiresAt) > now)
        .filter((record) => cutoff === undefined || Date.parse(record.createdAt) >= cutoff)
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
      const retained = new Set((maxRecords > 0 ? eligible.slice(0, maxRecords) : eligible).map((record) => record.id));
      const removedIds = new Set(
        parsed.records
          .filter((record) => record.tags.includes(ACTIVITY_TAG) && !retained.has(record.id))
          .map((record) => record.id),
      );

      if (removedIds.size === 0) {
        setMeta(db, ACTIVITY_PRUNED_AT_KEY, String(now));
        return { applied: false, removedRecords: 0 };
      }

      const lines = raw.split("\n").filter((line) => {
        if (!line.trim()) return false;
        const record = parseRecordLine(line);
        return !record || !removedIds.has(record.id);
      });
      const tmp = path.join(this.config.storeDir, `.memory.activity-retention.${randomUUID()}.tmp`);
      await writeAtomic(tmp, this.config.memoryFile, lines.length > 0 ? `${lines.join("\n")}\n` : "");
      const kept = parsed.records.filter((record) => !removedIds.has(record.id));
      replaceIndexRecords(db, kept);
      pruneOrphanEmbeddings(db);
      await updateIndexMetadata(db, this.config.memoryFile, parsed.invalidRecordCount);
      setMeta(db, ACTIVITY_PRUNED_AT_KEY, String(now));
      return { applied: true, removedRecords: removedIds.size };
    });
  }

  async health(): Promise<StoreHealth> {
    const db = await this.database();
    return {
      indexFile: this.indexFile,
      invalidRecordCount: currentInvalidRecordCount(db),
    };
  }

  async delete(id: string): Promise<PathmarkRecord | undefined> {
    await this.ensureReady();
    return this.withWriteLock(async () => {
      const db = await this.database();
      const row = db.prepare("SELECT * FROM records WHERE id = ? AND deleted_at IS NULL").get(id) as IndexedRow | undefined;
      if (!row) return undefined;

      const existing = rowToRecord(row);
      const now = new Date().toISOString();
      const deleted = { ...existing, deletedAt: now, updatedAt: now };
      await this.rewriteRecord(id, deleted);
      indexRecords(db, [deleted]);
      deleteEmbeddingsForIds(db, [id]);
      await updateIndexMetadata(db, this.config.memoryFile, currentInvalidRecordCount(db));
      return deleted;
    });
  }

  async deleteMany(ids: string[]): Promise<number> {
    const selectedIds = [...new Set(ids.map((id) => id.trim()).filter(Boolean))];
    if (selectedIds.length === 0) return 0;
    await this.ensureReady();
    return this.withWriteLock(async () => {
      const db = await this.database();
      const find = db.prepare("SELECT * FROM records WHERE id = ? AND deleted_at IS NULL");
      const now = new Date().toISOString();
      const replacements = new Map<string, PathmarkRecord>();

      for (const id of selectedIds) {
        const row = find.get(id) as IndexedRow | undefined;
        if (!row) continue;
        const existing = rowToRecord(row);
        replacements.set(id, { ...existing, deletedAt: now, updatedAt: now });
      }
      if (replacements.size === 0) return 0;

      await this.rewriteRecords(replacements);
      indexRecords(db, [...replacements.values()]);
      deleteEmbeddingsForIds(db, [...replacements.keys()]);
      await updateIndexMetadata(db, this.config.memoryFile, currentInvalidRecordCount(db));
      return replacements.size;
    });
  }

  async get(id: string, options: { includeDeleted?: boolean } = {}): Promise<PathmarkRecord | undefined> {
    const db = await this.database();
    const row = db.prepare(`SELECT * FROM records WHERE id = ?${options.includeDeleted ? "" : " AND deleted_at IS NULL"}`).get(id) as
      | IndexedRow
      | undefined;
    return row ? rowToRecord(row) : undefined;
  }

  async getMany(ids: string[], options: { includeDeleted?: boolean } = {}): Promise<Map<string, PathmarkRecord>> {
    const selectedIds = [...new Set(ids.map((id) => id.trim()).filter(Boolean))];
    const records = new Map<string, PathmarkRecord>();
    if (selectedIds.length === 0) return records;

    const db = await this.database();
    const find = db.prepare(`SELECT * FROM records WHERE id = ?${options.includeDeleted ? "" : " AND deleted_at IS NULL"}`);
    for (const id of selectedIds) {
      const row = find.get(id) as IndexedRow | undefined;
      if (row) records.set(id, rowToRecord(row));
    }
    return records;
  }

  async searchByIds(input: {
    ids: string[];
    query: string;
    tags?: string[];
    kind?: PathmarkRecordKind;
  }): Promise<SearchResult[]> {
    const ids = [...new Set(input.ids.map((id) => id.trim()).filter(Boolean))].slice(0, 10_000);
    if (ids.length === 0) return [];
    const db = await this.database();
    const now = new Date().toISOString();
    const tagFilter = normalizeTags(input.tags ?? []);
    const queryTerms = tokenizeSearchText(input.query);
    const find = db.prepare(
      "SELECT * FROM records WHERE id = ? AND deleted_at IS NULL AND (expires_at IS NULL OR expires_at > ?)",
    );
    const results: SearchResult[] = [];
    const matchedRows: Array<{ record: PathmarkRecord; contentHash: string }> = [];

    for (const id of ids) {
      const row = find.get(id, now) as IndexedRow | undefined;
      if (!row) continue;
      const record = rowToRecord(row);
      if (input.kind && record.kind !== input.kind) continue;
      if (tagFilter.some((tag) => !record.tags.includes(tag))) continue;
      if (!isRecallableRecord(record)) continue;
      matchedRows.push({ record, contentHash: row.content_hash });
      results.push(scoreRecord(record, queryTerms));
    }

    const embeddingModel = input.query.trim() ? effectiveEmbeddingModel(this.config) : undefined;
    if (!embeddingModel || matchedRows.length === 0) return results;

    const hasRow = db.prepare("SELECT 1 FROM record_embeddings WHERE model = ? LIMIT 1").get(embeddingModel);
    if (!hasRow) return results;
    let queryVector: Float32Array;
    try {
      [queryVector] = await embedTexts(this.config, [input.query], {
        purpose: "query",
        timeoutMs: this.config.embeddingTimeoutMs ?? 5_000,
      });
    } catch {
      return results;
    }
    if (!queryVector || queryVector.length === 0) return results;

    const findEmbedding = db.prepare(
      "SELECT vector FROM record_embeddings WHERE record_id = ? AND model = ? AND content_hash = ?",
    );
    const semanticById = new Map<string, number>();
    for (const { record, contentHash } of matchedRows) {
      const embRow = findEmbedding.get(record.id, embeddingModel, contentHash) as { vector?: Uint8Array } | undefined;
      if (!embRow || !(embRow.vector instanceof Uint8Array)) continue;
      const similarity = cosineSimilarityNormalized(queryVector, decodeVector(embRow.vector));
      if (similarity >= SEMANTIC_MIN_SIMILARITY) semanticById.set(record.id, similarity);
    }
    if (semanticById.size === 0) return results;

    const lexicalMatched = results
      .filter((item) => item.matchedTerms.length > 0)
      .sort((a, b) => b.score - a.score || b.record.createdAt.localeCompare(a.record.createdAt));
    const semanticRanked = matchedRows
      .filter(({ record }) => semanticById.has(record.id))
      .map(({ record }) => ({ record, similarity: semanticById.get(record.id)! }))
      .sort((a, b) => b.similarity - a.similarity || b.record.updatedAt.localeCompare(a.record.updatedAt));
    const fused = fuseLexicalAndSemantic(lexicalMatched, semanticRanked, results.length);
    const fusedIds = new Set(fused.map((item) => item.record.id));
    for (const item of results) {
      if (!fusedIds.has(item.record.id)) fused.push(item);
    }
    return fused;
  }

  async update(
    id: string,
    patch: { text?: string; tags?: string[]; source?: string; expiresAt?: string | null },
  ): Promise<PathmarkRecord | undefined> {
    await this.ensureReady();
    return this.withWriteLock(async () => {
      const db = await this.database();
      const row = db.prepare("SELECT * FROM records WHERE id = ? AND deleted_at IS NULL").get(id) as IndexedRow | undefined;
      if (!row) return undefined;
      const existing = rowToRecord(row);
      const text = patch.text === undefined ? existing.text : patch.text.trim();
      if (!text) throw new Error("text is required");
      const previous: PathmarkRecordVersion = {
        text: existing.text,
        tags: existing.tags,
        source: existing.source,
        updatedAt: existing.updatedAt,
      };
      const requestedTags = patch.tags === undefined ? existing.tags : normalizeTags(patch.tags);
      // Edited text is no longer what was captured: drop the capture markers that make a record count as
      // the user's verbatim words (checked here, under the write lock, whatever the caller passed).
      const replacementTags = text !== existing.text ? requestedTags.filter((tag) => !CAPTURE_MARKER_TAGS.has(tag)) : requestedTags;
      const safeTags = memorySafetyTags(replacementTags, text);
      const approvalStatus = conclusionApprovalStatus(existing);
      const updated: PathmarkRecord = {
        ...existing,
        text,
        tags: approvalStatus ? normalizeTags(withApprovalTag(safeTags, approvalStatus)) : normalizeTags(safeTags),
        source: patch.source?.trim() || existing.source,
        updatedAt: new Date().toISOString(),
        history: [...(existing.history ?? []), previous].slice(-50),
      };
      if (patch.expiresAt === null) delete updated.expiresAt;
      else if (patch.expiresAt !== undefined) updated.expiresAt = patch.expiresAt;
      await this.rewriteRecords(new Map([[id, updated]]));
      indexRecords(db, [updated]);
      deleteEmbeddingsForIds(db, [id]);
      await updateIndexMetadata(db, this.config.memoryFile, currentInvalidRecordCount(db));
      return updated;
    });
  }

  async updateActivities(updates: Map<string, PathmarkActivity>): Promise<number> {
    if (updates.size === 0) return 0;
    await this.ensureReady();
    return this.withWriteLock(async () => {
      const db = await this.database();
      const find = db.prepare("SELECT * FROM records WHERE id = ? AND deleted_at IS NULL");
      const replacements = new Map<string, PathmarkRecord>();
      const now = new Date().toISOString();
      for (const [id, activity] of updates) {
        const row = find.get(id) as IndexedRow | undefined;
        if (!row) continue;
        const existing = rowToRecord(row);
        if (!existing.activity) continue;
        replacements.set(id, { ...existing, activity, updatedAt: now });
      }
      if (replacements.size === 0) return 0;
      await this.rewriteRecords(replacements);
      indexRecords(db, [...replacements.values()]);
      deleteEmbeddingsForIds(db, [...replacements.keys()]);
      await updateIndexMetadata(db, this.config.memoryFile, currentInvalidRecordCount(db));
      return replacements.size;
    });
  }

  /**
   * Merge full records from another copy of the store (an export made with --include-deleted).
   * New ids are added as they are, tombstones included, so a delete is never resurrected later.
   * For an id both copies hold, the version with the later updatedAt wins: approvals, edits,
   * supersessions and deletes made on one machine reach the other.
   */
  async mergeRecords(rawIncoming: unknown[]): Promise<{ added: number; updated: number; unchanged: number }> {
    // Validate and normalize every record with the canonical reader before the first write:
    // approval tags are recomputed (a pending record never reaches recall untagged) and unsafe text is quarantined.
    const incoming = rawIncoming.map((value, index) => {
      const record = parseMergeRecord(value);
      if (!record) throw new Error(`Invalid Pathmark record at position ${index + 1}; nothing was merged`);
      return record;
    });
    await this.ensureReady();
    return this.withWriteLock(async () => {
      const db = await this.database();
      const findRecord = db.prepare("SELECT * FROM records WHERE id = ?");
      const replacements = new Map<string, PathmarkRecord>();
      const additions = new Map<string, PathmarkRecord>();
      let unchanged = 0;
      for (const record of incoming) {
        const pending = additions.get(record.id) ?? replacements.get(record.id);
        const row = pending ? undefined : (findRecord.get(record.id) as IndexedRow | undefined);
        const current = pending ?? (row ? rowToRecord(row) : undefined);
        if (!current) {
          additions.set(record.id, record);
        } else if (isNewerVersion(record, current)) {
          if (additions.has(record.id)) additions.set(record.id, record);
          else replacements.set(record.id, record);
        } else {
          unchanged += 1;
        }
      }
      if (replacements.size > 0 || additions.size > 0) {
        await this.rewriteRecords(replacements, [...additions.values()]);
        indexRecords(db, [...replacements.values(), ...additions.values()]);
        deleteEmbeddingsForIds(db, [...replacements.keys()]);
        await updateIndexMetadata(db, this.config.memoryFile, currentInvalidRecordCount(db));
      }
      return { added: additions.size, updated: replacements.size, unchanged };
    });
  }

  async supersede(
    id: string,
    input: PathmarkRecordDraft,
    options: { requireStatus?: "pending" | "approved"; requireUpdatedAt?: string } = {},
  ): Promise<PathmarkRecord | undefined> {
    await this.ensureReady();
    return this.withWriteLock(async () => {
      const db = await this.database();
      const row = db.prepare("SELECT * FROM records WHERE id = ? AND deleted_at IS NULL").get(id) as IndexedRow | undefined;
      if (!row) return undefined;
      const existing = rowToRecord(row);
      // Checked under the write lock, so a status that changed since the caller looked (an approval) is honoured.
      if (options.requireStatus && conclusionApprovalStatus(existing) !== options.requireStatus) return undefined;
      // The exact revision the caller based its decision on: any edit since then (a sync, a person) wins.
      if (options.requireUpdatedAt && existing.updatedAt !== options.requireUpdatedAt) return undefined;
      const now = new Date().toISOString();
      const approval = input.kind === "conclusion" ? input.approval : undefined;
      const baseTags = memorySafetyTags(input.tags ?? existing.tags, input.text);
      const replacement: PathmarkRecord = {
        id: input.id?.trim() || randomUUID(),
        kind: input.kind,
        text: input.text.trim(),
        tags: approval ? normalizeTags(withApprovalTag(baseTags, approval.status)) : normalizeTags(baseTags),
        source: input.source?.trim() || existing.source,
        createdAt: input.createdAt ?? now,
        updatedAt: input.updatedAt ?? now,
        supersedes: id,
        ...(input.expiresAt ? { expiresAt: input.expiresAt } : {}),
        ...(input.activity ? { activity: input.activity } : {}),
        ...(approval ? { approval } : {}),
        ...(input.kind === "conclusion" && input.evidenceIds
          ? { evidenceIds: normalizeEvidenceIds(input.evidenceIds) }
          : {}),
      };
      if (!replacement.text) throw new Error("text is required");
      const superseded: PathmarkRecord = { ...existing, supersededBy: replacement.id, deletedAt: now, updatedAt: now };
      await this.rewriteRecords(new Map([[id, superseded]]), [replacement]);
      indexRecords(db, [superseded, replacement]);
      deleteEmbeddingsForIds(db, [id]);
      await updateIndexMetadata(db, this.config.memoryFile, currentInvalidRecordCount(db));
      return replacement;
    });
  }

  async diagnose(): Promise<StoreDiagnosis> {
    const [records, health] = await Promise.all([this.all({ includeDeleted: true }), this.health()]);
    return diagnoseRecords(records, health.invalidRecordCount, health.indexFile);
  }

  async purge(options: PurgeOptions): Promise<StoreMaintenanceResult> {
    if (!hasPurgeSelector(options)) throw new Error("Hard purge requires id, tags, namespace, source, or before");
    await this.ensureReady();
    return this.withWriteLock(async () => {
      const raw = await readFile(this.config.memoryFile, "utf8");
      const parsed = parseJsonl(raw);
      const matches = parsed.records.filter((record) => matchesPurge(record, options));
      const kept = parsed.records.filter((record) => !matchesPurge(record, options));
      if (options.dryRun !== false || matches.length === 0) {
        return maintenanceResult(parsed.records, parsed.invalidRecordCount, this.indexFile, matches.length, false);
      }
      const backupFile = await this.createBackup();
      await this.replaceCanonical(kept);
      const db = await this.database();
      replaceIndexRecords(db, kept);
      pruneOrphanEmbeddings(db);
      await updateIndexMetadata(db, this.config.memoryFile, 0);
      return maintenanceResult(kept, 0, this.indexFile, matches.length, true, backupFile);
    });
  }

  async compact(options: CompactOptions = {}): Promise<StoreMaintenanceResult> {
    await this.ensureReady();
    return this.withWriteLock(async () => {
      const raw = await readFile(this.config.memoryFile, "utf8");
      const parsed = parseJsonl(raw);
      const compacted = compactRecords(parsed.records, {
        dedupe: options.dedupe !== false,
        dropDeleted: options.dropDeleted !== false,
        retentionDays: options.retentionDays ?? this.config.retentionDays,
        tombstoneDays: options.tombstoneDays ?? 0,
      });
      const removed = parsed.records.length - compacted.length + parsed.invalidRecordCount;
      if (options.dryRun !== false) {
        return maintenanceResult(parsed.records, parsed.invalidRecordCount, this.indexFile, removed, false);
      }
      if (removed === 0) {
        const db = await this.database();
        pruneOrphanEmbeddings(db);
        const vacuumed = options.vacuum === true || shouldVacuumIndex(db) ? vacuumIndex(db) : false;
        return {
          ...maintenanceResult(parsed.records, parsed.invalidRecordCount, this.indexFile, 0, vacuumed),
          ...(vacuumed ? { vacuumed: true } : {}),
        };
      }
      const backupFile = await this.createBackup();
      await this.replaceCanonical(compacted);
      const db = await this.database();
      replaceIndexRecords(db, compacted);
      pruneOrphanEmbeddings(db);
      await updateIndexMetadata(db, this.config.memoryFile, 0);
      const vacuumed = vacuumIndex(db);
      return {
        ...maintenanceResult(compacted, 0, this.indexFile, removed, true, backupFile),
        ...(vacuumed ? { vacuumed: true } : {}),
      };
    });
  }

  async applyAliases(options: { dryRun?: boolean } = {}): Promise<AliasApplyResult> {
    await this.ensureReady();
    const aliases = projectAliases(this.config.storeDir);
    const aliasCount = Object.keys(aliases).length;
    if (aliasCount === 0) {
      return { applied: false, updatedRecords: 0, aliasesLoaded: 0, byAlias: {} };
    }
    return this.withWriteLock(async () => {
      const raw = await readFile(this.config.memoryFile, "utf8");
      const parsed = parseJsonl(raw);
      const now = new Date().toISOString();
      const byAlias: Record<string, number> = {};
      const replacements = new Map<string, PathmarkRecord>();
      for (const record of parsed.records) {
        if (record.deletedAt) continue;
        let changed = false;
        const nextTags: string[] = [];
        for (const tag of record.tags) {
          if (tag.startsWith("project:")) {
            const name = tag.slice("project:".length);
            if (Object.hasOwn(aliases, name) && aliases[name] !== name) {
              const target = `project:${aliases[name]}`;
              nextTags.push(target);
              byAlias[`${name}->${aliases[name]}`] = (byAlias[`${name}->${aliases[name]}`] ?? 0) + 1;
              changed = true;
              continue;
            }
          }
          nextTags.push(tag);
        }
        if (!changed) continue;
        replacements.set(record.id, {
          ...record,
          tags: normalizeTags(nextTags),
          updatedAt: now > record.updatedAt ? now : record.updatedAt,
        });
      }
      if (options.dryRun !== false || replacements.size === 0) {
        return { applied: false, updatedRecords: replacements.size, aliasesLoaded: aliasCount, byAlias };
      }
      const backupFile = await this.createBackup();
      // Rewrite matched records in place so unrelated malformed JSONL lines are never silently dropped.
      await this.rewriteRecords(replacements);
      const db = await this.database();
      indexRecords(db, [...replacements.values()]);
      deleteEmbeddingsForIds(db, [...replacements.keys()]);
      await updateIndexMetadata(db, this.config.memoryFile, parsed.invalidRecordCount);
      return { applied: true, updatedRecords: replacements.size, aliasesLoaded: aliasCount, byAlias, backupFile };
    });
  }

  async syncEmbeddings(options: {
    limit?: number;
    kind?: PathmarkRecordKind;
    namespace?: string;
    allNamespaces?: boolean;
    allowRemoteMultiNamespace?: boolean;
    batchSize?: number;
    dryRun?: boolean;
  } = {}): Promise<EmbeddingSyncResult> {
    const model = effectiveEmbeddingModel(this.config);
    if (!model) throw new Error("PATHMARK_EMBEDDING_PROVIDER and PATHMARK_EMBEDDING_MODEL must be configured");
    if (options.allNamespaces && this.config.embeddingProvider !== "command" && !isLoopbackUrl(this.config.embeddingUrl) && !options.allowRemoteMultiNamespace) {
      throw new Error("Refusing --all-namespaces against a non-loopback embedding endpoint; pass --namespace=NAME or --allow-remote-multi-namespace.");
    }
    const db = await this.database();
    const dryRun = options.dryRun === true;
    const limit = Math.max(1, Math.min(Math.trunc(options.limit ?? 500), 50_000));
    const batchSize = Math.max(1, Math.min(Math.trunc(options.batchSize ?? 32), 128));
    const now = new Date().toISOString();

    const targetNamespace = options.allNamespaces
      ? undefined
      : options.namespace
        ? namespaceTag(options.namespace)
        : this.config.defaultNamespace
          ? namespaceTag(this.config.defaultNamespace)
          : null; // null = unnamespaced records only

    const scopeClauses: string[] = [];
    const scopeParams: Array<string | number> = [];
    if (options.kind) {
      scopeClauses.push("records.kind = ?");
      scopeParams.push(options.kind);
    }
    if (targetNamespace === null) {
      scopeClauses.push("instr(records.tags_key, ?) = 0");
      scopeParams.push("\u001fnamespace:");
    } else if (typeof targetNamespace === "string") {
      scopeClauses.push("instr(records.tags_key, ?) > 0");
      scopeParams.push(`\u001f${targetNamespace}\u001f`);
    }
    const scopeSql = scopeClauses.length > 0 ? ` AND ${scopeClauses.join(" AND ")}` : "";

    const missingRows = db
      .prepare(
        `SELECT records.id, records.text, records.tags_json, records.content_hash
         FROM records
         LEFT JOIN record_embeddings e ON e.record_id = records.id AND e.model = ?
         WHERE records.deleted_at IS NULL
           AND (records.expires_at IS NULL OR records.expires_at > ?)
           AND NOT (records.kind = 'conclusion' AND (instr(records.tags_key, ?) > 0 OR instr(records.tags_key, ?) > 0))
           AND (e.record_id IS NULL OR e.content_hash != records.content_hash)${scopeSql}
         ORDER BY records.priority DESC, records.updated_at DESC`,
      )
      .all(model, now, `\u001f${APPROVAL_PENDING_TAG}\u001f`, `\u001f${APPROVAL_REJECTED_TAG}\u001f`, ...scopeParams) as Array<{
      id: string;
      text: string;
      tags_json: string;
      content_hash: string;
    }>;

    const totalRow = db
      .prepare(
        `SELECT COUNT(*) AS count FROM records
         WHERE deleted_at IS NULL AND (expires_at IS NULL OR expires_at > ?)
           AND NOT (kind = 'conclusion' AND (instr(tags_key, ?) > 0 OR instr(tags_key, ?) > 0))${scopeSql}`,
      )
      .get(now, `\u001f${APPROVAL_PENDING_TAG}\u001f`, `\u001f${APPROVAL_REJECTED_TAG}\u001f`, ...scopeParams) as { count: number };
    const skipped = Math.max(0, (totalRow?.count ?? 0) - missingRows.length);

    let pruned = 0;
    if (!dryRun) {
      pruned = pruneOrphanEmbeddings(db, model);
    }

    // Filter out ambiguous (multi-namespace) or out-of-scope rows BEFORE applying `limit` and computing `remaining`,
    // so an ambiguous high-priority record can never consume the batch slot and stall eligible rows behind it.
    const eligibleRows = missingRows.filter((row) => {
      const nsKey = extractNamespaceKey(row.tags_json);
      if (nsKey === "ambiguous") return false;
      if (typeof targetNamespace === "string" && nsKey !== targetNamespace) return false;
      return true;
    });
    const toProcess = eligibleRows.slice(0, limit);
    if (dryRun || toProcess.length === 0) {
      return {
        model,
        embedded: 0,
        skipped,
        pruned,
        remaining: eligibleRows.length,
        dryRun,
      };
    }

    const byNamespace = new Map<string, typeof toProcess>();
    for (const row of toProcess) {
      const nsKey = extractNamespaceKey(row.tags_json);
      const group = byNamespace.get(nsKey) ?? [];
      group.push(row);
      byNamespace.set(nsKey, group);
    }

    const upsert = db.prepare(
      `INSERT INTO record_embeddings(record_id, model, content_hash, dims, vector, updated_at)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(record_id, model) DO UPDATE SET
         content_hash = excluded.content_hash,
         dims = excluded.dims,
         vector = excluded.vector,
         updated_at = excluded.updated_at`,
    );
    let embedded = 0;
    for (const group of byNamespace.values()) {
      for (let offset = 0; offset < group.length; offset += batchSize) {
        const batch = group.slice(offset, offset + batchSize);
        const texts = batch.map((row) => embeddingTextForRow(row.text, row.tags_json));
        const vectors = await embedTexts(this.config, texts, {
          purpose: "document",
          timeoutMs: Math.max(this.config.embeddingTimeoutMs ?? 5_000, 30_000),
        });
        const stamp = new Date().toISOString();
        db.exec("BEGIN IMMEDIATE");
        try {
          for (let index = 0; index < batch.length; index += 1) {
            const row = batch[index];
            const vec = vectors[index];
            upsert.run(row.id, model, row.content_hash, vec.length, encodeVector(vec), stamp);
            embedded += 1;
          }
          db.exec("COMMIT");
        } catch (error) {
          db.exec("ROLLBACK");
          throw error;
        }
      }
    }

    return {
      model,
      embedded,
      skipped,
      pruned,
      remaining: Math.max(0, eligibleRows.length - embedded),
      dryRun: false,
    };
  }

  async backup(destination?: string): Promise<string> {
    await this.ensureReady();
    return this.withWriteLock(() => this.createBackup(destination));
  }

  async exportTo(
    destination: string,
    options: { tags?: string[]; namespace?: string; kind?: PathmarkRecordKind; includeDeleted?: boolean; encrypted?: boolean } = {},
  ): Promise<{ file: string; recordCount: number }> {
    const records = await this.all({ includeDeleted: options.includeDeleted, kind: options.kind });
    const requiredTags = normalizeTags([...(options.tags ?? []), ...(options.namespace ? [namespaceTag(options.namespace)] : [])]);
    const filtered = requiredTags.length === 0 ? records : records.filter((record) => requiredTags.every((tag) => record.tags.includes(tag)));
    const file = path.resolve(destination);
    await mkdir(path.dirname(file), { recursive: true });
    const body = filtered.length > 0 ? `${filtered.map((record) => JSON.stringify(record)).join("\n")}\n` : "";
    const output = options.encrypted ? await encryptPortableExport(body, this.config.exportEncryptionKey ?? "") : body;
    await writeFile(file, output, "utf8");
    return { file, recordCount: filtered.length };
  }

  async search(input: {
    query: string;
    limit?: number;
    tags?: string[];
    kind?: PathmarkRecordKind;
  }): Promise<SearchResult[]> {
    const queryTerms = tokenizeSearchText(input.query);
    const tagFilter = normalizeTags(input.tags ?? []);
    const limit = Math.max(1, Math.min(input.limit ?? this.config.maxSearchResults, 50));
    const db = await this.database();
    const { sql: filterSql, parameters: filterParameters } = recordFilters({ tagFilter, kind: input.kind });

    if (queryTerms.length === 0) {
      const rows = db
        .prepare(`SELECT records.* FROM records WHERE deleted_at IS NULL AND (expires_at IS NULL OR expires_at > ?)${filterSql} ORDER BY created_at DESC LIMIT ?`)
        .all(new Date().toISOString(), ...filterParameters, limit) as unknown as IndexedRow[];
      return rows.map((row) => ({ record: rowToRecord(row), score: 1, matchedTerms: [] }));
    }

    const match = queryTerms.map((term) => `"${term.replaceAll('"', '""')}"`).join(" OR ");
    const candidateLimit = Math.min(SEARCH_CANDIDATE_LIMIT, Math.max(100, limit * 10));
    const rows = db
      .prepare(
        `SELECT records.*, bm25(records_fts) AS fts_rank
         FROM records_fts
         JOIN records ON records.row_id = records_fts.rowid
         WHERE records_fts MATCH ? AND records.deleted_at IS NULL AND (records.expires_at IS NULL OR records.expires_at > ?)${filterSql}
         ORDER BY fts_rank ASC, records.priority DESC, records.created_at DESC
         LIMIT ?`,
      )
      .all(match, new Date().toISOString(), ...filterParameters, candidateLimit) as unknown as Array<IndexedRow & { fts_rank: number }>;

    const lexicalPool = rows
      .map((row) => scoreRecord(rowToRecord(row), queryTerms))
      .filter((result) => result.matchedTerms.length > 0)
      .sort((a, b) => b.score - a.score || b.record.createdAt.localeCompare(a.record.createdAt))
      .slice(0, this.config.rerankCommand || isEmbeddingConfigured(this.config) ? Math.max(limit, this.config.hybridCandidateLimit) : limit);

    let mergedPool = lexicalPool;
    const embeddingModel = effectiveEmbeddingModel(this.config);
    if (embeddingModel) {
      const semanticHits = await semanticSearch(db, this.config, {
        model: embeddingModel,
        query: input.query,
        filterSql,
        filterParameters,
        limit: Math.max(limit * 4, 40),
      });
      if (semanticHits.length > 0) {
        mergedPool = fuseLexicalAndSemantic(lexicalPool, semanticHits, Math.max(limit, this.config.hybridCandidateLimit));
      }
    }

    if (!this.config.rerankCommand) return mergedPool.slice(0, limit);

    const broadRows = db
      .prepare(
        `SELECT records.* FROM records
         WHERE records.deleted_at IS NULL AND (records.expires_at IS NULL OR records.expires_at > ?)${filterSql}
         ORDER BY records.priority DESC, records.updated_at DESC
         LIMIT ?`,
      )
      .all(new Date().toISOString(), ...filterParameters, this.config.hybridCandidateLimit) as unknown as IndexedRow[];
    const candidates = new Map<string, SearchResult>();
    for (const result of mergedPool) candidates.set(result.record.id, result);
    for (const row of broadRows) {
      const record = rowToRecord(row);
      if (!candidates.has(record.id)) {
        candidates.set(record.id, { record, score: scorePriority(record), matchedTerms: [], retrieval: "hybrid" });
      }
    }
    try {
      return (
        await rerankWithCommand({
          command: this.config.rerankCommand,
          query: input.query,
          candidates: [...candidates.values()],
          timeoutMs: this.config.retrievalTimeoutMs,
        })
      ).slice(0, limit);
    } catch {
      return mergedPool.slice(0, limit);
    }
  }

  private get indexFile(): string {
    return path.join(this.config.storeDir, INDEX_FILE);
  }

  private async database(): Promise<DatabaseSync> {
    await this.ensureReady();
    if (!this.syncPromise) {
      this.syncPromise = withDirectoryLock(this.config.storeDir, INDEX_LOCK_DIR, async () => {
        if (!this.db) {
          this.db = await openIndexDatabase(this.indexFile);
          await sweepStaleTempFiles(this.config.storeDir);
        }
        await synchronizeIndex(this.db, this.config.memoryFile);
      }).finally(() => {
        this.syncPromise = undefined;
      });
    }
    await this.syncPromise;
    if (!this.db) throw new Error("Pathmark index did not initialize");
    return this.db;
  }

  private async appendMany(records: PathmarkRecord[]): Promise<void> {
    if (records.length === 0) return;
    await appendFile(this.config.memoryFile, `${records.map((record) => JSON.stringify(record)).join("\n")}\n`, "utf8");
  }

  private async rewriteRecord(id: string, replacement: PathmarkRecord): Promise<void> {
    await this.rewriteRecords(new Map([[id, replacement]]));
  }

  private async rewriteRecords(replacements: Map<string, PathmarkRecord>, additions: PathmarkRecord[] = []): Promise<void> {
    const raw = await readFile(this.config.memoryFile, "utf8");
    const lines = raw.split("\n").map((line) => {
      if (!line.trim()) return line;
      const parsed = parseRecordLine(line);
      return parsed && replacements.has(parsed.id) ? JSON.stringify(replacements.get(parsed.id)) : line;
    });
    while (lines.length > 0 && !lines.at(-1)?.trim()) lines.pop();
    lines.push(...additions.map((record) => JSON.stringify(record)), "");
    const tmp = path.join(
      this.config.storeDir,
      `.memory.${createHash("sha256").update(String(Date.now())).digest("hex").slice(0, 8)}.tmp`,
    );
    await writeAtomic(tmp, this.config.memoryFile, lines.join("\n"));
  }

  private async replaceCanonical(records: PathmarkRecord[]): Promise<void> {
    const tmp = path.join(this.config.storeDir, `.memory.${randomUUID()}.tmp`);
    const body = records.length > 0 ? `${records.map((record) => JSON.stringify(record)).join("\n")}\n` : "";
    await writeAtomic(tmp, this.config.memoryFile, body);
  }

  private async createBackup(destination?: string): Promise<string> {
    const file = destination
      ? path.resolve(destination)
      : path.join(
          this.config.storeDir,
          `memory.jsonl.backup-${new Date().toISOString().replace(/[:.]/g, "-")}-${randomUUID().slice(0, 8)}`,
        );
    await mkdir(path.dirname(file), { recursive: true });
    await copyFile(this.config.memoryFile, file);
    return file;
  }

  private async withWriteLock<T>(operation: () => Promise<T>): Promise<T> {
    return withDirectoryLock(this.config.storeDir, WRITE_LOCK_DIR, operation);
  }
}

// Write-then-rename, cleaning up the temp file if either step throws. Without
// this a failed rewrite leaks a full-size copy of memory.jsonl into the store
// dir forever (observed: 35 orphans / 1.2 GB).
async function writeAtomic(tmp: string, target: string, body: string): Promise<void> {
  try {
    await writeFile(tmp, body, "utf8");
    await rename(tmp, target);
  } catch (error) {
    await rm(tmp, { force: true }).catch(() => undefined);
    throw error;
  }
}

// writeAtomic cannot clean up after SIGKILL/OOM, so sweep stale temps on open.
// Only touches files older than STALE_TMP_MS to avoid racing a concurrent write
// from another process sharing this store dir.
const STALE_TMP_MS = 60 * 60 * 1000;

async function sweepStaleTempFiles(storeDir: string): Promise<void> {
  const entries = await readdir(storeDir).catch(() => [] as string[]);
  const cutoff = Date.now() - STALE_TMP_MS;
  await Promise.all(
    entries
      .filter((entry) => entry.startsWith(".memory.") && entry.endsWith(".tmp"))
      .map(async (entry) => {
        const file = path.join(storeDir, entry);
        const info = await stat(file).catch(() => undefined);
        if (!info || info.mtimeMs >= cutoff) return;
        await rm(file, { force: true }).catch(() => undefined);
      }),
  );
}

async function openIndexDatabase(indexFile: string): Promise<DatabaseSync> {
  await mkdir(path.dirname(indexFile), { recursive: true });
  let db: DatabaseSync | undefined;
  try {
    db = new (sqliteModule().DatabaseSync)(indexFile);
    initializeSchema(db);
    return db;
  } catch (error) {
    db?.close();
    if (!isCorruptSqliteError(error)) throw error;
    const suffix = new Date().toISOString().replace(/[:.]/g, "-");
    await rename(indexFile, `${indexFile}.corrupt-${suffix}`).catch(() => undefined);
    await rm(`${indexFile}-wal`, { force: true }).catch(() => undefined);
    await rm(`${indexFile}-shm`, { force: true }).catch(() => undefined);
    try {
      const db = new (sqliteModule().DatabaseSync)(indexFile);
      initializeSchema(db);
      return db;
    } catch {
      throw error;
    }
  }
}

function initializeSchema(db: DatabaseSync): void {
  // wal_autocheckpoint alone is best-effort: it is skipped whenever another
  // connection holds an older snapshot, and long-lived `codex observe` processes
  // hold one continuously. Without a size ceiling the WAL grows without bound
  // (observed: 800 MB against a 579 MB db). journal_size_limit caps the file's
  // reclaimed size so a checkpoint that does land also shrinks it on disk.
  db.exec(
    "PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA wal_autocheckpoint = 1000; PRAGMA journal_size_limit = 67108864;",
  );
  db.exec("CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
  const version = getMeta(db, "schema_version");
  if (version && version !== INDEX_SCHEMA_VERSION) {
    db.exec("DROP TABLE IF EXISTS records_fts; DROP TABLE IF EXISTS record_tags; DROP TABLE IF EXISTS records; DELETE FROM meta;");
  }
  db.exec(`
    CREATE TABLE IF NOT EXISTS records (
      row_id INTEGER PRIMARY KEY AUTOINCREMENT,
      id TEXT NOT NULL UNIQUE,
      kind TEXT NOT NULL,
      text TEXT NOT NULL,
      tags_json TEXT NOT NULL,
      source TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      deleted_at TEXT,
      expires_at TEXT,
      priority INTEGER NOT NULL,
      tags_key TEXT NOT NULL,
      search_tokens TEXT NOT NULL,
      content_hash TEXT NOT NULL,
      record_json TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS records_created_at ON records(created_at DESC);
    CREATE INDEX IF NOT EXISTS records_kind_created_at ON records(kind, created_at DESC);
    CREATE INDEX IF NOT EXISTS records_content_hash ON records(content_hash, updated_at DESC);
    CREATE VIRTUAL TABLE IF NOT EXISTS records_fts USING fts5(
      tokens,
      tokenize = 'unicode61 remove_diacritics 2'
    );
    CREATE TABLE IF NOT EXISTS record_embeddings (
      record_id TEXT NOT NULL,
      model TEXT NOT NULL,
      content_hash TEXT NOT NULL,
      dims INTEGER NOT NULL,
      vector BLOB NOT NULL,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (record_id, model)
    );
    CREATE INDEX IF NOT EXISTS record_embeddings_model ON record_embeddings(model);
  `);
  setMeta(db, "schema_version", INDEX_SCHEMA_VERSION);
}

function isCorruptSqliteError(error: unknown): boolean {
  const code = (error as { code?: unknown }).code;
  if (code === "SQLITE_CORRUPT" || code === "SQLITE_NOTADB") return true;
  const message = error instanceof Error ? error.message.toLowerCase() : "";
  return message.includes("database disk image is malformed") || message.includes("file is not a database");
}

async function synchronizeIndex(db: DatabaseSync, memoryFile: string): Promise<void> {
  const before = await stat(memoryFile);
  if (metadataMatches(db, before)) return;

  db.exec("BEGIN IMMEDIATE");
  try {
    const fresh = await stat(memoryFile);
    if (metadataMatches(db, fresh)) {
      db.exec("COMMIT");
      return;
    }

    const raw = await readFile(memoryFile, "utf8");
    const { records, invalidRecordCount } = parseJsonl(raw);
    db.exec("DELETE FROM records_fts; DELETE FROM records;");
    indexRecords(db, records, { transaction: false, fresh: true });
    const after = await stat(memoryFile);
    const rawBytes = Buffer.byteLength(raw);
    if (after.dev === fresh.dev && after.ino === fresh.ino && after.size === rawBytes) {
      writeMetadata(db, after, invalidRecordCount);
    } else {
      setMeta(db, "source_identity", "stale");
      setMeta(db, "source_bytes", String(rawBytes));
      setMeta(db, "source_mtime_ms", "-1");
      setMeta(db, "invalid_record_count", String(invalidRecordCount));
    }
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

function indexRecords(
  db: DatabaseSync,
  records: PathmarkRecord[],
  options: { transaction?: boolean; fresh?: boolean } = {},
): void {
  if (records.length === 0) return;
  const useTransaction = options.transaction !== false;
  if (useTransaction) db.exec("BEGIN IMMEDIATE");
  try {
    const insert = db.prepare(`
      INSERT INTO records (id, kind, text, tags_json, source, created_at, updated_at, deleted_at, expires_at, priority, tags_key, search_tokens, content_hash, record_json)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    const upsert = db.prepare(`
      INSERT INTO records (id, kind, text, tags_json, source, created_at, updated_at, deleted_at, expires_at, priority, tags_key, search_tokens, content_hash, record_json)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        kind = excluded.kind,
        text = excluded.text,
        tags_json = excluded.tags_json,
        source = excluded.source,
        created_at = excluded.created_at,
        updated_at = excluded.updated_at,
        deleted_at = excluded.deleted_at,
        expires_at = excluded.expires_at,
        priority = excluded.priority,
        tags_key = excluded.tags_key,
        search_tokens = excluded.search_tokens,
        content_hash = excluded.content_hash,
        record_json = excluded.record_json
      RETURNING row_id
    `);
    const clearFts = db.prepare("DELETE FROM records_fts WHERE rowid = ?");
    const insertFts = db.prepare("INSERT INTO records_fts(rowid, tokens) VALUES (?, ?)");

    for (const record of records) {
      const searchTokens = tokenizeSearchText(`${record.text}\n${record.tags.join(" ")}\n${record.source}`).join(" ");
      const values = [
        record.id,
        record.kind,
        record.text,
        JSON.stringify(record.tags),
        record.source,
        record.createdAt,
        record.updatedAt,
        record.deletedAt ?? null,
        record.expiresAt ?? null,
        scorePriority(record),
        tagsKey(record.tags),
        searchTokens,
        contentHash(record),
        JSON.stringify(record),
      ] as const;
      let rowId: number;
      if (options.fresh) {
        rowId = Number(insert.run(...values).lastInsertRowid);
      } else {
        rowId = (upsert.get(...values) as { row_id: number }).row_id;
        clearFts.run(rowId);
      }
      insertFts.run(rowId, searchTokens);
    }
    if (useTransaction) db.exec("COMMIT");
  } catch (error) {
    if (useTransaction) db.exec("ROLLBACK");
    throw error;
  }
}

function replaceIndexRecords(db: DatabaseSync, records: PathmarkRecord[]): void {
  db.exec("BEGIN IMMEDIATE");
  try {
    db.exec("DELETE FROM records_fts; DELETE FROM records;");
    indexRecords(db, records, { transaction: false, fresh: true });
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

function diagnoseRecords(records: PathmarkRecord[], invalidRecordCount: number, indexFile: string): StoreDiagnosis {
  const now = Date.now();
  const active = records.filter((record) => !record.deletedAt && (!record.expiresAt || Date.parse(record.expiresAt) > now));
  const fingerprints = new Set<string>();
  let duplicateCount = 0;
  for (const record of active) {
    const fingerprint = compactionHash(record);
    if (fingerprints.has(fingerprint)) duplicateCount += 1;
    else fingerprints.add(fingerprint);
  }
  const conclusions = active.filter((record) => record.kind === "conclusion");
  return {
    totalRecords: records.length,
    activeRecords: active.length,
    deletedRecords: records.filter((record) => Boolean(record.deletedAt)).length,
    expiredRecords: records.filter((record) => Boolean(record.expiresAt && Date.parse(record.expiresAt) <= now)).length,
    exactDuplicateRecords: duplicateCount,
    conclusions: conclusions.length,
    pendingConclusions: conclusions.filter((record) => conclusionApprovalStatus(record) === "pending").length,
    approvedConclusions: conclusions.filter((record) => conclusionApprovalStatus(record) === "approved").length,
    rejectedConclusions: conclusions.filter((record) => conclusionApprovalStatus(record) === "rejected").length,
    invalidRecordCount,
    indexFile,
  };
}

function maintenanceResult(
  records: PathmarkRecord[],
  invalidRecordCount: number,
  indexFile: string,
  removedRecords: number,
  applied: boolean,
  backupFile?: string,
): StoreMaintenanceResult {
  return {
    ...diagnoseRecords(records, invalidRecordCount, indexFile),
    applied,
    removedRecords,
    ...(backupFile ? { backupFile } : {}),
  };
}

function compactRecords(
  records: PathmarkRecord[],
  options: { dedupe: boolean; dropDeleted: boolean; retentionDays: number; tombstoneDays: number },
): PathmarkRecord[] {
  const now = Date.now();
  const day = 24 * 60 * 60 * 1000;
  const retentionCutoff = options.retentionDays > 0 ? now - options.retentionDays * day : undefined;
  const tombstoneCutoff = options.tombstoneDays > 0 ? now - options.tombstoneDays * day : undefined;
  // Evidence a live conclusion cites is its provenance: retention and dedupe never drop it.
  const cited = new Set(
    records
      .filter((record) => record.kind === "conclusion" && !record.deletedAt && conclusionApprovalStatus(record) !== "rejected")
      .flatMap((record) => record.evidenceIds ?? []),
  );
  const tombstones: PathmarkRecord[] = [];
  let candidates = records.filter((record) => {
    if (record.deletedAt) {
      // Tombstones are kept per id (never deduped): each id needs its own delete for a merge to carry it.
      if (!options.dropDeleted || (tombstoneCutoff !== undefined && Date.parse(record.deletedAt) > tombstoneCutoff)) tombstones.push(record);
      return false;
    }
    if (record.expiresAt && Date.parse(record.expiresAt) <= now && !cited.has(record.id)) return false;
    // Retention applies to automatic capture only; memories saved on purpose and conclusions stay.
    if (
      retentionCutoff &&
      isAutomaticCapture(record) &&
      !cited.has(record.id) &&
      Date.parse(record.updatedAt) < retentionCutoff
    ) return false;
    return true;
  });
  if (options.dedupe) {
    const counts = new Map<string, number>();
    for (const record of candidates) {
      const hash = compactionHash(record);
      counts.set(hash, (counts.get(hash) ?? 0) + 1);
    }
    const seen = new Set<string>();
    candidates = [...candidates]
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
      .filter((record) => {
        const hash = compactionHash(record);
        if (seen.has(hash) && !cited.has(record.id)) return false;
        seen.add(hash);
        const occurrences = counts.get(hash) ?? 1;
        if (occurrences > 1) record.occurrences = Math.max(record.occurrences ?? 1, occurrences);
        return true;
      });
  }
  return [...candidates, ...tombstones].sort((a, b) => a.createdAt.localeCompare(b.createdAt));
}

/** A decision was refused because what it was based on changed meanwhile; decide again on the current revision. */
export class StaleDecisionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "StaleDecisionError";
  }
}

/** Tags only automatic capture sets; together with role-user they mark the user's verbatim words. */
export const CAPTURE_MARKER_TAGS = new Set(["codex-raw", "codex-session", "immediate-prompt"]);

export function parseMergeRecord(value: unknown): PathmarkRecord | undefined {
  const record = parseRecordLine(JSON.stringify(value));
  return record ? { ...record, tags: normalizeTags(memorySafetyTags(record.tags, record.text)) } : undefined;
}

// Later updatedAt wins. Equal instants (or unparseable ones) fall back to comparing the serialized
// records, so every copy picks the same winner and repeated merges settle.
function isNewerVersion(incoming: PathmarkRecord, current: PathmarkRecord): boolean {
  const a = Date.parse(incoming.updatedAt);
  const b = Date.parse(current.updatedAt);
  if (Number.isFinite(a) && Number.isFinite(b) && a !== b) return a > b;
  if (!Number.isFinite(a) && Number.isFinite(b)) return false;
  if (Number.isFinite(a) && !Number.isFinite(b)) return true;
  return JSON.stringify(incoming) > JSON.stringify(current);
}

function isAutomaticCapture(record: PathmarkRecord): boolean {
  return Boolean(record.activity) || record.tags.includes("codex-raw") || record.tags.includes("pathmark-activity");
}

function hasPurgeSelector(options: PurgeOptions): boolean {
  return Boolean(options.id || options.tags?.length || options.namespace || options.source || options.before);
}

function matchesPurge(record: PathmarkRecord, options: PurgeOptions): boolean {
  if (options.id && record.id !== options.id) return false;
  const requiredTags = normalizeTags([...(options.tags ?? []), ...(options.namespace ? [namespaceTag(options.namespace)] : [])]);
  if (requiredTags.some((tag) => !record.tags.includes(tag))) return false;
  if (options.source && record.source !== options.source) return false;
  if (options.before && record.updatedAt >= options.before) return false;
  return true;
}

export function namespaceTag(namespace: string): string {
  const normalized = namespace.trim().toLowerCase().replace(/[^a-z0-9_.-]+/g, "-").replace(/^-+|-+$/g, "");
  if (!normalized) throw new Error("namespace is required");
  return `namespace:${normalized}`;
}

function recordFilters(input: { tagFilter: string[]; kind?: PathmarkRecordKind }): {
  sql: string;
  parameters: Array<string | number>;
} {
  const clauses: string[] = [];
  const parameters: Array<string | number> = [];
  // Pending and rejected conclusions remain in the canonical audit trail but
  // are structurally ineligible for every normal search/recall path.
  clauses.push("NOT (records.kind = 'conclusion' AND (instr(records.tags_key, ?) > 0 OR instr(records.tags_key, ?) > 0))");
  parameters.push(`\u001f${APPROVAL_PENDING_TAG}\u001f`, `\u001f${APPROVAL_REJECTED_TAG}\u001f`);
  if (input.kind) {
    clauses.push("records.kind = ?");
    parameters.push(input.kind);
  }
  for (const tag of input.tagFilter) {
    clauses.push("instr(records.tags_key, ?) > 0");
    parameters.push(`\u001f${tag}\u001f`);
  }
  return { sql: clauses.length > 0 ? ` AND ${clauses.join(" AND ")}` : "", parameters };
}

function parseJsonl(raw: string): { records: PathmarkRecord[]; invalidRecordCount: number } {
  const records: PathmarkRecord[] = [];
  let invalidRecordCount = 0;
  for (const line of raw.split("\n")) {
    if (!line.trim()) continue;
    const record = parseRecordLine(line);
    if (record) records.push(record);
    else invalidRecordCount += 1;
  }
  return { records, invalidRecordCount };
}

function parseRecordLine(line: string): PathmarkRecord | undefined {
  try {
    const value = JSON.parse(line) as unknown;
    if (!isRecord(value)) return undefined;
    if (typeof value.id !== "string" || !value.id) return undefined;
    if (value.kind !== "memory" && value.kind !== "conclusion") return undefined;
    if (typeof value.text !== "string" || !value.text.trim()) return undefined;
    if (!Array.isArray(value.tags) || !value.tags.every((tag) => typeof tag === "string")) return undefined;
    if (typeof value.source !== "string") return undefined;
    if (typeof value.createdAt !== "string" || typeof value.updatedAt !== "string") return undefined;
    if (value.deletedAt !== undefined && typeof value.deletedAt !== "string") return undefined;
    if (value.expiresAt !== undefined && typeof value.expiresAt !== "string") return undefined;
    if (value.supersedes !== undefined && typeof value.supersedes !== "string") return undefined;
    if (value.supersededBy !== undefined && typeof value.supersededBy !== "string") return undefined;
    if (value.occurrences !== undefined && (!Number.isInteger(value.occurrences) || Number(value.occurrences) < 1)) return undefined;
    if (value.history !== undefined && !isRecordHistory(value.history)) return undefined;
    if (value.activity !== undefined && !isPathmarkActivity(value.activity)) return undefined;
    if (value.approval !== undefined && (!isPathmarkApproval(value.approval) || value.kind !== "conclusion")) return undefined;
    if (
      value.evidenceIds !== undefined &&
      (value.kind !== "conclusion" ||
        !Array.isArray(value.evidenceIds) ||
        !value.evidenceIds.every((id) => typeof id === "string" && id.trim()))
    ) {
      return undefined;
    }
    const approval = value.approval;
    const normalizedTags = normalizeTags(value.tags);
    return {
      id: value.id,
      kind: value.kind,
      text: value.text,
      tags: approval ? normalizeTags(withApprovalTag(normalizedTags, approval.status)) : normalizedTags,
      source: value.source,
      createdAt: value.createdAt,
      updatedAt: value.updatedAt,
      ...(value.deletedAt ? { deletedAt: value.deletedAt } : {}),
      ...(value.expiresAt ? { expiresAt: value.expiresAt } : {}),
      ...(value.supersedes ? { supersedes: value.supersedes } : {}),
      ...(value.supersededBy ? { supersededBy: value.supersededBy } : {}),
      ...(typeof value.occurrences === "number" ? { occurrences: value.occurrences } : {}),
      ...(Array.isArray(value.history) ? { history: value.history as PathmarkRecordVersion[] } : {}),
      ...(value.activity ? { activity: value.activity } : {}),
      ...(approval ? { approval } : {}),
      ...(Array.isArray(value.evidenceIds) ? { evidenceIds: normalizeEvidenceIds(value.evidenceIds as string[]) } : {}),
    };
  } catch {
    return undefined;
  }
}

function rowToRecord(row: IndexedRow): PathmarkRecord {
  try {
    const parsed = parseRecordLine(row.record_json);
    if (parsed) return parsed;
  } catch {
    // Fall through to the legacy column representation.
  }
  const tags = JSON.parse(row.tags_json) as unknown;
  return {
    id: row.id,
    kind: row.kind,
    text: row.text,
    tags: Array.isArray(tags) ? tags.filter((tag): tag is string => typeof tag === "string") : [],
    source: row.source,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    ...(row.deleted_at ? { deletedAt: row.deleted_at } : {}),
    ...(row.expires_at ? { expiresAt: row.expires_at } : {}),
  };
}

function isRecordHistory(value: unknown): value is PathmarkRecordVersion[] {
  return (
    Array.isArray(value) &&
    value.every(
      (entry) =>
        isRecord(entry) &&
        typeof entry.text === "string" &&
        Array.isArray(entry.tags) &&
        entry.tags.every((tag) => typeof tag === "string") &&
        typeof entry.source === "string" &&
        typeof entry.updatedAt === "string",
    )
  );
}

function isPathmarkActivity(value: unknown): value is NonNullable<PathmarkRecord["activity"]> {
  if (!isRecord(value)) return false;
  if (value.type === "recall") {
    return (
      typeof value.queryHash === "string" &&
      Array.isArray(value.memoryIds) &&
      value.memoryIds.every((id) => typeof id === "string") &&
      Number.isInteger(value.memoryCount) &&
      Number(value.memoryCount) >= 0
    );
  }
  if (value.type === "recall_feedback") {
    return (
      typeof value.recallId === "string" &&
      Array.isArray(value.relevantIds) &&
      value.relevantIds.every((id) => typeof id === "string") &&
      Array.isArray(value.irrelevantIds) &&
      value.irrelevantIds.every((id) => typeof id === "string") &&
      (value.note === undefined || typeof value.note === "string")
    );
  }
  if (value.type !== "tool" || typeof value.toolName !== "string") return false;
  if (value.status !== "success" && value.status !== "error" && value.status !== "unknown") return false;
  if (value.filesChanged !== true && value.filesChanged !== false && value.filesChanged !== "unknown") return false;
  if (value.changedFiles !== undefined && (!Array.isArray(value.changedFiles) || !value.changedFiles.every((file) => typeof file === "string"))) return false;
  for (const key of ["callId", "commandPreview", "commandHash", "inputPreview", "inputHash", "outputPreview", "outputHash"]) {
    if (value[key] !== undefined && typeof value[key] !== "string") return false;
  }
  for (const key of ["exitCode", "durationMs"]) {
    if (value[key] !== undefined && (typeof value[key] !== "number" || !Number.isFinite(value[key]))) return false;
  }
  return true;
}

function isPathmarkApproval(value: unknown): value is NonNullable<PathmarkRecord["approval"]> {
  if (!isRecord(value)) return false;
  if (value.status !== "pending" && value.status !== "approved" && value.status !== "rejected") return false;
  if (typeof value.proposedAt !== "string") return false;
  for (const key of ["decidedAt", "decidedBy", "note"]) {
    if (value[key] !== undefined && typeof value[key] !== "string") return false;
  }
  return true;
}

function scoreRecord(record: PathmarkRecord, queryTerms: string[]): SearchResult {
  const haystackTerms = new Set(tokenizeSearchText(`${record.text}\n${record.tags.join(" ")}\n${record.source}`));
  const textTerms = new Set(tokenizeSearchText(record.text));
  const matchedTerms = queryTerms.filter((term) => haystackTerms.has(term));
  const exactTextMatches = matchedTerms.filter((term) => textTerms.has(term)).length;
  const tagMatches = matchedTerms.filter((term) => record.tags.includes(term)).length;
  return {
    record,
    score: matchedTerms.length + exactTextMatches * 2 + tagMatches * 3 + scorePriority(record),
    matchedTerms,
    retrieval: "lexical",
  };
}

function contentHash(record: Pick<PathmarkRecord, "id" | "kind" | "text" | "tags" | "source" | "activity">): string {
  if (record.activity) {
    return createHash("sha256")
      .update(record.kind)
      .update("\0activity\0")
      .update(JSON.stringify(record.activity))
      .update("\0")
      .update(record.source)
      .update("\0")
      .update(record.id)
      .digest("hex");
  }
  const scopeTags = record.tags.filter(
    (tag) =>
      !tag.startsWith("session:") &&
      tag !== "immediate-prompt" &&
      tag !== "codex-raw" &&
      tag !== "codex-session" &&
      !tag.startsWith("harness:") &&
      tag !== "redacted" &&
      tag !== "relayed" && // derived from the text, so it never makes two copies of one message distinct
      !APPROVAL_STATE_TAGS.has(tag),
  );
  return createHash("sha256")
    .update(record.kind)
    .update("\0")
    .update(normalizeContent(record.text))
    .update("\0")
    .update(scopeTags.sort().join("\0"))
    .digest("hex");
}

function compactionHash(record: PathmarkRecord): string {
  return createHash("sha256")
    .update(contentHash(record))
    .update("\0")
    .update(conclusionApprovalStatus(record) ?? "not-a-conclusion")
    .digest("hex");
}

function canDedupeRecord(incoming: PathmarkRecord, candidate: PathmarkRecord): boolean {
  if (incoming.kind !== "conclusion") return true;
  // A proposal that replaces a different conclusion is a different proposal, even with the same text.
  if ((incoming.supersedes ?? "") !== (candidate.supersedes ?? "")) return false;
  const incomingStatus = conclusionApprovalStatus(incoming);
  const candidateStatus = conclusionApprovalStatus(candidate);
  if (incomingStatus === "pending") return candidateStatus === "pending" || candidateStatus === "approved";
  return candidateStatus === incomingStatus;
}

function normalizeContent(text: string): string {
  return text.normalize("NFKC").trim().replace(/\s+/g, " ").toLowerCase();
}

function normalizeEvidenceIds(ids: string[]): string[] {
  return [...new Set(ids.map((id) => id.trim()).filter(Boolean))].slice(0, 100);
}

function scorePriority(record: PathmarkRecord): number {
  let priority = 0;
  if (record.kind === "conclusion") priority += 8;
  if (record.tags.includes("codex-summary")) priority += 6;
  if (record.tags.includes("project-note")) priority += 5;
  if (record.tags.includes("decision")) priority += 5;
  if (record.tags.includes("role-user")) priority += 3;
  if (record.tags.includes("role-assistant")) priority += 2;
  if (record.tags.includes("role-tool")) priority -= 4;
  if (record.tags.some((tag) => tag.endsWith("-import"))) priority -= 1;
  return priority;
}

function metadataMatches(db: DatabaseSync, info: Awaited<ReturnType<typeof stat>>): boolean {
  return (
    getMeta(db, "source_identity") === fileIdentity(info) &&
    getMeta(db, "source_bytes") === String(info.size) &&
    getMeta(db, "source_mtime_ms") === String(info.mtimeMs)
  );
}

async function updateIndexMetadata(db: DatabaseSync, memoryFile: string, invalidRecordCount: number): Promise<void> {
  writeMetadata(db, await stat(memoryFile), invalidRecordCount);
}

function writeMetadata(db: DatabaseSync, info: Awaited<ReturnType<typeof stat>>, invalidRecordCount: number): void {
  setMeta(db, "source_identity", fileIdentity(info));
  setMeta(db, "source_bytes", String(info.size));
  setMeta(db, "source_mtime_ms", String(info.mtimeMs));
  setMeta(db, "invalid_record_count", String(invalidRecordCount));
}

function fileIdentity(info: Awaited<ReturnType<typeof stat>>): string {
  return `${info.dev}:${info.ino}`;
}

function currentInvalidRecordCount(db: DatabaseSync): number {
  const value = Number.parseInt(getMeta(db, "invalid_record_count") ?? "0", 10);
  return Number.isFinite(value) && value >= 0 ? value : 0;
}

function getMeta(db: DatabaseSync, key: string): string | undefined {
  const row = db.prepare("SELECT value FROM meta WHERE key = ?").get(key) as { value: string } | undefined;
  return row?.value;
}

function setMeta(db: DatabaseSync, key: string, value: string): void {
  db.prepare("INSERT INTO meta(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(key, value);
}

let cachedSqlite: typeof import("node:sqlite") | undefined;
function sqliteModule(): typeof import("node:sqlite") {
  if (cachedSqlite) return cachedSqlite;
  const require = createRequire(import.meta.url);
  const originalEmitWarning = process.emitWarning;
  process.emitWarning = (() => undefined) as typeof process.emitWarning;
  try {
    cachedSqlite = require("node:sqlite") as typeof import("node:sqlite");
  } finally {
    process.emitWarning = originalEmitWarning;
  }
  return cachedSqlite;
}

async function withDirectoryLock<T>(storeDir: string, lockName: string, operation: () => Promise<T>): Promise<T> {
  await mkdir(storeDir, { recursive: true });
  const lockDir = path.join(storeDir, lockName);
  const startedAt = Date.now();
  const lockTimeoutMs =
    lockName === INDEX_LOCK_DIR
      ? envMs("PATHMARK_INDEX_LOCK_TIMEOUT_MS", DEFAULT_INDEX_LOCK_TIMEOUT_MS)
      : envMs("PATHMARK_LOCK_TIMEOUT_MS", DEFAULT_LOCK_TIMEOUT_MS);
  const lockRetryMs = envMs("PATHMARK_LOCK_RETRY_MS", DEFAULT_LOCK_RETRY_MS);
  const staleLockMs = envMs("PATHMARK_STALE_LOCK_MS", DEFAULT_STALE_LOCK_MS);
  const noOwnerStaleLockMs = envMs("PATHMARK_NO_OWNER_STALE_LOCK_MS", DEFAULT_NO_OWNER_STALE_LOCK_MS);
  let lock: LockHandle | undefined;

  while (true) {
    try {
      await mkdir(lockDir);
      lock = await writeLockOwner(lockDir);
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      if (await removeStaleLock(lockDir, { staleLockMs, noOwnerStaleLockMs })) continue;
      if (Date.now() - startedAt > lockTimeoutMs) {
        const label = lockName === WRITE_LOCK_DIR ? "store lock" : "index lock";
        throw new Error(`Timed out waiting for Pathmark ${label}: ${lockDir}`);
      }
      await sleep(lockRetryMs);
    }
  }

  try {
    return await operation();
  } finally {
    if (lock) await releaseLock(lock);
  }
}

async function writeLockOwner(lockDir: string): Promise<LockHandle> {
  const lock = { dir: lockDir, token: randomUUID() };
  try {
    await writeFile(
      path.join(lockDir, LOCK_OWNER_FILE),
      `${JSON.stringify({ pid: process.pid, token: lock.token, createdAtMs: Date.now() })}\n`,
      "utf8",
    );
    return lock;
  } catch (error) {
    await rm(lockDir, { force: true, recursive: true });
    throw error;
  }
}

async function releaseLock(lock: LockHandle): Promise<void> {
  const owner = await readLockOwner(lock.dir);
  if (owner?.token === lock.token) await rm(lock.dir, { force: true, recursive: true });
}

async function removeStaleLock(
  lockDir: string,
  options: { staleLockMs: number; noOwnerStaleLockMs: number },
): Promise<boolean> {
  if (options.staleLockMs <= 0 && options.noOwnerStaleLockMs <= 0) return false;
  try {
    const lock = await stat(lockDir);
    const ageMs = Date.now() - lock.mtimeMs;
    const owner = await readLockOwner(lockDir);
    if (!owner) {
      if (options.noOwnerStaleLockMs <= 0 || ageMs < options.noOwnerStaleLockMs) return false;
    } else if (owner.pid && isPidAlive(owner.pid)) {
      const ownerAgeMs = Date.now() - (owner.createdAtMs ?? lock.mtimeMs);
      if (options.staleLockMs <= 0 || ownerAgeMs < options.staleLockMs) return false;
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return true;
    throw error;
  }

  try {
    await rm(lockDir, { force: false, recursive: true });
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return true;
    throw error;
  }
}

async function readLockOwner(lockDir: string): Promise<LockOwner | undefined> {
  try {
    const parsed = JSON.parse(await readFile(path.join(lockDir, LOCK_OWNER_FILE), "utf8")) as LockOwner;
    return parsed && typeof parsed === "object" ? parsed : undefined;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || error instanceof SyntaxError) return undefined;
    throw error;
  }
}

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

function envMs(name: string, fallback: number): number {
  const raw = process.env[name];
  if (!raw) return fallback;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
}

function normalizeTags(tags: string[]): string[] {
  return [...new Set(tags.map((tag) => tag.trim().toLowerCase()).filter(Boolean))].sort();
}

function memorySafetyTags(tags: string[], text: string): string[] {
  const filtered = tags.filter((tag) => tag.trim().toLowerCase() !== QUARANTINED_MEMORY_TAG);
  return isUnsafeMemoryText(text) ? [...filtered, QUARANTINED_MEMORY_TAG] : filtered;
}

function tagsKey(tags: string[]): string {
  return `\u001f${tags.join("\u001f")}\u001f`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function shouldVacuumIndex(db: DatabaseSync): boolean {
  try {
    const pages = (db.prepare("PRAGMA page_count").get() as { page_count?: number } | undefined)?.page_count ?? 0;
    const freelist = (db.prepare("PRAGMA freelist_count").get() as { freelist_count?: number } | undefined)?.freelist_count ?? 0;
    return freelist > 256 && pages > 0 && freelist / pages >= 0.1;
  } catch {
    return false;
  }
}

function vacuumIndex(db: DatabaseSync): boolean {
  try {
    db.exec("PRAGMA wal_checkpoint(TRUNCATE);");
    db.exec("VACUUM;");
    return true;
  } catch {
    return false;
  }
}

function embeddingTextForRow(text: string, tagsJson: string): string {
  let tags: string[] = [];
  try {
    const parsed = JSON.parse(tagsJson) as unknown;
    if (Array.isArray(parsed)) {
      tags = parsed.filter((tag): tag is string => typeof tag === "string" && !tag.startsWith("session:") && !tag.startsWith("workspace:"));
    }
  } catch {
    // Ignore malformed tags_json.
  }
  const boundedText = text.length > 2_000 ? text.slice(0, 2_000) : text;
  return tags.length > 0 ? `${boundedText}\ntags: ${tags.slice(0, 12).join(", ")}` : boundedText;
}

const SEMANTIC_MIN_SIMILARITY = 0.35;
const RRF_K = 60;

function deleteEmbeddingsForIds(db: DatabaseSync, ids: string[]): void {
  if (ids.length === 0) return;
  const del = db.prepare("DELETE FROM record_embeddings WHERE record_id = ?");
  for (const id of ids) del.run(id);
}

function pruneOrphanEmbeddings(db: DatabaseSync, model?: string): number {
  const result = model
    ? db
        .prepare(
          `DELETE FROM record_embeddings
           WHERE model = ?
             AND NOT EXISTS (
               SELECT 1 FROM records
               WHERE records.id = record_embeddings.record_id
                 AND records.deleted_at IS NULL
                 AND records.content_hash = record_embeddings.content_hash
             )`,
        )
        .run(model)
    : db
        .prepare(
          `DELETE FROM record_embeddings
           WHERE NOT EXISTS (
             SELECT 1 FROM records
             WHERE records.id = record_embeddings.record_id
               AND records.deleted_at IS NULL
               AND records.content_hash = record_embeddings.content_hash
           )`,
        )
        .run();
  return Number(result.changes ?? 0);
}

function isLoopbackUrl(url: string | undefined): boolean {
  if (!url) return false;
  try {
    const host = new URL(url).hostname.toLowerCase();
    return host === "127.0.0.1" || host === "localhost" || host === "::1" || host === "[::1]";
  } catch {
    return false;
  }
}

function extractNamespaceKey(tagsJson: string): string {
  try {
    const parsed = JSON.parse(tagsJson) as unknown;
    if (!Array.isArray(parsed)) return "";
    const namespaces = parsed.filter((tag): tag is string => typeof tag === "string" && tag.startsWith("namespace:"));
    if (namespaces.length === 0) return "";
    if (namespaces.length === 1) return namespaces[0];
    return "ambiguous";
  } catch {
    return "";
  }
}

async function semanticSearch(
  db: DatabaseSync,
  config: PathmarkConfig,
  input: {
    model: string;
    query: string;
    filterSql: string;
    filterParameters: Array<string | number>;
    limit: number;
  },
): Promise<Array<{ record: PathmarkRecord; similarity: number }>> {
  const hasRow = db.prepare("SELECT 1 FROM record_embeddings WHERE model = ? LIMIT 1").get(input.model);
  if (!hasRow) return [];
  let queryVector: Float32Array;
  try {
    [queryVector] = await embedTexts(config, [input.query], {
      purpose: "query",
      timeoutMs: config.embeddingTimeoutMs ?? 5_000,
    });
  } catch {
    return [];
  }
  if (!queryVector || queryVector.length === 0) return [];
  const rows = db
    .prepare(
      `SELECT records.*, e.vector AS embedding_vector
       FROM record_embeddings e
       JOIN records ON records.id = e.record_id AND e.content_hash = records.content_hash
       WHERE e.model = ?
         AND records.deleted_at IS NULL
         AND (records.expires_at IS NULL OR records.expires_at > ?)${input.filterSql}`,
    )
    .all(input.model, new Date().toISOString(), ...input.filterParameters) as unknown as Array<
    IndexedRow & { embedding_vector: Uint8Array }
  >;
  const scored: Array<{ record: PathmarkRecord; similarity: number }> = [];
  for (const row of rows) {
    if (!(row.embedding_vector instanceof Uint8Array)) continue;
    const vector = decodeVector(row.embedding_vector);
    const similarity = cosineSimilarityNormalized(queryVector, vector);
    if (similarity >= SEMANTIC_MIN_SIMILARITY) {
      scored.push({ record: rowToRecord(row), similarity });
    }
  }
  scored.sort((a, b) => b.similarity - a.similarity || b.record.updatedAt.localeCompare(a.record.updatedAt));
  return scored.slice(0, input.limit);
}

function fuseLexicalAndSemantic(
  lexical: SearchResult[],
  semantic: Array<{ record: PathmarkRecord; similarity: number }>,
  limit: number,
): SearchResult[] {
  const byId = new Map<string, { record: PathmarkRecord; rrf: number; matchedTerms: string[]; semanticScore?: number }>();
  for (let index = 0; index < lexical.length; index += 1) {
    const item = lexical[index];
    byId.set(item.record.id, {
      record: item.record,
      rrf: 1 / (RRF_K + index + 1),
      matchedTerms: item.matchedTerms,
    });
  }
  for (let index = 0; index < semantic.length; index += 1) {
    const item = semantic[index];
    const boost = 1 / (RRF_K + index + 1);
    const existing = byId.get(item.record.id);
    if (existing) {
      existing.rrf += boost;
      existing.semanticScore = item.similarity;
    } else {
      byId.set(item.record.id, {
        record: item.record,
        rrf: boost,
        matchedTerms: [],
        semanticScore: item.similarity,
      });
    }
  }
  return [...byId.values()]
    .map((entry) => ({
      record: entry.record,
      score: Number((entry.rrf * 100 + Math.max(-2, Math.min(4, scorePriority(entry.record))) * 0.2).toFixed(4)),
      matchedTerms: entry.matchedTerms,
      retrieval: "hybrid" as const,
      ...(entry.semanticScore !== undefined ? { semanticScore: Number(entry.semanticScore.toFixed(4)) } : {}),
    }))
    .sort((a, b) => b.score - a.score || b.record.updatedAt.localeCompare(a.record.updatedAt))
    .slice(0, limit);
}
