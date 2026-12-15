/**
 * 目录布局自测：profile 识别、mesh 根选择、session 工作区、路径逃逸。
 *
 * 不碰网络、不启动 DSH；用临时目录模拟一个 profile。
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, win32 } from "node:path";
import { pathToFileURL } from "node:url";
import {
  chooseMeshRoot,
  copyLegacyFiles,
  findProfileDir,
  insideDir,
  isProfileDir,
  profileDirFromModuleUrl,
  safeSegment,
  sessionDirFor,
  receiveWorkspaceDir,
} from "./layout.js";

let pass = 0;
let fail = 0;

function ok(name, fn) {
  try {
    fn();
    console.log(`  ✓ ${name}`);
    pass += 1;
  } catch (err) {
    console.error(`  ✗ ${name}: ${err?.message ?? err}`);
    fail += 1;
  }
}

const tmp = mkdtempSync(join(tmpdir(), "dsh-mesh-layout-"));
try {
  const profile = join(tmp, "profiles", "demo");
  const entry = join(profile, "node_modules", "dsh-plugin-mesh", "lib", "index.js");
  mkdirSync(join(profile, "node_modules", "dsh-plugin-mesh", "lib"), { recursive: true });
  writeFileSync(join(profile, "package.json"), JSON.stringify({ dsh: { profile: { bundles: [] } } }));

  ok("从入口 URL 推导 profile 根目录", () => {
    assert.equal(profileDirFromModuleUrl(pathToFileURL(entry).href), profile);
  });

  ok("findProfileDir：plugin-src 布局仍能向上找到 profile（A 方案的真实路径）", () => {
    const srcEntry = join(profile, "plugin-src", "dsh-plugin-mesh", "lib", "index.js");
    mkdirSync(join(profile, "plugin-src", "dsh-plugin-mesh", "lib"), { recursive: true });
    assert.equal(findProfileDir(pathToFileURL(srcEntry).href), profile);
    assert.equal(profileDirFromModuleUrl(pathToFileURL(srcEntry).href), profile);
  });

  ok("findProfileDir：不在 profile 里时返回空串，不误认普通目录", () => {
    const loose = join(tmp, "loose", "lib", "index.js");
    mkdirSync(join(tmp, "loose", "lib"), { recursive: true });
    assert.equal(findProfileDir(pathToFileURL(loose).href, 2), "");
  });

  ok("只有 dsh.profile 的目录才算 profile", () => {
    assert.equal(isProfileDir(profile), true);
    const repo = join(tmp, "repo");
    mkdirSync(repo, { recursive: true });
    writeFileSync(join(repo, "package.json"), JSON.stringify({ name: "repo" }));
    assert.equal(isProfileDir(repo), false);
  });

  ok("带 BOM 的 profile package.json 仍能识别", () => {
    const bom = join(tmp, "profiles", "bom");
    mkdirSync(bom, { recursive: true });
    writeFileSync(join(bom, "package.json"), "\uFEFF" + JSON.stringify({ dsh: { profile: {} } }));
    assert.equal(isProfileDir(bom), true);
  });

  ok("优先 <profile>/mesh", () => {
    assert.equal(
      chooseMeshRoot({ profileDir: profile, dshHome: join(tmp, "dsh-home"), homeDir: tmp }),
      join(profile, "mesh"),
    );
  });

  ok("无 profile 时回退 DSH_HOME/mesh", () => {
    assert.equal(chooseMeshRoot({ dshHome: join(tmp, "dsh-home") }), join(tmp, "dsh-home", "mesh"));
  });

  ok("无 profile、无 DSH_HOME 时回退 ~/.dsh/mesh", () => {
    assert.equal(chooseMeshRoot({ homeDir: tmp }), join(tmp, ".dsh", "mesh"));
  });

  ok("会话工作区在 mesh/sessions/<id> 下", () => {
    assert.equal(
      sessionDirFor(join(profile, "mesh"), "mesh-abc"),
      join(profile, "mesh", "sessions", "mesh-abc"),
    );
  });

  ok("mesh 会话共用 mesh-receive-task 工作区（不再按 session 分散）", () => {
    const profile = "/p";
    assert.equal(receiveWorkspaceDir(join(profile, "mesh")), join(profile, "mesh", "mesh-receive-task"));
  });

  ok("sessionId 不能逃出 sessions/", () => {
    const p = sessionDirFor(join(profile, "mesh"), "../evil");
    assert.equal(p, join(profile, "mesh", "sessions", ".._evil"));
    assert.equal(safeSegment("../../etc/passwd").includes("/"), false);
  });

  ok("旧状态首次迁移，且不覆盖已有状态", () => {
    const legacy = join(tmp, "legacy");
    mkdirSync(legacy, { recursive: true });
    writeFileSync(join(legacy, "state.json"), '{"secret":"old"}');
    writeFileSync(join(legacy, "threads.json"), '{"threads":{}}');
    const root = join(tmp, "newroot");
    mkdirSync(root, { recursive: true });
    assert.deepEqual(copyLegacyFiles(root, legacy), ["state.json", "threads.json"]);
    assert.equal(readFileSync(join(root, "state.json"), "utf8"), '{"secret":"old"}');
    writeFileSync(join(root, "state.json"), '{"secret":"new"}');
    assert.deepEqual(copyLegacyFiles(root, legacy), []);
    assert.equal(readFileSync(join(root, "state.json"), "utf8"), '{"secret":"new"}');
  });
} finally {
  rmSync(tmp, { recursive: true, force: true });
}

// ── insideDir：搬运文件时的越界判据（必须与平台无关）──
//
// 这条判据原先写成 `absolute.startsWith(packageRoot + "/")`，在 windows 上恒假：
// resolve 出来的是反斜杠路径，永远匹配不上带正斜杠的前缀。结果是 windows 那台机器
// 根本搬不出文件（2026-12-14 实测 /mesh/v1/file 恒 400「路径超出插件包目录」）。
ok("insideDir：包内放行、包外拒绝，同前缀的兄弟目录不算里面", () => {
  assert.equal(insideDir("/a/pkg", "/a/pkg/lib/index.js"), true);
  assert.equal(insideDir("/a/pkg", "/a/pkgx/lib/index.js"), false, "同前缀兄弟目录不是包内");
  assert.equal(insideDir("/a/pkg", "/a/pkg/../etc/passwd"), false, ".. 逃逸要走不通");
  assert.equal(insideDir("/a/pkg", "/a/pkg"), false, "包目录本身不是可搬运的文件");
});

ok("insideDir：windows 反斜杠路径也判得对（就是它曾经恒假的那一格）", () => {
  const pkg = "C:\\Users\\Mr.zhu\\.dsh\\profiles\\desktop\\node_modules\\dsh-plugin-mesh";
  assert.equal(insideDir(pkg, pkg + "\\lib\\index.js", win32), true);
  assert.equal(insideDir(pkg, pkg + "x\\lib\\index.js", win32), false);
  assert.equal(insideDir(pkg, pkg + "\\..\\..\\secret.txt", win32), false);
});

console.log(`\n${fail === 0 ? "全部通过" : "存在失败"}：${pass} 通过 / ${fail} 失败`);
if (fail > 0) process.exit(1);
