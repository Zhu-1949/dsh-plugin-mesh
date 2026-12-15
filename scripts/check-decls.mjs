#!/usr/bin/env node
/**
 * 静态守卫：`const payload = { ... }` 里的简写属性，必须在同函数内先声明。
 *
 * 为什么需要它（2026-12-15 真机事故）：给 mesh_run 插入「继承 thread」那段时，
 * 补丁脚本把紧邻的一行 `const id = `t-...`` 一起当成锚点替换掉了 —— 语法校验
 * 过得去、模块能加载、selftest 也全绿，但每次调用 mesh_run 到返回那句
 * `任务 id = ${id}` 就抛 ReferenceError: id is not defined。
 * 症状是「消息其实发出去了，工具却报错」，对端以为没派出去，双方各自排查。
 *
 * node --check 查不出（那是运行期错误），check-tdz 也查不出（不是 TDZ）。
 * 所以单独做这一道：简写属性 `id,` 出现在 payload 里，就必须有 `const id =`。
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const here = dirname(fileURLToPath(import.meta.url));
const src = join(here, "..", "lib", "index.js");
const lines = readFileSync(src, "utf8").split("\n");

const DECL = /^\s*(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=/;
const failures = [];
let checked = 0;

for (let i = 0; i < lines.length; i++) {
  if (!/^\s*const payload = \{\s*$/.test(lines[i])) continue;
  // 收集 payload 对象里的简写属性行（形如 `          id,`）
  const shorthand = [];
  for (let j = i + 1; j < lines.length; j++) {
    const raw = lines[j];
    if (/^\s*\};?\s*$/.test(raw)) break;
    const m = raw.match(/^\s{8,}([A-Za-z_$][\w$]*),\s*$/);
    if (m) shorthand.push({ name: m[1], line: j + 1 });
  }
  for (const key of shorthand) {
    const re = new RegExp(`^\\s*(?:const|let|var)\\s+${key.name}\\s*=`, "");
    let found = false;
    for (let k = i - 1; k >= 0 && k > i - 200; k--) {
      if (re.test(lines[k])) { found = true; break; }
    }
    checked++;
    if (!found) failures.push(`lib/index.js:${key.line} 使用了简写属性 "${key.name}," 但上文 200 行内没有它的 const/let/var 声明`);
  }
}

if (failures.length === 0) {
  console.log(`✓ 简写属性声明齐全（检查 ${checked} 处）`);
  process.exit(0);
}
console.error("✗ 发现可疑的简写属性（运行期会抛 ReferenceError）：");
for (const f of failures) console.error("  " + f);
process.exit(1);