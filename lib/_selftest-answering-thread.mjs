/** 回执类消息漏传 thread 时的继承：只认「本会话正在回答的那条入站任务」。
 *
 * 真机事故（2026-12-15）：多机协作中 agent 回执漏传 thread，发送端
 * resolveOutboundKind 看不到 thread 就判成「新任务」，对端于是另起一个会话 ——
 * 同一件事被拆成两个会话，发起方还在原会话里等。而 thread 在 noteAnswering
 * 的记账里本来就有，不该要求 agent 手抄。
 *
 * 纯函数，无 DSH 依赖，Node 20 可跑。
 */
import assert from "node:assert/strict";
import { answeringThreadFor } from "./conversation.js";

let pass = 0;
const ok = (name) => {
  pass += 1;
  console.log(`  ✓ ${name}`);
};

console.log("\n── 继承回执 thread ──");

const marked = new Map([
  [
    "win#aaaa",
    {
      sessionId: "mac-sess-1",
      answering: { id: "t-1", sessionId: "mac-sess-1", at: 1000, thread: "alpha", machine: "win" },
    },
  ],
]);
assert.equal(answeringThreadFor(marked, { sessionId: "mac-sess-1", machine: "win" }), "alpha");
ok("本会话正在回答某条入站任务 → 继承它的 thread");

assert.equal(answeringThreadFor(marked, { sessionId: "mac-sess-2", machine: "win" }), "");
ok("换了会话 → 不继承（不许拿别人的上下文冒认）");

assert.equal(answeringThreadFor(marked, { sessionId: "mac-sess-1", machine: "other" }), "");
ok("换了机器 → 不继承（同 thread 名串到别的对端会派错人）");

const legacy = new Map([
  ["win#bbbb", { sessionId: "mac-sess-1", answering: { id: "t-2", sessionId: "mac-sess-1", at: 2000 } }],
]);
assert.equal(answeringThreadFor(legacy, { sessionId: "mac-sess-1", machine: "win" }), "");
ok("升级前的旧记账没有 thread → 空串，行为与以前一致");

const many = new Map([
  ["win#old", { answering: { id: "t-3", sessionId: "mac-sess-1", at: 500, thread: "old", machine: "win" } }],
  ["win#new", { answering: { id: "t-4", sessionId: "mac-sess-1", at: 900, thread: "new", machine: "win" } }],
]);
assert.equal(answeringThreadFor(many, { sessionId: "mac-sess-1", machine: "win" }), "new");
ok("同一个会话有多个记账 → 取最近记的那条");

const noMachine = new Map([
  ["x#1", { answering: { id: "t-5", sessionId: "s", at: 1, thread: "gamma" } }],
]);
assert.equal(answeringThreadFor(noMachine, { sessionId: "s", machine: "win" }), "gamma");
ok("记账里没记机器名 → 不因此拒绝继承");

assert.equal(answeringThreadFor(new Map([["k", { sessionId: "s" }]]), { sessionId: "s", machine: "win" }), "");
assert.equal(answeringThreadFor(marked, { sessionId: "", machine: "win" }), "");
assert.equal(answeringThreadFor(null, { sessionId: "mac-sess-1", machine: "win" }), "");
ok("没有标记 / 没有会话 id / 没有状态表 → 一律空串（调用方保持原行为）");

const plain = {
  "win#cccc": { answering: { id: "t-6", sessionId: "mac-sess-1", at: 1, thread: "delta", machine: "win" } },
};
assert.equal(answeringThreadFor(plain, { sessionId: "mac-sess-1", machine: "win" }), "delta");
ok("普通对象形态的状态表同样可用");

console.log("\n全部通过：" + pass + " 通过 / 0 失败\n");