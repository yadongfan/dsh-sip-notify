// 对仓库内所有 JavaScript 源文件运行 `node --check`。
// 不依赖 shell 通配符，Windows / macOS / Linux 行为一致。
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SKIPPED_DIRECTORIES = new Set([
  '.git',
  '.npm-cache',
  '.pip-cache',
  '.research',
  'node_modules',
  'secrets',
]);
const SOURCE_EXTENSIONS = ['.js', '.mjs'];

function collect(directory, files) {
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    if (entry.name.startsWith('.tmp-')) {
      continue;
    }
    const fullPath = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      if (!SKIPPED_DIRECTORIES.has(entry.name)) {
        collect(fullPath, files);
      }
      continue;
    }
    if (entry.isFile() && SOURCE_EXTENSIONS.some((extension) => entry.name.endsWith(extension))) {
      files.push(fullPath);
    }
  }
}

const files = [];
collect(ROOT, files);
files.sort();

let failed = 0;
for (const file of files) {
  const result = spawnSync(process.execPath, ['--check', file], { stdio: 'inherit' });
  if (result.error) {
    console.error(`Syntax check could not start for ${path.relative(ROOT, file)}: ${result.error.message}`);
    failed += 1;
  } else if (result.status !== 0) {
    failed += 1;
  }
}

if (failed > 0) {
  console.error(`Syntax check failed for ${failed} of ${files.length} files.`);
  process.exit(1);
}
console.log(`Syntax check passed for ${files.length} files.`);
