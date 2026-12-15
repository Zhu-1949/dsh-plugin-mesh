/**
 * 派单超时兜底（watchdog）：**没有任何回音**与**只有 ack 没有结果**是两件事，
 * 必须分开计时 —— 这是本模块存在的唯一理由。
 *
 * 为什么不能用 `replyAt` 一个字段判定：
 *   `replyClaim` 在收到对端**任何**回音时就把 `replyAt` 写掉（index.js 的
 *   `if (claimed && !claimed.replyAt)`），而本插件模板默认要求对端先回一声
 *   「已收到，预计 X 分钟」（prompt.js 的 ACK_REQUEST）。于是 ack 一到
 *   `replyAt` 就有值了 —— 但凡只盯 `replyAt` 的看门狗，在最常见的失败形态
 *   （**ack 来了、结果没来**）下永远不会触发，属于「看起来有保护、实际没保护」。
 *   2026-12-12 真机佐证：thread postrestart-2024 的 outbound t-56066510c9dd
 *   replyAt 正是 ack「已收到，马上做」到达的时刻，而结果「17」随后才到。
 *
 * 所以这里用两级时钟，字段都是**附加字段**，不动 `replyAt` 的语义
 * （`replyClaim` 的回退分支靠 `!o.replyAt` 判「这条派发还没被认领」）：
 *
 *   ackAt    首次回音是「开工确认」的时间
 *   resultAt 首次回音是「有内容的结果」的时间
 *
 * 阶段判定（见 phaseOf）：
 *   done            已有结果 / 根本没送达 / 本来就不要结果
 *   no-reply        一个回音都没有            → 从派发时刻计时
 *   result-missing  有回音但只是开工确认      → 从首次回音计时
 *
 * 2026-12-14 追加（方案 A）：到期时**先问对端**再决定说什么。
 * 只看本地台账，「5 分钟没回执」既可能是对端崩了，也可能是它正在跑一个 20 分钟的
 * 任务 —— 两者用同一句告警，人就学会忽略告警。派单方会去问一次
 * 「GET /mesh/v1/tasks?ids=<id>」，对端**当场**回答它的 agent 此刻在不在 turn 里
 * （agentStatus），于是多出这几种结论：
 *   alive    探到对端仍在 running      → 只通报一次「还在跑」，绝不报超时
 *   idle     探到对端会话已空闲（连续两次）→ 停下了但没回派结果，这是真该去看的
 *   gone     对端的会话已经不在了      → 重启/被回收，任务大概率丢了
 *   finished 对端记录里已有结果        → 结果没送到你这边（回派丢了）
 *   unknown  拉不到 / 它没这条记录      → 退回本地判断，并在正文里说明「没问到」
 * 接收侧不跑定时器、不写心跳：DSH 没有可读的「最后活动时间」，定时心跳只能证明
 * 进程活着，而这里要的是「agent 有没有在干活」，这只能当场问。
 *
 * 每个阶段最多提醒一次（watchdogPhase 记录已提醒过的阶段）：提醒的用途是
 * 让人/agent 去看一眼，反复催只会变成新的噪音源。再次重启后同一阶段也不会重发
 * —— 阶段名已落盘。
 *
 * 边界（有意为之，不是遗漏）：
 *   · 只看**本进程生命周期内**派出的单（`sinceMs`）。否则重启时会把历史上
 *     所有没等到结果的派发一次性全部翻出来提醒，一开机就是十几条噪音。
 *   · 超过 `staleMs`（默认 24h）的旧单不再提醒：那不是「等回音」，那是陈年记录。
 *   · `ok === false`（没送达）不提醒：发送方当场就知道失败了，不需要 5 分钟后再说一遍。
 *   · replyMode 为 ack / none 的派发不提醒：那两种模式本来就不要结果
 *     （prompt.js 的尾句已经明确告诉对端「不要回派」）。
 */

import { expectsReply } from "./prompt.js";

/** 默认阈值：5 分钟没回音就算「卡住了」。用户 2026-12-12 明确选定。 */
export const DEFAULT_TIMEOUT_MS = 5 * 60_000;

/** 超过这么久的旧单不再提醒。 */
export const DEFAULT_STALE_MS = 24 * 60 * 60_000;

/** 判定这条派发现在处于哪个阶段。纯函数，不读时钟。 */
export function phaseOf(rec) {
  if (!rec || typeof rec !== "object") return "done";
  if (rec.resultAt) return "done";
  // 没送达不是「等回音」，发送方当场就看到了失败。
  if (rec.ok === false) return "done";
  // 要不要等对方回话，与提示词（prompt.js）读同一个判据：派单类只有 report
  // 才等；回执类默认不等，除非发送端显式声明 expectReply（回执里要求对方回话）。
  // 旧台账没有 kind/expectReply 字段时，expectsReply 会按 replyMode 回落，
  // 因此 replyMode=ack/none 的旧记录、以及旧版发出的派单都与原来一致。
  if (!expectsReply(rec)) return "done";
  // ackAt 是本模块上线后的新字段；老记录只有 replyAt，按「已听到回音」处理，
  // 这样升级前派出去、升级后才超时的单也能被兜住。
  //
  // progressAt 也要算「有回音」：对端可能不回开工确认、直接甩进度，那不是
  // 「一条消息都没有」，用 no-reply 的措辞会误导人去查网络。
  const heard = rec.ackAt || rec.replyAt || rec.progressAt || "";
  return heard ? "result-missing" : "no-reply";
}

/**
 * 从开工确认里读出对端承诺的工期（毫秒），读不到返回 0。
 *
 * 为什么必须读：模板要求对端首声回「已收到，预计 X 分钟」（prompt.js 的
 * ACK_REQUEST），但在这之前**没有任何代码消费过这个数字**。若不读它，
 * 一个「预计 15 分钟」的任务会在第 5 分钟就收到误报 —— 兜底就成了新的噪音源，
 * 而这种误报比不提醒更糟：它教人忽略提醒。
 *
 * 只认「N 分钟」与「N 小时」（含小数、含「2 小时 30 分钟」），分钟也接受
 * 「min/分」等常见写法；认不出就返回 0，由调用方回落到固定阈值。
 */
export function parseAckEta(text) {
  const s = String(text ?? "");
  if (!s) return 0;
  let total = 0;
  const hour = /(\d+(?:\.\d+)?)\s*(?:个)?\s*(?:小时|时|h\b|hr)/i.exec(s);
  if (hour) total += Number(hour[1]) * 60 * 60_000;
  const minute = /(\d+(?:\.\d+)?)\s*(?:分钟|分|min)/i.exec(s);
  if (minute) total += Number(minute[1]) * 60_000;
  const second = /(\d+(?:\.\d+)?)\s*(?:秒钟|秒|sec)/i.exec(s);
  if (second) total += Number(second[1]) * 1000;
  if (!Number.isFinite(total) || total <= 0) return 0;
  // 离谱的承诺（>12h）不当真：那多半是「预计 1 天」之类的随口说法，
  // 照它推迟会让兜底实际上被关掉。
  return total > 12 * 60 * 60_000 ? 0 : Math.round(total);
}

/**
 * 把「对端此刻在不在干活」翻译成一个可以照着说话的判定。
 *
 * 为什么要有这一步：只看本地台账，5 分钟没回执和「对端正在跑一个 20 分钟的任务」
 * 长得一模一样。而这正是方案 A 要补的洞 —— 到期时去问一次对端，它会如实回答
 * 自己的 agent 是不是还在 turn 里（GET /mesh/v1/tasks 的 agentStatus）。
 *
 * 五种结论，措辞完全不同（见 buildNudge）：
 *   running   对端会话正在跑          → 只是状态通报，不是故障
 *   idle      对端会话空闲但没回结果  → 它停下了，这是真该去看一眼的
 *   gone      对端的那个会话已经不在了 → 重启/被回收，任务大概率丢了
 *   finished  对端记录里已有结果       → 结果没送到你这边（回派丢了）
 *   unknown   拉不到 / 它没有这条记录  → 退回本地判断，别假装知道
 *
 * 纯函数：输入是探测结果，不读时钟、不发请求。
 *
 * @param {{ok?:boolean, task?:object, error?:string}|null} remote
 * @returns {{kind:string, reason:string, at:string}}
 */
export function classifyRemote(remote) {
  if (!remote || remote.ok !== true) {
    return { kind: "unknown", reason: String(remote?.error ?? "拉不到对端状态"), at: "" };
  }
  const task = remote.task;
  if (!task || typeof task !== "object") {
    return { kind: "unknown", reason: "对端没有这条任务的记录（可能已被挤出它的最近 50 条）", at: "" };
  }
  // 它有结果、我这边没收到 —— 这是「回派丢了」，比任何超时判断都更确定。
  if (task.resultAt) return { kind: "finished", reason: "", at: String(task.resultAt) };
  const status = String(task.agentStatus ?? "");
  if (status === "running") return { kind: "running", reason: "", at: String(task.probedAt ?? "") };
  if (status === "idle") return { kind: "idle", reason: "", at: "" };
  if (status === "missing") return { kind: "gone", reason: "对端的会话已经不在了", at: "" };
  return { kind: "unknown", reason: `对端没有报告会话状态（${status || "空"}）`, at: "" };
}

/** 首次听到回音的时刻（ISO 字符串），没有则空串。 */
export function heardAt(rec) {
  if (!rec || typeof rec !== "object") return "";
  return String(rec.ackAt || rec.replyAt || "");
}

const toMs = (v) => {
  const n = Date.parse(String(v ?? ""));
  return Number.isFinite(n) ? n : 0;
};

/**
 * 扫出此刻该提醒的派发。
 *
 * @param {object[]} outbound 发件箱（index.js 的 outbound 数组）
 * @param {number} now 当前时间戳（毫秒）
 * @param {{timeoutMs?:number, staleMs?:number, sinceMs?:number}} [opts]
 * @returns {{id:string, phase:string, toMachine:string, thread:string,
 *            elapsedMs:number, dispatchedAt:string, heardAt:string}[]}
 */
export function dueNudges(outbound, now, opts = {}) {
  const timeoutMs = Number(opts.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  const staleMs = Number(opts.staleMs ?? DEFAULT_STALE_MS);
  const sinceMs = Number(opts.sinceMs ?? 0);
  // timeoutMs <= 0 表示关掉兜底（配置成 0 就是「别提醒我」）。
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) return [];
  const out = [];
  for (const rec of Array.isArray(outbound) ? outbound : []) {
    const phase = phaseOf(rec);
    if (phase === "done") continue;
    // 同一阶段只提醒一次；换到下一阶段可以再提醒一次（那是新的诊断）。
    if (rec.watchdogPhase === phase && rec.watchdogAt) continue;
    const at = toMs(rec.at);
    if (!at) continue;
    // 只看本进程派出去的：避免重启时把历史欠账一次性翻出来。
    if (at < sinceMs) continue;
    if (now - at > staleMs) continue;
    // 「最后一次动静」= 开工确认 / 首声回执 / 最后一份进度 里最晚的那个。
    // 进度必须参与：否则一条报了 4 次进度的 20 分钟任务，时钟还停在开工那一刻，
    // 第 5 分钟就来一条「结果没回来」——那不是超时，那是它在正常干活。
    const heardMs = Math.max(toMs(heardAt(rec)), toMs(rec.progressAt));
    const base = phase === "result-missing" ? heardMs || at : at;
    // 对端在开工确认里承诺了工期（「预计 15 分钟」）时，就按它承诺的等 ——
    // 否则一个诚实的长任务会在第 5 分钟被判超时。取两者较大值：承诺比阈值短
    // 时仍按阈值（它可能低报工期，不能让兜底缩水）；承诺更长时尊重承诺。
    // 上限由 staleMs 兜住，口头乱报「预计 12 小时」也不会真的把提醒推到明天。
    const etaMs = Number(rec.ackEtaMs) > 0 ? Number(rec.ackEtaMs) : 0;
    const threshold = Math.max(timeoutMs, etaMs);
    const elapsedMs = now - base;
    if (elapsedMs < threshold) continue;
    out.push({
      id: String(rec.id ?? ""),
      phase,
      toMachine: String(rec.toMachine ?? ""),
      thread: String(rec.thread ?? ""),
      // 提醒里要说清「按谁的工期算的超时」，所以一并带出去。
      etaMs: Number(rec.ackEtaMs) > 0 ? Number(rec.ackEtaMs) : 0,
      elapsedMs,
      dispatchedAt: String(rec.at ?? ""),
      heardAt: heardAt(rec),
      progressAt: String(rec.progressAt ?? ""),
    });
  }
  return out;
}

/** 把「已提醒过」记回发件箱记录上（附加字段，落盘时原样保留）。 */
export function markNudged(rec, phase, nowIso) {
  if (!rec || typeof rec !== "object") return false;
  rec.watchdogAt = String(nowIso);
  rec.watchdogPhase = String(phase);
  return true;
}

const minutes = (ms) => {
  // 非有限值绝不能走到「NaN 小时 NaN 分钟」—— 一句「NaN」会让 agent 以为
  // 提醒本身坏了，反而不敢信这条提醒。宁可只说「一段时间」。
  const n = Number(ms);
  if (!Number.isFinite(n) || n <= 0) return "一段时间";
  const m = Math.max(1, Math.round(n / 60000));
  return m < 60 ? `${m} 分钟` : `${Math.floor(m / 60)} 小时 ${m % 60} 分钟`;
};

/** 中文里「7 分钟」前面要空格，「一段时间」前面不要 —— 别写出「你在7 分钟前」。 */
const spaceBefore = (text) => (/^\d/.test(text) ? " " : "");

/**
 * 生成注入给派单方会话的提醒正文。
 *
 * 第一行必须自我声明「不是对端发来的消息」：这段文字会作为**用户气泡**出现在
 * agent 的上下文里，与对端的回执长得一模一样；不声明，agent 极可能把它当成
 * 对端发来的又一条指令、甚至照着它去再派一单。
 */
export function buildNudge(entry) {
  const who = entry.toMachine || "对端";
  const id = entry.id || "（无 id）";
  const thread = entry.thread ? `thread ${entry.thread}` : "无 thread";
  const waited = minutes(entry.elapsedMs);
  const base = "【Mesh 派单超时提醒 · 本地系统发出，不是对端发来的消息】";
  const remote = entry.remote;
  // 探过但没答案时必须说出来：「对方什么都没回」和「我这边查不到对端状态」
  // 是两种完全不同的处境，混成一句会让人按错方向排查。
  const head = remote && remote.kind === "unknown"
    ? `${base}\n（本地探不到对端状态：${remote.reason || "请求失败"}。下面按本地台账判断。）`
    : base;
  // 对端承诺过工期就照着念一遍：让人一眼看出「是它自己说的 15 分钟还没到点，
  // 还是真的超了」，否则容易把提醒读成系统算错了。
  const etaNote = Number(entry.etaMs) > 0
    ? `它开工时承诺的工期是 ${minutes(entry.etaMs)}，已经超过这个承诺。`
    : "";
  // ── 方案 A：先看对端"现在在不在干活"，再决定说哪一种话 ──
  //
  // 这一段的存在理由：只看本地台账，「5 分钟没回执」既可能是对端崩了，
  // 也可能是它正在老老实实跑一个 20 分钟的任务 —— 两者用同一句告警，
  // 人就学会忽略告警。去问一次对端，就能把它们分开。
  if (entry.phase === "alive") {
    const at = String(remote?.at ?? "");
    return [
      "【Mesh 派单进度 · 本地系统发出，不是对端发来的消息】",
      `你派给 ${who} 的任务 ${id}（${thread}）已等了${spaceBefore(waited)}${waited}，仍然没有回执，但**对端还在执行**${at ? `（${at} 探到它的会话处于 running）` : "（探到它的会话处于 running）"}。`,
      "这不是失联，不必重派、也不必催它。你要做的只有一件：把「还在跑」如实告诉用户，然后继续等结果。",
      "（这条是状态通报，只会发一次；如果之后它真的停下或失联，还会再提醒一次。）",
    ].join("\n");
  }
  if (remote && remote.kind === "finished") {
    return [
      "【Mesh 派单结果未送达 · 本地系统发出，不是对端发来的消息】",
      `对端的记录显示它**已经出了结果**${remote.at ? `（resultAt ${remote.at}）` : ""}，但结果没有送到你这边。任务 ${id}（${thread}，${who}）。`,
      "可能原因：回派时网络失败 / 回派被丢弃 / 回派这条在你这边的认领失败（answers 对不上）。",
      `该做的事：读对端 ` + `GET /mesh/v1/tasks?ids=${id}` + ` 看它那条的正文与 routeDecision，再把结果补回来；必要时让它重发一次。`,
      "不要重新派一单新的任务 —— 活已经干完了，重派只会再烧一遍。",
    ].join("\n");
  }
  if (remote && (remote.kind === "idle" || remote.kind === "gone")) {
    const why = remote.kind === "gone"
      ? "它的那个会话**已经不在了**（重启、被回收，或会话被关掉）"
      : "它的会话**已经空闲**（连续两次探到 idle）";
    return [
      "【Mesh 派单超时提醒 · 本地系统发出，不是对端发来的消息】",
      `你派给 ${who} 的任务 ${id}（${thread}）已等了${spaceBefore(waited)}${waited}，而${why}，它没有回派结果。`,
      "这通常意味着：活干完了但忘了回派 / 中途结束了一轮就停住 / 回派被它自己的闸门判成了 noted-only。",
      `该做的事：读对端 ` + `GET /mesh/v1/tasks?ids=${id}` + ` 看它的 status 与 routeDecision；确认没结果再重派一次（想让它接着原会话做就沿用原 thread，想让它重开就换新 thread），或者如实告诉用户这一单没回结果。`,
      "不要因为收到这条提醒就向对端再发一遍一模一样的任务来「走个流程」。",
      "（这条提醒每个阶段只发一次，不会重复。）",
    ].join("\n");
  }
  if (entry.phase === "result-missing") {
    // 两种形态要分开说：只回过开工确认（可能一行代码都没跑），和报过进度后突然没下文
    // （更可能是中途卡住）。混成一句会让人按错方向排查。
    const opener = entry.progressAt
      ? `你派给 ${who} 的任务 ${id}（${thread}）一直在报进度，但**最后一份进度已经是${spaceBefore(waited)}${waited}前的事**，之后再没有下文。`
      : `你派给 ${who} 的任务 ${id}（${thread}）回过一声开工确认，但至今**结果没回来**，已等了${spaceBefore(waited)}${waited}。`;
    return [
      head,
      `${opener}${etaNote ? " " + etaNote : ""}`,
      "开工确认（「已收到，预计 X 分钟」）只说明对端收到了，不说明它做完了，进度报告也一样：可能是它自己卡在长任务里，也可能是回派时丢了、或回派被对端的闸门判成了 noted-only。",
      "该做的事：先用 mesh_tasks 看这条的 ackAt / progressAt / resultAt / remoteStatus，必要时直接读对端的 GET /mesh/v1/tasks 看它那边的 routeDecision；确认没结果再重派一次（想让它接着原会话做就沿用原 thread，想让它重开就换新 thread），或者如实告诉用户这一单没等到结果。",
      "**如果这一单其实已经结束（结果你自己已经拿到，只是对端没打【结果】标记），直接忽略本条即可。**",
      "不要因为收到这条提醒就向对端再发一遍一模一样的任务来「走个流程」。",
      "（这条提醒每个阶段只发一次，不会重复。）",
    ].join("\n");
  }
  return [
    head,
    `你在${spaceBefore(waited)}${waited}前派给 ${who} 的任务 ${id}（${thread}）到现在**完全没有回音**：连开工确认都没有。`,
    "可能原因：对端机器离线 / 任务被对端的内容闸门拦下（太短、限速、冷却）/ 对端回了但认领失败。",
    "该做的事：先用 mesh_tasks 看这条的 remoteStatus 与 note，或直接读对端的 GET /mesh/v1/tasks 看最新入站记录和 routeDecision；确认它确实没在处理，再决定重派一次或把「这一单卡住了」告诉用户。",
    "不要因为收到这条提醒就向对端再发一遍一模一样的任务来「走个流程」。",
    "（这条提醒每个阶段只发一次，不会重复。）",
  ].join("\n");
}
