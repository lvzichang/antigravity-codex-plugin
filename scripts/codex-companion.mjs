#!/usr/bin/env node
/**
 * Codex Companion CLI（零依赖，Node 18.18+）
 * 参考 OpenAI 官方 openai/codex-plugin-cc 设计，封装本机 codex exec / exec resume：
 *   - setup               检查环境、登录态、仓库改动概览与可续接线程
 *   - review              严格只读标准 Code Review（结构化 verdict + findings）
 *   - adversarial-review  可引导的怀疑式/对抗式审查（支持 --focus / --effort）
 *   - rescue              深度排障或任务委派（支持 --resume/--fresh / --write / --effort）
 *   - status / result / cancel  后台异步任务管理
 */

import { spawn, spawnSync } from 'node:child_process';
import { buildCodexSpawnSpec, findWindowsCodex, taskkillArgs } from './codex-launch.mjs';
import { canonicalLocation, isWithin } from './local-paths.mjs';
import { eventLogWriter } from './event-log.mjs';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { copyReviewTree, snapshotGitEnv } from './review-snapshot.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const SKILL_ROOT = path.resolve(__dirname, '..');
const REVIEW_SCHEMA_PATH = path.join(SKILL_ROOT, 'references', 'review-output-schema.json');

const CODEX_HOME = path.resolve(process.env.CODEX_HOME || path.join(os.homedir(), '.codex'));
const STATE_ROOT = path.join(CODEX_HOME, 'antigravity-codex-companion');
const JOBS_ROOT = path.join(STATE_ROOT, 'jobs');
const REPOS_STATE_DIR = path.join(STATE_ROOT, 'repos');
const LEGACY_STATE_FILE = path.join(STATE_ROOT, 'state.json');

const VALID_EFFORTS = new Set(['none', 'minimal', 'low', 'medium', 'high', 'xhigh']);
const VALID_SCOPES = new Set(['auto', 'working-tree', 'branch']);
const TERMINAL_STATUSES = new Set(['completed', 'failed', 'cancelled']);
const JOB_ID_PATTERN = /^\d{14}-[0-9a-f]{6}$/;
const PRIVATE_DIR_MODE = 0o700;
const PRIVATE_FILE_MODE = 0o600;
const EMPTY_RESCUE_OUTPUT = '任务已完成，但未生成输出内容。';
const TAIL_READ_BYTES = 64 * 1024;
const MAX_JSONL_LINE_BYTES = 1024 * 1024;
const DEFAULT_START_TIMEOUT_MS = 15000;
const configuredStartTimeout = Number(process.env.CODEX_COMPANION_START_TIMEOUT_MS);
const WORKER_START_TIMEOUT_MS = Number.isInteger(configuredStartTimeout) && configuredStartTimeout > 0 &&
  configuredStartTimeout <= 2147483647 ? configuredStartTimeout : DEFAULT_START_TIMEOUT_MS;
const FORCE_KILL_DELAY_MS = 3000;
const CANCEL_WAIT_TIMEOUT_MS = FORCE_KILL_DELAY_MS + 5000;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function chmodSafe(targetPath, mode) {
  try {
    fs.chmodSync(targetPath, mode);
  } catch {
    // 忽略不支持 chmod 的文件系统
  }
}

function ensurePrivateDir(dirPath) {
  fs.mkdirSync(dirPath, { recursive: true, mode: PRIVATE_DIR_MODE });
  chmodSafe(dirPath, PRIVATE_DIR_MODE);
}

function ensureStateDirs() {
  ensurePrivateDir(STATE_ROOT);
  ensurePrivateDir(JOBS_ROOT);
  ensurePrivateDir(REPOS_STATE_DIR);
}

function writePrivateFile(filePath, content) {
  fs.writeFileSync(filePath, content, { encoding: 'utf8', mode: PRIVATE_FILE_MODE });
  chmodSafe(filePath, PRIVATE_FILE_MODE);
}

function appendPrivateFile(filePath, content) {
  fs.appendFileSync(filePath, content, { encoding: 'utf8', mode: PRIVATE_FILE_MODE });
  chmodSafe(filePath, PRIVATE_FILE_MODE);
}

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function normalizeRepoPath(dirPath) {
  let resolved = path.resolve(dirPath);
  try {
    resolved = fs.realpathSync.native(resolved);
  } catch {
    // 历史任务的原目录可能已经删除，保留绝对路径供查询。
  }
  if (process.platform === 'win32' && /^[a-z]:/.test(resolved)) {
    return resolved[0].toUpperCase() + resolved.slice(1);
  }
  return resolved;
}

function writeJsonAtomicPrivate(filePath, data) {
  const tmpPath = `${filePath}.tmp.${process.pid}.${crypto.randomBytes(3).toString('hex')}`;
  fs.writeFileSync(tmpPath, JSON.stringify(data, null, 2), { encoding: 'utf8', mode: PRIVATE_FILE_MODE });
  chmodSafe(tmpPath, PRIVATE_FILE_MODE);
  const maxAttempts = process.platform === 'win32' ? 6 : 1;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      fs.renameSync(tmpPath, filePath);
      return;
    } catch (err) {
      const retryable = err && (err.code === 'EPERM' || err.code === 'EBUSY' || err.code === 'EACCES');
      if (retryable && attempt < maxAttempts) {
        sleepSync(25 * attempt);
        continue;
      }
      try {
        fs.rmSync(tmpPath, { force: true });
      } catch {
        // 忽略清理失败
      }
      throw err;
    }
  }
}

function writeMetaAtomic(metaPath, meta) {
  writeJsonAtomicPrivate(metaPath, meta);
}

function readMetaSafe(metaPath) {
  if (!fs.existsSync(metaPath)) return null;
  try {
    return JSON.parse(fs.readFileSync(metaPath, 'utf8'));
  } catch {
    return null;
  }
}

function resolveJobDir(jobId) {
  if (typeof jobId !== 'string' || !JOB_ID_PATTERN.test(jobId)) {
    console.error(`错误: 非法的 jobId "${jobId ?? ''}"（期望格式: YYYYMMDDHHMMSS-xxxxxx）`);
    process.exit(1);
  }
  const jobsRootResolved = path.resolve(JOBS_ROOT);
  const candidate = path.resolve(jobsRootResolved, jobId);
  if (path.dirname(candidate) !== jobsRootResolved || path.basename(candidate) !== jobId) {
    console.error(`错误: jobId 路径越界: ${jobId}`);
    process.exit(1);
  }
  if (fs.existsSync(candidate)) {
    const lstat = fs.lstatSync(candidate);
    if (lstat.isSymbolicLink() || !lstat.isDirectory()) {
      console.error(`错误: 非法的任务目录: ${jobId}`);
      process.exit(1);
    }
    const realRoot = fs.realpathSync(jobsRootResolved);
    const realCandidate = fs.realpathSync(candidate);
    if (path.dirname(realCandidate) !== realRoot) {
      console.error(`错误: 任务目录解析越界: ${jobId}`);
      process.exit(1);
    }
  }
  return candidate;
}

function readLastLines(filePath, maxLines, maxBytes = TAIL_READ_BYTES) {
  const pieces = [];
  let remaining = maxBytes;
  let truncated = false;
  for (const file of [filePath, filePath + '.1']) {
    if (!remaining) break;
    let fd;
    try {
      fd = fs.openSync(file, 'r');
      const size = fs.fstatSync(fd).size;
      const length = Math.min(remaining, size);
      const buffer = Buffer.alloc(length);
      const count = fs.readSync(fd, buffer, 0, length, size - length);
      pieces.unshift(buffer.subarray(0, count));
      remaining -= count;
      truncated = size > length;
    } catch {
      // 查询可能恰好遇到轮换或清理。
    } finally {
      if (fd !== undefined) fs.closeSync(fd);
    }
  }
  const lines = Buffer.concat(pieces).toString('utf8').split(/\r?\n/);
  if (truncated && lines.length > 1) lines.shift();
  return lines.filter(Boolean).slice(-maxLines).join('\n');
}

function inspectProcess(pid) {
  if (!Number.isInteger(pid) || pid <= 0) {
    return { ok: true, alive: false, command: '' };
  }
  if (process.platform === 'win32') {
    try {
      process.kill(pid, 0);
    } catch (err) {
      if (err && err.code === 'ESRCH') {
        return { ok: true, alive: false, command: '' };
      }
      return { ok: false, alive: true, command: '' };
    }
    const psRes = spawnSync(
      'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        `(Get-CimInstance Win32_Process -Filter "ProcessId=${pid}").CommandLine`,
      ],
      { encoding: 'utf8', windowsHide: true, timeout: 5000 },
    );
    if (!psRes.error && psRes.status === 0) {
      const cmd = (psRes.stdout || '').trim();
      if (cmd) return { ok: true, alive: true, command: cmd };
      // 再次确认进程是否已在此间隙退出
      try {
        process.kill(pid, 0);
        return { ok: false, alive: true, command: '' };
      } catch (err) {
        if (err && err.code === 'ESRCH') return { ok: true, alive: false, command: '' };
        return { ok: false, alive: true, command: '' };
      }
    }
    return { ok: false, alive: true, command: '' };
  }
  const res = spawnSync('ps', ['-p', String(pid), '-o', 'command='], { encoding: 'utf8', windowsHide: true });
  const cmd = (res.stdout || '').trim();
  if (res.error || res.status !== 0 || !cmd) {
    // 进一步确认进程是否真的不存在（而非 ps 异常）
    try {
      process.kill(pid, 0);
      return { ok: false, alive: true, command: '' };
    } catch (err) {
      if (err && err.code === 'ESRCH') {
        return { ok: true, alive: false, command: '' };
      }
      return { ok: false, alive: true, command: '' };
    }
  }
  return { ok: true, alive: true, command: cmd };
}

// worker 为每个 POSIX 任务启动独立进程组。组长退出后，仍可通过负 PGID 操作其后代。
function signalProcessGroup(pid, signal) {
  try {
    process.kill(-pid, signal);
    return true;
  } catch (err) {
    if (err.code === 'ESRCH') return false;
    throw err;
  }
}

async function finishProcessGroup(pid) {
  if (!signalProcessGroup(pid, 'SIGKILL')) return;
  const deadline = Date.now() + 1000;
  while (signalProcessGroup(pid, 0)) {
    if (Date.now() >= deadline) throw new Error(`无法确认任务进程组 ${pid} 已退出`);
    await sleep(25);
  }
}

function killProcessTree(pid, signal) {
  if (!Number.isInteger(pid) || pid <= 0) return;
  if (process.platform === 'win32') {
    const res = spawnSync('taskkill', taskkillArgs(pid, signal), { encoding: 'utf8', windowsHide: true, timeout: 2500 });
    // 部分控制台程序仅支持强制退出；由调用方在宽限期结束后升级信号。
    if (signal === 'SIGKILL' && (res.error || res.status !== 0) && inspectProcess(pid).alive) {
      throw new Error(`无法终止进程树 ${pid}: ${res.error?.message || res.stderr?.trim() || res.status}`);
    }
    return;
  }
  // POSIX: 优先终止整个进程组（含后代子进程），失败再回退单 PID
  try {
    process.kill(-pid, signal);
    return;
  } catch (err) {
    if (err && err.code === 'ESRCH') {
      try {
        process.kill(pid, signal);
      } catch {
        // 进程组与进程均已退出
      }
      return;
    }
  }
  try {
    process.kill(pid, signal);
  } catch {
    // 忽略
  }
}

function signalChildTree(child, signal) {
  if (!child?.pid) return;
  if (process.platform !== 'win32') {
    signalProcessGroup(child.pid, signal);
  } else if (child.exitCode === null && child.signalCode === null) {
    killProcessTree(child.pid, signal);
  }
}

function isMatchingWorkerProcess(pid, jobId) {
  const info = inspectProcess(pid);
  if (!info.ok) return { verifiable: false, match: false, alive: info.alive };
  if (!info.alive) return { verifiable: true, match: false, alive: false };
  const hay = process.platform === 'win32' ? info.command.toLowerCase() : info.command;
  const idNeedle = process.platform === 'win32' ? jobId.toLowerCase() : jobId;
  const match = hay.includes('_worker') && hay.includes(idNeedle);
  return { verifiable: true, match, alive: true };
}

function isMatchingCodexProcess(pid, jobDir) {
  const info = inspectProcess(pid);
  if (!info.ok) return { verifiable: false, match: false, alive: info.alive };
  if (!info.alive) return { verifiable: true, match: false, alive: false };
  const expectedMarker = path.join(jobDir, 'output.md');
  const jobName = path.basename(jobDir);
  const hay = process.platform === 'win32' ? info.command.toLowerCase() : info.command;
  const markerNeedle = process.platform === 'win32' ? expectedMarker.toLowerCase() : expectedMarker;
  const nameNeedle = process.platform === 'win32' ? jobName.toLowerCase() : jobName;
  const match = hay.includes(markerNeedle) || hay.includes(nameNeedle);
  return { verifiable: true, match, alive: true };
}

function assertValidDirectory(dir) {
  let stat;
  try {
    stat = fs.statSync(dir);
  } catch {
    console.error(`错误: 工作目录不存在: ${dir}`);
    process.exit(1);
  }
  if (!stat.isDirectory()) {
    console.error(`错误: 指定路径不是目录: ${dir}`);
    process.exit(1);
  }
}

// ---------- 环境与路径解析 ----------

function buildEnv() {
  const home = os.homedir();
  const isWin = process.platform === 'win32';
  const extraPaths = isWin
    ? [
        process.env.APPDATA ? path.join(process.env.APPDATA, 'npm') : '',
        process.env.NVM_SYMLINK || '',
        path.join(home, '.local', 'bin'),
        path.join(home, '.volta', 'bin'),
        path.join(home, '.bun', 'bin'),
        path.join(home, 'AppData', 'Local', 'pnpm'),
      ].filter(Boolean)
    : [
        '/opt/homebrew/bin',
        '/usr/local/bin',
        path.join(home, '.local', 'bin'),
        path.join(home, '.bun', 'bin'),
        path.join(home, '.volta', 'bin'),
        path.join(home, '.npm-global', 'bin'),
        path.join(home, 'Library', 'pnpm'),
      ];
  const current = process.env.PATH || process.env.Path || '';
  const merged = [...new Set([...current.split(path.delimiter), ...extraPaths].filter(Boolean))].join(path.delimiter);
  const env = { ...process.env, PATH: merged, CODEX_HOME };
  if (!isWin && env.CODEX_BIN && fs.existsSync(env.CODEX_BIN)) env.CODEX_BIN = path.resolve(env.CODEX_BIN);
  if (isWin) env.Path = merged;
  return env;
}

function spawnCodex(codexBin, args, options = {}) {
  if (process.platform === 'win32' && !codexBin) throw new Error('找不到可信的 Codex 入口，请检查安装或设置 CODEX_BIN 的绝对路径');
  const spec = buildCodexSpawnSpec(codexBin || 'codex', args);
  return spawn(spec.command, spec.args, { windowsHide: true, ...options });
}

function probeCodex(codexBin, args, env) {
  let res;
  try {
    const spec = buildCodexSpawnSpec(codexBin, args);
    res = spawnSync(spec.command, spec.args, { env, windowsHide: true, encoding: 'utf8', timeout: 10000, killSignal: 'SIGKILL' });
  } catch (error) {
    res = { error };
  }
  const output = [res.stdout, res.stderr].filter(Boolean).join('\n').trim();
  if (!res.error && res.status === 0 && (args[0] !== '--version' || output)) return { output: res.stdout?.trim() || output };
  if (args[0] === 'login' && !res.error && res.status === 1 && /^not logged in[.!]?$/im.test(output)) {
    return { signedOut: true };
  }
  const errorCode = res.error?.code || res.signal || (res.status === 0 ? 'EMPTY_VERSION' : `EXIT_${res.status}`);
  return { errorCode, error: `codex ${args.join(' ')} (${errorCode}): ${res.error?.message || output || '探测失败'}` };
}

function resolveCodexBin(env, repoRoot) {
  if (process.platform === 'win32') return findWindowsCodex(env, repoRoot);
  if (env.CODEX_BIN && fs.existsSync(env.CODEX_BIN)) return env.CODEX_BIN;
  const whichRes = spawnSync('which', ['codex'], { env, encoding: 'utf8', windowsHide: true });
  if (!whichRes.error && whichRes.status === 0 && whichRes.stdout.trim()) {
    return whichRes.stdout.trim();
  }
  const fallbacks = ['/Applications/Codex.app/Contents/Resources/codex'];
  const nvmDir = path.join(os.homedir(), '.nvm', 'versions', 'node');
  if (fs.existsSync(nvmDir)) {
    for (const ver of fs.readdirSync(nvmDir).sort().reverse()) {
      fallbacks.push(path.join(nvmDir, ver, 'bin', 'codex'));
    }
  }
  return fallbacks.find((p) => fs.existsSync(p)) || '';
}

function resolveRepoRoot(cwd) {
  const res = spawnSync('git', ['rev-parse', '--show-toplevel'], { cwd, encoding: 'utf8', windowsHide: true });
  return res.status === 0 && res.stdout.trim() ? normalizeRepoPath(res.stdout.trim()) : normalizeRepoPath(cwd);
}

// ---------- 状态持久化（按仓库分文件原子存储 rescue 线程） ----------

function getRepoStateFile(repoRoot) {
  const normalized = normalizeRepoPath(repoRoot);
  const hash = crypto.createHash('sha256').update(normalized).digest('hex');
  return path.join(REPOS_STATE_DIR, `${hash}.json`);
}

function getRepoState(repoRoot) {
  const file = getRepoStateFile(repoRoot);
  const direct = readMetaSafe(file);
  if (direct?.canonicalPath && direct.lastRescueThreadId) return direct;
  // 兼容以符号链接别名计算哈希的旧版独立文件，以及最早的共享状态。
  const matches = direct?.lastRescueThreadId ? [direct] : [];
  if (fs.existsSync(REPOS_STATE_DIR)) {
    for (const name of fs.readdirSync(REPOS_STATE_DIR)) {
      if (name === path.basename(file) || !/^[0-9a-f]{64}\.json$/.test(name)) continue;
      const record = readMetaSafe(path.join(REPOS_STATE_DIR, name));
      if (typeof record?.repoRoot === 'string' && normalizeRepoPath(record.repoRoot) === repoRoot) matches.push(record);
    }
  }
  const legacy = readMetaSafe(LEGACY_STATE_FILE)?.repos || {};
  for (const [dir, record] of Object.entries(legacy)) {
    if (normalizeRepoPath(dir) === repoRoot && record) matches.push(record);
  }
  return matches.filter((record) => record.lastRescueThreadId)
    .sort((a, b) => (Date.parse(b.updatedAt) || 0) - (Date.parse(a.updatedAt) || 0))[0] || null;
}

function saveRepoThread(repoRoot, threadId) {
  if (!threadId) return;
  ensureStateDirs();
  const normalized = normalizeRepoPath(repoRoot);
  const repoFile = getRepoStateFile(normalized);
  writeJsonAtomicPrivate(repoFile, {
    repoRoot: normalized,
    canonicalPath: true,
    lastRescueThreadId: threadId,
    updatedAt: new Date().toISOString(),
  });
}

function getRepoThread(repoRoot) {
  return getRepoState(repoRoot)?.lastRescueThreadId || null;
}

// ---------- 参数解析 ----------

function parseArgs(argv) {
  const [command = 'help', ...rest] = argv;
  const opts = {
    scope: 'auto',
    base: '',
    wait: false,
    background: false,
    resume: false,
    fresh: false,
    write: false,
    json: false,
    all: false,
    model: '',
    effort: '',
    cd: process.cwd(),
    prompt: '',
    focus: '',
    positional: [],
  };

  const valueOptions = new Map([
    ['--scope', 'scope'], ['--base', 'base'], ['--model', 'model'], ['-m', 'model'],
    ['--effort', 'effort'], ['--cd', 'cd'], ['-C', 'cd'], ['--prompt', 'prompt'], ['--older-than', 'olderThan'],
    ['-p', 'prompt'], ['--focus', 'focus'],
  ]);
  const switches = new Map([
    ['--wait', 'wait'], ['--background', 'background'], ['-b', 'background'],
    ['--resume', 'resume'], ['--fresh', 'fresh'], ['--write', 'write'],
    ['--prompt-stdin', 'promptStdin'], ['--git-only', 'gitOnly'], ['--apply', 'apply'], ['--json', 'json'], ['--all', 'all'],
  ]);
  for (let i = 0; i < rest.length; i += 1) {
    const arg = rest[i];
    if (arg === '--') {
      opts.positional.push(...rest.slice(i + 1));
      break;
    }
    if (arg === '--help' || arg === '-h') {
      if (!opts.positional.length) return { command: 'help', opts };
      opts.positional.push(arg);
      continue;
    }
    if (switches.has(arg)) {
      opts[switches.get(arg)] = true;
      continue;
    }
    if (!arg.startsWith('-')) {
      opts.positional.push(arg);
      continue;
    }

    const equals = arg.indexOf('=');
    const name = equals < 0 ? arg : arg.slice(0, equals);
    const key = valueOptions.get(name);
    if (!key) {
      console.error(`错误: 未知参数 ${name}`);
      process.exit(1);
    }
    const value = equals < 0 ? rest[++i] : arg.slice(equals + 1);
    const markdownList = (key === 'prompt' || key === 'focus') && /^-\s/.test(value || '');
    if (!value?.trim() || (equals < 0 && value.startsWith('-') && !markdownList)) {
      console.error(`错误: ${name} 缺少参数值；以连字符开头的值请使用 ${name}=<值>`);
      process.exit(1);
    }
    if (key === 'cd') opts.cdExplicit = true;
    opts[key] = key === 'cd' ? path.resolve(value) : value;
  }

  if (opts.effort && !VALID_EFFORTS.has(opts.effort)) {
    console.error(`错误: 无效的 --effort 值 "${opts.effort}"，可选: ${[...VALID_EFFORTS].join(', ')}`);
    process.exit(1);
  }
  if (!VALID_SCOPES.has(opts.scope)) {
    console.error(`错误: 无效的 --scope 值 "${opts.scope}"，可选: ${[...VALID_SCOPES].join(', ')}`);
    process.exit(1);
  }
  if (opts.scope === 'working-tree' && opts.base) {
    console.error('错误: --scope working-tree 与 --base 不能同时使用');
    process.exit(1);
  }
  if ((opts.gitOnly && command !== 'setup') || ((opts.apply || opts.olderThan) && command !== 'prune')) {
    console.error('错误: 当前命令不支持该选项');
    process.exit(1);
  }
  if (opts.wait && opts.background) {
    console.error('错误: --wait 与 --background 不能同时使用');
    process.exit(1);
  }
  if (opts.resume && opts.fresh) {
    console.error('错误: --resume 与 --fresh 不能同时使用');
    process.exit(1);
  }

  if (['review', 'adversarial-review'].includes(command) && !opts.focus && opts.positional.length > 0) {
    opts.focus = opts.positional.join(' ');
  }
  if (opts.promptStdin && (command !== 'rescue' || opts.prompt || opts.positional.length)) {
    console.error('错误: --prompt-stdin 仅适用于 rescue，且必须是唯一的任务文本来源');
    process.exit(1);
  }
  if (command === 'rescue' && !opts.prompt && opts.positional.length > 0) {
    opts.prompt = opts.positional.join(' ');
  }

  return { command, opts };
}

function printHelp() {
  console.log(`codex-companion.mjs - OpenAI Codex Companion for Antigravity（参考 openai/codex-plugin-cc）

用法:
  node codex-companion.mjs setup [--git-only] [--scope auto|working-tree|branch] [--base <ref>] [--cd <dir>]
  node codex-companion.mjs review [--scope auto|working-tree|branch] [--base <ref>] [--wait|--background] [--cd <dir>] [--model <m>] [--effort <level>] [--json] [--focus "<说明>"]
  node codex-companion.mjs adversarial-review [--scope auto|working-tree|branch] [--base <ref>] [--wait|--background] [--cd <dir>] [--model <m>] [--effort <level>] [--json] [--focus "<焦点>"]
  node codex-companion.mjs rescue [--resume|--fresh] [--write] [--wait|--background] [--cd <dir>] [--model <m>] [--effort <level>] (--prompt-stdin | --prompt "<任务>")
  node codex-companion.mjs status [jobId] [--all] [--cd <dir>]
  node codex-companion.mjs result [jobId] [--cd <dir>]
  node codex-companion.mjs cancel <jobId> [--cd <dir>]
  node codex-companion.mjs prune [--older-than <天数>] [--cd <dir>] [--apply]
`);
}

// ---------- Git 变更探测与范围决策 ----------

function runGit(cwd, args) {
  return spawnSync('git', args, { cwd, encoding: 'utf8', windowsHide: true });
}

function detectDefaultBase(cwd) {
  const current = runGit(cwd, ['symbolic-ref', '--quiet', '--short', 'HEAD']).stdout?.trim();
  const candidates = ['main', 'master', 'origin/main', 'origin/master'];
  for (const ref of candidates) {
    if (ref === current) {
      const upstream = runGit(cwd, ['rev-parse', '--abbrev-ref', '@{upstream}']);
      if (upstream.status === 0 && upstream.stdout.trim() !== current) return upstream.stdout.trim();
      const remote = `origin/${current}`;
      if (runGit(cwd, ['rev-parse', '--verify', '--quiet', remote]).status === 0) return remote;
    } else if (runGit(cwd, ['rev-parse', '--verify', '--quiet', ref]).status === 0) {
      return ref;
    }
  }
  const remoteHead = runGit(cwd, ['symbolic-ref', '--quiet', '--short', 'refs/remotes/origin/HEAD']);
  const target = remoteHead.stdout?.trim();
  return target && runGit(cwd, ['rev-parse', '--verify', '--quiet', `${target}^{commit}`]).status === 0 ? target : '';
}

// porcelain v1 和 --name-only 都会转义路径中的换行，每行对应一个变更。
function countGitPaths(cwd, args) {
  return new Promise((resolve, reject) => {
    const child = spawn('git', args, { cwd, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let count = 0;
    const errors = createBoundedTailBuffer();
    child.stdout.on('data', (chunk) => {
      for (const byte of chunk) {
        if (byte === 10) count += 1;
      }
    });
    child.stderr.setEncoding('utf8').on('data', (text) => errors.append(text));
    child.once('error', reject);
    child.once('close', (code) => {
      if (code === 0) resolve(count);
      else reject(new Error(errors.value() || `git ${args[0]} 退出码 ${code}`));
    });
  });
}

async function inspectGitReviewContext(cwd, requestedScope, requestedBase) {
  const probe = runGit(cwd, ['rev-parse', '--is-inside-work-tree']);
  const isGitRepo = probe.status === 0 && probe.stdout.trim() === 'true';
  const ctx = { isGitRepo, resolvedScope: requestedScope, baseRef: requestedBase };
  if (!isGitRepo) return ctx;
  if (requestedBase && requestedScope === 'auto') ctx.resolvedScope = 'branch';

  try {
    if (ctx.resolvedScope !== 'branch') {
      ctx.changedFileCount = await countGitPaths(cwd, ['status', '--porcelain=v1', '--untracked-files=all']);
      ctx.hasWorkingTreeChanges = ctx.changedFileCount > 0;
      if (ctx.resolvedScope === 'auto') ctx.resolvedScope = ctx.hasWorkingTreeChanges ? 'working-tree' : 'branch';
    }
    if (ctx.resolvedScope === 'branch') {
      ctx.baseRef = requestedBase || detectDefaultBase(cwd);
      ctx.changedFileCount = 0;
      if (ctx.baseRef) {
        const base = runGit(cwd, ['rev-parse', '--verify', '--end-of-options', `${ctx.baseRef}^{commit}`]);
        if (base.status !== 0) throw new Error(`无效的 Git 基准引用 "${ctx.baseRef}"`);
        const head = runGit(cwd, ['rev-parse', '--verify', 'HEAD^{commit}']);
        if (head.status !== 0) throw new Error('无法解析当前 HEAD 提交');
        ctx.baseSha = base.stdout.trim();
        ctx.headSha = head.stdout.trim();
        ctx.changedFileCount = await countGitPaths(cwd, ['diff', '--name-only', `${ctx.baseSha}...${ctx.headSha}`, '--']);
      }
    }
    ctx.recommendedMode = ctx.changedFileCount > 2 ? 'background' : 'wait';
  } catch (err) {
    ctx.gitError = err.message;
  }
  return ctx;
}

// ---------- Setup 自检 ----------

async function runSetup(opts) {
  assertValidDirectory(opts.cd);
  const repoRoot = resolveRepoRoot(opts.cd);
  const gitCtx = await inspectGitReviewContext(repoRoot, opts.scope, opts.base);
  const repository = {
    root: repoRoot, isGitRepo: gitCtx.isGitRepo, defaultReviewScope: gitCtx.resolvedScope,
    baseRef: gitCtx.baseRef || null, changedFileCount: gitCtx.changedFileCount ?? 0,
    recommendedReviewMode: gitCtx.recommendedMode ?? 'wait',
    ...(gitCtx.gitError ? { gitError: gitCtx.gitError } : {}),
  };
  if (opts.gitOnly) {
    console.log(JSON.stringify({ repository }, null, 2));
    if (!gitCtx.isGitRepo || gitCtx.gitError || (gitCtx.resolvedScope === 'branch' && !gitCtx.baseRef)) {
      console.error(gitCtx.gitError || (gitCtx.isGitRepo ? '无法确定 Git 基准，请指定 --base' : '目录不在 Git 工作区内'));
      process.exitCode = 1;
    }
    return;
  }
  const env = buildEnv();
  const codexBin = resolveCodexBin(env, repoRoot);
  const probe = codexBin ? probeCodex(codexBin, ['--version'], env) : {};
  const version = probe.output;
  const login = version ? probeCodex(codexBin, ['login', 'status'], env) : {};
  const diagnostic = probe.error ? probe : login;
  let authSource = null;
  if ('output' in login) authSource = 'codex login status';
  else if (login.signedOut && env.OPENAI_API_KEY) authSource = 'OPENAI_API_KEY';
  const authDetected = Boolean(authSource);
  const [major, minor] = process.versions.node.split('.').map(Number);
  const nodeOk = major > 18 || (major === 18 && minor >= 18);
  const thread = getRepoState(repoRoot);
  const report = {
    ready: Boolean(nodeOk && version && authDetected),
    node: { version: process.version, supported: nodeOk, minimum: '18.18.0' },
    codex: {
      installed: Boolean(version),
      ...(diagnostic.error ? { error: diagnostic.error, errorCode: diagnostic.errorCode } : {}),
      bin: codexBin || null,
      version: version || null,
      codexHome: CODEX_HOME,
      authDetected,
      authSource,
    },
    repository: {
      ...repository,
      lastRescueThread: thread ? { lastRescueThreadId: thread.lastRescueThreadId, updatedAt: thread.updatedAt } : null,
    },
  };

  console.log(JSON.stringify(report, null, 2));
  if (diagnostic.error) {
    console.error(diagnostic.error);
    process.exit(1);
  }
  if (!report.codex.installed) {
    console.error('\n未检测到 codex CLI。请安装并登录:\n  npm install -g @openai/codex\n  codex login');
    process.exit(1);
  }
  if (!nodeOk) {
    console.error('需要 Node.js 18.18 或更高版本');
    process.exit(1);
  }
  if (!report.codex.authDetected) {
    console.error('\n未检测到登录凭证。请执行:\n  codex login');
    process.exit(1);
  }
}

// ---------- Prompt 与参数构建 ----------

function buildReviewPrompt(command, gitCtx, opts) {
  let scopeInstruction;
  if (gitCtx.resolvedScope === 'branch') {
    if (!gitCtx.baseRef || !gitCtx.baseSha || !gitCtx.headSha) {
      console.error('错误: 当前为 branch 审查模式，但未能解析基准或目标提交 SHA，请显式传入 --base <ref>');
      process.exit(1);
    }
    scopeInstruction = `审查当前分支相对基准引用 ${JSON.stringify(gitCtx.baseRef)} 的全部变更（请运行 \`git diff ${gitCtx.baseSha}...${gitCtx.headSha}\` 与 \`git log --oneline ${gitCtx.baseSha}..${gitCtx.headSha}\`，并阅读受影响文件的完整上下文）。`;
  } else {
    scopeInstruction =
      '审查当前工作区的全部未提交变更（请运行 `git status --short --untracked-files=all`、`git diff` 与 `git diff --cached`，并阅读新增未跟踪文件及受影响文件的完整上下文）。';
  }

  if (opts.background && gitCtx.resolvedScope === 'working-tree') {
    scopeInstruction += ' 本任务在提交时保存的独立快照中运行，以快照中的 Git 差异和文件为准；符号链接指向快照外时只审查链接文本。';
  }
  const focusBlock = opts.focus ? `\n用户指定的重点关注方向：${opts.focus}` : '';

  if (command === 'adversarial-review') {
    return [
      '你是一名独立的对抗式代码审计员（Adversarial Reviewer）。严格只读，禁止修改任何文件。',
      scopeInstruction,
      '请以怀疑态度主动挑战本次实现的设计假设与取舍，重点挖掘容易在常规审查中漏掉的真实缺陷：',
      '1. 错误前提、隐含契约破坏、边界条件与空值/异常吞没；',
      '2. 鉴权绕过、注入、越权、敏感信息泄露等安全风险；',
      '3. 并发竞态、锁与事务边界、重试/幂等失效、数据一致性破坏；',
      '4. 性能退化、向后兼容破坏、配置/迁移遗漏与回滚障碍。',
      '要求：每条 finding 必须给出具体文件路径、行号（如全局性问题填 0）、可复现或可推演的触发路径、最小可行修复建议及 0~1 的置信度。不要客套，不要臆测未读代码。',
      '严格按照提供的 JSON Schema 返回结果。有 P0 时 verdict 必须为 block。',
      focusBlock,
    ]
      .filter(Boolean)
      .join('\n');
  }

  return [
    '你是一名务实、严谨的独立代码审查员（Code Reviewer）。严格只读，禁止修改任何文件。',
    scopeInstruction,
    '请聚焦真实正确性、边界条件、错误处理、可维护性与测试缺口，按优先级分类：',
    '- P0：明确阻断上线/合并的严重 Bug、数据损坏或安全漏洞；',
    '- P1：重要逻辑隐患、边界失效、资源泄漏或缺失关键防护；',
    '- P2：值得改进的可读性、测试覆盖或小幅重构建议。',
    '若没有问题，将 verdict 设为 approve 并将 findings 设为空数组，不要为了凑数制造噪音。',
    '严格按照提供的 JSON Schema 返回结果。有 P0 时 verdict 必须为 block。',
    focusBlock,
  ]
    .filter(Boolean)
    .join('\n');
}

function buildCodexExecArgs({ mode, sandbox, model, effort, cwd, cd, outputFile, schemaFile, resumeThreadId }) {
  const targetDir = cwd || cd;
  const args = [];
  if (resumeThreadId) {
    // codex exec resume 不接受子命令级 --sandbox/--cd，通过 -c sandbox_mode 与 spawn cwd 控制
    args.push('exec', 'resume', '-c', `sandbox_mode="${sandbox}"`);
    if (effort) args.push('-c', `model_reasoning_effort="${effort}"`);
    if (model) args.push('--model', model);
    args.push('--json', '--output-last-message', outputFile);
    if (schemaFile) args.push('--output-schema', schemaFile);
    args.push(resumeThreadId, '-');
    return args;
  }

  if (!targetDir) {
    throw new Error('缺少工作目录参数 (cwd)');
  }
  args.push('exec', '--sandbox', sandbox, '--cd', targetDir);
  if (effort) args.push('-c', `model_reasoning_effort="${effort}"`);
  if (model) args.push('--model', model);
  args.push('--json', '--output-last-message', outputFile);
  if (schemaFile) args.push('--output-schema', schemaFile);
  args.push('-');
  return args;
}

// 从单行 JSONL 事件提取 thread_id
function extractThreadIdFromLine(line) {
  if (!line) return null;
  const trimmed = line.trim();
  if (!trimmed.startsWith('{')) return null;
  try {
    const evt = JSON.parse(trimmed);
    if (evt.thread_id) return evt.thread_id;
    if (evt.thread?.id) return evt.thread.id;
  } catch {
    // 忽略非 JSON 行
  }
  return null;
}

// 从 JSONL 事件流中提取 thread_id
function extractThreadId(jsonlText) {
  if (!jsonlText) return null;
  for (const line of jsonlText.split('\n')) {
    const id = extractThreadIdFromLine(line);
    if (id) return id;
  }
  return null;
}

const reportFields = ['verdict', 'summary', 'findings', 'next_steps'];
const findingFields = ['priority', 'title', 'file', 'line', 'body', 'suggestion', 'confidence'];
const VALID_VERDICTS = new Set(['approve', 'needs-attention', 'block']);
const VALID_PRIORITIES = new Set(['P0', 'P1', 'P2']);

// 校验结构化审查 JSON 是否满足 review-output-schema.json 契约
function readReviewOutput(rawText, rawJson) {
  if (!rawText || !rawText.trim()) {
    return { valid: false, reason: '模型未输出任何 JSON 内容' };
  }
  let data;
  try {
    data = JSON.parse(rawText);
  } catch (err) {
    return { valid: false, reason: `JSON 解析失败: ${err.message}` };
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    return { valid: false, reason: '根值必须是 JSON 对象' };
  }
  if (Object.keys(data).some((key) => !reportFields.includes(key))) {
    return { valid: false, reason: '审查报告包含未声明的字段' };
  }
  if (!VALID_VERDICTS.has(data.verdict)) {
    return { valid: false, reason: `无效的 verdict: ${JSON.stringify(data.verdict)}` };
  }
  if (typeof data.summary !== 'string') {
    return { valid: false, reason: 'summary 必须是字符串' };
  }
  if (!Array.isArray(data.findings)) {
    return { valid: false, reason: 'findings 必须是数组' };
  }
  for (let i = 0; i < data.findings.length; i += 1) {
    const f = data.findings[i];
    if (!f || typeof f !== 'object' || Array.isArray(f)) {
      return { valid: false, reason: `findings[${i}] 必须是对象` };
    }
    if (Object.keys(f).some((key) => !findingFields.includes(key))) {
      return { valid: false, reason: `findings[${i}] 包含未声明的字段` };
    }
    if (!VALID_PRIORITIES.has(f.priority)) {
      return { valid: false, reason: `findings[${i}].priority 无效` };
    }
    if (
      typeof f.title !== 'string' ||
      typeof f.file !== 'string' ||
      typeof f.body !== 'string' ||
      typeof f.suggestion !== 'string'
    ) {
      return { valid: false, reason: `findings[${i}] 缺少必需字符串字段` };
    }
    if (typeof f.line !== 'number' || !Number.isInteger(f.line) || f.line < 0) {
      return { valid: false, reason: `findings[${i}].line 必须是非负整数` };
    }
    if (typeof f.confidence !== 'number' || Number.isNaN(f.confidence) || f.confidence < 0 || f.confidence > 1) {
      return { valid: false, reason: `findings[${i}].confidence 必须在 0~1 之间` };
    }
  }
  if (data.verdict !== 'block' && data.findings.some((f) => f.priority === 'P0')) {
    return { valid: false, reason: '含 P0 的报告必须使用 block 结论' };
  }
  if (!Array.isArray(data.next_steps) || !data.next_steps.every((s) => typeof s === 'string')) {
    return { valid: false, reason: 'next_steps 必须是字符串数组' };
  }
  return { valid: true, output: rawJson ? rawText : formatStructuredReview(data) };
}

// 创建增量 JSONL thread_id 解析器（常驻 O(1) 内存）
function createThreadIdParser(initialThreadId = null) {
  let detected = initialThreadId || null;
  let remainder = '';
  return {
    feed(text) {
      if (detected || !text) return;
      const combined = remainder + text;
      const parts = combined.split('\n');
      remainder = parts.pop() || '';
      if (remainder.length > MAX_JSONL_LINE_BYTES) {
        remainder = '';
      }
      for (const line of parts) {
        const id = extractThreadIdFromLine(line);
        if (id) {
          detected = id;
          remainder = '';
          return;
        }
      }
    },
    finish() {
      if (!detected && remainder) {
        detected = extractThreadIdFromLine(remainder);
        remainder = '';
      }
      return detected;
    },
  };
}

// 维护固定上限字节数的诊断尾部缓冲
function createBoundedTailBuffer(maxBytes = TAIL_READ_BYTES) {
  let buf = '';
  return {
    append(text) {
      if (!text) return;
      buf += text;
      if (buf.length > maxBytes) {
        buf = buf.slice(-maxBytes);
      }
    },
    value() {
      return buf.trim();
    },
  };
}

// 渲染已通过校验的结构化报告
function indentContinuation(text) {
  return text.replace(/\r?\n/g, '\n    ');
}

function formatStructuredReview(data) {
  const verdictLabel = {
    approve: 'APPROVE（通过）',
    'needs-attention': 'NEEDS ATTENTION（存在需关注问题）',
    block: 'BLOCK（阻断，建议修复后再合并）',
  }[data.verdict] || data.verdict;

  const lines = [`## Verdict: ${verdictLabel}`, '', data.summary || '', ''];

  if (data.findings.length === 0) {
    lines.push('### Findings', '', '未发现需要处理的明确缺陷。');
  } else {
    lines.push(`### Findings (${data.findings.length})`, '');
    for (const f of data.findings) {
      const loc = f.file ? (f.line > 0 ? `\`${f.file}:${f.line}\`` : `\`${f.file}\``) : '`全局/架构`';
      const conf = typeof f.confidence === 'number' ? `（置信度 ${Math.round(f.confidence * 100)}%）` : '';
      lines.push(`- **[${f.priority}] ${f.title}** — ${loc}${conf}`);
      if (f.body) lines.push(`  - 原因：${indentContinuation(f.body)}`);
      if (f.suggestion) lines.push(`  - 建议：${indentContinuation(f.suggestion)}`);
    }
  }

  if (Array.isArray(data.next_steps) && data.next_steps.length > 0) {
    lines.push('', '### Next Steps', '');
    for (const step of data.next_steps) {
      lines.push(`- ${step}`);
    }
  }

  return lines.join('\n');
}

// ---------- 任务准备与前/后台执行 ----------

async function prepareRunSpec(command, opts) {
  assertValidDirectory(opts.cd);
  const repoRoot = resolveRepoRoot(opts.cd);
  const isReview = command === 'review' || command === 'adversarial-review';

  if (isReview) {
    // 索引或历史也可能包含凭据，仅从工作树副本中跳过文件不足以隔离。
    const realHome = canonicalLocation(CODEX_HOME);
    const homeEntry = path.join(canonicalLocation(path.dirname(CODEX_HOME)), path.basename(CODEX_HOME));
    if ([CODEX_HOME, homeEntry, realHome].some((home) => isWithin(repoRoot, home) || isWithin(home, repoRoot))) {
      throw new Error('审查仓库与 CODEX_HOME 路径重叠。请使用工作区外独立的 Codex 配置目录。');
    }
    const gitCtx = await inspectGitReviewContext(repoRoot, opts.scope, opts.base);
    if (!gitCtx.isGitRepo) {
      console.error('错误: 审查目录必须位于 Git 工作区内');
      process.exit(1);
    }
    if (gitCtx.gitError) {
      console.error(`错误: ${gitCtx.gitError}`);
      process.exit(1);
    }
    if (gitCtx.resolvedScope === 'working-tree' && !gitCtx.hasWorkingTreeChanges) {
      console.error('当前工作区没有未提交或未跟踪的变更。如要审查已提交分支，请使用 --base <ref>（例如 --base main）。');
      process.exit(1);
    }
    if (gitCtx.resolvedScope === 'branch' && !gitCtx.baseRef) {
      console.error('错误: 当前为 branch 审查模式，但未能自动识别基准分支，请显式传入 --base <ref>');
      process.exit(1);
    }
    if (gitCtx.resolvedScope === 'branch' && gitCtx.changedFileCount === 0) {
      console.error(`当前分支相对 ${gitCtx.baseRef} 没有差异变更，无需审查。`);
      process.exit(1);
    }
    return {
      command,
      repoRoot,
      cwd: repoRoot,
      sandbox: 'read-only',
      model: opts.model || '',
      effort: opts.effort || '',
      scope: gitCtx.resolvedScope,
      baseRef: gitCtx.baseRef || '',
      schemaFile: REVIEW_SCHEMA_PATH,
      resumeThreadId: null,
      rawJson: opts.json,
      prompt: buildReviewPrompt(command, gitCtx, opts),
    };
  }

  // 从管道或重定向读取原文，保留多行内容和末尾换行。
  if (opts.promptStdin) {
    if (process.stdin.isTTY) throw new Error('--prompt-stdin 需要通过管道或文件重定向提供任务文本');
    process.stdin.setEncoding('utf8');
    for await (const chunk of process.stdin) opts.prompt += chunk;
  }
  if (!opts.prompt.trim()) {
    console.error('错误: rescue 模式必须提供非空任务文本，可使用 --prompt-stdin');
    process.exit(1);
  }
  let resumeThreadId = null;
  if (opts.resume) {
    resumeThreadId = getRepoThread(repoRoot);
    if (!resumeThreadId) {
      console.error('错误: 当前仓库暂无可续接的 rescue 线程，请改用 --fresh 启动新线程。');
      process.exit(1);
    }
  }

  return {
    command: 'rescue',
    repoRoot,
    cwd: path.resolve(opts.cd),
    sandbox: opts.write ? 'workspace-write' : 'read-only',
    model: opts.model || '',
    effort: opts.effort || '',
    scope: null,
    baseRef: '',
    schemaFile: null,
    resumeThreadId,
    rawJson: false,
    prompt: opts.prompt,
  };
}

async function runForeground(spec) {
  const env = buildEnv();
  const codexBin = resolveCodexBin(env, spec.repoRoot);
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-codex-companion-'));
  chmodSafe(tmpDir, PRIVATE_DIR_MODE);
  const outputFile = path.join(tmpDir, 'output.md');
  const args = buildCodexExecArgs({ ...spec, cwd: spec.cwd, cd: spec.cwd, outputFile });

  const threadParser = createThreadIdParser(spec.resumeThreadId || null);
  const stdoutTail = createBoundedTailBuffer();
  const stderrTail = createBoundedTailBuffer();

  try {
    const res = await new Promise((resolve) => {
      let settled = false;
      let child;
      let interrupted;
      let timer;
      const done = async (result) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (interrupted && child?.pid && process.platform !== 'win32') {
          try {
            await finishProcessGroup(child.pid);
          } catch (err) {
            result.error = err;
          }
        }
        process.removeListener('SIGINT', onSignal);
        process.removeListener('SIGTERM', onSignal);
        resolve({ ...result, interrupted });
      };
      const onSignal = (sig) => {
        if (interrupted || settled) return;
        interrupted = sig;
        const stop = (signal) => {
          try {
            signalChildTree(child, signal);
          } catch (err) {
            done({ error: err, status: 1 });
          }
        };
        timer = setTimeout(() => stop('SIGKILL'), FORCE_KILL_DELAY_MS);
        stop(sig);
      };

      try {
        child = spawnCodex(codexBin, args, {
          cwd: spec.cwd,
          env,
          detached: process.platform !== 'win32',
          stdio: ['pipe', 'pipe', 'pipe'],
        });
      } catch (err) {
        done({ error: err, status: 1, signal: null });
        return;
      }

      process.on('SIGINT', onSignal);
      process.on('SIGTERM', onSignal);

      child.stdin.on('error', () => {
        // 忽略子进程提前退出导致的 EPIPE
      });
      child.stdout.on('data', (chunk) => {
        const text = chunk.toString('utf8');
        threadParser.feed(text);
        stdoutTail.append(text);
      });
      child.stderr.on('data', (chunk) => {
        stderrTail.append(chunk.toString('utf8'));
      });
      child.on('error', (err) => {
        done({ error: err, status: 1, signal: null });
      });
      child.on('close', (code, signal) => {
        done({ error: null, status: code, signal });
      });

      if (!child.stdin.destroyed) {
        child.stdin.write(spec.prompt);
        child.stdin.end();
      }
    });

    if (res.error) {
      console.error(`Codex 进程错误: ${res.error.message}`);
      process.exitCode = 1;
      return;
    }

    if (res.interrupted) {
      console.error(`任务已被 ${res.interrupted} 中断`);
      process.exitCode = res.interrupted === 'SIGINT' ? 130 : 143;
      return;
    }

    const threadId = threadParser.finish();
    if (spec.command === 'rescue' && threadId) {
      saveRepoThread(spec.repoRoot, threadId);
    }

    const rawOut = fs.existsSync(outputFile) ? fs.readFileSync(outputFile, 'utf8').trim() : '';

    if (res.status !== 0) {
      if (rawOut) {
        console.error('\n--- 残留诊断输出（任务未成功完成）---\n' + rawOut);
      }
      if (stderrTail.value()) console.error(stderrTail.value());
      if (!rawOut && stdoutTail.value()) console.error(stdoutTail.value());
      process.exitCode = res.status ?? 1;
      return;
    }

    if (spec.schemaFile) {
      const validation = readReviewOutput(rawOut, spec.rawJson);
      if (!validation.valid) {
        console.error(`错误: 输出不符合 review schema（${validation.reason}）`);
        if (rawOut) {
          console.error('\n--- 原始输出（诊断信息）---\n' + rawOut);
        }
        process.exitCode = 1;
        return;
      }
      console.log(validation.output);
      return;
    }

    console.log(rawOut || EMPTY_RESCUE_OUTPUT);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

async function terminateAndReapWorker(worker, metaPath = null) {
  if (!worker || worker.exitCode !== null || worker.signalCode !== null) return;
  const waitExit = (timeoutMs) =>
    new Promise((resolve) => {
      if (worker.exitCode !== null || worker.signalCode !== null) {
        resolve(true);
        return;
      }
      let finished = false;
      const onExit = () => {
        if (finished) return;
        finished = true;
        clearTimeout(t);
        resolve(true);
      };
      const t = setTimeout(() => {
        if (finished) return;
        finished = true;
        worker.removeListener('exit', onExit);
        resolve(false);
      }, timeoutMs);
      worker.once('exit', onExit);
    });

  // Windows 上 process.kill 是硬杀，先等待 worker 通过 cancel.requested 优雅清理再强杀进程树
  if (process.platform === 'win32') {
    const exitedByMarker = await waitExit(CANCEL_WAIT_TIMEOUT_MS);
    if (!exitedByMarker && worker.exitCode === null && worker.signalCode === null) {
      killProcessTree(worker.pid, 'SIGKILL');
      await waitExit(1000);
    }
  } else {
    // 给 worker 充足窗口（大于 worker 自身的子进程强杀延时）以优雅终止其子进程组
    killProcessTree(worker.pid, 'SIGTERM');
    const exitedGracefully = await waitExit(FORCE_KILL_DELAY_MS + 1500);
    if (!exitedGracefully && worker.exitCode === null && worker.signalCode === null) {
      killProcessTree(worker.pid, 'SIGKILL');
      await waitExit(1000);
    }
  }
  // 兜底清理已记录但可能位于独立进程组的 Codex 子进程树
  if (metaPath) {
    const latest = readMetaSafe(metaPath);
    if (latest?.pid && isMatchingCodexProcess(latest.pid, path.dirname(metaPath)).match) {
      killProcessTree(latest.pid, 'SIGKILL');
    }
  }
}

async function startBackground(spec) {
  assertValidDirectory(spec.cwd);
  ensureStateDirs();

  const createdAt = new Date().toISOString();
  const jobId = `${createdAt.replace(/[-:.TZ]/g, '').slice(0, 14)}-${crypto.randomBytes(3).toString('hex')}`;
  const jobDir = path.join(JOBS_ROOT, jobId);
  const metaPath = path.join(jobDir, 'meta.json');
  const eventsPath = path.join(jobDir, 'events.jsonl');
  const cancelMarkerPath = path.join(jobDir, 'cancel.requested');

  // 独占任务目录，失败清理只作用于本次创建的文件。
  fs.mkdirSync(jobDir, { mode: PRIVATE_DIR_MODE });
  const reviewSnapshot = spec.scope === 'working-tree';
  const snapshotPath = path.join(jobDir, 'source');
  if (reviewSnapshot) {
    try {
      await copyReviewTree(spec.cwd, snapshotPath, [fs.realpathSync(CODEX_HOME)]);
    } catch (err) {
      fs.rmSync(jobDir, { recursive: true, force: true });
      console.error(`无法保存待审工作区快照: ${err.message}`);
      process.exitCode = 1;
      return;
    }
  }
  writePrivateFile(path.join(jobDir, 'prompt.txt'), spec.prompt);
  writePrivateFile(eventsPath, '');

  const meta = {
    jobId,
    command: spec.command,
    repoRoot: spec.repoRoot,
    cwd: spec.cwd,
    sandbox: spec.sandbox,
    scope: spec.scope,
    baseRef: spec.baseRef || null,
    model: spec.model || null,
    effort: spec.effort || null,
    schemaFile: spec.schemaFile || null,
    rawJson: Boolean(spec.rawJson),
    resumeThreadId: spec.resumeThreadId || null,
    threadId: spec.resumeThreadId || null,
    reviewSnapshot,
    startDeadline: new Date(Date.now() + WORKER_START_TIMEOUT_MS).toISOString(),
    status: 'starting',
    workerPid: null,
    pid: null,
    error: null,
    createdAt,
    finishedAt: null,
    durationMs: null,
    exitCode: null,
  };
  writeMetaAtomic(metaPath, meta);

  let worker;
  try {
    worker = spawn(process.execPath, [__filename, '_worker', jobDir], {
      cwd: spec.cwd,
      env: buildEnv(),
      detached: true,
      windowsHide: true,
      stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
    });
  } catch (err) {
    const failedMeta = {
      ...meta,
      status: 'failed',
      error: err.message,
      finishedAt: new Date().toISOString(),
      durationMs: 0,
      exitCode: 1,
    };
    if (reviewSnapshot) fs.rmSync(snapshotPath, { recursive: true, force: true });
    writeMetaAtomic(metaPath, failedMeta);
    appendPrivateFile(eventsPath, `[start error] ${err.message}\n`);
    console.error(`启动后台任务失败 (${jobId}): ${err.message}`);
    process.exitCode = 1;
    return;
  }

  try {
    await new Promise((resolve, reject) => {
      let settled = false;
      const cleanup = () => {
        clearTimeout(timer);
        worker.removeListener('message', onMessage);
        worker.removeListener('error', onError);
        worker.removeListener('exit', onExit);
      };
      const done = (fn, val) => {
        if (settled) return;
        settled = true;
        cleanup();
        fn(val);
      };
      const onMessage = (msg) => {
        if (msg && msg.type === 'ready') {
          if (msg.status === 'running') done(resolve, msg);
          else done(reject, new Error(`后台 worker 启动结束，状态 ${msg.status}`));
        }
      };
      const onError = (err) => {
        done(reject, err);
      };
      const onExit = (code, signal) => {
        done(reject, new Error(`后台 worker 提前退出 (code=${code}, signal=${signal})`));
      };
      const timer = setTimeout(() => {
        done(reject, new Error(`等待后台 worker 启动超时 (${WORKER_START_TIMEOUT_MS}ms)`));
      }, WORKER_START_TIMEOUT_MS);

      worker.on('message', onMessage);
      worker.on('error', onError);
      worker.on('exit', onExit);
    });
  } catch (err) {
    // 先落取消标记并持久化 failed，再强制终止并回收迟到的 worker，防止其随后启动 Codex
    writePrivateFile(cancelMarkerPath, `${new Date().toISOString()}\n`);
    const latest = readMetaSafe(metaPath) || meta;
    if (!TERMINAL_STATUSES.has(latest.status)) {
      latest.status = 'failed';
      latest.error = err.message;
      latest.finishedAt = new Date().toISOString();
      latest.durationMs = 0;
      latest.exitCode = 1;
      writeMetaAtomic(metaPath, latest);
    }
    appendPrivateFile(eventsPath, `[start error] ${err.message}\n`);
    if (worker.connected) {
      try {
        worker.disconnect();
      } catch {
        // 忽略断开异常
      }
    }
    await terminateAndReapWorker(worker, metaPath);
    if (reviewSnapshot) fs.rmSync(snapshotPath, { recursive: true, force: true });
    worker.unref();
    console.error(`启动后台任务失败 (${jobId}): ${err.message}`);
    process.exitCode = 1;
    return;
  }

  if (worker.connected) {
    try {
      worker.disconnect();
    } catch {
      // 忽略断开异常
    }
  }
  worker.unref();

  const current = readMetaSafe(metaPath) || meta;
  console.log(
    JSON.stringify(
      {
        jobId,
        command: spec.command,
        status: current.status,
        sandbox: spec.sandbox,
        scope: spec.scope,
        effort: spec.effort || null,
        repoRoot: spec.repoRoot,
        jobDir,
        workerPid: current.workerPid,
      },
      null,
      2,
    ),
  );
}

function runWorker(jobDir) {
  const metaPath = path.join(jobDir, 'meta.json');
  const promptPath = path.join(jobDir, 'prompt.txt');
  const outputPath = path.join(jobDir, 'output.md');
  const renderedPath = path.join(jobDir, 'rendered.md');
  const eventsPath = path.join(jobDir, 'events.jsonl');
  const cancelMarkerPath = path.join(jobDir, 'cancel.requested');

  const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
  let prompt;
  const startedMs = Date.now();

  let child = null;
  let cancelRequested = false;
  let finalized = false;
  let forceKillTimer = null;
  let cancelPollTimer = null;
  let writeEvent;
  let logStreamFailed = false;
  let logStreamError = null;
  const threadParser = createThreadIdParser(meta.threadId || null);

  const isCancelRequested = () => cancelRequested || fs.existsSync(cancelMarkerPath);

  const safeWriteEvent = (data) => {
    if (finalized || logStreamFailed || !writeEvent) return;
    try {
      writeEvent(data);
    } catch (err) {
      handleLogStreamError(err);
    }
  };

  const notifyParentReady = (status) => {
    if (typeof process.send === 'function') {
      try {
        process.send({ type: 'ready', workerPid: process.pid, status });
      } catch {
        // 父进程可能已断开
      }
    }
    if (process.connected) {
      try {
        process.disconnect();
      } catch {
        // 忽略断开异常
      }
    }
  };

  const finalize = async (status, code, errorMessage = null) => {
    if (finalized) return;
    finalized = true;
    if (cancelPollTimer) clearInterval(cancelPollTimer);
    if (forceKillTimer) clearTimeout(forceKillTimer);

    // 取消或错误终止后，确保同进程组内无残留后代进程
    let cleanupError = null;
    if ((cancelRequested || logStreamFailed) && child?.pid && process.platform !== 'win32') {
      try {
        await finishProcessGroup(child.pid);
      } catch (err) {
        cleanupError = err.message;
      }
    }

    const detectedThreadId = threadParser.finish();

    const latest = readMetaSafe(metaPath) || meta;
    if (TERMINAL_STATUSES.has(latest.status)) return;
    let finalStatus = errorMessage || cleanupError || logStreamFailed ? 'failed' : cancelRequested ? 'cancelled' : status;
    let finalCode = cleanupError || logStreamFailed ? 1 : code;
    let finalError = cleanupError || errorMessage || logStreamError;
    if (cleanupError) latest.cleanupError = cleanupError;
    try {
      if (latest.reviewSnapshot) fs.rmSync(path.join(jobDir, 'source'), { recursive: true, force: true });
      const threadId = detectedThreadId || latest.threadId;
      if (threadId) {
        latest.threadId = threadId;
        if (latest.command === 'rescue') {
          saveRepoThread(latest.repoRoot, threadId);
        }
      }

      const raw = fs.existsSync(outputPath) ? (chmodSafe(outputPath, PRIVATE_FILE_MODE), fs.readFileSync(outputPath, 'utf8').trim()) : '';

      if (finalStatus === 'completed' && latest.schemaFile) {
        const validation = readReviewOutput(raw, latest.rawJson);
        if (!validation.valid) {
          finalStatus = 'failed';
          finalCode = 1;
          finalError = `输出不符合 review schema: ${validation.reason}`;
        } else {
          writePrivateFile(renderedPath, validation.output);
        }
      } else if (raw && !latest.schemaFile) {
        writePrivateFile(renderedPath, raw);
      }
    } catch (err) {
      finalStatus = 'failed';
      finalCode = 1;
      finalError = [finalError, `任务收尾失败: ${err.message}`].filter(Boolean).join('；');
    }

    latest.workerPid = process.pid;
    latest.status = finalStatus;
    latest.exitCode = finalCode;
    if (finalError) {
      latest.error = finalError;
    }
    latest.finishedAt = new Date().toISOString();
    latest.durationMs = Date.now() - startedMs;
    try {
      writeMetaAtomic(metaPath, latest);
    } catch (err) {
      process.exitCode = 1;
      try {
        eventLogWriter(eventsPath)(`\n[worker error] 保存终态失败: ${err.message}\n`);
      } catch {
        // 状态目录完全不可写时，查询方仍可识别已退出的 worker。
      }
    }
  };

  const terminateChild = () => {
    if (!child || forceKillTimer) return;
    const stop = (signal) => {
      try {
        signalChildTree(child, signal);
      } catch (err) {
        finalize('failed', 1, err.message);
      }
    };
    forceKillTimer = setTimeout(() => stop('SIGKILL'), FORCE_KILL_DELAY_MS);
    stop('SIGTERM');
  };

  const handleLogStreamError = (err) => {
    if (logStreamFailed) return;
    logStreamFailed = true;
    logStreamError = `写入事件日志失败: ${err?.message || String(err)}`;
    if (finalized) return;
    if (!child) {
      finalize('failed', 1, logStreamError);
      return;
    }
    terminateChild();
  };

  const handleCancel = () => {
    if (finalized) return;
    cancelRequested = true;
    if (!child) {
      finalize('cancelled', null);
      return;
    }
    terminateChild();
  };

  process.on('SIGTERM', handleCancel);
  process.on('SIGINT', handleCancel);

  // 重新读取元数据：仅允许处于 starting 状态的任务启动，避免启动超时失败后迟到的 worker 覆写终态或执行任务
  const pending = readMetaSafe(metaPath) || meta;
  const beforeStart = startupState(pending);
  if (beforeStart !== pending) {
    if (beforeStart.reviewSnapshot) fs.rmSync(path.join(jobDir, 'source'), { recursive: true, force: true });
    writeMetaAtomic(metaPath, beforeStart);
    notifyParentReady('failed');
    return;
  }
  if (TERMINAL_STATUSES.has(beforeStart.status)) {
    notifyParentReady(beforeStart.status);
    return;
  }
  if (isCancelRequested()) {
    cancelRequested = true;
    finalize('cancelled', null);
    notifyParentReady('cancelled');
    return;
  }
  if (beforeStart.status !== 'starting') {
    notifyParentReady(beforeStart.status);
    return;
  }

  beforeStart.workerPid = process.pid;
  beforeStart.status = 'running';
  writeMetaAtomic(metaPath, beforeStart);
  notifyParentReady('running');

  cancelPollTimer = setInterval(() => {
    if (isCancelRequested()) {
      handleCancel();
    }
  }, 100);

  // 启动 Codex 前再次确认状态未被父进程或取消命令改为终态
  const beforeSpawn = readMetaSafe(metaPath) || beforeStart;
  if (isCancelRequested() || beforeSpawn.status !== 'running') {
    if (cancelPollTimer) clearInterval(cancelPollTimer);
    if (!TERMINAL_STATUSES.has(beforeSpawn.status)) {
      cancelRequested = true;
      finalize('cancelled', null);
    }
    return;
  }

  const cwd = beforeSpawn.reviewSnapshot ? path.join(jobDir, 'source') : beforeSpawn.cwd;
  const args = buildCodexExecArgs({
    mode: beforeSpawn.command,
    sandbox: beforeSpawn.sandbox,
    model: beforeSpawn.model || '',
    effort: beforeSpawn.effort || '',
    cwd,
    outputFile: outputPath,
    schemaFile: beforeSpawn.schemaFile || null,
    resumeThreadId: beforeSpawn.resumeThreadId || null,
  });

  const env = beforeSpawn.reviewSnapshot ? snapshotGitEnv(buildEnv()) : buildEnv();
  try {
    const codexBin = resolveCodexBin(env, beforeSpawn.repoRoot);
    prompt = fs.readFileSync(promptPath, 'utf8');
    writeEvent = eventLogWriter(eventsPath);
    child = spawnCodex(codexBin, args, {
      cwd,
      env,
      detached: process.platform !== 'win32',
      stdio: ['pipe', 'pipe', 'pipe'],
    });
  } catch (err) {
    safeWriteEvent(`\n[worker error] ${err.message}\n`);
    finalize('failed', 1, err.message);
    return;
  }

  if (!finalized) {
    const latest = readMetaSafe(metaPath) || beforeSpawn;
    latest.workerPid = process.pid;
    latest.pid = child.pid ?? null;
    writeMetaAtomic(metaPath, latest);
  }

  child.stdin.on('error', () => {
    // 忽略子进程提前退出导致的 EPIPE
  });
  child.stdout.on('data', (chunk) => {
    const text = chunk.toString('utf8');
    threadParser.feed(text);
    safeWriteEvent(chunk);
  });
  child.stderr.on('data', (chunk) => {
    safeWriteEvent(chunk);
  });

  child.on('error', (err) => {
    safeWriteEvent(`\n[worker error] ${err.message}\n`);
    finalize('failed', 1, err.message);
  });

  child.on('close', (code) => {
    finalize(code === 0 ? 'completed' : 'failed', code ?? (cancelRequested ? null : 1));
  });

  if (isCancelRequested()) {
    handleCancel();
    return;
  }

  if (logStreamFailed) {
    terminateChild();
    return;
  }

  if (!child.stdin.destroyed) {
    child.stdin.write(prompt);
    child.stdin.end();
  }
}

// ---------- 后台任务查询 / 拉取 / 取消 ----------

// 使用同一启动期限判定旧记录和迟到的 worker。查询只投影终态，避免读者覆盖并发写入。
function startupState(meta) {
  if (meta?.status !== 'starting' || meta.workerPid || meta.pid) return meta;
  const deadline = Date.parse(meta.startDeadline) || Date.parse(meta.createdAt) + DEFAULT_START_TIMEOUT_MS;
  if (!Number.isFinite(deadline) || Date.now() < deadline) return meta;
  return { ...meta, status: 'failed', exitCode: 1, stale: true, workerAlive: false,
    finishedAt: new Date(deadline).toISOString(), error: '后台 worker 启动超时，未登记进程' };
}

function detectStaleWorkerInfo(meta) {
  if (!meta || TERMINAL_STATUSES.has(meta.status) || !meta.workerPid) {
    return null;
  }
  const check = isMatchingWorkerProcess(meta.workerPid, meta.jobId);
  if (check.verifiable && !check.match) {
    return {
      stale: true,
      workerAlive: false,
      warning: 'worker 进程已退出，但任务状态仍非终态（可能异常中断），建议检查日志或运行 cancel 清理。',
    };
  }
  return null;
}

function jobOwner(meta) {
  if (typeof meta.repoRoot === 'string' && meta.repoRoot) return normalizeRepoPath(meta.repoRoot);
  return typeof meta.cwd === 'string' && meta.cwd ? resolveRepoRoot(meta.cwd) : null;
}

function validJobMeta(meta, id) {
  return meta && (!meta.jobId || meta.jobId === id) &&
    (TERMINAL_STATUSES.has(meta.status) || ['starting', 'running'].includes(meta.status)) &&
    (meta.repoRoot == null || typeof meta.repoRoot === 'string') &&
    (meta.cwd == null || typeof meta.cwd === 'string');
}

function requestedJob(metaPath, id, opts) {
  if (!fs.existsSync(metaPath)) throw new Error(`未找到任务: ${id}`);
  const meta = readMetaSafe(metaPath);
  if (!validJobMeta(meta, id)) throw new Error(`无法解析任务元数据: ${id}`);
  if (opts.cdExplicit && jobOwner(meta) !== resolveRepoRoot(opts.cd)) {
    throw new Error(`任务 ${id} 不属于指定工作目录`);
  }
  return meta;
}

async function listJobMetadata(opts, limit = Infinity) {
  let entries;
  try {
    entries = await fs.promises.readdir(JOBS_ROOT, { withFileTypes: true });
  } catch (err) {
    if (err.code === 'ENOENT') return [];
    throw err;
  }
  const ids = entries.filter((entry) => entry.isDirectory() && JOB_ID_PATTERN.test(entry.name))
    .map((entry) => entry.name).sort().reverse();
  const root = resolveRepoRoot(opts.cd);
  const jobs = [];
  let lastSecond;
  for (const id of ids) {
    // 同一秒的随机后缀不代表先后顺序，读完该秒再按毫秒排序。
    if (jobs.length >= limit && id.slice(0, 14) !== lastSecond) break;
    lastSecond = id.slice(0, 14);
    let meta;
    try {
      meta = JSON.parse(await fs.promises.readFile(path.join(JOBS_ROOT, id, 'meta.json'), 'utf8'));
    } catch (err) {
      if (err instanceof SyntaxError || err.code === 'ENOENT') continue;
      throw err;
    }
    if (validJobMeta(meta, id) && (opts.all || jobOwner(meta) === root)) {
      jobs.push({ ...startupState(meta), jobId: id });
    }
  }
  return jobs;
}

async function pruneJobs(opts) {
  const days = Number(opts.olderThan ?? 30);
  if (!Number.isSafeInteger(days) || days < 1) throw new Error('--older-than 需要正整数天数');
  const cutoff = Date.now() - days * 86400000;
  const eligible = (job) => TERMINAL_STATUSES.has(job?.status) && Date.parse(job.finishedAt) <= cutoff;
  const jobs = await listJobMetadata({ ...opts, all: false });
  const selected = [];
  for (const job of jobs.filter(eligible)) {
    const dir = resolveJobDir(job.jobId);
    if (opts.apply) {
      const current = readMetaSafe(path.join(dir, 'meta.json'));
      if (!validJobMeta(current, job.jobId) || !eligible(startupState(current)) || jobOwner(current) !== jobOwner(job)) continue;
      await fs.promises.rm(dir, { recursive: true, force: true });
    }
    selected.push(job.jobId);
  }
  console.log(JSON.stringify({ applied: Boolean(opts.apply), olderThanDays: days, jobs: selected }, null, 2));
}

function newestFirst(field) {
  return (a, b) => {
    const timeA = Date.parse(a[field] || a.createdAt) || 0;
    const timeB = Date.parse(b[field] || b.createdAt) || 0;
    return timeB - timeA || b.jobId.localeCompare(a.jobId);
  };
}

async function showStatus(jobId, opts) {
  if (!jobId && !fs.existsSync(JOBS_ROOT)) {
    console.log('暂无后台任务记录。');
    return;
  }
  if (!jobId) {
    const recent = (await listJobMetadata(opts, 10)).sort(newestFirst('createdAt')).slice(0, 10);
    const list = recent.map((m) => ({
      jobId: m.jobId,
      command: m.command,
      scope: m.scope,
      sandbox: m.sandbox,
      status: m.status,
      threadId: m.threadId,
      createdAt: m.createdAt,
      finishedAt: m.finishedAt,
      durationMs: m.durationMs,
      ...(m.stale || detectStaleWorkerInfo(m) ? { stale: true, workerAlive: false } : {}),
    }));
    console.log(JSON.stringify(list, null, 2));
    return;
  }

  const jobDir = resolveJobDir(jobId);
  const metaPath = path.join(jobDir, 'meta.json');
  const meta = startupState(requestedJob(metaPath, jobId, opts));
  const eventsPath = path.join(jobDir, 'events.jsonl');
  const tail = readLastLines(eventsPath, 10);
  const staleInfo = detectStaleWorkerInfo(meta);
  console.log(JSON.stringify({ ...meta, ...(staleInfo || {}), recentEvents: tail }, null, 2));
}

function readCompletedOutput(meta, dir) {
  const rawPath = path.join(dir, 'output.md');
  const renderedPath = path.join(dir, 'rendered.md');
  const raw = fs.existsSync(rawPath) ? fs.readFileSync(rawPath, 'utf8').trim() : '';
  if (meta.schemaFile || meta.command === 'review' || meta.command === 'adversarial-review') {
    const review = readReviewOutput(raw, meta.rawJson);
    if (!review.valid) return { error: `输出不符合 review schema（${review.reason}）`, raw };
    return { output: review.output };
  }
  const rendered = fs.existsSync(renderedPath) ? fs.readFileSync(renderedPath, 'utf8').trim() : '';
  return { output: rendered || raw || EMPTY_RESCUE_OUTPUT };
}

async function showResult(jobId, opts) {
  if (!jobId) {
    const completed = (await listJobMetadata({ cd: opts.cd, all: false })).filter((job) => job.status === 'completed');
    for (const job of completed.sort(newestFirst('finishedAt'))) {
      try {
        const result = readCompletedOutput(job, resolveJobDir(job.jobId));
        if (result.error) throw new Error(result.error);
        console.log(result.output);
        return;
      } catch (err) {
        console.error(`跳过无效的历史结果 ${job.jobId}: ${err.message}`);
      }
    }
    console.error('当前仓库暂无可用的已完成任务结果。');
    process.exitCode = 1;
    return;
  }
  const jobDir = resolveJobDir(jobId);
  const metaPath = path.join(jobDir, 'meta.json');
  const meta = startupState(requestedJob(metaPath, jobId, opts));
  const renderedPath = path.join(jobDir, 'rendered.md');
  const outputPath = path.join(jobDir, 'output.md');
  const eventsPath = path.join(jobDir, 'events.jsonl');

  if (meta.status === 'completed') {
    const result = readCompletedOutput(meta, jobDir);
    if (result.error) {
      console.error(`错误: ${result.error}`);
      if (result.raw) console.error(result.raw);
      process.exitCode = 1;
    } else {
      console.log(result.output);
    }
    return;
  }

  const rawOut = fs.existsSync(outputPath) ? fs.readFileSync(outputPath, 'utf8').trim() : '';
  const bestOut = rawOut || (fs.statSync(renderedPath, { throwIfNoEntry: false })?.isFile()
    ? fs.readFileSync(renderedPath, 'utf8').trim() : '');

  if (meta.status === 'failed') {
    console.error(
      `任务执行失败 (status=failed, exitCode=${meta.exitCode ?? 1})${meta.error ? `：${meta.error}` : ''}`,
    );
    if (bestOut) {
      console.error('\n--- 残留诊断输出（任务未成功完成）---\n' + bestOut);
    }
    const recentLog = readLastLines(eventsPath, 20);
    if (recentLog) {
      console.error('\n--- 最近事件/日志 ---\n' + recentLog);
    }
    process.exitCode = typeof meta.exitCode === 'number' && meta.exitCode > 0 ? meta.exitCode : 1;
    return;
  }

  if (meta.status === 'cancelled') {
    console.error(`任务已取消 (status=cancelled)${meta.error ? `：${meta.error}` : ''}`);
    if (bestOut) {
      console.error('\n--- 取消前残留诊断输出 ---\n' + bestOut);
    }
    process.exitCode = 130;
    return;
  }

  if (detectStaleWorkerInfo(meta)) {
    console.error('后台 worker 已退出，未能保存任务终态。');
    const log = readLastLines(eventsPath, 20);
    if (log) console.error(log);
    process.exitCode = 1;
    return;
  }
  console.log(`任务尚未完成，当前状态: ${meta.status}`);
  const recentLog = readLastLines(eventsPath, 20);
  if (recentLog) {
    console.log('\n--- 最近事件/日志 ---\n' + recentLog);
  }
  process.exitCode = 2;
}

function signalVerifiedWorker(workerPid, jobId) {
  if (!workerPid) return 'none';
  const check = isMatchingWorkerProcess(workerPid, jobId);
  if (!check.verifiable) return 'unverifiable';
  if (!check.match) return 'stale';
  if (process.platform === 'win32') {
    // Windows 上 SIGTERM 为硬杀；先保留给 worker 通过 cancel.requested 优雅清理子进程树
    return 'marker-wait';
  }
  try {
    process.kill(workerPid, 'SIGTERM');
    return 'sent';
  } catch (err) {
    if (err && err.code === 'ESRCH') return 'stale';
    return 'error';
  }
}

function reportCancelOutcome(meta) {
  if (meta.cleanupError || meta.status === 'failed') {
    console.error(`任务 ${meta.jobId} 失败: ${meta.cleanupError || meta.error || '任务执行失败'}`);
    process.exitCode = 1;
  } else if (meta.status === 'cancelled') {
    console.log(`已取消任务: ${meta.jobId}`);
  } else {
    console.log(`任务 ${meta.jobId} 在取消生效前已结束 (${meta.status})。`);
  }
}

async function cancelJob(jobId, opts) {
  if (!jobId) {
    console.error('请提供 jobId: node codex-companion.mjs cancel <jobId>');
    process.exit(1);
  }
  const jobDir = resolveJobDir(jobId);
  const metaPath = path.join(jobDir, 'meta.json');
  const initial = requestedJob(metaPath, jobId, opts);
  let meta = startupState(initial);
  const cancelMarkerPath = path.join(jobDir, 'cancel.requested');
  if (meta !== initial) {
    // 先阻止迟到的 worker，再复读，避免覆盖已登记 PID 的运行状态。
    writePrivateFile(cancelMarkerPath, new Date().toISOString());
    const current = readMetaSafe(metaPath);
    if (!validJobMeta(current, jobId)) throw new Error(`无法解析任务元数据: ${jobId}`);
    meta = startupState(current);
    if (current.status === 'starting' && meta.status === 'failed') {
      writeMetaAtomic(metaPath, meta);
      if (meta.reviewSnapshot) fs.rmSync(path.join(jobDir, 'source'), { recursive: true, force: true });
    }
  }

  // 终态任务禁止再次发信号或篡改状态
  if (TERMINAL_STATUSES.has(meta.status)) {
    reportCancelOutcome(meta);
    return;
  }

  writePrivateFile(cancelMarkerPath, `${new Date().toISOString()}\n`);

  let signalledWorkerPid = null;
  let workerState = 'unknown';
  if (meta.workerPid) {
    workerState = signalVerifiedWorker(meta.workerPid, jobId);
    if (workerState === 'sent' || workerState === 'marker-wait') signalledWorkerPid = meta.workerPid;
  }

  const deadline = Date.now() + CANCEL_WAIT_TIMEOUT_MS;
  while (Date.now() < deadline) {
    const latest = startupState(readMetaSafe(metaPath));
    if (latest && TERMINAL_STATUSES.has(latest.status)) {
      reportCancelOutcome(latest);
      return;
    }

    if (latest?.workerPid && latest.workerPid !== signalledWorkerPid && workerState !== 'stale') {
      workerState = signalVerifiedWorker(latest.workerPid, jobId);
      if (workerState === 'sent' || workerState === 'marker-wait') signalledWorkerPid = latest.workerPid;
    } else if (signalledWorkerPid) {
      const check = isMatchingWorkerProcess(signalledWorkerPid, jobId);
      if (check.verifiable && !check.match) {
        workerState = 'stale';
      }
    }

    if (workerState === 'stale') {
      const finalCheck = readMetaSafe(metaPath);
      if (finalCheck && TERMINAL_STATUSES.has(finalCheck.status)) {
        reportCancelOutcome(finalCheck);
        return;
      }

      // worker 已异常退出或 PID 被复用：必须核验原 Codex 子进程状态，不得盲目报 cancelled 或杀无关 PID
      if (finalCheck?.pid) {
        const childCheck = isMatchingCodexProcess(finalCheck.pid, jobDir);
        if (!childCheck.verifiable) {
          console.error(`错误: worker 已退出，但无法核验 Codex 子进程 (PID=${finalCheck.pid}) 状态，当前状态未知。`);
          process.exitCode = 1;
          return;
        }
        if (process.platform !== 'win32') {
          try {
            if (childCheck.match) {
              signalProcessGroup(finalCheck.pid, 'SIGTERM');
              const deadline = Date.now() + FORCE_KILL_DELAY_MS;
              while (signalProcessGroup(finalCheck.pid, 0) && Date.now() < deadline) await sleep(50);
              await finishProcessGroup(finalCheck.pid);
            } else if (signalProcessGroup(finalCheck.pid, 0)) {
              throw new Error('原组长身份无法核验，进程组仍存在');
            }
          } catch (err) {
            console.error(`错误: 未能确认任务进程组 ${finalCheck.pid} 已退出：${err.message}`);
            process.exitCode = 1;
            return;
          }
        } else if (childCheck.match) {
          killProcessTree(finalCheck.pid, 'SIGTERM');
          const childDeadline = Date.now() + FORCE_KILL_DELAY_MS;
          let childExited = false;
          while (Date.now() < childDeadline) {
            const recheck = isMatchingCodexProcess(finalCheck.pid, jobDir);
            if (recheck.verifiable && !recheck.match) {
              childExited = true;
              break;
            }
            await sleep(50);
          }
          if (!childExited) {
            const identity = isMatchingCodexProcess(finalCheck.pid, jobDir);
            if (identity.match) killProcessTree(finalCheck.pid, 'SIGKILL');
            await sleep(200);
            const finalRecheck = isMatchingCodexProcess(finalCheck.pid, jobDir);
            if (finalRecheck.verifiable && !finalRecheck.match) {
              childExited = true;
            }
          }
          if (!childExited) {
            console.error(
              `错误: worker 已异常退出，但关联 Codex 子进程 (PID=${finalCheck.pid}) 仍在运行，未能确认取消。`,
            );
            process.exitCode = 1;
            return;
          }
        }
        if (finalCheck.reviewSnapshot) fs.rmSync(path.join(jobDir, 'source'), { recursive: true, force: true });
        finalCheck.status = 'cancelled';
        finalCheck.error = finalCheck.error || 'worker 已异常退出；已确认子进程结束';
        finalCheck.finishedAt = new Date().toISOString();
        writeMetaAtomic(metaPath, finalCheck);
        console.log(`已取消任务: ${jobId}`);
        return;
      }

      console.error(`错误: worker 已异常退出且未记录子进程 PID，无法确认 Codex 子进程状态（任务状态未知）。`);
      process.exitCode = 1;
      return;
    }

    if (workerState === 'unverifiable') {
      // 即使无法通过 ps 核验 PID 身份，也不盲目发信号；继续短暂等待存活 worker 通过 cancel.requested 轮询自主退出
      await sleep(50);
      continue;
    }

    await sleep(50);
  }

  if (workerState === 'unverifiable') {
    console.error(`错误: 无法核验 worker 进程身份 (PID=${meta.workerPid})，已写入取消标记但在超时前未收到退出确认，任务状态未知。`);
    process.exitCode = 1;
    return;
  }

  console.error(`已向任务 ${jobId} 发送取消请求，但在超时前未能确认子进程退出，请稍后使用 status 复查。`);
  process.exitCode = 1;
}

// ---------- 主入口 ----------

const { command, opts } = parseArgs(process.argv.slice(2));

async function main() {
  if (['status', 'result', 'cancel', 'prune'].includes(command)) assertValidDirectory(opts.cd);
  switch (command) {
    case 'setup':
      await runSetup(opts);
      break;
    case 'review':
    case 'adversarial-review':
    case 'rescue': {
      const spec = await prepareRunSpec(command, opts);
      if (opts.background) {
        await startBackground(spec);
      } else {
        await runForeground(spec);
      }
      break;
    }
    case '_worker':
      runWorker(opts.positional[0]);
      break;
    case 'status':
      await showStatus(opts.positional[0], opts);
      break;
    case 'result':
      await showResult(opts.positional[0], opts);
      break;
    case 'cancel':
      await cancelJob(opts.positional[0], opts);
      break;
    case 'prune':
      await pruneJobs(opts);
      break;
    default:
      printHelp();
      break;
  }
}

try {
  await main();
} catch (err) {
  console.error(`错误: ${err.message}`);
  process.exitCode = 1;
}
