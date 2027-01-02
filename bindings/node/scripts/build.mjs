import { execFileSync } from 'node:child_process';
import { copyFileSync } from 'node:fs';
import { join } from 'node:path';

const { target_directory } = JSON.parse(
  execFileSync('cargo', ['metadata', '--locked', '--format-version=1', '--no-deps'], { encoding: 'utf8' }),
);
execFileSync('cargo', ['build', '--locked', '--release'], { stdio: 'inherit' });
const library = process.platform === 'win32' ? 'lore_node.dll'
  : process.platform === 'darwin' ? 'liblore_node.dylib' : 'liblore_node.so';
copyFileSync(join(target_directory, 'release', library), 'dist/lore.node');
copyFileSync('../../LICENSE', 'dist/LICENSE');
