import fs from 'node:fs';
import path from 'node:path';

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
