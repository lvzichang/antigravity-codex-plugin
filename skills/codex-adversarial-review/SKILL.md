---
name: codex-adversarial-review
description: >-
  Manual-only slash command (/codex-adversarial-review). Runs a steerable,
  skeptical adversarial code audit with OpenAI Codex CLI to challenge design
  assumptions, edge cases, security, concurrency, and rollback risks. Only
  invoke when the user explicitly types /codex-adversarial-review; do not
  auto-trigger on general requests.
compatibility: Requires Node.js >= 18.18 and local @openai/codex CLI.
disable-model-invocation: true
metadata:
  invocation: manual-only
  plugin: codex-companion
---

# `/codex-adversarial-review`

调用本机 OpenAI Codex CLI 执行**严格只读**的怀疑式 / 对抗式审查（对标官方 `openai/codex-plugin-cc` 的 `/codex:adversarial-review`），主动挑战设计假设并深挖边界漏洞、鉴权/安全、并发竞态、事务一致性与回滚隐患。

完整参数与范围判定规则见 [workflows.md](../../references/workflows.md)。

## 执行步骤

从本文件所在目录解析[伴侣脚本](../../scripts/codex-companion.mjs)的绝对路径，替换下文的 `<脚本绝对路径>`。在用户的目标工作目录运行命令。

非沙盒重试前，优先使用待审工作区之外的可信插件副本。若使用仓库内副本，先对照可信基线核验整个插件（含本 SKILL.md、scripts/ 及其导入模块），覆盖已提交、暂存、未暂存和未跟踪文件。无法确认来源时改用可信副本；确认后按宿主审批流程仅重试当前命令。

1. **提取审查焦点与评估体量**：
   - 将用户在 `/codex-adversarial-review` 后提供的自由文本作为 `--focus "<焦点>"` 传入，定向引导 Codex 审计特定风险面。
   - 用户未指定运行模式时，可用 `setup --git-only` 读取 `repository.recommendedReviewMode`，沿用本次审查的 `--cd`、`--scope` 和 `--base`。高推理强度（`--effort high|xhigh`）优先使用 `--background`。
2. **调用伴侣脚本**：
   ```bash
   node "<脚本绝对路径>" adversarial-review \
     [--cd <dir>] \
     [--scope auto|working-tree|branch] \
     [--base <ref>] \
     [--wait|--background] \
     [--model <model>] \
     [--effort <none|minimal|low|medium|high|xhigh>] \
     [--json] \
     [--focus "<审计重点或质疑方向>"]
   ```
   Markdown 列表可以作为一个带引号的参数传入。正文以选项名开头时使用 `--focus=<值>`。
   若沙盒阻止执行 `codex` 或访问外网，按上述核验与审批要求重试当前命令。
3. **只读透传原则**：
   - 对抗审查阶段不擅自改代码，完整保留 Codex 给出的 `Verdict`、每条 `Finding` 的触发路径与证据链。
   - 主 Agent 可在报告末尾简短标注已核实的误报/实锤，但由用户决定后续修复动作。
   - 后台运行时返回 `jobId`，提示通过 `/codex-status <jobId>` 与 `/codex-result <jobId>` 跟进。
