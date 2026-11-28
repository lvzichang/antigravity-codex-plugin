# antigravity-codex-plugin

**English** · [简体中文](README.zh-CN.md)

[![CI](https://github.com/lvzichang/antigravity-codex-plugin/actions/workflows/ci.yml/badge.svg)](https://github.com/lvzichang/antigravity-codex-plugin/actions/workflows/ci.yml)
[![License](https://img.shields.io/badge/license-Apache--2.0-blue.svg)](LICENSE)
[![Node](https://img.shields.io/badge/node-%3E%3D18.18-brightgreen.svg)](https://nodejs.org/)

Bring your local **OpenAI Codex CLI** into **Google Antigravity** as a second brain for independent code reviews, adversarial audits, and tricky debugging.

Inspired by [openai/codex-plugin-cc](https://github.com/openai/codex-plugin-cc), this community plugin adds 7 explicit slash commands backed by `codex exec` and `codex exec resume` — zero npm dependencies, works on macOS, Linux, and Windows.

## Why use it?

- **Read-only by default** — Reviews never edit your files, giving you an unbiased second opinion with a clear verdict (`approve` / `needs-attention` / `block`) and `P0`–`P2` findings.
- **Background jobs without conflicts** — Run heavy reviews in the background with `--background`. Working-tree reviews snapshot your changes at submission time, so you can keep editing safely.
- **Resumable troubleshooting** — Hand off hard bugs via `/codex-rescue`, continue the same thread per repo with `--resume`, and only allow edits when you explicitly pass `--write`.
- **Manual-only commands** — Commands only run when you type them; nothing auto-triggers behind your back.

## Quick Start

### 1. Prerequisites

- [Google Antigravity](https://antigravity.google/docs/plugins) (with `agy` CLI — [install guide](https://github.com/google-antigravity/antigravity-cli#installation))
- **Git** and **Node.js 18.18+**
- **OpenAI Codex CLI** installed and signed in:

```sh
npm install -g @openai/codex
codex login
```

### 2. Install

```sh
agy plugin install https://github.com/lvzichang/antigravity-codex-plugin
```

- **Update:** Re-run the exact same `agy plugin install` command.
- **Uninstall:** `agy plugin uninstall codex-companion`

<details>
<summary>Don't have the <code>agy</code> CLI? Install manually</summary>

Clone directly into Antigravity's global plugins directory:

```sh
git clone https://github.com/lvzichang/antigravity-codex-plugin ~/.gemini/config/plugins/codex-companion
```

</details>

### 3. Verify in Antigravity

Open any project in a new Antigravity session and run:

```text
/codex-setup
```

This checks your Node.js version, Codex CLI login state, current Git diff scope, and any resumable rescue thread.

## Everyday Usage

```text
# Review uncommitted changes (staged, unstaged, and untracked)
/codex-review

# Review your branch against main
/codex-review --base main

# Challenge a specific risk area (security, concurrency, edge cases)
/codex-adversarial-review --focus "check auth boundaries and race conditions"

# Run a large review in the background while you keep coding
/codex-review --background
/codex-status
/codex-result

# Hand off a tricky bug (read-only first, then resume with write access)
/codex-rescue "why does token refresh fail under concurrent requests?"
/codex-rescue --resume --write "apply the fix and add a regression test"
```

## Commands

| Command | Purpose | Common Flags |
| --- | --- | --- |
| `/codex-setup` | Check environment, Codex login, and repo scope | `--git-only`, `--scope`, `--base` |
| `/codex-review` | Standard read-only code review with `P0`–`P2` findings | `--base <ref>`, `--background`, `--effort`, `--json` |
| `/codex-adversarial-review` | Skeptical audit targeting design flaws and edge cases | `--focus "<area>"`, `--base <ref>`, `--background`, `--effort` |
| `/codex-rescue` | Delegate debugging or fixes (read-only by default) | `--resume`, `--fresh`, `--write`, `--background`, `--effort` |
| `/codex-status` | List recent background jobs or inspect one by ID | `<jobId>`, `--all` |
| `/codex-result` | Show the full output of a completed job (or latest) | `[jobId]` |
| `/codex-cancel` | Stop a running background job | `<jobId>` |

> **Note:** Built-in review prompts, CLI diagnostics, and the full flag reference ([references/workflows.md](references/workflows.md)) are currently in Simplified Chinese.

## Privacy & Local State

- **What Codex can see:** Working-tree reviews include staged, unstaged, and untracked files visible to Git, and Codex sends read content to your configured model provider. Make sure local secrets are in `.gitignore` (check with `git status --short --untracked-files=all`).
- **Where job data lives:** Prompts, logs, results, and per-repo thread IDs are stored under `${CODEX_HOME:-~/.codex}/antigravity-codex-companion/` (POSIX mode `0700`/`0600`) — your repository stays clean. Clean up old jobs anytime with `prune` (see [references/workflows.md](references/workflows.md)).

## Development & Testing

<details>
<summary>Run tests, validate the plugin, or debug locally</summary>

### Run tests & manifest validation

Tests run offline against temporary state and a mock CLI fixture — no Codex account or API calls required.

```sh
node --test tests/companion.test.mjs
agy plugin validate --strict .
```

After installing the plugin, verify the real user installation end-to-end:

```sh
node tests/verify-install.mjs
```

### Debug against another project

```sh
# Point the entry script directly at any target repo
node scripts/codex-companion.mjs setup --git-only --cd /path/to/test-project

# Or test workspace-level plugin discovery inside a separate repo
git clone https://github.com/lvzichang/antigravity-codex-plugin .agents/plugins/codex-companion
```

### Repository layout

- `plugin.json` — Plugin manifest (`codex-companion`)
- `skills/` — 7 manual-only Antigravity slash command skills
- `scripts/codex-companion.mjs` — Main CLI & background worker entry point
- `scripts/codex-launch.mjs` — Cross-platform Codex launcher & process-tree helpers
- `scripts/event-log.mjs` — Bounded two-segment event log writer
- `scripts/local-paths.mjs` — Cross-platform path containment and canonical path helpers
- `scripts/review-snapshot.mjs` — Isolated Git working-tree snapshot builder for background reviews
- `references/` — Structured review JSON schema and full workflow docs
- `tests/companion.test.mjs` & `tests/fixtures/codex.cjs` — Regression suite and mock Codex CLI

</details>

## License

[Apache License 2.0](LICENSE)
