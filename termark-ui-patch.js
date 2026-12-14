// Termark UI 补丁 v2:等长原位修改 app.asar 内的渲染 bundle,不重打包
// 用法: node termark-ui-patch.js  (需先完全退出 Termark)
// 原理: 解析 asar 头 → 定位 bundle 数据偏移 → 等长替换(空格填充) → 原位写回
const fs = require('fs');
const path = require('path');

const ASAR = path.join(__dirname, 'app.asar');

// 等长替换表:to 不足 from 长度时用空格填充(JS 语法与渲染均安全)
const PATCHES = [
  // === 侧栏激活状态 ===
  { name: 'sidebar: isLicensed 分支', from: 'f=d.data?.source===`offline`', to: 'f=u', padAfter: true },
  { name: 'sidebar: permanent 类型', from: 't=e.type===`permanent`||e.type===`founder`', to: 't=!0', padAfter: true },
  { name: 'sidebar: 永久授权标签', from: 'i=M9(!0,e.type,e.expiresAt??0,r.language,n)', to: 'i=M9(!0,`permanent`,0,r.language,n)', padAfter: true },
  // === 移除 PRO 徽标(模板内联) ===
  { name: 'dropdown label (o)', from: '${e.authType===`sshAgent`?` · ${o(`common.license.badge`)}`:``}', to: '${``}', padAfter: true },
  { name: 'dropdown label (a) #1/#2', from: '${e.authType===`sshAgent`?` · ${a(`common.license.badge`)}`:``}', to: '${``}', expect: 2, padAfter: true },
  { name: 'dropdown label (r)', from: '${e.authType===`sshAgent`?` · ${r(`common.license.badge`)}`:``}', to: '${``}', padAfter: true },
  // === 移除 PRO 徽标(JSX 元素) ===
  { name: 'ssh agent button badge (ml-auto)', from: ',(0,Z.jsx)(`span`,{className:`ml-auto rounded bg-muted px-1 text-[10px] font-semibold text-muted-foreground`,children:a(`common.license.badge`)})', to: '', padAfter: true },
  { name: 'ssh agent button badge (compact)', from: ',(0,Z.jsx)(`span`,{className:`rounded bg-muted px-1 text-[10px] font-semibold text-muted-foreground`,children:e(`common.license.badge`)})', to: '', padAfter: true },
  { name: 'ssh agent tab suffix', from: ' · ${e(`common.license.badge`)} (${H.length})', to: ' (${H.length})', padAfter: true },
  { name: 'generic " · PRO" suffix', from: ' · ${e(`common.license.badge`)}', to: '', expect: 4, padAfter: true },
  { name: 'recording toggle badge', from: ',(0,Z.jsx)(`span`,{className:`rounded bg-primary/10 px-1 text-[10px] font-semibold text-primary`,children:e(`common.license.badge`)})', to: '', padAfter: true },
  { name: 'cloud sync title accessory', from: 'titleAccessory:(0,Z.jsx)(`span`,{className:`rounded bg-primary/10 px-1.5 py-0.5 text-[10px] font-semibold text-primary`,children:e(`common.license.badge`)})', to: 'titleAccessory:null', padAfter: true },
  { name: 'settings nav badge', from: 'n.requiresLicense&&(0,Z.jsx)(`span`,{className:`shrink-0 rounded bg-primary/10 px-1.5 py-0.5 text-[10px] font-semibold leading-none text-primary`,children:r(`common.license.badge`)})', to: '!1', padAfter: true },
];

// --- 解析 asar 头 ---
// 实测格式: [4][headerSize][picklePayload][jsonLen][json...][data]
const buf = fs.readFileSync(ASAR);
if (buf.readUInt32LE(0) !== 4) { console.error('[!] 非标准 asar 头'); process.exit(1); }
const headerSize = buf.readUInt32LE(4); // 数据区起始 = 8 + headerSize
const jsonLen = buf.readUInt32LE(12);
const json = buf.slice(16, 16 + jsonLen).toString('utf8');
const dataStart = 8 + headerSize;
const header = JSON.parse(json);

// 自动发现渲染主 bundle:解析 dist/index.html 的 <script src>(Vite 入口的定义处)
// 兜底:dist/assets 下排除 *.worker.js 后最大的 .js
function findMainBundle(header) {
  const dist = header.files?.dist;
  const assets = dist?.files?.assets;
  if (!dist?.files || !assets?.files) return null;
  const html = dist.files['index.html'];
  if (html?.offset) {
    const off = dataStart + parseInt(html.offset, 10);
    const text = buf.slice(off, off + html.size).toString('utf8');
    const m = text.match(/src=[`"']\.?\/?(assets\/[^`"']+\.js)[`"']/);
    if (m) {
      const name = m[1].slice('assets/'.length);
      const node = assets.files[name];
      if (node?.offset) return { prefix: 'dist/assets/', name, node };
      console.error(`[!] index.html 引用了 ${name},但 asar 头中未找到。`);
    }
  }
  const jsFiles = [];
  (function walk(dir, prefix) {
    for (const [name, n] of Object.entries(dir.files)) {
      if (n.files) walk(n, `${prefix}${name}/`);
      else if (name.endsWith('.js') && n.size > 1000000 && !name.includes('worker')) {
        jsFiles.push({ prefix, name, node: n });
      }
    }
  })(dist, 'dist/');
  jsFiles.sort((a, b) => b.node.size - a.node.size);
  return jsFiles[0] || null;
}
const bundleInfo = findMainBundle(header);
if (!bundleInfo) {
  console.error('[!] 未能在 app.asar 中定位渲染主 bundle(dist 下最大 .js)。');
  console.error('    新版本结构可能已变化,请重新分析。');
  process.exit(1);
}
const fileOff = dataStart + parseInt(bundleInfo.node.offset, 10);
const fileSize = bundleInfo.node.size;
console.log(`[*] 渲染主 bundle: ${bundleInfo.prefix}${bundleInfo.name} @asar+0x${fileOff.toString(16)}, size=${fileSize}`);
const bundle = buf.slice(fileOff, fileOff + fileSize).toString('utf8');

// --- 应用等长替换 ---
let s = bundle;
let applied = 0;
let newly = 0;
for (const p of PATCHES) {
  const count = s.split(p.from).length - 1;
  const expect = p.expect || 1;
  // 按 UTF-8 字节长度补齐(模式中的 · 等符号占 2 字节,字符数校验会少写导致尾部残留)
  const padLen = Buffer.byteLength(p.from, 'utf8') - Buffer.byteLength(p.to, 'utf8');
  const pad = ' '.repeat(padLen);
  const alreadyDone = count === 0 && s.includes(p.to + pad);
  if (alreadyDone) { console.log(`[=] ${p.name}: 已应用,跳过`); applied++; continue; }
  if (count !== expect) {
    console.error(`[!] ${p.name}: 匹配 ${count} 次(期望 ${expect}),中止`);
    console.error('    若刚升级了 Termark,说明新版本代码结构已变化,需要重新分析定位模式。');
    process.exit(1);
  }
  s = s.split(p.from).join(p.to + pad);
  console.log(`[+] ${p.name}: ×${count}`);
  applied++;
  newly++;
}
if (newly === 0) {
  console.log(`\n[✓] 全部 ${applied} 处补丁均已生效,无需修改。`);
  process.exit(0);
}
if (Buffer.byteLength(s, 'utf8') !== Buffer.byteLength(bundle, 'utf8')) {
  console.error('[!] 字节等长校验失败,中止');
  process.exit(1);
}

// --- 原位写回 ---
// 应用运行时 asar 被占用,先检查可写性
try {
  const fd = fs.openSync(ASAR, 'r+');
  fs.closeSync(fd);
} catch (e) {
  console.error('[!] 无法写 app.asar: ' + e.message + ' — 请先完全退出 Termark。');
  process.exit(1);
}
fs.copyFileSync(ASAR, ASAR + '.bak'); // 备份当前版本(若已是原版则等价于原版备份)
const fd = fs.openSync(ASAR, 'r+');
fs.writeSync(fd, Buffer.from(s, 'utf8'), 0, Buffer.byteLength(s, 'utf8'), fileOff);
fs.closeSync(fd);
console.log(`\n[✓] 完成 ${applied}/${PATCHES.length},原位写入完成。启动 Termark 生效。`);
