/**
 * 「入站回执到底会不会出现在界面上」的门禁自测。
 *
 * 与 _selftest-at-mention-host.mjs 同一套手法：把 lib/index.js 放进 VM 加载，
 * 检查 classifyInbound 与实际注入的 buildInboundMessage，不发包、不建会话、不调模型。
 *
 * 为什么值得单独一个 kit：2026-12-12 晚为修「两字符结果被长度闸门吞掉」
 * 在 bypassGates 里加了 task.isReply，副作用是**认领过的开工确认**跳过了
 * 「首声放行」，掉进 noWake 分支变成 noted-only —— 派单方界面上一声 ack 都
 * 看不到（真机 t-34182b3305e9）。用户是看着空白的对话窗发现的。
 * 这道闸门只决定「要不要醒」，改它必须被测试挡住。
 *
 *   node --experimental-vm-modules lib/_selftest-ack-visible.mjs
 */
import assert from "node:assert/strict";
import vm from "node:vm";
import { readFileSync, mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { conversationKey } from "./conversation.js";

let passed = 0;
let failed = 0;
async function test(name, fn) {
  try {
    await fn();
    passed += 1;
    console.log(`  ✓ ${name}`);
  } catch (err) {
    failed += 1;
    console.log(`  ✗ ${name}`);
    console.log(`      ${err?.message ?? err}`);
  }
}

const root = mkdtempSync(join(tmpdir(), "mesh-ack-test-"));
mkdirSync(join(root, "mesh"), { recursive: true });
writeFileSync(join(root, "mesh", "state.json"), JSON.stringify({ secret: "test-only-shared-secret" }));

const entryUrl = new URL("./index.js", import.meta.url);
const entrySource = readFileSync(entryUrl, "utf8") + "\nexport { classifyInbound, buildInboundMessage };\n";

const context = vm.createContext({
  console,
  Buffer,
  URL,
  AbortSignal,
  AbortController,
  setTimeout,
  clearTimeout,
  setInterval,
  clearInterval,
  fetch,
  process: { ...process, env: { ...process.env, DSH_HOME: root } },
});
const schema = new Proxy(() => schema, { get: () => schema });
const mocks = {
  "@deepseek-ai/schemastery": { default: schema },
  "@deepseek-ai/dsh-brand": { brandString: (value) => value },
  "@deepseek-ai/dsh-tools": { defineTool: (tool) => tool },
  "@deepseek-ai/dsh-llm": { createUserMessage: (message) => message },
};
const module = new vm.SourceTextModule(entrySource, {
  context,
  identifier: entryUrl.href,
  initializeImportMeta: (meta) => {
    meta.url = entryUrl.href;
  },
});
await module.link(async (specifier) => {
  const exports =
    mocks[specifier] ?? (await import(specifier.startsWith(".") ? new URL(specifier, entryUrl).href : specifier));
  return new vm.SyntheticModule(
    Object.keys(exports),
    function () {
      for (const key of Object.keys(exports)) this.setExport(key, exports[key]);
    },
    { context },
  );
});
await module.evaluate();
const { classifyInbound, buildInboundMessage } = module.namespace;

const config = { minTaskChars: 8, threadWindowMs: 3600000, threadCooldownMs: 0, maxWakesPerThread: 0 };
const gate = (task, threadState = new Map()) => classifyInbound(task, threadState, config, Date.now(), () => 30);

await test("认领过的开工确认必须醒 —— 界面要看得见那一声「已收到」", async () => {
  const task = {
    fromMachine: "home-ubuntu",
    thread: "th-ack-1",
    task: "已收到，预计 12 分钟内完成。",
    answers: "t-1",
    replyDeclared: true,
    isReply: true,
  };
  const verdict = gate(task);
  assert.equal(verdict.wake, true, JSON.stringify(verdict));
  assert.equal(verdict.ackFirst, true, JSON.stringify(verdict));
});

await test("同一场对话的第二声开工确认不再重复叫醒", async () => {
  const task = { fromMachine: "home-ubuntu", thread: "th-ack-2", task: "已收到，马上开始。", isReply: true };
  const state = new Map([[conversationKey(task), { ackAt: Date.now() - 1000 }]]);
  const verdict = gate(task, state);
  assert.equal(verdict.wake, false, JSON.stringify(verdict));
  assert.equal(verdict.kind, "ack-repeat");
});

await test("认领过的无标记回执也一律唤醒：2026-12-14 起没有静默投递", async () => {
  const task = {
    fromMachine: "home-ubuntu",
    thread: "th-progress-1",
    task: "进度 2/5：磁盘检查已完成，接着查网络。",
    answers: "t-2",
    isReply: true,
  };
  const verdict = gate(task);
  assert.equal(verdict.wake, true, JSON.stringify(verdict));
});

await test("没认领的开工确认（老路径）不受影响", async () => {
  const task = { fromMachine: "home-ubuntu", thread: "th-ack-3", task: "已收到，预计 3 分钟。" };
  const verdict = gate(task);
  assert.equal(verdict.wake, true, JSON.stringify(verdict));
  assert.equal(verdict.ackFirst, true, JSON.stringify(verdict));
});

await test("两字符的结果不被长度闸门吞掉", async () => {
  const task = { fromMachine: "home-ubuntu", thread: "th-17", task: "17", answers: "t-3", isReply: true };
  const verdict = gate(task);
  assert.equal(verdict.wake, true, JSON.stringify(verdict));
  assert.notEqual(verdict.ackFirst, true);
});

await test("人发起派发的回执一定投递", async () => {
  const task = { fromMachine: "home-ubuntu", thread: "th-human", task: "已收到，3 分钟内给你。", isReply: true, humanReply: true };
  const verdict = gate(task);
  assert.equal(verdict.wake, true, JSON.stringify(verdict));
});

await test("老对端照旧发 noWake: true —— 必须被忽略，消息照样唤醒", async () => {
  const task = {
    fromMachine: "home-ubuntu",
    thread: "th-legacy",
    task: "这是一条老版本发送方带来的普通长任务文本，字段 noWake 已废弃。",
    answers: "",
    replyDeclared: true,
    noWake: true,
  };
  const verdict = gate(task);
  assert.equal(verdict.wake, true, JSON.stringify(verdict));
});

await test("首声确认使用统一头部，正文原样保留，没有禁止回派的尾注", async () => {
  const raw = "已收到，预计 12 分钟内完成。";
  for (const kind of [undefined, "开工确认"]) {
    const task = { fromMachine: "windows", thread: "ack-header", task: raw, kind, isReply: true, ackFirst: true };
    const message = buildInboundMessage(task, false);
    const text = message.content[0].text;
    assert.equal(message.source.kind, "user");
    assert.match(text, /^本条性质: 开工确认$/m);
    assert.match(text, /^回复对象: 本机用户$/m);
    assert.doesNotMatch(text, /^回派地址:/m);
    assert.doesNotMatch(text, /系统转述|无需在本机执行|不要回派|收到后请先/);
    assert.ok(text.endsWith("\n\n" + raw));
  }
});

await test("明确要求回话的首声确认保留回派地址，插话也使用同一头部", async () => {
  const task = { fromMachine: "windows", thread: "ack-header", task: "已收到，请确认方案。", kind: "开工确认", isReply: true, ackFirst: true, expectReply: true };
  for (const steer of [false, true]) {
    const text = buildInboundMessage(task, steer).content[0].text;
    assert.equal(text.startsWith("【插话·立即处理】\n"), steer);
    assert.match(text, /^回复对象: 本机用户｜发送端\(windows\)$/m);
    assert.match(text, /^回派地址: peer=windows, thread=ack-header/m);
    assert.ok(text.endsWith(task.task));
    assert.doesNotMatch(text, /系统转述|不要回派/);
  }
});

await test("要求回话的确认绕过重复确认过滤，但不能绕过唤醒上限", async () => {
  const task = { fromMachine: "windows", thread: "ack-cap", task: "已收到，请确认方案。", kind: "开工确认", isReply: true, expectReply: true };
  const state = new Map([[conversationKey(task), { ackAt: Date.now() - 1000, wakesAt: [Date.now()], sessionId: "session-1" }]]);
  assert.equal(gate(task, state).wake, true);
  const verdict = classifyInbound(task, state, config, Date.now(), () => 1);
  assert.equal(verdict.wake, false);
  assert.equal(verdict.kind, "cap");
});

console.log(`\n  ${passed} passed / ${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
