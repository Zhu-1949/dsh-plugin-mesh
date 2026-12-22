/**
 * 「系统代理」纯逻辑自测（不联网、不启 sidecar）。
 * 跑法：node lib/_selftest-tsnet-proxy.mjs
 */
import assert from "node:assert/strict";
import {
  SYSTEM_PROXY_PROTOCOLS,
  normalizeSystemProxy,
  systemProxyView,
  systemProxyUrl,
  sidecarEnv,
  channelSignature,
  TsnetNode,
} from "./tsnet/manager.js";

let passed = 0;
let failed = 0;
function check(label, fn) {
  try {
    fn();
    console.log(`  ✓ ${label}`);
    passed += 1;
  } catch (err) {
    console.log(`  ✗ ${label}\n      ${err.message}`);
    failed += 1;
  }
}

console.log("\n── 系统代理：规范化与视图 ──");

check("协议候选是 http / https / socks5", () => {
  assert.deepEqual([...SYSTEM_PROXY_PROTOCOLS].sort(), ["http", "https", "socks5"]);
});

check("默认值：未启用、http、空主机、端口 0", () => {
  assert.deepEqual(normalizeSystemProxy(), { enabled: false, protocol: "http", host: "", port: 0, username: "", password: "" });
});

check("规范化：去空白、协议小写、字符串端口转整数", () => {
  assert.deepEqual(normalizeSystemProxy({ enabled: true, protocol: "SOCKS5", host: " 10.0.0.5 ", port: "7890", username: " user ", password: " pw " }), {
    enabled: true, protocol: "socks5", host: "10.0.0.5", port: 7890, username: "user", password: " pw ",
  });
});

check("协议非法回落 http；端口越界/非整数归 0", () => {
  assert.equal(normalizeSystemProxy({ protocol: "ftp" }).protocol, "http");
  assert.equal(normalizeSystemProxy({ port: 70000 }).port, 0);
  assert.equal(normalizeSystemProxy({ port: "abc" }).port, 0);
  assert.equal(normalizeSystemProxy({ port: 0 }).port, 0);
});

check("视图只给 hasPassword，绝不带 password 字段（JSON 里也搜不到密码）", () => {
  const v = systemProxyView({ enabled: true, protocol: "https", host: "h", port: 1, username: "u", password: "top-secret" });
  assert.equal(v.hasPassword, true);
  assert.equal("password" in v, false);
  assert.equal(JSON.stringify(v).includes("top-secret"), false);
  assert.equal(systemProxyView({}).hasPassword, false);
});

check("systemProxyUrl：无账号密码的最简形式", () => {
  assert.equal(systemProxyUrl({ enabled: true, protocol: "http", host: "192.168.1.250", port: 7897 }), "http://192.168.1.250:7897");
});

check("systemProxyUrl：账号/密码按 URL 组件转义；只有账号也行", () => {
  assert.equal(
    systemProxyUrl({ enabled: true, protocol: "http", host: "p", port: 1, username: "user name", password: "p@ss word:/" }),
    "http://user%20name:p%40ss%20word%3A%2F@p:1",
  );
  assert.equal(systemProxyUrl({ enabled: true, protocol: "http", host: "p", port: 1, username: "user" }), "http://user@p:1");
});

check("systemProxyUrl：IPv6 主机加方括号；空主机或端口返回空串", () => {
  assert.equal(systemProxyUrl({ enabled: true, protocol: "socks5", host: "2001:db8::1", port: 7897 }), "socks5://[2001:db8::1]:7897");
  assert.equal(systemProxyUrl({ enabled: true, host: "", port: 7897 }), "");
  assert.equal(systemProxyUrl({ enabled: true, host: "h", port: 0 }), "");
});

console.log("\n── sidecar 环境变量 ──");

check("禁用时把宿主继承的 8 个代理变量全清掉（大小写都清），其它变量保留", () => {
  const base = { PATH: "/bin", HTTP_PROXY: "http://a", HTTPS_PROXY: "http://b", ALL_PROXY: "socks5://c", NO_PROXY: "*", http_proxy: "http://d", https_proxy: "http://e", all_proxy: "socks5://f", no_proxy: "x" };
  const env = sidecarEnv(base, { enabled: false });
  for (const k of ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY", "http_proxy", "https_proxy", "all_proxy", "no_proxy"]) assert.equal(env[k], undefined, k);
  assert.equal(env.PATH, "/bin");
  assert.equal(base.HTTP_PROXY, "http://a", "不能改调用方的原对象");
});

check("启用时六个代理变量都设成同一 URL，NO_PROXY 含 localhost/127.0.0.1/::1", () => {
  const env = sidecarEnv({ PATH: "/bin", HTTP_PROXY: "old", no_proxy: "old" }, { enabled: true, protocol: "http", host: "192.168.1.250", port: 7897 });
  for (const k of ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "http_proxy", "https_proxy", "all_proxy"]) assert.equal(env[k], "http://192.168.1.250:7897", k);
  assert.equal(env.NO_PROXY, "localhost,127.0.0.1,::1");
  assert.equal(env.no_proxy, env.NO_PROXY);
  assert.equal(env.PATH, "/bin");
});

check("启用时带账号密码的 URL 进入 env（转义过）", () => {
  const env = sidecarEnv({}, { enabled: true, protocol: "socks5", host: "h", port: 1080, username: "u", password: "p" });
  assert.equal(env.ALL_PROXY, "socks5://u:p@h:1080");
});

check("启用但 host/port 不完整时不设（不产生空 URL）", () => {
  const env = sidecarEnv({ HTTP_PROXY: "old" }, { enabled: true, host: "", port: 0 });
  assert.equal(env.HTTP_PROXY, undefined);
});

console.log("\n── 签名（换代理要重建 sidecar）──");

check("代理启用且值变化 → channelSignature 变；禁用时改代理字段不影响签名", () => {
  const base = { authKey: "k", controlUrl: "", hostname: "h" };
  const off = channelSignature(base);
  assert.equal(channelSignature({ ...base, systemProxy: { enabled: false, host: "x", port: 1 } }), off);
  const on = channelSignature({ ...base, systemProxy: { enabled: true, protocol: "http", host: "a", port: 1 } });
  assert.notEqual(on, off);
  assert.notEqual(channelSignature({ ...base, systemProxy: { enabled: true, protocol: "http", host: "b", port: 1 } }), on);
  assert.notEqual(channelSignature({ ...base, systemProxy: { enabled: true, protocol: "http", host: "a", port: 1, password: "p" } }), on);
  assert.equal(channelSignature({ ...base, systemProxy: { enabled: true, protocol: "http", host: "a", port: 1 } }), on);
});

check("TsnetNode 的 signature 把 channel.systemProxy 纳入（供 startTailnetChannel 比较）", () => {
  const mk = (systemProxy) => new TsnetNode({ channel: { id: "t", label: "T", authKey: "", controlUrl: "", hostname: "", systemProxy }, machineName: "m" });
  const a = mk({ enabled: false });
  const b = mk({ enabled: true, protocol: "http", host: "1.2.3.4", port: 8080 });
  assert.notEqual(a.signature, b.signature);
});

console.log(`\n结果：${passed} 通过，${failed} 失败\n`);
process.exit(failed === 0 ? 0 : 1);
