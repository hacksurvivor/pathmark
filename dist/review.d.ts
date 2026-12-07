import type { PathmarkStore } from "./store.js";
import type { PathmarkConfig, PathmarkRecord } from "./types.js";
export declare const REVIEWER = "pathmark review";
export interface ReviewOptions {
    apply?: boolean;
    /** Most proposals to decide in one run, oldest first. */
    max?: number;
    batchSize?: number;
    /** Only proposals with at least one of these project tags. */
    projects?: string[];
    /** Only proposals in this namespace tag (`namespace:<name>`); without it, only proposals with no namespace. */
    namespace?: string;
}
export declare function trustedEvidence(record: PathmarkRecord): "owner" | "agent-reply" | undefined;
export declare function reviewPending(store: PathmarkStore, config: PathmarkConfig, options?: ReviewOptions): Promise<Record<string, unknown>>;
