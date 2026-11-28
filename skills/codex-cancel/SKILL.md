---
name: codex-cancel
description: >-
  Manual-only slash command (/codex-cancel). Terminates an active background
  OpenAI Codex job by jobId. Only invoke when the user explicitly types
  /codex-cancel; do not auto-trigger.
compatibility: Requires Node.js >= 18.18.
disable-model-invocation: true
metadata:
  invocation: manual-only
  plugin: codex-companion
---

# `/codex-cancel`

终止正在后台运行的 Codex 任务（对标官方 `openai/codex-plugin-cc` 的 `/codex:cancel`）。

## 执行步骤

从本文件所在目录解析[伴侣脚本](../../scripts/codex-companion.mjs)的绝对路径，替换下文的 `<脚本绝对路径>`。在用户的目标工作目录运行命令。

非沙盒重试前，优先使用待审工作区之外的可信插件副本。若使用仓库内副本，先对照可信基线核验整个插件（含本 SKILL.md、scripts/ 及其导入模块），覆盖已提交、暂存、未暂存和未跟踪文件。无法确认来源时改用可信副本；确认后按宿主审批流程仅重试当前命令。

1. 若用户未指定 `<jobId>`，先运行 `status` 列出当前 `running` 状态的任务并确认要取消哪一个；若仅有一个正在运行且用户明确说取消刚才的任务，直接取消该 `jobId`：
   ```bash
   node "<脚本绝对路径>" cancel <jobId> [--cd <dir>]
   ```
   若沙盒阻止访问任务目录或向进程发送信号，按上述核验与审批要求重试当前命令。
2. 向用户确认已取消的 `jobId`。
