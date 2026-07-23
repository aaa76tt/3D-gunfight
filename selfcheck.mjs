/**
 * 静态自检脚本（开发工具）
 * 用法：node selfcheck.mjs
 * 检查项：
 *  1. 所有模块 import 的命名导出真实存在
 *  2. JS 中引用的 DOM id 在 index.html 中全部存在
 *  3. 配置文件交叉引用（地图/兵种/AI 键值）一致
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
let errors = 0;
const fail = (msg) => { console.error(`❌ ${msg}`); errors++; };
const ok = (msg) => console.log(`✔ ${msg}`);

// ---------- 收集 JS 文件 ----------
function collectJs(dir, out = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) collectJs(p, out);
    else if (e.name.endsWith('.js') || e.name.endsWith('.mjs')) out.push(p);
  }
  return out;
}
const jsFiles = collectJs(path.join(ROOT, 'js'));
jsFiles.push(path.join(ROOT, 'server.js')); // 注意：不扫描本脚本自身，避免正则字面量误报

// ---------- 1. import 命名导出检查 ----------
const exportCache = new Map();
function getExports(file) {
  if (exportCache.has(file)) return exportCache.get(file);
  const src = fs.readFileSync(file, 'utf8');
  const names = new Set();
  for (const m of src.matchAll(/export\s+(?:const|let|var|function|class)\s+([A-Za-z_$][\w$]*)/g)) names.add(m[1]);
  for (const m of src.matchAll(/export\s*\{([^}]+)\}/g)) {
    m[1].split(',').forEach((s) => {
      const name = s.trim().split(/\s+as\s+/).pop().trim();
      if (name) names.add(name);
    });
  }
  if (/export\s+default/.test(src)) names.add('default');
  exportCache.set(file, names);
  return names;
}

for (const file of jsFiles) {
  const src = fs.readFileSync(file, 'utf8');
  for (const m of src.matchAll(/import\s*\{([^}]+)\}\s*from\s*['"]([^'"]+)['"]/g)) {
    if (m[2].startsWith('node:')) continue; // 跳过 Node 内置模块
    const target = path.resolve(path.dirname(file), m[2]);
    if (!fs.existsSync(target)) { fail(`${rel(file)}: 找不到模块 ${m[2]}`); continue; }
    const exports = getExports(target);
    for (const raw of m[1].split(',')) {
      const name = raw.trim().split(/\s+as\s+/)[0].trim();
      if (name && !exports.has(name)) {
        fail(`${rel(file)}: 从 ${rel(target)} 导入了不存在的「${name}」`);
      }
    }
  }
}
ok('import/export 命名一致性检查完成');

// ---------- 2. DOM id 检查 ----------
const html = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
const htmlIds = new Set([...html.matchAll(/id="([^"]+)"/g)].map((m) => m[1]));
for (const file of jsFiles) {
  const src = fs.readFileSync(file, 'utf8');
  for (const m of src.matchAll(/getElementById\(\s*['"]([^'"]+)['"]\s*\)/g)) {
    if (!htmlIds.has(m[1])) fail(`${rel(file)}: getElementById('${m[1]}') 在 index.html 中不存在`);
  }
  // querySelector('#xxx') 形式
  for (const m of src.matchAll(/querySelector\(\s*['"]#([^'"\s]+)['"]\s*\)/g)) {
    if (!htmlIds.has(m[1])) fail(`${rel(file)}: querySelector('#${m[1]}') 在 index.html 中不存在`);
  }
}
ok(`DOM id 检查完成（HTML 共 ${htmlIds.size} 个 id）`);

// ---------- 3. 配置交叉引用 ----------
const configSrc = fs.readFileSync(path.join(ROOT, 'js', 'config.js'), 'utf8');
const classKeys = [...configSrc.matchAll(/^\s{2}(\w+):\s*\{\s*label/gm)].map((m) => m[1]);
const htmlClasses = [...html.matchAll(/data-class="(\w+)"/g)].map((m) => m[1]);
for (const c of htmlClasses) if (!classKeys.includes(c)) fail(`index.html 兵种 data-class="${c}" 在 config.CLASSES 中不存在`);
const htmlMaps = [...html.matchAll(/data-map="(\w+)"/g)].map((m) => m[1]).filter((m) => m !== 'random');
const mapsSrc = fs.readFileSync(path.join(ROOT, 'js', 'world', 'maps.js'), 'utf8');
const builderKeys = (mapsSrc.match(/BUILDERS\s*=\s*\{([^}]+)\}/s) || ['', ''])[1];
for (const mk of htmlMaps) if (!builderKeys.includes(mk)) fail(`index.html 地图 data-map="${mk}" 在 maps.js BUILDERS 中不存在`);
const htmlAi = [...html.matchAll(/data-ai="(\w+)"/g)].map((m) => m[1]);
for (const a of htmlAi) if (!configSrc.includes(`${a}:`)) fail(`index.html AI 档位 data-ai="${a}" 在 config.AI_LEVELS 中不存在`);
const htmlSquads = [...html.matchAll(/data-squad="(\w+)"/g)].map((m) => m[1]);
for (const s of htmlSquads) if (!configSrc.includes(`${s}:`)) fail(`index.html 编队 data-squad="${s}" 在 config.SQUAD_PREFS 中不存在`);
ok('配置交叉引用检查完成');

function rel(p) { return path.relative(ROOT, p); }

console.log(errors === 0 ? '\n✅ 自检全部通过' : `\n⚠ 发现 ${errors} 个问题`);
process.exit(errors === 0 ? 0 : 1);
