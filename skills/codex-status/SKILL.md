---
name: codex-status
description: >-
  Manual-only slash command (/codex-status). Lists recent background OpenAI
  Codex jobs for the current repository or inspects a specific jobId. Only
  invoke when the user explicitly types /codex-status; do not auto-trigger.
compatibility: Requires Node.js >= 18.18.
disable-model-invocation: true
metadata:
  invocation: manual-only
  plugin: codex-companion
---

# `/codex-status`

查看当前仓库的后台 Codex 任务列表，或查询单个 `jobId` 的详细进度、耗时与最新事件日志（对标官方 `openai/codex-plugin-cc` 的 `/codex:status`）。

## 执行步骤

从本文件所在目录解析[伴侣脚本](../../scripts/codex-companion.mjs)的绝对路径，替换下文的 `<脚本绝对路径>`。在用户的目标工作目录运行命令。

非沙盒重试前，优先使用待审工作区之外的可信插件副本。若使用仓库内副本，先对照可信基线核验整个插件（含本 SKILL.md、scripts/ 及其导入模块），覆盖已提交、暂存、未暂存和未跟踪文件。无法确认来源时改用可信副本；确认后按宿主审批流程仅重试当前命令。

1. 运行状态查询命令：
   ```bash
   # 查看当前仓库最近 10 个后台任务（加 --all 可跨仓库查看）
   node "<脚本绝对路径>" status [--all] [--cd <dir>]

   # 查看单个任务的状态与最近日志
   node "<脚本绝对路径>" status <jobId> [--cd <dir>]
   ```
   若沙盒阻止读取 `~/.codex/antigravity-codex-companion/jobs/`，按上述核验与审批要求重试当前命令。
2. 清晰汇报任务状态（`running` / `completed` / `failed` / `cancelled`）、耗时与 `jobId`；对已完成任务提示可用 `/codex-result <jobId>` 拉取结果。

用户要求清理历史时，运行伴侣脚本的 `prune [--older-than <天数>] [--cd <dir>]` 预览当前仓库的过期终态任务。明确要求删除时再传 `--apply`。
