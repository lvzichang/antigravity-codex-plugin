# Codex Companion 工作流与参数参考

本文件补充 `SKILL.md` 的完整参数细节、范围判定规则与常见问题排查。

## 1. 完整命令与参数

各命令从当前加载的 `SKILL.md` 所在目录解析[伴侣脚本](../scripts/codex-companion.mjs)的绝对路径，保留调用时的工作目录。

| 命令 | 支持参数 |
| --- | --- |
| `setup` | `[--git-only] [--scope auto\|working-tree\|branch] [--base <ref>] [--cd <dir>]` |
| `review` | `[--scope auto\|working-tree\|branch] [--base <ref>] [--wait\|--background] [--model <m>] [--effort <level>] [--json] [--cd <dir>] [--focus "<说明>"]` |
| `adversarial-review` | `[--scope auto\|working-tree\|branch] [--base <ref>] [--wait\|--background] [--model <m>] [--effort <level>] [--json] [--cd <dir>] [--focus "<焦点>"]` |
| `rescue` | `[--resume\|--fresh] [--write] [--wait\|--background] [--model <m>] [--effort <level>] [--cd <dir>] --prompt-stdin` |
| `status` | `[jobId] [--all] [--cd <dir>]` |
| `result` | `[jobId] [--cd <dir>]`，省略 ID 时按 `finishedAt` 取当前仓库最近的有效结果，跳过的无效记录会在 stderr 显示 |
| `cancel` | `<jobId> [--cd <dir>]` |
| `prune` | `[--older-than <天数>] [--cd <dir>] [--apply]` |

### 参数说明
- `--scope <auto|working-tree|branch>`：
  - `working-tree`：审查当前工作区全部未提交变更，包含暂存区（staged）、未暂存（unstaged）及未跟踪文件（untracked）。
  - `branch`：对比 `git diff <base>...HEAD`（默认检测 `main` / `master` / `origin/main` / `origin/master`。候选为当前本地主分支时，优先使用已配置的上游，其次使用同名的 `origin` 远端跟踪分支；上述候选不可用时读取 `origin/HEAD`）。
  - `auto`（默认）：若传了 `--base` 自动切 `branch`；否则优先检查工作区是否有未提交或未跟踪改动，有则 `working-tree`，无则回退到 `branch`。
- `--scope working-tree` 与 `--base` 互斥。可用 `setup --git-only` 传入相同的范围、基准和目录，仅运行 Git 探测。
- `rescue --prompt-stdin` 接受 UTF-8 标准输入，保留空行、引号和前导连字符。斜杠命令使用此方式。已有脚本可以继续使用 `--prompt`、`-p` 或位置文本，这些写法会使正文出现在进程参数中。`--prompt-stdin` 与其他文本来源互斥。
- 选项缺值会在启动任务前报错。为 `--focus` 传入以连字符开头的文本时可用 `--focus=-文本`。
- `--effort <none|minimal|low|medium|high|xhigh>`：透传为 Codex CLI 的 `-c model_reasoning_effort="<level>"`。
- `--model <model>`：覆盖 `~/.codex/config.toml` 中的默认模型（例如 `gpt-5.3-codex`、`o3`）。
- `--wait` / `--background`：两者互斥。前台的 SIGINT 和 SIGTERM 分别返回 130 和 143。后台工作区审查先复制 Git 可见的文件和索引，再返回 jobId；之后对原工作区的编辑不影响该任务。快照放在任务目录内，正常收尾时清理。大型工作区会增加启动时间和磁盘占用。快照把外部链接存成目标路径文本。Windows 的链接和 POSIX 上路径含歧义的链接也按文本保存。前后台代码审查均要求仓库与 `CODEX_HOME` 彼此独立，包括通过目录别名访问时。
- `--json`（仅 `review` / `adversarial-review`）：直接输出结构化 JSON，方便脚本消费；默认输出格式化后的 Markdown 审查报告。
- `--resume` / `--fresh`（仅 `rescue`）：
  - `--resume`：复用当前仓库最近一次 `rescue` 留存的 `threadId`，调用 `codex exec resume <threadId>` 延续上下文。
  - `--fresh`：忽略旧线程，强制开启全新 Codex 会话。

## 2. 状态与任务存储位置

所有状态保存在 `${CODEX_HOME:-~/.codex}/antigravity-codex-companion/`（Windows 默认为 `%USERPROFILE%\.codex\antigravity-codex-companion\`；POSIX 下目录权限 `0700`、文件权限 `0600`），不污染当前代码仓库：
- `repos/<repoHash>.json`：按仓库路径哈希独立保存最近一次 `rescue` 的 `threadId` 与时间戳，避免多仓库并发覆盖（只读兼容旧版 `state.json`）。
- `jobs/<jobId>/meta.json`：任务元数据（命令、范围、沙盒、模型、推理强度、状态、PID、耗时、`threadId`）。
- `jobs/<jobId>/prompt.txt`：发送给 Codex 的完整指令。
- `jobs/<jobId>/output.md`：Codex 最终消息原文（结构化审查时为 JSON 原始输出）。
- `jobs/<jobId>/rendered.md`：渲染后的 Markdown 报告。
- `jobs/<jobId>/events.jsonl`：Codex CLI 的 JSONL 事件流与错误日志。每段最多 4 MiB，轮换时保留上一段 `events.jsonl.1`。

`prune` 默认预览当前仓库 30 天前结束的任务，可用 `--older-than` 指定正整数天数。`--apply` 删除匹配任务的整个目录（含提示、日志和报告）。指定任务 ID 时，显式传入 `--cd` 会同时校验归属。

`rescue` 成功但输出为空时，前后台都会提示“任务已完成，但未生成输出内容。”

## 3. 结构化审查契约

`review` 与 `adversarial-review` 均使用 `references/review-output-schema.json` 作为 `--output-schema`，确保输出稳定包含：
- `verdict`：`approve` | `needs-attention` | `block`
- `summary`：2–4 句整体结论
- `findings[]`：每条含 `priority`（`P0`/`P1`/`P2`）、`title`、`file`、`line`、`body`、`suggestion`、`confidence`（0–1）
- `next_steps[]`：建议的验证或跟进动作

前台和后台的 Markdown、JSON 两种输出都会先校验完整报告。空响应或校验失败会返回失败状态，原文保留作诊断。报告含 P0 时，结论必须是 `block`。后台清理或保存结果失败时，可通过 `result <jobId>` 查看错误。

## 4. 常见问题排查

1. **沙盒报错 `operation not permitted` / `EPERM` / 网络超时**：
   非沙盒重试前，优先使用待审工作区之外的可信插件副本。若使用仓库内副本，先对照可信基线核验整个插件（含本 SKILL.md、scripts/ 及其导入模块），覆盖已提交、暂存、未暂存和未跟踪文件。无法确认来源时改用可信副本；确认后按宿主审批流程仅重试当前命令。
2. **提示未检测到 `codex` CLI**：
   运行 `npm install -g @openai/codex && codex login`，或设置环境变量 `CODEX_BIN=/path/to/codex`。Windows 只从工作区外的绝对安装路径查找 Codex。使用 `CODEX_BIN` 时请填写工作区外的实际可执行文件或受支持的 npm 入口的绝对路径。版本和登录探测各限时 10 秒，失败原因见 `codex.errorCode` 和 `codex.error`。
3. **`rescue --resume` 提示找不到历史线程**：
   当前仓库尚无记录的 `rescue` 线程，改用 `--fresh` 启动新线程即可。
4. **未检测到任何可审查改动**：
   确认是否已经 commit 了全部修改；若已 commit，请传 `--base <基准引用>`（例如本地主分支对应的 `origin/main`）切换为分支审查。
