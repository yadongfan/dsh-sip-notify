// 客户端构建：按 src/client/manifest.json 的依赖顺序，把按功能目录组织的
// 源码片段拼接为运行时唯一允许加载的 client.js（单文件 UMD 工厂）。
//
// 为什么不用打包器：DSH 客户端模块加载器直接加载 client.js 源码，项目本身
// 也没有构建链；这里只需要确定性的文本拼接，零依赖、可审计。片段共享同一
// 工厂作用域，顺序即依赖顺序，因此由清单显式声明顺序，而不是把顺序写进
// 文件名前缀。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const sourceDir = path.join(root, 'src', 'client');
const output = path.join(root, 'client.js');
const checkOnly = process.argv.includes('--check');

const manifestPath = path.join(sourceDir, 'manifest.json');
const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
if (!Array.isArray(manifest) || manifest.length === 0 || !manifest.every((name) => typeof name === 'string')) {
  throw new Error('src/client/manifest.json 必须是非空的片段路径数组。');
}
const parts = manifest.map((name) => {
  const normalized = name.replace(/\\/g, '/');
  const absolute = path.resolve(sourceDir, normalized);
  const relative = path.relative(sourceDir, absolute).split(path.sep).join('/');
  if (relative.startsWith('..') || path.isAbsolute(relative) || !relative.endsWith('.js')) {
    throw new Error(`src/client/manifest.json 中的片段路径无效：${name}`);
  }
  if (!fs.existsSync(absolute)) {
    throw new Error(`src/client/manifest.json 指向不存在的片段：${name}`);
  }
  return relative;
});
if (new Set(parts).size !== parts.length) {
  throw new Error('src/client/manifest.json 存在重复片段。');
}

function collectFragments(directory) {
  const result = [];
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    const fullPath = path.join(directory, entry.name);
    if (entry.isDirectory()) result.push(...collectFragments(fullPath));
    else if (entry.isFile() && entry.name.endsWith('.js')) {
      result.push(path.relative(sourceDir, fullPath).split(path.sep).join('/'));
    }
  }
  return result;
}

const unlisted = collectFragments(sourceDir).filter((name) => !parts.includes(name));
if (unlisted.length > 0) {
  throw new Error(`以下客户端片段未登记到 src/client/manifest.json：${unlisted.join(', ')}`);
}

const banner = [
  '// 由 scripts/build-client.mjs 从 src/client/ 按 manifest.json 生成；不要直接修改本文件。',
  '// 修改客户端请改 src/client/ 下对应模块，然后运行 npm run build:client。',
  '',
].join('\n');

const body = parts.map((name) => {
  const text = fs.readFileSync(path.join(sourceDir, name), 'utf8').replace(/\r\n/g, '\n').trimEnd();
  return `// ── src/client/${name} ──\n${text}`;
}).join('\n\n');
const next = `${banner}${body}\n`;

if (checkOnly) {
  const current = fs.existsSync(output) ? fs.readFileSync(output, 'utf8').replace(/\r\n/g, '\n') : '';
  if (current !== next) {
    console.error('client.js 与 src/client/ 源码不一致，请运行 npm run build:client。');
    process.exit(1);
  }
  console.log(`Client bundle is up to date (${parts.length} parts).`);
} else {
  fs.writeFileSync(output, next, 'utf8');
  console.log(`Built client.js from ${parts.length} parts.`);
}
