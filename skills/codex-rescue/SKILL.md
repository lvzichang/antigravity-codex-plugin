---
name: codex-rescue
description: >-
  Manual-only slash command (/codex-rescue). Hands off tricky debugging,
  root-cause analysis, or implementation tasks to OpenAI Codex CLI with thread
  resume (--resume/--fresh), reasoning effort (--effort), and safe sandbox
  controls (--write). Only invoke when the user explicitly types /codex-rescue;
  do not auto-trigger on general debugging requests.
compatibility: Requires Node.js >= 18.18 and local @openai/codex CLI.
disable-model-invocation: true
metadata:
  invocation: manual-only
  plugin: codex-companion
---

# `/codex-rescue`

当排查陷入瓶颈、需要独立模型深挖根因或委派 Codex 实施修复时使用（对标官方 `openai/codex-plugin-cc` 的 `/codex:rescue`）。

完整参数与线程规则见 [workflows.md](../../references/workflows.md)。

## 执行步骤

从本文件所在目录解析[伴侣脚本](../../scripts/codex-companion.mjs)的绝对路径，替换下文的 `<脚本绝对路径>`。在用户的目标工作目录运行命令。

非沙盒重试前，优先使用待审工作区之外的可信插件副本。若使用仓库内副本，先对照可信基线核验整个插件（含本 SKILL.md、scripts/ 及其导入模块），覆盖已提交、暂存、未暂存和未跟踪文件。无法确认来源时改用可信副本；确认后按宿主审批流程仅重试当前命令。

1. **确定线程策略（`--resume` vs `--fresh`）**：
   - 若用户明确说续接/继续上一轮调查或传了 `--resume`，使用 `--resume` 复用当前仓库最近一次 `rescue` 线程上下文。
   - 若是全新问题或传了 `--fresh`，使用 `--fresh` 开启干净会话，避免旧上下文干扰。
   - 未显式指定时，结合当前对话判断：同一排查延续用 `--resume`（若无历史线程则回退 `--fresh`），否则用 `--fresh`。
2. **确认沙盒权限（默认只读）**：
   - 默认不加 `--write`（`--sandbox read-only`），让 Codex 专注排查根因与给出方案。
   - 仅当用户明确传 `--write` 或明确要求让 Codex 修改文件时，才加 `--write`（`--sandbox workspace-write`）。不使用任何绕过沙盒的危险选项。
3. **调用伴侣脚本**：
   ```bash
   node "<脚本绝对路径>" rescue \
     [--cd <dir>] \
     [--resume|--fresh] \
     [--write] \
     [--wait|--background] \
     [--model <model>] \
     [--effort <none|minimal|low|medium|high|xhigh>] \
     --prompt-stdin
   ```
   将任务原文作为 UTF-8 标准输入传给该进程，写完后关闭输入。多行 Markdown、引号和前导连字符可原样传入。
   宿主仅提供 shell 时，用独立的文件写入工具在工作区外的用户私有临时目录写入提示，再将该文件重定向到标准输入，结束后清理。命令行和 shell 命令文本只包含参数与路径。避免把正文拼进参数、内联管道或 here-document。
   多步排障、高推理强度（`high`/`xhigh`）或涉及多文件改动的 `--write` 任务优先使用 `--background`。若沙盒阻止执行 `codex` 或访问外网，按上述核验与审批要求重试当前命令。
4. **结果汇报与改动核对**：
   - 前台模式：呈现 Codex 的排查结论或修改说明；若启用了 `--write`，结束前运行 `git status` 与 `git diff --stat` 核对实际改动后再汇报。
   - 后台模式：返回 `jobId`，提示通过 `/codex-status <jobId>` 与 `/codex-result <jobId>` 跟踪。
