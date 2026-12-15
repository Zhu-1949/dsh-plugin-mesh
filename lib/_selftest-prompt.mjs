/**
 * 任务提示词的自测。
 *
 *   node lib/_selftest-prompt.mjs
 *
 * 这组测试的存在理由是一个真发出去的 bug：提示词里让对端把结果"回派给
 * `lipeng-mac/peng`"，而 `mesh_run` 的 peer 参数要的是机器名 —— 对端 agent
 * 拿着它去派发会被 findPeer 拒绝，白费一轮。**agent 能自救，不代表指令是对的。**
 *
 * 2026-12-14 起协议的形状变了（用户拍板）：所有约束挪到**头部的事实行**，
 * 正文之后什么都不写。于是这组测试也跟着变：从"找尾句里那句话"变成"看哪几行
 * 在、哪几行不在"。这是好事 —— 行存在与否是结构，不是语气。
 */
import { strict as assert } from "node:assert";
import { readFileSync } from "node:fs";
import {
  MESSAGE_KINDS,
  REPLY_KINDS,
  REPLY_MODES,
  buildPrompt,
  expectsReply,
  isReplyKind,
  normalizeKind,
  normalizeReplyMode,
} from "./prompt.js";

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

/** 取出「回派地址: peer=X, thread=Y」里的 X。 */
function replyPeerOf(text) {
  const m = text.match(/回派地址: peer=([^,\s]+)/);
  return m ? m[1] : "";
}

/** 头部的某一行（没有则空串）。 */
function lineOf(text, label) {
  const line = String(text).split("\n").find((l) => l.startsWith(label));
  return line ?? "";
}

console.log("\n── 回派目标必须是机器名，不能是「机器名/用户」──");

test("fromMachine 存在时用它（这是最可靠的来源）", () => {
  const t = buildPrompt({ id: "t1", from: "lipeng-mac/peng", fromMachine: "lipeng-mac", task: "x", thread: "th" });
  assert.equal(replyPeerOf(t), "lipeng-mac", t);
});

test("from 里的 /用户 后缀绝不能进回派目标（就是踩过的那个 bug）", () => {
  const t = buildPrompt({ id: "t1", from: "hos/u0_a267", fromMachine: "hos", task: "x", thread: "th" });
  assert.equal(replyPeerOf(t), "hos");
  assert.ok(!replyPeerOf(t).includes("/"), "回派目标里不该有斜杠");
  assert.ok(!t.includes("peer=hos/"), t);
});

test("老版本对端没有 fromMachine 时，切掉 /user 兜底", () => {
  const t = buildPrompt({ id: "t1", from: "文超-win/86189", task: "x", thread: "th" });
  assert.equal(replyPeerOf(t), "文超-win", t);
});

test("fromMachine 是空串时也走兜底（不能因为空串就退化成空目标）", () => {
  const t = buildPrompt({ id: "t1", from: "winbox/86189", fromMachine: "   ", task: "x", thread: "th" });
  assert.equal(replyPeerOf(t), "winbox", t);
});

console.log("\n── 归一化：webhook 与 mesh 两种形状都要认 ──");

test("mesh 形状（id/from）", () => {
  const t = buildPrompt({ id: "t-abc", from: "hos/u0_a267", fromMachine: "hos", task: "干活", thread: "th-1" });
  assert.ok(t.includes("[DSH Mesh 任务 t-abc]"), t);
  assert.ok(t.includes("线程: th-1"), t);
  assert.ok(t.includes("干活"), t);
});

test("webhook 形状（deliveryId/source）也能归一化", () => {
  const t = buildPrompt({ deliveryId: "d-1", source: "somewhere", task: "干活" });
  assert.ok(t.includes("[DSH Mesh 任务 d-1]"), t);
  assert.ok(t.includes("来自: somewhere"), t);
  assert.ok(!t.includes("undefined"), `不该出现 undefined：${t}`);
});

test("没有 thread 时用 id 兜底", () => {
  const t = buildPrompt({ id: "t-9", from: "a/u", fromMachine: "a", task: "x" });
  assert.ok(t.includes("thread=t-9") || t.includes("线程: t-9"), t);
});

test("全空入参不崩，也不产出 undefined", () => {
  const t = buildPrompt({});
  assert.ok(t.includes("[DSH Mesh 任务 unknown]"), t);
  assert.ok(!t.includes("undefined"), t);
  assert.equal(replyPeerOf(t), "unknown", t);
});

test("task 正文原样保留（不被指令淹没）", () => {
  const body = "第一行\n第二行\n  缩进行";
  const t = buildPrompt({ id: "t1", from: "a/u", fromMachine: "a", task: body });
  assert.ok(t.includes(body), "正文必须逐字保留");
});

// ── 头部事实行：本条性质 / 回复对象 / 回派地址 ──
//
// 2026-12-14 之前这些意思散在尾句里（三种情况三段不同语气的话）。现在它们是
// **行**：有没有那一行就看得出要不要回、回给谁。所以断言的对象是行。
console.log("\n── 头部事实行 ──");

test("每个合法性质都能原样写进「本条性质」行", () => {
  for (const kind of MESSAGE_KINDS) {
    const t = buildPrompt({ id: "t-1", from: "hos/u0", fromMachine: "hos", thread: "T", task: "x", kind });
    assert.equal(lineOf(t, "本条性质: "), `本条性质: ${kind}`, `${kind} 没有被写进头部`);
  }
});

test("非法/缺失的 kind 按「回执 → 结果汇报，否则新任务」兜底", () => {
  const a = buildPrompt({ id: "t-1", from: "a/u", fromMachine: "a", thread: "T", task: "x", kind: "garbage" });
  assert.equal(lineOf(a, "本条性质: "), "本条性质: 新任务", a);
  const b = buildPrompt({ id: "t-1", from: "a/u", fromMachine: "a", thread: "T", task: "x", isReply: true });
  assert.equal(lineOf(b, "本条性质: "), "本条性质: 结果汇报", b);
});

test("派单（新任务/追加任务）：回复对象里同时有本机用户和发送端，并给出回派地址", () => {
  for (const kind of ["新任务", "追加任务"]) {
    const t = buildPrompt({ id: "t-1", from: "hos/u0", fromMachine: "hos", thread: "T", task: "x", kind });
    assert.equal(lineOf(t, "回复对象: "), "回复对象: 本机用户｜发送端(hos)", t);
    assert.ok(lineOf(t, "回派地址: ").includes("peer=hos, thread=T"), t);
  }
});

test("回执三类：回复对象只有本机用户，且**没有**回派地址行", () => {
  for (const kind of REPLY_KINDS) {
    const t = buildPrompt({ id: "t-1", from: "hos/u0", fromMachine: "hos", thread: "T", task: "x", kind, isReply: true });
    assert.equal(lineOf(t, "回复对象: "), "回复对象: 本机用户", `${kind} 的回复对象里不该有发送端`);
    assert.equal(lineOf(t, "回派地址: "), "", `${kind} 不该给回派地址`);
  }
});

test("回复对象是**行**而不是句子：没有「不要回派」这类祈使句（用户要求删干净）", () => {
  for (const kind of REPLY_KINDS) {
    const t = buildPrompt({ id: "t-1", from: "hos/u0", fromMachine: "hos", thread: "T", task: "x", kind, isReply: true });
    assert.ok(!/不要(再)?用 mesh_run|不要回派|回执套回执|循环/.test(t), `${kind} 仍带着劝阻句：${t}`);
  }
});

test("五个性质都不再出现正文标记【结果】/【进度】（协议已删）", () => {
  for (const kind of MESSAGE_KINDS) {
    const t = buildPrompt({ id: "t-1", from: "a/u", fromMachine: "a", thread: "T", task: "x", kind });
    assert.ok(!t.includes("【结果】"), t);
    assert.ok(!t.includes("【进度】"), t);
  }
});

test("正文之后什么都没有：最后一行就是任务正文的最后一行", () => {
  const body = "第一行\n第二行";
  const t = buildPrompt({ id: "t-1", from: "a/u", fromMachine: "a", thread: "T", task: body });
  assert.ok(t.endsWith(body), `结尾不该再有收尾句：${JSON.stringify(t.slice(-120))}`);
});

test("派单的开工确认仍然要在正文之前出现（否则对端先干活、派单方黑屏）", () => {
  const t = buildPrompt({ id: "t-1", from: "a/u", fromMachine: "a", thread: "T", task: "干活" });
  assert.ok(t.includes("收到后请先立刻回一条"), t);
  assert.ok(t.indexOf("收到后请先立刻回一条") < t.indexOf("干活"), "开工确认必须在正文之前");
});

test("回执不再被追加开工确认（回执套回执会循环）", () => {
  const t = buildPrompt({ id: "t-1", from: "a/u", fromMachine: "a", thread: "T", task: "结果", kind: "结果汇报" });
  assert.ok(!t.includes("收到后请先立刻回一条"), t);
});

test("派单方已手写开工确认时不重复追加", () => {
  const body = "收到后请先回一条「已收到」，再干活。\n查磁盘";
  const t = buildPrompt({ id: "t-1", from: "a/u", fromMachine: "a", thread: "T", task: body });
  assert.equal((t.match(/收到后请先/g) ?? []).length, 1, "模板不能和手写各来一遍");
});

// ── replyMode：只剩 report / ack ──
console.log("\n── replyMode：要不要回音由发送端声明 ──");

test("默认（不传）= report：要开工确认，也要结果回派", () => {
  const t = buildPrompt({ id: "t-1", from: "a/u", fromMachine: "a", thread: "T", task: "x" });
  assert.ok(t.includes("收到后请先立刻回一条"), t);
  assert.ok(lineOf(t, "回派地址: ").includes("kind 填「结果汇报」"), t);
});

test("显式 report 与默认逐字一致", () => {
  const a = buildPrompt({ id: "t-1", from: "a/u", fromMachine: "a", thread: "T", task: "x" });
  const b = buildPrompt({ id: "t-1", from: "a/u", fromMachine: "a", thread: "T", task: "x", replyMode: "report" });
  assert.equal(a, b);
});

test("ack：回复对象标明「只回已收到」，回派地址只给开工确认", () => {
  const t = buildPrompt({ id: "t-1", from: "a/u", fromMachine: "a", thread: "T", task: "x", replyMode: "ack" });
  assert.equal(lineOf(t, "回复对象: "), "回复对象: 本机用户｜发送端(a·只回「已收到」)", t);
  assert.ok(lineOf(t, "回派地址: ").includes("kind 填「开工确认」"), t);
  assert.ok(!lineOf(t, "回派地址: ").includes("结果汇报"), "ack 不该要求结果汇报");
});

test("ack 仍要开工确认（那是它唯一要的东西）", () => {
  const t = buildPrompt({ id: "t-1", from: "a/u", fromMachine: "a", thread: "T", task: "x", replyMode: "ack" });
  assert.ok(t.includes("收到后请先立刻回一条"), t);
});

test("none 已被删除：传进来也按 report 处理，不再有「不要回音」这一档", () => {
  const base = buildPrompt({ id: "t-1", from: "a/u", fromMachine: "a", thread: "T", task: "x" });
  const t = buildPrompt({ id: "t-1", from: "a/u", fromMachine: "a", thread: "T", task: "x", replyMode: "none" });
  assert.equal(t, base);
  assert.ok(!t.includes("不需要回音"), t);
});

test("非法值/大小写/空格一律归一化成 report", () => {
  const base = buildPrompt({ id: "t-5", from: "a/u", fromMachine: "a", thread: "T", task: "x" });
  for (const bad of ["", "  ", "REPORT", " Report ", "nope", null, undefined, 42, {}]) {
    const t = buildPrompt({ id: "t-5", from: "a/u", fromMachine: "a", thread: "T", task: "x", replyMode: bad });
    assert.equal(t, base, `replyMode=${JSON.stringify(bad)} 应回落成 report`);
  }
});

test("kind 归一化：大小写与空格不影响中文值", () => {
  const t = buildPrompt({ id: "t-1", from: "a/u", fromMachine: "a", thread: "T", task: "x", kind: "  结果汇报 " });
  assert.equal(lineOf(t, "本条性质: "), "本条性质: 结果汇报", t);
});

test("normalizeKind / isReplyKind / normalizeReplyMode 是导出函数，供 index.js 复用", () => {
  assert.equal(normalizeKind("进度汇报"), "进度汇报");
  assert.equal(normalizeKind("progress"), "");
  assert.equal(isReplyKind("开工确认"), true);
  assert.equal(isReplyKind("新任务"), false);
  assert.equal(normalizeReplyMode("ack"), "ack");
  assert.equal(normalizeReplyMode("none"), "report");
  assert.equal(normalizeReplyMode("bogus"), "report");
  assert.deepEqual(REPLY_MODES, ["report", "ack"]);
  assert.deepEqual(REPLY_KINDS, ["开工确认", "进度汇报", "结果汇报"]);
  assert.deepEqual(MESSAGE_KINDS, ["新任务", "追加任务", "开工确认", "进度汇报", "结果汇报"]);
});

// ── 统一判据 expectsReply：提示词与看门狗读同一个函数 ──
console.log("\n── 统一判据 expectsReply ──");

test("派单类：report 才等结果，ack 不等", () => {
  assert.equal(expectsReply({ kind: "新任务", replyMode: "report" }), true);
  assert.equal(expectsReply({ kind: "追加任务", replyMode: "ack" }), false);
  assert.equal(expectsReply({ replyMode: "ack" }), false);
  assert.equal(expectsReply({}), true, "缺省按 report");
  assert.equal(expectsReply({ replyMode: "none" }), false, "旧台账的 none 不等");
});

test("回执类：默认不等，只有显式 expectReply=true 才等", () => {
  for (const kind of REPLY_KINDS) {
    assert.equal(expectsReply({ kind, isReply: true }), false, kind);
    assert.equal(expectsReply({ kind, isReply: true, expectReply: true }), true, kind);
    assert.equal(expectsReply({ kind, replyMode: "report" }), false, kind + " 不应被 replyMode 带成要等");
    assert.equal(expectsReply({ kind, isReply: true, expectReply: "yes" }), false, "只认严格的 true");
  }
  assert.equal(expectsReply({ isReply: true }), false, "缺 kind 的回执按结果汇报");
});

test("回执类显式 expectReply：头部给出回派地址与发送端，kind 填结果汇报", () => {
  for (const kind of REPLY_KINDS) {
    const t = buildPrompt({ id: "t-1", from: "hos/u0", fromMachine: "hos", thread: "T", task: "x", kind, isReply: true, expectReply: true });
    assert.equal(lineOf(t, "回复对象: "), "回复对象: 本机用户｜发送端(hos)", t);
    assert.match(lineOf(t, "回派地址: "), /peer=hos, thread=T/, t);
    assert.match(lineOf(t, "回派地址: "), /这条回执需要你回话/, t);
    assert.match(lineOf(t, "回派地址: "), /kind 填「结果汇报」/, t);
  }
});

test("回执类显式 expectReply 仍不追加开工确认（回执套回执会循环）", () => {
  const t = buildPrompt({ id: "t-1", from: "hos/u0", fromMachine: "hos", thread: "T", task: "x", kind: "结果汇报", isReply: true, expectReply: true });
  assert.ok(!t.includes("收到后请先立刻回一条"), t);
});

test("派单类的 expectReply 传什么都只看 replyMode", () => {
  assert.equal(expectsReply({ kind: "新任务", replyMode: "ack", expectReply: true }), false);
  assert.equal(expectsReply({ kind: "新任务", replyMode: "report", expectReply: false }), true);
});

// ── 手动派发：用户气泡里只能是用户自己那句话 ──
//
// 真机事故（2026-10-21 splitmsg → lipeng-mac，t-d5176adbec0a）：预建会话里先注入
// 一条给 agent 的说明、再注入用户原文，结果第二条被当成「下一轮排队消息」插进
// inbox，随本轮结束被清掉 —— 用户点进去看到的是那条说明，自己发的那句话一个字
// 都没有。所以这里断言的不是措辞，是**只注入一条、内容就是原文、且必须
// kind:"user"**（kind 不是 user 会被渲染成折叠的「上下文注入」，气泡就没了）。
console.log("\n── 手动派发：气泡只放原文 ──");

function announceBlock() {
  const src = readFileSync(new URL("./index.js", import.meta.url), "utf8");
  const start = src.indexOf("if (announce?.text)");
  assert.ok(start > 0, "找不到预建会话注入 announce 的分支");
  return { src, block: src.slice(start, src.indexOf("} catch (err)", start)) };
}

test("预建会话只注入一条消息（多条时后面的会被吞掉）", () => {
  const { block } = announceBlock();
  const followups = block.match(/handle\.agent\.followup\(/g) ?? [];
  assert.equal(followups.length, 1, "连续两次 followup 时第二条会被当排队消息吞掉");
});

test("注入的内容就是原文，不加任何说明文字", () => {
  const { block } = announceBlock();
  assert.ok(/text:\s*announce\.text\s*\}/.test(block), "必须是 announce.text 原样注入");
  assert.ok(!/announce\.note/.test(announceBlock().src), "说明不能再作为第二条消息注入");
});

test("必须是 kind:\"user\"，否则被折叠成上下文注入、不成为气泡", () => {
  const { block } = announceBlock();
  assert.ok(/source:\s*\{\s*kind:\s*"user"/.test(block), "原文必须 kind:\"user\" 才渲染成正常气泡");
  assert.ok(!/kind:\s*"webhook"/.test(block), "气泡里不能掺进 webhook/notice");
});

console.log(`\n${failed === 0 ? "全部通过" : "有失败"}：${passed} 通过 / ${failed} 失败\n`);
process.exit(failed === 0 ? 0 : 1);