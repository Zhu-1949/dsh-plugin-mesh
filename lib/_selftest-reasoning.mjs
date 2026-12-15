// Exercise the real wakeAgent function with inert host services; no model calls.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";

const source = readFileSync(new URL("./index.js", import.meta.url), "utf8");
const start = source.indexOf("async function wakeAgent(");
// 切到**下一个顶层函数**为止，而不是写死 resolveWorkspace：
// 之前写死它，一旦在两者之间插入新函数，切片就变成「多个函数声明套在括号里」，
// 直接 SyntaxError（加会话恢复时就这么炸过一次）。
const nextFn = /\n(?:async )?function [A-Za-z_$]/.exec(source.slice(start + 1));
const end = nextFn ? start + 1 + nextFn.index : -1;
assert.ok(start >= 0 && end > start, "wakeAgent source boundaries must exist");
const wake = vm.runInNewContext(`(${source.slice(start, end)})`, {
  randomUUID: () => "test-id",
  brandString: (id) => id,
  resolveWorkspace: () => "/test",
  permissionPresetFor: () => "read-only",
  createUserMessage: (message) => message,
  buildPrompt: () => "test task",
  // wakeAgent 早已改成走 buildInboundMessage（开工确认走用户气泡），这里没跟着补，
  // 于是这条自测在**升级前就已经不可运行**了（ReferenceError，不是断言失败）——
  // 一个每次都崩的测试等于没有覆盖。补上桩，让它重新真的跑起来。
  buildInboundMessage: () => "test task",
  RULE_KIND: "test", RULE_ID: "test",
});

for (const effort of ["low", "high", undefined]) {
  let captured;
  let prompted = false;
  const selection = { provider: "test-provider", model: "test-model" };
  if (effort !== undefined) selection.reasoningEffort = effort;
  const ctx = {
    agentPresets: { resolve: async () => ({ id: "standard" }), mount: async () => {} },
    workspaceRegistry: { create: async () => ({ path: "/test", attachSession: async () => {} }) },
    agentDefaultModel: { currentSelection: () => selection },
    agents: { create: async (options) => {
      captured = options.agentOptions;
      await options.setup({});
      return { agent: { session: {}, followup: () => { prompted = true; } } };
    } },
    permissionPresets: { set: () => {} },
    sessionTitle: { rename: () => {} },
  };
  await wake({ ctx }, { agentPreset: "standard" }, { id: "task-id", from: "peer" });
  assert.equal(captured.provider, selection.provider);
  assert.equal(captured.model, selection.model);
  assert.equal(captured.reasoningEffort, effort);
  assert.equal(Object.hasOwn(captured, "reasoningEffort"), effort !== undefined);
  assert.ok(prompted, "session setup must still reach followup");
  console.log(`✓ wakeAgent ${effort === undefined ? "omits unset reasoningEffort" : `preserves reasoningEffort=${effort}`}`);
}
