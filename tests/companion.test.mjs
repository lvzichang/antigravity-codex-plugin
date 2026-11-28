import { buildCodexSpawnSpec, findWindowsCodex, taskkillArgs } from '../scripts/codex-launch.mjs';
import { copyReviewTree } from '../scripts/review-snapshot.mjs';
import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('../scripts/codex-companion.mjs', import.meta.url));
const fixture = fileURLToPath(new URL('./fixtures/codex.cjs', import.meta.url));
const report = { verdict: 'approve', summary: '验证通过', findings: [], next_steps: [] };

function sandbox(t) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'companion-test-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const repo = path.join(dir, 'example project');
  fs.mkdirSync(repo);
  const fake = path.join(dir, 'test codex.cjs');
  fs.copyFileSync(fixture, fake);
  fs.chmodSync(fake, 0o700);
  const gitConfig = path.join(dir, 'gitconfig');
  fs.writeFileSync(gitConfig, '');
  const env = {
    ...process.env,
    CODEX_BIN: fake,
    CODEX_HOME: path.join(dir, 'profile'),
    TEST_CALL_FILE: path.join(dir, 'call.json'),
    TEST_OUTPUT: JSON.stringify(report),
    GIT_CONFIG_GLOBAL: gitConfig,
    GIT_CONFIG_NOSYSTEM: '1',
  };
  function git(...args) {
    const r = spawnSync('git', args, { cwd: repo, env, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout.trim();
  }
  git('init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(repo, 'example.txt'), 'example\n');
  function runWithInput(input, ...args) {
    const r = spawnSync(process.execPath, [script, ...args], { cwd: repo, env, input, encoding: 'utf8', timeout: 15000 });
    if (r.error) throw r.error;
    return r;
  }
  const run = (...args) => runWithInput(undefined, ...args);
  function json(...args) {
    const r = run(...args);
    assert.equal(r.status, 0, r.stderr);
    return JSON.parse(r.stdout);
  }
  return { dir, repo, env, git, run, runWithInput, json, jobs: path.join(env.CODEX_HOME, 'antigravity-codex-companion', 'jobs') };
}

async function until(get) {
  const deadline = Date.now() + 8000;
  while (Date.now() < deadline) {
    const result = get();
    if (result) return result;
    await delay(30);
  }
  assert.fail('等待任务状态超时');
}

async function finished(ctx, jobId) {
  return until(() => {
    const meta = JSON.parse(fs.readFileSync(path.join(ctx.jobs, jobId, 'meta.json')));
    return ['completed', 'failed', 'cancelled'].includes(meta.status) && meta;
  });
}

test('前后台审查校验字段、空输出，并保留原始诊断', async (t) => {
  const ctx = sandbox(t);
  const finding = { priority: 'P2', title: 't', file: 'x', line: 0, body: '', suggestion: '', confidence: 1 };
  for (const output of ['', 'not-json', '{"verdict":"approve","findings":[]}',
    JSON.stringify({ ...report, extra: true }), JSON.stringify({ ...report, findings: [{ ...finding, extra: true }] })]) {
    ctx.env.TEST_OUTPUT = output;
    for (const args of [[], ['--json']]) {
      const r = ctx.run('review', ...args);
      assert.equal(r.status, 1);
      assert.equal(r.stdout, '');
      assert.match(r.stderr, /review schema/);
      if (output) assert.ok(r.stderr.includes(output));
      const job = ctx.json('adversarial-review', '--background', ...args);
      assert.equal((await finished(ctx, job.jobId)).status, 'failed');
      const result = ctx.run('result', job.jobId);
      assert.equal(result.status, 1);
      assert.equal(result.stdout, '');
      if (output) assert.ok(result.stderr.includes(output));
    }
  }
  ctx.env.TEST_OUTPUT = JSON.stringify({ ...report, findings: [finding] });
  assert.match(ctx.run('review').stdout, /Verdict: APPROVE/);
  const job = ctx.json('review', '--background', '--json');
  assert.equal((await finished(ctx, job.jobId)).status, 'completed');
  assert.equal(ctx.json('result', job.jobId).findings.length, 1);
  // 模拟旧版写入的成功元数据与不完整原文。
  fs.writeFileSync(path.join(ctx.jobs, job.jobId, 'output.md'), '{}');
  assert.equal(ctx.run('result', job.jobId).status, 1);
});

test('POSIX 取消在组长退出后回收仍持有管道的后代', { skip: process.platform === 'win32' }, async (t) => {
  const ctx = sandbox(t);
  ctx.env.TEST_READY_FILE = path.join(ctx.dir, 'ready');
  const job = ctx.json('rescue', '--background', '--prompt', 'demo');
  const pid = await until(() => fs.existsSync(ctx.env.TEST_READY_FILE) && Number(fs.readFileSync(ctx.env.TEST_READY_FILE)));
  const cancel = ctx.run('cancel', job.jobId);
  assert.equal(cancel.status, 0, cancel.stderr);
  assert.equal((await finished(ctx, job.jobId)).status, 'cancelled');
  assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
  assert.equal(ctx.run('result', job.jobId).status, 130);
});


function commit(ctx, subject) {
  ctx.git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', subject);
}

test('本地主分支领先上游、功能分支与显式基准', (t) => {
  const ctx = sandbox(t);
  ctx.git('add', '.');
  commit(ctx, 'base');
  const base = ctx.git('rev-parse', 'HEAD');
  ctx.git('update-ref', 'refs/remotes/origin/main', base);
  fs.appendFileSync(path.join(ctx.repo, 'example.txt'), 'feature\n');
  ctx.git('add', '.');
  commit(ctx, 'head');
  const prompt = () => JSON.parse(fs.readFileSync(ctx.env.TEST_CALL_FILE)).prompt;
  assert.deepEqual(ctx.json('review', '--json'), report);
  assert.ok(prompt().includes('"origin/main"') && prompt().includes(base));
  ctx.git('remote', 'add', 'team', ctx.repo);
  ctx.git('update-ref', 'refs/remotes/team/stable', base);
  ctx.git('branch', '--set-upstream-to=team/stable', 'main');
  assert.deepEqual(ctx.json('review', '--json'), report);
  assert.ok(prompt().includes('"team/stable"'));
  assert.equal(ctx.run('review', '--base', 'HEAD').status, 1);
  assert.equal(ctx.run('review', '--base', 'missing-ref').status, 1);
  ctx.git('switch', '-qc', 'feature');
  fs.appendFileSync(path.join(ctx.repo, 'example.txt'), 'next\n');
  ctx.git('add', '.');
  commit(ctx, 'next');
  assert.deepEqual(ctx.json('review', '--scope', 'branch', '--json'), report);
  assert.ok(prompt().includes('"main"'));
});

test('超过 1 MiB 的路径清单可计数，显式分支审查只访问提交', (t) => {
  const ctx = sandbox(t);
  ctx.git('add', '.');
  commit(ctx, 'base');
  const base = ctx.git('rev-parse', 'HEAD');
  fs.appendFileSync(path.join(ctx.repo, 'example.txt'), 'head\n');
  ctx.git('add', '.');
  commit(ctx, 'head');
  const total = 5300;
  for (let i = 0; i < total; i++) {
    fs.writeFileSync(path.join(ctx.repo, 'x'.repeat(200) + i), '');
  }
  const trace = path.join(ctx.dir, 'git.trace');
  ctx.env.GIT_TRACE = trace;
  assert.deepEqual(ctx.json('review', '--base', base, '--json'), report);
  assert.doesNotMatch(fs.readFileSync(trace, 'utf8'), /built-in: git status/);
  assert.equal(ctx.json('setup').repository.changedFileCount, total);
  ctx.git('add', '.');
  commit(ctx, 'many paths');
  ctx.git('update-ref', 'refs/remotes/origin/main', base);
  assert.equal(ctx.json('setup').repository.changedFileCount, total + 1);
});

test('缺值和未知选项在创建任务前失败，支持自由文本和以连字符开头的值', (t) => {
  const ctx = sandbox(t);
  for (const args of [
    ['review', '--base'], ['review', '--base', '--background'], ['review', '--focus='],
    ['review', '--typo'], ['review', '-m'], ['rescue', '--prompt'], ['rescue', '-p', '--write'],
  ]) {
    const result = ctx.run(...args);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /缺少参数值|未知参数/);
  }
  assert.equal(fs.existsSync(ctx.env.TEST_CALL_FILE), false);
  assert.equal(fs.existsSync(ctx.jobs), false);
  for (const [args, expected] of [
    [['rescue', '--prompt=-draft'], '-draft'],
    [['rescue', '--', '--draft', 'task'], '--draft task'],
    [['rescue', '继续', '排查'], '继续 排查'],
  ]) {
    assert.equal(ctx.run(...args).status, 0);
    assert.equal(JSON.parse(fs.readFileSync(ctx.env.TEST_CALL_FILE)).prompt, expected);
  }
});

test('按创建时间列出十条，按完成时间在整个当前仓库选结果', (t) => {
  const ctx = sandbox(t);
  assert.equal(ctx.run('result').status, 1);
  function save(i, repoRoot, status, finishedAt) {
    const jobId = '20261128090000-' + (100 - i).toString(16).padStart(6, '0');
    const jobDir = path.join(ctx.jobs, jobId);
    fs.mkdirSync(jobDir, { recursive: true });
    const createdAt = '2026-11-28T09:00:00.' + String(i).padStart(3, '0') + 'Z';
    fs.writeFileSync(path.join(jobDir, 'meta.json'), JSON.stringify({ jobId, repoRoot, status, createdAt, finishedAt }));
    fs.writeFileSync(path.join(jobDir, 'output.md'), 'job' + i);
    return jobId;
  }
  const ids = Array.from({ length: 13 }, (_, i) => save(i, ctx.repo, i === 12 ? 'failed' : 'completed',
    i === 0 ? '2026-11-29T09:00:00Z' : '2026-11-28T09:01:00Z'));
  save(13, ctx.dir, 'completed', '2026-12-01T09:00:00Z');
  assert.deepEqual(ctx.json('status').map((m) => m.jobId), ids.slice(-10).reverse());
  assert.equal(ctx.json('status', '--all')[0].createdAt, '2026-11-28T09:00:00.013Z');
  assert.equal(ctx.run('result').stdout.trim(), 'job0');
  assert.equal(ctx.run('result', ids[5]).stdout.trim(), 'job5');
});

test('七个 skill 的脚本入口都可从项目子目录运行', (t) => {
  const ctx = sandbox(t);
  const nested = path.join(ctx.repo, 'nested');
  fs.mkdirSync(nested);
  const skills = fileURLToPath(new URL('../skills/', import.meta.url));
  const names = fs.readdirSync(skills);
  assert.equal(names.length, 7);
  for (const name of names) {
    const skill = path.join(skills, name);
    const md = fs.readFileSync(path.join(skill, 'SKILL.md'), 'utf8');
    const [, relative] = md.match(/\[伴侣脚本\]\(([^)]+)\)/);
    const entry = path.resolve(skill, relative);
    const [, command] = md.match(/node "<脚本绝对路径>" ([\w-]+)/);
    assert.equal('codex-' + command, name);
    const r = spawnSync(process.execPath, [entry, command, '--help'], { cwd: nested, env: ctx.env, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /Codex Companion/);
  }
  assert.equal(ctx.run('rescue', '--cd', nested, '--fresh', '--prompt', 'start').status, 0);
  const first = JSON.parse(fs.readFileSync(ctx.env.TEST_CALL_FILE));
  assert.equal(first.cwd, nested);
  assert.ok(first.args.includes('read-only'));
  assert.equal(ctx.run('rescue', '--resume', '--write', '--cd', nested, '--prompt', 'continue').status, 0);
  const resumed = JSON.parse(fs.readFileSync(ctx.env.TEST_CALL_FILE));
  assert.equal(resumed.cwd, nested);
  assert.ok(resumed.args.includes('resume') && resumed.args.includes('sandbox_mode="workspace-write"'));
  assert.ok(resumed.args.includes('00000000-0000-4000-8000-000000000001'));
});

test('P0 结论冲突的前后台报告均失败，block 报告可正常读取', async (t) => {
  const ctx = sandbox(t);
  const finding = { priority: 'P0', title: 'blocker', file: 'x', line: 1, body: 'body', suggestion: 'fix', confidence: 1 };
  for (const verdict of ['approve', 'needs-attention', 'block']) {
    ctx.env.TEST_OUTPUT = JSON.stringify({ ...report, verdict, findings: [finding] });
    const ok = verdict === 'block';
    const front = ctx.run('review');
    assert.equal(front.status, ok ? 0 : 1);
    if (!ok) assert.match(front.stderr, /P0/);
    const job = ctx.json('adversarial-review', '--background', '--json');
    assert.equal((await finished(ctx, job.jobId)).status, ok ? 'completed' : 'failed');
    assert.equal(ctx.run('result', job.jobId).status, ok ? 0 : 1);
  }
});

test('后台工作区审查固定 HEAD、暂存区、工作区及未跟踪内容', async (t) => {
  const ctx = sandbox(t);
  fs.writeFileSync(path.join(ctx.repo, '.gitignore'), 'ignored.txt\n');
  ctx.git('add', '.');
  commit(ctx, 'base');
  const file = path.join(ctx.repo, 'example.txt');
  fs.writeFileSync(file, 'staged\n');
  ctx.git('add', '.');
  fs.writeFileSync(file, 'working\n');
  fs.writeFileSync(path.join(ctx.repo, 'new file.txt'), 'at submission');
  fs.writeFileSync(path.join(ctx.repo, 'ignored.txt'), 'ignored');
  ctx.git('update-index', '--split-index');
  const expected = {
    status: ctx.git('status', '--porcelain=v1', '--untracked-files=all'),
    staged: ctx.git('diff', '--cached'), unstaged: ctx.git('diff'),
  };
  ctx.env.TEST_SNAPSHOT_GATE = path.join(ctx.dir, 'go');
  const job = ctx.json('review', '--background', '--json');
  fs.writeFileSync(file, 'later\n');
  fs.writeFileSync(path.join(ctx.repo, 'new file.txt'), 'later');
  ctx.git('add', '.');
  commit(ctx, 'later');
  fs.writeFileSync(ctx.env.TEST_SNAPSHOT_GATE, 'go');
  const meta = await finished(ctx, job.jobId);
  assert.equal(meta.status, 'completed', meta.error);
  const observed = JSON.parse(ctx.json('result', job.jobId).summary);
  for (const key of ['status', 'staged', 'unstaged']) assert.equal(observed[key].trim(), expected[key]);
  assert.equal(observed.untracked, 'at submission');
  assert.equal(observed.ignored, false);
  assert.equal(fs.existsSync(path.join(job.jobDir, 'source')), false);
});

test('前台中断保留信号退出码并回收持有管道的后代', { skip: process.platform === 'win32' }, async (t) => {
  for (const signal of ['SIGTERM', 'SIGINT']) {
    const ctx = sandbox(t);
    const ready = path.join(ctx.dir, 'signal-ready');
    ctx.env[signal === 'SIGTERM' ? 'TEST_READY_FILE' : 'TEST_STOP_READY'] = ready;
    const proc = spawn(process.execPath, [script, 'rescue', '--wait', '--write', '--prompt', 'demo'],
      { cwd: ctx.repo, env: ctx.env, stdio: ['ignore', 'pipe', 'pipe'] });
    let output = '';
    proc.stdout.on('data', (part) => { output += part; });
    const exit = new Promise((resolve, reject) => {
      proc.once('error', reject);
      proc.once('close', resolve);
    });
    await until(() => fs.existsSync(ready) && fs.readFileSync(ready).length);
    proc.kill(signal);
    assert.equal(await exit, signal === 'SIGTERM' ? 143 : 130);
    assert.equal(output, '');
    if (signal === 'SIGTERM') assert.throws(() => process.kill(Number(fs.readFileSync(ready)), 0), { code: 'ESRCH' });
  }
});

// 只给测试 worker 注入指定的系统错误，保留真实的父子进程、状态文件和用户入口。
function workerFault(ctx, code) {
  const preload = path.join(ctx.dir, 'worker-fault.cjs');
  fs.writeFileSync(preload, "if (process.argv[2] === '_worker') {\n" + code + "\n}");
  ctx.env.NODE_OPTIONS = '--require ' + JSON.stringify(preload);
}

test('取消清理失败时 cancel 和 result 都返回失败', { skip: process.platform === 'win32' }, async (t) => {
  const ctx = sandbox(t);
  workerFault(ctx, "const kill = process.kill.bind(process); process.kill = (pid, sig) => {" +
    " if (pid < 0 && sig === 'SIGKILL') throw new Error('cleanup fault'); return kill(pid,sig); };");
  ctx.env.TEST_STOP_READY = path.join(ctx.dir, 'ready');
  const job = ctx.json('rescue', '--prompt', 'demo', '--background');
  await until(() => fs.existsSync(ctx.env.TEST_STOP_READY));
  const cancel = ctx.run('cancel', job.jobId);
  assert.equal(cancel.status, 1);
  assert.match(cancel.stderr, /cleanup fault/);
  assert.equal((await finished(ctx, job.jobId)).status, 'failed');
  assert.equal(ctx.run('cancel', job.jobId).status, 1);
  assert.equal(ctx.run('result', job.jobId).status, 1);
});

test('后台渲染文件写入失败仍保存终态与原始输出', async (t) => {
  const ctx = sandbox(t);
  workerFault(ctx, "const fs = require('node:fs'), original = fs.writeFileSync;" +
    " fs.writeFileSync = (file, ...args) => { if (require('node:path').basename(file) === 'rendered.md')" +
    " throw new Error('disk full'); return original(file, ...args); };");
  const job = ctx.json('review', '--background');
  const meta = await finished(ctx, job.jobId);
  assert.equal(meta.status, 'failed');
  assert.match(meta.error, /disk full/);
  const result = ctx.run('result', job.jobId);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /disk full/);
  assert.ok(result.stderr.includes(ctx.env.TEST_OUTPUT));
});

test('自动结果跳过坏的旧报告，指定旧 ID 保留错误', async (t) => {
  const ctx = sandbox(t);
  const older = ctx.json('review', '--background', '--json');
  await finished(ctx, older.jobId);
  const newer = ctx.json('review', '--background', '--json');
  await finished(ctx, newer.jobId);
  fs.writeFileSync(path.join(newer.jobDir, 'output.md'), '{}');
  const auto = ctx.run('result');
  assert.equal(auto.status, 0);
  assert.deepEqual(JSON.parse(auto.stdout), report);
  assert.ok(auto.stderr.includes(newer.jobId));
  assert.equal(ctx.run('result', newer.jobId).status, 1);
  fs.writeFileSync(path.join(older.jobDir, 'output.md'), '');
  assert.equal(ctx.run('result').status, 1);
});

test('CLI 探测失败、审查目录无效、等待模式冲突时返回错误', (t) => {
  const ctx = sandbox(t);
  ctx.env.TEST_BAD_VERSION = '1';
  ctx.env.OPENAI_API_KEY = 'fixture-only';
  const setup = ctx.run('setup');
  assert.equal(setup.status, 1);
  assert.equal(JSON.parse(setup.stdout).ready, false);
  assert.match(setup.stderr, /version probe failed/);
  for (const args of [['review', '--base', 'missing', '--cd', ctx.dir],
    ['review', '--wait', '-b'], ['rescue', '--background', '--wait', '--prompt', 'x']]) {
    assert.equal(ctx.run(...args).status, 1);
  }
  assert.equal(fs.existsSync(ctx.env.TEST_CALL_FILE), false);
  assert.equal(fs.existsSync(ctx.jobs), false);
});

test('父进程与后台 worker 从不同目录使用同一相对 CODEX_HOME', async (t) => {
  const ctx = sandbox(t);
  const nested = path.join(ctx.repo, 'sub');
  fs.mkdirSync(nested);
  ctx.env.CODEX_HOME = '../relative profile';
  const job = ctx.json('rescue', '--cd', nested, '--fresh', '--prompt', 'test', '--background');
  ctx.jobs = path.join(ctx.dir, 'relative profile', 'antigravity-codex-companion', 'jobs');
  assert.equal((await finished(ctx, job.jobId)).status, 'completed');
  assert.equal(ctx.run('result', job.jobId).status, 0);
  assert.equal(fs.existsSync(path.join(ctx.repo, 'relative profile')), false);
});

function seedJob(ctx, id, fields) {
  const dir = path.join(ctx.jobs, id);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'meta.json'), JSON.stringify({ jobId: id, repoRoot: ctx.repo, ...fields }));
  return dir;
}

test('七个入口在非沙盒重试前核验可信副本，模板列出 --cd 和实际脚本', () => {
  const root = path.dirname(path.dirname(script));
  const readme = fs.readFileSync(path.join(root, 'README.md'), 'utf8');
  for (const file of [...fs.readdirSync(path.join(root, 'scripts')), 'companion.test.mjs', 'fixtures/codex.cjs']) {
    assert.ok(readme.includes(file), file);
  }
  for (const name of fs.readdirSync(path.join(root, 'skills'))) {
    const md = fs.readFileSync(path.join(root, 'skills', name, 'SKILL.md'), 'utf8');
    assert.match(md, /disable-model-invocation: true/);
    const guard = md.indexOf('可信基线');
    assert.ok(guard >= 0 && guard < md.indexOf('node "<脚本绝对路径>"'), name);
    for (const term of ['scripts/', '导入模块', '已提交', '未跟踪', '宿主审批']) assert.ok(md.includes(term), name);
    assert.match(md, /node "<脚本绝对路径>"[^\n]*(?:\\\n[^\n]*)?\[--cd <dir>\]/);
    if (name.includes('review')) assert.match(md, /setup --git-only/);
  }
});

test('setup 分开报告权限、退出码、未登录和 API key 回退', (t) => {
  const ctx = sandbox(t);
  ctx.env.OPENAI_API_KEY = 'fixture-key';
  ctx.env.TEST_LOGIN = 'permission denied by local profile';
  const failure = ctx.run('setup');
  assert.equal(failure.status, 1);
  assert.equal(JSON.parse(failure.stdout).codex.errorCode, 'EXIT_1');
  assert.doesNotMatch(failure.stderr, /请执行|fixture-key/);
  ctx.env.TEST_LOGIN = 'Not logged in';
  assert.equal(ctx.json('setup').codex.authSource, 'OPENAI_API_KEY');
  delete ctx.env.OPENAI_API_KEY;
  const signedOut = ctx.run('setup');
  assert.equal(signedOut.status, 1);
  assert.match(signedOut.stderr, /未检测到登录凭证/);
  const preload = path.join(ctx.dir, 'probe-denied.cjs');
  fs.writeFileSync(preload, [
    "const cp = require('node:child_process'), original = cp.spawnSync;",
    "cp.spawnSync = (bin, args, options) => args.includes(process.env.TEST_DENY_PROBE)",
    "  ? { error: Object.assign(new Error('sandbox denied'), {code:'EPERM'}) } : original(bin, args, options);",
    "require('node:module').syncBuiltinESMExports();",
  ].join('\n'));
  ctx.env.NODE_OPTIONS = '--require ' + JSON.stringify(preload);
  for (const stage of ['--version', 'login']) {
    ctx.env.TEST_DENY_PROBE = stage;
    const denied = ctx.run('setup');
    assert.equal(denied.status, 1);
    const cli = JSON.parse(denied.stdout).codex;
    assert.equal(cli.errorCode, 'EPERM');
    assert.equal(cli.installed, stage === 'login');
    assert.match(denied.stderr, /EPERM/);
  }
});

test('setup 限时终止无响应的登录探测', (t) => {
  const ctx = sandbox(t);
  // 保留真实挂起子进程和系统超时；缩短测试等待，避免与外层 CLI 测试期限竞争。
  const preload = path.join(ctx.dir, 'probe-timeout.cjs');
  fs.writeFileSync(preload, [
    "const cp = require('node:child_process'), original = cp.spawnSync, assert = require('node:assert/strict');",
    "cp.spawnSync = (bin, args, options) => {",
    "  if (args.includes('login') || args.includes('--version')) {",
    "    assert.equal(options.timeout, 10000); assert.equal(options.killSignal, 'SIGKILL');",
    "    if (args.includes('login')) return original(bin, args, { ...options, timeout: 150 });",
    "  }",
    "  return original(bin, args, options); };",
    "require('node:module').syncBuiltinESMExports();",
  ].join('\n'));
  ctx.env.NODE_OPTIONS = '--require ' + JSON.stringify(preload);
  ctx.env.TEST_LOGIN = 'timeout';
  const result = ctx.run('setup');
  assert.equal(result.status, 1);
  assert.equal(JSON.parse(result.stdout).codex.errorCode, 'ETIMEDOUT');
  assert.doesNotMatch(result.stderr, /未检测到登录凭证/);
});

test('Windows 原生与 npm 入口保留 argv，未知包装器明确失败并区分取消阶段', (t) => {
  const ctx = sandbox(t);
  const args = ['--model', '本地 模型', '--cd', ctx.repo];
  for (const ext of ['cmd', 'bat', 'ps1']) {
    assert.throws(() => buildCodexSpawnSpec(path.join(ctx.dir, 'codex.' + ext), args, 'win32'), /CODEX_BIN/);
  }
  const bin = path.join(ctx.dir, 'codex.exe');
  assert.deepEqual(buildCodexSpawnSpec(bin, args, 'win32'), { command: bin, args });
  const target = path.join(ctx.dir, 'node_modules', '@openai', 'codex', 'bin', 'codex.js');
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, '');
  fs.mkdirSync(path.join(ctx.dir, 'node_modules', '.bin'));
  for (const dir of [ctx.dir, path.join(ctx.dir, 'node_modules', '.bin')]) {
    const launch = buildCodexSpawnSpec(path.join(dir, 'codex.cmd'), args, 'win32');
    assert.deepEqual(launch, { command: process.execPath, args: [target, ...args] });
  }
  assert.deepEqual(taskkillArgs(123, 'SIGTERM'), ['/PID', '123', '/T']);
  assert.deepEqual(taskkillArgs(123, 'SIGKILL'), ['/PID', '123', '/T', '/F']);
});

test('无 PID 的过期启动在所有入口均为失败，迟到 worker 不再执行', (t) => {
  const ctx = sandbox(t);
  const past = '2020-01-01T00:00:00Z';
  const id = '20200101000000-000001';
  const dir = seedJob(ctx, id, { status: 'starting', createdAt: past });
  const fresh = '20200101000000-000002';
  seedJob(ctx, fresh, { status: 'starting', createdAt: past, startDeadline: new Date(Date.now() + 30000).toISOString() });
  assert.equal(ctx.json('status', id).status, 'failed');
  assert.equal(ctx.json('status').find((j) => j.jobId === id).stale, true);
  assert.equal(ctx.json('status', fresh).status, 'starting');
  assert.equal(ctx.run('result', fresh).status, 2);
  for (const cmd of ['result', 'cancel']) {
    const r = ctx.run(cmd, id);
    assert.equal(r.status, 1);
    assert.match(r.stderr, /启动超时/);
  }
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'meta.json'))).status, 'failed');
  const late = seedJob(ctx, '20200101000000-000004', { status: 'starting', createdAt: past });
  assert.equal(ctx.run('_worker', late).status, 0);
  assert.equal(JSON.parse(fs.readFileSync(path.join(late, 'meta.json'))).status, 'failed');
  assert.equal(ctx.run('_worker', dir).status, 0);
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'meta.json'))).status, 'failed');
  assert.equal(fs.existsSync(ctx.env.TEST_CALL_FILE), false);
});

test('审查范围冲突先失败，帮助标记和 Markdown 列表可进入任务正文', (t) => {
  const ctx = sandbox(t);
  for (const cmd of ['review', 'adversarial-review', 'setup']) {
    const r = ctx.run(cmd, '--scope', 'working-tree', '--base', 'main');
    assert.equal(r.status, 1);
    assert.match(r.stderr, /working-tree.*--base/);
  }
  assert.equal(fs.existsSync(ctx.env.TEST_CALL_FILE), false);
  assert.equal(ctx.run('review', '检查', '-h', '参数').status, 0);
  assert.ok(JSON.parse(fs.readFileSync(ctx.env.TEST_CALL_FILE)).prompt.includes('检查 -h 参数'));
  const list = '- 第一项\n- 第二项';
  for (const [cmd, opt] of [['rescue', '--prompt'], ['adversarial-review', '--focus']]) {
    assert.equal(ctx.run(cmd, opt, list).status, 0);
    assert.ok(JSON.parse(fs.readFileSync(ctx.env.TEST_CALL_FILE)).prompt.includes(list));
  }
  assert.match(ctx.run('review', '--help').stdout, /用法/);
});

test('Git 预检沿用指定范围和基准，探测 origin/HEAD 且不访问 CLI 或状态', (t) => {
  const ctx = sandbox(t);
  ctx.env.TEST_PROBES = path.join(ctx.dir, 'probes');
  ctx.git('add', '.');
  commit(ctx, 'base');
  ctx.git('branch', '-m', 'trunk');
  ctx.git('update-ref', 'refs/remotes/origin/trunk', 'HEAD');
  ctx.git('symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/trunk');
  fs.appendFileSync(path.join(ctx.repo, 'example.txt'), 'next\n');
  ctx.git('add', '.');
  commit(ctx, 'feature');
  for (const name of ['first', 'second', 'third']) fs.writeFileSync(path.join(ctx.repo, name), '');
  const preview = (...args) => ctx.json('setup', '--git-only', ...args).repository;
  assert.equal(preview().recommendedReviewMode, 'background');
  const branch = preview('--scope', 'branch');
  assert.equal(branch.baseRef, 'origin/trunk');
  assert.equal(branch.changedFileCount, 1);
  assert.equal(branch.recommendedReviewMode, 'wait');
  assert.equal(preview('--base', 'HEAD').changedFileCount, 0);
  assert.equal(ctx.run('setup', '--git-only', '--base', 'missing').status, 1);
  assert.equal(ctx.run('setup', '--git-only', '--cd', ctx.dir).status, 1);
  assert.equal(fs.existsSync(ctx.env.TEST_PROBES), false);
  assert.equal(fs.existsSync(ctx.env.CODEX_HOME), false);
  assert.equal(ctx.json('setup', '--scope', 'branch').repository.baseRef, 'origin/trunk');
  assert.match(fs.readFileSync(ctx.env.TEST_PROBES, 'utf8'), /--version\nlogin/);
});

test('查询在空历史下也校验目录，损坏的单条记录提供诊断且不阻断列表', (t) => {
  const ctx = sandbox(t);
  const id = '20200101000000-000001';
  for (const cmd of ['status', 'result']) {
    for (const dir of [path.join(ctx.dir, 'missing'), path.join(ctx.repo, 'example.txt')]) {
      assert.equal(ctx.run(cmd, '--cd', dir).status, 1);
    }
    assert.equal(ctx.run(cmd, id).status, 1);
  }
  const dir = seedJob(ctx, id, { status: 'completed' });
  for (const raw of ['{', 'null', '[]', '{}', '{"status":"typo"}']) {
    fs.writeFileSync(path.join(dir, 'meta.json'), raw);
    for (const cmd of ['status', 'result']) {
      const query = ctx.run(cmd, id);
      assert.equal(query.status, 1);
      assert.match(query.stderr, /无法解析任务元数据/);
      assert.doesNotMatch(query.stderr, /at (?:JSON|file:)/);
    }
    assert.deepEqual(ctx.json('status'), []);
  }
});

test('非 Git 目录别名共用线程和历史，并读取两种旧版别名记录', async (t) => {
  const ctx = sandbox(t);
  const real = path.join(ctx.dir, 'plain');
  const alias = path.join(ctx.dir, 'alias');
  fs.mkdirSync(real);
  fs.symlinkSync(real, alias, process.platform === 'win32' ? 'junction' : 'dir');
  const root = path.dirname(ctx.jobs);
  const repos = path.join(root, 'repos');
  fs.mkdirSync(repos, { recursive: true });
  const state = path.join(root, 'state.json');
  fs.writeFileSync(state, JSON.stringify({ repos: { [alias]: { lastRescueThreadId: 'legacy-shared' } } }));
  assert.equal(ctx.json('setup', '--cd', real).repository.lastRescueThread.lastRescueThreadId, 'legacy-shared');
  const oldCanonicalKey = createHash('sha256').update(real).digest('hex');
  fs.writeFileSync(path.join(repos, oldCanonicalKey + '.json'), JSON.stringify({
    repoRoot: real, lastRescueThreadId: 'older-canonical', updatedAt: '2025-01-01T00:00:00Z',
  }));
  const key = createHash('sha256').update(alias).digest('hex');
  fs.writeFileSync(path.join(repos, key + '.json'), JSON.stringify({
    repoRoot: alias, lastRescueThreadId: 'legacy-hash', updatedAt: '2026-05-01T00:00:00Z',
  }));
  assert.equal(ctx.run('rescue', '--cd', real, '--resume', '--prompt', 'continue').status, 0);
  assert.ok(JSON.parse(fs.readFileSync(ctx.env.TEST_CALL_FILE)).args.includes('legacy-hash'));
  const job = ctx.json('rescue', '--cd', alias, '--background', '--prompt', 'task');
  assert.equal((await finished(ctx, job.jobId)).status, 'completed');
  const id = '20200101000000-000001';
  seedJob(ctx, id, { status: 'completed', repoRoot: alias });
  for (const dir of [alias, real]) {
    assert.ok(ctx.json('status', '--cd', dir).some((j) => j.jobId === id));
    assert.equal(ctx.run('result', job.jobId, '--cd', dir).status, 0);
  }
  assert.equal(ctx.run('cancel', job.jobId, '--cd', ctx.repo).status, 1);
});

test('多行 Markdown 保留嵌套层级，空 rescue 的前后台提示相同', async (t) => {
  const ctx = sandbox(t);
  ctx.env.TEST_OUTPUT = JSON.stringify({ ...report, findings: [{
    priority: 'P2', title: '标题', file: 'x', line: 1, confidence: 1,
    body: '首行\r\n- 子项\r\n\r\n第二段', suggestion: '示例\n~~~js\ncode()\n~~~',
  }] });
  const review = ctx.run('review');
  assert.equal(review.status, 0);
  assert.ok(review.stdout.includes('  - 原因：首行\n    - 子项\n    \n    第二段'));
  assert.ok(review.stdout.includes('  - 建议：示例\n    ~~~js\n    code()\n    ~~~'));
  const backReview = ctx.json('review', '--background');
  assert.equal((await finished(ctx, backReview.jobId)).status, 'completed');
  assert.equal(ctx.run('result', backReview.jobId).stdout, review.stdout);
  ctx.env.TEST_OUTPUT = ' \n ';
  const front = ctx.run('rescue', '--prompt', 'demo');
  assert.equal(front.status, 0);
  assert.match(front.stdout, /未生成输出内容/);
  const job = ctx.json('rescue', '--prompt', 'demo', '--background');
  assert.equal((await finished(ctx, job.jobId)).status, 'completed');
  assert.equal(ctx.run('result', job.jobId).stdout, front.stdout);
});

test('后台日志轮换后保留最近事件、最终输出和线程', async (t) => {
  const ctx = sandbox(t);
  ctx.env.TEST_LARGE_LOG = '1';
  const job = ctx.json('rescue', '--prompt', 'log', '--background');
  const meta = await finished(ctx, job.jobId);
  assert.equal(meta.status, 'completed');
  assert.ok(meta.threadId);
  const file = path.join(job.jobDir, 'events.jsonl');
  assert.equal(fs.statSync(file + '.1').size, 4 * 1024 * 1024);
  assert.ok(fs.statSync(file).size <= 4 * 1024 * 1024);
  assert.match(ctx.json('status', job.jobId).recentEvents, /最后一条事件/);
  assert.equal(ctx.run('result', job.jobId).stdout.trim(), ctx.env.TEST_OUTPUT);
});

test('prune 预览和删除仅覆盖当前仓库且已过保留期的终态任务', (t) => {
  const ctx = sandbox(t);
  const old = new Date(Date.now() - 40 * 86400000).toISOString();
  const fresh = new Date().toISOString();
  const entries = [
    { status: 'failed', finishedAt: old },
    { status: 'completed', finishedAt: fresh },
    { status: 'running', createdAt: old },
    { status: 'cancelled', finishedAt: old, repoRoot: ctx.dir },
    { status: 'completed' },
  ];
  const ids = entries.map((_, i) => '20200101000000-' + String(i).padStart(6, '0'));
  entries.forEach((entry, i) => seedJob(ctx, ids[i], entry));
  assert.deepEqual(ctx.json('prune').jobs, [ids[0]]);
  assert.ok(fs.existsSync(path.join(ctx.jobs, ids[0])));
  assert.equal(ctx.run('prune', '--older-than', '0', '--apply').status, 1);
  assert.deepEqual(ctx.json('prune', '--older-than', '35', '--apply').jobs, [ids[0]]);
  assert.deepEqual(fs.readdirSync(ctx.jobs).sort(), ids.slice(1));
  assert.deepEqual(ctx.json('prune', '--apply').jobs, []);
});

test('status 满十条后不再读取更早秒的元数据，仍可按完成时间取历史结果', (t) => {
  const ctx = sandbox(t);
  const oldest = '20200101000000-000000';
  const create = (id, second) => seedJob(ctx, id, {
    status: 'completed', createdAt: '2020-01-01T00:00:' + second + 'Z',
    finishedAt: second === '00' ? '2021-01-01T00:00:00Z' : '2020-01-02T00:00:00Z',
  });
  fs.writeFileSync(path.join(create(oldest, '00'), 'output.md'), 'older job finished last');
  for (let i = 1; i <= 11; i++) {
    const sec = String(i).padStart(2, '0');
    create('202001010000' + sec + '-000000', sec);
  }
  const preload = path.join(ctx.dir, 'history-read.cjs');
  fs.writeFileSync(preload, [
    "const fs = require('node:fs'), original = fs.promises.readFile;",
    "fs.promises.readFile = (file, ...args) => {",
    "  if (String(file).includes(process.env.TEST_OLD_ID)) throw new Error('unexpected old read');",
    "  return original(file, ...args); };",
  ].join('\n'));
  ctx.env.TEST_OLD_ID = oldest;
  ctx.env.NODE_OPTIONS = '--require ' + JSON.stringify(preload);
  assert.equal(ctx.json('status').length, 10);
  delete ctx.env.NODE_OPTIONS;
  assert.equal(ctx.run('result').stdout.trim(), 'older job finished last');
});

test('Windows 取消给 worker 留出子进程升级信号和保存终态的时间', (t) => {
  const ctx = sandbox(t);
  const id = '20200101000000-000003';
  const dir = seedJob(ctx, id, { status: 'running' });
  const preload = path.join(ctx.dir, 'windows-cancel.cjs');
  ctx.env.TEST_META_FILE = path.join(dir, 'meta.json');
  fs.writeFileSync(preload, [
    "const fs = require('node:fs'), cp = require('node:child_process');",
    "const file = process.env.TEST_META_FILE, meta = JSON.parse(fs.readFileSync(file));",
    "Object.defineProperty(process, 'platform', { value: 'win32' });",
    "meta.workerPid = process.pid; fs.writeFileSync(file, JSON.stringify(meta));",
    "const original = cp.spawnSync;",
    "cp.spawnSync = (bin, ...rest) => {",
    "  if (bin === 'taskkill') throw new Error('unexpected worker termination');",
    "  if (bin === 'powershell.exe') return {status: 0, stdout: '_worker ' + meta.jobId};",
    "  return original(bin, ...rest); };",
    "require('node:module').syncBuiltinESMExports();",
    "setTimeout(() => { meta.status = 'cancelled'; fs.writeFileSync(file, JSON.stringify(meta)); }, 3400);",
  ].join('\n'));
  ctx.env.NODE_OPTIONS = '--require ' + JSON.stringify(preload);
  const cancel = ctx.run('cancel', id);
  assert.equal(cancel.status, 0, cancel.stderr);
  assert.match(cancel.stdout, /已取消/);
  assert.ok(fs.existsSync(path.join(dir, 'cancel.requested')));
});

test('Windows 仅从工作区外的绝对安装路径发现 Codex，识别 npm 入口并拒绝目录别名', async (t) => {
  const ctx = sandbox(t);
  const binDir = ctx.repo + '-tools';
  const alias = path.join(ctx.dir, 'workspace-alias');
  fs.mkdirSync(binDir);
  fs.symlinkSync(ctx.repo, alias, process.platform === 'win32' ? 'junction' : 'dir');
  const local = path.join(ctx.repo, 'codex.exe');
  const installed = path.join(binDir, 'codex.exe');
  fs.writeFileSync(local, '');
  fs.writeFileSync(installed, '');
  const blocked = ['', '.', 'relative-bin', ctx.repo, alias].join(path.delimiter);
  for (const root of [ctx.repo, alias]) {
    assert.equal(findWindowsCodex({ PATH: blocked }, root), '');
    assert.equal(findWindowsCodex({ PATH: '', CODEX_BIN: local }, root), '');
  }
  const env = { PATH: blocked + path.delimiter + binDir };
  assert.equal(findWindowsCodex(env, ctx.repo), fs.realpathSync.native(installed));
  for (const override of ['codex.exe', local, path.join(alias, 'codex.exe')]) {
    assert.equal(findWindowsCodex({ ...env, CODEX_BIN: override }, ctx.repo), '');
  }
  assert.equal(findWindowsCodex({ PATH: '', CODEX_BIN: installed }, ctx.repo), fs.realpathSync.native(installed));
  fs.unlinkSync(installed);
  const entry = path.join(binDir, 'node_modules', '@openai', 'codex', 'bin', 'codex.js');
  fs.mkdirSync(path.dirname(entry), { recursive: true });
  fs.copyFileSync(fixture, entry);
  fs.writeFileSync(path.join(binDir, 'codex.cmd'), '');
  assert.equal(findWindowsCodex(env, ctx.repo), fs.realpathSync.native(entry));
  if (process.platform === 'win32') {
    delete ctx.env.CODEX_BIN;
    ctx.env.PATH = env.PATH + path.delimiter + process.env.PATH;
    assert.equal(ctx.json('setup').codex.bin, fs.realpathSync.native(entry));
    assert.deepEqual(ctx.json('review', '--wait', '--json'), report);
    const job = ctx.json('adversarial-review', '--background', '--json');
    assert.equal((await finished(ctx, job.jobId)).status, 'completed');
    assert.deepEqual(ctx.json('result', job.jobId), report);
  }
});

test('审查在调用模型和创建快照前拒绝重叠的 CODEX_HOME，兼容目录别名和待创建目录', (t) => {
  const ctx = sandbox(t);
  const profile = path.join(ctx.repo, 'local-profile');
  fs.mkdirSync(profile);
  fs.writeFileSync(path.join(profile, 'auth.json'), '{}');
  const alias = path.join(ctx.dir, 'repo-alias');
  fs.symlinkSync(ctx.repo, alias, process.platform === 'win32' ? 'junction' : 'dir');
  for (const [command, mode, scope, home] of [
    ['review', '--wait', 'working-tree', profile],
    ['adversarial-review', '--background', 'working-tree', path.join(alias, 'local-profile')],
    ['review', '--background', 'branch', path.join(alias, 'future', 'profile')],
    ['adversarial-review', '--wait', 'branch', ctx.dir],
    ['review', '--wait', 'auto', ctx.repo],
  ]) {
    ctx.env.CODEX_HOME = home;
    const r = ctx.run(command, mode, '--scope', scope);
    assert.equal(r.status, 1);
    assert.match(r.stderr, /CODEX_HOME.*重叠/);
    assert.ok(!fs.existsSync(ctx.env.TEST_CALL_FILE));
    assert.ok(!fs.existsSync(path.join(home, 'antigravity-codex-companion')));
  }
  assert.ok(!fs.existsSync(path.join(alias, 'future')));
  ctx.env.CODEX_HOME = ctx.repo + '-profile';
  assert.deepEqual(ctx.json('review', '--json'), report);
});

test('后台工作区快照保留外部链接的 Git 目标文本，普通内部相对链接仍可在快照内读取', async (t) => {
  const ctx = sandbox(t);
  const outside = path.join(ctx.dir, 'outside');
  const external = path.join(ctx.repo, 'external-link');
  fs.mkdirSync(outside);
  const windows = process.platform === 'win32';
  fs.symlinkSync(outside, external, windows ? 'junction' : 'dir');
  const target = fs.readlinkSync(external, { encoding: 'buffer' });
  // 显式暂存链接字节，让 Windows 上没有符号链接创建权限的账户也能验证 Git 表示。
  const hash = spawnSync('git', ['hash-object', '-w', '--stdin'], { cwd: ctx.repo, input: target, encoding: 'utf8' });
  assert.equal(hash.status, 0, hash.stderr);
  ctx.git('update-index', '--add', '--cacheinfo', '120000,' + hash.stdout.trim() + ',external-link');
  if (!windows) {
    fs.symlinkSync('../outside', path.join(ctx.repo, 'relative-out'));
    fs.symlinkSync('./example.txt', path.join(ctx.repo, 'inside'));
    fs.symlinkSync('external-link', path.join(ctx.repo, 'chain'));
  }
  const snapshot = path.join(ctx.dir, 'snapshot');
  await copyReviewTree(ctx.repo, snapshot, [], ctx.env);
  const copy = path.join(snapshot, 'external-link');
  assert.ok(fs.lstatSync(copy).isFile());
  assert.deepEqual(fs.readFileSync(copy), target);
  assert.equal(ctx.git('-C', snapshot, 'diff', '--name-only', '--', 'external-link'), '');
  if (!windows) {
    assert.ok(fs.lstatSync(path.join(snapshot, 'relative-out')).isFile());
    assert.equal(fs.readFileSync(path.join(snapshot, 'relative-out'), 'utf8'), '../outside');
    assert.deepEqual(fs.readFileSync(path.join(snapshot, 'chain')), target);
    assert.equal(fs.readFileSync(path.join(snapshot, 'inside'), 'utf8'), 'example\n');
  }
});

test('setup 仅公布线程 ID 和时间，前后台 rescue 停止保存提示预览并兼容旧状态', async (t) => {
  const ctx = sandbox(t);
  const root = path.dirname(ctx.jobs);
  const repos = path.join(root, 'repos');
  const note = 'fixture private note';
  const old = { lastRescueThreadId: 'legacy-thread', updatedAt: '2020-01-01T00:00:00Z' };
  fs.mkdirSync(repos, { recursive: true });
  fs.writeFileSync(path.join(root, 'state.json'), JSON.stringify({ repos: { [ctx.repo]: { ...old, lastPromptPreview: note } } }));
  assert.deepEqual(ctx.json('setup').repository.lastRescueThread, old);
  assert.equal(ctx.run('rescue', '--resume', '--prompt', note).status, 0);
  assert.ok(JSON.parse(fs.readFileSync(ctx.env.TEST_CALL_FILE)).args.includes(old.lastRescueThreadId));
  const [name] = fs.readdirSync(repos);
  const file = path.join(repos, name);
  const fresh = JSON.parse(fs.readFileSync(file));
  assert.equal(fresh.lastPromptPreview, undefined);
  fs.writeFileSync(file, JSON.stringify({ ...fresh, lastPromptPreview: note, extra: note }));
  assert.deepEqual(ctx.json('setup').repository.lastRescueThread, {
    lastRescueThreadId: fresh.lastRescueThreadId, updatedAt: fresh.updatedAt,
  });
  const job = ctx.json('rescue', '--resume', '--background', '--prompt', note);
  assert.equal((await finished(ctx, job.jobId)).status, 'completed');
  assert.ok(!fs.readFileSync(file, 'utf8').includes(note));
});

test('rescue 通过标准输入原样传递多行任务，拒绝空输入和冲突参数', async (t) => {
  const ctx = sandbox(t);
  const note = '--focus 模拟任务\n\n- 检查 "空格" 与字符 $\n';
  for (const [input, args] of [
    ['', ['rescue']], [' \n', ['rescue']], [note, ['review']],
    [note, ['rescue', '-p', 'other']], [note, ['rescue', 'other']],
  ]) {
    const r = ctx.runWithInput(input, ...args, '--prompt-stdin');
    assert.equal(r.status, 1);
    assert.ok(!fs.existsSync(ctx.env.TEST_CALL_FILE));
    assert.ok(!fs.existsSync(ctx.jobs));
  }
  for (const mode of ['--wait', '--background']) {
    const r = ctx.runWithInput(note, 'rescue', mode, '--prompt-stdin');
    assert.equal(r.status, 0, r.stderr);
    if (mode === '--background') assert.equal((await finished(ctx, JSON.parse(r.stdout).jobId)).status, 'completed');
    const call = JSON.parse(fs.readFileSync(ctx.env.TEST_CALL_FILE));
    assert.equal(call.prompt, note);
    assert.ok(!call.args.join(' ').includes('模拟任务'));
  }
  const skill = fs.readFileSync(new URL('../skills/codex-rescue/SKILL.md', import.meta.url), 'utf8');
  assert.match(skill, /--prompt-stdin/);
  assert.doesNotMatch(skill, /--prompt(?:\s|=)/);
});
