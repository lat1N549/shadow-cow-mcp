import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  SandboxError,
  createShadowSandbox,
  deleteSandboxFile,
  destroyShadowSandbox,
  inspectShadowSandbox,
  listShadowSandboxes,
  mergeShadowSandboxToMain,
  patchSandboxFile,
  readSandboxFile,
  resolveSandboxConflictFile,
  rollbackSandboxMerge,
  threeWayMergeText,
  writeSandboxFile,
} from "../src/sandbox-core.mjs";
import { TOOLS } from "../src/server.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));
const SERVER_PATH = join(__dirname, "..", "src", "server.mjs");

function createTempRepo() {
  const dir = mkdtempSync(join(tmpdir(), "shadow-cow-mcp-test-"));
  mkdirSync(join(dir, ".git", "info"), { recursive: true });
  mkdirSync(join(dir, "node_modules", "pkg"), { recursive: true });
  mkdirSync(join(dir, "src", "core"), { recursive: true });
  mkdirSync(join(dir, "src", "untouched"), { recursive: true });

  writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "demo" }, null, 2), "utf8");
  writeFileSync(join(dir, "node_modules", "pkg", "index.js"), "module.exports = 42;\n", "utf8");
  writeFileSync(join(dir, "src", "core", "auth.ts"), "export const a = 1;\nexport const b = 2;\nexport const c = 3;\n", "utf8");
  writeFileSync(join(dir, "src", "untouched", "util.ts"), "export const util = true;\n", "utf8");
  return dir;
}

test("Shadow CoW core: zero-copy mount, isolated write/patch, 3-way merge, conflict resolution, rollback, safe destroy", async () => {
  const repo = createTempRepo();
  try {
    const info = await createShadowSandbox({
      repoRoot: repo,
      threadId: "t-core-1",
      targetFiles: ["src/core/auth.ts"],
    });
    assert.equal(lstatSync(join(info.sandboxRoot, "src", "core", "auth.ts")).isSymbolicLink(), false);
    if (info.junctionCount > 0) {
      assert.equal(lstatSync(join(info.sandboxRoot, "node_modules")).isSymbolicLink(), true);
      assert.equal(lstatSync(join(info.sandboxRoot, "src", "untouched")).isSymbolicLink(), true);
    } else {
      assert.equal(existsSync(join(info.sandboxRoot, "src", "untouched", "util.ts")), false);
    }

    assert.equal(readSandboxFile("t-core-1", "src/core/auth.ts", repo).source, "sandbox");
    assert.equal(readSandboxFile("t-core-1", "package.json", repo).source, "main");

    const patched = patchSandboxFile("t-core-1", "src/core/auth.ts", "export const c = 3;", "export const c = 30;", false, repo);
    assert.equal(patched.replacements, 1);
    assert.match(readFileSync(join(repo, "src", "core", "auth.ts"), "utf8"), /export const c = 3;/);
    assert.match(readSandboxFile("t-core-1", "src/core/auth.ts", repo).content, /export const c = 30;/);

    writeFileSync(
      join(repo, "src", "core", "auth.ts"),
      "export const a = 10;\nexport const b = 2;\nexport const c = 3;\n",
      "utf8",
    );
    const merged = await mergeShadowSandboxToMain("t-core-1", repo);
    assert.equal(merged.ok, true);
    assert.ok(merged.backupId);
    assert.deepEqual(merged.autoMergedFiles, ["src/core/auth.ts"]);
    assert.equal(
      readFileSync(join(repo, "src", "core", "auth.ts"), "utf8"),
      "export const a = 10;\nexport const b = 2;\nexport const c = 30;\n",
    );

    const restored = await rollbackSandboxMerge(repo, merged.backupId);
    assert.deepEqual(restored, ["src/core/auth.ts"]);
    assert.equal(
      readFileSync(join(repo, "src", "core", "auth.ts"), "utf8"),
      "export const a = 10;\nexport const b = 2;\nexport const c = 3;\n",
    );

    await createShadowSandbox({ repoRoot: repo, threadId: "t-conflict", targetFiles: ["src/core/auth.ts"] });
    writeSandboxFile("t-conflict", "src/core/auth.ts", "export const a = 999;\nexport const b = 2;\nexport const c = 3;\n", repo);
    writeFileSync(join(repo, "src", "core", "auth.ts"), "export const a = 777;\nexport const b = 2;\nexport const c = 3;\n", "utf8");
    const conflictRes = await mergeShadowSandboxToMain("t-conflict", repo);
    assert.equal(conflictRes.ok, false);
    assert.equal(conflictRes.conflicts.length, 1);
    assert.match(conflictRes.conflicts[0].mergedWithMarkers, /<<<<<<< MAIN/);

    await resolveSandboxConflictFile({
      threadId: "t-conflict",
      relPath: "src/core/auth.ts",
      strategy: "custom",
      customContent: "export const a = 888;\nexport const b = 2;\nexport const c = 3;\n",
      repoRoot: repo,
    });
    assert.match(readFileSync(join(repo, "src", "core", "auth.ts"), "utf8"), /export const a = 888;/);
    assert.equal(inspectShadowSandbox("t-conflict", repo).files.length, 0);

    assert.equal(destroyShadowSandbox("t-core-1", repo), true);
    assert.equal(destroyShadowSandbox("t-conflict", repo), true);
    assert.equal(existsSync(join(repo, "node_modules", "pkg", "index.js")), true);
    assert.equal(existsSync(join(repo, "src", "untouched", "util.ts")), true);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test("MCP stdio protocol end-to-end integration test", async () => {
  const repo = createTempRepo();
  const child = spawn(process.execPath, [SERVER_PATH, "--repo", repo], {
    stdio: ["pipe", "pipe", "pipe"],
  });

  let stdoutBuf = "";
  const pending = new Map();
  child.stdout.on("data", (chunk) => {
    stdoutBuf += chunk.toString("utf8");
    let idx;
    while ((idx = stdoutBuf.indexOf("\n")) !== -1) {
      const line = stdoutBuf.slice(0, idx).trim();
      stdoutBuf = stdoutBuf.slice(idx + 1);
      if (!line) continue;
      const msg = JSON.parse(line);
      const resolver = pending.get(msg.id);
      if (resolver) {
        pending.delete(msg.id);
        resolver(msg);
      }
    }
  });

  let reqId = 1;
  const rpc = (method, params) =>
    new Promise((resolve, reject) => {
      const id = reqId++;
      const timer = setTimeout(() => reject(new Error(`RPC timeout: ${method}`)), 5000);
      pending.set(id, (msg) => {
        clearTimeout(timer);
        resolve(msg);
      });
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    });

  const callTool = async (name, args) => {
    const resp = await rpc("tools/call", { name, arguments: args });
    assert.equal(resp.error, undefined);
    assert.equal(resp.result.isError, false, resp.result.content?.[0]?.text);
    return JSON.parse(resp.result.content[0].text);
  };

  try {
    const init = await rpc("initialize", {
      protocolVersion: "2024-11-05",
      capabilities: {},
      clientInfo: { name: "test-client", version: "1.0.0" },
    });
    assert.equal(init.result.serverInfo.name, "shadow-cow-mcp");
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`);

    const listResp = await rpc("tools/list", {});
    const toolNames = listResp.result.tools.map((t) => t.name);
    assert.ok(toolNames.includes("sandbox_create"));
    assert.ok(toolNames.includes("sandbox_patch"));
    assert.ok(toolNames.includes("sandbox_merge"));
    assert.ok(toolNames.includes("sandbox_destroy"));

    const created = await callTool("sandbox_create", { threadId: "mcp-1" });
    assert.equal(created.threadId, "mcp-1");

    await callTool("sandbox_write", {
      threadId: "mcp-1",
      relPath: "src/core/new-feature.ts",
      content: "export const feature = 'ok';\n",
    });
    assert.equal(existsSync(join(repo, "src", "core", "new-feature.ts")), false);

    const inspected = await callTool("sandbox_inspect", { threadId: "mcp-1" });
    assert.equal(inspected.files.length, 1);
    assert.equal(inspected.files[0].op, "add");

    const merged = await callTool("sandbox_merge", { threadId: "mcp-1" });
    assert.equal(merged.ok, true);
    assert.equal(readFileSync(join(repo, "src", "core", "new-feature.ts"), "utf8"), "export const feature = 'ok';\n");

    // Verify structured English error on missing sandbox
    const errResp = await rpc("tools/call", { name: "sandbox_inspect", arguments: { threadId: "non-existent" } });
    assert.equal(errResp.result.isError, true);
    assert.equal(errResp.result.structuredContent.code, "SANDBOX_NOT_FOUND");

    const destroyed = await callTool("sandbox_destroy", { threadId: "mcp-1" });
    assert.equal(destroyed.destroyed, true);
  } finally {
    child.kill();
    rmSync(repo, { recursive: true, force: true });
  }
});

test("Path safety, ID collision resistance, delete conflicts, whitespace patch, CRLF, large & binary files", async () => {
  const repo = createTempRepo();
  try {
    // 1. ID collision resistance
    const sb1 = await createShadowSandbox({ repoRoot: repo, threadId: "task/1" });
    const sb2 = await createShadowSandbox({ repoRoot: repo, threadId: "task:1" });
    assert.notEqual(sb1.sandboxRoot, sb2.sandboxRoot);
    assert.equal(listShadowSandboxes(repo).length, 2);

    // 2. Path traversal and protected paths
    for (const badPath of ["a/..", "../outside.txt", "a/b/../../c", ".git/config", ".shadow-cow/x", "/etc/passwd", "C:\\Windows\\win.ini", "foo\0bar"]) {
      assert.throws(
        () => writeSandboxFile("task/1", badPath, "x", repo),
        (err) => err instanceof SandboxError && (err.code === "INVALID_PATH" || err.code === "PROTECTED_PATH"),
        `Expected rejection for path: ${badPath}`,
      );
    }

    // 3. Delete non-existent file does not create phantom delete entry
    deleteSandboxFile("task/1", "src/never-existed.ts", repo);
    assert.equal(inspectShadowSandbox("task/1", repo).files.length, 0);

    // 4. Delete-vs-modify conflict resolution with strategy="sandbox"
    await createShadowSandbox({ repoRoot: repo, threadId: "t-del", targetFiles: ["src/core/auth.ts"] });
    deleteSandboxFile("t-del", "src/core/auth.ts", repo);
    writeFileSync(join(repo, "src", "core", "auth.ts"), "export const modified = true;\n", "utf8");
    const delConflict = await mergeShadowSandboxToMain("t-del", repo);
    assert.equal(delConflict.ok, false);
    assert.equal(delConflict.conflicts.length, 1);

    await resolveSandboxConflictFile({
      threadId: "t-del",
      relPath: "src/core/auth.ts",
      strategy: "sandbox",
      repoRoot: repo,
    });
    assert.equal(existsSync(join(repo, "src", "core", "auth.ts")), false);
    assert.equal(inspectShadowSandbox("t-del", repo).files.length, 0);

    // 5. Whitespace-only oldText in patchSandboxFile
    writeSandboxFile("task/1", "src/ws.ts", "a\n   \nb\n", repo);
    const wsRes = patchSandboxFile("task/1", "src/ws.ts", "   ", "  ", false, repo);
    assert.equal(wsRes.replacements, 1);
    assert.equal(readSandboxFile("task/1", "src/ws.ts", repo).content, "a\n  \nb\n");

    // 6. CRLF preservation in threeWayMergeText
    const crlfMerged = threeWayMergeText("a\r\nb\r\nc\r\n", "a1\r\nb\r\nc\r\n", "a\r\nb\r\nc1\r\n");
    assert.equal(crlfMerged.clean, true);
    assert.equal(crlfMerged.output, "a1\r\nb\r\nc1\r\n");

    // 7. Large file localized edit does not OOM
    const bigBase = Array.from({ length: 15000 }, (_, i) => `line-${i}`).join("\n") + "\n";
    const bigMain = bigBase.replace("line-10\n", "line-10-main\n");
    const bigSandbox = bigBase.replace("line-14990\n", "line-14990-sandbox\n");
    const bigMerged = threeWayMergeText(bigBase, bigMain, bigSandbox);
    assert.equal(bigMerged.clean, true);
    assert.ok(bigMerged.output.includes("line-10-main\n"));
    assert.ok(bigMerged.output.includes("line-14990-sandbox\n"));

    // 8. Binary file conflict detection
    const binPath = join(repo, "src", "asset.bin");
    writeFileSync(binPath, Buffer.from([0x00, 0x01, 0x02, 0x03]));
    await createShadowSandbox({ repoRoot: repo, threadId: "t-bin", targetFiles: ["src/asset.bin"] });
    writeFileSync(join(repo, ".shadow-cow", "sandboxes", "t-bin", "src", "asset.bin"), Buffer.from([0x00, 0x01, 0x99, 0x03]));
    writeFileSync(binPath, Buffer.from([0x00, 0x01, 0x88, 0x03]));
    const binMerge = await mergeShadowSandboxToMain("t-bin", repo);
    assert.equal(binMerge.ok, false);
    assert.equal(binMerge.conflicts[0].binary, true);

    assert.equal(destroyShadowSandbox("task/1", repo), true);
    assert.equal(destroyShadowSandbox("task:1", repo), true);
    assert.equal(destroyShadowSandbox("t-del", repo), true);
    assert.equal(destroyShadowSandbox("t-bin", repo), true);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test("MCP Content-Length framing with split first chunk, annotations, and version negotiation", async () => {
  // Verify TOOLS import has annotations and did not hang stdin
  assert.equal(TOOLS.length, 12);
  for (const tool of TOOLS) {
    assert.ok(tool.annotations, `Missing annotations on ${tool.name}`);
  }

  const repo = createTempRepo();
  const child = spawn(process.execPath, [SERVER_PATH, "--repo", repo], {
    stdio: ["pipe", "pipe", "pipe"],
  });

  let rawBuf = Buffer.alloc(0);
  const pending = new Map();
  child.stdout.on("data", (chunk) => {
    rawBuf = Buffer.concat([rawBuf, chunk]);
    while (true) {
      const headerEnd = rawBuf.indexOf("\r\n\r\n");
      if (headerEnd === -1) break;
      const header = rawBuf.subarray(0, headerEnd).toString("utf8");
      const m = /Content-Length:\s*(\d+)/i.exec(header);
      if (!m) break;
      const len = Number.parseInt(m[1], 10);
      const start = headerEnd + 4;
      if (rawBuf.length < start + len) break;
      const body = rawBuf.subarray(start, start + len).toString("utf8");
      rawBuf = rawBuf.subarray(start + len);
      const msg = JSON.parse(body);
      const resolver = pending.get(msg.id);
      if (resolver) {
        pending.delete(msg.id);
        resolver(msg);
      }
    }
  });

  const sendFramed = (payload, splitFirst = false) =>
    new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("Framed RPC timeout")), 5000);
      pending.set(payload.id, (msg) => {
        clearTimeout(timer);
        resolve(msg);
      });
      const json = JSON.stringify(payload);
      const frame = `Content-Length: ${Buffer.byteLength(json, "utf8")}\r\n\r\n${json}`;
      if (splitFirst) {
        child.stdin.write(frame.slice(0, 8)); // Partial "Content-"
        setTimeout(() => child.stdin.write(frame.slice(8)), 20);
      } else {
        child.stdin.write(frame);
      }
    });

  try {
    // Unsupported future protocol version should fall back to server's latest supported version
    const init = await sendFramed(
      {
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: { protocolVersion: "2099-01-01", capabilities: {}, clientInfo: { name: "t", version: "1" } },
      },
      true,
    );
    assert.equal(init.result.protocolVersion, "2025-06-18");

    // Whitespace-only oldText over MCP tools/call
    await sendFramed({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "sandbox_create", arguments: { threadId: "ws-mcp" } } });
    await sendFramed({
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: { name: "sandbox_write", arguments: { threadId: "ws-mcp", relPath: "src/ws.txt", content: "x\n  \ny\n" } },
    });
    const patchResp = await sendFramed({
      jsonrpc: "2.0",
      id: 4,
      method: "tools/call",
      params: { name: "sandbox_patch", arguments: { threadId: "ws-mcp", relPath: "src/ws.txt", oldText: "  ", newText: "    " } },
    });
    assert.equal(patchResp.result.isError, false);
  } finally {
    child.kill();
    rmSync(repo, { recursive: true, force: true });
  }
});
