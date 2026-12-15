/**
 * 「陌生设备首次派活要确认」的自测。
 *
 * 这道闸已经从配置项降级成「仅调试用」（DSH_MESH_REQUIRE_APPROVAL=1），
 * 判错的后果是静默的：界面上写着"默认不问"，实际上陌生机器会被挂起；或者
 * 反过来，明明开了闸却照样放行。所以用断言盯死这几件事：
 *   · enabled 不为 true = 不拦（默认关，装上就能派活）
 *   · 只有 enabled: true 才拦
 *   · 允许过一台，就只放行这一台（按机器名或地址命中）
 *   · 配对码开启时不重复问（它是更强的信任动作）
 *   · 撤销之后立刻重新拦
 *   · 坏数据（字符串、null、缺字段）不能把闸门炸开
 *
 *   node lib/_selftest-approval.mjs
 */
import { strict as assert } from "node:assert";
import {
  MAX_APPROVED_PEERS,
  approvePeer,
  continuationClaim,
  isApproved,
  isReplyToOutbound,
  needsApproval,
  normalizeApproved,
  peerOfTask,
  revokePeer,
} from "./approval.js";

let passed = 0;
let failed = 0;
function test(name, fn) {
  try {
    fn();
    passed += 1;
    console.log(`  ✓ ${name}`);
  } catch (err) {
    failed += 1;
    console.log(`  ✗ ${name}`);
    console.log(`      ${err?.message ?? err}`);
  }
}

const taskFrom = (machine, address = "") => ({
  id: "t-1",
  from: `${machine}/peng`,
  fromMachine: machine,
  task: "报一下系统负载",
  sourceAddress: address,
});

console.log("\n── 默认放行：只有调试开关打开才拦 ──");

test("不传 enabled → 不拦（默认关，装上就能直接派活）", () => {
  const peer = peerOfTask(taskFrom("陌生机"));
  assert.equal(needsApproval({ approved: [], peer }), false);
});

test("enabled: false → 不拦", () => {
  const peer = peerOfTask(taskFrom("陌生机"));
  assert.equal(needsApproval({ enabled: false, approved: [], peer }), false);
});

test("enabled: true 才拦", () => {
  const peer = peerOfTask(taskFrom("陌生机"));
  assert.equal(needsApproval({ enabled: true, approved: [], peer }), true);
});

test("配对码已开启 → 不再重复问（配对码是更强的信任动作）", () => {
  const peer = peerOfTask(taskFrom("陌生机"));
  assert.equal(needsApproval({ enabled: true, approved: [], peer, pairingRequired: true }), false);
});

console.log("\n── 允许过的机器要记住，且只记这一台 ──");

test("开了闸之后：允许 A，A 免问、B 仍然要问", () => {
  const a = peerOfTask(taskFrom("A机"));
  const b = peerOfTask(taskFrom("B机"));
  const approved = approvePeer([], a, "2026-01-01T00:00:00.000Z");
  assert.equal(needsApproval({ enabled: true, approved, peer: a }), false);
  assert.equal(needsApproval({ enabled: true, approved, peer: b }), true);
});

test("机器名大小写不敏感（Windows 上尤其重要）", () => {
  const approved = approvePeer([], peerOfTask(taskFrom("DESKTOP-ABC")));
  assert.equal(isApproved(approved, peerOfTask(taskFrom("desktop-abc"))), true);
});

test("只给了地址的对端也能被记住（旧版本对端）", () => {
  // "unknown" 是老对端的占位符，不能当成一台叫 unknown 的机器
  const peer = peerOfTask({ from: "unknown", sourceAddress: "192.168.1.9" });
  assert.equal(peer.machine, "");
  const approved = approvePeer([], peer);
  assert.equal(isApproved(approved, { machine: "", address: "192.168.1.9" }), true);
  // 另一个地址不能被顺带放行
  assert.equal(isApproved(approved, { machine: "", address: "192.168.1.10" }), false);
});

test("有机器名就只认机器名 —— 不能因为地址相同就放行另一台（tailnet 反代下都是 127.0.0.1）", () => {
  const a = peerOfTask({ fromMachine: "A机", sourceAddress: "127.0.0.1" });
  const approved = approvePeer([], a);
  const b = peerOfTask({ fromMachine: "B机", sourceAddress: "127.0.0.1" });
  assert.equal(isApproved(approved, b), false);
});

test("重复允许同一台机器 → 幂等，不会长出两条记录", () => {
  const a = peerOfTask(taskFrom("A机"));
  const once = approvePeer([], a);
  const twice = approvePeer(once, a);
  assert.equal(twice.length, 1);
});

test("撤销之后立刻重新拦", () => {
  const a = peerOfTask(taskFrom("A机"));
  const approved = approvePeer([], a);
  const revoked = revokePeer(approved, "a机");
  assert.equal(needsApproval({ enabled: true, approved: revoked, peer: a }), true);
});

console.log("\n── 坏数据不能把闸门炸开 ──");

test("approvedPeers 是 null / 字符串 / 混入坏条目 → 归一化成空或只留好条目", () => {
  assert.deepEqual(normalizeApproved(null), []);
  assert.deepEqual(normalizeApproved("oops"), []);
  assert.deepEqual(normalizeApproved([null, 1, "x", {}, { machine: "ok" }]).length, 1);
});

test("开了闸时，认不出是谁的对端 → 必须问（不能因为认不出来就放行）", () => {
  const peer = peerOfTask({ from: "", sourceAddress: "" });
  assert.equal(needsApproval({ enabled: true, approved: [], peer }), true);
});

test("批准记录有上限，不会无限增长", () => {
  let list = [];
  for (let i = 0; i < MAX_APPROVED_PEERS + 10; i += 1) list = approvePeer(list, { machine: `m${i}`, address: "" });
  assert.equal(list.length, MAX_APPROVED_PEERS);
  // 最新的那台必须在，最旧的被挤掉
  assert.equal(isApproved(list, { machine: `m${MAX_APPROVED_PEERS + 9}`, address: "" }), true);
  assert.equal(isApproved(list, { machine: "m0", address: "" }), false);
});

console.log("\n── peerOfTask：机器名优先，地址兜底 ──");

test("优先用 fromMachine，不用 from 里拼出来的前缀", () => {
  const p = peerOfTask({ from: "旧名字/peng", fromMachine: "新名字", sourceAddress: "10.0.0.5" });
  assert.equal(p.machine, "新名字");
});

test("fromMachine 缺失时回退 from 的机器名部分", () => {
  assert.equal(peerOfTask({ from: "hos/peng" }).machine, "hos");
});

console.log("\n── 回执必须绕过闸门（否则结果永远回不来）──");

const NOW = Date.parse("2026-11-24T12:00:00.000Z");
const fresh = (extra = {}) => ({ toMachine: "hos", thread: "build-1", at: new Date(NOW - 60_000).toISOString(), ...extra });

test("同一台机器 + 同一 thread 的回执 → 是回执", () => {
  assert.equal(isReplyToOutbound({ fromMachine: "hos", thread: "build-1" }, [fresh()], NOW), true);
});

test("对端声明了 answers → 按 id 精确认领（同一个 thread 的第 2 轮也是回执）", () => {
  const out = [fresh({ id: "t-1" }), fresh({ id: "t-2" })];
  assert.equal(isReplyToOutbound({ fromMachine: "hos", thread: "build-1", answers: "t-2" }, out, NOW), true);
  // 声明的 id 不是发给这台机器的 → 不认（不能让陌生机器借一个 id 绕过闸门）
  assert.equal(isReplyToOutbound({ fromMachine: "evilbox", thread: "build-1", answers: "t-2" }, out, NOW), false);
});

test("同一 thread 上已认领过的派发 → 第 2 条不再是回执（D-001 / #33）", () => {
  const out = [fresh({ replyAt: new Date(NOW - 30_000).toISOString() })];
  assert.equal(isReplyToOutbound({ fromMachine: "hos", thread: "build-1" }, out, NOW), false);
});

test("我方自己发出去的回执不参与认领（它不期待别人再回一条）", () => {
  const out = [fresh({ answers: "t-0" })];
  assert.equal(isReplyToOutbound({ fromMachine: "hos", thread: "build-1" }, out, NOW), false);
});

test("超过认领窗口的旧派发 → 不再认领（否则它会永远吃掉同 thread 的新任务）", () => {
  const stale = fresh({ at: new Date(NOW - 2 * 3600_000).toISOString() });
  assert.equal(isReplyToOutbound({ fromMachine: "hos", thread: "build-1" }, [stale], NOW), false);
});

test("换一台机器或换一个 thread → 不是回执（不能借旧 thread 名绕过）", () => {
  const out = [fresh()];
  assert.equal(isReplyToOutbound({ fromMachine: "evilbox", thread: "build-1" }, out, NOW), false);
  assert.equal(isReplyToOutbound({ fromMachine: "hos", thread: "build-2" }, out, NOW), false);
});

test("没有 thread / 没有机器名 / outbound 不是数组 → 都不是回执", () => {
  assert.equal(isReplyToOutbound({ fromMachine: "hos" }, [fresh({ thread: "" })], NOW), false);
  assert.equal(isReplyToOutbound({ thread: "x" }, [fresh({ thread: "x" })], NOW), false);
  assert.equal(isReplyToOutbound({ fromMachine: "hos", thread: "x" }, null, NOW), false);
});

test("发送方声明了 replyDeclared → 空 answers 就是新活，绝不回退猜测", () => {
  // 这条 thread 上确实有一条未认领的派发（孤儿记录），但发送方说了"回执会点名"，
  // 所以它不能被吃成回执 —— 真机 t-c918e4f6415b 就是这么被 t-67fdd7845abc 吃掉的。
  const out = [fresh({ id: "t-orphan" })];
  assert.equal(isReplyToOutbound({ fromMachine: "hos", thread: "build-1", replyDeclared: true }, out, NOW), false);
  // 声明了并真的点名 → 照常认领
  assert.equal(isReplyToOutbound({ fromMachine: "hos", thread: "build-1", answers: "t-orphan", replyDeclared: true }, out, NOW), true);
  // 老对端（不带声明）→ 回退判据不变，兼容性不能一起砍掉
  assert.equal(isReplyToOutbound({ fromMachine: "hos", thread: "build-1" }, out, NOW), true);
});

test("answers 指向不存在的 id → 不是回执", () => {
  const out = [fresh({ id: "t-1" })];
  assert.equal(isReplyToOutbound({ fromMachine: "hos", thread: "build-1", answers: "t-nope", replyDeclared: true }, out, NOW), false);
});

console.log("\n── 续报认领：对端丢了 answers，但声明了性质是回执 ──");

// 2026-12-13 真机：长任务里 ack 带 answers、其后的进度全是空 answers。缺了这条路，
// 它们会被当成新任务 —— 提示词重新包装、progressAt 永远为空、兜底按 ack 时间误催。
const HOS = { fromMachine: "hos", thread: "build-1", kind: "进度汇报" };

test("kind=进度汇报 + 没有 answers → 认领到同 thread 仍在等结果的派发", () => {
  const out = [fresh({ id: "t-1", replyAt: new Date(NOW - 300_000).toISOString() })];
  const got = continuationClaim(out, HOS, NOW, 30 * 60_000);
  assert.equal(got?.id, "t-1");
});

test("kind 也从 task 上取：不传第五参照样认领（发送方插件写进 payload 的那个值）", () => {
  const out = [fresh({ id: "t-1" })];
  assert.equal(continuationClaim(out, { ...HOS, kind: "结果汇报" }, NOW, 30 * 60_000)?.id, "t-1");
});

test("派单类（新任务/追加任务）→ 这条路一概不接（新活不该被旧单吃掉）", () => {
  const out = [fresh({ id: "t-1" })];
  for (const kind of ["新任务", "追加任务"]) {
    assert.equal(continuationClaim(out, { ...HOS, kind }, NOW, 30 * 60_000), null, kind);
  }
});

test("非法/缺失 kind → 不接（宁可少认领一次，也不冒领）", () => {
  const out = [fresh({ id: "t-1" })];
  for (const kind of ["", "progress", "result", "garbage", undefined]) {
    assert.equal(continuationClaim(out, { ...HOS, kind }, NOW, 30 * 60_000), null, String(kind));
  }
});

test("这一单已经写过 resultAt → 后续迟到的消息不再被认领", () => {
  const out = [fresh({ id: "t-1", replyAt: new Date(NOW - 300_000).toISOString(), resultAt: new Date(NOW - 60_000).toISOString() })];
  assert.equal(continuationClaim(out, { ...HOS, kind: "结果汇报" }, NOW, 30 * 60_000), null);
});

test("同 thread 上挂着更老的孤儿 → 认领**最近**那条（续报属于正在跑的那单）", () => {
  const out = [
    fresh({ id: "t-old", at: new Date(NOW - 20 * 60_000).toISOString(), replyMode: "ack" }),
    fresh({ id: "t-now", at: new Date(NOW - 120_000).toISOString(), replyAt: new Date(NOW - 60_000).toISOString() }),
  ];
  assert.equal(continuationClaim(out, HOS, NOW, 30 * 60_000)?.id, "t-now");
});

test("带了 answers 的消息不走这条路（交给 replyClaim 按 id 精确认领）", () => {
  const out = [fresh({ id: "t-1" })];
  assert.equal(continuationClaim(out, { ...HOS, answers: "t-1" }, NOW, 30 * 60_000), null);
});

test("窗口外 / ok:false / 我方自己发的回执 → 都不认领", () => {
  const stale = fresh({ id: "t-1", at: new Date(NOW - 2 * 3600_000).toISOString() });
  assert.equal(continuationClaim([stale], HOS, NOW, 30 * 60_000), null);
  assert.equal(continuationClaim([fresh({ id: "t-1", ok: false })], HOS, NOW, 30 * 60_000), null);
  assert.equal(continuationClaim([fresh({ id: "t-1", answers: "t-0" })], HOS, NOW, 30 * 60_000), null);
});

test("换机器 / 换 thread / 缺字段 → 不认领（不能借旧 thread 名冒领）", () => {
  const out = [fresh({ id: "t-1" })];
  assert.equal(continuationClaim(out, { ...HOS, fromMachine: "evilbox" }, NOW, 30 * 60_000), null);
  assert.equal(continuationClaim(out, { ...HOS, thread: "build-2" }, NOW, 30 * 60_000), null);
  assert.equal(continuationClaim(null, HOS, NOW, 30 * 60_000), null);
});

console.log(`\n${failed === 0 ? "全部通过" : "有失败"}：${passed} 通过 / ${failed} 失败\n`);
process.exit(failed === 0 ? 0 : 1);
