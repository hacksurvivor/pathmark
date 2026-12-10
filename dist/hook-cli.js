import { open } from "node:fs/promises";
import { captureExternalTurn, observe, prompt, recall, setCaptureHarness } from "./codex/capture.js";
export async function runPortableHook(event, args = []) {
    if (!isHookEvent(event)) {
        throw new Error("Usage: pathmark hook <session-start|before-agent|after-tool|after-agent> [--client=claude-code|antigravity]");
    }
    const client = args.includes("--client=claude-code")
        ? "claude-code"
        : args.includes("--client=antigravity")
            ? "antigravity"
            : "portable";
    setCaptureHarness(client);
    const hookContext = (context) => (client === "claude-code" ? context : portableContext(context));
    const input = await readInput();
    // Antigravity's PreInvocation fires before every model call inside a turn (including after each tool round).
    // Only capture/recall on the first invocation of a turn (invocationNum === 0 or omitted).
    if (client === "antigravity" && event === "before-agent") {
        const invocationNum = numberField(input, "invocationNum");
        if (invocationNum !== undefined && invocationNum > 0) {
            process.stdout.write("{}\n");
            return;
        }
    }
    const toolCall = objectField(input, "toolCall");
    const workspacePaths = Array.isArray(input.workspacePaths) ? input.workspacePaths.filter((item) => typeof item === "string") : [];
    const common = {
        session_id: stringField(input, "session_id") ?? stringField(input, "sessionId") ?? stringField(input, "conversationId"),
        cwd: stringField(input, "cwd") ?? workspacePaths[0],
        transcript_path: stringField(input, "transcript_path") ?? stringField(input, "transcriptPath"),
        prompt: stringField(input, "prompt") ?? stringField(input, "lastUserInput"),
        tool_name: stringField(input, "tool_name") ?? stringField(input, "toolName") ?? (toolCall ? stringField(toolCall, "name") : undefined),
        tool_input: field(input, "tool_input") ?? field(input, "toolInput") ?? (toolCall ? field(toolCall, "args") : undefined),
        tool_response: field(input, "tool_response") ?? field(input, "toolResponse"),
        tool_output: field(input, "tool_output") ?? field(input, "toolOutput"),
        tool_result: field(input, "tool_result") ?? field(input, "toolResult"),
        tool_use_id: stringField(input, "tool_use_id") ?? stringField(input, "toolUseId") ?? (toolCall ? stringField(toolCall, "id") : undefined),
        call_id: stringField(input, "call_id") ?? stringField(input, "callId") ?? (toolCall ? stringField(toolCall, "id") : undefined),
        duration_ms: numberField(input, "duration_ms") ?? numberField(input, "durationMs"),
        timestamp: stringField(input, "timestamp"),
    };
    const hookEventName = stringField(input, "hook_event_name") ?? stringField(input, "hookEventName") ?? portableEventName(event);
    if (event === "session-start") {
        const context = hookContext(await recall(common));
        writeHookOutput(client, hookEventName, context);
        return;
    }
    if (event === "before-agent") {
        const context = hookContext(await prompt(common));
        writeHookOutput(client, hookEventName, context);
        return;
    }
    if (event === "after-tool") {
        await observe(common);
        process.stdout.write("{}\n");
        return;
    }
    // Claude Code and Antigravity Stop hooks may omit the reply text; fall back to the transcript they point at.
    const response = stringField(input, "prompt_response") ??
        stringField(input, "response") ??
        stringField(input, "last_assistant_message") ??
        (common.transcript_path ? await lastAssistantText(common.transcript_path) : undefined);
    if (response) {
        await captureExternalTurn({
            sessionId: common.session_id?.trim() || common.cwd?.trim() || "portable-hook",
            cwd: common.cwd,
            role: "assistant",
            text: response,
            at: stringField(input, "timestamp"),
        });
    }
    process.stdout.write("{}\n");
}
const TRANSCRIPT_TAIL_BYTES = 256 * 1024;
// Reads only the tail of a Claude Code JSONL transcript and returns the text of the final
// assistant turn. Malformed or partial lines are skipped; any read failure yields undefined.
export async function lastAssistantText(transcriptPath) {
    let tail;
    try {
        const handle = await open(transcriptPath, "r");
        try {
            const { size } = await handle.stat();
            const length = Math.min(size, TRANSCRIPT_TAIL_BYTES);
            const buffer = Buffer.alloc(length);
            await handle.read(buffer, 0, length, size - length);
            tail = buffer.toString("utf8");
        }
        finally {
            await handle.close();
        }
    }
    catch {
        return undefined;
    }
    const lines = tail.split("\n");
    for (let index = lines.length - 1; index >= 0; index -= 1) {
        const text = assistantLineText(lines[index]);
        if (text)
            return text;
    }
    return undefined;
}
function assistantLineText(line) {
    if (!line.includes('"assistant"') && !line.includes('"PLANNER_RESPONSE"'))
        return undefined;
    let entry;
    try {
        entry = JSON.parse(line);
    }
    catch {
        return undefined;
    }
    if (typeof entry !== "object" || entry === null)
        return undefined;
    const record = entry;
    // Antigravity JSONL transcript format: {"type":"PLANNER_RESPONSE","source":"MODEL","content":"..."}
    if (record.type === "PLANNER_RESPONSE" && record.source === "MODEL" && typeof record.content === "string") {
        return record.content.trim() || undefined;
    }
    const { type, isSidechain, message } = record;
    if (type !== "assistant" || isSidechain === true || typeof message !== "object" || message === null)
        return undefined;
    const content = message.content;
    if (typeof content === "string")
        return content.trim() || undefined;
    if (!Array.isArray(content))
        return undefined;
    const text = content
        .filter((part) => part?.type === "text" && typeof part.text === "string")
        .map((part) => part.text)
        .join("\n")
        .trim();
    return text || undefined;
}
function portableContext(context) {
    return context
        .replaceAll("mcp__pathmark__recall_memory", "recall_memory")
        .replaceAll("mcp__pathmark__chat", "chat")
        .replaceAll("mcp__pathmark__search_memory", "search_memory");
}
function writeHookOutput(client, hookEventName, context) {
    if (client === "antigravity") {
        process.stdout.write(`${JSON.stringify(context
            ? { injectSteps: [{ systemMessage: { systemMessage: context } }] }
            : {})}\n`);
        return;
    }
    process.stdout.write(`${JSON.stringify({
        ...(context
            ? { hookSpecificOutput: { hookEventName, additionalContext: context } }
            : {}),
        suppressOutput: true,
    })}\n`);
}
async function readInput() {
    const chunks = [];
    for await (const chunk of process.stdin)
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
    const raw = Buffer.concat(chunks).toString("utf8").trim();
    if (!raw)
        return {};
    const parsed = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed))
        throw new Error("Hook input must be a JSON object");
    return parsed;
}
function stringField(input, key) {
    return typeof input[key] === "string" ? input[key] : undefined;
}
function objectField(input, key) {
    const value = input[key];
    return typeof value === "object" && value !== null && !Array.isArray(value) ? value : undefined;
}
function field(input, key) {
    return input[key];
}
function numberField(input, key) {
    const value = input[key];
    return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}
function portableEventName(event) {
    if (event === "session-start")
        return "SessionStart";
    if (event === "before-agent")
        return "BeforeAgent";
    if (event === "after-tool")
        return "AfterTool";
    return "AfterAgent";
}
function isHookEvent(value) {
    return value === "session-start" || value === "before-agent" || value === "after-tool" || value === "after-agent";
}
//# sourceMappingURL=hook-cli.js.map