// Termark v1.9.1 补丁重打工具
// 用法: node termark-patch.js [termark-server.exe 路径]
// 说明: 4 处补丁见 PATCHES;对每个补丁位检测"原版字节"或"已补丁字节",
//       原版 → 打补丁;已补丁 → 跳过;都不匹配 → 报错(说明版本更新导致偏移变化,需重新逆向定位)
const fs = require('fs');
const path = require('path');

const PATCHES = [
  {
    name: 'patch1: accountLicenseValid 恒返回 true',
    off: 0x1421ac0,
    orig: '493b66100f86e4000000',
    fixed: 'b801000000c390909090',
  },
  {
    name: 'patch2: GetLicense 离线激活标志强制为 1',
    off: 0x145b059,
    // 覆盖原 mov [rsp+0xde],cl 指令(7字节)全部 + 落穿至 0x145b07c 对齐nop
    orig: '488b8424d00100004885c0740d4883b880000000000f95c1eb0231c9888c24de000000',
    fixed: 'c68424de00000001' + '90'.repeat(27),
  },
  {
    name: 'patch3: GetLicense licensed 值指针指向静态 true',
    off: 0x145b58b,
    orig: '518f210048894808',
    fixed: '592f220048894808',
  },
  {
    name: 'patch4: requireValidLicense 中间件恒返回 nil',
    off: 0x1420a20,
    orig: '4c8da424b0feffff',
    fixed: '31c031dbc3feffff',
  },
];

const target = process.argv[2] || path.join(__dirname, 'termark-server.exe');
const buf = fs.readFileSync(target);

// 版本一致性检查:文件大小必须与 1.9.1 一致,否则偏移极可能已变化
const EXPECTED_SIZE = 51652608;
if (buf.length !== EXPECTED_SIZE) {
  console.error(`[!] 文件大小 ${buf.length} != 预期 ${EXPECTED_SIZE}(v1.9.1)。`);
  console.error('    版本可能已更新,函数偏移变化,本脚本不适用,需重新逆向定位。');
  process.exit(1);
}

// 若应用正在运行,Windows 会锁定 exe 无法写入
try {
  const fd = fs.openSync(target, 'r+');
  fs.closeSync(fd);
} catch (e) {
  console.error('[!] 无法以写模式打开文件: ' + e.message);
  console.error('    请先完全退出 Termark(含托盘进程)后再运行本脚本。');
  process.exit(1);
}

let patched = 0, skipped = 0, failed = 0;
for (const p of PATCHES) {
  const orig = Buffer.from(p.orig, 'hex');
  const fixed = Buffer.from(p.fixed, 'hex');
  const cur = buf.slice(p.off, p.off + fixed.length);
  const curHex = cur.toString('hex');
  // patch2 兼容检测:旧版补丁尾部可能是 24nop+000000(危险)或 27nop(正确),统一按已补丁跳过
  const patchedPrefix = p.off === 0x145b059 ? 'c68424de00000001' : fixed.toString('hex');
  if (curHex.startsWith(patchedPrefix)) {
    console.log(`[=] ${p.name}: 已是补丁状态,跳过`);
    skipped++;
    continue;
  }
  if (!curHex.startsWith(orig.toString('hex'))) {
    console.error(`[!] ${p.name}: 字节不匹配!`);
    console.error(`    期望原版: ${orig.toString('hex')}`);
    console.error(`    实际:     ${cur.toString('hex')}`);
    failed++;
    continue;
  }
  fixed.copy(buf, p.off);
  console.log(`[+] ${p.name}: 补丁完成`);
  patched++;
}

if (failed > 0) {
  console.error(`\n[!] ${failed} 处失败,文件未写入。`);
  process.exit(1);
}
if (patched > 0) {
  fs.writeFileSync(target, buf);
}
console.log(`\n[✓] 完成: 新打补丁 ${patched} 处,跳过 ${skipped} 处。${patched > 0 ? '启动 Termark 即生效。' : ''}`);
