/**
 * 派单超时兜底的**接线**自测：`lib/watchdog.js` 的纯函数单测只覆盖了判定
 * （该不该提醒、提醒什么阶段），没有覆盖那一段真的会出错的地方 ——
 * 提醒到底投没投进**派单方那个会话**、投的时候有没有被误导成一条新任务。
 *
 * 这里与 `_selftest-at-mention-host.mjs` 同一套手法：把 lib/index.js 放进 VM
 * 里加载（裸 import 会因为没有 @deepseek-ai/dsh-tools 而失败），把
 * `sweepWatchdog` 暴露出来直接驱动。不装 DSH、不调模型、不出网。
 *
 * 盯住的是这几处：
 *   · 提醒进的是 originSession 那个会话，不是新会话、不是别的会话；
 *   · 正文**没有**被 buildPrompt 包装成派单提示（否则 agent 会以为又来一单活）；
 *   · 会话在跑任务时用插话前缀，空闲时不用；
 *   · 记账先于投递（投递抛错也不能重复提醒）；
 *   · replyMode=ack/none、ok:false、没有 originSession 的派发都各有明确归宿。
 *
 *   node --experimental-vm-modules lib/_selftest-watchdog-wire.mjs
 */
import assert from "node:assert/strict";
import http from "node:http";
import vm from "node:vm";
import { readFileSync } from "node:fs";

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

const entryUrl = new URL("./index.js", import.meta.url);
const entrySource =
  readFileSync(entryUrl, "utf8") + "\nexport { sweepWatchdog, watchdogMessage };\n";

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
  // uptime 固定成 1 小时：sweepWatchdog 只扫「本进程生命周期内」派出的单
  // （index.js 的 PROCESS_STARTED_AT = now - uptime*1000），不伪造这一项就造不出
  // 「已经超时、又确实属于本次进程」的记录。
  process: { ...process, env: { ...process.env }, uptime: () => 3600 },
});
const schema = new Proxy(() => schema, { get: () => schema });
const mocks = {
  "@deepseek-ai/schemastery": { default: schema },
  "@deepseek-ai/dsh-brand": { brandString: (value) => value },
  "@deepseek-ai/dsh-tools": { defineTool: (tool) => tool },
  "@deepseek-ai/dsh-llm": { createUserMessage: (message) => message },
};
const mod = new vm.SourceTextModule(entrySource, {
  context,
  identifier: entryUrl.href,
  initializeImportMeta: (meta) => {
    meta.url = entryUrl.href;
  },
});
await mod.link(async (specifier) => {
  const exports =
    mocks[specifier] ??
    (await import(specifier.startsWith(".") ? new URL(specifier, entryUrl).href : specifier));
  return new vm.SyntheticModule(
    Object.keys(exports),
    function () {
      for (const key of Object.keys(exports)) this.setExport(key, exports[key]);
    },
    { context },
  );
});
await mod.evaluate();
const { sweepWatchdog } = mod.namespace;

const textOf = (message) =>
  (message?.content ?? [])
    .filter((b) => b?.type === "text")
    .map((b) => b.text)
    .join("\n");

/** 造一条「刚派出、什么都没收到」的发件箱记录。 */
function dispatched(extra = {}) {
  return {
    id: "t-aaaa00000001",
    thread: "wd-test-1",
    toMachine: "ubuntu",
    at: new Date().toISOString(),
    ok: true,
    status: 200,
    remoteStatus: "dispatched",
    answers: "",
    replyDeclared: true,
    replyMode: "report",
    originSession: "session-1",
    ...extra,
  };
}

/** 一个会记录投递的假会话。 */
function fakeAgent({ running = false } = {}) {
  const got = { followup: [], steer: [] };
  return {
    got,
    status: running ? "running" : "idle",
    followup: (m) => got.followup.push(m),
    steer: (m) => got.steer.push(m),
  };
}

function makeCtx(sessions = {}) {
  const warned = [];
  const logged = [];
  return {
    warned,
    logged,
    ctx: {
      get: (key) => (key === "agents" ? { get: (id) => sessions[id] ?? undefined } : undefined),
    },
    warn: (m) => warned.push(String(m)),
    log: (m) => logged.push(String(m)),
  };
}

const CONFIG = { watchdogTimeoutMs: 5 * 60_000, agentPreset: "default" };

/** 把时刻推到阈值之后：直接改记录的 at（比等 5 分钟现实）。 */
const aged = (rec, ms = 6 * 60_000) => {
  rec.at = new Date(Date.now() - ms).toISOString();
  return rec;
};

/** 跑一次巡检。 */
function sweep({ ctx, outbound, config = CONFIG, waker = { ready: false }, warn, log, onHistoryChange = () => {}, discovery }) {
  return sweepWatchdog(ctx, {
    outbound,
    config,
    waker,
    log: log ?? (() => {}),
    warn: warn ?? (() => {}),
    onHistoryChange,
    discovery,
  });
}

console.log("\n── 提醒投到哪里、长什么样 ──");

await test("会话还在 → 提醒进 originSession 那个会话（followup）", async () => {
  const agent = fakeAgent();
  const env = makeCtx({ "session-1": agent });
  await sweep({ ...env, outbound: [aged(dispatched())] });
  assert.equal(agent.got.followup.length, 1, "应当刚好投一条");
  assert.equal(agent.got.steer.length, 0, "会话空闲，不该插话");
});

await test("会话在跑任务 → 插话（steer），带插话前缀", async () => {
  const agent = fakeAgent({ running: true });
  const env = makeCtx({ "session-1": agent });
  await sweep({ ...env, outbound: [aged(dispatched())] });
  assert.equal(agent.got.steer.length, 1);
  assert.match(textOf(agent.got.steer[0]), /^【插话·立即处理】/);
});

await test("正文自我声明「不是对端发来的消息」", async () => {
  const agent = fakeAgent();
  const env = makeCtx({ "session-1": agent });
  await sweep({ ...env, outbound: [aged(dispatched())] });
  const text = textOf(agent.got.followup[0]);
  assert.match(text, /不是对端发来的消息/, text);
});

await test("★ 正文没有被 buildPrompt 包装成派单提示（agent 才不会当成新任务）", async () => {
  const agent = fakeAgent();
  const env = makeCtx({ "session-1": agent });
  await sweep({ ...env, outbound: [aged(dispatched())] });
  const text = textOf(agent.got.followup[0]);
  assert.doesNotMatch(text, /做完后用 mesh_run 把结果回派/, "提醒不能带派单尾句");
  assert.doesNotMatch(text, /收到后请先立刻回一条/, "提醒不能带开工确认要求");
  assert.match(text, /不要因为收到这条提醒/, "要明确禁止「照着提醒再派一遍」");
});

await test("消息是本地用户气泡（source.kind=user），不是 mesh task", async () => {
  const agent = fakeAgent();
  const env = makeCtx({ "session-1": agent });
  await sweep({ ...env, outbound: [aged(dispatched())] });
  const message = agent.got.followup[0];
  assert.equal(message.source?.kind, "user", "走用户气泡，agent 才不会把它当派单");
  assert.equal(message.content?.[0]?.type, "text");
});

console.log("\n── 记账先于投递 ──");

await test("投递成功后记录上留下 watchdogPhase / watchdogAt", async () => {
  const agent = fakeAgent();
  const env = makeCtx({ "session-1": agent });
  const rec = aged(dispatched());
  await sweep({ ...env, outbound: [rec] });
  assert.equal(rec.watchdogPhase, "no-reply");
  assert.ok(rec.watchdogAt, "要记时刻");
});

await test("★ 投递抛错也不重发：记账已经写掉了", async () => {
  const boom = {
    status: "idle",
    followup: () => {
      throw new Error("会话炸了");
    },
  };
  const env = makeCtx({ "session-1": boom });
  const rec = aged(dispatched());
  const outbound = [rec];
  await sweep({ ...env, outbound });
  assert.equal(rec.watchdogPhase, "no-reply", "记账必须在投递之前");
  // 再扫一遍：同一阶段不该再被挑中
  const agent = fakeAgent();
  const again = makeCtx({ "session-1": agent });
  await sweep({ ...again, outbound });
  assert.equal(agent.got.followup.length, 0, "同一阶段只提醒一次");
});

await test("投递抛错会 warn 出来，不是静默失败", async () => {
  const boom = { status: "idle", followup: () => { throw new Error("会话炸了"); } };
  const env = makeCtx({ "session-1": boom });
  await sweep({ ...env, outbound: [aged(dispatched())] });
  assert.match(env.warned.join("\n"), /投递失败|会话炸了/, env.warned.join("\n"));
});

console.log("\n── 进度报告把时钟往后推（接线层面）──");

await test("★ 对端还在报进度 → 不催；进度静默超时 → 才催，且措辞是「最后一份进度」", async () => {
  const agent = fakeAgent();
  const env = makeCtx({ "session-1": agent });
  const rec = aged(dispatched());
  rec.ackAt = new Date(Date.now() - 6 * 60_000).toISOString();
  rec.progressAt = new Date(Date.now() - 60_000).toISOString();

  await sweep({ ...env, outbound: [rec] });
  assert.equal(
    agent.got.followup.length + agent.got.steer.length,
    0,
    "一分钟前还在报进度的单不是「没回音」，催了就是误报",
  );
  assert.equal(rec.watchdogPhase, undefined);

  rec.progressAt = new Date(Date.now() - 6 * 60_000).toISOString();
  await sweep({ ...env, outbound: [rec] });
  const texts = [...agent.got.followup, ...agent.got.steer].map(textOf);
  assert.equal(texts.length, 1, "进度停摆该催一次");
  assert.match(texts[0], /最后一份进度/, texts[0]);
  assert.equal(rec.watchdogPhase, "result-missing");
});

await test("催过之后进度再动，也不会把同一条反复催（每阶段一次）", async () => {
  const agent = fakeAgent();
  const env = makeCtx({ "session-1": agent });
  const rec = aged(dispatched());
  rec.ackAt = new Date(Date.now() - 9 * 60_000).toISOString();
  rec.progressAt = new Date(Date.now() - 7 * 60_000).toISOString();
  await sweep({ ...env, outbound: [rec] });
  assert.equal(agent.got.followup.length, 1);
  rec.progressAt = new Date(Date.now() - 6 * 60_000).toISOString();
  await sweep({ ...env, outbound: [rec] });
  assert.equal(agent.got.followup.length, 1, "同一阶段不能因为进度更新再来一条");
});

console.log("\n── 提醒不到人时必须说出来 ──");

await test("没有 originSession → warn，提示手动看 mesh_tasks", async () => {
  const env = makeCtx({});
  const rec = aged(dispatched({ originSession: "" }));
  await sweep({ ...env, outbound: [rec] });
  assert.match(env.warned.join("\n"), /mesh_tasks/);
  assert.equal(rec.watchdogPhase, "no-reply", "仍然记账，不反复刷警告");
});

await test("会话既不在也恢复不了 → warn 说清「提醒未送达」", async () => {
  const env = makeCtx({});
  await sweep({ ...env, outbound: [aged(dispatched())] });
  assert.match(env.warned.join("\n"), /未送达/);
});

console.log("\n── 恢复会话的路径 ──");

function resumableWaker({ fail = false } = {}) {
  const delivered = [];
  const waker = {
    ready: true,
    ctx: {
      agents: {
        resume: async () => {
          if (fail) throw new Error("resume 挂了");
          return {
            agent: {
              status: "idle",
              followup: (m) => delivered.push(m),
              steer: (m) => delivered.push(m),
            },
            dispose: async () => {},
          };
        },
      },
      agentPresets: { resolve: async (id) => ({ id }), mount: async () => {} },
      agentDefaultModel: { currentSelection: () => ({ provider: "p", model: "m" }) },
      permissionPresets: { set: () => {} },
    },
  };
  return { waker, delivered };
}

await test("原会话不在 → 恢复它，提醒仍进那个会话", async () => {
  const env = makeCtx({});
  const { waker, delivered } = resumableWaker();
  await sweep({ ...env, outbound: [aged(dispatched())], waker });
  assert.equal(delivered.length, 1, "恢复后要投一条");
  const text = textOf(delivered[0]);
  assert.match(text, /不是对端发来的消息/);
  assert.doesNotMatch(text, /做完后用 mesh_run 把结果回派/, "恢复路径也不能包装成派单");
});

await test("恢复失败 → warn，不静默", async () => {
  const env = makeCtx({});
  const { waker } = resumableWaker({ fail: true });
  await sweep({ ...env, outbound: [aged(dispatched())], waker });
  assert.match(env.warned.join("\n"), /resume 挂了|投递失败/);
});

console.log("\n── 不该提醒的派发（端到端接线，不只纯函数）──");

await test("replyMode=none 的派发超时也不提醒", async () => {
  const agent = fakeAgent();
  const env = makeCtx({ "session-1": agent });
  await sweep({ ...env, outbound: [aged(dispatched({ replyMode: "none" }))] });
  assert.equal(agent.got.followup.length, 0);
});

await test("replyMode=ack（只要开工确认）超时也不提醒", async () => {
  const agent = fakeAgent();
  const env = makeCtx({ "session-1": agent });
  await sweep({ ...env, outbound: [aged(dispatched({ replyMode: "ack" }))] });
  assert.equal(agent.got.followup.length, 0);
});

await test("ok:false（没送达）不提醒 —— 当场就知道了", async () => {
  const agent = fakeAgent();
  const env = makeCtx({ "session-1": agent });
  await sweep({ ...env, outbound: [aged(dispatched({ ok: false }))] });
  assert.equal(agent.got.followup.length, 0);
});

await test("结果已回来（resultAt）不提醒", async () => {
  const agent = fakeAgent();
  const env = makeCtx({ "session-1": agent });
  await sweep({ ...env, outbound: [aged(dispatched({ resultAt: new Date().toISOString() }))] });
  assert.equal(agent.got.followup.length, 0);
});

await test("★ 只有开工确认（ackAt）→ 仍然提醒，且正文点明 ack 不等于做完", async () => {
  const agent = fakeAgent();
  const env = makeCtx({ "session-1": agent });
  const rec = dispatched({ ackAt: new Date(Date.now() - 6 * 60_000).toISOString() });
  await sweep({ ...env, outbound: [rec] });
  assert.equal(agent.got.followup.length, 1, "这正是 replyAt 单字段实现的致命盲区");
  assert.match(textOf(agent.got.followup[0]), /不说明它做完了/);
  assert.equal(rec.watchdogPhase, "result-missing");
});

await test("没到阈值 → 一条都不投", async () => {
  const agent = fakeAgent();
  const env = makeCtx({ "session-1": agent });
  await sweep({ ...env, outbound: [dispatched()] });
  assert.equal(agent.got.followup.length, 0);
});

await test("★ 对端承诺了 15 分钟 → 第 6 分钟不催，第 16 分钟才催（接线层面）", async () => {
  const agent = fakeAgent();
  const env = makeCtx({ "session-1": agent });
  const rec = dispatched({
    at: new Date(Date.now() - 6 * 60_000).toISOString(),
    ackAt: new Date(Date.now() - 6 * 60_000).toISOString(),
    ackEtaMs: 15 * 60_000,
  });
  await sweep({ ...env, outbound: [rec] });
  assert.equal(agent.got.followup.length, 0, "还没到它自己承诺的工期，催了就是误报");

  const later = dispatched({
    at: new Date(Date.now() - 17 * 60_000).toISOString(),
    ackAt: new Date(Date.now() - 17 * 60_000).toISOString(),
    ackEtaMs: 15 * 60_000,
  });
  await sweep({ ...env, outbound: [later] });
  assert.equal(agent.got.followup.length, 1, "超过承诺工期就要催");
  assert.match(textOf(agent.got.followup[0]), /承诺的工期是 15 分钟/);
});

await test("★ 回执类默认不催：结果汇报/进度汇报/开工确认超时都一条不投", async () => {
  for (const kind of ["开工确认", "进度汇报", "结果汇报"]) {
    const agent = fakeAgent();
    const env = makeCtx({ "session-1": agent });
    await sweep({ ...env, outbound: [aged(dispatched({ kind, replyMode: "report", ackAt: new Date().toISOString() }))] });
    assert.equal(agent.got.followup.length + agent.got.steer.length, 0, kind + " 默认不该催");
  }
});

await test("★ 回执类显式 expectReply=true → 超时照样催（看门狗和提示词同一个判据）", async () => {
  const agent = fakeAgent();
  const env = makeCtx({ "session-1": agent });
  await sweep({ ...env, outbound: [aged(dispatched({ kind: "结果汇报", replyMode: "report", expectReply: true }))] });
  assert.equal(agent.got.followup.length, 1);
  assert.match(textOf(agent.got.followup[0]), /完全没有回音/);
});

await test("watchdogTimeoutMs=0（关掉兜底）→ 一条都不投", async () => {
  const agent = fakeAgent();
  const env = makeCtx({ "session-1": agent });
  await sweep({ ...env, outbound: [aged(dispatched())], config: { watchdogTimeoutMs: 0 } });
  assert.equal(agent.got.followup.length, 0);
});

await test("本进程启动之前派出去的单不提醒（重启不翻旧账）", async () => {
  const agent = fakeAgent();
  const env = makeCtx({ "session-1": agent });
  const rec = dispatched({ at: new Date(Date.now() - 2 * 60 * 60_000).toISOString() });
  await sweep({ ...env, outbound: [rec] });
  assert.equal(agent.got.followup.length, 0);
});

await test("发件箱里混着垃圾记录也不崩", async () => {
  const agent = fakeAgent();
  const env = makeCtx({ "session-1": agent });
  const outbound = [null, 42, "x", {}, aged(dispatched())];
  await sweep({ ...env, outbound });
  assert.equal(agent.got.followup.length, 1, "该提醒的那条仍然要提醒");
});

// ── 方案 A：到期时先问对端（真起一个 HTTP 服务，走完整条链路）──
//
// 这一段必须走真 HTTP：要验的正是「探到什么就说什么」，把 fetch 打桩等于只测了
// 自己写的 if 树。所以下面起一个只回答 /mesh/v1/tasks 的假对端。
console.log("\n── 方案 A：先问对端，再决定说什么 ──");

/** 起一个假对端；answer(url) 返回它的回答体。 */
async function fakePeer(answer) {
  const hits = [];
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, "http://localhost");
    hits.push(url.pathname + url.search);
    if (url.pathname !== "/mesh/v1/tasks") {
      res.statusCode = 404;
      res.end("{}");
      return;
    }
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify(answer(url) ?? { ok: true, tasks: [] }));
  });
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  const port = server.address().port;
  return {
    hits,
    discovery: { peers: () => [{ machine: "ubuntu", endpoints: [{ host: "127.0.0.1", port, transport: "lan" }] }] },
    close: () => new Promise((done) => server.close(done)),
  };
}

const CONFIG_PROBE = { ...CONFIG, watchdogProbeMs: 60_000 };

await test("对端还在 running → 只通报「还在跑」，不报超时，且同一单只发一次", async () => {
  const peer = await fakePeer(() => ({ ok: true, tasks: [{ id: "t-aaaa00000001", agentStatus: "running" }] }));
  try {
    const agent = fakeAgent();
    const env = makeCtx({ "session-1": agent });
    const rec = aged(dispatched());
    await sweep({ ...env, outbound: [rec], config: CONFIG_PROBE, discovery: peer.discovery });
    assert.equal(agent.got.followup.length, 1, "应当通报一次");
    const text = textOf(agent.got.followup[0]);
    assert.match(text, /还在执行/);
    assert.doesNotMatch(text, /完全没有回音/, "对端还在跑，不能按失联说");
    assert.equal(rec.watchdogPhase, "alive", "阶段要记成 alive");

    // 下一轮还在跑 → 什么都不投。这才是这条改动真正要的效果：不打扰。
    await sweep({ ...env, outbound: [rec], config: CONFIG_PROBE, discovery: peer.discovery });
    assert.equal(agent.got.followup.length, 1, "同一单不再通报第二次");
    assert.ok(
      peer.hits.some((h) => h.includes("ids=t-aaaa00000001")) || rec.lastProbe,
      "探测请求要带上 ids（或被节流用上缓存）",
    );
  } finally {
    await peer.close();
  }
});

await test("对端已 idle → 第一次只记账，第二次才喊（避开「刚结束一轮、结果还在路上」）", async () => {
  const peer = await fakePeer(() => ({ ok: true, tasks: [{ id: "t-aaaa00000001", agentStatus: "idle" }] }));
  try {
    const agent = fakeAgent();
    const env = makeCtx({ "session-1": agent });
    const rec = aged(dispatched());
    await sweep({ ...env, outbound: [rec], config: CONFIG_PROBE, discovery: peer.discovery });
    assert.equal(agent.got.followup.length, 0, "单次 idle 不足以定罪");
    assert.equal(rec.lastProbeKind, "idle");

    await sweep({ ...env, outbound: [rec], config: CONFIG_PROBE, discovery: peer.discovery });
    assert.equal(agent.got.followup.length, 1, "连续两次 idle 才喊");
    assert.match(textOf(agent.got.followup[0]), /已经空闲/);
  } finally {
    await peer.close();
  }
});

await test("对端记录里已有 resultAt → 说「结果没送到你这边」", async () => {
  const peer = await fakePeer(() => ({
    ok: true,
    tasks: [{ id: "t-aaaa00000001", agentStatus: "idle", resultAt: "2026-12-14T04:20:00.000Z" }],
  }));
  try {
    const agent = fakeAgent();
    const env = makeCtx({ "session-1": agent });
    await sweep({ ...env, outbound: [aged(dispatched())], config: CONFIG_PROBE, discovery: peer.discovery });
    assert.equal(agent.got.followup.length, 1);
    const text = textOf(agent.got.followup[0]);
    assert.match(text, /已经出了结果/);
    assert.match(text, /不要重新派一单/);
  } finally {
    await peer.close();
  }
});

await test("对端连不上 → 退回本地判断，正文说明「没问到」", async () => {
  const agent = fakeAgent();
  const env = makeCtx({ "session-1": agent });
  const dead = { peers: () => [{ machine: "ubuntu", endpoints: [{ host: "127.0.0.1", port: 9, transport: "lan" }] }] };
  await sweep({ ...env, outbound: [aged(dispatched())], config: CONFIG_PROBE, discovery: dead });
  assert.equal(agent.got.followup.length, 1, "问不到也要照旧提醒");
  const text = textOf(agent.got.followup[0]);
  assert.match(text, /本地探不到对端状态/);
  assert.match(text, /按本地台账判断/);
});

await test("watchdogProbeMs=0 → 完全不探测，退回老行为", async () => {
  const peer = await fakePeer(() => ({ ok: true, tasks: [{ id: "t-aaaa00000001", agentStatus: "running" }] }));
  try {
    const agent = fakeAgent();
    const env = makeCtx({ "session-1": agent });
    await sweep({
      ...env,
      outbound: [aged(dispatched())],
      config: { ...CONFIG, watchdogProbeMs: 0 },
      discovery: peer.discovery,
    });
    assert.equal(peer.hits.length, 0, "关掉就不该发请求");
    assert.equal(agent.got.followup.length, 1);
    assert.match(textOf(agent.got.followup[0]), /完全没有回音/);
  } finally {
    await peer.close();
  }
});

console.log(
  failed === 0
    ? `\n全部通过：${passed} 条`
    : `\n有失败：${passed} 通过 / ${failed} 失败`,
);
process.exit(failed === 0 ? 0 : 1);
