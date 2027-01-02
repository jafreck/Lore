import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import test from 'node:test';

test('npm pack installs a working native module and strict TypeScript declarations', t => {
  const cwd = resolve(`.test-consumer-${process.pid}`);
  mkdirSync(cwd);
  t.after(() => rmSync(cwd, { recursive: true }));
  const npm = process.env.npm_execpath;
  const tarball = execFileSync(process.execPath, [
    npm, 'pack', '--ignore-scripts', '--silent', '--pack-destination', cwd,
  ], { encoding: 'utf8' }).trim();
  writeFileSync(join(cwd, 'package.json'), '{"name":"consumer","type":"module","private":true}');
  copyFileSync('test/consumer.ts', join(cwd, 'consumer.ts'));
  const run = (...args) => execFileSync(process.execPath, args, { cwd, stdio: 'inherit' });
  run(npm, 'install', '--offline', '--ignore-scripts', '--no-fund', '--no-audit', `./${tarball}`);
  run(resolve('node_modules/typescript/bin/tsc'), '--ignoreConfig', '--strict',
    '--target', 'es2023', '--module', 'nodenext', '--types', 'node', 'consumer.ts');
  run('consumer.js', resolve('../../tests/fixtures/golden/ts-demo'));
});
