# antigravity-codex-plugin

[English](README.md) · **简体中文**

[![CI](https://github.com/lvzichang/antigravity-codex-plugin/actions/workflows/ci.yml/badge.svg)](https://github.com/lvzichang/antigravity-codex-plugin/actions/workflows/ci.yml)
[![License](https://img.shields.io/badge/license-Apache--2.0-blue.svg)](LICENSE)
[![Node](https://img.shields.io/badge/node-%3E%3D18.18-brightgreen.svg)](https://nodejs.org/)

在 **Google Antigravity** 中直接调用本机 **OpenAI Codex CLI**，让 Codex 作为“第二大脑”帮你做独立 Code Review、对抗式审计和疑难排障。

命令设计参考 [openai/codex-plugin-cc](https://github.com/openai/codex-plugin-cc)，提供 7 个手动斜杠命令，底层调用 `codex exec` / `codex exec resume`。零第三方依赖，支持 macOS、Linux 和 Windows。

## 核心特点

- **默认严格只读** — 审查不改任何代码，保持跨模型独立视角，输出结构化结论（`approve` / `needs-attention` / `block`）和 `P0`–`P2` 优先级问题清单。
- **后台执行不干扰编码** — 改动大时加 `--background` 放后台跑；工作区审查会自动保存提交瞬间的独立快照，你继续改代码完全互不影响。
- **排障可续接上下文** — 排查卡壳时用 `/codex-rescue` 委派给 Codex，同一仓库支持 `--resume` 延续会话；默认只读，显式传 `--write` 才允许改文件。
- **纯手动触发** — 所有命令仅在你显式输入 `/codex-*` 时执行，平时不会乱触发。

## 快速开始

### 1. 准备环境

- [Google Antigravity](https://antigravity.google/docs/plugins)（含 `agy` CLI，见[安装说明](https://github.com/google-antigravity/antigravity-cli#installation)）
- **Git** 和 **Node.js 18.18+**
- 已安装并登录 **OpenAI Codex CLI**：

```sh
npm install -g @openai/codex
codex login
```

### 2. 一行安装

```sh
agy plugin install https://github.com/lvzichang/antigravity-codex-plugin
```

- **更新插件**：重新运行上面同一条 `agy plugin install` 命令即可。
- **卸载插件**：`agy plugin uninstall codex-companion`

<details>
<summary>没有安装 <code>agy</code> CLI？也可以手动安装</summary>

直接克隆到 Antigravity 的全局插件目录：

```sh
git clone https://github.com/lvzichang/antigravity-codex-plugin ~/.gemini/config/plugins/codex-companion
```

</details>

### 3. 自检就绪状态

打开任意项目，在 Antigravity 新会话中运行：

```text
/codex-setup
```

它会自动检查 Node 版本、Codex 登录状态、当前 Git 变更范围，以及是否有可续接的排障线程。

## 常见用法

```text
# 审查当前未提交改动（含暂存、未暂存与未跟踪文件）
/codex-review

# 审查当前分支相对 main 的所有提交
/codex-review --base main

# 针对性深挖特定风险（鉴权、并发、边界条件等）
/codex-adversarial-review --focus "重点审计权限边界和并发竞态"

# 改动较大时丢到后台跑，边写代码边等结果
/codex-review --background
/codex-status
/codex-result

# 卡壳时交给 Codex 查根因（先只读排查，确认后再续接修复）
/codex-rescue "排查高并发下 token 刷新偶尔失败的原因"
/codex-rescue --resume --write "按这个方案修复并补上回归测试"
```

## 命令一览

| 命令 | 用途 | 常用参数 |
| --- | --- | --- |
| `/codex-setup` | 检查环境、登录态与当前仓库范围 | `--git-only`, `--scope`, `--base` |
| `/codex-review` | 严格只读的标准 Code Review，输出 `P0`–`P2` 报告 | `--base <ref>`, `--background`, `--effort`, `--json` |
| `/codex-adversarial-review` | 怀疑式/对抗式审查，主动挑刺设计假设与边界漏洞 | `--focus "<重点>"`, `--base <ref>`, `--background`, `--effort` |
| `/codex-rescue` | 委派深度排障或修复任务（默认只读） | `--resume`, `--fresh`, `--write`, `--background`, `--effort` |
| `/codex-status` | 查看当前仓库的后台任务列表或单个任务进度 | `<jobId>`, `--all` |
| `/codex-result` | 查看指定后台任务（或最近完成任务）的完整结果 | `[jobId]` |
| `/codex-cancel` | 终止正在运行的后台任务 | `<jobId>` |

完整参数、分支基准探测规则和排障说明见 [工作流参考](references/workflows.md)。

## 隐私与本地数据

- **审查会读取什么**：工作区审查会读取已暂存、未暂存及 Git 可见的未跟踪文件，Codex 读取的内容会发送给你配置的模型服务。请确保本地密钥已加入 `.gitignore`（可用 `git status --short --untracked-files=all` 确认）。
- **状态存在哪里**：后台任务的提示词、事件日志、结果和线程记录保存在 `${CODEX_HOME:-~/.codex}/antigravity-codex-companion/`（POSIX 权限 `0700`/`0600`），不污染项目仓库。过期记录可用 `prune` 清理（详见 [工作流参考](references/workflows.md)）。

## 开发与验证

<details>
<summary>运行测试、校验清单或本地调试</summary>

### 运行回归测试与插件校验

回归测试使用临时目录和模拟 CLI，无需 Codex 账号或真实模型调用：

```sh
node --test tests/companion.test.mjs
agy plugin validate --strict .
```

安装后可执行端到端安装验证：

```sh
node tests/verify-install.mjs
```

### 针对其他项目调试

```sh
# 直接在本仓库对任意目标项目运行脚本
node scripts/codex-companion.mjs setup --git-only --cd /path/to/test-project

# 或在独立测试项目中验证工作区插件发现
git clone https://github.com/lvzichang/antigravity-codex-plugin .agents/plugins/codex-companion
```

### 仓库结构

- `plugin.json` — 插件清单（ID：`codex-companion`）
- `skills/` — 7 个手动斜杠命令技能定义
- `scripts/codex-companion.mjs` — 主入口与后台 worker 调度脚本
- `scripts/codex-launch.mjs` — 跨平台 Codex 启动与进程树工具
- `scripts/event-log.mjs` — 双段轮换事件日志写入器
- `scripts/local-paths.mjs` — 跨平台路径边界与规范路径解析工具
- `scripts/review-snapshot.mjs` — 后台审查用的隔离工作区快照构建器
- `references/` — 结构化审查 JSON Schema 与完整工作流文档
- `tests/companion.test.mjs` & `tests/fixtures/codex.cjs` — 回归测试集与模拟 Codex CLI

</details>

## 许可证

[Apache License 2.0](LICENSE)
