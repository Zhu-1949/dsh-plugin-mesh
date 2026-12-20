# AGENTS.md — operating guide for coding agents

This file is for AI agents working **on** this repository. If you only want to
**use** the plugin, read [`llms.txt`](./llms.txt) instead — it is short and factual.

Project: `dsh-plugin-mesh`, a cordis plugin for DeepSeek Harness (dsh). MIT.
Language note: `README.md` is Chinese and long (it contains design rationale and
post-mortems). This file is the English, task-oriented entry point.

---

## 1. What this codebase is

A dsh plugin has two halves that ship in one npm package:

| Half | Entry | Runs in |
|---|---|---|
| Host | `lib/index.js` | the dsh host process (Node) |
| Client | `client/client.js` | the browser/Electron renderer |

`client/client.js` is a **hand-written bundle**, not built by a bundler. It must
call `window.__ModuleLoader__.load({ id: "<package name>", factory })` and the `id`
must equal the package name exactly. It may only `require("react")` and
`require("react/jsx-runtime")`.

The plugin is mounted by `dsh.bundle.patch` → `cordis.patch.yml`, which does one
`insert` of `{ id: mesh, name: dsh-plugin-mesh }`. Client UI is declared by
`dsh.client.platform = "web"` plus an `exports["./client"]` entry.

There is a third, separate program: `sidecar/` is a **Go** binary that runs a
userspace Tailscale node (tsnet). It is compiled per platform, published as GitHub
release assets, and downloaded at runtime by `lib/tsnet/download.js`.

## 2. Zero to running (development)

```bash
npm install                       # dev deps only; @deepseek-ai/* come from the host
npm run check                     # fast, always run this first
npm test                          # full suite, ~90 s, network-free
```

To run a real isolated host (two instances can discover each other on one machine),
install the plugin into a throwaway profile and start that profile as a separate host:

```bash
DSH_HOME=/tmp/dsh-mesh-dev dsh plugin --profile meshtest add github:Zhu-1949/dsh-plugin-mesh#plugin-v0.6.0
DSH_HOME=/tmp/dsh-mesh-dev dsh --profile meshtest web --port 8877 --no-open
```

The old `dev-setup.sh`/`dev-boot.mjs` helpers from upstream are **not shipped in this
fork**; `install.sh --profile meshtest --home /tmp/dsh-mesh-dev --local` does the same copy by
hand if `dsh plugin add` is unavailable. Either way the copy is a real directory — a **symlink
will not work**: dsh's profile package resolver rejects packages whose realpath
is outside `<profile>/node_modules`.
The dev host's web server is **not** behind DSH Desktop's request gate, so
`/mesh/api/*` can be driven with curl there — production cannot (it returns 403
unless the request carries the renderer token).

## 3. Hard constraints — do not violate

1. **Never let a probe failure look like a negative fact.** `ENOENT` means "not
   installed"; a timeout means "we did not get an answer". These must stay
   distinguishable and visible (`probeErrors`, `runtimesIncomplete`,
   `routeDecision`, `dispatchError`). Collapsing them caused a real incident: a
   busy Mac reported "no runtimes installed".
2. **Never leave a documented command that does not exist.** The README is served
   verbatim on the npm page, and the plugin catalog explicitly checks descriptions
   against code. A made-up flag was caught in review.
3. **Changing a schema `.default()` is usually not enough.** `cordis.patch.yml` in
   the repo and in the user's profile pin values that override the default. Check
   all three:
   ```bash
   grep -rn "theKey" cordis.patch.yml ~/.dsh/profiles/*/cordis.patch.yml
   ```
4. **`config:` in a patch is replaced wholesale, not merged.** Adding one key
   without restating the others silently resets them to schema defaults.
5. **Verify side-effecting scripts by running them, not by `bash -n`.** A reference
   to an undefined `$REPO_ROOT` passed syntax checking and turned "delayed restart"
   into a silent no-restart. Use `scripts/restart-dsh.sh --check-only` to exercise
   the preflight without touching the running app.
6. **`node --check` cannot catch TDZ.** `scripts/check-tdz.mjs` exists for that;
   keep it in `npm run check`.
7. **Do not trust "it looks fine".** This project has repeatedly shipped
   "wired but not actually connected" changes (a gate that was only mentioned in a
   comment, `install.sh` not copying `scripts/`, a placeholder that hid a missing
   file). When you add a gate, prove it has teeth: break the input and watch it fail.
8. **No runtime dependencies that need build scripts.** Installing must be plain
   unpacking. 0.5.6–0.5.20 pulled `ssh2` into `dependencies`; its `install: node
   install.js` script made the **whole install fail on iPad** (DSH Go):
   `[ERR_PNPM_IGNORED_BUILDS] Ignored build scripts: cpu-features, ssh2`, while
   0.5.5 (zero deps) installed clean in the same installer. `optionalDependencies`
   does **not** help — same error. Optional features (SSH/`ssh2`) must be lazily
   `require()`d with an actionable message when absent. `scripts/check-install-safe.mjs`
   enforces this in `npm run check`.

## 4. Architecture map

```
lib/index.js          host half: config schema, discovery orchestration, peer HTTP
                      server, agent tools, UI routes, inbound task routing, wake logic
lib/discovery.js      UDP multicast registry, endpoint-level liveness, fingerprint claim
lib/scan.js           active subnet scan
lib/identity.js       persistent UUID + OS machine fingerprint (claim only)
lib/conversation.js   conversation key + reply target (both sides compute independently)
lib/capabilities.js   runtime/GPU/capability collection, sanitising, staleness
lib/prompt.js         task prompt text generation (pure, unit-tested)
lib/watchdog.js       unanswered-dispatch detection: two-phase clocks, nudge text, ack-ETA parsing, `classifyRemote` for the peer probe (pure, unit-tested)
lib/at-mention.js     chat-window `@machine` parsing + rewritten prompt (pure, unit-tested)
lib/switch.js         one-click shutdown resolver (pure, unit-tested): state.json `shutdown`
lib/update.js         version comparison + self-hosted manifest lookup (version.json, pure + injectable fetch, unit-tested)
lib/upgrade.js        one-click upgrade: manifest -> tarball (mirror retry) -> sha512 verify, tar extract,
                      loadability gate, atomic swap (unit-tested)
lib/tsnet/            sidecar download/verify, per-channel process manager, tailnet HTTP bridge,
                      channel-list resolution (channels.js, pure and unit-tested)
client/client.js      renderer: sidebar icon + Mesh panel, hand-written bundle
sidecar/              Go: tsnet node + control HTTP API + port forwarding
scripts/              build/release/verify/push/submit tooling
docs/                 llms.txt only (the GitHub Pages showcase lives in upstream, not here)
```

Key data flow for an inbound task: `POST /mesh/v1/task` → `handleInboundTask` →
`classifyInbound` (gates: min length, greeting, per-thread cap, cooldown; a body
already claimed as a reply by `replyClaim` bypasses the content gates, so short results like
`17` still get delivered) →
reuse the session bound to the conversation key, or create one via `wakeAgent` →
inject the prompt → the peer's agent replies by calling `mesh_run` with a `kind`.
All inbound bubbles, including the first acknowledgement (`ackFirst`), use `buildPrompt`;
reply requirements appear only in the header, with no separate acknowledgement footer.

`kind` is the only field a sender must declare, and it exists because `answers` alone kept
falling short: `新任务` / `追加任务` on the way out (inferred — a thread that already has a
dispatch to that peer is `追加任务`), `开工确认` / `进度汇报` / `结果汇报` on the way back. The prompt
header prints `本条性质` and `回复对象`, and the reply line (`回派地址: peer=…, thread=…`) appears
**only** when the sender should get an answer — dispatches always, replies only with
`expectReply: true` — so a receipt is never told to dispatch back by default. `replyMode`
(`report` default, `ack`) only decides whether that reply line asks for the result or for the
start acknowledgement alone; `none` was retired on 2026-12-14 and now normalises to `report`.
`expectsReply` in `lib/prompt.js` is the single criterion read by both `buildPrompt` and
`watchdog.phaseOf`: dispatch waits only on `report`; a reply kind waits only on `expectReply: true`.

Claiming is separate from wording: every dispatch declares `replyDeclared: true`, which switches
`replyClaim` to strict mode (empty `answers` means a new task, no thread guessing); the thread
fallback survives only for peers that send no declaration. `answers` is attached only when the
outgoing `kind` is a reply kind, so a session that dispatches a second task before answering the
first cannot stamp that dispatch with the first task's id. An acknowledgement sent first does not
consume the one-shot claim, so the result that follows still carries its `answers` id.

The watchdog asks before it complains (0.5.25). When a dispatch passes its threshold the
sender calls `GET /mesh/v1/tasks?ids=<id>` and the peer answers **at that instant**: the
endpoint computes `agentStatus` (`running` / `idle` / `missing`) from the live agent behind
`sessionId`, which the inbound record now stores. No heartbeat is written and no timer runs on
the receiving side — DSH has no readable "last activity", so a stored heartbeat would only prove
the plugin process is alive, not that its agent is working. `classifyRemote` turns the answer
into `running` / `idle` / `gone` / `finished` (the peer already has a `resultAt`) / `unknown`, and
`buildNudge` gives each a different instruction: `running` is an informational notice that also
marks `watchdogPhase: alive` and suppresses the overdue warning, `idle` needs two consecutive
probes before it fires (so "just finished, result in flight" is not read as a stall), and
`unknown` keeps the local verdict while saying in the text that the peer could not be asked.
One probe per dispatch per `watchdogProbeMs` (default 60 s, `0` disables), cached in `probeAt`.

## 5. Test map

| Suite | Command | Covers |
|---|---|---|
| Core / tsnet | `npm run selftest` | discovery, multi-channel endpoints, channel resolution, conversation keys, stall detection (77) |
| Capabilities | `npm run selftest:caps` | sanitising, GPU parsing, retry-on-timeout, claim rules (72) |
| Client render | `npm run selftest:client` | bundle loads, `apply()` registers slots, component output, kill-switch rows + overview bar, chat-window @ source (75) |
| Prompt | `npm run selftest:prompt` | `expectsReply` unified criterion (dispatch vs reply kinds, explicit opt-in), reply target must be a machine name, not `machine/user`; the retired `noWake` wording never reappears; five `kind` values render into `本条性质`, missing `kind` falls back per direction, all messages carry `回复对象`; reply kinds only carry the reply line with `expectReply: true`, no imperatives after the body, `ack` still demands the start acknowledgement, the reply case never appends one, expectReply opt-in (35) |
| Chat-window @ | `npm run selftest:at` | leading `@machine` parsing, name-with-spaces matching, failure wording (19) |
| Chat-window @ (host) | `npm run selftest:at:host` | real `agent/pre-step` → loopback POST, dedupe, offline/ambiguous/closed failures, inbound gate bypass for human tasks, claimed-reply bypass of the length gate (18) |
| Watchdog | `npm run selftest:watchdog` | phase decision (`no-reply` vs `result-missing`), the ack-only blind spot, one nudge per phase, stale/restart/send-failure exclusions, no `NaN`/missing-field text, `max(timeout, ackEtaMs)` so an honest 15-minute task is not reported at minute 5, a `进度汇报` resetting the clock, an undeclared reply ending it, a running peer merely informed and an idle one only after two probes, reply kinds need expectReply (56) |
| Watchdog wiring | `npm run selftest:watchdog:wire` | nudge lands in the *sending* session (live, steered, or resumed), never wrapped by `buildPrompt`, recorded before delivery so a failed delivery cannot re-fire, promised ETA respected end-to-end, a peer still reporting progress is not nagged, a live peer answering running/idle/resultAt over real HTTP, probe disabled at `0`, reply kind with expectReply still nudged (31) |
| Reply claiming | `npm run selftest:approval` | `replyClaim` strict mode once a sender declares, thread fallback for undeclared peers, exact-id claims, window expiry; `continuationClaim` matches answers-less reply-`kind` messages to the newest waiting dispatch and refuses a task `kind` (33) |
| Reply routing | `npm run selftest:reply` | real `mesh_run`/HTTP roundtrip into the live session, host-dispatched dedupe, `ip:port` target, conflicting-origin refusal, uncertain delivery keeps the late-reply route, wake cap + `newSession`, human and agent replies both delivered, same-thread rounds 1..3 stay tasks, a dispatch sent from a replying session keeps `answers` empty, expectReply roundtrip and answering marker (13) |
| Ack visibility | `npm run selftest:ack` | a claimed acknowledgement is still delivered (regression: `bypassGates` was reused by the first-ack gate), a repeat ack does not re-wake, a claimed `进度汇报` wakes too, an unclaimed ack keeps the old path, `17` survives the length gate, first acknowledgements use the same header (no special footer), explicit reply requests retain their address and respect wake caps (10) |
| Kill switch | `npm run selftest:switch` | shutdown merge rules: `off` defaults to true, `all` closes both scopes, strict booleans only (15) |
| Update check | `npm run selftest:update` | version compare/prerelease, manifest multi-source (newest wins when a CDN lags), "failure is not up-to-date" |
| One-click upgrade | `npm run selftest:upgrade` | manifest fields, mirror retry, integrity, tar paths, change classification, atomic swap/rollback |
| Missing `ssh2` | `npm run selftest:sshdep` | SSH must say "ssh2 not installed" (with a fix command), never "peer rejected our key" |

`lib/_selftest-newsession.mjs` is a manual end-to-end check that needs a dev host
running; it is deliberately not part of `npm test` because it creates real agent
sessions (costs tokens).

Everything in `npm test` is **network-free** — the discovery self-test uses a
private multicast group so it cannot pollute a real LAN.

## 6. Releasing

This is a **secondary-development fork** with its own release channel. The update
check and the one-click upgrade only ever read `Zhu-1949/dsh-plugin-mesh`, never npm:
`version.json` at the repo root is the single source of truth, and the tarball is a
release asset of the matching `plugin-v<version>` tag.

```bash
npm run check && npm test
GH_TOKEN=... npm run release:self     # pack -> version.json -> commit/tag/push -> release + assets
GH_TOKEN=... node scripts/publish-self.mjs --dry-run   # only pack + print the manifest
```

The script refuses to publish when `package.json` and the `VERSION` constant in
`lib/index.js` disagree, and it packs the **npm form** (top-level `package/`), which
is what `extractTarball(..., { stripComponents: 1 })` expects. Never bump the version
by hand in only one place; the two must agree or the update check reports a drift.

On this machine `git push` to github.com is frequently reset (`Connection reset` /
`Error in the HTTP2 framing layer`) while `api.github.com` stays reachable, so the
script falls back to the REST API: `scripts/push-via-api.py` replays the branch
commits and `scripts/push-tag-via-api.py` replays the annotated tag. Both rebuild the
objects and **assert the SHA matches the local one**, so the remote history can never
fork from the local one; both take the token from `GH_TOKEN`/`GITHUB_TOKEN`.

Upstream keeps its own npm pipeline; its `release-plugin.sh` / `publish-assets.py` /
`submit-to-awesome.py` scripts were removed from this fork. This fork never publishes to npm.

Notes:
- **Never hand-edit the version.** Two places must agree (`package.json` and the
  `VERSION` constant in `lib/index.js`); `scripts/release-plan.mjs --apply` writes
  both, and `check-version.mjs` rejects a mismatch.
- The bump rule lives in `scripts/release-plan.mjs` and is unit-tested
  (`scripts/_selftest-release-plan.mjs`). Change the rule *and* the test together.
- `scripts/check-tarball.mjs` validates the **published artifact**, not the source
  tree, because `files` in `package.json` decides what users actually get.
- After `npm run release:self`, confirm the new release asset URL returns 200 before
declaring success (no CI polls for you in this fork).
- Keep `llms.txt` and `docs/llms.txt` identical: `npm run check` verifies it.
- Anything non-obvious about the pipeline (retries, rollback, API-push fallback)
  belongs in `scripts/publish-self.mjs` / `AGENTS.md` above; this fork has no `docs/RELEASE.md`.

## 7. Things that will waste your time if you do not know them

- **Android has no `/tmp`** (read-only root). Use `$TMPDIR`.
- **GUI-launched dsh inherits a minimal `PATH`**; runtime probes must augment it.
- **Windows**: `%LOCALAPPDATA%\Microsoft\WindowsApps` is full of zero-byte Store
  alias stubs — it must not be treated as evidence that a runtime exists.
- **git-over-https to github.com is blocked on the author's network.** Use
  `scripts/push-via-api.py` (exact commit replication via the REST API) instead of
  `git push`.
- **`github.io` reachability varies** in mainland China.
- The author's machines: a Mac (this repo), `hos` (Android), `文超-win` (Windows).
  Tasks are dispatched between them with `mesh_run`.

## 8. Contact

https://github.com/Zhu-1949/dsh-plugin-mesh/issues（反馈只走 Issue；二改版不再暴露原作者邮箱）
