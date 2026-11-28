#!/usr/bin/env node
// 仅模拟 CLI 协议；取消用例使用真实的本地子进程。
const fs = require('node:fs');
const { spawn } = require('node:child_process');

if (process.env.TEST_PROBES && ['--version', 'login'].includes(process.argv[2])) {
  fs.appendFileSync(process.env.TEST_PROBES, process.argv[2] + '\n');
}
if (process.argv[2] === 'login' && process.env.TEST_LOGIN) {
  if (process.env.TEST_LOGIN === 'timeout') setTimeout(() => {}, 30000);
  else {
    console.error(process.env.TEST_LOGIN);
    process.exitCode = 1;
  }
} else if (process.argv[2] === 'hold-pipe') {
  process.on('SIGTERM', () => {});
  fs.writeFileSync(process.env.TEST_READY_FILE, String(process.pid));
  setTimeout(() => {}, 12000);
} else if (process.argv[2] === '--version' && process.env.TEST_BAD_VERSION) {
  console.error('version probe failed');
  process.exitCode = 2;
} else if (process.argv[2] === '--version' || process.argv[2] === 'login') {
  console.log('test CLI');
} else {
  let prompt = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (chunk) => { prompt += chunk; });
  process.stdin.on('end', () => {
    const args = process.argv.slice(2);
    fs.writeFileSync(process.env.TEST_CALL_FILE, JSON.stringify({ args, prompt, cwd: process.cwd() }));
    if (process.env.TEST_SNAPSHOT_GATE) {
      const deadline = Date.now() + 8000;
      while (!fs.existsSync(process.env.TEST_SNAPSHOT_GATE)) {
        if (Date.now() >= deadline) throw new Error('快照验证超时');
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
      }
      const git = (...args) => require('node:child_process').execFileSync('git', args, { encoding: 'utf8' });
      const summary = JSON.stringify({
        status: git('status', '--porcelain=v1', '--untracked-files=all'),
        staged: git('diff', '--cached'), unstaged: git('diff'),
        untracked: fs.readFileSync('new file.txt', 'utf8'),
        ignored: fs.existsSync('ignored.txt'),
      });
      fs.writeFileSync(args[args.indexOf('--output-last-message') + 1],
        JSON.stringify({ verdict: 'approve', summary, findings: [], next_steps: [] }));
      return;
    }
    if (process.env.TEST_STOP_READY) {
      // 模拟收到中断后自行返回成功的 CLI。
      process.on('SIGINT', () => process.exit(0));
      fs.writeFileSync(process.env.TEST_STOP_READY, 'ready');
      setTimeout(() => {}, 12000);
      return;
    }
    if (process.env.TEST_READY_FILE) {
      spawn(process.execPath, [__filename, 'hold-pipe'], { stdio: ['ignore', 'inherit', 'inherit'] });
      return;
    }
    console.log(JSON.stringify({ type: 'thread.started', thread_id: '00000000-0000-4000-8000-000000000001' }));
    if (process.env.TEST_LARGE_LOG) {
      const line = 'event '.padEnd(1023, 'x') + '\n';
      process.stdout.write(line.repeat(9 * 1024) + '最后一条事件\n');
    }
    const output = process.env.TEST_OUTPUT;
    if (output) fs.writeFileSync(args[args.indexOf('--output-last-message') + 1], output);
  });
}
