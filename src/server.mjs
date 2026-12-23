#!/usr/bin/env node
/**
 * Shadow CoW MCP Server (zero external dependencies, JSON-RPC 2.0 over stdio).
 *
 * Usage:
 *   node server.mjs [--repo <defaultRepoRoot>]
 * Environment variable:
 *   SHADOW_COW_REPO_ROOT=<defaultRepoRoot>
 */
import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import {
  SandboxError,
  createShadowSandbox,
  deleteSandboxFile,
  destroyShadowSandbox,
  inspectShadowSandbox,
  listShadowSandboxes,
  materializeSandboxFile,
  mergeShadowSandboxToMain,
  patchSandboxFile,
  readSandboxFile,
  resolveSandboxConflictFile,
  rollbackSandboxMerge,
  writeSandboxFile,
} from "./sandbox-core.mjs";

const SERVER_INFO = {
  name: "shadow-cow-mcp",
  version: "1.0.0",
};

const SUPPORTED_PROTOCOL_VERSIONS = ["2025-06-18", "2025-03-26", "2024-11-05"];
const DEFAULT_PROTOCOL_VERSION = SUPPORTED_PROTOCOL_VERSIONS[0];

function parseDefaultRepoRoot(argv) {
  for (let i = 0; i < argv.length; i++) {
    if ((argv[i] === "--repo" || argv[i] === "--repo-root") && argv[i + 1]) {
      return argv[i + 1];
    }
    if (argv[i].startsWith("--repo=")) {
      return argv[i].slice("--repo=".length);
    }
  }
  return process.env.SHADOW_COW_REPO_ROOT || undefined;
}

const DEFAULT_REPO_ROOT = parseDefaultRepoRoot(process.argv.slice(2));

function resolveRepo(args) {
  const repoRoot = args?.repoRoot || DEFAULT_REPO_ROOT;
  if (!repoRoot || typeof repoRoot !== "string") {
    throw new SandboxError(
      "MISSING_REPO_ROOT",
      "Missing repoRoot: pass repoRoot in tool arguments, --repo CLI flag, or SHADOW_COW_REPO_ROOT env var",
    );
  }
  return repoRoot;
}

function requireString(args, field) {
  const val = args?.[field];
  if (typeof val !== "string" || !val.trim()) {
    throw new SandboxError("MISSING_ARGUMENT", `Missing required string argument: ${field}`);
  }
  return val;
}

export const TOOLS = [
  {
    name: "sandbox_create",
    description:
      "Create or reuse an isolated Shadow CoW sandbox using zero-copy NTFS Junction / symlink mounts without mutating the main repository.",
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    inputSchema: {
      type: "object",
      properties: {
        threadId: { type: "string", description: "Unique session or task identifier for the sandbox" },
        repoRoot: { type: "string", description: "Absolute path to the local repository (optional if default repo is configured)" },
        targetFiles: {
          type: "array",
          items: { type: "string" },
          description: "Optional list of relative file paths to pre-materialize via copy-on-write",
        },
      },
      required: ["threadId"],
    },
  },
  {
    name: "sandbox_list",
    description: "List all existing Shadow CoW sandboxes in the repository along with their diff summaries.",
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    inputSchema: {
      type: "object",
      properties: {
        repoRoot: { type: "string", description: "Absolute path to the local repository (optional if default repo is configured)" },
      },
    },
  },
  {
    name: "sandbox_materialize",
    description:
      "Copy-on-write materialize a target relative path into the sandbox, splitting ancestor directory junctions and saving a SHA-256 baseline snapshot.",
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    inputSchema: {
      type: "object",
      properties: {
        threadId: { type: "string", description: "Sandbox session ID" },
        relPath: { type: "string", description: "Repository-relative file path (e.g. src/index.ts)" },
        repoRoot: { type: "string", description: "Absolute path to the local repository (optional)" },
      },
      required: ["threadId", "relPath"],
    },
  },
  {
    name: "sandbox_read",
    description:
      "Safely read a text file from the sandbox view: returns the sandbox copy if materialized, otherwise falls back transparently to the main repository.",
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    inputSchema: {
      type: "object",
      properties: {
        threadId: { type: "string", description: "Sandbox session ID" },
        relPath: { type: "string", description: "Repository-relative file path" },
        repoRoot: { type: "string", description: "Absolute path to the local repository (optional)" },
      },
      required: ["threadId", "relPath"],
    },
  },
  {
    name: "sandbox_write",
    description: "Materialize the baseline if needed and write full text content into the sandbox without modifying the main repository.",
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    inputSchema: {
      type: "object",
      properties: {
        threadId: { type: "string", description: "Sandbox session ID" },
        relPath: { type: "string", description: "Repository-relative file path" },
        content: { type: "string", description: "Full text content to write" },
        repoRoot: { type: "string", description: "Absolute path to the local repository (optional)" },
      },
      required: ["threadId", "relPath", "content"],
    },
  },
  {
    name: "sandbox_patch",
    description:
      "Materialize the baseline if needed and apply an exact text replacement inside the sandbox (ideal for targeted edits in large files).",
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    inputSchema: {
      type: "object",
      properties: {
        threadId: { type: "string", description: "Sandbox session ID" },
        relPath: { type: "string", description: "Repository-relative file path" },
        oldText: { type: "string", description: "Exact existing text snippet to replace" },
        newText: { type: "string", description: "Replacement text snippet" },
        replaceAll: { type: "boolean", description: "Replace all occurrences instead of requiring a unique match (default: false)" },
        repoRoot: { type: "string", description: "Absolute path to the local repository (optional)" },
      },
      required: ["threadId", "relPath", "oldText", "newText"],
    },
  },
  {
    name: "sandbox_delete",
    description: "Mark a file as deleted in the sandbox without touching the main repository until merge.",
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    inputSchema: {
      type: "object",
      properties: {
        threadId: { type: "string", description: "Sandbox session ID" },
        relPath: { type: "string", description: "Repository-relative file path" },
        repoRoot: { type: "string", description: "Absolute path to the local repository (optional)" },
      },
      required: ["threadId", "relPath"],
    },
  },
  {
    name: "sandbox_inspect",
    description: "Inspect line-level additions/deletions in the sandbox relative to baseline and detect concurrent main repository drift.",
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    inputSchema: {
      type: "object",
      properties: {
        threadId: { type: "string", description: "Sandbox session ID" },
        repoRoot: { type: "string", description: "Absolute path to the local repository (optional)" },
      },
      required: ["threadId"],
    },
  },
  {
    name: "sandbox_merge",
    description:
      "Three-way merge sandbox changes into the main repository under a cross-process lock with automatic pre-merge backup; aborts atomically on conflict.",
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
    inputSchema: {
      type: "object",
      properties: {
        threadId: { type: "string", description: "Sandbox session ID" },
        repoRoot: { type: "string", description: "Absolute path to the local repository (optional)" },
      },
      required: ["threadId"],
    },
  },
  {
    name: "sandbox_resolve",
    description: "Resolve a single conflicted file using sandbox, main, or custom content and refresh the sandbox baseline.",
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    inputSchema: {
      type: "object",
      properties: {
        threadId: { type: "string", description: "Sandbox session ID" },
        relPath: { type: "string", description: "Repository-relative path of the conflicted file" },
        strategy: {
          type: "string",
          enum: ["sandbox", "main", "custom"],
          description: "Resolution strategy: keep sandbox, keep main, or apply customContent",
        },
        customContent: { type: "string", description: "Custom merged content (required when strategy is 'custom')" },
        repoRoot: { type: "string", description: "Absolute path to the local repository (optional)" },
      },
      required: ["threadId", "relPath", "strategy"],
    },
  },
  {
    name: "sandbox_rollback",
    description: "Restore the main repository to its pre-merge state using a backupId returned by sandbox_merge.",
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    inputSchema: {
      type: "object",
      properties: {
        backupId: { type: "string", description: "Backup ID created before merging" },
        repoRoot: { type: "string", description: "Absolute path to the local repository (optional)" },
      },
      required: ["backupId"],
    },
  },
  {
    name: "sandbox_destroy",
    description:
      "Safely destroy a sandbox by unlinking all junctions and symlinks bottom-up before deleting the sandbox directory, never touching the main repository.",
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    inputSchema: {
      type: "object",
      properties: {
        threadId: { type: "string", description: "Sandbox session ID" },
        repoRoot: { type: "string", description: "Absolute path to the local repository (optional)" },
      },
      required: ["threadId"],
    },
  },
];

async function executeTool(name, args = {}) {
  switch (name) {
    case "sandbox_create": {
      const threadId = requireString(args, "threadId");
      const repoRoot = resolveRepo(args);
      const targetFiles = Array.isArray(args.targetFiles)
        ? args.targetFiles.filter((f) => typeof f === "string" && f.trim())
        : undefined;
      return createShadowSandbox({ repoRoot, threadId, targetFiles });
    }
    case "sandbox_list": {
      return listShadowSandboxes(resolveRepo(args));
    }
    case "sandbox_materialize": {
      const threadId = requireString(args, "threadId");
      const relPath = requireString(args, "relPath");
      return materializeSandboxFile(threadId, relPath, args.repoRoot || DEFAULT_REPO_ROOT);
    }
    case "sandbox_read": {
      const threadId = requireString(args, "threadId");
      const relPath = requireString(args, "relPath");
      return readSandboxFile(threadId, relPath, args.repoRoot || DEFAULT_REPO_ROOT);
    }
    case "sandbox_write": {
      const threadId = requireString(args, "threadId");
      const relPath = requireString(args, "relPath");
      if (typeof args.content !== "string") {
        throw new SandboxError("MISSING_ARGUMENT", "Missing required string argument: content");
      }
      return writeSandboxFile(threadId, relPath, args.content, args.repoRoot || DEFAULT_REPO_ROOT);
    }
    case "sandbox_patch": {
      const threadId = requireString(args, "threadId");
      const relPath = requireString(args, "relPath");
      if (typeof args.oldText !== "string" || args.oldText.length === 0) {
        throw new SandboxError("MISSING_ARGUMENT", "Missing required non-empty string argument: oldText");
      }
      if (typeof args.newText !== "string") {
        throw new SandboxError("MISSING_ARGUMENT", "Missing required string argument: newText");
      }
      return patchSandboxFile(
        threadId,
        relPath,
        args.oldText,
        args.newText,
        Boolean(args.replaceAll),
        args.repoRoot || DEFAULT_REPO_ROOT,
      );
    }
    case "sandbox_delete": {
      const threadId = requireString(args, "threadId");
      const relPath = requireString(args, "relPath");
      return deleteSandboxFile(threadId, relPath, args.repoRoot || DEFAULT_REPO_ROOT);
    }
    case "sandbox_inspect": {
      const threadId = requireString(args, "threadId");
      return inspectShadowSandbox(threadId, args.repoRoot || DEFAULT_REPO_ROOT);
    }
    case "sandbox_merge": {
      const threadId = requireString(args, "threadId");
      return mergeShadowSandboxToMain(threadId, args.repoRoot || DEFAULT_REPO_ROOT);
    }
    case "sandbox_resolve": {
      const threadId = requireString(args, "threadId");
      const relPath = requireString(args, "relPath");
      const strategy = requireString(args, "strategy");
      const resolved = await resolveSandboxConflictFile({
        threadId,
        relPath,
        strategy,
        customContent: typeof args.customContent === "string" ? args.customContent : undefined,
        repoRoot: args.repoRoot || DEFAULT_REPO_ROOT,
      });
      return { resolved, threadId, relPath, strategy };
    }
    case "sandbox_rollback": {
      const backupId = requireString(args, "backupId");
      const restoredFiles = await rollbackSandboxMerge(resolveRepo(args), backupId);
      return { backupId, restoredFiles };
    }
    case "sandbox_destroy": {
      const threadId = requireString(args, "threadId");
      const destroyed = destroyShadowSandbox(threadId, args.repoRoot || DEFAULT_REPO_ROOT);
      return { threadId, destroyed };
    }
    default:
      throw new SandboxError("UNKNOWN_TOOL", `Unknown tool: ${name}`);
  }
}

async function handleRequest(msg) {
  if (!msg || typeof msg !== "object" || Array.isArray(msg) || msg.jsonrpc !== "2.0") {
    return {
      jsonrpc: "2.0",
      id: msg && typeof msg === "object" && "id" in msg ? msg.id : null,
      error: { code: -32600, message: "Invalid Request" },
    };
  }
  const { id, method, params } = msg;

  // Notifications (no id) require no response
  if (id === undefined || id === null) {
    return null;
  }

  try {
    switch (method) {
      case "initialize": {
        const requested = typeof params?.protocolVersion === "string" ? params.protocolVersion : "";
        const negotiated = SUPPORTED_PROTOCOL_VERSIONS.includes(requested) ? requested : DEFAULT_PROTOCOL_VERSION;
        return {
          jsonrpc: "2.0",
          id,
          result: {
            protocolVersion: negotiated,
            capabilities: {
              tools: { listChanged: false },
            },
            serverInfo: SERVER_INFO,
          },
        };
      }
      case "ping": {
        return { jsonrpc: "2.0", id, result: {} };
      }
      case "tools/list": {
        return { jsonrpc: "2.0", id, result: { tools: TOOLS } };
      }
      case "tools/call": {
        const toolName = params?.name;
        const toolArgs = params?.arguments ?? {};
        try {
          const data = await executeTool(toolName, toolArgs);
          return {
            jsonrpc: "2.0",
            id,
            result: {
              content: [{ type: "text", text: JSON.stringify(data, null, 2) }],
              structuredContent:
                typeof data === "object" && data !== null && !Array.isArray(data) ? data : { result: data },
              isError: false,
            },
          };
        } catch (toolErr) {
          const code = toolErr instanceof SandboxError ? toolErr.code : "INTERNAL_ERROR";
          const message = toolErr instanceof Error ? toolErr.message : String(toolErr);
          return {
            jsonrpc: "2.0",
            id,
            result: {
              content: [{ type: "text", text: JSON.stringify({ code, message }, null, 2) }],
              structuredContent: { code, message },
              isError: true,
            },
          };
        }
      }
      default: {
        return {
          jsonrpc: "2.0",
          id,
          error: {
            code: -32601,
            message: `Method not found: ${method}`,
          },
        };
      }
    }
  } catch (err) {
    return {
      jsonrpc: "2.0",
      id,
      error: {
        code: -32603,
        message: err instanceof Error ? err.message : String(err),
      },
    };
  }
}

function startStdioServer() {
  let buffer = Buffer.alloc(0);
  let framingMode = null; // "ndjson" | "content-length"

  const sendMessage = (payload) => {
    if (!payload) return;
    const json = JSON.stringify(payload);
    if (framingMode === "content-length") {
      const byteLen = Buffer.byteLength(json, "utf8");
      process.stdout.write(`Content-Length: ${byteLen}\r\n\r\n${json}`);
    } else {
      process.stdout.write(`${json}\n`);
    }
  };

  const dispatchRawJson = async (raw) => {
    let msg;
    try {
      msg = JSON.parse(raw);
    } catch (err) {
      sendMessage({
        jsonrpc: "2.0",
        id: null,
        error: { code: -32700, message: `Parse error: ${err instanceof Error ? err.message : String(err)}` },
      });
      return;
    }
    const resp = await handleRequest(msg);
    if (resp) sendMessage(resp);
  };

  const drainBuffer = () => {
    while (buffer.length > 0) {
      if (!framingMode) {
        const trimmed = buffer.toString("utf8", 0, Math.min(buffer.length, 64)).trimStart();
        if (!trimmed) {
          buffer = Buffer.alloc(0);
          return;
        }
        const headerPrefix = "content-length:";
        const lower = trimmed.toLowerCase();
        if (lower.startsWith("{") || lower.startsWith("[")) {
          framingMode = "ndjson";
        } else if (lower.startsWith(headerPrefix)) {
          framingMode = "content-length";
        } else if (headerPrefix.startsWith(lower)) {
          // Wait for more bytes before committing to a framing mode
          return;
        } else {
          framingMode = "ndjson";
        }
      }

      if (framingMode === "content-length") {
        const headerEnd = buffer.indexOf("\r\n\r\n");
        if (headerEnd === -1) return;
        const headerText = buffer.subarray(0, headerEnd).toString("utf8");
        const match = /Content-Length:\s*(\d+)/i.exec(headerText);
        if (!match) {
          buffer = buffer.subarray(headerEnd + 4);
          continue;
        }
        const length = Number.parseInt(match[1], 10);
        const bodyStart = headerEnd + 4;
        if (buffer.length < bodyStart + length) return;
        const body = buffer.subarray(bodyStart, bodyStart + length).toString("utf8");
        buffer = buffer.subarray(bodyStart + length);
        void dispatchRawJson(body);
      } else {
        const nl = buffer.indexOf(0x0a); // '\n'
        if (nl === -1) return;
        const line = buffer.subarray(0, nl).toString("utf8").trim();
        buffer = buffer.subarray(nl + 1);
        if (!line) continue;
        void dispatchRawJson(line);
      }
    }
  };

  process.stdin.on("data", (chunk) => {
    buffer = Buffer.concat([buffer, Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, "utf8")]);
    drainBuffer();
  });

  process.stdin.on("error", (err) => {
    process.stderr.write(`[shadow-cow-mcp] stdin error: ${err.message}\n`);
  });
}

export { startStdioServer };

function isMainModule() {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(fileURLToPath(import.meta.url)) === realpathSync(process.argv[1]);
  } catch {
    return false;
  }
}

if (isMainModule()) {
  startStdioServer();
}
