import fs from 'node:fs';
import path from 'node:path';

// path.relative 按当前平台处理分隔符、盘符和大小写。
export function isWithin(root, candidate) {
  const relative = path.relative(root, candidate);
  return relative === '' || (!path.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..' + path.sep));
}

// CODEX_HOME 可能尚未创建，先解析最近的现有父目录；悬空链接或无访问权限时停止。
export function canonicalLocation(location) {
  try {
    return fs.realpathSync.native(location);
  } catch (err) {
    const parent = path.dirname(location);
    if (err.code !== 'ENOENT' || parent === location || fs.lstatSync(location, { throwIfNoEntry: false })) throw err;
    return path.join(canonicalLocation(parent), path.basename(location));
  }
}
