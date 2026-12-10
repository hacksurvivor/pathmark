import os from "node:os";
import path from "node:path";
import type { PathmarkConfig, PathmarkEmbeddingProvider, PathmarkSynthesisProvider } from "./types.js";

function expandHome(input: string): string {
  if (input === "~") return os.homedir();
  if (input.startsWith("~/")) return path.join(os.homedir(), input.slice(2));
  return input;
}

function envValue(name: string, fallback: string): string {
  const value = process.env[name];
  return value && value.trim() ? value : fallback;
}

function envFlag(name: string, fallback: boolean): boolean {
  const value = process.env[name]?.trim().toLowerCase();
  if (!value) return fallback;
  if (["0", "false", "off", "no"].includes(value)) return false;
  if (["1", "true", "on", "yes"].includes(value)) return true;
  return fallback;
}

function envNonNegativeInt(name: string, fallback: number): number {
  const parsed = Number.parseInt(process.env[name] ?? "", 10);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
}

export function loadConfig(): PathmarkConfig {
  const storeDir = path.resolve(expandHome(envValue("PATHMARK_STORE_DIR", "~/.pathmark/memory")));
  const { primary, fallbacks } = synthesisProviders();
  const embedProvider = embeddingProvider();

  return {
    storeDir,
    memoryFile: path.join(storeDir, "memory.jsonl"),
    synthesisProvider: primary,
    ...(fallbacks.length > 0 ? { synthesisFallbacks: fallbacks } : {}),
    chatCommand: process.env.PATHMARK_CHAT_COMMAND,
    codexCommand: process.env.PATHMARK_CODEX_COMMAND ?? "codex",
    codexModel: process.env.PATHMARK_CODEX_MODEL,
    claudeCommand: process.env.PATHMARK_CLAUDE_COMMAND ?? "claude",
    claudeModel: process.env.PATHMARK_CLAUDE_MODEL,
    antigravityCommand: process.env.PATHMARK_ANTIGRAVITY_COMMAND ?? "agy",
    antigravityModel: process.env.PATHMARK_ANTIGRAVITY_MODEL,
    antigravityHome: process.env.PATHMARK_ANTIGRAVITY_HOME?.trim()
      ? path.resolve(expandHome(process.env.PATHMARK_ANTIGRAVITY_HOME.trim()))
      : undefined,
    openaiBaseUrl: process.env.PATHMARK_OPENAI_BASE_URL ?? "https://api.openai.com/v1",
    openaiApiKey: process.env.PATHMARK_OPENAI_API_KEY,
    openaiModel: process.env.PATHMARK_OPENAI_MODEL,
    chatTimeoutMs: Number.parseInt(process.env.PATHMARK_CHAT_TIMEOUT_MS ?? "120000", 10),
    maxSearchResults: Number.parseInt(process.env.PATHMARK_MAX_SEARCH_RESULTS ?? "12", 10),
    codexProactiveRecall: envFlag("PATHMARK_CODEX_PROACTIVE_RECALL", true),
    codexVisibleRecall: envFlag("PATHMARK_CODEX_VISIBLE_RECALL", false),
    codexCaptureToolOutputs: envFlag("PATHMARK_CODEX_CAPTURE_TOOL_OUTPUTS", false),
    codexMemorySnapshot: envFlag("PATHMARK_CODEX_MEMORY_SNAPSHOT", true),
    snapshotCharLimit: Math.max(500, Math.min(envNonNegativeInt("PATHMARK_SNAPSHOT_CHARS", 4_000), 12_000)),
    codexRawRecallDays: Math.min(envNonNegativeInt("PATHMARK_CODEX_RAW_RECALL_DAYS", 30), 3_650),
    codexRawRecallLimit: Math.min(envNonNegativeInt("PATHMARK_CODEX_RAW_RECALL_LIMIT", 2), 2),
    codexProactiveConsolidation: envFlag("PATHMARK_CODEX_PROACTIVE_CONSOLIDATION", true),
    consolidationMinEvidence: Math.max(
      2,
      Math.min(envNonNegativeInt("PATHMARK_CONSOLIDATION_MIN_EVIDENCE", 8), 100),
    ),
    conclusionApprovalRequired: envFlag("PATHMARK_CONCLUSION_APPROVAL", true),
    dreamAutoApprove: envFlag("PATHMARK_DREAM_AUTO_APPROVE", false),
    defaultNamespace: process.env.PATHMARK_NAMESPACE?.trim() || undefined,
    redactMcpWrites: envFlag("PATHMARK_REDACT_MCP_WRITES", true),
    retentionDays: envNonNegativeInt("PATHMARK_RETENTION_DAYS", 0),
    activityRetentionDays: envNonNegativeInt("PATHMARK_ACTIVITY_RETENTION_DAYS", 30),
    activityMaxRecords: Math.min(envNonNegativeInt("PATHMARK_ACTIVITY_MAX_RECORDS", 5_000), 100_000),
    rerankCommand: process.env.PATHMARK_RERANK_COMMAND?.trim() || undefined,
    hybridCandidateLimit: Math.max(10, Math.min(envNonNegativeInt("PATHMARK_HYBRID_CANDIDATES", 500), 2_000)),
    retrievalTimeoutMs: envNonNegativeInt("PATHMARK_RETRIEVAL_TIMEOUT_MS", 30_000),
    embeddingProvider: embedProvider,
    embeddingUrl: process.env.PATHMARK_EMBEDDING_URL?.trim() ||
      (embedProvider === "ollama" ? "http://127.0.0.1:11434" : embedProvider === "openai-compatible" ? "http://127.0.0.1:8787/v1" : undefined),
    embeddingModel: process.env.PATHMARK_EMBEDDING_MODEL?.trim() || undefined,
    embeddingApiKey: process.env.PATHMARK_EMBEDDING_API_KEY?.trim() || undefined,
    embeddingCommand: process.env.PATHMARK_EMBEDDING_COMMAND?.trim() || undefined,
    embeddingTimeoutMs: Math.max(250, envNonNegativeInt("PATHMARK_EMBEDDING_TIMEOUT_MS", 5_000)),
    exportEncryptionKey: process.env.PATHMARK_EXPORT_KEY,
  };
}

const ACTIVE_PROVIDERS = new Set<Exclude<PathmarkSynthesisProvider, "client">>([
  "command",
  "codex",
  "claude",
  "antigravity",
  "openai-compatible",
]);

function parseProviderToken(raw: string): Exclude<PathmarkSynthesisProvider, "client"> | undefined {
  const token = raw.trim().toLowerCase();
  if (token === "agy") return "antigravity";
  return ACTIVE_PROVIDERS.has(token as Exclude<PathmarkSynthesisProvider, "client">)
    ? (token as Exclude<PathmarkSynthesisProvider, "client">)
    : undefined;
}

function synthesisProviders(): {
  primary: PathmarkSynthesisProvider;
  fallbacks: Array<Exclude<PathmarkSynthesisProvider, "client">>;
} {
  const rawPrimary = process.env.PATHMARK_SYNTHESIS_PROVIDER?.trim() ?? "";
  const rawFallbacks = process.env.PATHMARK_SYNTHESIS_FALLBACKS?.trim() ?? "";
  const primaryParts = rawPrimary
    .split(",")
    .map((part) => part.trim())
    .filter(Boolean);
  const explicitFallbacks = rawFallbacks
    .split(",")
    .map(parseProviderToken)
    .filter((token): token is Exclude<PathmarkSynthesisProvider, "client"> => Boolean(token));

  if (primaryParts.length > 0) {
    if (primaryParts.length === 1 && primaryParts[0].toLowerCase() === "client") {
      return { primary: "client", fallbacks: [] };
    }
    const parsed = primaryParts
      .map(parseProviderToken)
      .filter((token): token is Exclude<PathmarkSynthesisProvider, "client"> => Boolean(token));
    if (parsed.length > 0) {
      const [first, ...rest] = parsed;
      const seen = new Set<string>([first]);
      const fallbacks: Array<Exclude<PathmarkSynthesisProvider, "client">> = [];
      for (const candidate of [...rest, ...explicitFallbacks]) {
        if (!seen.has(candidate)) {
          seen.add(candidate);
          fallbacks.push(candidate);
        }
      }
      return { primary: first, fallbacks };
    }
  }
  if (process.env.PATHMARK_OPENAI_API_KEY && process.env.PATHMARK_OPENAI_MODEL) {
    return { primary: "openai-compatible", fallbacks: explicitFallbacks.filter((item) => item !== "openai-compatible") };
  }
  if (process.env.PATHMARK_CHAT_COMMAND) {
    return { primary: "command", fallbacks: explicitFallbacks.filter((item) => item !== "command") };
  }
  return { primary: "client", fallbacks: [] };
}

function embeddingProvider(): PathmarkEmbeddingProvider | undefined {
  const value = process.env.PATHMARK_EMBEDDING_PROVIDER?.trim().toLowerCase();
  if (value === "openai-compatible" || value === "ollama" || value === "command") return value;
  if (process.env.PATHMARK_EMBEDDING_COMMAND?.trim()) return "command";
  return undefined;
}
