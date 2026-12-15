/**
 * 派单超时兜底（watchdog）的自测。
 *
 * 重点盯的是**那个已经踩过的坑**：只看 replyAt 的朴素实现，在「ack 来了、
 * 结果没来」这个最常见失败形态下永远不会触发。所以下面有一组断言专门用
 * 「ack 已到」的记录去撞兜底，它必须仍然报警。
 *
 *   node lib/_selftest-watchdog.mjs
 */
import { strict as assert } from "node:assert";
import { DEFAULT_STALE_MS, DEFAULT_TIMEOUT_MS, buildNudge, classifyRemote, dueNudges, heardAt, markNudged, parseAckEta, phaseOf } from "./watchdog.js";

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

/** 造一条发件箱记录。`dispatchedAt` 是派发时刻（毫秒）。 */
function rec(over = {}) {
  const base = {
    id: "t-aaa",
    from: "mac/agent",
    fromMachine: "mac",
    toMachine: "ubuntu",
    task: "算一下 17*3 然后回派结果",
    thread: "th-1",
    ok: true,
    replyMode: "report",
    at: new Date(1_000_000).toISOString(),
    answers: "",
    replyDeclared: true,
  };
  const merged = { ...base, ...over };
  // at 允许直接给毫秒数，省得每条都手写 ISO
  if (typeof over.at === "number") merged.at = new Date(over.at).toISOString();
  return merged;
}

const T0 = 1_000_000;
/** T0 之后 ms 毫秒的 ISO 时间 */
const at = (ms) => new Date(T0 + ms).toISOString();

console.log("\n── 阈值与默认值 ──");

test("默认兜底阈值是 5 分钟（用户 2026-12-12 选定）", () => {
  assert.equal(DEFAULT_TIMEOUT_MS, 5 * 60_000);
});
test("陈旧上限是 24 小时", () => {
  assert.equal(DEFAULT_STALE_MS, 24 * 60 * 60_000);
});

console.log("\n── phaseOf：哪些单需要等 ──");

test("刚派出、什么都没收到 → no-reply", () => {
  assert.equal(phaseOf(rec()), "no-reply");
});
test("只收到开工确认（ackAt）→ result-missing", () => {
  assert.equal(phaseOf(rec({ ackAt: at(10_000) })), "result-missing");
});
test("老记录只有 replyAt（升级前派出）→ 按已听到回音处理", () => {
  assert.equal(phaseOf(rec({ replyAt: at(10_000) })), "result-missing");
});
test("收到过结果 → done", () => {
  assert.equal(phaseOf(rec({ resultAt: at(20_000) })), "done");
});
test("结果与 ack 都有 → done（resultAt 优先）", () => {
  assert.equal(phaseOf(rec({ ackAt: at(10_000), resultAt: at(20_000) })), "done");
});
test("压根没送达（ok:false）→ done，不提醒", () => {
  assert.equal(phaseOf(rec({ ok: false })), "done");
});
test("replyMode=ack（只要开工确认）→ done，本来就不等结果", () => {
  assert.equal(phaseOf(rec({ replyMode: "ack" })), "done");
});
test("replyMode=none（什么都不要）→ done", () => {
  assert.equal(phaseOf(rec({ replyMode: "none" })), "done");
});
test("老记录没有 replyMode 字段 → 按 report 处理，仍要等", () => {
  const r = rec();
  delete r.replyMode;
  assert.equal(phaseOf(r), "no-reply");
});
test("非对象入参不崩", () => {
  assert.equal(phaseOf(null), "done");
  assert.equal(phaseOf(undefined), "done");
  assert.equal(phaseOf("x"), "done");
});
test("heardAt 优先取 ackAt，其次 replyAt，都没有返回空串", () => {
  assert.equal(heardAt(rec({ ackAt: "A", replyAt: "B" })), "A");
  assert.equal(heardAt(rec({ replyAt: "B" })), "B");
  assert.equal(heardAt(rec()), "");
  assert.equal(heardAt(null), "");
});

console.log("\n── ★ 统一判据：回执类默认不等，除非 expectReply ──");

test("回执类（结果汇报/进度汇报/开工确认）默认不催 —— 缺省 replyMode 也是 report 也不催", () => {
  for (const kind of ["开工确认", "进度汇报", "结果汇报"]) {
    const r0 = rec({ kind, replyMode: "report", ackAt: new Date().toISOString() });
    assert.equal(phaseOf(r0), "done", kind + " 默认不该等回音");
    assert.equal(dueNudges([r0], Date.now() + 10 * 60_000, { timeoutMs: 5 * 60_000 })[0], undefined, kind);
  }
});

test("回执类显式 expectReply=true 才等：没回音 → no-reply，有回音 → result-missing", () => {
  const a = rec({ kind: "结果汇报", replyMode: "report", expectReply: true });
  assert.equal(phaseOf(a), "no-reply");
  const b = rec({ kind: "结果汇报", replyMode: "report", expectReply: true, ackAt: new Date().toISOString() });
  assert.equal(phaseOf(b), "result-missing");
  assert.ok(dueNudges([a], Date.parse(a.at) + 6 * 60_000, { timeoutMs: 5 * 60_000 }).length === 1);
});

test("派单类 replyMode=ack 即使 expectReply=true 也不等（派单只看 replyMode）", () => {
  const rec2 = rec({ kind: "新任务", replyMode: "ack", expectReply: true });
  assert.equal(phaseOf(rec2), "done");
});

console.log("\n── dueNudges：完全没回音 ──");

test("没到阈值不提醒", () => {
  const list = [rec({ at: T0 })];
  assert.equal(dueNudges(list, T0 + 4 * 60_000).length, 0);
});
test("超过阈值就提醒，并给出正确的已等时长", () => {
  const list = [rec({ at: T0 })];
  const due = dueNudges(list, T0 + 6 * 60_000);
  assert.equal(due.length, 1);
  assert.equal(due[0].phase, "no-reply");
  assert.equal(due[0].elapsedMs, 6 * 60_000);
  assert.equal(due[0].toMachine, "ubuntu");
  assert.equal(due[0].id, "t-aaa");
});
test("阈值可以覆盖（配置项）", () => {
  const list = [rec({ at: T0 })];
  assert.equal(dueNudges(list, T0 + 90_000, { timeoutMs: 60_000 }).length, 1);
  assert.equal(dueNudges(list, T0 + 90_000, { timeoutMs: 120_000 }).length, 0);
});
test("timeoutMs=0 表示关掉兜底，一条都不提醒", () => {
  const list = [rec({ at: T0 })];
  assert.equal(dueNudges(list, T0 + 99 * 60_000, { timeoutMs: 0 }).length, 0);
});

console.log("\n── dueNudges：★ 回归防线 —— ack 来了、结果没来，必须照样提醒 ──");

test("收到开工确认不解除兜底（这正是 replyAt 单字段实现的致命盲区）", () => {
  // 派发后 10 秒收到 ack，之后一直没有结果。
  // 朴素实现看 replyAt 有值就以为「已回复」，永远不会报警。
  const list = [rec({ at: T0, replyAt: at(10_000) })];
  const due = dueNudges(list, T0 + 6 * 60_000);
  assert.equal(due.length, 1, "ack 之后结果没回来，必须提醒");
  assert.equal(due[0].phase, "result-missing");
});
test("result-missing 从「首次回音」开始计时，不是从派发时刻", () => {
  const list = [rec({ at: T0, ackAt: at(4 * 60_000) })];
  // 派发已过 6 分钟，但 ack 才过 2 分钟 → 还不该催
  assert.equal(dueNudges(list, T0 + 6 * 60_000).length, 0);
  // ack 之后满 5 分钟 → 该催
  assert.equal(dueNudges(list, T0 + 9 * 60_000).length, 1);
});
test("ackAt 与 replyAt 同时存在时以 ackAt 计时", () => {
  const list = [rec({ at: T0, ackAt: at(4 * 60_000), replyAt: at(1_000) })];
  assert.equal(dueNudges(list, T0 + 6 * 60_000).length, 0);
});

console.log("\n── ★ 对端承诺的工期（ack 里的「预计 X 分钟」）──");

test("从开工确认里读出「预计 15 分钟」", () => {
  assert.equal(parseAckEta("已收到，预计 15 分钟"), 15 * 60_000);
  assert.equal(parseAckEta("已收到，预计 15 分钟。开始干活"), 15 * 60_000);
});
test("认得「2 小时 30 分钟」这类复合承诺", () => {
  assert.equal(parseAckEta("已收到，预计 2 小时 30 分钟"), 150 * 60_000);
});
test("认得 min / 分 / h 等写法与小数", () => {
  assert.equal(parseAckEta("预计 20min"), 20 * 60_000);
  assert.equal(parseAckEta("预计 8 分"), 8 * 60_000);
  assert.equal(parseAckEta("预计 1.5h"), 90 * 60_000);
});
test("没有工期时返回 0（回落到固定阈值）", () => {
  assert.equal(parseAckEta("已收到，马上做"), 0);
  assert.equal(parseAckEta(""), 0);
  assert.equal(parseAckEta(null), 0);
});
test("离谱的承诺（>12h）不当真，返回 0", () => {
  // 照它推迟等于把兜底关掉，宁可回落到 5 分钟阈值
  assert.equal(parseAckEta("预计 20 小时"), 0);
});
test("★ 承诺 15 分钟的任务，第 6 分钟不得误报（这曾是本实现的真实缺陷）", () => {
  const list = [rec({ at: T0, ackAt: at(30_000), ackEtaMs: 15 * 60_000 })];
  assert.equal(dueNudges(list, T0 + 6 * 60_000).length, 0, "还没到它承诺的工期");
  assert.equal(dueNudges(list, T0 + 14 * 60_000).length, 0, "仍没到承诺工期");
  const due = dueNudges(list, T0 + 16 * 60_000);
  assert.equal(due.length, 1, "超过承诺工期必须提醒");
  assert.equal(due[0].phase, "result-missing");
  assert.equal(due[0].etaMs, 15 * 60_000);
});
test("承诺比阈值短时仍按阈值 —— 低报工期不能让兜底缩水", () => {
  const list = [rec({ at: T0, ackAt: at(0), ackEtaMs: 60_000 })];
  assert.equal(dueNudges(list, T0 + 3 * 60_000).length, 0);
  assert.equal(dueNudges(list, T0 + 6 * 60_000).length, 1);
});
test("提醒正文里念出对端承诺的工期", () => {
  const due = dueNudges([rec({ at: T0, ackAt: at(0), ackEtaMs: 15 * 60_000 })], T0 + 16 * 60_000);
  const text = buildNudge(due[0]);
  assert.ok(text.includes("承诺的工期是 15 分钟"), text);
  assert.ok(text.includes("已经超过这个承诺"), text);
});
test("没有承诺工期时不硬塞那句", () => {
  const due = dueNudges([rec({ at: T0, ackAt: at(0) })], T0 + 6 * 60_000);
  const text = buildNudge(due[0]);
  assert.ok(!text.includes("承诺的工期"), "没承诺就不能编一个出来");
});

console.log("\n── 进度报告不能把兜底打死 ──");

test("只报过进度、没回过开工确认 → 仍算 result-missing，不是 no-reply", () => {
  assert.equal(phaseOf(rec({ at: T0, progressAt: at(60_000) })), "result-missing");
});
test("有过进度、但结果始终没来 → 一直等，不提前判 done", () => {
  assert.equal(phaseOf(rec({ at: T0, ackAt: at(0), progressAt: at(4 * 60_000) })), "result-missing");
});
test("★ 进度的作用是把时钟往后推（20 分钟任务在第 6 分钟不得误报）", () => {
  const r = rec({ at: T0, ackAt: at(0), progressAt: at(4 * 60_000) });
  assert.equal(dueNudges([r], T0 + 6 * 60_000).length, 0, "最后一份进度才 2 分钟前");
  const later = dueNudges([r], T0 + 9 * 60_000 + 30_000);
  assert.equal(later.length, 1);
  assert.equal(later[0].phase, "result-missing");
  assert.equal(later[0].progressAt, at(4 * 60_000));
});
test("进度与开工确认哪个晚就按哪个算（回执乱序也不能让时钟倒退）", () => {
  const r = rec({ at: T0, ackAt: at(5 * 60_000), progressAt: at(60_000) });
  assert.equal(dueNudges([r], T0 + 6 * 60_000).length, 0, "按 ack 的 5 分钟算，还差一分钟");
  assert.equal(dueNudges([r], T0 + 11 * 60_000).length, 1);
});
test("报过进度就再没有下文 → 提醒措辞说的是「最后一份进度」", () => {
  const due = dueNudges([rec({ at: T0, ackAt: at(0), progressAt: at(60_000) })], T0 + 7 * 60_000);
  const text = buildNudge(due[0]);
  assert.ok(text.includes("最后一份进度"), text);
  assert.ok(text.includes("6 分钟前"), "已等时长从最后一份进度算");
  assert.ok(!text.includes("回过一声开工确认，但至今"), "两种形态的措辞不能混");
});
test("没报过进度时仍用开工确认的措辞", () => {
  const text = buildNudge(dueNudges([rec({ at: T0, ackAt: at(0) })], T0 + 7 * 60_000)[0]);
  assert.ok(text.includes("回过一声开工确认"), text);
  assert.ok(!text.includes("最后一份进度"));
});

console.log("\n── dueNudges：每个阶段只提醒一次 ──");

test("同一阶段提醒过就不再提醒", () => {
  const r = rec({ at: T0 });
  const list = [r];
  const first = dueNudges(list, T0 + 6 * 60_000);
  assert.equal(first.length, 1);
  markNudged(r, first[0].phase, new Date(T0 + 6 * 60_000).toISOString());
  assert.equal(dueNudges(list, T0 + 7 * 60_000).length, 0, "同一阶段不得重复催");
  assert.equal(dueNudges(list, T0 + 60 * 60_000).length, 0);
});
test("阶段推进（ack 到达）后可以再提醒一次 —— 那是新的诊断", () => {
  const r = rec({ at: T0 });
  const list = [r];
  markNudged(r, "no-reply", at(6 * 60_000));
  assert.equal(dueNudges(list, T0 + 7 * 60_000).length, 0);
  // 对端终于回了一声 ack，但结果仍没来
  r.ackAt = at(8 * 60_000);
  const due = dueNudges(list, T0 + 14 * 60_000);
  assert.equal(due.length, 1);
  assert.equal(due[0].phase, "result-missing");
});
test("已经提醒过 result-missing，结果终于回来了 → 不再提醒", () => {
  const r = rec({ at: T0, ackAt: at(10_000) });
  const list = [r];
  markNudged(r, "result-missing", at(6 * 60_000));
  assert.equal(dueNudges(list, T0 + 7 * 60_000).length, 0);
  r.resultAt = at(8 * 60_000);
  assert.equal(dueNudges(list, T0 + 20 * 60_000).length, 0);
});
test("markNudged 写入的是附加字段，不动 replyAt / resultAt", () => {
  const r = rec({ at: T0, ackAt: at(5_000) });
  markNudged(r, "result-missing", at(6 * 60_000));
  assert.equal(r.watchdogPhase, "result-missing");
  assert.equal(r.watchdogAt, at(6 * 60_000));
  assert.equal(r.ackAt, at(5_000));
  assert.equal(r.resultAt, undefined);
  assert.equal(markNudged(null, "no-reply", "x"), false);
});

console.log("\n── dueNudges：不该翻旧账 ──");

test("重启前的单不提醒（只认本进程派出去的）", () => {
  const list = [rec({ at: T0 })];
  assert.equal(dueNudges(list, T0 + 6 * 60_000, { sinceMs: T0 + 1 }).length, 0, "旧账不该在重启后被翻出来");
  assert.equal(dueNudges(list, T0 + 6 * 60_000, { sinceMs: T0 }).length, 1);
});
test("超过 24 小时的旧单不再提醒", () => {
  const list = [rec({ at: T0 })];
  assert.equal(dueNudges(list, T0 + 25 * 60 * 60_000).length, 0);
  assert.equal(dueNudges(list, T0 + 25 * 60 * 60_000, { staleMs: 48 * 60 * 60_000 }).length, 1);
});
test("at 无法解析的记录跳过，不崩", () => {
  const list = [rec({ at: "not-a-date" })];
  assert.equal(dueNudges(list, T0 + 6 * 60_000).length, 0);
});
test("非数组入参返回空数组", () => {
  assert.deepEqual(dueNudges(null, T0), []);
  assert.deepEqual(dueNudges(undefined, T0), []);
  assert.deepEqual(dueNudges("x", T0), []);
});

console.log("\n── buildNudge：注入正文 ──");

test("两种阶段的正文都声明「不是对端发来的消息」", () => {
  const a = buildNudge({ id: "t-1", phase: "no-reply", toMachine: "ubuntu", thread: "th", elapsedMs: 6 * 60_000 });
  const b = buildNudge({ id: "t-1", phase: "result-missing", toMachine: "ubuntu", thread: "th", elapsedMs: 6 * 60_000 });
  for (const text of [a, b]) {
    assert.match(text, /不是对端发来的消息/);
    assert.match(text, /每个阶段只发一次/);
    assert.match(text, /不要因为收到这条提醒就向对端再发一遍/);
  }
});
test("result-missing 的正文点明「ack 不等于做完」", () => {
  const text = buildNudge({ id: "t-1", phase: "result-missing", toMachine: "ubuntu", thread: "th", elapsedMs: 6 * 60_000 });
  assert.match(text, /结果没回来/);
  assert.match(text, /只说明对端收到了/);
});
test("正文带上 id、thread、机器名与已等时长", () => {
  const text = buildNudge({ id: "t-9f", phase: "no-reply", toMachine: "dshgo-dsh", thread: "th-77", elapsedMs: 61 * 60_000 });
  assert.match(text, /t-9f/);
  assert.match(text, /dshgo-dsh/);
  assert.match(text, /th-77/);
  assert.match(text, /1 小时|61 分钟/);
});
test("elapsedMs 是 NaN / 缺失时不说「NaN 小时 NaN 分钟」", () => {
  const bogus = buildNudge({ id: "t-1", phase: "no-reply", elapsedMs: NaN });
  assert.doesNotMatch(bogus, /NaN/, "提醒正文里出现了 NaN");
  const missing = buildNudge({ id: "t-1", phase: "result-missing" });
  assert.doesNotMatch(missing, /NaN|undefined/, "提醒正文里出现了 NaN/undefined");
  // 中文排版：数字前要有空格，非数字（「一段时间」）前不能硬塞。
  assert.match(missing, /已等了一段时间。/);
  assert.doesNotMatch(missing, /已等了 一段时间/);
  const seven = buildNudge({ id: "t-1", phase: "no-reply", elapsedMs: 7 * 60_000 });
  assert.match(seven, /你在 7 分钟前/);
  assert.doesNotMatch(seven, /你在7/);
});

test("字段缺失时不崩，也不吐出 undefined", () => {
  const text = buildNudge({ phase: "no-reply", elapsedMs: 6 * 60_000 });
  assert.doesNotMatch(text, /undefined/);
  assert.match(text, /对端/);
});

// ── 方案 A：到期时先问对端，再决定说哪一种话 ──
//
// 这一段锁住的是「不同处境必须给不同指令」：把「它正在跑」写成「它卡住了」，
// 或者把「结果丢了」写成「再等等」，都是会让人做错事的那种错。
console.log("\n── 方案 A：对端状态决定说什么 ──");

test("classifyRemote：running / idle / gone / finished / unknown 各就各位", () => {
  assert.equal(classifyRemote({ ok: true, task: { agentStatus: "running" } }).kind, "running");
  assert.equal(classifyRemote({ ok: true, task: { agentStatus: "idle" } }).kind, "idle");
  assert.equal(classifyRemote({ ok: true, task: { agentStatus: "missing" } }).kind, "gone");
  // 有 resultAt 就是最高优先级的结论：它已经做完，与 agent 此刻在不在跑无关。
  assert.equal(classifyRemote({ ok: true, task: { agentStatus: "idle", resultAt: "2026-12-14T04:00:00Z" } }).kind, "finished");
  assert.equal(classifyRemote({ ok: false, error: "ECONNREFUSED" }).kind, "unknown");
  assert.equal(classifyRemote(null).kind, "unknown");
  // 老对端不报 agentStatus：绝不能猜成 idle（那会误报「它停下了」）。
  assert.equal(classifyRemote({ ok: true, task: { id: "t-1" } }).kind, "unknown");
});

test("探到 running → 通报「还在跑」，不报超时也不叫重派", () => {
  const text = buildNudge({
    id: "t-1", phase: "alive", toMachine: "ubuntu", thread: "th", elapsedMs: 6 * 60_000,
    remote: { kind: "running", reason: "", at: "2026-12-14T04:10:00.000Z" },
  });
  assert.match(text, /还在执行/);
  assert.match(text, /不是失联/);
  assert.match(text, /继续等/);
  // 关键：不能出现「完全没有回音」「该去查」「重派一次」这类按故障处理的话
  assert.doesNotMatch(text, /完全没有回音/);
  assert.doesNotMatch(text, /重派一次/);
  assert.match(text, /不必重派/);
  assert.doesNotMatch(text, /已经空闲|已经不在了/);
});

test("探到 finished → 说「结果没送到你这边」，并明确不要重派", () => {
  const text = buildNudge({
    id: "t-2", phase: "result-missing", toMachine: "windows", thread: "th2", elapsedMs: 9 * 60_000,
    remote: { kind: "finished", reason: "", at: "2026-12-14T04:20:00.000Z" },
  });
  assert.match(text, /已经出了结果/);
  assert.match(text, /没有送到你这边/);
  assert.match(text, /resultAt 2026-12-14T04:20:00.000Z/);
  assert.match(text, /不要重新派一单/);
});

test("探到 idle / gone → 分开说「它停下了」和「它的会话不在了」", () => {
  const idle = buildNudge({
    id: "t-3", phase: "no-reply", toMachine: "ubuntu", thread: "th3", elapsedMs: 6 * 60_000,
    remote: { kind: "idle", reason: "", at: "" },
  });
  const gone = buildNudge({
    id: "t-4", phase: "no-reply", toMachine: "ubuntu", thread: "th3", elapsedMs: 6 * 60_000,
    remote: { kind: "gone", reason: "对端的会话已经不在了", at: "" },
  });
  assert.match(idle, /已经空闲/);
  assert.match(gone, /已经不在了/);
  assert.notEqual(idle, gone);
  for (const text of [idle, gone]) {
    assert.match(text, /没有回派结果/);
    assert.match(text, /每个阶段只发一次/);
  }
});

test("探不到对端状态 → 照旧提醒，但正文说明「没问到」", () => {
  const text = buildNudge({
    id: "t-5", phase: "no-reply", toMachine: "ubuntu", thread: "th5", elapsedMs: 6 * 60_000,
    remote: { kind: "unknown", reason: "对端返回 HTTP 403", at: "" },
  });
  // 不因为问不到就升级成「失联」：仍然是本地台账的那套判断
  assert.match(text, /本地探不到对端状态/);
  assert.match(text, /HTTP 403/);
  assert.match(text, /按本地台账判断/);
  assert.match(text, /完全没有回音/);
});

console.log(`\n${failed === 0 ? "全部通过" : "有失败"}：${passed} 通过 / ${failed} 失败\n`);
process.exit(failed === 0 ? 0 : 1);
