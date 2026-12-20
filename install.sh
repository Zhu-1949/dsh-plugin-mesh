#!/usr/bin/env bash
# dsh-plugin-mesh 本地安装 / 卸载
#
#   ./install.sh                    # 安装到 ~/.dsh/profiles/desktop
#   ./install.sh --uninstall        # 卸载
#   ./install.sh --profile web      # 装到别的 profile
#   ./install.sh --home /tmp/x      # 指定 DSH_HOME（测试用，强制走本地复制）
#   ./install.sh --dry-run          # 只看会做什么，不落盘
#   ./install.sh --local            # 不联网，从当前目录复制（离线 / 发布 tarball）
#
# 两种装法：
#   1) 有 dsh 命令且目标是当前 DSH_HOME：调用官方 `dsh plugin --profile <p> add <spec>`，
#      它会用 pnpm 把包装进 <profile>/node_modules，并自动把包写进 dependencies 与 bundles。
#      spec 固定到本包的版本：github:Zhu-1949/dsh-plugin-mesh#plugin-v<version>。
#      desktop profile 只能在 DSH Desktop 自带的终端里这样装（普通终端会被 dsh 拒绝）；
#      被拒时自动退回方式 2。
#   2) 本地复制：把本目录（插件包）复制到 <profile>/node_modules/dsh-plugin-mesh，
#      并在 profile package.json 里同时写 dependencies 与 dsh.profile.bundles。
#      两者必须一起写 —— 只写 bundles 不写 dependencies 会留下无法解析的孤立条目，
#      DSH 启动/校验时会报 cannot resolve profile bundle。
#
# 为什么是"复制"而不是软链：
#   DSH 的 profile 包解析器会拒绝 realpath 落在 <profile>/node_modules 之外的包
#   （module-resolution-*.js 里那条判断，防止陈旧的外部状态覆盖已封装安装）。
#   把插件软链到你的工作目录会被直接拒掉，启动时报 ERR_MODULE_NOT_FOUND。
#
# 安装后必须**重启 DSH** 才会加载。
set -euo pipefail

PROFILE="desktop"
DEFAULT_HOME="${HOME}/.dsh"
HOME_DIR="${DSH_HOME:-$DEFAULT_HOME}"
DRY_RUN=0
UNINSTALL=0
FORCE_LOCAL=0
PKG="dsh-plugin-mesh"
REPO="Zhu-1949/dsh-plugin-mesh"

while [ $# -gt 0 ]; do
  case "$1" in
    --profile) PROFILE="${2:?}"; shift 2 ;;
    --home)    HOME_DIR="${2:?}"; FORCE_LOCAL=1; shift 2 ;;
    --dry-run) DRY_RUN=1; shift ;;
    --local)   FORCE_LOCAL=1; shift ;;
    --uninstall|--remove) UNINSTALL=1; shift ;;
    -h|--help) sed -n '2,32p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) echo "未知参数: $1" >&2; exit 2 ;;
  esac
done

SRC="$(cd "$(dirname "$0")" && pwd)"
PROFILE_DIR="$HOME_DIR/profiles/$PROFILE"
MANIFEST="$PROFILE_DIR/package.json"
DEST="$PROFILE_DIR/node_modules/$PKG"

say() { printf '%s\n' "$*"; }
run() { if [ "$DRY_RUN" = 1 ]; then say "  [dry-run] $*"; else eval "$*"; fi; }

# ── 前置检查 ──────────────────────────────────────────────────
if [ ! -f "$MANIFEST" ]; then
  say "✗ 找不到 profile 清单：$MANIFEST"
  say "  确认 profile 名字对不对（可用：ls $HOME_DIR/profiles）"
  say "  如果 DSH 装在别处，用 --home 指定 DSH_HOME"
  exit 1
fi
if [ ! -f "$SRC/package.json" ] || [ ! -f "$SRC/lib/index.js" ]; then
  say "✗ 这个脚本要从插件目录里运行（找不到 $SRC/lib/index.js）"
  exit 1
fi

# 从本目录的 package.json 读版本，拼出固定到该版本的 github spec
VERSION="$(python3 - "$SRC/package.json" <<'PY'
import json, sys
print(json.load(open(sys.argv[1], encoding='utf-8'))['version'])
PY
)"
SPEC="github:${REPO}#plugin-v${VERSION}"

# 能否走官方 dsh plugin（需要 dsh 命令 + 默认 DSH_HOME + 没被 --local/--home 强制本地）
use_official() {
  [ "$FORCE_LOCAL" = 0 ] || return 1
  [ "$HOME_DIR" = "$DEFAULT_HOME" ] || return 1
  command -v dsh >/dev/null 2>&1 || return 1
  return 0
}

# 改 package.json 用 python（避免 sed 改坏 JSON，也避免依赖 jq）
# $1 = add | remove；同时维护 dependencies 与 dsh.profile.bundles
edit_manifest() {
  python3 - "$MANIFEST" "$PKG" "$SPEC" "$1" "$DRY_RUN" <<'PY'
import json, sys, shutil, os
path, pkg, spec, action, dry = sys.argv[1], sys.argv[2], sys.argv[3], sys.argv[4], sys.argv[5] == "1"
with open(path, encoding='utf-8') as fh:
    raw = fh.read()
try:
    data = json.loads(raw)
except json.JSONDecodeError as exc:
    print(f'✗ {path} 不是合法 JSON：{exc}')
    sys.exit(1)
deps = data.setdefault('dependencies', {})
if not isinstance(deps, dict):
    print('✗ dependencies 不是对象，请手动修改')
    sys.exit(1)
profile = data.setdefault('dsh', {}).setdefault('profile', {})
bundles = profile.setdefault('bundles', [])
if not isinstance(bundles, list):
    print('✗ dsh.profile.bundles 不是数组，请手动修改')
    sys.exit(1)
if action == 'add':
    deps[pkg] = spec
    if pkg not in bundles:
        bundles.append(pkg)
else:
    deps.pop(pkg, None)
    while pkg in bundles:
        bundles.remove(pkg)
out = json.dumps(data, indent=2, ensure_ascii=False) + '\n'
if dry:
    print('  [dry-run] dependencies[%s] = %s' % (pkg, spec if action == 'add' else None))
    print('  [dry-run] 会把 bundles 改为: ' + json.dumps(bundles, ensure_ascii=False))
    sys.exit(0)
shutil.copy2(path, path + '.bak')
with open(path, 'w', encoding='utf-8') as fh:
    fh.write(out)
print('  dependencies[%s] -> %s' % (pkg, spec if action == 'add' else '(已移除)'))
print('  bundles -> ' + json.dumps(bundles, ensure_ascii=False))
print(f'  已备份原文件到 {os.path.basename(path)}.bak')
PY
}

# ── 卸载 ──────────────────────────────────────────────────────
if [ "$UNINSTALL" = 1 ]; then
  say "卸载 $PKG（profile=$PROFILE, home=$HOME_DIR）"
  if use_official; then
    if [ "$DRY_RUN" = 1 ]; then
      say "  [dry-run] dsh plugin --profile $PROFILE remove $PKG"
    elif dsh plugin --profile "$PROFILE" remove "$PKG"; then
      say "  ✓ 已通过 dsh plugin remove 卸载"
      exit 0
    else
      say "  dsh plugin remove 失败，改为手动清理"
    fi
  fi
  if [ -d "$DEST" ]; then
    run "rm -rf '$DEST'"
    say "  ✓ 已删除 $DEST"
  else
    say "  插件目录不存在，跳过"
  fi
  edit_manifest remove
  say ""
  say "完成。重启 DSH 生效。"
  exit 0
fi

# ── 安装 ──────────────────────────────────────────────────────
say "安装 $PKG $VERSION"
say "  源:     $SRC"
say "  目标:   $DEST"
say "  清单:   $MANIFEST"

if use_official; then
  say "  方式:   dsh plugin --profile $PROFILE add $SPEC"
  if [ "$DRY_RUN" = 1 ]; then
    say "  [dry-run] dsh plugin --profile $PROFILE add $SPEC"
    exit 0
  fi
  if dsh plugin --profile "$PROFILE" add "$SPEC"; then
    say ""
    say "完成。现在**重启 DSH**，重启后侧栏会出现 Mesh 图标。"
    say "卸载：$0 --uninstall --profile $PROFILE"
    exit 0
  fi
  say "  dsh plugin add 没有成功（desktop profile 需在 DSH Desktop 自带终端里装），退回本地复制。"
fi

if [ "$DRY_RUN" = 0 ]; then mkdir -p "$PROFILE_DIR/node_modules"; fi

# 1) 复制真实目录（先删旧的，避免残留已删除的文件）
if [ -d "$DEST" ]; then
  say "  检测到已安装，先移除旧版本"
  run "rm -rf '$DEST'"
fi
run "mkdir -p '$DEST'"
# `scripts/` 必须一起装：里面是 check-loadable.mjs（重启前的半态门禁）和
# restart-dsh.sh 自己 —— restart-dsh.sh 会从**安装树**里取门禁脚本来跑。
# 漏掉它不会报错，只会让门禁被 `[ -f ]` **静默跳过**（"设计了但没接线"，
# 实测就是这么发生的）。
# 复制清单与 package.json 的 files 白名单保持一致。
for item in package.json README.en.md AGENTS.md llms.txt lib client sidecar scripts cordis.patch.yml README.md LICENSE NOTICE.md install.sh version.json; do
  [ -e "$SRC/$item" ] || continue
  run "cp -R '$SRC/$item' '$DEST/'"
done
say "  ✓ 已复制插件文件"

# 2) 注册进 profile 的 dependencies + bundles
say "  更新 dependencies 与 bundles…"
edit_manifest add

say ""
say "完成。现在**重启 DSH**，重启后侧栏会出现 Mesh 图标。"
say ""
say "卸载：$0 --uninstall --profile $PROFILE"
