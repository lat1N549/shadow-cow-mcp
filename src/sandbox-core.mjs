import { createHash, randomBytes } from "node:crypto";
import {
  closeSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, isAbsolute, join, normalize, relative, resolve, sep } from "node:path";

const SANDBOX_ROOT_DIR = process.env.SHADOW_COW_DIR?.trim() || ".shadow-cow";
const SANDBOXES_SUBDIR = "sandboxes";
const BACKUPS_SUBDIR = "backups";
const META_DIR = ".shadow-cow-meta";
const MANIFEST_FILE = "manifest.json";
const MERGE_LOCK_FILE = ".merge.lock";
const MERGE_LOCK_STALE_MS = 60_000;
const MERGE_LOCK_WAIT_MS = 10_000;
const MAX_LCS_DP_CELLS = 10_000_000;

// In-memory runtime index: threadId -> sandboxRoot
const activeRegistry = new Map();

export class SandboxError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "SandboxError";
    this.code = code;
  }
}

function sanitizeId(raw) {
  if (typeof raw !== "string" || !raw.trim()) {
    throw new SandboxError("INVALID_SANDBOX_ID", "Invalid sandbox ID: must be a non-empty string");
  }
  const safe = raw.replace(/[^a-zA-Z0-9._-]/g, "_");
  const needsHash = safe !== raw || safe.length > 80 || safe === "." || safe === "..";
  if (!needsHash) {
    return safe;
  }
  const hash = createHash("sha256").update(raw).digest("hex").slice(0, 8);
  const prefix = safe.replace(/^\.+/, "").slice(0, 71) || "id";
  return `${prefix}-${hash}`;
}

function toPosix(relPath) {
  return relPath.replace(/\\/g, "/").replace(/^\/+/, "").replace(/\/+$/, "");
}

function assertSafeRelPath(relPath) {
  if (typeof relPath !== "string") {
    throw new SandboxError("INVALID_PATH", "Relative path must be a string");
  }
  const trimmed = relPath.trim();
  if (!trimmed || trimmed.includes("\0")) {
    throw new SandboxError("INVALID_PATH", `Unsafe relative path: ${relPath}`);
  }
  if (isAbsolute(trimmed) || /^[a-zA-Z]:/.test(trimmed) || trimmed.startsWith("/") || trimmed.startsWith("\\")) {
    throw new SandboxError("INVALID_PATH", `Absolute path is not allowed: ${relPath}`);
  }
  const posix = toPosix(trimmed);
  if (!posix) {
    throw new SandboxError("INVALID_PATH", `Unsafe relative path: ${relPath}`);
  }
  const parts = posix.split("/");
  if (parts.some((seg) => !seg || seg === "." || seg === "..")) {
    throw new SandboxError("INVALID_PATH", `Unsafe relative path: ${relPath}`);
  }
  if (
    posix === ".git" ||
    posix.startsWith(".git/") ||
    posix === SANDBOX_ROOT_DIR ||
    posix.startsWith(`${SANDBOX_ROOT_DIR}/`) ||
    posix === META_DIR ||
    posix.startsWith(`${META_DIR}/`)
  ) {
    throw new SandboxError("PROTECTED_PATH", `Modifying protected path is not allowed: ${relPath}`);
  }
  return posix;
}

function resolveContainedPath(baseDir, relPath) {
  const cleanBase = normalize(resolve(baseDir));
  const full = normalize(resolve(cleanBase, ...relPath.split("/")));
  const basePrefix = cleanBase.endsWith(sep) ? cleanBase : cleanBase + sep;
  const cmpFull = process.platform === "win32" ? full.toLowerCase() : full;
  const cmpPrefix = process.platform === "win32" ? basePrefix.toLowerCase() : basePrefix;
  if (!cmpFull.startsWith(cmpPrefix)) {
    throw new SandboxError("INVALID_PATH", `Path escapes base directory: ${relPath}`);
  }
  return full;
}

function isBinaryBuffer(buf) {
  const len = Math.min(buf.length, 8192);
  for (let i = 0; i < len; i++) {
    if (buf[i] === 0) return true;
  }
  return false;
}

function sha256Buffer(buf) {
  return createHash("sha256").update(buf).digest("hex");
}

function sha256File(filePath) {
  try {
    if (!statSync(filePath).isFile()) return null;
    return sha256Buffer(readFileSync(filePath));
  } catch {
    return null;
  }
}

function ensureGitExclude(repoRoot) {
  const excludeFile = join(repoRoot, ".git", "info", "exclude");
  if (!existsSync(dirname(excludeFile))) return;
  try {
    const existing = existsSync(excludeFile) ? readFileSync(excludeFile, "utf8") : "";
    const lines = existing.split(/\r?\n/).map((l) => l.trim());
    const dirPattern = `${SANDBOX_ROOT_DIR}/`;
    if (!lines.includes(dirPattern) && !lines.includes(SANDBOX_ROOT_DIR)) {
      const prefix = existing && !existing.endsWith("\n") ? "\n" : "";
      writeFileSync(excludeFile, `${existing}${prefix}${dirPattern}\n`, "utf8");
    }
  } catch {
    // Ignore when not a Git repository or .git/info/exclude is not writable
  }
}

function manifestPath(sandboxRoot) {
  return join(sandboxRoot, META_DIR, MANIFEST_FILE);
}

function basesDir(sandboxRoot) {
  return join(sandboxRoot, META_DIR, "bases");
}

function readManifest(sandboxRoot) {
  const file = manifestPath(sandboxRoot);
  if (!existsSync(file)) {
    throw new SandboxError("MANIFEST_NOT_FOUND", `Sandbox manifest not found: ${file}`);
  }
  return JSON.parse(readFileSync(file, "utf8"));
}

function writeManifest(manifest) {
  const metaDir = join(manifest.sandboxRoot, META_DIR);
  mkdirSync(metaDir, { recursive: true });
  const target = manifestPath(manifest.sandboxRoot);
  const tmp = `${target}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmp, JSON.stringify(manifest, null, 2), "utf8");
  renameSync(tmp, target);
}

function createDirLink(targetDir, linkPath) {
  // Use NTFS Junction on Windows to mount directories without admin privileges
  const linkType = process.platform === "win32" ? "junction" : "dir";
  try {
    symlinkSync(targetDir, linkPath, linkType);
    return true;
  } catch {
    return false;
  }
}

function isSymlinkOrJunction(fullPath) {
  try {
    return lstatSync(fullPath).isSymbolicLink();
  } catch {
    return false;
  }
}

function removeLinkOnly(fullPath) {
  if (!existsSync(fullPath) && !isSymlinkOrJunction(fullPath)) return;
  // Unlink only the link node itself; never recurse into the main repository target
  if (isSymlinkOrJunction(fullPath)) {
    try {
      unlinkSync(fullPath);
    } catch {
      rmSync(fullPath, { force: true });
    }
  }
}

function resolveSandboxRoot(repoRoot, threadId) {
  return join(repoRoot, SANDBOX_ROOT_DIR, SANDBOXES_SUBDIR, sanitizeId(threadId));
}

function findSandboxRootByThread(threadId, repoRoot) {
  if (repoRoot) {
    const candidate = resolveSandboxRoot(normalize(resolve(repoRoot)), threadId);
    if (existsSync(manifestPath(candidate))) {
      activeRegistry.set(threadId, candidate);
      return candidate;
    }
  }
  const cached = activeRegistry.get(threadId);
  if (cached && existsSync(manifestPath(cached))) return cached;
  throw new SandboxError("SANDBOX_NOT_FOUND", `Shadow CoW sandbox not found for thread: ${threadId}`);
}

function mountDirectoryChildrenAsJunctions(repoDir, sandboxDir, relPrefix, manifest) {
  mkdirSync(sandboxDir, { recursive: true });
  const entries = readdirSync(repoDir, { withFileTypes: true });
  for (const entry of entries) {
    if (entry.name === ".git" || entry.name === SANDBOX_ROOT_DIR || entry.name === META_DIR) continue;
    const childRel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
    const srcPath = join(repoDir, entry.name);
    const dstPath = join(sandboxDir, entry.name);
    if (existsSync(dstPath) || isSymlinkOrJunction(dstPath)) continue;
    if (entry.isDirectory()) {
      if (createDirLink(srcPath, dstPath) && !manifest.junctions.includes(childRel)) {
        manifest.junctions.push(childRel);
      }
    }
  }
}

/**
 * Splits ancestor directory junctions along `relPath` into real directories,
 * remounting untouched sibling subdirectories as junctions so only target files are copied.
 */
function splitAncestorsForPath(manifest, relPath) {
  const parts = relPath.split("/");
  const dirParts = parts.slice(0, -1);
  let curRel = "";

  for (const seg of dirParts) {
    curRel = curRel ? `${curRel}/${seg}` : seg;
    const sandboxDir = join(manifest.sandboxRoot, ...curRel.split("/"));
    const repoDir = join(manifest.repoRoot, ...curRel.split("/"));

    if (isSymlinkOrJunction(sandboxDir)) {
      removeLinkOnly(sandboxDir);
      manifest.junctions = manifest.junctions.filter((j) => j !== curRel);
      mkdirSync(sandboxDir, { recursive: true });
      if (existsSync(repoDir) && statSync(repoDir).isDirectory()) {
        mountDirectoryChildrenAsJunctions(repoDir, sandboxDir, curRel, manifest);
      }
    } else if (!existsSync(sandboxDir)) {
      mkdirSync(sandboxDir, { recursive: true });
      if (existsSync(repoDir) && statSync(repoDir).isDirectory()) {
        mountDirectoryChildrenAsJunctions(repoDir, sandboxDir, curRel, manifest);
      }
    }
  }
}

function countLineDelta(baseText, nextText) {
  const baseLines = baseText ? baseText.split(/\r?\n/) : [];
  const nextLines = nextText ? nextText.split(/\r?\n/) : [];
  const baseCounts = new Map();
  for (const line of baseLines) baseCounts.set(line, (baseCounts.get(line) ?? 0) + 1);
  let common = 0;
  for (const line of nextLines) {
    const count = baseCounts.get(line) ?? 0;
    if (count > 0) {
      common += 1;
      baseCounts.set(line, count - 1);
    }
  }
  return {
    adds: Math.max(0, nextLines.length - common),
    dels: Math.max(0, baseLines.length - common),
  };
}

function materializeFileIntoManifest(manifest, rawRelPath) {
  const relPath = assertSafeRelPath(rawRelPath);
  const existing = manifest.entries[relPath];
  const sandboxFile = join(manifest.sandboxRoot, ...relPath.split("/"));
  if (existing && (existing.op === "delete" || existsSync(sandboxFile))) {
    return existing;
  }

  splitAncestorsForPath(manifest, relPath);

  const mainFile = join(manifest.repoRoot, ...relPath.split("/"));
  const existsInMain = existsSync(mainFile) && statSync(mainFile).isFile();

  let baseSha = null;
  let baseSnapshotFile = null;

  if (existsInMain) {
    const buf = readFileSync(mainFile);
    baseSha = sha256Buffer(buf);
    mkdirSync(basesDir(manifest.sandboxRoot), { recursive: true });
    baseSnapshotFile = `${baseSha}.base`;
    const snapshotFull = join(basesDir(manifest.sandboxRoot), baseSnapshotFile);
    if (!existsSync(snapshotFull)) {
      writeFileSync(snapshotFull, buf);
    }
    copyFileSync(mainFile, sandboxFile);
  } else {
    mkdirSync(dirname(sandboxFile), { recursive: true });
    writeFileSync(sandboxFile, "", "utf8");
  }

  const entry = {
    path: relPath,
    op: existsInMain ? "modify" : "add",
    baseSha,
    baseSnapshotFile,
    materializedAt: new Date().toISOString(),
  };
  manifest.entries[relPath] = entry;
  return entry;
}

/**
 * Cross-process merge lock to prevent concurrent agents from racing on main repository writes.
 */
async function withRepoMergeLock(repoRoot, fn) {
  const lockDir = join(repoRoot, SANDBOX_ROOT_DIR);
  mkdirSync(lockDir, { recursive: true });
  const lockFile = join(lockDir, MERGE_LOCK_FILE);
  const token = randomBytes(16).toString("hex");
  const deadline = Date.now() + MERGE_LOCK_WAIT_MS;
  let acquired = false;

  while (!acquired) {
    try {
      const fd = openSync(lockFile, "wx");
      try {
        writeFileSync(fd, JSON.stringify({ pid: process.pid, token, at: new Date().toISOString() }), "utf8");
      } finally {
        closeSync(fd);
      }
      acquired = true;
    } catch (err) {
      if (err && err.code !== "EEXIST") throw err;
      try {
        const st = statSync(lockFile);
        if (Date.now() - st.mtimeMs > MERGE_LOCK_STALE_MS) {
          // Atomically claim the stale lock via rename to avoid TOCTOU race with concurrent waiters
          const stalePath = `${lockFile}.stale.${process.pid}.${Date.now()}.${randomBytes(4).toString("hex")}`;
          try {
            renameSync(lockFile, stalePath);
            unlinkSync(stalePath);
          } catch {
            // Another waiter already claimed or removed it
          }
          continue;
        }
      } catch {
        continue;
      }
      if (Date.now() >= deadline) {
        throw new SandboxError("MERGE_LOCK_TIMEOUT", "Timed out waiting for repository merge lock; please retry");
      }
      await new Promise((r) => setTimeout(r, 40));
    }
  }

  try {
    return await fn();
  } finally {
    try {
      const current = JSON.parse(readFileSync(lockFile, "utf8"));
      if (current?.token === token) {
        unlinkSync(lockFile);
      }
    } catch {
      // Lock already removed or unreadable
    }
  }
}

/**
 * Creates or reuses a Shadow CoW sandbox backed by NTFS Junction / symlink mounts.
 */
export async function createShadowSandbox(input) {
  if (!input?.repoRoot || !isAbsolute(input.repoRoot) || !existsSync(input.repoRoot)) {
    throw new SandboxError("INVALID_REPO_ROOT", "Invalid repository path: must be an existing absolute path");
  }
  const repoRoot = normalize(resolve(input.repoRoot));
  if (!statSync(repoRoot).isDirectory()) {
    throw new SandboxError("INVALID_REPO_ROOT", `Repository path is not a directory: ${repoRoot}`);
  }

  ensureGitExclude(repoRoot);

  const sandboxRoot = resolveSandboxRoot(repoRoot, input.threadId);
  if (existsSync(manifestPath(sandboxRoot))) {
    activeRegistry.set(input.threadId, sandboxRoot);
    const existing = readManifest(sandboxRoot);
    for (const rel of input.targetFiles ?? []) {
      materializeFileIntoManifest(existing, rel);
    }
    writeManifest(existing);
    return inspectShadowSandbox(input.threadId, repoRoot);
  }

  mkdirSync(sandboxRoot, { recursive: true });
  const manifest = {
    version: 1,
    threadId: input.threadId,
    repoRoot,
    sandboxRoot,
    createdAt: new Date().toISOString(),
    junctions: [],
    entries: {},
  };

  mountDirectoryChildrenAsJunctions(repoRoot, sandboxRoot, "", manifest);

  for (const rel of input.targetFiles ?? []) {
    materializeFileIntoManifest(manifest, rel);
  }

  writeManifest(manifest);
  activeRegistry.set(input.threadId, sandboxRoot);
  return inspectShadowSandbox(input.threadId, repoRoot);
}

/** Materializes a file into the sandbox (copy-on-write), recording a SHA-256 baseline snapshot. */
export function materializeSandboxFile(threadId, relPath, repoRoot) {
  const sandboxRoot = findSandboxRootByThread(threadId, repoRoot);
  const manifest = readManifest(sandboxRoot);
  const entry = materializeFileIntoManifest(manifest, relPath);
  writeManifest(manifest);
  return entry;
}

/**
 * Reads a text file from the sandbox view:
 * - Throws if marked deleted in the sandbox;
 * - Reads the sandbox copy if materialized;
 * - Falls back transparently to the main repository without triggering CoW.
 */
export function readSandboxFile(threadId, rawRelPath, repoRoot) {
  const sandboxRoot = findSandboxRootByThread(threadId, repoRoot);
  const manifest = readManifest(sandboxRoot);
  const relPath = assertSafeRelPath(rawRelPath);
  const entry = manifest.entries[relPath];

  if (entry?.op === "delete") {
    throw new SandboxError("FILE_DELETED_IN_SANDBOX", `File is marked as deleted in sandbox: ${relPath}`);
  }

  const sandboxFile = join(manifest.sandboxRoot, ...relPath.split("/"));
  if (entry && existsSync(sandboxFile) && statSync(sandboxFile).isFile()) {
    return {
      path: relPath,
      source: "sandbox",
      content: readFileSync(sandboxFile, "utf8"),
    };
  }

  const mainFile = join(manifest.repoRoot, ...relPath.split("/"));
  if (!existsSync(mainFile) || !statSync(mainFile).isFile()) {
    throw new SandboxError("FILE_NOT_FOUND", `File not found: ${relPath}`);
  }
  return {
    path: relPath,
    source: "main",
    content: readFileSync(mainFile, "utf8"),
  };
}

/** Materializes baseline if needed and writes full text content into the sandbox without mutating main. */
export function writeSandboxFile(threadId, relPath, content, repoRoot) {
  if (typeof content !== "string") {
    throw new SandboxError("INVALID_ARGUMENT", "File content must be a string");
  }
  const sandboxRoot = findSandboxRootByThread(threadId, repoRoot);
  const manifest = readManifest(sandboxRoot);
  const entry = materializeFileIntoManifest(manifest, relPath);
  if (entry.op === "delete") {
    entry.op = entry.baseSha ? "modify" : "add";
  }
  const sandboxFile = join(manifest.sandboxRoot, ...entry.path.split("/"));
  mkdirSync(dirname(sandboxFile), { recursive: true });
  writeFileSync(sandboxFile, content, "utf8");
  writeManifest(manifest);
  return entry;
}

/** Materializes baseline if needed and applies an exact text replacement inside the sandbox. */
export function patchSandboxFile(threadId, relPath, oldText, newText, replaceAll = false, repoRoot) {
  if (typeof oldText !== "string" || oldText.length === 0) {
    throw new SandboxError("INVALID_ARGUMENT", "oldText must be a non-empty string");
  }
  if (typeof newText !== "string") {
    throw new SandboxError("INVALID_ARGUMENT", "newText must be a string");
  }
  const sandboxRoot = findSandboxRootByThread(threadId, repoRoot);
  const manifest = readManifest(sandboxRoot);
  const entry = materializeFileIntoManifest(manifest, relPath);
  if (entry.op === "delete") {
    throw new SandboxError("FILE_DELETED_IN_SANDBOX", `Cannot patch file marked as deleted in sandbox: ${entry.path}`);
  }
  const sandboxFile = join(manifest.sandboxRoot, ...entry.path.split("/"));
  const current = readFileSync(sandboxFile, "utf8");
  const occurrences = current.split(oldText).length - 1;
  if (occurrences === 0) {
    throw new SandboxError("PATCH_NOT_FOUND", `Exact oldText match not found in ${entry.path}`);
  }
  if (!replaceAll && occurrences > 1) {
    throw new SandboxError(
      "PATCH_AMBIGUOUS",
      `Found ${occurrences} matches in ${entry.path}; provide more specific context or set replaceAll=true`,
    );
  }
  const next = replaceAll ? current.split(oldText).join(newText) : current.replace(oldText, newText);
  writeFileSync(sandboxFile, next, "utf8");
  writeManifest(manifest);
  return {
    entry,
    replacements: replaceAll ? occurrences : 1,
  };
}

/** Marks a file as deleted in the sandbox without touching the main repository until merge. */
export function deleteSandboxFile(threadId, relPath, repoRoot) {
  const sandboxRoot = findSandboxRootByThread(threadId, repoRoot);
  const manifest = readManifest(sandboxRoot);
  const cleanRel = assertSafeRelPath(relPath);
  const existing = manifest.entries[cleanRel];
  const mainFile = resolveContainedPath(manifest.repoRoot, cleanRel);
  const existsInMain = existsSync(mainFile) && statSync(mainFile).isFile();

  // If the file does not exist in main, deleting it simply removes any sandbox-only draft
  if (!existsInMain) {
    const sandboxFile = resolveContainedPath(manifest.sandboxRoot, cleanRel);
    if (existsSync(sandboxFile)) unlinkSync(sandboxFile);
    if (existing) {
      delete manifest.entries[cleanRel];
      writeManifest(manifest);
    }
    return {
      path: cleanRel,
      op: "delete",
      baseSha: null,
      baseSnapshotFile: null,
      existedInMain: false,
    };
  }

  const entry = materializeFileIntoManifest(manifest, cleanRel);
  const sandboxFile = resolveContainedPath(manifest.sandboxRoot, entry.path);
  if (existsSync(sandboxFile)) unlinkSync(sandboxFile);
  entry.op = "delete";
  manifest.entries[entry.path] = entry;
  writeManifest(manifest);
  return entry;
}

/** Inspects sandbox deltas against baseline snapshots and detects main repository drift. */
export function inspectShadowSandbox(threadId, repoRoot) {
  const sandboxRoot = findSandboxRootByThread(threadId, repoRoot);
  const manifest = readManifest(sandboxRoot);
  const files = [];
  let additions = 0;
  let deletions = 0;

  for (const entry of Object.values(manifest.entries)) {
    const sandboxFile = join(manifest.sandboxRoot, ...entry.path.split("/"));
    const mainFile = join(manifest.repoRoot, ...entry.path.split("/"));
    const mainSha = sha256File(mainFile);
    const mainChanged = entry.baseSha !== null && mainSha !== entry.baseSha;

    if (entry.op === "delete") {
      const baseText =
        entry.baseSnapshotFile && existsSync(join(basesDir(manifest.sandboxRoot), entry.baseSnapshotFile))
          ? readFileSync(join(basesDir(manifest.sandboxRoot), entry.baseSnapshotFile), "utf8")
          : "";
      const dels = baseText ? baseText.split(/\r?\n/).length : 0;
      deletions += dels;
      files.push({ path: entry.path, op: "delete", adds: 0, dels, mainChanged });
      continue;
    }

    if (!existsSync(sandboxFile)) continue;
    const nextBuf = readFileSync(sandboxFile);
    const nextSha = sha256Buffer(nextBuf);
    if (entry.op === "modify" && entry.baseSha && nextSha === entry.baseSha) {
      continue;
    }

    const baseBuf =
      entry.baseSnapshotFile && existsSync(join(basesDir(manifest.sandboxRoot), entry.baseSnapshotFile))
        ? readFileSync(join(basesDir(manifest.sandboxRoot), entry.baseSnapshotFile))
        : Buffer.alloc(0);
    if (isBinaryBuffer(baseBuf) || isBinaryBuffer(nextBuf)) {
      files.push({
        path: entry.path,
        op: entry.op,
        adds: 0,
        dels: 0,
        binary: true,
        mainChanged,
      });
      continue;
    }

    const baseText = baseBuf.toString("utf8");
    const nextText = nextBuf.toString("utf8");
    const delta = countLineDelta(baseText, nextText);
    additions += delta.adds;
    deletions += delta.dels;
    files.push({
      path: entry.path,
      op: entry.op,
      adds: delta.adds,
      dels: delta.dels,
      mainChanged,
    });
  }

  return {
    threadId: manifest.threadId,
    repoRoot: manifest.repoRoot,
    sandboxRoot: manifest.sandboxRoot,
    materializedCount: Object.keys(manifest.entries).length,
    junctionCount: manifest.junctions.length,
    files,
    additions,
    deletions,
  };
}

function computeLineHunks(base, target) {
  const n = base.length;
  const m = target.length;

  // Trim identical prefix and suffix to keep DP matrix small for localized edits in large files
  let prefix = 0;
  const minLen = Math.min(n, m);
  while (prefix < minLen && base[prefix] === target[prefix]) prefix++;

  let suffix = 0;
  while (suffix < minLen - prefix && base[n - 1 - suffix] === target[m - 1 - suffix]) suffix++;

  const subN = n - prefix - suffix;
  const subM = m - prefix - suffix;

  if (subN === 0 && subM === 0) return [];
  if (subN === 0 || subM === 0) {
    return [{ baseStart: prefix, baseEnd: prefix + subN, replacement: target.slice(prefix, prefix + subM) }];
  }
  if ((subN + 1) * (subM + 1) > MAX_LCS_DP_CELLS) {
    return null;
  }

  const subBase = base.slice(prefix, prefix + subN);
  const subTarget = target.slice(prefix, prefix + subM);

  const dp = Array.from({ length: subN + 1 }, () => new Uint32Array(subM + 1));
  for (let i = subN - 1; i >= 0; i--) {
    for (let j = subM - 1; j >= 0; j--) {
      dp[i][j] = subBase[i] === subTarget[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
    }
  }
  const matches = [];
  let i = 0;
  let j = 0;
  while (i < subN && j < subM) {
    if (subBase[i] === subTarget[j]) {
      matches.push([i, j]);
      i++;
      j++;
    } else if (dp[i + 1][j] >= dp[i][j + 1]) {
      i++;
    } else {
      j++;
    }
  }
  matches.push([subN, subM]);

  const hunks = [];
  let bi = 0;
  let ti = 0;
  for (const [mb, mt] of matches) {
    if (bi < mb || ti < mt) {
      hunks.push({
        baseStart: prefix + bi,
        baseEnd: prefix + mb,
        replacement: subTarget.slice(ti, mt),
      });
    }
    bi = mb + 1;
    ti = mt + 1;
  }
  return hunks;
}

function detectEol(baseText, mainText, sandboxText) {
  const sample = mainText || baseText || sandboxText || "";
  return sample.includes("\r\n") ? "\r\n" : "\n";
}

/** Performs a line-level LCS three-way text merge against a common baseline. */
export function threeWayMergeText(baseText, mainText, sandboxText) {
  if (mainText === sandboxText) return { clean: true, output: mainText };
  if (mainText === baseText) return { clean: true, output: sandboxText };
  if (sandboxText === baseText) return { clean: true, output: mainText };

  const eol = detectEol(baseText, mainText, sandboxText);
  const trailingNewline = mainText.endsWith("\n") || sandboxText.endsWith("\n");
  const splitLines = (s) => {
    const normalized = s.replace(/\r\n/g, "\n");
    if (!normalized) return [];
    const parts = normalized.split("\n");
    if (parts.length > 0 && parts[parts.length - 1] === "") parts.pop();
    return parts;
  };

  const base = splitLines(baseText);
  const mainLines = splitLines(mainText);
  const sandboxLines = splitLines(sandboxText);

  const oursHunks = computeLineHunks(base, mainLines);
  const theirsHunks = computeLineHunks(base, sandboxLines);
  if (oursHunks === null || theirsHunks === null) {
    return {
      clean: false,
      output: ["<<<<<<< MAIN", ...mainLines, "=======", ...sandboxLines, ">>>>>>> SANDBOX"].join(eol) + eol,
    };
  }

  const out = [];
  let clean = true;
  let pos = 0;
  let oi = 0;
  let ti = 0;

  const applyHunksToSpan = (start, end, hunks) => {
    const res = [];
    let cur = start;
    for (const h of hunks) {
      while (cur < h.baseStart) res.push(base[cur++]);
      res.push(...h.replacement);
      cur = h.baseEnd;
    }
    while (cur < end) res.push(base[cur++]);
    return res;
  };

  while (oi < oursHunks.length || ti < theirsHunks.length) {
    const nextO = oursHunks[oi];
    const nextT = theirsHunks[ti];
    const start = Math.min(nextO ? nextO.baseStart : Infinity, nextT ? nextT.baseStart : Infinity);
    while (pos < start) out.push(base[pos++]);

    let end = start;
    const oGroup = [];
    const tGroup = [];

    let expanded = true;
    while (expanded) {
      expanded = false;
      while (
        oi < oursHunks.length &&
        (oursHunks[oi].baseStart < end ||
          (oursHunks[oi].baseStart === end && (oGroup.length === 0 || oursHunks[oi].baseStart === start)))
      ) {
        const h = oursHunks[oi++];
        oGroup.push(h);
        if (h.baseEnd > end) {
          end = h.baseEnd;
          expanded = true;
        }
      }
      while (
        ti < theirsHunks.length &&
        (theirsHunks[ti].baseStart < end ||
          (theirsHunks[ti].baseStart === end && (tGroup.length === 0 || theirsHunks[ti].baseStart === start)))
      ) {
        const h = theirsHunks[ti++];
        tGroup.push(h);
        if (h.baseEnd > end) {
          end = h.baseEnd;
          expanded = true;
        }
      }
    }

    if (oGroup.length && !tGroup.length) {
      out.push(...applyHunksToSpan(start, end, oGroup));
    } else if (!oGroup.length && tGroup.length) {
      out.push(...applyHunksToSpan(start, end, tGroup));
    } else {
      const oLines = applyHunksToSpan(start, end, oGroup);
      const tLines = applyHunksToSpan(start, end, tGroup);
      if (oLines.length === tLines.length && oLines.every((l, idx) => l === tLines[idx])) {
        out.push(...oLines);
      } else {
        clean = false;
        out.push("<<<<<<< MAIN", ...oLines, "=======", ...tLines, ">>>>>>> SANDBOX");
      }
    }
    pos = end;
  }
  while (pos < base.length) out.push(base[pos++]);

  return { clean, output: out.join(eol) + (trailingNewline && out.length ? eol : "") };
}

/** Three-way merges sandbox changes into the main repository under a cross-process lock with pre-merge backup. */
export async function mergeShadowSandboxToMain(threadId, repoRoot) {
  const sandboxRoot = findSandboxRootByThread(threadId, repoRoot);
  const initialManifest = readManifest(sandboxRoot);

  return withRepoMergeLock(initialManifest.repoRoot, async () => {
    const manifest = readManifest(sandboxRoot);
    const inspected = inspectShadowSandbox(threadId, manifest.repoRoot);

    if (!inspected.files.length) {
      return {
        ok: true,
        threadId,
        backupId: null,
        mergedFiles: [],
        autoMergedFiles: [],
        deletedFiles: [],
        conflicts: [],
      };
    }

    const writes = [];
    const deletes = [];
    const conflicts = [];

    for (const delta of inspected.files) {
      const entry = manifest.entries[delta.path];
      if (!entry) continue;
      const mainFile = join(manifest.repoRoot, ...entry.path.split("/"));
      const sandboxFile = join(manifest.sandboxRoot, ...entry.path.split("/"));
      const mainSha = sha256File(mainFile);

      if (entry.op === "delete") {
        if (entry.baseSha && mainSha && mainSha !== entry.baseSha) {
          const baseText =
            entry.baseSnapshotFile && existsSync(join(basesDir(manifest.sandboxRoot), entry.baseSnapshotFile))
              ? readFileSync(join(basesDir(manifest.sandboxRoot), entry.baseSnapshotFile), "utf8")
              : "";
          const mainText = readFileSync(mainFile, "utf8");
          conflicts.push({
            path: entry.path,
            baseContent: baseText,
            mainContent: mainText,
            sandboxContent: "",
            mergedWithMarkers: `<<<<<<< MAIN (modified)\n${mainText}\n=======\n(deleted in sandbox)\n>>>>>>> SANDBOX\n`,
          });
        } else {
          deletes.push(entry.path);
        }
        continue;
      }

      const sandboxBuf = readFileSync(sandboxFile);

      if ((entry.op === "add" && !existsSync(mainFile)) || (entry.baseSha && mainSha === entry.baseSha)) {
        writes.push({ relPath: entry.path, content: sandboxBuf, autoMerged: false });
        continue;
      }

      const baseBuf =
        entry.baseSnapshotFile && existsSync(join(basesDir(manifest.sandboxRoot), entry.baseSnapshotFile))
          ? readFileSync(join(basesDir(manifest.sandboxRoot), entry.baseSnapshotFile))
          : Buffer.alloc(0);
      const mainBuf = existsSync(mainFile) ? readFileSync(mainFile) : Buffer.alloc(0);

      if (isBinaryBuffer(baseBuf) || isBinaryBuffer(mainBuf) || isBinaryBuffer(sandboxBuf)) {
        if (mainBuf.equals(sandboxBuf)) {
          writes.push({ relPath: entry.path, content: sandboxBuf, autoMerged: false });
        } else {
          conflicts.push({
            path: entry.path,
            binary: true,
            baseContent: "",
            mainContent: "",
            sandboxContent: "",
            mergedWithMarkers: "(binary file conflict: resolve with strategy 'sandbox' or 'main')",
          });
        }
        continue;
      }

      const baseText = baseBuf.toString("utf8");
      const mainText = mainBuf.toString("utf8");
      const sandboxText = sandboxBuf.toString("utf8");

      const mergeRes = threeWayMergeText(baseText, mainText, sandboxText);
      if (mergeRes.clean) {
        writes.push({
          relPath: entry.path,
          content: Buffer.from(mergeRes.output, "utf8"),
          autoMerged: true,
        });
      } else {
        conflicts.push({
          path: entry.path,
          baseContent: baseText,
          mainContent: mainText,
          sandboxContent: sandboxText,
          mergedWithMarkers: mergeRes.output,
        });
      }
    }

    if (conflicts.length > 0) {
      return {
        ok: false,
        threadId,
        backupId: null,
        mergedFiles: [],
        autoMergedFiles: [],
        deletedFiles: [],
        conflicts,
      };
    }

    const backupId = `${Date.now()}-${sanitizeId(threadId)}`;
    const backupDir = join(manifest.repoRoot, SANDBOX_ROOT_DIR, BACKUPS_SUBDIR, backupId);
    mkdirSync(backupDir, { recursive: true });
    const backupRecord = {
      backupId,
      repoRoot: manifest.repoRoot,
      threadId,
      createdAt: new Date().toISOString(),
      files: [],
    };

    const touchedPaths = new Set([...writes.map((w) => w.relPath), ...deletes]);
    let idx = 0;
    for (const rel of touchedPaths) {
      const mainFile = join(manifest.repoRoot, ...rel.split("/"));
      if (existsSync(mainFile) && statSync(mainFile).isFile()) {
        const bf = `${idx++}.bak`;
        copyFileSync(mainFile, join(backupDir, bf));
        backupRecord.files.push({ path: rel, existed: true, backupFile: bf });
      } else {
        backupRecord.files.push({ path: rel, existed: false, backupFile: null });
      }
    }
    writeFileSync(join(backupDir, "backup.json"), JSON.stringify(backupRecord, null, 2), "utf8");

    const mergedFiles = [];
    const autoMergedFiles = [];
    try {
      for (const w of writes) {
        const mainFile = resolveContainedPath(manifest.repoRoot, w.relPath);
        mkdirSync(dirname(mainFile), { recursive: true });
        writeFileSync(mainFile, w.content);
        mergedFiles.push(w.relPath);
        if (w.autoMerged) autoMergedFiles.push(w.relPath);
        const entry = manifest.entries[w.relPath];
        if (entry) {
          const nextSha = sha256Buffer(w.content);
          entry.baseSha = nextSha;
          entry.op = "modify";
          mkdirSync(basesDir(manifest.sandboxRoot), { recursive: true });
          entry.baseSnapshotFile = `${nextSha}.base`;
          writeFileSync(join(basesDir(manifest.sandboxRoot), entry.baseSnapshotFile), w.content);
          writeFileSync(resolveContainedPath(manifest.sandboxRoot, w.relPath), w.content);
        }
      }
      for (const rel of deletes) {
        const mainFile = resolveContainedPath(manifest.repoRoot, rel);
        if (existsSync(mainFile)) unlinkSync(mainFile);
        delete manifest.entries[rel];
      }
      writeManifest(manifest);
    } catch (applyErr) {
      // Best-effort atomic rollback of main repository on partial write failure
      for (const item of backupRecord.files) {
        try {
          const target = resolveContainedPath(manifest.repoRoot, item.path);
          if (item.existed && item.backupFile) {
            mkdirSync(dirname(target), { recursive: true });
            copyFileSync(join(backupDir, item.backupFile), target);
          } else if (!item.existed && existsSync(target)) {
            unlinkSync(target);
          }
        } catch {
          // Continue restoring remaining files
        }
      }
      throw applyErr;
    }

    return {
      ok: true,
      threadId,
      backupId,
      mergedFiles,
      autoMergedFiles,
      deletedFiles: deletes,
      conflicts: [],
    };
  });
}

/** Resolves a single merge conflict using sandbox, main, or custom content under the merge lock. */
export async function resolveSandboxConflictFile(input) {
  const sandboxRoot = findSandboxRootByThread(input.threadId, input.repoRoot);
  const initialManifest = readManifest(sandboxRoot);
  const relPath = assertSafeRelPath(input.relPath);

  return withRepoMergeLock(initialManifest.repoRoot, async () => {
    const manifest = readManifest(sandboxRoot);
    const entry = manifest.entries[relPath];
    if (!entry) {
      throw new SandboxError("ENTRY_NOT_FOUND", `File entry not found in sandbox manifest: ${relPath}`);
    }

    const mainFile = resolveContainedPath(manifest.repoRoot, relPath);
    const sandboxFile = resolveContainedPath(manifest.sandboxRoot, relPath);

    let shouldDelete = false;
    let chosenBuf = null;

    if (input.strategy === "sandbox") {
      if (entry.op === "delete" || !existsSync(sandboxFile)) {
        shouldDelete = true;
      } else {
        chosenBuf = readFileSync(sandboxFile);
      }
    } else if (input.strategy === "main") {
      if (!existsSync(mainFile)) {
        shouldDelete = true;
      } else {
        chosenBuf = readFileSync(mainFile);
      }
    } else if (input.strategy === "custom") {
      if (typeof input.customContent !== "string") {
        throw new SandboxError("INVALID_ARGUMENT", "customContent is required when strategy is 'custom'");
      }
      chosenBuf = Buffer.from(input.customContent, "utf8");
    } else {
      throw new SandboxError("INVALID_STRATEGY", `Unsupported conflict resolution strategy: ${input.strategy}`);
    }

    if (shouldDelete) {
      if (existsSync(mainFile)) unlinkSync(mainFile);
      if (existsSync(sandboxFile)) unlinkSync(sandboxFile);
      delete manifest.entries[relPath];
      writeManifest(manifest);
      return true;
    }

    mkdirSync(dirname(mainFile), { recursive: true });
    writeFileSync(mainFile, chosenBuf);
    mkdirSync(dirname(sandboxFile), { recursive: true });
    writeFileSync(sandboxFile, chosenBuf);

    const nextSha = sha256Buffer(chosenBuf);
    entry.baseSha = nextSha;
    entry.op = "modify";
    mkdirSync(basesDir(manifest.sandboxRoot), { recursive: true });
    entry.baseSnapshotFile = `${nextSha}.base`;
    writeFileSync(join(basesDir(manifest.sandboxRoot), entry.baseSnapshotFile), chosenBuf);
    writeManifest(manifest);
    return true;
  });
}

/** Restores the main repository to its pre-merge state using a backupId from mergeShadowSandboxToMain. */
export async function rollbackSandboxMerge(repoRoot, backupId) {
  const cleanRoot = normalize(resolve(repoRoot));
  return withRepoMergeLock(cleanRoot, async () => {
    const backupDir = join(cleanRoot, SANDBOX_ROOT_DIR, BACKUPS_SUBDIR, sanitizeId(backupId));
    const metaFile = join(backupDir, "backup.json");
    if (!existsSync(metaFile)) {
      throw new SandboxError("BACKUP_NOT_FOUND", `Merge backup not found: ${backupId}`);
    }

    const record = JSON.parse(readFileSync(metaFile, "utf8"));
    const restored = [];
    for (const item of record.files) {
      const target = join(cleanRoot, ...item.path.split("/"));
      if (item.existed && item.backupFile) {
        mkdirSync(dirname(target), { recursive: true });
        copyFileSync(join(backupDir, item.backupFile), target);
      } else if (!item.existed && existsSync(target)) {
        unlinkSync(target);
      }
      restored.push(item.path);
    }
    return restored;
  });
}

/** Safely destroys a sandbox by unlinking all junctions/symlinks bottom-up before removing the directory. */
export function destroyShadowSandbox(threadId, repoRoot) {
  let sandboxRoot;
  try {
    sandboxRoot = findSandboxRootByThread(threadId, repoRoot);
  } catch {
    return false;
  }

  const manifest = readManifest(sandboxRoot);
  const sortedJunctions = [...manifest.junctions].sort((a, b) => b.length - a.length);
  for (const jRel of sortedJunctions) {
    const full = join(sandboxRoot, ...jRel.split("/"));
    removeLinkOnly(full);
  }

  const unlinkAllLinks = (dir) => {
    if (!existsSync(dir)) return;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (isSymlinkOrJunction(full)) {
        removeLinkOnly(full);
      } else if (entry.isDirectory()) {
        unlinkAllLinks(full);
      }
    }
  };
  unlinkAllLinks(sandboxRoot);

  const expectedBase = normalize(join(manifest.repoRoot, SANDBOX_ROOT_DIR, SANDBOXES_SUBDIR)) + sep;
  const resolvedSandbox = normalize(resolve(sandboxRoot));
  if (!resolvedSandbox.toLowerCase().startsWith(expectedBase.toLowerCase())) {
    throw new SandboxError("UNSAFE_DELETE", `Refusing to delete path outside sandbox root: ${resolvedSandbox}`);
  }

  rmSync(resolvedSandbox, { recursive: true, force: true });
  activeRegistry.delete(threadId);
  return true;
}

/** Lists all existing Shadow CoW sandboxes under a repository with their inspection summaries. */
export function listShadowSandboxes(repoRoot) {
  const cleanRoot = normalize(resolve(repoRoot));
  const base = join(cleanRoot, SANDBOX_ROOT_DIR, SANDBOXES_SUBDIR);
  if (!existsSync(base)) return [];
  const results = [];
  for (const entry of readdirSync(base, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const root = join(base, entry.name);
    if (!existsSync(manifestPath(root))) continue;
    try {
      const manifest = readManifest(root);
      activeRegistry.set(manifest.threadId, root);
      results.push(inspectShadowSandbox(manifest.threadId, cleanRoot));
    } catch {
      // Skip corrupted manifests
    }
  }
  return results;
}

export function getSandboxRelativePath(repoRoot, absoluteFilePath) {
  const rel = relative(resolve(repoRoot), resolve(absoluteFilePath));
  return assertSafeRelPath(rel);
}
