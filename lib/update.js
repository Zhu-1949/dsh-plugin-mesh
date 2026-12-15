/**
 * 「检查更新」：版本比较 + 向**自己的发布清单**问一次最新版本。
 *
 * 为什么放在主机侧、而不是让浏览器直接 fetch：
 *   · 渲染层在 DSH Desktop 里有 CSP / 请求门禁，外网请求不一定发得出去；
 *   · 主机侧可以带超时、带镜像回退、带缓存，一次失败不会让整页变慢；
 *   · 失败必须能和「已是最新」区分开 —— 这是本项目最贵的一条教训
 *     （见 AGENTS.md 硬约束 1：探测失败不能被说成否定事实）。
 *
 * 版本源为什么从 npm 换成自己的仓库：
 *   · `dsh-plugin-mesh` 这个包名在 npm 上属于原作者（peng456），二改版发不上去，
 *     也不该去问 —— 上游的 0.5.27 会把本机的 0.6.x 判成「没有更新」；
 *   · 二改版必须有一条自己的版本线，否则「检查更新」要么撒谎，要么一键升级
 *     把本地补丁整体覆盖掉。
 *
 * 清单是仓库根目录的 version.json（由 scripts/publish-self.mjs 生成）：
 *   { version, tag, asset, tarball, size, sha256, integrity, publishedAt, notes }
 *
 * 所以这里只有两类结果：
 *   { ok: true,  latest: "0.6.0", ... }            —— 真的问到了
 *   { ok: false, error: "…超时…", failures: [...] } —— 没问到，原因逐条列出
 * 绝不存在「问不到 → 当作没有更新」这种降级。
 *
 * 本文件是纯函数 + 一个可注入 fetch 的查询，便于无网络单测。
 */
import { fileURLToPath } from "node:url";

/** 二改版的发布仓库：检查更新、一键升级、发布脚本都只认这一个。 */
export const PLUGIN_REPO = "Zhu-1949/dsh-plugin-mesh";
/** 包名沿用上游（用户 2026-12-15 决定）——它只是包身份，不再代表 npm 上那个包。 */
export const NPM_PACKAGE = "dsh-plugin-mesh";
export const RELEASE_TAG_PREFIX = "plugin-v";
export const MANIFEST_PATH = "version.json";
export const RELEASE_BASE = "https://github.com/" + PLUGIN_REPO + "/releases";

/**
 * 清单的三个源：同一份 version.json、三条不同的传输路径。
 *   · raw.githubusercontent.com —— 直连（国内时常超时）
 *   · ghfast.top —— 国内反代
 *   · cdn.jsdelivr.net —— CDN（有缓存，可能滞后）
 * 缓存滞后绝不能变成「已是最新」的假阴性，所以查询取**所有成功源里的最高版本**，
 * 而不是「第一个成功的源」。
 */
export const MANIFEST_URLS = [
  "https://raw.githubusercontent.com/" + PLUGIN_REPO + "/main/" + MANIFEST_PATH,
  "https://ghfast.top/https://raw.githubusercontent.com/" + PLUGIN_REPO + "/main/" + MANIFEST_PATH,
  "https://cdn.jsdelivr.net/gh/" + PLUGIN_REPO + "@main/" + MANIFEST_PATH,
];

/** 兼容旧名（自测与外部调用还在用它）。 */
export const DEFAULT_REGISTRIES = MANIFEST_URLS;

/** release 资产的下载代理：直连优先，代理按顺序兜底。 */
export const TARBALL_MIRROR_PREFIXES = [
  "https://ghfast.top/",
  "https://gh-proxy.com/",
  "https://ghproxy.net/",
];

/** 从 `import.meta.url` 推出插件安装目录（带结尾斜杠，可直接放进 tar -C）。 */
export function pluginDirFromUrl(metaUrl) {
  try {
    return fileURLToPath(new URL("../", metaUrl));
  } catch {
    return "";
  }
}

/**
 * 解析语义化版本；不是 `x.y.z[-pre][+build]` 就返回 null。
 * 返回 null 意味着「无法比较」，调用方必须把它和「相等」区分开。
 */
export function parseVersion(raw) {
  const m = /^[vV]?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/.exec(String(raw ?? "").trim());
  if (!m) return null;
  return {
    major: Number(m[1]),
    minor: Number(m[2]),
    patch: Number(m[3]),
    pre: m[4] ? m[4].split(".").filter(Boolean) : [],
  };
}

/** semver 的预发布段比较：1.0.0-beta < 1.0.0；数字段按数值、字母段按字典序。 */
function comparePrerelease(a, b) {
  if (a.length === 0 && b.length === 0) return 0;
  // 有预发布段的版本**小于**同号正式版
  if (a.length === 0) return 1;
  if (b.length === 0) return -1;
  const len = Math.max(a.length, b.length);
  for (let i = 0; i < len; i += 1) {
    const x = a[i];
    const y = b[i];
    if (x === undefined) return -1;
    if (y === undefined) return 1;
    const nx = /^\d+$/.test(x);
    const ny = /^\d+$/.test(y);
    if (nx && ny) {
      const d = Number(x) - Number(y);
      if (d !== 0) return d < 0 ? -1 : 1;
      continue;
    }
    if (nx !== ny) return nx ? -1 : 1;
    if (x !== y) return x < y ? -1 : 1;
  }
  return 0;
}

/**
 * 比较两个版本：a > b → 1，a < b → -1，相等 → 0。
 * 任一版本无法解析时返回 **null**（不是 0）—— 让调用方去说"无法比较"。
 */
export function compareVersions(a, b) {
  const pa = parseVersion(a);
  const pb = parseVersion(b);
  if (!pa || !pb) return null;
  for (const key of ["major", "minor", "patch"]) {
    if (pa[key] !== pb[key]) return pa[key] < pb[key] ? -1 : 1;
  }
  return comparePrerelease(pa.pre, pb.pre);
}

/** 更新的"量级"：用于界面上说人话（大版本 / 小版本 / 修订 / 预发布）。 */
export function updateKind(current, latest) {
  const c = parseVersion(current);
  const l = parseVersion(latest);
  if (!c || !l) return "unknown";
  if (compareVersions(latest, current) !== 1) return "none";
  if (l.major !== c.major) return "major";
  if (l.minor !== c.minor) return "minor";
  if (l.patch !== c.patch) return "patch";
  return "prerelease";
}

function hostOf(url) {
  try {
    return new URL(url).host;
  } catch {
    return String(url || "版本源");
  }
}

/**
 * 问一次最新版本。清单逐源尝试，**每条失败原因都保留**（超时 / HTTP 错误 /
 * 清单里没有 version），最终失败时一起返回，界面才有话可说。
 *
 * 成功时返回所有可用源的版本，并统一取最高那个：CDN 缓存滞后时，
 * 「第一个成功的源」会让刚发的新版看起来不存在（假阴性）。
 *
 * @returns {Promise<{ok: true, version: string, registry: string, sources: Array<{url: string, version: string}>, failures: string[]}
 *                  | {ok: false, error: string, failures: string[]}>}
 */
export async function fetchLatestVersion({
  fetchImpl = globalThis.fetch,
  timeoutMs = 5000,
  registries = DEFAULT_REGISTRIES,
} = {}) {
  if (typeof fetchImpl !== "function") {
    return { ok: false, error: "当前运行环境没有 fetch，无法检查更新", failures: [] };
  }
  const failures = [];
  const sources = [];
  for (const url of registries) {
    try {
      const signal =
        typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function"
          ? AbortSignal.timeout(timeoutMs)
          : undefined;
      const res = await fetchImpl(url, { signal, headers: { accept: "application/json" } });
      if (!res || res.ok !== true) {
        failures.push(`${hostOf(url)} HTTP ${res ? res.status : "无响应"}`);
        continue;
      }
      const doc = await res.json();
      const version = String(doc?.version ?? "").trim();
      if (!version) {
        failures.push(`${hostOf(url)} 清单里没有 version`);
        continue;
      }
      if (!parseVersion(version)) {
        failures.push(`${hostOf(url)} 返回了无法比较的版本号 ${version}`);
        continue;
      }
      sources.push({ url, version });
    } catch (err) {
      const timedOut = err?.name === "TimeoutError" || err?.name === "AbortError";
      failures.push(`${hostOf(url)} ${timedOut ? `超时（${timeoutMs}ms）` : String(err?.message ?? err)}`);
    }
  }
  if (sources.length === 0) {
    return {
      ok: false,
      failures,
      error: failures.length ? `检查更新失败：${failures.join("；")}` : "没有可用的版本源",
    };
  }
  let best = sources[0];
  for (const item of sources) {
    if (compareVersions(item.version, best.version) === 1) best = item;
  }
  return { ok: true, version: best.version, registry: best.url, sources, failures };
}

/** release 里那个安装包的直接地址（GitHub 直连，国内可用代理前缀加速）。 */
export function releaseAssetUrl(version) {
  const v = String(version ?? "").trim();
  if (!v) return "";
  return `${RELEASE_BASE}/download/${RELEASE_TAG_PREFIX}${v}/${NPM_PACKAGE}-${v}.tar.gz`;
}

/**
 * 升级命令（与 scripts/publish-self.mjs 打出来的资产一致：npm 形态，带 package/
 * 顶层目录，所以解包要 --strip-components=1）。
 *
 * 这里只给「下载并覆盖」这一条；重启、回滚与可加载校验在界面的一键升级里做 ——
 * 覆盖完不重启等于没升级（VERSION 是启动时常量）。
 */
export function buildUpgradeCommand({ version, pluginDir } = {}) {
  const v = String(version ?? "").trim();
  if (!v) return "";
  const dir = String(pluginDir ?? "").trim() || "<插件目录>";
  return `curl -L ${TARBALL_MIRROR_PREFIXES[0]}${releaseAssetUrl(v)} | tar xz --strip-components=1 -C "${dir}"`;
}

/**
 * 组装返回给界面的报告。**不抛异常、不联网**，所有字段显式传入便于测试。
 *
 * `latest.ok !== true` 时返回 ok:false 并把原因带出去；界面据此显示"检查失败"，
 * 而不是"已是最新"。
 */
export function buildUpdateReport({
  current = "",
  diskVersion = "",
  latest = null,
  pluginDir = "",
  pendingUpgrade = null,
  now = Date.now(),
} = {}) {
  const currentVersion = String(current ?? "").trim();
  const onDisk = String(diskVersion ?? "").trim();
  const report = {
    current: currentVersion,
    diskVersion: onDisk,
    /** 磁盘上已经不是进程正在跑的版本 = 升级了没重启（界面要明说） */
    versionDrift: !!onDisk && onDisk !== currentVersion,
    pluginDir: String(pluginDir ?? ""),
    checkedAt: new Date(now).toISOString(),
    repoUrl: "https://github.com/" + PLUGIN_REPO,
    releaseUrl: RELEASE_BASE,
    /** 磁盘已装好、但进程还是旧代码：界面据此给「重启 / 重载」而不是再装一次 */
    pendingUpgrade: pendingUpgrade && typeof pendingUpgrade === "object" ? pendingUpgrade : null,
  };

  if (!latest || latest.ok !== true) {
    return {
      ok: false,
      ...report,
      error: String(latest?.error || "没有可用的版本源"),
      failures: Array.isArray(latest?.failures) ? latest.failures : [],
    };
  }

  const latestVersion = String(latest.version);
  const cmp = compareVersions(latestVersion, currentVersion);
  const comparable = cmp !== null;
  return {
    ok: true,
    ...report,
    latest: latestVersion,
    registry: String(latest.registry || ""),
    /** 多源里其它可用源也带出去，界面/日志才有"到底问到了几处"的证据 */
    sources: Array.isArray(latest.sources) ? latest.sources : [],
    /** false = 版本号无法比较（界面必须说"无法比较"，不能说"已是最新"） */
    comparable,
    /** 只有明确比较出「更新」才是 true */
    hasUpdate: comparable ? cmp === 1 : false,
    kind: comparable ? updateKind(currentVersion, latestVersion) : "unknown",
    releaseUrl: `${RELEASE_BASE}/tag/${RELEASE_TAG_PREFIX}${latestVersion}`,
    tarballUrl: releaseAssetUrl(latestVersion),
    upgradeCommand: buildUpgradeCommand({ version: latestVersion, pluginDir }),
  };
}
