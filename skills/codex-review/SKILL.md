---
name: codex-review
description: >-
  Manual-only slash command (/codex-review). Runs a strict read-only standard
  code review with OpenAI Codex CLI and returns a structured verdict and
  prioritized findings. Only invoke when the user explicitly types /codex-review;
  do not auto-trigger on general code review requests.
compatibility: Requires Node.js >= 18.18 and local @openai/codex CLI.
disable-model-invocation: true
metadata:
  invocation: manual-only
  plugin: codex-companion
---

# `/codex-review`

调用本机 OpenAI Codex CLI 对当前工作区变更或分支差异执行**严格只读**的标准 Code Review（对标官方 `openai/codex-plugin-cc` 的 `/codex:review`）。

完整参数与范围判定规则见 [workflows.md](../../references/workflows.md)。

## 执行步骤

从本文件所在目录解析[伴侣脚本](../../scripts/codex-companion.mjs)的绝对路径，替换下文的 `<脚本绝对路径>`。在用户的目标工作目录运行命令。

非沙盒重试前，优先使用待审工作区之外的可信插件副本。若使用仓库内副本，先对照可信基线核验整个插件（含本 SKILL.md、scripts/ 及其导入模块），覆盖已提交、暂存、未暂存和未跟踪文件。无法确认来源时改用可信副本；确认后按宿主审批流程仅重试当前命令。

1. **评估范围与变更体量**（若用户未明确传 `--wait` 或 `--background`）：
   - 用户未指定运行模式时，可用 `setup --git-only` 读取 `repository.recommendedReviewMode`，沿用本次审查的 `--cd`、`--scope` 和 `--base`。
   - 未跟踪文件也视为有效待审改动。
   - 改动集中在 1–2 个小文件时选用 `--wait` 前台等待；涉及多文件或较大改动时优先选用 `--background` 后台执行，避免阻塞当前会话。
2. **调用伴侣脚本**：
   ```bash
   node "<脚本绝对路径>" review \
     [--cd <dir>] \
     [--scope auto|working-tree|branch] \
     [--base <ref>] \
     [--wait|--background] \
     [--model <model>] \
     [--effort <none|minimal|low|medium|high|xhigh>] \
     [--json] \
     [--focus "<可选补充说明>"]
   ```
   Markdown 列表可以作为一个带引号的参数传入。正文以选项名开头时使用 `--focus=<值>`。
   若沙盒阻止执行 `codex` 或访问外网，按上述核验与审批要求重试当前命令。
3. **只读透传原则**：
   - 审查阶段不修改任何文件、不自动打补丁，保留跨模型独立审查视角。
   - 前台模式：如实呈现 Codex 返回的 `Verdict`、`Findings`（含优先级、文件、行号、原因、建议与置信度）和 `Next Steps`，把“改不改、怎么改”交由用户决定。
   - 后台模式：返回 `jobId`，提示通过 `/codex-status <jobId>` 和 `/codex-result <jobId>` 跟进。
