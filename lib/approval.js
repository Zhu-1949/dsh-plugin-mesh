/**
 * 陌生设备第一次派活时的「确认一下」闸门 —— 纯函数，便于单测。
 *
 * 为什么要有它：默认零配置意味着同一网段里任何连得上 45917 的机器都能让本机
 * 开一个 agent 会话跑东西。对"自己家三台电脑"这是方便，对"公司网络 / 合租 /
 * 咖啡厅"就是敞着门。原来的答案是"你去开配对码"，但那是个**设置项**，没人会
 * 主动打开 —— 而恐惧是装之前就有的，不是用完才有的。
 *
 * 所以它保留了这套判定，但**不再是配置项**：默认关，只在调试时用环境变量
 * `DSH_MESH_REQUIRE_APPROVAL=1` 打开（见 docs/DESIGN-NOTES.md）。打开后陌生
 * 设备第一次派活 → 本机弹一次确认；你点过「允许」之后，这台机器才不再问你。
 * 配对码（requirePairing）比它更强，开了配对码就说明你已经用共享密钥表达过
 * 信任，不再多问一遍。等有人真的要这个能力，再把它捡回配置项。
 *
 * 规则写在这里而不是埋进 3000 行的 index.js：这是安全相关判定，写错了会
 * "看起来拦住了、实际放行"，而这种错误没人会为它写测试。拆出来，单测它。
 */

/** 一次批准记录最多留多少条：设备是有限的，留太多只会让 state.json 变脏。 */
export const MAX_APPROVED_PEERS = 50;

/**
 * 从一条入站任务里取出"这是谁"。
 *
 * 识别优先级：机器名 > 来源地址。**机器名优先**，因为它稳定、可读，用户在
 * 确认框里看到的就是这个名字；地址只作为兜底（旧版本对端、或机器名没填）。
 *
 * @param {object} task `/mesh/v1/task` 落下来的任务对象
 * @returns {{machine: string, address: string, key: string}}
 */
export function peerOfTask(task = {}) {
  let machine = String(task?.fromMachine || "").trim() || String(task?.from || "").split("/")[0].trim();
  // "unknown" 是旧版本对端没填名字时的占位符，不能当成一台叫 unknown 的机器 ——
  // 否则所有老对端会共用一张信任记录。
  if (machine.toLowerCase() === "unknown") machine = "";
  const address = String(task?.sourceAddress || "").trim();
  return { machine, address, key: (machine || address).toLowerCase() };
}

/** 把磁盘上读出来的批准列表归一化 —— 坏数据不能让闸门炸掉。 */
export function normalizeApproved(list) {
  if (!Array.isArray(list)) return [];
  return list
    .filter((x) => x && typeof x === "object")
    .map((x) => ({
      machine: String(x.machine ?? "").trim(),
      address: String(x.address ?? "").trim(),
      at: typeof x.at === "string" ? x.at : "",
    }))
    .filter((x) => x.machine || x.address)
    .slice(-MAX_APPROVED_PEERS);
}

/**
 * 这台设备是否已经被允许过。
 *
 * **有机器名就只认机器名**；没有名字（旧版本对端）才退回地址。
 * 不能"任一命中"：tailnet 反代下多台对端的 sourceAddress 都是 127.0.0.1，
 * 按地址匹配会让允许一台 = 允许全部 —— 闸门形同虚设（本地联调时实测到了）。
 * 机器名大小写不敏感（Windows 上尤其重要）。
 *
 * @param {Array} approved state.json 里的 approvedPeers
 * @param {{machine: string, address: string}} peer peerOfTask 的返回值
 */
export function isApproved(approved, peer) {
  const list = normalizeApproved(approved);
  // 调用方可以只传 {machine, address}，不必先过 peerOfTask；
  // 认不出是谁才返回 false（宁可多问一次，也不默认放行）。
  const machine = String(peer?.machine || "").trim().toLowerCase();
  if (machine && machine !== "unknown") {
    return list.some((x) => x.machine && x.machine.toLowerCase() === machine);
  }
  const address = String(peer?.address || "").trim();
  if (!address) return false;
  return list.some((x) => !x.machine && x.address === address);
}

/** 追加一条批准记录（幂等；超过上限丢最旧的）。 */
export function approvePeer(approved, peer, at = new Date().toISOString()) {
  const machineKey = String(peer?.machine || "").trim().toLowerCase();
  const addressKey = String(peer?.address || "").trim();
  const list = normalizeApproved(approved).filter((x) => {
    // 和 isApproved 同一套规则：有机器名只按机器名去重，没名字才按地址。
    if (machineKey) return !(x.machine && x.machine.toLowerCase() === machineKey);
    return !(!x.machine && addressKey && x.address === addressKey);
  });
  const entry = {
    machine: String(peer?.machine ?? "").trim(),
    address: String(peer?.address ?? "").trim(),
    at,
  };
  if (!entry.machine && !entry.address) return normalizeApproved(approved);
  return [...list, entry].slice(-MAX_APPROVED_PEERS);
}

/**
 * 撤销一条批准（按机器名或地址，大小写不敏感）。
 *
 * @returns {Array} 新列表；没命中时原样返回
 */
export function revokePeer(approved, target) {
  const t = String(target ?? "").trim().toLowerCase();
  if (!t) return normalizeApproved(approved);
  return normalizeApproved(approved).filter(
    (x) => x.machine.toLowerCase() !== t && String(x.address).toLowerCase() !== t,
  );
}

/**
 * 这条任务要不要先问用户。
 *
 * 只看三件事：配置开关、配对码是否已生效、这台设备是否已被允许。
 * **不要**在这里判断"是不是自己派给自己"——那属于路由层，不属于信任层。
 *
 * @param {object} input
 * @param {boolean} input.enabled 闸门是否打开（调试环境变量，默认 false）
 * @param {Array}  input.approved state.json 的 approvedPeers
 * @param {object} input.peer peerOfTask 的返回值
 * @param {boolean} input.pairingRequired pairingRequired(config) 的结果
 * @returns {boolean}
 */
export function needsApproval({ enabled = false, approved = [], peer = {}, pairingRequired = false }) {
  // 只有显式打开才拦：这不是配置项，缺省一律放行（装上就能直接派活）。
  if (enabled !== true) return false;
  // 配对码是比"点一次允许"更强的信任动作：开了它就不再重复问。
  if (pairingRequired) return false;
  if (!peer || !(peer.machine || peer.address)) return true;
  return !isApproved(approved, peer);
}

/** 没有 `answers` 声明时的认领窗口（毫秒）。超窗口的旧派发不再被认领，避免它永远吃掉同 thread 的新任务。 */
export const REPLY_WINDOW_MS = 30 * 60_000;

/**
 * 这条入站任务在回答哪一次派发？返回被它回答的那条派发记录；不是回执则返回
 * `null`。闸门只**查**不改，真正写 `replyAt` 的是处理阶段（见 index.js），
 * 这样"要不要审批"和"要不要当回执"看的是同一个判据。
 *
 * 两级判据：
 *
 * 1. **声明优先**：对端带了 `answers: <任务 id>`，按 id + 机器精确认领。这是
 *    D-001（issue #33）的治本路径 —— 意图由发送方声明，不靠历史推断。
 * 2. **老对端回退**：没有声明时，认领"同机器 + 同 thread"上最早一条**未认领**、
 *    且**本身不是回执**的派发（窗口 `windowMs` 内）。认领一次就写 `replyAt`，
 *    所以同一 thread 的第 2 轮起不会再被当成回执。
 *
 * 为什么"本身不是回执"要排除：我方发出去的回执（`answers` 非空）不期待别人
 * 再回一条。不排除的话，它会在发送方永远挂着，把之后每一轮都判成回执 ——
 * 这正是 issue #33 里那版补丁不管用的原因。
 *
 * @param {Array} outbound 本机发出的任务记录
 * @param {object} task 入站任务
 * @param {number} now 当前时间（毫秒），便于测试
 * @param {number} windowMs 回退判据的认领窗口
 */
export function replyClaim(outbound, task = {}, now = Date.now(), windowMs = REPLY_WINDOW_MS) {
  const list = Array.isArray(outbound) ? outbound : [];
  const machine = String(task?.fromMachine || String(task?.from || "").split("/")[0] || "").trim();
  const declared = String(task?.answers || "").trim();
  if (declared) {
    // id 已经足够唯一，机器名再挡一次伪造：陌生机器不能借一个我们发给别人的 id 绕过闸门。
    return list.find((o) => String(o?.id || "") === declared && String(o?.toMachine || "").trim() === machine) ?? null;
  }
  // 声明优先的第二半：发送方说了"回执一定点名 answers"，那 answers 为空就是新活。
  //
  // 为什么必须住手：回退判据找的是"同机器 + 同 thread 上最早一条未认领的派发"，
  // 而对端**发回来的结果**在我方台账里长得一模一样（toMachine 是我、thread 对得上、
  // 没有 answers、没有 replyAt）—— 于是 30 分钟窗口内，这条 thread 上的下一条真任务
  // 会被一个早已结束的孤儿记录认领，判成回执，提示词尾句换成"不要回派"，
  // 派单方永远等不到结果（2026-12-12 真机：t-c918e4f6415b 被 t-67fdd7845abc 吃掉）。
  if (task?.replyDeclared === true) return null;
  const thread = String(task?.thread || "").trim();
  if (!machine || !thread) return null;
  const window = Number.isFinite(windowMs) && windowMs > 0 ? windowMs : REPLY_WINDOW_MS;
  return (
    list.find((o) => {
      const at = Date.parse(o?.at ?? "");
      return (
        String(o?.toMachine || "").trim() === machine &&
        String(o?.thread || "").trim() === thread &&
        o?.ok !== false && // 没送达的派发不期待回执
        !o?.answers && // 这一条本身是回执，不是待认领的派发
        !o?.replyAt && // 已经认领过
        Number.isFinite(at) &&
        now - at <= window
      );
    }) ?? null
  );
}

/** 回执三类（与 prompt.js 的 REPLY_KINDS 同一组值）。本地复制一份：本文件是纯函数模块，
 * 单测直接 import 它，不想为了三个字符串把 prompt.js 也拖进来。 */
const REPLY_KINDS = ["开工确认", "进度汇报", "结果汇报"];

/**
 * 续报认领：回执丢了 `answers`，但发送方声明了**性质**（kind 属于回执三类）。
 *
 * 为什么需要与 `replyClaim` 并行的第二条路（2026-12-13 真机实测）：
 *
 * 一个长任务里，对端会分多轮回派同一条派发 —— 开工确认、若干份进度、最终结果。
 * 实测对端**只有紧跟任务那一声**带 `answers`，之后换一轮会话再回派，`answers`
 * 是空的（thread watchdog-progress-20261213：ack 认领成功，两条进度全部
 * `answers:""`）。而 `replyClaim` 两条分支都接不住它们：
 *
 *   - 声明分支要 id；
 *   - 回退分支在 `replyDeclared === true` 时直接返回 null（修法一：防止孤儿吃掉
 *     同 thread 上的下一条真任务），且要求 `!o.replyAt`（一处派发只认领一次）。
 *
 * 认领失败不是"消息被忽略"，而是后果更重的**被当成新任务**：提示词重新包装成
 * 「收到后先回一声已收到」、兜底按 ack 时间误催、发件方会话里凭空多出假任务。
 *
 * 判据刻意收得很窄，只补 `replyClaim` 接不住的那一格：
 *   1. 本条性质必须是回执三类（`kind`）—— 派单类永远走 replyClaim，不在这里竞猜；
 *   2. 这一条自己**没有** `answers`（有就走声明分支，两处不重叠）；
 *   3. 同机器 + 同 thread 上**最近一条仍在等结果**的派发（`!o.resultAt`）；
 *      选最近而不是最早：同 thread 里若还挂着一单没回音的老派发，续报属于正在跑的那单。
 *   4. 仍在 `windowMs` 窗口内，且那条派发本身不是回执（`!o.answers`）、没失败（`ok !== false`）。
 *
 * @param {Array} outbound 本机发出的任务记录
 * @param {object} task 入站任务
 * @param {number} now 当前时间（毫秒），便于测试
 * @param {number} windowMs 认领窗口
 * @param {string} [kind] 本条性质；缺省取 `task.kind`（发送方插件写进 payload 的那一个）
 */
export function continuationClaim(outbound, task = {}, now = Date.now(), windowMs = REPLY_WINDOW_MS, kind = "") {
  const k = String(kind || task?.kind || "").trim();
  if (!REPLY_KINDS.includes(k)) return null;
  if (String(task?.answers || "").trim()) return null;
  const machine = String(task?.fromMachine || String(task?.from || "").split("/")[0] || "").trim();
  const thread = String(task?.thread || "").trim();
  if (!machine || !thread) return null;
  const list = Array.isArray(outbound) ? outbound : [];
  const window = Number.isFinite(windowMs) && windowMs > 0 ? windowMs : REPLY_WINDOW_MS;
  let best = null;
  let bestAt = -Infinity;
  for (const o of list) {
    if (String(o?.toMachine || "").trim() !== machine) continue;
    if (String(o?.thread || "").trim() !== thread) continue;
    if (o?.ok === false) continue;
    if (o?.answers) continue;
    if (o?.resultAt) continue;
    const at = Date.parse(o?.at ?? "");
    if (!Number.isFinite(at) || now - at > window) continue;
    if (at > bestAt) {
      best = o;
      bestAt = at;
    }
  }
  return best;
}

/**
 * 这条入站任务是不是在「回答问题」而不是派新活？
 *
 * 回执**必须绕过**首次确认闸门，否则对方把结果派回来时会被本机拦下，整条回路
 * 卡死在"等允许"。判据与 handleInboundTask 共用 `replyClaim`，避免两处漂移。
 *
 * @param {object} task 入站任务
 * @param {Array} outbound 本机发出的任务记录
 * @param {number} now 当前时间（毫秒）
 * @param {number} windowMs 回退判据的认领窗口
 */
export function isReplyToOutbound(task = {}, outbound = [], now = Date.now(), windowMs = REPLY_WINDOW_MS) {
  return replyClaim(outbound, task, now, windowMs) !== null;
}
