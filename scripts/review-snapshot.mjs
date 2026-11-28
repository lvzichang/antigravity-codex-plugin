import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { isWithin } from './local-paths.mjs';

// 快照使用自己的 Git 索引；调用方的 GIT_DIR 等变量不能把命令重定向回原仓库。
export function snapshotGitEnv(env) {
  const result = { ...env };
  for (const name of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR',
    'GIT_OBJECT_DIRECTORY', 'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_PREFIX']) delete result[name];
  return result;
}

function git(cwd, args, env, optional = false) {
  const run = spawnSync('git', ['-c', 'core.hooksPath=/dev/null', ...args], { cwd, env, encoding: 'utf8', windowsHide: true });
  if (run.error) throw run.error;
  if (run.status === 0) return run.stdout.trim();
  if (optional && run.status === 1) return '';
  throw new Error(run.stderr.trim() || 'git ' + args[0] + ' 执行失败');
}

async function* visiblePaths(root, env) {
  const child = spawn('git', ['ls-files', '--cached', '--others', '--exclude-standard', '--deduplicate', '-z'],
    { cwd: root, env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  let errorText = '';
  child.stderr.setEncoding('utf8').on('data', (part) => { errorText = (errorText + part).slice(-8192); });
  const closed = new Promise((resolve) => {
    child.once('error', (err) => resolve(err));
    child.once('close', (code) => resolve(code === 0 ? null : new Error(errorText || '无法枚举工作区文件')));
  });
  const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
  let tail = Buffer.alloc(0);
  try {
    for await (const chunk of child.stdout) {
      const data = tail.length ? Buffer.concat([tail, chunk]) : chunk;
      let start = 0;
      for (let end; (end = data.indexOf(0, start)) !== -1; start = end + 1) {
        yield decoder.decode(data.subarray(start, end)).replace(/\/$/, '');
      }
      tail = data.subarray(start);
    }
    const err = await closed;
    if (err) throw err;
    if (tail.length) throw new Error('Git 文件清单不完整');
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await closed;
  }
}

// 只有在工作树内解析且没有中途回退的 POSIX 相对链接才保留为链接。
// 其余按 Git 的 core.symlinks=false 约定存储原始目标字节，不读取目标文件。
function canKeepLink(source, from, bytes) {
  if (process.platform === 'win32') return false;
  const target = bytes.toString('utf8');
  const relative = target.replace(/^(?:\.\/)+/, '');
  return Buffer.from(target).equals(bytes) && !path.isAbsolute(target) &&
    path.normalize(relative) === relative && !relative.split('/').some((part) => part.toLowerCase() === '.git') &&
    isWithin(source, path.resolve(path.dirname(from), target));
}

export async function copyReviewTree(source, dest, excluded = [], sourceEnv = process.env) {
  source = fs.realpathSync(source);
  const env = snapshotGitEnv(process.env);
  const head = git(source, ['rev-parse', '--verify', '--quiet', 'HEAD'], sourceEnv, true);
  const sourceIndex = git(source, ['rev-parse', '--path-format=absolute', '--git-path', 'index'], sourceEnv);
  const cloneFrom = sourceEnv.GIT_DIR ? git(source, ['rev-parse', '--absolute-git-dir'], sourceEnv) : source;
  git(source, ['clone', '--quiet', '--no-checkout', '--', cloneFrom, dest], env);
  if (head) git(dest, ['update-ref', '--no-deref', 'HEAD', head], env);
  const destGit = path.join(dest, '.git');
  if (fs.existsSync(sourceIndex)) {
    const shared = git(source, ['rev-parse', '--path-format=absolute', '--shared-index-path'], sourceEnv);
    if (shared) fs.copyFileSync(shared, path.join(destGit, path.basename(shared)));
    fs.copyFileSync(sourceIndex, path.join(destGit, 'index'));
    git(dest, ['update-index', '--no-split-index', '--no-fsmonitor', '--no-untracked-cache'], env);
  }
  // 本地 clone 默认对 Git 对象使用硬链接。去掉指向原工作区的远端。
  git(dest, ['remote', 'remove', 'origin'], env);
  // 源仓库的本地排除规则和稀疏检出规则同样影响 git status。
  for (const infoFile of ['exclude', 'sparse-checkout']) {
    const file = git(source, ['rev-parse', '--path-format=absolute', '--git-path', 'info/' + infoFile], sourceEnv);
    if (fs.existsSync(file)) fs.copyFileSync(file, path.join(destGit, 'info', infoFile));
  }
  for (const key of ['core.sparseCheckout', 'core.sparseCheckoutCone', 'core.fileMode', 'core.autocrlf', 'core.eol',
    'core.symlinks', 'core.ignoreCase']) {
    const value = git(source, ['config', '--get', key], sourceEnv, true);
    if (value) git(dest, ['config', key, value], env);
  }

  const dirs = new Set([source]);
  function prepareParent(parent) {
    if (dirs.has(parent)) return true;
    if (!prepareParent(path.dirname(parent))) return false;
    if (!fs.lstatSync(parent, { throwIfNoEntry: false })?.isDirectory()) return false;
    fs.mkdirSync(path.join(dest, path.relative(source, parent)), { recursive: true, mode: 0o700 });
    dirs.add(parent);
    return true;
  }
  let hasTextLinks = false;
  for await (const name of visiblePaths(source, sourceEnv)) {
    if (!name || path.isAbsolute(name) || name.split('/').some((p) => p === '..' || p.toLowerCase() === '.git')) {
      throw new Error('Git 返回了无效的工作区路径');
    }
    const from = path.join(source, name);
    if (excluded.some((p) => from === p || from.startsWith(p + path.sep))) continue;
    if (!prepareParent(path.dirname(from))) continue;
    const to = path.join(dest, name);
    const stat = fs.lstatSync(from, { throwIfNoEntry: false });
    if (!stat) continue; // 已删除的暂存或工作区文件
    if (stat.isSymbolicLink()) {
      const target = fs.readlinkSync(from, { encoding: 'buffer' });
      if (canKeepLink(source, from, target)) {
        fs.symlinkSync(target, to);
      } else {
        fs.writeFileSync(to, target, { flag: 'wx', mode: 0o600 });
        hasTextLinks = true;
      }
    } else if (stat.isFile()) {
      fs.copyFileSync(from, to, fs.constants.COPYFILE_FICLONE);
    } else if (stat.isDirectory() && fs.existsSync(path.join(from, '.git'))) {
      if (!fs.existsSync(path.join(to, '.git'))) await copyReviewTree(from, to, excluded, env);
    }
  }
  if (hasTextLinks) git(dest, ['config', 'core.symlinks', 'false'], env);
}
