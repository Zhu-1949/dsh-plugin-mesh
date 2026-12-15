/**
 * Mesh 目录布局。
 *
 * 每个 DSH profile 根目录下有一个 `mesh/`：
 *
 *   <profile>/mesh/
 *     state.json       本 profile 的身份、配对码、tsnet 设置
 *     threads.json     conversationId ↔ 本地 session 绑定
 *     sessions/
 *       <sessionId>/   该会话的工作目录（cwd）
 *
 * 为什么按 profile 而不是按 DSH_HOME：同一个 DSH_HOME 下可能跑多个 profile
 * （desktop / meshtest / 不同账号），state.json 里的配对码是信任边界，不能
 * 跨 profile 共享。按 profile 分目录后，每个 profile 有自己的配对码与会话工作区。
 *
 * 例外：tsnet 的 sidecar 仍是整机一个 tailnet 节点，继续放在共享目录，
 * 不在本模块的职责内（见 lib/tsnet/manager.js）。
 */
import { basename, isAbsolute, join, relative, resolve } from "node:path";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

/**
 * 从 import.meta.url 推导 profile 根目录。
 *
 * 插件被 DSH 加载时路径是：
 *   <profileDir>/node_modules/dsh-plugin-mesh/lib/index.js
 * 从 lib/index.js 往上三层正好是 profileDir。
 * 开发目录（如 <repo>/lib/index.js）会推到 repo 的上级，由 isProfileDir 再确认。
 */
export function profileDirFromModuleUrl(moduleUrl) {
  try {
    const dir = resolve(fileURLToPath(new URL("../../..", moduleUrl)));
    return dir && basename(dir) ? dir : "";
  } catch {
    return "";
  }
}

/**
 * 从模块所在目录逐级向上找最近的 profile 根目录。
 *
 * 为什么不能固定推三层：A 方案把插件源码放在 `<profile>/plugin-src/dsh-plugin-mesh/`，
 * 由 `node_modules/dsh-plugin-mesh` 软链到它；Node ESM 会按 realpath 加载，
 * `<profile>/plugin-src/dsh-plugin-mesh/lib/index.js` 推三层只到 `<profile>/plugin-src`，
 * 不是 profile。向上找带 `dsh.profile` 的祖先目录，两种布局都能认出来。
 */
export function findProfileDir(moduleUrl, maxDepth = 8) {
  try {
    let dir = resolve(fileURLToPath(new URL(".", moduleUrl)));
    for (let i = 0; i < maxDepth; i += 1) {
      if (isProfileDir(dir)) return dir;
      const parent = resolve(dir, "..");
      if (parent === dir) break;
      dir = parent;
    }
  } catch {
    /* 非法 URL 交给下面的回退 */
  }
  return "";
}

/**
 * profile 根目录的判据：package.json 里有 dsh.profile。
 *
 * 不用「目录存在」当判据：开发目录也有一堆 package.json，但那是插件/仓库，
 * 不是 DSH profile。写错位置的后果是把 mesh/ 建到仓库根目录。
 */
export function isProfileDir(dir) {
  if (!dir) return false;
  try {
    // Windows 上手工编辑过的 package.json 可能带 BOM；JSON.parse 不认。
    const raw = readFileSync(join(dir, "package.json"), "utf8").replace(/^\uFEFF/, "");
    const pkg = JSON.parse(raw);
    return Boolean(pkg?.dsh?.profile);
  } catch {
    return false;
  }
}

/**
 * 选择 mesh 根目录。只做路径计算，不创建目录。
 *
 * 优先级：profileDir/mesh > DSH_HOME/mesh > ~/.dsh/mesh。
 */
export function chooseMeshRoot({ profileDir = "", dshHome = "", homeDir = "" } = {}) {
  if (profileDir) return join(profileDir, "mesh");
  const base = dshHome || join(homeDir || ".", ".dsh");
  return join(base, "mesh");
}

/** 每个会话的独立工作目录：<meshRoot>/sessions/<safeSessionId>。 */
export function sessionDirFor(meshRoot, sessionId) {
  return join(meshRoot, "sessions", safeSegment(sessionId));
}

/**
 * 收到的 mesh 任务统一使用的**唯一**工作区（每个 DSH profile 一个）。
 *
 * 为什么不再按 session 分目录：每来一条任务就在 `sessions/<uuid>` 下新开一个
 * 工作区，工作区数量会爆炸（用户原话：「工作区太多了」）。mesh 任务多数是
 * 看一眼、回一句，本来不需要独立目录。
 *
 * 前提是**按 profile 隔离**：路径挂在 <profile>/mesh 下，desktop / web / meshtest
 * 各有各的，互不干扰。
 *
 * 代价：同一 profile 内并发任务共用一个 cwd，文件会互相看见；确实要隔离时
 * 用 task.workspace 指定独立目录（resolveWorkspace 已优先）。
 */
export function receiveWorkspaceDir(meshRoot) {
  return join(meshRoot, "mesh-receive-task");
}

export function safeSegment(id) {
  const s = String(id ?? "").trim();
  return s.replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 120) || "session";
}

/**
 * target 是否真的在 root 目录**里面**（用于「只允许搬插件包内的文件」这类判断）。
 *
 * 为什么不能写成 `absolute.startsWith(root + "/")`：Windows 上 resolve 出来的是
 * 反斜杠路径（C:\\a\\pkg\\lib\\index.js），带正斜杠的前缀永远不匹配，于是判据在
 * windows 上恒假 —— 2026-12-14 实测就是从 windows 反向搬文件恒 400「路径超出插件
 * 包目录」，而同一段代码在 mac / ubuntu 上都正常。用 relative + isAbsolute 判
 * 越界与平台无关：rel 为空 = 就是 root 本身，以 `..` 开头或仍是绝对路径 = 越界。
 */
export function insideDir(root, target, pathImpl = null) {
  const p = pathImpl ?? { resolve, relative, isAbsolute };
  const rel = p.relative(p.resolve(String(root)), p.resolve(String(target)));
  return Boolean(rel) && !rel.startsWith("..") && !p.isAbsolute(rel);
}

/** 旧版状态目录：<DSH_HOME>/mesh。只用于迁移，不用于新状态。 */
export function legacyMeshDir({ dshHome = "", homeDir = "" } = {}) {
  const base = dshHome || join(homeDir || ".", ".dsh");
  return join(base, "mesh");
}

/** 新状态文件是否已存在（迁移判据）。 */
export function hasState(meshRoot) {
  return existsSync(join(meshRoot, "state.json"));
}

/**
 * 把旧共享目录里的状态文件复制到新 mesh 根。
 *
 * 只复制不删除；目标已存在或源不存在就跳过，所以幂等、可回退。
 * 返回实际复制的文件名（测试/日志用）。
 */
export function copyLegacyFiles(root, legacy, names = ["state.json", "threads.json"]) {
  if (!root || !legacy || resolve(root) === resolve(legacy)) return [];
  const copied = [];
  for (const name of names) {
    const src = join(legacy, name);
    const dst = join(root, name);
    if (existsSync(dst) || !existsSync(src)) continue;
    try {
      writeFileSync(dst, readFileSync(src), { mode: 0o600 });
      copied.push(name);
    } catch {
      /* 迁移失败不阻塞启动；下次启动再试 */
    }
  }
  return copied;
}
