// 验证安装到用户配置的真实插件，避免从源码目录读取时掩盖打包缺失。
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const expected = [
  'codex-adversarial-review', 'codex-cancel', 'codex-rescue', 'codex-result',
  'codex-review', 'codex-setup', 'codex-status',
];
const project = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-install-check-'));
try {
  const run = (command, args) => execFileSync(command, args, {
    cwd: project, encoding: 'utf8', timeout: 30000, windowsHide: true,
  });
  const plugins = JSON.parse(run(process.env.AGY_BIN || 'agy', ['plugin', 'list', '--json']));
  const matches = plugins.filter((plugin) => plugin.name === 'codex-companion');
  assert.equal(matches.length, 1, '宿主应发现一个 codex-companion 安装实例');
  const [plugin] = matches;
  assert.equal(plugin.enabled, true, '插件应已启用');
  assert.deepEqual([...plugin.skills].sort(), expected, '宿主应发现全部七个命令');
  const installed = fs.realpathSync(plugin.path);
  const entry = path.join(installed, 'scripts', 'codex-companion.mjs');
  run('git', ['init', '-q']);
  fs.writeFileSync(path.join(project, 'example.txt'), 'smoke\n');
  const { repository } = JSON.parse(run(process.execPath, [entry, 'setup', '--git-only']));
  assert.equal(fs.realpathSync(repository.root), fs.realpathSync(project));
  assert.equal(repository.changedFileCount, 1);
  console.log('Installed:', installed);
  console.log('Commands:', expected.map((skill) => '/' + skill).join(' '));
  console.log('Cross-project Git preflight passed.');
} finally {
  fs.rmSync(project, { recursive: true, force: true });
}
