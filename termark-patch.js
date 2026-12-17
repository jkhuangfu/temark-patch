// Termark 后端补丁重打工具(通用版,按 Go 符号名定位,不依赖固定偏移/版本)
// 用法: node termark-patch.js [termark-server.exe 路径]
// 原理: 解析 PE → 定位 Go pclntab(Go1.16/1.17 格式)→ 按函数名查入口 → 改写函数序言
//   - requireValidLicense 入口 → xor eax,eax; xor ebx,ebx; ret (恒返回 nil error,放行 PRO 接口)
//   - accountLicenseValid 入口 → mov eax,1; ret (恒返回 true,旧版本兼容,新版已无此函数则跳过)
// 升级 Termark 后: 完全退出应用 → node termark-patch.js → 重新启动
const fs = require('fs');
const path = require('path');

// 补丁目标: nameRe 匹配 funcTable 中的函数名; 多个候选取第一个非 -fm 精确匹配
const TARGETS = [
  {
    name: 'requireValidLicense 恒返回 nil',
    nameRe: /handler\.\(\*Handler\)\.requireValidLicense$/,
    bytes: Buffer.from('31c031dbc3909090', 'hex'), // xor eax,eax; xor ebx,ebx; ret; nop*3
    detect: Buffer.from('31c031dbc3', 'hex'),       // 已补丁特征
  },
  {
    name: 'accountLicenseValid 恒返回 true',
    nameRe: /handler\.accountLicenseValid$/,
    bytes: Buffer.from('b801000000c390909090', 'hex'), // mov eax,1; ret; nop*4
    detect: Buffer.from('b801000000c3', 'hex'),
    optional: true, // 新版本可能已重构掉该函数
  },
];

let target = process.argv[2];
if (!target) {
  target = path.join(__dirname, 'termark-server.exe');
  if (!fs.existsSync(target)) target = 'D:\\Program Files\\Termark\\resources\\termark-server.exe';
}
const buf = fs.readFileSync(target);

// --- PE 解析 ---
if (buf.slice(0, 2).toString('latin1') !== 'MZ') { console.error('[!] 不是 PE 文件'); process.exit(1); }
const peOff = buf.readUInt32LE(0x3c);
const nSec = buf.readUInt16LE(peOff + 6);
const optSize = buf.readUInt16LE(peOff + 20);
const secStart = peOff + 24 + optSize;
const secs = [];
for (let i = 0; i < nSec; i++) {
  const o = secStart + i * 40;
  secs.push({
    name: buf.slice(o, o + 8).toString('latin1').replace(/\0/g, ''),
    vsize: buf.readUInt32LE(o + 8),
    raw: buf.readUInt32LE(o + 20),
    rawsize: buf.readUInt32LE(o + 16),
  });
}
const text = secs.find(s => s.name === '.text');
if (!text) { console.error('[!] 无 .text 节'); process.exit(1); }

// --- 定位 pclntab (Go 1.16/1.17: magic 0xFFFFFFF1) ---
// 头部: +8 nfunc, +16 nfile, +32 funcnameOff, +64 funcTableOff(均相对 pclntab)
// funcTable: (uint32 textOff, uint32 funcOff) 对, funcOff 相对 funcTable 起点
// _func: +0 entry uint32, +4 nameOff int32(相对 funcname 表)
const magic = Buffer.from([0xf1, 0xff, 0xff, 0xff]);
const tabs = [];
let pos = 0;
while ((pos = buf.indexOf(magic, pos)) !== -1) {
  if (buf[pos + 4] === 0 && buf[pos + 5] === 0 && buf[pos + 6] === 1 && buf[pos + 7] === 8) {
    const nfunc = Number(buf.readBigUInt64LE(pos + 8));
    const nfile = Number(buf.readBigUInt64LE(pos + 16));
    const fnOff = Number(buf.readBigUInt64LE(pos + 32));
    const ftOff = Number(buf.readBigUInt64LE(pos + 64));
    const fnBase = pos + fnOff, ftBase = pos + ftOff;
    if (nfunc > 100 && nfunc < 2000000 && nfile > 0 && ftOff > fnOff && fnOff >= 8 && fnBase + 4 < buf.length) {
      // 验证: funcname 表起点应为可打印字符串
      const c = buf[fnBase];
      if (c >= 0x20 && c < 0x7f) tabs.push({ pos, nfunc, fnBase, ftBase });
    }
  }
  pos += 4;
}
if (!tabs.length) {
  console.error('[!] 未找到 Go pclntab。二进制可能非 Go 编译或格式已变化(如 Go 1.18+ magic 0xFFFFFFFA),需更新本脚本。');
  process.exit(1);
}

// --- 按名查函数入口 ---
function findFunc(re) {
  for (const t of tabs) {
    const { fnBase, ftBase, nfunc } = t;
    for (let i = 0; i < nfunc; i++) {
      const e = buf.readUInt32LE(ftBase + i * 8);
      const f = buf.readUInt32LE(ftBase + i * 8 + 4);
      const fnAbs = ftBase + f;
      if (fnAbs + 8 > buf.length || e === 0 || e >= text.vsize) continue;
      const nameOff = buf.readInt32LE(fnAbs + 4);
      const s = fnBase + nameOff;
      if (s < 0 || s >= buf.length) continue;
      const z = buf.indexOf(0, s);
      if (z - s > 500) continue;
      const nm = buf.slice(s, z).toString('latin1');
      if (re.test(nm)) return { nm, off: text.raw + e };
    }
  }
  return null;
}

// --- 应用 ---
// 应用运行时 exe 被锁定,先试写
try {
  const fd = fs.openSync(target, 'r+');
  fs.closeSync(fd);
} catch (e) {
  console.error('[!] 无法以写模式打开: ' + e.message);
  console.error('    请先完全退出 Termark(含托盘进程)。');
  process.exit(1);
}

let patched = 0, skipped = 0, missing = 0;
for (const tg of TARGETS) {
  const hit = findFunc(tg.nameRe);
  if (!hit) {
    if (tg.optional) { console.log(`[-] ${tg.name}: 函数不存在(新版本已重构),跳过`); missing++; continue; }
    console.error(`[!] ${tg.name}: 未找到函数 ${tg.nameRe},新版本可能改名,需重新分析。`);
    missing++;
    continue;
  }
  const cur = buf.slice(hit.off, hit.off + tg.detect.length);
  if (cur.equals(tg.detect)) { console.log(`[=] ${tg.name}: 已是补丁状态 @0x${hit.off.toString(16)},跳过`); skipped++; continue; }
  tg.bytes.copy(buf, hit.off);
  console.log(`[+] ${tg.name}: ${hit.nm} @0x${hit.off.toString(16)} 补丁完成`);
  patched++;
}

if (patched === 0 && skipped === 0) {
  console.error('\n[!] 没有任何补丁应用成功,文件未写入。');
  process.exit(1);
}
if (patched > 0) fs.writeFileSync(target, buf);
console.log(`\n[✓] 完成: 新打 ${patched},已存在 ${skipped},缺失 ${missing}。${patched > 0 ? '启动 Termark 即生效。' : ''}`);
