import { spawn } from "node:child_process";
export function isEmbeddingConfigured(config) {
    if (!config.embeddingProvider)
        return false;
    if (config.embeddingProvider === "command")
        return Boolean(config.embeddingCommand?.trim());
    return Boolean(config.embeddingUrl?.trim() && config.embeddingModel?.trim());
}
export function effectiveEmbeddingModel(config) {
    if (!isEmbeddingConfigured(config))
        return undefined;
    return config.embeddingModel?.trim() || (config.embeddingProvider === "command" ? "command" : undefined);
}
export async function embedTexts(config, texts, options) {
    if (texts.length === 0)
        return [];
    const provider = config.embeddingProvider;
    if (!provider)
        throw new Error("PATHMARK_EMBEDDING_PROVIDER is not configured");
    const timeoutMs = options.timeoutMs ?? config.embeddingTimeoutMs ?? 5_000;
    let vectors;
    if (provider === "openai-compatible") {
        vectors = await embedOpenAiCompatible(config, texts, options.purpose, timeoutMs);
    }
    else if (provider === "ollama") {
        vectors = await embedOllama(config, texts, timeoutMs);
    }
    else {
        vectors = await embedWithCommand(config, texts, options.purpose, timeoutMs);
    }
    if (vectors.length !== texts.length) {
        throw new Error(`Embedding provider returned ${vectors.length} vectors for ${texts.length} inputs`);
    }
    return vectors.map(normalizeVector);
}
export function normalizeVector(values) {
    const out = new Float32Array(values.length);
    let sumSq = 0;
    for (let index = 0; index < values.length; index += 1) {
        const value = Number(values[index]);
        if (!Number.isFinite(value))
            throw new Error("Embedding vector contains a non-finite number");
        out[index] = value;
        sumSq += value * value;
    }
    if (out.length === 0)
        throw new Error("Embedding vector is empty");
    const norm = Math.sqrt(sumSq);
    if (norm > 0) {
        for (let index = 0; index < out.length; index += 1)
            out[index] /= norm;
    }
    return out;
}
export function encodeVector(vector) {
    return new Uint8Array(vector.buffer.slice(vector.byteOffset, vector.byteOffset + vector.byteLength));
}
export function decodeVector(blob) {
    if (blob.byteLength === 0 || blob.byteLength % 4 !== 0)
        return new Float32Array(0);
    const copy = new Uint8Array(blob.byteLength);
    copy.set(blob);
    return new Float32Array(copy.buffer);
}
// Inputs are already L2-normalized, so dot product equals cosine similarity.
export function cosineSimilarityNormalized(left, right) {
    if (left.length === 0 || left.length !== right.length)
        return 0;
    let sum = 0;
    for (let index = 0; index < left.length; index += 1)
        sum += left[index] * right[index];
    return sum;
}
async function embedOpenAiCompatible(config, texts, purpose, timeoutMs) {
    if (!config.embeddingUrl)
        throw new Error("PATHMARK_EMBEDDING_URL is required for openai-compatible embeddings");
    if (!config.embeddingModel)
        throw new Error("PATHMARK_EMBEDDING_MODEL is required for openai-compatible embeddings");
    const baseUrl = config.embeddingUrl.replace(/\/+$/, "");
    const headers = { "Content-Type": "application/json" };
    if (config.embeddingApiKey)
        headers.Authorization = `Bearer ${config.embeddingApiKey}`;
    const response = await fetch(`${baseUrl}/embeddings`, {
        method: "POST",
        headers,
        body: JSON.stringify({
            model: config.embeddingModel,
            input: texts,
            input_type: purpose,
        }),
        signal: AbortSignal.timeout(timeoutMs),
    });
    if (!response.ok) {
        const body = await response.text().catch(() => "");
        throw new Error(`OpenAI-compatible embeddings failed (${response.status}): ${body.slice(0, 300)}`);
    }
    const data = (await response.json());
    if (!Array.isArray(data.data))
        throw new Error("OpenAI-compatible embeddings reply missing data array");
    const sorted = [...data.data].sort((a, b) => (a.index ?? 0) - (b.index ?? 0));
    return sorted.map((item) => {
        if (!Array.isArray(item.embedding))
            throw new Error("OpenAI-compatible embeddings item missing vector");
        return item.embedding;
    });
}
async function embedOllama(config, texts, timeoutMs) {
    if (!config.embeddingUrl)
        throw new Error("PATHMARK_EMBEDDING_URL is required for ollama embeddings");
    if (!config.embeddingModel)
        throw new Error("PATHMARK_EMBEDDING_MODEL is required for ollama embeddings");
    const baseUrl = config.embeddingUrl.replace(/\/+$/, "");
    const response = await fetch(`${baseUrl}/api/embed`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ model: config.embeddingModel, input: texts }),
        signal: AbortSignal.timeout(timeoutMs),
    });
    if (!response.ok) {
        const body = await response.text().catch(() => "");
        throw new Error(`Ollama embeddings failed (${response.status}): ${body.slice(0, 300)}`);
    }
    const data = (await response.json());
    if (!Array.isArray(data.embeddings))
        throw new Error("Ollama embeddings reply missing embeddings array");
    return data.embeddings;
}
async function embedWithCommand(config, texts, purpose, timeoutMs) {
    if (!config.embeddingCommand)
        throw new Error("PATHMARK_EMBEDDING_COMMAND is required for command embeddings");
    const payload = JSON.stringify({ purpose, model: config.embeddingModel ?? "command", texts });
    const stdout = await runShellCommand(config.embeddingCommand, payload, timeoutMs);
    const parsed = JSON.parse(stdout);
    const raw = Array.isArray(parsed)
        ? parsed
        : typeof parsed === "object" && parsed !== null && Array.isArray(parsed.embeddings)
            ? parsed.embeddings
            : undefined;
    if (!raw || !raw.every((row) => Array.isArray(row))) {
        throw new Error('PATHMARK_EMBEDDING_COMMAND must return JSON number[][] or {"embeddings": number[][]}');
    }
    return raw;
}
function runShellCommand(command, stdin, timeoutMs) {
    return new Promise((resolve, reject) => {
        const child = spawn(command, { stdio: ["pipe", "pipe", "pipe"], env: process.env, shell: true });
        const stdout = [];
        const stderr = [];
        const timer = setTimeout(() => {
            child.kill("SIGTERM");
            reject(new Error(`Embedding command timed out after ${timeoutMs}ms`));
        }, timeoutMs);
        child.stdout.on("data", (chunk) => stdout.push(chunk));
        child.stderr.on("data", (chunk) => stderr.push(chunk));
        child.on("error", (error) => {
            clearTimeout(timer);
            reject(error);
        });
        child.on("close", (code) => {
            clearTimeout(timer);
            if (code === 0)
                resolve(Buffer.concat(stdout).toString("utf8").trim());
            else
                reject(new Error(`PATHMARK_EMBEDDING_COMMAND exited with ${code}: ${Buffer.concat(stderr).toString("utf8").trim()}`));
        });
        child.stdin.on("error", () => {
            // Child exited before reading full stdin (EPIPE); the close handler reports the exit code/stderr.
        });
        child.stdin.end(stdin);
    });
}
//# sourceMappingURL=embeddings.js.map