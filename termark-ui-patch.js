// Termark UI 补丁 v3:等长原位修改 app.asar 内的渲染 bundle,不重打包
// 用法: node termark-ui-patch.js [app.asar 路径] [--check bundle.js]
// 原理: 解析 asar 头 → 自动发现 bundle(index.html 的 script src)→ 正则等长替换(空格填充)→ 原位写回
// 通用性: 模式不写死压缩变量名(t/e/Z/M9/H 等),仅锚定源码字面量(字符串、className、属性名),
//         只要厂商不改授权相关源码写法,跨版本可直接命中;逻辑变化则匹配数不符,安全中止不写入。
const fs = require('fs');
const path = require('path');

// asar 定位:命令行显式路径 > 脚本同目录 > 默认安装目录
let ASAR = process.argv.find(a => a.toLowerCase().endsWith('.asar'));
if (!ASAR) {
  ASAR = path.join(__dirname, 'app.asar');
  if (!fs.existsSync(ASAR)) ASAR = 'D:\\Program Files\\Termark\\resources\\app.asar';
}

// 压缩标识符通配(单字符到多字符均覆盖)
const V = '[A-Za-z_$][\\w$]*';
// 正则字面量转义:源码字符串直接嵌入模式时,避免 [ ] . 等被当作元字符
const esc = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const B = m => Buffer.byteLength(m, 'utf8');

// 等长替换表:to 为字符串或 (match,...groups)=>string;不足 from 字节长度时用空格填充
const PATCHES = [
  // === 授权状态硬编码 ===
  { name: 'useAuth: isLicensed 恒为 true',
    re: new RegExp(`isLicensed:${V}\\.data\\?\\.licensed===!0`),
    to: 'isLicensed:!0' },
  // === 侧栏激活状态 ===
  { name: 'sidebar: 激活分支恒为真',
    re: new RegExp(String.raw`(${V})=${V}\.data\?\.source===` + '`offline`'),
    to: (m, g1) => `${g1}=!0` },
  { name: 'sidebar: permanent 类型',
    re: new RegExp(String.raw`(${V})=${V}\.type===` + '`permanent`' + String.raw`\|\|${V}\.type===` + '`founder`'),
    to: (m, g1) => `${g1}=!0` },
  { name: 'sidebar: 永久授权标签',
    re: new RegExp(String.raw`(${V})=(${V})\(!0,${V}\.type,${V}\.expiresAt\?\?0,(${V})\.language,(${V})\)`),
    to: (m, g1, g2, g3, g4) => `${g1}=${g2}(!0,` + '`permanent`' + `,0,${g3}.language,${g4})` },
  // === 移除 PRO 徽标(模板内联) ===
  { name: 'dropdown label · PRO',
    re: new RegExp(String.raw`\$\{${V}\.authType===` + '`sshAgent`' + String.raw`\?\` · \$\{${V}\(\`common\.license\.badge\`\)\}\`:\`\`\}`),
    to: '${``}', expect: 4 },
  // === 移除 PRO 徽标(JSX 元素) ===
  { name: 'ssh agent button badge (ml-auto)',
    re: new RegExp(String.raw`,\(0,${V}\.jsx\)\(\`span\`,\{className:` + esc('`ml-auto rounded bg-muted px-1 text-[10px] font-semibold text-muted-foreground`') + String.raw`,children:${V}\(\`common\.license\.badge\`\)\}\)`),
    to: '' },
  { name: 'ssh agent button badge (compact)',
    re: new RegExp(String.raw`,\(0,${V}\.jsx\)\(\`span\`,\{className:` + esc('`rounded bg-muted px-1 text-[10px] font-semibold text-muted-foreground`') + String.raw`,children:${V}\(\`common\.license\.badge\`\)\}\)`),
    to: '' },
  // 先移除 `(${x.length})` 前的 ` · PRO`,剩余的由 generic 处理
  { name: 'ssh agent tab suffix',
    re: new RegExp(' · ' + String.raw`\$\{${V}\(\`common\.license\.badge\`\)\}(?= \(\$\{${V}\.length\}\))`),
    to: '' },
  { name: 'generic " · PRO" suffix',
    re: new RegExp(' · ' + String.raw`\$\{${V}\(\`common\.license\.badge\`\)\}`),
    to: '', expect: 4 },
  { name: 'recording toggle badge',
    re: new RegExp(String.raw`,\(0,${V}\.jsx\)\(\`span\`,\{className:` + esc('`rounded bg-primary/10 px-1 text-[10px] font-semibold text-primary`') + String.raw`,children:${V}\(\`common\.license\.badge\`\)\}\)`),
    to: '' },
  { name: 'cloud sync titleAccessory',
    re: new RegExp(String.raw`titleAccessory:\(0,${V}\.jsx\)\(\`span\`,\{className:` + esc('`rounded bg-primary/10 px-1.5 py-0.5 text-[10px] font-semibold text-primary`') + String.raw`,children:${V}\(\`common\.license\.badge\`\)\}\)`),
    to: 'titleAccessory:null' },
  { name: 'settings nav badge',
    re: new RegExp(String.raw`(${V})\.requiresLicense&&\(0,${V}\.jsx\)\(\`span\`,\{className:` + esc('`shrink-0 rounded bg-primary/10 px-1.5 py-0.5 text-[10px] font-semibold leading-none text-primary`') + String.raw`,children:${V}\(\`common\.license\.badge\`\)\}\)`),
    to: (m, g1) => `${g1}&&(!1)` },
];

// 已应用标记:isLicensed 补丁后跟一段填充空格(不会与未打补丁的构建产物撞车)
const APPLIED_MARK = /isLicensed:!0 {6,}/;

// --- 解析 asar 头 ---
// --check <bundle.js>: 干跑模式,只对提取出的 bundle 验证补丁,不写回
const checkIdx = process.argv.indexOf('--check');
const checkFile = checkIdx !== -1 ? process.argv[checkIdx + 1] : null;
let buf, fileOff, bundle;
if (checkFile) {
  bundle = fs.readFileSync(checkFile, 'utf8');
  console.log(`[*] 干跑模式: ${checkFile}`);
} else {
// 实测格式: [4][headerSize][picklePayload][jsonLen][json...][data]
buf = fs.readFileSync(ASAR);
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
fileOff = dataStart + parseInt(bundleInfo.node.offset, 10);
console.log(`[*] 渲染主 bundle: ${bundleInfo.prefix}${bundleInfo.name} @asar+0x${fileOff.toString(16)}, size=${bundleInfo.node.size}`);
bundle = buf.slice(fileOff, fileOff + bundleInfo.node.size).toString('utf8');
}

// --- 幂等检测 ---
if (APPLIED_MARK.test(bundle)) {
  console.log('\n[✓] 检测到补丁标记,UI 补丁已生效,无需修改。');
  process.exit(0);
}

// --- 应用等长替换 ---
let s = bundle;
let applied = 0;
for (const p of PATCHES) {
  const re = new RegExp(p.re.source, p.re.flags.includes('g') ? p.re.flags : p.re.flags + 'g');
  const matches = [...s.matchAll(re)];
  const expect = p.expect || 1;
  if (matches.length !== expect) {
    console.error(`[!] ${p.name}: 匹配 ${matches.length} 次(期望 ${expect}),中止`);
    console.error('    若刚升级了 Termark,说明新版本代码结构已变化,需要重新分析定位模式。');
    process.exit(1);
  }
  // 按 UTF-8 字节长度补空格(模式中的 · 等符号占 2 字节,按字符数补齐会少写导致尾部残留)
  s = s.replace(re, (...args) => {
    const m = args[0];
    const groups = args.slice(1, args.length - 2);
    const to = typeof p.to === 'function' ? p.to(m, ...groups) : p.to;
    const pad = B(m) - B(to);
    if (pad < 0) { console.error(`[!] ${p.name}: 替换串比原串长,中止`); process.exit(1); }
    return to + ' '.repeat(pad);
  });
  console.log(`[+] ${p.name}: ×${matches.length}`);
  applied++;
}
if (B(s) !== B(bundle)) {
  console.error('[!] 字节等长校验失败,中止');
  process.exit(1);
}
if (checkFile) {
  console.log(`\n[✓] 干跑通过: ${applied}/${PATCHES.length} 全部匹配,等长校验 OK,未写入。`);
  process.exit(0);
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
fs.writeSync(fd, Buffer.from(s, 'utf8'), 0, B(s), fileOff);
fs.closeSync(fd);
console.log(`\n[✓] 完成 ${applied}/${PATCHES.length},原位写入 app.asar。启动 Termark 生效。`);
