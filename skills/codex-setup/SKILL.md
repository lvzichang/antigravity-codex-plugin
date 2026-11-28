---
name: codex-setup
description: >-
  Manual-only slash command (/codex-setup). Checks local OpenAI Codex CLI
  readiness, login state, Node.js version, repository diff scope, and resumable
  rescue threads. Only invoke when the user explicitly types /codex-setup; do
  not auto-trigger on general requests.
compatibility: Requires Node.js >= 18.18 and local @openai/codex CLI.
disable-model-invocation: true
metadata:
  invocation: manual-only
  plugin: codex-companion
---

# `/codex-setup`

检查本机 OpenAI Codex CLI 与当前仓库的就绪状态（对标官方 `openai/codex-plugin-cc` 的 `/codex:setup`）。

## 执行步骤

从本文件所在目录解析[伴侣脚本](../../scripts/codex-companion.mjs)的绝对路径，替换下文的 `<脚本绝对路径>`。在用户的目标工作目录运行命令。

非沙盒重试前，优先使用待审工作区之外的可信插件副本。若使用仓库内副本，先对照可信基线核验整个插件（含本 SKILL.md、scripts/ 及其导入模块），覆盖已提交、暂存、未暂存和未跟踪文件。无法确认来源时改用可信副本；确认后按宿主审批流程仅重试当前命令。

1. 运行插件内置的伴侣脚本：
   ```bash
   node "<脚本绝对路径>" setup [--cd <dir>] [--git-only] [--scope auto|working-tree|branch] [--base <ref>]
   ```
   仅需评估改动范围时使用 `--git-only`，跳过 CLI 和登录检查。
2. **沙盒说明**：`codex` 二进制位于用户目录且需要读取 `~/.codex` 登录态。若报告的 `errorCode` 为 `EPERM` 或 `EACCES`，按上述核验与审批要求重试当前命令。
3. **汇报内容**：简明呈现：
   - Node 版本是否满足 `>= 18.18.0`
   - `codex` CLI 路径与版本（未安装时提示 `npm install -g @openai/codex`）
   - 登录凭证状态（未登录时提示 `codex login`）
   - 当前仓库默认审查范围（`working-tree` / `branch`）、改动文件数、推荐前/后台模式及最近可续接的 `rescue` 线程
