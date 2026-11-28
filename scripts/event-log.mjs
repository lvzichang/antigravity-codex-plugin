import fs from 'node:fs';

// 每个任务最多保留两个分段。同步写入让管道自然背压，避免磁盘慢时无限排队。
export function eventLogWriter(file, limit = 4 * 1024 * 1024) {
  let size = fs.statSync(file, { throwIfNoEntry: false })?.size ?? 0;
  return (data) => {
    const bytes = Buffer.isBuffer(data) ? data : Buffer.from(data);
    let offset = 0;
    while (offset < bytes.length) {
      if (size >= limit) {
        fs.renameSync(file, file + '.1');
        size = 0;
      }
      const count = Math.min(bytes.length - offset, limit - size);
      fs.appendFileSync(file, bytes.subarray(offset, offset + count), { mode: 0o600 });
      size += count;
      offset += count;
    }
  };
}
