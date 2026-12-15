/**
 * 「检查更新」的自测：版本比较 + 向自己的发布清单问最新版本。
 *
 * 版本源已经从 npm registry 换成仓库根目录的 version.json（二改版有自己的
 * 版本线，不能去问上游那个同名包）。核心断言仍是两条**语义**：
 *   · 查不到时必须说查不到 —— 绝不能降级成「已是最新」；
 *   · 清单有多个源（直连 / 反代 / CDN）时**每个都要问**，最终取最高版本 ——
 *     只认「第一个成功的源」会让 CDN 缓存滞后把刚发的新版说成"没有更新"，
 *     那同样是假阴性。
 *
 * 全部无网络：fetch 是注入的假实现。
 *
 *   node lib/_selftest-update.mjs
 */
import { strict as assert } from "node:assert";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import {
  buildUpdateReport,
  buildUpgradeCommand,
  compareVersions,
  DEFAULT_REGISTRIES,
  fetchLatestVersion,
  MANIFEST_PATH,
  MANIFEST_URLS,
  NPM_PACKAGE,
  parseVersion,
  PLUGIN_REPO,
  pluginDirFromUrl,
  releaseAssetUrl,
  RELEASE_BASE,
  RELEASE_TAG_PREFIX,
  TARBALL_MIRROR_PREFIXES,
  updateKind,
} from "./update.js";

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

async function testAsync(name, fn) {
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

const jsonResponse = (body, status = 200) => ({
  ok: status >= 200 && status < 300,
  status,
  json: async () => body,
});

console.log("\n── 版本解析与比较 ──");

test("解析 x.y.z / v 前缀 / 预发布 / build 元数据", () => {
  assert.deepEqual(parseVersion("0.5.6"), { major: 0, minor: 5, patch: 6, pre: [] });
  assert.deepEqual(parseVersion("v1.2.3"), { major: 1, minor: 2, patch: 3, pre: [] });
  assert.deepEqual(parseVersion(" 1.2.3-beta.2 "), { major: 1, minor: 2, patch: 3, pre: ["beta", "2"] });
  assert.deepEqual(parseVersion("1.2.3+build.9"), { major: 1, minor: 2, patch: 3, pre: [] });
});

test("不是语义化版本 → null（不能假装能比）", () => {
  for (const bad of ["", "latest", "1.2", "1.2.3.4", "x.y.z", null, undefined, "1.2.x"]) {
    assert.equal(parseVersion(bad), null, JSON.stringify(bad));
  }
});

test("主/次/修订逐段比较", () => {
  assert.equal(compareVersions("0.5.6", "0.5.7"), -1);
  assert.equal(compareVersions("0.6.0", "0.5.9"), 1);
  assert.equal(compareVersions("1.0.0", "1.0.0"), 0);
  assert.equal(compareVersions("v1.0.0", "1.0.0"), 0, "v 前缀不影响比较");
});

test("预发布小于同号正式版；预发布之间按 semver 规则", () => {
  assert.equal(compareVersions("1.0.0-beta", "1.0.0"), -1);
  assert.equal(compareVersions("1.0.0", "1.0.0-rc.1"), 1);
  assert.equal(compareVersions("1.0.0-alpha", "1.0.0-beta"), -1);
  assert.equal(compareVersions("1.0.0-beta.2", "1.0.0-beta.10"), -1, "数字段按数值比");
  assert.equal(compareVersions("1.0.0-beta", "1.0.0-beta.1"), -1, "少的段更小");
});

test("任一侧无法解析 → null，不是 0", () => {
  assert.equal(compareVersions("0.5.6", "latest"), null);
  assert.equal(compareVersions("", "0.5.6"), null);
});

test("更新量级：major / minor / patch / prerelease / none", () => {
  assert.equal(updateKind("0.5.6", "1.0.0"), "major");
  assert.equal(updateKind("0.5.6", "0.6.0"), "minor");
  assert.equal(updateKind("0.5.6", "0.5.7"), "patch");
  assert.equal(updateKind("0.6.0-beta.1", "0.6.0"), "prerelease");
  assert.equal(updateKind("0.5.6", "0.5.6-rc.1"), "none", "预发布比正式版旧");
  assert.equal(updateKind("0.5.6", "0.5.6"), "none");
  assert.equal(updateKind("0.5.7", "0.5.6"), "none", "更旧不叫更新");
  assert.equal(updateKind("0.5.6", "latest"), "unknown");
});

console.log("\n── 版本源：清单在自己的发布仓库 ──");

test("清单的三个源按「直连 → ghfast 反代 → jsdelivr CDN」排列", () => {
  assert.equal(MANIFEST_URLS.length, 3, JSON.stringify(MANIFEST_URLS));
  assert.ok(MANIFEST_URLS[0].startsWith("https://raw.githubusercontent.com/" + PLUGIN_REPO + "/"), MANIFEST_URLS[0]);
  assert.ok(
    MANIFEST_URLS[1].startsWith("https://ghfast.top/https://raw.githubusercontent.com/" + PLUGIN_REPO + "/"),
    MANIFEST_URLS[1],
  );
  assert.ok(MANIFEST_URLS[2].startsWith("https://cdn.jsdelivr.net/gh/" + PLUGIN_REPO + "@"), MANIFEST_URLS[2]);
  for (const url of MANIFEST_URLS) assert.ok(url.endsWith("/" + MANIFEST_PATH), url);
  assert.equal(MANIFEST_PATH, "version.json");
});

test("DEFAULT_REGISTRIES 是 MANIFEST_URLS 的旧名：同一份常量，不会两处漂移", () => {
  assert.equal(DEFAULT_REGISTRIES, MANIFEST_URLS);
});

test("release 资产地址：plugin-v 标签 + npm 形态文件名；没有版本就不编地址", () => {
  assert.equal(
    releaseAssetUrl("0.6.0"),
    "https://github.com/Zhu-1949/dsh-plugin-mesh/releases/download/plugin-v0.6.0/dsh-plugin-mesh-0.6.0.tar.gz",
  );
  assert.equal(releaseAssetUrl(""), "");
  assert.equal(releaseAssetUrl(null), "");
  assert.equal(PLUGIN_REPO, "Zhu-1949/dsh-plugin-mesh");
  assert.equal(NPM_PACKAGE, "dsh-plugin-mesh");
  assert.equal(RELEASE_TAG_PREFIX, "plugin-v");
  assert.ok(RELEASE_BASE.endsWith("/releases"), RELEASE_BASE);
});

console.log("\n── 升级命令 / 安装目录 ──");

test("插件安装目录从 import.meta.url 推出（lib/ 的上一级，带结尾分隔符）", () => {
  // 用 pathToFileURL 现造一个本机安装路径：Windows 上不能拿 POSIX 的
  // `file:///Users/...` 去喂 fileURLToPath（没有盘符会直接抛），否则断言测的
  // 是"非法 URL 返回空串"，不是这个函数的行为。
  const entryUrl = pathToFileURL(join(tmpdir(), "dsh-profiles", "node_modules", "dsh-plugin-mesh", "lib", "index.js")).href;
  const dir = pluginDirFromUrl(entryUrl);
  assert.ok(/dsh-plugin-mesh[\\/]$/.test(dir), dir);
  assert.equal(dir.slice(0, -1).split(/[\\/]/).pop(), "dsh-plugin-mesh", dir);
});

test("升级命令用的是 release 真实资产名与 tag（与 scripts/publish-self.mjs 一致）", () => {
  const cmd = buildUpgradeCommand({ version: "0.6.0", pluginDir: "/tmp/plugin/" });
  assert.ok(cmd.includes("plugin-v0.6.0"), cmd);
  assert.ok(cmd.includes("dsh-plugin-mesh-0.6.0.tar.gz"), cmd);
  // 资产是 npm 形态（顶层 package/），解包必须 strip 掉这一层
  assert.ok(cmd.includes('tar xz --strip-components=1 -C "/tmp/plugin/"'), cmd);
  assert.ok(cmd.startsWith("curl -L https://ghfast.top/https://github.com/Zhu-1949/dsh-plugin-mesh/releases/download/"), cmd);
  assert.ok(cmd.includes(TARBALL_MIRROR_PREFIXES[0] + releaseAssetUrl("0.6.0")), cmd);
});

test("没有版本就不编一条假命令", () => {
  assert.equal(buildUpgradeCommand({ version: "", pluginDir: "/x/" }), "");
});

console.log("\n── 报告组装：失败绝不能说成「已是最新」──");

const okLatest = {
  ok: true,
  version: "0.6.0",
  registry: MANIFEST_URLS[2],
  sources: [
    { url: MANIFEST_URLS[0], version: "0.5.9" },
    { url: MANIFEST_URLS[2], version: "0.6.0" },
  ],
};

test("有新版本 → hasUpdate / kind / 链接 / 可复制命令都在", () => {
  const r = buildUpdateReport({
    current: "0.5.6",
    diskVersion: "0.5.6",
    latest: okLatest,
    pluginDir: "/p/",
    now: Date.parse("2026-10-29T00:00:00Z"),
  });
  assert.equal(r.ok, true);
  assert.equal(r.current, "0.5.6");
  assert.equal(r.latest, "0.6.0");
  assert.equal(r.comparable, true);
  assert.equal(r.hasUpdate, true);
  assert.equal(r.kind, "minor");
  assert.equal(r.versionDrift, false);
  assert.equal(r.checkedAt, "2026-10-29T00:00:00.000Z");
  assert.equal(r.repoUrl, "https://github.com/Zhu-1949/dsh-plugin-mesh");
  assert.ok(r.releaseUrl.endsWith("/releases/tag/plugin-v0.6.0"), r.releaseUrl);
  assert.ok(r.releaseUrl.startsWith(RELEASE_BASE + "/tag/"), r.releaseUrl);
  assert.equal(r.registry, MANIFEST_URLS[2], "registry 是最高版本所在的那个源");
  assert.equal(r.tarballUrl, releaseAssetUrl("0.6.0"));
  assert.deepEqual(r.sources, okLatest.sources, "问到的每个源都要带出去");
  assert.ok(r.upgradeCommand.includes("0.6.0"));
  assert.ok(r.upgradeCommand.includes('"/p/"'));
  assert.equal("npmUrl" in r, false, "版本源已经不是 npm，不能再给 npmUrl");
});

test("同版本 → 已是最新（hasUpdate=false, kind=none）", () => {
  const r = buildUpdateReport({ current: "0.6.0", latest: okLatest, pluginDir: "/p/" });
  assert.equal(r.ok, true);
  assert.equal(r.hasUpdate, false);
  assert.equal(r.kind, "none");
  assert.equal(r.comparable, true);
});

test("版本号无法比较 → comparable=false，且 hasUpdate 不能是 true", () => {
  const r = buildUpdateReport({
    current: "0.5.6",
    latest: { ok: true, version: "2026.1", registry: "x" },
  });
  assert.equal(r.ok, true);
  assert.equal(r.comparable, false);
  assert.equal(r.hasUpdate, false);
  assert.equal(r.kind, "unknown");
});

test("清单查询失败 → ok:false 且带原因；不能有 latest，也不能说没有更新", () => {
  const r = buildUpdateReport({
    current: "0.5.6",
    latest: {
      ok: false,
      error: "检查更新失败：raw.githubusercontent.com 超时（5000ms）",
      failures: ["raw.githubusercontent.com 超时（5000ms）", "cdn.jsdelivr.net HTTP 502"],
    },
  });
  assert.equal(r.ok, false);
  assert.ok(r.error.startsWith("检查更新失败"), r.error);
  assert.deepEqual(r.failures, ["raw.githubusercontent.com 超时（5000ms）", "cdn.jsdelivr.net HTTP 502"]);
  assert.equal("latest" in r, false, "没问到最新版本就不能回报 latest");
  assert.equal("hasUpdate" in r, false, "没问到就不能声称有/没有更新");
  assert.equal("tarballUrl" in r, false, "没问到就不能给下载地址");
  assert.equal(r.releaseUrl, RELEASE_BASE, "失败时只给仓库的 releases 页，不给某个 tag");
});

test("磁盘版本与进程版本不一致 → versionDrift=true（升级了没重启）", () => {
  const r = buildUpdateReport({ current: "0.5.6", diskVersion: "0.6.0", latest: okLatest });
  assert.equal(r.versionDrift, true);
  const same = buildUpdateReport({ current: "0.6.0", diskVersion: "0.6.0", latest: okLatest });
  assert.equal(same.versionDrift, false);
});

console.log("\n── 清单查询：每个源都问一遍，取最高版本 ──");

await testAsync("成功不短路：每个源都要问，最终取其中最高的版本", async () => {
  const calls = [];
  const r = await fetchLatestVersion({
    registries: ["https://a.test/version.json", "https://b.test/version.json"],
    fetchImpl: async (url) => {
      calls.push(url);
      return jsonResponse({ version: url.startsWith("https://a.test") ? "0.6.0" : "0.6.2" });
    },
  });
  assert.equal(r.ok, true);
  assert.equal(r.version, "0.6.2");
  assert.equal(r.registry, "https://b.test/version.json");
  assert.deepEqual(calls, ["https://a.test/version.json", "https://b.test/version.json"], "第一个成功也不能停");
  assert.deepEqual(r.sources, [
    { url: "https://a.test/version.json", version: "0.6.0" },
    { url: "https://b.test/version.json", version: "0.6.2" },
  ]);
  assert.deepEqual(r.failures, []);
});

await testAsync("CDN 滞后：第一个源是旧版本、第三个源是新版本 → 取新版本，registry 指向那个源", async () => {
  const [direct, mirror, cdn] = MANIFEST_URLS;
  const r = await fetchLatestVersion({
    fetchImpl: async (url) => {
      if (url === direct) return jsonResponse({ version: "0.6.0" }); // 直连还没同步到
      if (url === mirror) return jsonResponse({ error: "boom" }, 502); // 反代挂了
      if (url === cdn) return jsonResponse({ version: "0.7.0" }); // 新版本只在 CDN 上
      throw new Error(`unexpected url: ${url}`);
    },
  });
  assert.equal(r.ok, true);
  assert.equal(r.version, "0.7.0", "第一个成功的源是旧版本时，不能报成「已是最新」");
  assert.equal(r.registry, cdn, "registry 必须指向最高版本所在的那个源");
  assert.deepEqual(r.sources.map((s) => s.version), ["0.6.0", "0.7.0"], JSON.stringify(r.sources));
  assert.equal(r.failures.length, 1, JSON.stringify(r.failures));
  assert.ok(r.failures[0].includes("HTTP 502"), r.failures[0]);
});

await testAsync("一个源 HTTP 500、另一个可用 → 仍能取到可用源的版本", async () => {
  const r = await fetchLatestVersion({
    registries: ["https://a.test/latest", "https://b.test/latest"],
    fetchImpl: async (url) =>
      url.startsWith("https://a.test") ? jsonResponse({ error: "boom" }, 500) : jsonResponse({ version: "0.7.0" }),
  });
  assert.equal(r.ok, true);
  assert.equal(r.version, "0.7.0");
  assert.equal(r.registry, "https://b.test/latest");
});

await testAsync("两个源都挂 → ok:false，且每个原因都保留（能看出是谁挂了）", async () => {
  const r = await fetchLatestVersion({
    registries: ["https://a.test/latest", "https://b.test/latest"],
    fetchImpl: async (url) => {
      if (url.startsWith("https://a.test")) throw new Error("ENOTFOUND a.test");
      return jsonResponse({}, 502);
    },
  });
  assert.equal(r.ok, false);
  assert.equal(r.failures.length, 2, JSON.stringify(r.failures));
  assert.ok(r.failures[0].includes("ENOTFOUND"), r.failures[0]);
  assert.ok(r.failures[1].includes("HTTP 502"), r.failures[1]);
  assert.ok(r.error.includes("检查更新失败"), r.error);
});

await testAsync("超时要写成「超时」，不能和 HTTP 错误混为一谈", async () => {
  const timeout = Object.assign(new Error("The operation was aborted due to timeout"), { name: "TimeoutError" });
  const r = await fetchLatestVersion({
    registries: ["https://a.test/latest"],
    timeoutMs: 1234,
    fetchImpl: async () => {
      throw timeout;
    },
  });
  assert.equal(r.ok, false);
  assert.ok(r.failures[0].includes("超时（1234ms）"), r.failures[0]);
});

await testAsync("响应里没有 version → 该源不算成功，继续下一个", async () => {
  const r = await fetchLatestVersion({
    registries: ["https://a.test/latest", "https://b.test/latest"],
    fetchImpl: async (url) =>
      url.startsWith("https://a.test") ? jsonResponse({ name: "dsh-plugin-mesh" }) : jsonResponse({ version: "0.6.0" }),
  });
  assert.equal(r.ok, true);
  assert.equal(r.version, "0.6.0");
  assert.equal(r.failures.length, 1, "缺 version 的那个源要留下失败原因");
  assert.ok(r.failures[0].includes("没有 version"), r.failures[0]);
});

await testAsync("清单返回无法比较的版本 → 该源不算成功，最终报失败", async () => {
  const r = await fetchLatestVersion({
    registries: ["https://a.test/latest"],
    fetchImpl: async () => jsonResponse({ version: "2026.1" }),
  });
  assert.equal(r.ok, false);
  assert.ok(r.failures[0].includes("2026.1"), r.failures[0]);
});

await testAsync("清单里除 version 之外的字段（tag / tarball / sha256 / integrity）不影响检查更新", async () => {
  const r = await fetchLatestVersion({
    registries: ["https://a.test/version.json"],
    fetchImpl: async () =>
      jsonResponse({
        schema: 1,
        version: "0.6.0",
        tag: "plugin-v0.6.0",
        publishedAt: "2026-12-15T00:00:00Z",
        asset: "dsh-plugin-mesh-0.6.0.tar.gz",
        size: 460000,
        sha256: "a".repeat(64),
        integrity: "sha512-AAAA",
        notes: "自测用清单",
        tarball: releaseAssetUrl("0.6.0"),
      }),
  });
  assert.equal(r.ok, true);
  assert.equal(r.version, "0.6.0");
  assert.equal(r.registry, "https://a.test/version.json");
});

await testAsync("没有 fetch 的运行环境 → 说清楚无法检查，而不是静默", async () => {
  const r = await fetchLatestVersion({ fetchImpl: null, registries: [] });
  assert.equal(r.ok, false);
  assert.ok(r.error.includes("fetch"), r.error);
});

test("pendingUpgrade 原样带出：磁盘装好了但进程没重启，界面靠它给重启/重载", () => {
  const pending = { version: "0.6.0", previous: "0.5.6", restartRequired: true, reloadRequired: false, inferred: false };
  const r = buildUpdateReport({ current: "0.5.6", diskVersion: "0.6.0", latest: okLatest, pendingUpgrade: pending });
  assert.equal(r.pendingUpgrade.restartRequired, true);
  assert.equal(r.pendingUpgrade.version, "0.6.0");
  const none = buildUpdateReport({ current: "0.6.0", diskVersion: "0.6.0", latest: okLatest });
  assert.equal(none.pendingUpgrade, null);
});

console.log(`\n${failed === 0 ? "全部通过" : "有失败"}：${passed} 通过 / ${failed} 失败`);
process.exit(failed === 0 ? 0 : 1);
