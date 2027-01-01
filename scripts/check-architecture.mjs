// 架构边界检查：用静态 import/export 关系守住目录分层，不执行任何项目代码。
//
// 目录约定：
// - lib/<分类>/<子类>/<文件>.js 固定三层（相对 lib 为三段），不再有散落的顶层文件；
// - app 是唯一允许认识所有具体实现的组合/宿主适配层；
// - core/errors、core/logging 是零业务依赖的底座；core/config 额外允许读取
//   各领域的默认值与校验常量（模板、AI 默认值、小米 TTS 常量）；
// - 传输、媒体、语音、对话、AI、电话之间只允许单向依赖，不能反向引用 app。
// - Web Client 源码放在 src/client/<功能>/ 下，无数字/顺序前缀，由 manifest.json
//   声明拼接顺序；片段不能使用 ESM 或 require('react') 之外的依赖。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const violations = [];

function read(relative) {
  return fs.readFileSync(path.join(root, relative), 'utf8');
}

function listFiles(directory, extensionPattern) {
  const result = [];
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    if (entry.name.startsWith('.tmp-') || entry.name === 'node_modules') continue;
    const fullPath = path.join(directory, entry.name);
    if (entry.isDirectory()) result.push(...listFiles(fullPath, extensionPattern));
    else if (entry.isFile() && extensionPattern.test(entry.name)) result.push(fullPath);
  }
  return result;
}

function importsOf(source) {
  const specifiers = [];
  const pattern = /(?:^|\n)\s*(?:import|export)\s+(?:[^'"]*?\s+from\s+)?['"]([^'"]+)['"]/g;
  let match;
  while ((match = pattern.exec(source)) !== null) specifiers.push(match[1]);
  return specifiers;
}

function groupOf(relativePath) {
  const parts = relativePath.split('/');
  if (parts[0] !== 'lib') return null;
  // 只收集三层路径，结构违规单独由下面的目录校验报告。
  return parts.length === 4 ? `${parts[1]}/${parts[2]}` : null;
}

// 允许的组间依赖；未列出的组默认不允许跨组导入。
const ALLOWED = {
  'app/host': new Set(['*']),
  'app/http': new Set(['*']),
  'core/config': new Set(['ai/reception/defaults.js', 'conversation/dialogue/templates.js', 'speech/providers/xiaomi-tts.js']),
  'core/errors': new Set([]),
  'core/logging': new Set(['core/errors']),
  'speech/providers': new Set(['core/errors', 'telephony/media']),
  'telephony/media': new Set([]),
  'telephony/sip': new Set(['core/config', 'core/errors', 'telephony/media']),
  // 基础 SIP 组件：只允许依赖自身与 core，不能 import speech/、conversation/、ai/。
  'telephony/phone': new Set(['core/config', 'core/errors', 'telephony/media']),
  'conversation/approval': new Set(['core/errors']),
  'conversation/dialogue': new Set(['core/config', 'core/errors', 'speech/providers']),
  'conversation/skills': new Set([]),
  'conversation/tools': new Set(['core/config', 'core/errors', 'speech/providers']),
  'ai/policy': new Set(['core/config']),
  'ai/reception': new Set([
    'core/config', 'core/errors', 'conversation/dialogue', 'speech/providers', 'telephony/media',
    'ai/memory', 'ai/policy', 'telephony/phone',
  ]),
  'ai/memory': new Set(['core/errors', 'ai/reception']),
};

// 客户端分片必须且只能按“功能目录/文件.js”组织，不能带数字排序前缀。
const clientSourceDir = path.join(root, 'src', 'client');
const manifest = JSON.parse(fs.readFileSync(path.join(clientSourceDir, 'manifest.json'), 'utf8'));
if (!Array.isArray(manifest) || manifest.length < 10) {
  violations.push('src/client/manifest.json 缺失或片段数量异常。');
}
const manifestParts = Array.isArray(manifest) ? manifest.map((name) => String(name).replace(/\\/g, '/')) : [];
for (const name of manifestParts) {
  const absolute = path.resolve(clientSourceDir, name);
  const relative = path.relative(clientSourceDir, absolute).split(path.sep).join('/');
  if (relative.startsWith('..') || path.isAbsolute(relative) || !relative.endsWith('.js')) {
    violations.push(`src/client/manifest.json 中的片段路径无效：${name}`);
  }
  if (!/^[a-z0-9-]+\/[a-z0-9-]+\.js$/.test(name)) {
    violations.push(`客户端片段必须是“功能目录/文件.js”两层结构：${name}`);
  }
  if (!fs.existsSync(absolute)) {
    violations.push(`src/client/manifest.json 指向不存在的片段：${name}`);
  }
}
if (new Set(manifestParts).size !== manifestParts.length) {
  violations.push('src/client/manifest.json 存在重复片段。');
}
const clientFiles = listFiles(clientSourceDir, /\.js$/);
const clientRelative = clientFiles.map((file) => path.relative(clientSourceDir, file).split(path.sep).join('/'));
for (const name of clientRelative.sort()) {
  if (!manifestParts.includes(name)) {
    violations.push(`客户端片段未登记到 manifest.json：src/client/${name}`);
  }
  if (/^[0-9]/.test(path.basename(name))) {
    violations.push(`客户端片段文件名不能带数字前缀：src/client/${name}`);
  }
  const source = read(`src/client/${name}`);
  if (/^\s*(?:import|export)\s/m.test(source)) {
    violations.push(`src/client/${name} 不能使用 ESM import/export（客户端产物必须是单文件 UMD）。`);
  }
  if (/require\(\s*['"](?!react['"])/.test(source)) {
    violations.push(`src/client/${name} 只能 require('react')，不能加载 Host 模块或其他依赖。`);
  }
}

// 留空的旧分类目录没有任何源码，仍视为目录结构未清理干净。
function checkEmptyDirectories(directory) {
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.name === 'node_modules' || entry.name.startsWith('.')) continue;
    const fullPath = path.join(directory, entry.name);
    if (fs.readdirSync(fullPath).length === 0) {
      violations.push(`存在空的分类目录：${path.relative(root, fullPath).split(path.sep).join('/')}`);
    } else {
      checkEmptyDirectories(fullPath);
    }
  }
}
checkEmptyDirectories(path.join(root, 'lib'));
checkEmptyDirectories(clientSourceDir);

const libFiles = listFiles(path.join(root, 'lib'), /\.js$/);
for (const absolute of libFiles) {
  const relative = path.relative(root, absolute).split(path.sep).join('/');
  const parts = relative.split('/');
  if (parts.length !== 4) {
    violations.push(`lib 源码必须位于固定三层目录 lib/<分类>/<子类>/<文件>.js：${relative}`);
    continue;
  }
  if (/^[0-9]/.test(parts[3])) {
    violations.push(`lib 源码文件名不能带数字前缀：${relative}`);
  }
  const from = groupOf(relative);
  if (!ALLOWED[from]) {
    violations.push(`未登记的 lib 分类组：${from}（${relative}）`);
    continue;
  }
  for (const specifier of importsOf(fs.readFileSync(absolute, 'utf8'))) {
    if (!specifier.startsWith('.')) continue;
    const target = path.posix.normalize(path.posix.join(path.posix.dirname(relative), specifier));
    if (!fs.existsSync(path.join(root, target))) {
      violations.push(`依赖路径不存在：${relative} -> ${specifier}`);
      continue;
    }
    const targetGroup = groupOf(target);
    if (!targetGroup || targetGroup === from) continue;
    const allowed = ALLOWED[from];
    if (allowed.has('*')) continue;
    // config 规范化只允许读取三类默认值/常量源，因此按具体文件精确匹配；
    // 其它组按“分类/子类”允许（同子类内部依赖天然放行）。
    const permitted = from === 'core/config'
      ? allowed.has(target.replace(/^lib\//, ''))
      : allowed.has(targetGroup);
    if (!permitted) {
      violations.push(`${relative}（${from}）不应依赖 ${target}（${targetGroup}）`);
    }
  }
}

for (const specifier of importsOf(read('index.js'))) {
  if (!/^\.\/lib\/(?:app\/[a-z0-9-]+\/[a-z0-9-]+\.js|core\/config\/config-schema\.js)$/.test(specifier)) {
    violations.push(`index.js 只能导入配置 schema 或 lib/app/<子层>/ 适配层，发现 ${specifier}`);
  }
}

// vendor 是独立的第三方包，不套用 lib 的三层业务分层；但包内每个模块都必须
// 从项目真正的 createRequire 入口可达，避免迁移/升级后遗留不再加载的旧文件。
const vendorDir = path.join(root, 'vendor', 'vexyl-sip');
const vendorFiles = fs.existsSync(vendorDir)
  ? fs.readdirSync(vendorDir).filter((name) => name.endsWith('.js')).sort()
  : [];
const vendorRoots = new Set();
for (const file of [...listFiles(path.join(root, 'lib'), /\.js$/), ...listFiles(path.join(root, 'test'), /\.js$/)]) {
  const source = fs.readFileSync(file, 'utf8');
  for (const match of source.matchAll(/vendor\/vexyl-sip\/([A-Za-z0-9_.-]+\.js)/g)) {
    vendorRoots.add(match[1]);
  }
}
const reachableVendor = new Set();
const pendingVendor = [...vendorRoots].filter((name) => vendorFiles.includes(name));
while (pendingVendor.length > 0) {
  const name = pendingVendor.pop();
  if (reachableVendor.has(name)) continue;
  reachableVendor.add(name);
  const source = read(`vendor/vexyl-sip/${name}`);
  for (const match of source.matchAll(/require\(\s*['"]\.\/([A-Za-z0-9_.-]+(?:\.js)?)['"]\s*\)/g)) {
    const target = match[1].endsWith('.js') ? match[1] : `${match[1]}.js`;
    if (vendorFiles.includes(target)) pendingVendor.push(target);
  }
}
for (const name of vendorFiles) {
  if (!vendorRoots.has(name) && !reachableVendor.has(name)) {
    violations.push(`vendor/vexyl-sip/${name} 未被项目入口引用，也没有被其它 vendored 模块 require（疑似遗留死文件）。`);
  }
}
for (const rootName of vendorRoots) {
  if (!vendorFiles.includes(rootName)) {
    violations.push(`项目引用了不存在的 vendored 模块：vendor/vexyl-sip/${rootName}`);
  }
}

if (violations.length > 0) {
  for (const violation of violations) console.error(`架构边界违规：${violation}`);
  process.exit(1);
}
console.log(`Architecture boundaries passed (${libFiles.length} lib files, ${clientRelative.length} client parts, ${reachableVendor.size}/${vendorFiles.length} vendored modules reachable).`);
