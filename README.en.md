# Shadow CoW MCP Server

[简体中文](./README.md) | English

A zero-dependency Model Context Protocol (MCP) server for isolated file editing backed by **NTFS Junction / symlink zero-copy mounts + Copy-on-Write (CoW)**, line-level 3-way LCS merging, cross-process locking, and automatic pre-merge backups.

## Features

- **Zero external dependencies**: Built exclusively with Node.js (`>=20`) standard library modules.
- **Zero-copy directory mounting**: Mounts untouched directories (such as `node_modules`) via NTFS Junctions on Windows (no admin privileges required) or symlinks on macOS/Linux.
- **Copy-on-Write isolation**: Splits ancestor junctions lazily when a file is written or patched and snapshots a SHA-256 baseline without mutating the main repository.
- **Three-way LCS merge & rollback**: Auto-merges non-overlapping edits under a cross-process lock, aborts atomically on conflict, and writes a pre-merge backup for instant rollback.
- **Git-friendly**: Automatically appends `.shadow-cow/` to `.git/info/exclude` (configurable via `SHADOW_COW_DIR`).

## Tools

| Tool | Description |
| :--- | :--- |
| `sandbox_create` | Create or reuse a Shadow CoW sandbox and optionally pre-materialize files. |
| `sandbox_list` | List all existing sandboxes and their diff summaries in a repository. |
| `sandbox_materialize` | Copy-on-write materialize a file into the sandbox and record its SHA-256 baseline. |
| `sandbox_read` | Read a text file from the sandbox view (transparently falls back to main if untouched). |
| `sandbox_write` | Auto-materialize baseline and write full text content into the sandbox. |
| `sandbox_patch` | Auto-materialize baseline and apply an exact text replacement inside the sandbox. |
| `sandbox_delete` | Mark a file as deleted in the sandbox (applied to main only on merge). |
| `sandbox_inspect` | Inspect line-level additions/deletions and detect concurrent main repository drift. |
| `sandbox_merge` | Three-way LCS merge into main under a cross-process lock with pre-merge backup. |
| `sandbox_resolve` | Resolve a conflicted file using `sandbox`, `main`, or `custom` content. |
| `sandbox_rollback` | Restore main to its pre-merge state using a `backupId`. |
| `sandbox_destroy` | Unlink all junctions/symlinks bottom-up before deleting the sandbox directory. |

## Configuration

### Ask Your AI to Install (Recommended)

Copy and paste the following prompt into your AI coding assistant (Antigravity, Claude Code, Cursor, Windsurf, Cline, etc.) to install and configure this MCP automatically:

```text
Please install and configure `shadow-cow-mcp` (repository: https://github.com/lat1N549/shadow-cow-mcp) for my current workspace:

1. Verify that Node.js >= 20 is available on this machine.
2. Acquire `shadow-cow-mcp`:
   - If published on npm, use `npx -y shadow-cow-mcp`;
   - Otherwise, clone `https://github.com/lat1N549/shadow-cow-mcp.git` to a local directory (e.g. `~/.mcp/shadow-cow-mcp`).
3. Configure `shadow-cow` as a `stdio` MCP server:
   - npm: `npx -y shadow-cow-mcp --repo <absolute-path-to-current-workspace>`;
   - local source: `node <absolute-path-to-shadow-cow-mcp>/src/server.mjs --repo <absolute-path-to-current-workspace>`.
4. Merge this entry into the appropriate MCP config file for this client (e.g., `.mcp.json` or the client's MCP settings) without overwriting existing servers.
5. Once configured, call `sandbox_list` to verify the server is connected, and report the config path and verification result.
```

### Local source (`.mcp.json`)

```json
{
  "mcpServers": {
    "shadow-cow": {
      "type": "stdio",
      "command": "node",
      "args": [
        "<path-to-shadow-cow-mcp>/src/server.mjs",
        "--repo",
        "<path-to-your-repo>"
      ]
    }
  }
}
```

### Via `npx` (once published to npm)

```json
{
  "mcpServers": {
    "shadow-cow": {
      "type": "stdio",
      "command": "npx",
      "args": [
        "-y",
        "shadow-cow-mcp",
        "--repo",
        "<path-to-your-repo>"
      ]
    }
  }
}
```

### Environment Variables

- `SHADOW_COW_REPO_ROOT` — Default repository root when `--repo` and per-call `repoRoot` are omitted.
- `SHADOW_COW_DIR` — Override the sandbox root directory name inside the repository (default: `.shadow-cow`).

## Known Limitations

- Only untouched **subdirectories** are mounted as junctions/symlinks inside the sandbox; root-level and sibling untouched files are read transparently via `sandbox_read` rather than hardlinked into the sandbox directory.
- Concurrent modifications to binary files are detected and flagged as conflicts rather than merged automatically; resolve them with `sandbox_resolve` (`sandbox` or `main`).

## Development

```bash
npm test
```

## License

[MIT](./LICENSE)
