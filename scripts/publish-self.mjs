#!/usr/bin/env node
/**
 * 发布到自己的仓库：Zhu-1949/dsh-plugin-mesh
 *
 * 一条命令把当前工作区变成「其它设备点检查更新就能装到」的一份新版本：
 *
 *   GH_TOKEN=... node scripts/publish-self.mjs [--dry-run] [--skip-push]
 *
 * 顺序（每一步失败都会立刻停，绝不产生"仓库里说 0.6.0、资产却是 0.5.9"的错位）：
 *   1. 校验版本号：package.json 与 lib/index.js 的 VERSION 必须一致。
 *   2. npm pack 出 **npm 形态**的包（顶层 package/ 目录 + files 白名单），
 *      与一键升级的解包路径（stripComponents:1）严格对齐。
 *   3. 算 sha256（十六进制，给清单）与 sha512（base64，给 verifyBuffer）。
 *   4. 写仓库根目录的 version.json（检查更新的唯一事实来源）+ latest.json（release 资产）。
 *   5. commit → tag plugin-v<v> → push（token 走 URL，不进 argv 之外的日志）。
 *   6. 建 release，上传 tarball 与 latest.json 两个资产。
 *
 * 为什么 tarball 里没有 version.json：清单要写 tarball 自己的 sha256，
 * 装进去再算就会自指。清单只存在于仓库与 release 资产，插件运行时不需要它。
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const REPO = "Zhu-1949/dsh-plugin-mesh";
const TAG_PREFIX = "plugin-v";
const API = "https://api.github.com";
const DRY = process.argv.includes("--dry-run");
const SKIP_PUSH = process.argv.includes("--skip-push");

const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"));
const VERSION = String(pkg.version || "");
const NAME = String(pkg.name || "");
const TAG = TAG_PREFIX + VERSION;
const ASSET = NAME + "-" + VERSION + ".tar.gz";

function fail(msg) {
  console.error("✗ " + msg);
  process.exit(1);
}
function step(msg) {
  console.log("\n▶ " + msg);
}
function sh(cmd, args, opts = {}) {
  return execFileSync(cmd, args, {
    cwd: ROOT,
    encoding: "utf8",
    stdio: opts.stdio || ["ignore", "pipe", "pipe"],
    env: opts.env || process.env,
    // 网络调用必须带超时：git push 到 github.com 会挂在 TCP 层不返回，
    // 一次抖动就能把 `npm run release:self` 钉死在那儿。
    ...(opts.timeout ? { timeout: opts.timeout } : {}),
  });
}

// ── 1. 版本号自洽 ───────────────────────────────────────────────
const idx = readFileSync(join(ROOT, "lib", "index.js"), "utf8");
const hit = idx.match(/const VERSION = "([^"]+)";/);
if (!hit) fail("lib/index.js 里找不到 const VERSION");
if (hit[1] !== VERSION) fail("版本号不一致：package.json=" + VERSION + " lib/index.js=" + hit[1]);
if (!/^\d+\.\d+\.\d+$/.test(VERSION)) fail("版本号必须形如 0.6.0：" + VERSION);
console.log("✓ 版本 " + VERSION + "（package.json 与 index.js 一致）");

// ── 2. 打 npm 形态的包 ───────────────────────────────────────────
step("打包（npm pack）");
const work = mkdtempSync(join(tmpdir(), "mesh-publish-"));
let tarballPath = "";
try {
  const out = sh("npm", ["pack", "--pack-destination", work, "--json"]).trim();
  let info = null;
  try {
    info = JSON.parse(out);
  } catch {
    fail("npm pack 输出无法解析：" + out.slice(0, 400));
  }
  const entry = Array.isArray(info) ? info[0] : info;
  const packed = join(work, String((entry && entry.filename) || ""));
  if (!existsSync(packed)) fail("npm pack 没有产出文件：" + packed);
  const buf = readFileSync(packed);
  tarballPath = packed;
  const size = buf.length;
  const sha256 = createHash("sha256").update(buf).digest("hex");
  const sha512 = createHash("sha512").update(buf).digest("base64");
  console.log("✓ " + ASSET + "  " + (size / 1024).toFixed(1) + " KB");
  console.log("  sha256=" + sha256);
  console.log("  integrity=sha512-" + sha512);

  const tarballUrl = "https://github.com/" + REPO + "/releases/download/" + TAG + "/" + ASSET;
  const manifest = {
    schema: 1,
    name: NAME,
    version: VERSION,
    tag: TAG,
    publishedAt: new Date().toISOString(),
    asset: ASSET,
    size,
    sha256,
    integrity: "sha512-" + sha512,
    tarball: tarballUrl,
    notes: "mesh 二改版 " + VERSION + "（自建更新通道）",
  };
  const manifestText = JSON.stringify(manifest, null, 2) + "\n";

  if (DRY) {
    console.log("\n--dry-run：不写文件、不提交、不发布。清单内容：");
    console.log(manifestText);
    rmSync(work, { recursive: true, force: true });
    process.exit(0);
  }

  writeFileSync(join(ROOT, "version.json"), manifestText);
  writeFileSync(join(work, "latest.json"), manifestText);
  console.log("✓ 已写 version.json（仓库根目录，检查更新读它）");

  // ── 3. 提交 + tag + 推送 ───────────────────────────────────────
  const token = process.env.GH_TOKEN || process.env.GITHUB_TOKEN || "";
  if (!SKIP_PUSH && !token) fail("缺少 GH_TOKEN（发布要推代码 + 建 release）");
  if (!SKIP_PUSH) {
    step("提交并推送 " + TAG);
    let inRepo = true;
    try {
      sh("git", ["rev-parse", "--is-inside-work-tree"]);
    } catch {
      inRepo = false;
    }
    if (!inRepo) {
      sh("git", ["init", "-b", "main"]);
      sh("git", ["remote", "add", "origin", "https://github.com/" + REPO + ".git"]);
      console.log("  （首次：已 git init 并设置 origin）");
    }
    const gitEnv = { ...process.env, GH_TOKEN: token };
    sh("git", ["add", "-A"], { env: gitEnv });
    try {
      sh("git", ["commit", "-m", "release: " + VERSION], { env: gitEnv });
    } catch (err) {
      const text = String((err && err.stdout) || "") + String((err && err.stderr) || "");
      if (!/nothing to commit|no changes added|无文件要提交/i.test(text)) throw err;
      console.log("  （工作区没有新改动，跳过 commit）");
    }
    try {
      sh("git", ["tag", "-d", TAG], { env: gitEnv });
    } catch {}
    sh("git", ["tag", "-a", TAG, "-m", "mesh " + VERSION], { env: gitEnv });
    const remote = "https://x-access-token:" + token + "@github.com/" + REPO + ".git";
    // 强制 HTTP/1.1 并重试：这里的网络到 github.com 经常在 HTTP/2 分帧层被重置
    // （"Error in the HTTP2 framing layer"），git 本身不会重试，一次抖动就中断发布。
    const push = (ref) => {
      let lastErr = null;
      for (let attempt = 1; attempt <= 3; attempt += 1) {
        try {
          sh("git", ["-c", "http.version=HTTP/1.1", "push", remote, ref, "--force"], { env: gitEnv, timeout: 45000 });
          return;
        } catch (err) {
          lastErr = err;
          const why = String((err && err.stderr) || (err && err.message) || "").trim().replace(/\s+/g, " ");
          console.log("  （推送 " + ref + " 第 " + attempt + " 次失败：" + why.slice(0, 140) + "）");
          if (attempt < 3) sh("sleep", ["2"]);
        }
      }
      throw lastErr;
    };
    try {
      // 这台机器到 github.com 的 git 通道时通时断；MESH_PUSH_VIA_API=1 直接走 API，
      // 省掉 3 次 45 秒的超时等待（发布流程本身完全一样）。
      if (process.env.MESH_PUSH_VIA_API === "1") throw new Error("MESH_PUSH_VIA_API=1：跳过 git push");
      push("main");
      push(TAG);
    } catch (err) {
      // git-over-https 到 github.com 在这台机器/这个网络经常被重置（Connection reset /
      // HTTP2 framing layer），而 api.github.com 稳定。两个 API 脚本都按「精确复刻」
      // 校验 SHA，所以远端拿到的就是同一个提交与同一个 tag，历史不会分裂。
      const why = String((err && err.stderr) || (err && err.message) || "").trim().replace(/\s+/g, " ");
      console.log("  （git push 连续失败，改走 GitHub API 推送）");
      console.log("    原因：" + why.slice(0, 140));
      sh("python3", ["scripts/push-via-api.py"], { env: gitEnv });
      sh("python3", ["scripts/push-tag-via-api.py", TAG], { env: gitEnv });
    }
    console.log("✓ 已推送 main 与 " + TAG);
  } else {
    console.log("（--skip-push：只写清单与本地打包，不碰网络）");
  }

  // ── 4. 建 release + 上传资产 ────────────────────────────────────
  if (SKIP_PUSH) {
    console.log("\n完成（未发布）。产物：" + tarballPath);
    process.exit(0);
  }
  step("发布 release " + TAG);
  const api = async (path, init = {}, opt = {}) => {
    const res = await fetch(API + path, {
      ...init,
      headers: {
        accept: "application/vnd.github+json",
        authorization: "Bearer " + token,
        "x-github-api-version": "2022-11-28",
        "user-agent": "mesh-publish-self",
        ...(init.headers || {}),
      },
    });
    const text = await res.text();
    if (!res.ok) {
      // 404 常常是「这个 tag 还没有 release」这种正常分支，不能在这里直接退出：
      // fail() 是 process.exit，外面再 try/catch 也接不住。
      if (opt.allow404 && res.status === 404) return null;
      fail("GitHub API " + path + " → HTTP " + res.status + " " + String(text).slice(0, 300));
    }
    try {
      return text ? JSON.parse(text) : null;
    } catch {
      return null;
    }
  };

  const BODY = [
    "mesh 二改版 v" + VERSION + "（自建更新通道）",
    "",
    "## 这一版改了什么",
    "",
    "- 「检查更新 / 一键升级」不再连 npm 与上游仓库，改为读本仓库 `version.json` 清单 + 本 Release 的资产；清单三源（raw.githubusercontent / ghfast 镜像 / jsDelivr）全查，取最高版本，避免 CDN 滞后把新版报成「已是最新」。",
    "- 升级包按 sha512（与 sha256）校验后才落盘替换，校验不过就换镜像重试，绝不半装。",
    "- 二改版原来把这条通道整个禁用（`UPDATE_DISABLED`），本版恢复为默认开启，保留为紧急开关。",
    "",
    "## 装到一台新机器",
    "",
    "1. 下载下面 Assets 里的 `" + ASSET + "`（sha256 `" + sha256 + "`）",
    "2. 或者一行命令：`dsh plugin --profile web add github:Zhu-1949/dsh-plugin-mesh#plugin-v" + VERSION + "`（desktop profile 在 DSH Desktop 自带终端里把 `--profile web` 换成 `--profile desktop`）",
    "3. 也可以解包后跑 `./install.sh`：`tar xz -C /tmp " + ASSET + "`，进 `package/` 目录跑 `./install.sh`",
    "4. 重启 DSH Desktop",
    "",
    "## 已经在用旧版的机器",
    "",
    "主页「检查更新」→ 一键升级 → 按提示重启，不需要手动下载。",
    "",
    "## 仍然连上游的部分",
    "",
    "tsnet sidecar 二进制（`dsh-mesh-tsnet-*`）依旧从上游 release 下载，本版没有改这条路径。",
  ].join("\n");
  let release = await api("/repos/" + REPO + "/releases/tags/" + TAG, {}, { allow404: true });
  if (release) {
    console.log("  （该 tag 已有 release，复用 id=" + release.id + "）");
  } else {
    release = await api("/repos/" + REPO + "/releases", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        tag_name: TAG,
        name: TAG,
        body: BODY,
        draft: false,
        prerelease: false,
      }),
    });
  }

  const uploads = [
    { file: tarballPath, name: ASSET, type: "application/gzip" },
    { file: join(work, "latest.json"), name: "latest.json", type: "application/json" },
  ];
  for (const up of uploads) {
    try {
      const assets = await api("/repos/" + REPO + "/releases/" + release.id + "/assets");
      const old = (assets || []).find((a) => a && a.name === up.name);
      if (old) {
        await api("/repos/" + REPO + "/releases/assets/" + old.id, { method: "DELETE" });
        console.log("  （删掉同名旧资产 " + up.name + "）");
      }
    } catch {}
    const bytes = readFileSync(up.file);
    const url =
      "https://uploads.github.com/repos/" + REPO + "/releases/" + release.id +
      "/assets?name=" + encodeURIComponent(up.name);
    const res = await fetch(url, {
      method: "POST",
      headers: {
        accept: "application/vnd.github+json",
        authorization: "Bearer " + token,
        "content-type": up.type,
        "content-length": String(bytes.length),
        "user-agent": "mesh-publish-self",
      },
      body: bytes,
    });
    if (!res.ok) {
      const why = (await res.text()).slice(0, 300);
      fail("上传 " + up.name + " 失败：HTTP " + res.status + " " + why);
    }
    console.log("✓ 已上传 " + up.name + "（" + (bytes.length / 1024).toFixed(1) + " KB）");
  }

  console.log("\n✓ 发布完成");
  console.log("  release: https://github.com/" + REPO + "/releases/tag/" + TAG);
  console.log("  清单:    https://raw.githubusercontent.com/" + REPO + "/main/version.json");
  console.log("");
  console.log("其它设备：主页「检查更新」→ 新版本 v" + VERSION + " → 一键升级 → 重启。");
} finally {
  if (!process.env.MESH_KEEP_WORK) rmSync(work, { recursive: true, force: true });
}
