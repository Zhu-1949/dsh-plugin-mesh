#!/usr/bin/env python3
"""通过 GitHub REST API 推送**注解 tag**（与 push-via-api.py 配套）。

为什么需要它：这台机器 git-over-https 到 github.com 经常被 Connection reset／
HTTP2 framing layer 重置，但 api.github.com 稳定。分支由 push-via-api.py 推，
tag 由这个脚本补 —— 两者都按「精确复刻」原则校验 SHA，远端不会和本地分裂。

用法：
    GH_TOKEN=... scripts/push-tag-via-api.py plugin-v0.6.0
    GH_TOKEN=... scripts/push-tag-via-api.py plugin-v0.6.0 --dry-run
"""
from __future__ import annotations

import argparse
import json
import os
import re
import subprocess
import sys
import urllib.error
import urllib.request

API = "https://api.github.com"
REPO = "Zhu-1949/dsh-plugin-mesh"


def die(msg: str) -> None:
    print(f"✗ {msg}", file=sys.stderr)
    sys.exit(1)


def git(*args: str) -> str:
    proc = subprocess.run(["git", *args], capture_output=True)
    if proc.returncode != 0:
        die(f"git {' '.join(args)} 失败：{proc.stderr.decode('utf-8', 'replace').strip()}")
    return proc.stdout.decode("utf-8", "replace")


def read_token() -> str:
    for key in ("GH_TOKEN", "GITHUB_TOKEN"):
        value = (os.environ.get(key) or "").strip()
        if value:
            return value
    die("缺少 GH_TOKEN / GITHUB_TOKEN")


def iso8601(git_date: str) -> str:
    """把 git 的 `<epoch> <±HHMM>` 转成 API 要的 ISO8601。"""
    m = re.match(r"^(\d+) ([+-])(\d{2})(\d{2})$", git_date.strip())
    if not m:
        return git_date
    epoch, sign, hh, mm = m.group(1), m.group(2), m.group(3), m.group(4)
    import datetime

    offset = datetime.timezone(datetime.timedelta(hours=int(hh), minutes=int(mm)) * (1 if sign == "+" else -1))
    return datetime.datetime.fromtimestamp(int(epoch), offset).isoformat()


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("tag")
    parser.add_argument("--dry-run", action="store_true")
    parser.add_argument("--repo", default=REPO)
    args = parser.parse_args()

    tag_sha = git("rev-parse", args.tag).strip()
    raw = git("cat-file", "-p", args.tag)
    header, _, message = raw.partition("\n\n")
    fields = {}
    for line in header.splitlines():
        key, _, value = line.partition(" ")
        fields[key] = value

    if fields.get("type") != "commit":
        die(f"{args.tag} 不是指向提交的注解 tag（type={fields.get('type')}）")

    tagger_raw = fields.get("tagger", "")
    m = re.match(r"^(.*) <(.*)> (.+)$", tagger_raw)
    if not m:
        die(f"看不懂 tagger 行：{tagger_raw}")
    tagger = {"name": m.group(1), "email": m.group(2), "date": iso8601(m.group(3))}

    payload = {
        "tag": fields.get("tag", args.tag),
        "message": message,
        "object": fields.get("object", ""),
        "type": "commit",
        "tagger": tagger,
    }
    print(f"tag    : {payload['tag']}")
    print(f"提交   : {payload['object'][:12]}")
    print(f"tagger : {tagger['name']} <{tagger['email']}> {tagger['date']}")

    token = read_token()

    def call(method: str, path: str, body=None, soft: bool = False):
        data = json.dumps(body).encode() if body is not None else None
        req = urllib.request.Request(f"{API}{path}", data=data, method=method)
        req.add_header("Authorization", f"Bearer {token}")
        req.add_header("Accept", "application/vnd.github+json")
        req.add_header("X-GitHub-Api-Version", "2022-11-28")
        req.add_header("User-Agent", "mesh-push-tag")
        if data:
            req.add_header("Content-Type", "application/json")
        if args.dry_run:
            print(f"      [dry-run] {method} {path}")
            return {}
        try:
            with urllib.request.urlopen(req, timeout=30) as res:
                return json.loads(res.read().decode() or "{}")
        except urllib.error.HTTPError as err:
            detail = err.read().decode()[:300]
            if soft:
                return None
            die(f"{method} {path} → HTTP {err.code} {detail}")

    created = call("POST", f"/repos/{args.repo}/git/tags", payload)
    if not args.dry_run and created.get("sha") != tag_sha:
        die(f"tag 对象 SHA 不一致：\n  API={created.get('sha')}\n  本地={tag_sha}\n"
            "  （本地 tag 的 message/tagger 与远端构造的不同，先检查）")
    print("tag 对象复刻一致 ✓")

    ref = f"refs/tags/{args.tag}"
    # 远端可能已经有同名 tag（重发同一版本时会这样）：POST 会 422，此时改用 PATCH 强推。
    created_ref = call("POST", f"/repos/{args.repo}/git/refs", {"ref": ref, "sha": tag_sha}, soft=True)
    if created_ref is None:
        print("  （远端已有同名 tag，改写指向）")
        call("PATCH", f"/repos/{args.repo}/git/refs/tags/{args.tag}", {"sha": tag_sha, "force": True})
    print(f"✓ 已推送 {ref}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
