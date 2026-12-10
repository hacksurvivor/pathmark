import { loadConfig } from "./config.js";
import { claudeCodeAllowRules } from "./tool-policy.js";
const TARGET_ALIASES = {
    codex: "codex",
    "claude-code": "claude-code",
    claude: "claude-code",
    "claude-desktop": "claude-desktop",
    "claude_desktop": "claude-desktop",
    cursor: "cursor",
    opencode: "opencode",
    "open-code": "opencode",
    gemini: "gemini-cli",
    "gemini-cli": "gemini-cli",
    antigravity: "antigravity",
    agy: "antigravity",
    generic: "generic",
    mcp: "generic",
    "openai-compatible": "openai-compatible",
    openai: "openai-compatible",
    kimi: "openai-compatible",
    glm: "openai-compatible",
    zai: "openai-compatible",
    "z-ai": "openai-compatible",
    command: "command",
    cli: "command",
};
const TARGETS = [
    "codex",
    "claude-code",
    "claude-desktop",
    "cursor",
    "opencode",
    "gemini-cli",
    "antigravity",
    "generic",
    "openai-compatible",
    "command",
];
export async function runSetupCommand(args) {
    const json = args.includes("--json");
    const targetArg = args.find((arg) => !arg.startsWith("-"));
    if (!targetArg || targetArg === "list") {
        if (json) {
            console.log(JSON.stringify({ targets: TARGETS }, null, 2));
            return;
        }
        console.log(`Usage: pathmark setup <${TARGETS.join("|")}> [--json]`);
        console.log("");
        console.log("Targets:");
        for (const target of TARGETS)
            console.log(`  ${target}`);
        return;
    }
    const target = TARGET_ALIASES[targetArg.toLowerCase()];
    if (!target) {
        console.error(`Unknown setup target: ${targetArg}`);
        console.error(`Usage: pathmark setup <${TARGETS.join("|")}> [--json]`);
        process.exitCode = 2;
        return;
    }
    if (args.includes("--apply-permissions")) {
        if (target !== "claude-code") {
            console.error("--apply-permissions is only supported for claude-code");
            process.exitCode = 2;
            return;
        }
        const { applyClaudeCodePermissions } = await import("./claude-settings.js");
        try {
            console.log(JSON.stringify(await applyClaudeCodePermissions(), null, 2));
        }
        catch (error) {
            console.error(error instanceof Error ? error.message : String(error));
            process.exitCode = 1;
        }
        return;
    }
    const guide = setupGuide(target);
    if (json) {
        console.log(JSON.stringify(guide, null, 2));
        return;
    }
    console.log(renderGuide(guide));
}
function setupGuide(target) {
    const config = loadConfig();
    const env = {
        PATHMARK_STORE_DIR: config.storeDir,
        PATHMARK_SYNTHESIS_PROVIDER: "client",
    };
    if (target === "codex") {
        return {
            target,
            title: "Codex",
            summary: "Register Pathmark as a Codex MCP server and optionally enable Codex auto-capture hooks.",
            commands: ["codex mcp add pathmark -- pathmark", "pathmark codex install --replace-legacy-hooks"],
            env,
            notes: [
                "Use the install command when you want automatic Codex prompt/tool/transcript capture.",
                "Use the recall_memory MCP tool when you want a visible list of exactly which memories were used.",
                "The --replace-legacy-hooks flag removes old Pathmark-compatible hook commands without deleting memory files.",
            ],
        };
    }
    if (target === "claude-code") {
        return {
            target,
            title: "Claude Code",
            summary: "Register Pathmark as a user-scoped MCP server in Claude Code and optionally enable auto-capture hooks.",
            commands: [`claude mcp add --scope user pathmark -e PATHMARK_STORE_DIR=${shellQuote(config.storeDir)} -- pathmark`],
            config: { permissions: { allow: claudeCodeAllowRules() }, hooks: claudeCodeHooks() },
            env,
            notes: [
                "--scope user makes Pathmark available in every project; the default local scope only covers the current directory.",
                "Run `pathmark setup claude-code --apply-permissions` (or merge permissions.allow into ~/.claude/settings.json yourself) so Pathmark's local read-only tools (recall, search, diagnostics) run without a prompt; in auto mode they otherwise wait on the safety classifier. Tools that write or delete still ask.",
                "Merge the hooks block into ~/.claude/settings.json to inject approved intent at session start (including after compaction) and capture prompts, compact tool activity, and final replies.",
                "Keep synthesis in client mode so Claude Code's own model answers from returned memory context.",
                "Use the same PATHMARK_STORE_DIR as Codex to share memory across harnesses.",
            ],
        };
    }
    if (target === "opencode") {
        return {
            target,
            title: "opencode",
            summary: "Add Pathmark as a local MCP server in opencode config.",
            config: {
                mcp: {
                    pathmark: {
                        type: "local",
                        command: ["pathmark"],
                        enabled: true,
                        environment: env,
                    },
                },
            },
            notes: [
                "Merge this into your opencode config and keep the same store directory across harnesses.",
                "Call recall_memory before answering when you want the visible memory trace.",
            ],
        };
    }
    if (target === "gemini-cli") {
        return {
            target,
            title: "Gemini CLI",
            summary: "Add Pathmark to Gemini CLI's mcpServers settings.",
            config: {
                mcpServers: {
                    pathmark: {
                        command: "pathmark",
                        args: [],
                        env,
                    },
                },
                hooks: {
                    SessionStart: [
                        {
                            hooks: [
                                {
                                    name: "pathmark-session-start",
                                    type: "command",
                                    command: "pathmark hook session-start",
                                    timeout: 30_000,
                                    description: "Inject the approved Pathmark intent snapshot at session start.",
                                },
                            ],
                        },
                    ],
                    BeforeAgent: [
                        {
                            hooks: [
                                {
                                    name: "pathmark-before-agent",
                                    type: "command",
                                    command: "pathmark hook before-agent",
                                    timeout: 20_000,
                                    description: "Recall approved intent or bounded fresh scoped evidence, then capture the submitted prompt.",
                                },
                            ],
                        },
                    ],
                    AfterTool: [
                        {
                            matcher: ".*",
                            hooks: [
                                {
                                    name: "pathmark-after-tool",
                                    type: "command",
                                    command: "pathmark hook after-tool",
                                    timeout: 10_000,
                                    description: "Capture compact tool activity.",
                                },
                            ],
                        },
                    ],
                    AfterAgent: [
                        {
                            hooks: [
                                {
                                    name: "pathmark-after-agent",
                                    type: "command",
                                    command: "pathmark hook after-agent",
                                    timeout: 20_000,
                                    description: "Capture the final assistant response.",
                                },
                            ],
                        },
                    ],
                },
            },
            notes: [
                "Place this in the Gemini CLI settings file that defines MCP servers.",
                "The generated hook entries enable automatic prompt, response, and compact tool capture.",
                "Call recall_memory before answering when you want the visible memory trace.",
            ],
        };
    }
    if (target === "antigravity") {
        const storeEnv = `PATHMARK_STORE_DIR=${shellQuote(config.storeDir)}`;
        return {
            target,
            title: "Antigravity (agy)",
            summary: "Register Pathmark as a global MCP server and lifecycle hook set in ~/.gemini/config/ for Antigravity.",
            config: {
                mcp_config: {
                    mcpServers: {
                        pathmark: {
                            command: "pathmark",
                            args: [],
                            env,
                        },
                    },
                },
                hooks: {
                    pathmark: {
                        SessionStart: [
                            {
                                type: "command",
                                command: `${storeEnv} pathmark hook session-start --client=antigravity`,
                                timeout: 30,
                            },
                        ],
                        PreInvocation: [
                            {
                                type: "command",
                                command: `${storeEnv} pathmark hook before-agent --client=antigravity`,
                                timeout: 20,
                            },
                        ],
                        Stop: [
                            {
                                type: "command",
                                command: `${storeEnv} pathmark hook after-agent --client=antigravity`,
                                timeout: 20,
                            },
                        ],
                    },
                },
            },
            notes: [
                "Place mcp_config in ~/.gemini/config/mcp_config.json and hooks in ~/.gemini/config/hooks.json (or inside your T3 Code Antigravity provider config dir).",
                "PreInvocation automatically ignores invocationNum > 0 so prompt capture runs once per user turn.",
                "Use the same PATHMARK_STORE_DIR as Claude Code and Codex to share one canonical store across harnesses.",
            ],
        };
    }
    if (target === "claude-desktop" || target === "cursor" || target === "generic") {
        const title = target === "claude-desktop" ? "Claude Desktop" : target === "cursor" ? "Cursor" : "Generic MCP Client";
        return {
            target,
            title,
            summary: "Add Pathmark as a local stdio MCP server.",
            config: {
                mcpServers: {
                    pathmark: {
                        command: "pathmark",
                        env,
                    },
                },
            },
            notes: [
                "Use this shape for MCP clients that accept mcpServers JSON.",
                "Call recall_memory before answering when you want the visible memory trace.",
            ],
        };
    }
    if (target === "openai-compatible") {
        return {
            target,
            title: "Kimi, GLM/Z.ai, OpenRouter, LiteLLM, or local OpenAI-compatible gateway",
            summary: "Use Pathmark with an MCP host, and optionally let ask_memory synthesize through a compatible API.",
            env: {
                PATHMARK_STORE_DIR: config.storeDir,
                PATHMARK_SYNTHESIS_PROVIDER: "openai-compatible",
                PATHMARK_OPENAI_BASE_URL: "https://api.provider.example/v1",
                PATHMARK_OPENAI_API_KEY: "replace-me",
                PATHMARK_OPENAI_MODEL: "replace-me",
            },
            notes: [
                "Raw models still need an MCP-capable host to call Pathmark tools.",
                "Use recall_memory through that host when you want a visible memory trace.",
                "The OpenAI-compatible mode affects ask_memory synthesis only; save/search tools remain local.",
            ],
        };
    }
    return {
        target,
        title: "Command-backed synthesis",
        summary: "Use any local subscription CLI or model command for ask_memory synthesis.",
        env: {
            PATHMARK_STORE_DIR: config.storeDir,
            PATHMARK_SYNTHESIS_PROVIDER: "command",
            PATHMARK_CHAT_COMMAND: "your-agent-cli chat --model your-model",
        },
        notes: [
            "PATHMARK_CHAT_COMMAND receives the memory prompt on stdin and must write an answer to stdout.",
            "Use recall_memory through an MCP host when you want a visible memory trace.",
        ],
    };
}
// Claude Code hook timeouts are in seconds, unlike Gemini CLI's milliseconds.
function claudeCodeHooks() {
    const hook = (event, timeout) => ({
        type: "command",
        command: `pathmark hook ${event} --client=claude-code`,
        timeout,
    });
    return {
        SessionStart: [{ matcher: "startup|resume|clear|compact|fork", hooks: [hook("session-start", 30)] }],
        UserPromptSubmit: [{ hooks: [hook("before-agent", 20)] }],
        PostToolUse: [{ matcher: ".*", hooks: [hook("after-tool", 10)] }],
        Stop: [{ hooks: [hook("after-agent", 20)] }],
    };
}
function renderGuide(guide) {
    const lines = [`# ${guide.title}`, "", guide.summary, ""];
    if (guide.commands?.length) {
        lines.push("Commands:", "");
        lines.push(...guide.commands.map((command) => `  ${command}`));
        lines.push("");
    }
    if (guide.config) {
        lines.push("Config:", "");
        lines.push(JSON.stringify(guide.config, null, 2));
        lines.push("");
    }
    if (guide.env) {
        lines.push("Environment:", "");
        for (const [key, value] of Object.entries(guide.env))
            lines.push(`  ${key}=${shellQuote(value)}`);
        lines.push("");
    }
    if (guide.notes.length) {
        lines.push("Notes:");
        for (const note of guide.notes)
            lines.push(`  - ${note}`);
    }
    return lines.join("\n");
}
function shellQuote(value) {
    if (/^[A-Za-z0-9_./:@-]+$/.test(value))
        return value;
    return `'${value.replaceAll("'", "'\\''")}'`;
}
//# sourceMappingURL=setup.js.map