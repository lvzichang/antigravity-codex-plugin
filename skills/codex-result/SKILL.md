---
name: codex-result
description: >-
  Manual-only slash command (/codex-result). Fetches and displays the final
  output of a completed background OpenAI Codex job by jobId. Only invoke when
  the user explicitly types /codex-result; do not auto-trigger.
compatibility: Requires Node.js >= 18.18.
disable-model-invocation: true
metadata:
  invocation: manual-only
  plugin: codex-companion
---

# `/codex-result`

拉取指定后台 Codex 任务的最终结果（对标官方 `openai/codex-plugin-cc` 的 `/codex:result`）。

## 执行步骤

从本文件所在目录解析[伴侣脚本](../../scripts/codex-companion.mjs)的绝对路径，替换下文的 `<脚本绝对路径>`。在用户的目标工作目录运行命令。

非沙盒重试前，优先使用待审工作区之外的可信插件副本。若使用仓库内副本，先对照可信基线核验整个插件（含本 SKILL.md、scripts/ 及其导入模块），覆盖已提交、暂存、未暂存和未跟踪文件。无法确认来源时改用可信副本；确认后按宿主审批流程仅重试当前命令。

1. 传入用户指定的 `jobId`。省略时脚本按完成时间选取当前仓库最近成功的任务。
   ```bash
   node "<脚本绝对路径>" result [jobId] [--cd <dir>]
   ```
   若沙盒阻止读取 `~/.codex/antigravity-codex-companion/jobs/`，按上述核验与审批要求重试当前命令。
2. **输出原则**：
   - 如实呈现任务的最终输出（结构化审查报告或 `rescue` 结论），不删改或曲解 Codex 的结论。
   - 若该任务是 `--write` 模式的 `rescue` 任务且已执行完毕，顺便运行 `git status` / `git diff --stat` 提示用户当前工作区变更概况。
