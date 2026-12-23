# Shadow CoW MCP Server

简体中文 | [English](./README.en.md)

一个零外部依赖的 Model Context Protocol (MCP) Server，基于 **NTFS Junction / 符号链接零拷贝挂载 + 写时复制（Copy-on-Write）**，为 AI Agent 提供文件级隔离编辑、行级三方 LCS 自动合并、跨进程合并锁以及合并前自动备份回滚能力。

## 核心特性

- **零外部依赖**：仅使用 Node.js（`>=20`）内置标准库，启动快、部署简单。
- **零拷贝目录挂载**：未修改的子目录（如 `node_modules`）在 Windows 上通过 NTFS Junction（无需管理员权限）、在 macOS/Linux 上通过符号链接零拷贝挂载，不复制整个仓库。
- **写时复制（CoW）隔离**：写入或局部替换文件时自动拆分祖先目录链接，复制目标文件并记录 SHA-256 基线快照，绝不直接修改主仓库。
- **三方 LCS 合并与回滚**：在跨进程文件锁保护下执行三方自动合并，遇到冲突原子中止（不污染主仓），成功合并前自动生成备份，支持一键回滚。
- **对 Git 友好**：自动将 `.shadow-cow/` 写入 `.git/info/exclude`（可通过环境变量 `SHADOW_COW_DIR` 自定义目录名）。

## 工具列表

| 工具名 | 说明 |
| :--- | :--- |
| `sandbox_create` | 创建或复用 Shadow CoW 沙箱，支持预物化指定文件。 |
| `sandbox_list` | 列出当前仓库中所有沙箱及其变更摘要。 |
| `sandbox_materialize` | 将指定文件写时复制到沙箱中，拆分祖先目录链接并记录 SHA-256 基线。 |
| `sandbox_read` | 从沙箱视图安全读取文本文件（未物化时透明回退读取主仓库）。 |
| `sandbox_write` | 自动物化基线并将完整文本写入沙箱，不改动主仓库。 |
| `sandbox_patch` | 自动物化基线并在沙箱内执行精确文本替换（适合大文件局部修改）。 |
| `sandbox_delete` | 在沙箱中标记文件为删除（仅在合并时同步到主仓库）。 |
| `sandbox_inspect` | 查看沙箱相对基线的行级增删统计，并检测主仓库并发漂移。 |
| `sandbox_merge` | 在跨进程锁下将沙箱改动三方合并至主仓并自动备份；冲突时原子中止。 |
| `sandbox_resolve` | 按 `sandbox`、`main` 或 `custom` 策略解决单个冲突文件并刷新基线。 |
| `sandbox_rollback` | 根据 `sandbox_merge` 返回的 `backupId` 将主仓库回滚到合并前状态。 |
| `sandbox_destroy` | 自底向上先解除所有 Junction/软链再安全删除沙箱目录，绝不波及主仓。 |

## 配置方式

### 一键让 AI 帮你安装（推荐）

复制以下提示词发给你的 AI 编程助手（如 Antigravity、Claude Code、Cursor、Windsurf、Cline 等），让它自动完成安装与 MCP 配置：

```text
请帮我安装并配置 `shadow-cow-mcp`（项目地址：https://github.com/lat1N549/shadow-cow-mcp ）到当前开发环境：

1. 检查本机 Node.js 版本（要求 >= 20）。
2. 安装或获取 `shadow-cow-mcp`：
   - 若已发布到 npm，可直接使用 `npx -y shadow-cow-mcp`；
   - 否则请将仓库 `https://github.com/lat1N549/shadow-cow-mcp.git` 克隆到本机合适目录（例如 `~/.mcp/shadow-cow-mcp`）。
3. 将 `shadow-cow` 配置为 stdio 类型的 MCP Server：
   - npm 方式：`npx -y shadow-cow-mcp --repo <当前工作区绝对路径>`；
   - 本地源码方式：`node <shadow-cow-mcp 绝对路径>/src/server.mjs --repo <当前工作区绝对路径>`。
4. 将配置写入当前工具对应的 MCP 配置文件（如 `.mcp.json` 或客户端的 MCP 设置文件），注意保留已有其他 MCP 配置不要覆盖。
5. 配置完成后，调用 `sandbox_list` 验证连接是否正常，并告诉我配置路径与验证结果。
```

### 本地源码接入（`.mcp.json`）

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

### 通过 `npx` 接入（发布到 npm 后）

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

### 环境变量

- `SHADOW_COW_REPO_ROOT`：未传 `--repo` 参数或工具参数未指定 `repoRoot` 时的默认仓库绝对路径。
- `SHADOW_COW_DIR`：自定义仓库内沙箱根目录名（默认 `.shadow-cow`）。

## 已知边界与说明

- 沙箱目录仅对未修改的**子目录**创建 Junction/符号链接；根目录及被拆分目录下的未修改同级文件不会硬链到沙箱中，而是通过 `sandbox_read` 透明回退读取主仓库，以彻底避免外部工具误写主仓文件。
- 并发修改二进制文件时会自动识别并上报为二进制冲突，不会按文本强行合并；可通过 `sandbox_resolve` 选择 `sandbox` 或 `main` 解决。

## 开发与测试

```bash
npm test
```

## 开源协议

[MIT](./LICENSE)
