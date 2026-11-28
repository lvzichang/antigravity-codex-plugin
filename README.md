# antigravity-codex-plugin

**English** · [简体中文](README.zh-CN.md)

Use your local OpenAI Codex CLI from Antigravity to review changes, resume a troubleshooting session, or run a job in the background. This community plugin provides seven manual slash commands backed by `codex exec` and `codex exec resume`. The command design draws on [OpenAI’s Codex plugin for Claude Code](https://github.com/openai/codex-plugin-cc).

## Install for your user account

You need Antigravity with `agy plugin --help` available, Git, Node.js 18.18 or later, and a signed-in Codex CLI. To set up Codex, run `npm install -g @openai/codex`, then `codex login`. [Antigravity CLI installation guide](https://github.com/google-antigravity/antigravity-cli#installation)

Install the plugin from GitHub and list the commands Antigravity discovered.

```sh
agy plugin install https://github.com/lvzichang/antigravity-codex-plugin
agy plugin list --json
```

Look for `codex-companion` and the seven skills listed below. Open a project in a new Antigravity session and run `/codex-setup` to check the CLI, sign-in status, and review scope. The user installation at `~/.gemini/config/plugins/codex-companion/` is shared across projects. [Antigravity plugin management](https://antigravity.google/docs/plugins)

## Commands

| Command | What it does |
| --- | --- |
| `/codex-setup` | Check dependencies and sign-in status. Pass `--git-only` to check the scope of Git changes on its own. |
| `/codex-review` | Review working-tree or branch changes in read-only mode. Findings include file locations and priorities. |
| `/codex-adversarial-review` | Review a specific risk in read-only mode. Use `--focus` to say what to examine. |
| `/codex-rescue` | Delegate a troubleshooting task. Use `--resume` to continue this repository’s thread. The default is read-only. Pass `--write` to allow workspace edits. |
| `/codex-status` | List background jobs for the current repository or check progress by job ID. |
| `/codex-result` | Read a job’s full result by ID, or get the latest valid completed result for the current repository. |
| `/codex-cancel` | Cancel a background job by ID. |

To review uncommitted changes while you keep working, run `/codex-review --background`, check progress with `/codex-status`, then read the findings with `/codex-result`.

## What a review can read

Working-tree reviews cover staged changes, unstaged changes, and untracked files visible to Git. Check `git status --short --untracked-files=all` before reviewing a project that uses local credentials. Ignore local secret files before they are tracked. Codex can send the content it reads to your configured model provider.

Reviews require the repository and `CODEX_HOME` to be in separate directories, with neither containing the other. Background snapshots store external links as target text. The rescue command passes the task through standard input.

The plugin stores background job prompts, event logs, results, and thread records under `CODEX_HOME` (default `~/.codex`), in the existing `antigravity-codex-companion/` directory. These files can contain source code or sensitive text from a task. The workflow reference covers retention, cleanup, permissions, and command options. [Workflow reference (Chinese)](references/workflows.md)

## Develop and debug

From a checkout of this plugin, point the entry script at a test repository.

```sh
node scripts/codex-companion.mjs setup --git-only --cd /path/to/test-project
```

To test workspace discovery, run the following command from the root of a separate test project. If you already have a user installation with the same ID, use a clean test profile so you can tell which copy provides the commands.

```sh
git clone https://github.com/lvzichang/antigravity-codex-plugin .agents/plugins/codex-companion
```

When migrating from `.agents/plugins/antigravity-codex/`, confirm that the user installation lists all seven commands before moving the old copy out of the project’s plugin discovery directory. To uninstall the user copy, run `agy plugin uninstall codex-companion`.

## Verify

Run the regression suite and validate the manifest from the root of the plugin repository.

```sh
node --test tests/companion.test.mjs
agy plugin validate --strict .
```

After installation, run `node tests/verify-install.mjs`. It checks that Antigravity lists all seven skills and runs the installed script against a temporary Git project. The regression suite uses temporary user state and a fixture CLI and runs without a Codex account or model calls. GitHub Actions runs it on Linux, macOS, and Windows and tests plugin installation on Linux.

The entry point is `scripts/codex-companion.mjs`. It uses `codex-launch.mjs`, `event-log.mjs`, `local-paths.mjs`, and `review-snapshot.mjs`. Regression tests live in `tests/companion.test.mjs` and use the fixture in `tests/fixtures/codex.cjs`.

## License

[Apache License 2.0](LICENSE)
