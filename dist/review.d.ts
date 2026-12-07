import type { PathmarkStore } from "./store.js";
import type { PathmarkConfig } from "./types.js";
export declare const REVIEWER = "pathmark review";
export interface ReviewOptions {
    apply?: boolean;
    /** Most proposals to decide in one run, oldest first. */
    max?: number;
    batchSize?: number;
    /** Only proposals with one of these tags (e.g. `project:fleet`). */
    tags?: string[];
}
export declare function reviewPending(store: PathmarkStore, config: PathmarkConfig, options?: ReviewOptions): Promise<Record<string, unknown>>;
