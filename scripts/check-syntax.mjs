// 仓库级 JavaScript 语法检查脚本：递归收集 `.js` / `.mjs`，逐个用
// `node --check`（仅解析，不执行）校验语法。
//
// 输入/输出与边界：不接收命令行参数，从脚本所在目录定位仓库根 ROOT，扫描得到的
// 绝对路径排序后顺序调用子进程；子进程 stdio 继承，spawn 失败或任一文件非零退出
// 都累计失败数，最终只要有失败就 process.exit(1)，否则打印通过的文件总数。
// 只做语法检查，不替代 lint/类型检查，也不运行测试、不访问网络、不修改文件。
//
// 排除规则：跳过 .git/缓存/依赖/secrets 等目录，以及任意层级以 `.tmp-` 开头的
// 目录或文件，避免检查临时产物、本地凭据或缓存；只收集普通文件（isFile），
// 不跟随目录/文件符号链接。ROOT 基于 import.meta.url 计算，因此可在任意工作
// 目录或不同 shell 下运行，不依赖通配符展开。
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// 以脚本自身位置定位仓库根，避免依赖调用方当前工作目录或 shell 通配符。
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
// 不进入版本库元数据、本地缓存、依赖目录与 secrets/（含凭据）；任意层级遇到这些目录名都跳过。
const SKIPPED_DIRECTORIES = new Set([
  '.git',
  '.npm-cache',
  '.pip-cache',
  '.research',
  'node_modules',
  'secrets',
]);
// 只检查运行时/脚本 JS 源文件；不把 JSON、Markdown 等交给 node --check。
const SOURCE_EXTENSIONS = ['.js', '.mjs'];
// src/client/ 下的文件是拼接进 client.js 工厂作用域的源码片段，单独解析必然
// 不完整；它们由 `scripts/build-client.mjs --check` 验证拼接结果，再由这里
// 检查生成后的 client.js。
const FRAGMENT_DIRECTORY = path.join(ROOT, 'src', 'client');

/**
 * 递归收集指定目录下所有普通 `.js`/`.mjs` 文件的绝对路径。
 * 原地向 files 追加结果，不排序；跳过 SKIPPED_DIRECTORIES 与 `.tmp-` 前缀项。
 *
 * @param {string} directory 要扫描的绝对目录路径。
 * @param {string[]} files 输出累加数组（原地修改）。
 * @returns {void}
 */
function collect(directory, files) {
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    if (entry.name.startsWith('.tmp-')) {
      // 测试临时目录/文件（test/.tmp-* 等）可能瞬时变化，不参与语法检查。
      continue;
    }
    const fullPath = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      if (!SKIPPED_DIRECTORIES.has(entry.name) && fullPath !== FRAGMENT_DIRECTORY) {
        collect(fullPath, files);
      }
      continue;
    }
    // 只收普通文件且后缀匹配；目录符号链接/文件符号链接的 isFile() 为 false，不跟随。
    if (entry.isFile() && SOURCE_EXTENSIONS.some((extension) => entry.name.endsWith(extension))) {
      files.push(fullPath);
    }
  }
}

// 先收集再排序，保证检查顺序和输出稳定；每个文件只检查一次。
const files = [];
collect(ROOT, files);
files.sort();

// 累计失败数而不是遇到首个失败就停止，便于一次发现全部语法错误文件。
let failed = 0;
for (const file of files) {
  // 用当前 Node 可执行文件启动 node --check，stdio 继承让语法错误直接显示；
  // 不走 shell，Windows / macOS / Linux 行为一致。
  const result = spawnSync(process.execPath, ['--check', file], { stdio: 'inherit' });
  if (result.error) {
    // spawnSync 本身失败（如无法启动子进程）也计为失败并保留错误信息。
    console.error(`Syntax check could not start for ${path.relative(ROOT, file)}: ${result.error.message}`);
    failed += 1;
  } else if (result.status !== 0) {
    // 子进程非零退出说明该文件语法检查失败（错误输出已由继承的 stdio 展示）。
    failed += 1;
  }
}

if (failed > 0) {
  // 有失败时明确退出码 1，便于 npm/CI 阻断；成功时只打印统计并自然退出 0。
  console.error(`Syntax check failed for ${failed} of ${files.length} files.`);
  process.exit(1);
}
console.log(`Syntax check passed for ${files.length} files.`);
