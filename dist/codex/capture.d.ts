export interface CodexHookInput {
    cwd?: string;
    session_id?: string;
    prompt?: string;
    transcript_path?: string;
    tool_name?: string;
    tool_input?: unknown;
    tool_response?: unknown;
    tool_output?: unknown;
    tool_result?: unknown;
    tool_use_id?: string;
    call_id?: string;
    duration_ms?: number;
    timestamp?: string;
}
export type CaptureHarness = "claude-code" | "codex" | "antigravity" | "portable";
export declare function setCaptureHarness(harness: CaptureHarness): void;
export declare function recall(input: CodexHookInput): Promise<string>;
export declare function prompt(input: CodexHookInput): Promise<string>;
export declare function observe(input: CodexHookInput): Promise<string>;
export declare function captureExternalTurn(input: {
    sessionId: string;
    cwd?: string;
    role: "user" | "assistant" | "tool";
    text: string;
    at?: string;
}): Promise<void>;
export declare function writeback(input: CodexHookInput): Promise<string>;
export declare const SCRATCH_PROJECT = "personal";
export declare function projectNameFromCwd(cwd: string): string;
export declare function legacyProjectTagFromCwd(cwd: string | undefined): string | undefined;
export declare function projectTagFromCwd(cwd: string | undefined): string | undefined;
export declare function workspaceTagFromCwd(cwd: string | undefined): string | undefined;
