import type { PathmarkConfig, SearchResult } from "./types.js";
export declare class SynthesisUnavailableError extends Error {
    constructor(message: string);
}
export declare function isProviderUnavailableError(error: unknown): boolean;
export declare function synthesizeWithCommand(input: {
    config: PathmarkConfig;
    question: string;
    context: SearchResult[];
    disabledProviders?: Set<string>;
}): Promise<string | undefined>;
export declare function parseClaudeJsonAnswer(stdout: string): string;
export declare function parseAntigravityJsonAnswer(stdout: string): string;
