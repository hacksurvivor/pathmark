import type { PathmarkConfig } from "./types.js";
export type EmbeddingPurpose = "document" | "query";
export declare function isEmbeddingConfigured(config: PathmarkConfig): boolean;
export declare function effectiveEmbeddingModel(config: PathmarkConfig): string | undefined;
export declare function embedTexts(config: PathmarkConfig, texts: string[], options: {
    purpose: EmbeddingPurpose;
    timeoutMs?: number;
}): Promise<Float32Array[]>;
export declare function normalizeVector(values: ArrayLike<number>): Float32Array;
export declare function encodeVector(vector: Float32Array): Uint8Array;
export declare function decodeVector(blob: Uint8Array): Float32Array;
export declare function cosineSimilarityNormalized(left: Float32Array, right: Float32Array): number;
