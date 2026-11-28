# antigravity-codex-plugin

[English](README.md) · **简体中文**

在 Antigravity 中调用本机 OpenAI Codex CLI，审查当前项目的改动、续接排障任务，或把耗时任务放到后台。插件提供 7 个手动斜杠命令，使用 `codex exec` 和 `codex exec resume`。本项目是社区适配，命令设计参考 [OpenAI 的 Claude Code 插件](https://github.com/openai/codex-plugin-cc)。当前版本的功能见下表。

## 安装到当前用户

准备好 Antigravity、Git、Node.js 18.18 或更高版本，以及已登录的 Codex CLI。若尚未安装 Codex，先运行 `npm install -g @openai/codex` 和 `codex login`。终端应能运行 `agy plugin --help`。[Antigravity CLI 安装说明](https://github.com/google-antigravity/antigravity-cli#installation)

从 GitHub 安装到当前用户，然后检查宿主识别到的命令：

```sh
agy plugin install https://github.com/lvzichang/antigravity-codex-plugin
agy plugin list --json
```

插件 ID 为 `codex-companion`。安装后在列表中应能看到下面的 7 个技能。打开任意目标项目，在 Antigravity 新会话中运行 `/codex-setup` 检查本机 CLI、登录状态和当前仓库范围。日常使用只需安装一次，插件位于 `~/.gemini/config/plugins/codex-companion/`。[Google 插件管理文档](https://antigravity.google/docs/plugins)

## 命令

| 命令 | 用途 |
| --- | --- |
| `/codex-setup` | 检查依赖和登录态。仅评估 Git 变更可传 `--git-only`。 |
| `/codex-review` | 只读审查工作区或分支差异，返回结论、文件位置和优先级。 |
| `/codex-adversarial-review` | 只读审查指定风险，可用 `--focus` 提供关注点。 |
| `/codex-rescue` | 委派排障任务，用 `--resume` 续接本仓库线程。默认只读，显式传入 `--write` 允许修改工作区。 |
| `/codex-status` | 列出当前仓库的后台任务，或按任务 ID 查看进度。 |
| `/codex-result` | 读取指定任务的完整结果，或当前仓库最近完成的有效结果。 |
| `/codex-cancel` | 按任务 ID 取消后台任务。 |

例如，在有未提交改动的项目中运行 `/codex-review --background`，再用 `/codex-status` 和 `/codex-result` 跟进。

## 审查能读取哪些内容

工作区审查涉及已暂存、未暂存的改动，以及 Git 可见的未跟踪文件。项目使用本地凭据时，可先用 `git status --short --untracked-files=all` 查看范围，并在 Git 跟踪本地密钥文件前将其加入忽略规则。Codex 读取的内容可能会发送给你配置的模型服务。

审查要求仓库与 `CODEX_HOME` 分别位于互不包含的目录中。后台快照将外部链接保存为目标路径文本。排障命令通过标准输入传递任务正文。

插件将后台任务的提示词、事件日志、结果和线程记录保存在用户自己的 `CODEX_HOME`（默认 `~/.codex`）下，升级沿用 `antigravity-codex-companion/` 状态目录。这些文件可能包含源码或任务中的敏感文本。保存期限、清理方法、权限和命令参数见[工作流参考](references/workflows.md)。

## 开发与工作区调试

插件源码由本仓库维护。调试脚本时，可以从本仓库直接针对另一个 Git 工作区运行：

```sh
node scripts/codex-companion.mjs setup --git-only --cd /path/to/test-project
```

调试 Antigravity 的工作区发现机制时，使用独立测试项目。从该项目根目录，将本仓库的测试版本检出到 `.agents/plugins/codex-companion/`；若机器已全局安装同名版本，使用干净的测试用户配置，以便确认命令来自调试副本。可这样创建调试副本：

```sh
git clone https://github.com/lvzichang/antigravity-codex-plugin .agents/plugins/codex-companion
```

从旧的 `.agents/plugins/antigravity-codex/` 迁移时，先确认用户级安装已列出全部命令，再将旧副本移出项目的插件发现目录。卸载用户级插件可运行 `agy plugin uninstall codex-companion`。

## 验证

在插件仓库根目录运行：

```sh
node --test tests/companion.test.mjs
agy plugin validate --strict .
```

安装后运行 `node tests/verify-install.mjs`，它通过宿主的插件列表核对 7 个技能，并使用安装目录里的脚本在临时 Git 项目中执行预检。回归测试使用临时用户状态和 CLI fixture，无需 Codex 账号或模型调用。GitHub Actions 在 Linux、macOS 和 Windows 执行回归，另在 Linux 上验证实际安装。

运行入口是 `scripts/codex-companion.mjs`。辅助脚本包括 `codex-launch.mjs`、`event-log.mjs`、`local-paths.mjs` 和 `review-snapshot.mjs`。回归用例位于 `tests/companion.test.mjs`，模拟 CLI 位于 `tests/fixtures/codex.cjs`。

## 许可证

本项目采用 [Apache License 2.0](LICENSE)。
