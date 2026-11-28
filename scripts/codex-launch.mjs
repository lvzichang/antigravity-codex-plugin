import fs from 'node:fs';
import path from 'node:path';
import { isWithin } from './local-paths.mjs';

// 仅检查明确的安装路径。Windows 的当前目录不参与自动发现。
export function findWindowsCodex(env, repoRoot) {
  // Windows 临时目录可能使用 8.3 短名称，候选文件和仓库根必须按同一规则展开。
  const realRoot = fs.realpathSync.native(repoRoot);
  function trustedFile(file) {
    if (!path.isAbsolute(file) || isWithin(repoRoot, file)) return '';
    if (!fs.statSync(file, { throwIfNoEntry: false })?.isFile()) return '';
    if (isWithin(realRoot, fs.realpathSync.native(path.dirname(file)))) return '';
    const real = fs.realpathSync.native(file);
    return isWithin(realRoot, real) ? '' : real;
  }
  function resolveEntry(file) {
    const candidate = trustedFile(file);
    if (!candidate) return '';
    try {
      const spec = buildCodexSpawnSpec(candidate, [], 'win32');
      return trustedFile(spec.args.length ? spec.args[0] : spec.command);
    } catch (err) {
      if (err.code === 'UNSUPPORTED_CODEX_BIN') return '';
      throw err;
    }
  }
  function fullyQualified(file) {
    return path.isAbsolute(file) && (process.platform !== 'win32' || path.parse(file).root.length > 1);
  }
  if (env.CODEX_BIN) return fullyQualified(env.CODEX_BIN) ? resolveEntry(env.CODEX_BIN) : '';
  for (const raw of env.PATH.split(path.delimiter)) {
    const dir = raw.replace(/^"(.*)"$/, '$1');
    if (!fullyQualified(dir) || isWithin(repoRoot, dir)) continue;
    for (const name of ['codex.exe', 'codex.cmd', 'codex.bat', 'codex.ps1']) {
      const entry = resolveEntry(path.join(dir, name));
      if (entry) return entry;
    }
  }
  return '';
}

// Windows 只启动原生程序或已知的 JS 入口，参数始终通过 argv 传递。
export function buildCodexSpawnSpec(codexBin, args, platform = process.platform) {
  if (platform !== 'win32') return { command: codexBin, args };
  let target = codexBin;
  if (/\.(cmd|bat|ps1)$/i.test(target)) {
    const dir = path.dirname(target);
    const entry = path.join('@openai', 'codex', 'bin', 'codex.js');
    target = [path.join(dir, 'codex.exe'), path.join(dir, 'node_modules', entry), path.join(dir, '..', entry)]
      .find((file) => fs.statSync(file, { throwIfNoEntry: false })?.isFile()) || '';
  }
  if (/\.[cm]?js$/i.test(target)) return { command: process.execPath, args: [target, ...args] };
  if (/\.exe$/i.test(target)) return { command: target, args };
  throw Object.assign(new Error('无法识别 Windows Codex 入口，请将 CODEX_BIN 指向实际的 .exe 或 .js 文件'), {
    code: 'UNSUPPORTED_CODEX_BIN',
  });
}

export function taskkillArgs(pid, signal) {
  const args = ['/PID', String(pid), '/T'];
  if (signal === 'SIGKILL') args.push('/F');
  return args;
}
