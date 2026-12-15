/**
 * 生成投递给 agent 的任务提示词。
 *
 * 单独成一个模块（而不是留在 index.js 里）的原因：它是**纯文本生成**、不碰
 * 任何 DSH 上下文，而 index.js 依赖一堆 `@deepseek-ai/*` 包、单测里 import 不了。
 * 实测教训：这里曾经把 `from`（形状是 `机器名/用户`）写进"回派给谁"的指令，
 * 而 `mesh_run` 的 peer 参数要的是**机器名** —— 于是每个收到任务的对端 agent
 * 都会拿着 `lipeng-mac/peng` 去派发、被 findPeer 拒绝、白费一轮。
 * 这种 bug 只有能单测才防得住。
 *
 * ── 2026-12-14 结构重写（用户拍板）──
 *
 * 旧版把约束写成**末尾的一句祈使句**（"做完后用 mesh_run 回派给 X"，以及三种
 * 不同情况下三条语气各异的长句）。真机代价：
 *   · 尾巴与正文之间没有任何结构关系，模型漏读/误读都是一句话的事；
 *   · 判断"该不该回"要靠 agent 读那几个字自己体会，两边理解不一致就互回执；
 *   · 派单方想知道"这单到底完没完"，只能从自由文本里猜（缺陷：第一份进度被当成
 *     结果，20 分钟的任务在第 1 分钟就没兜底了）。
 *
 * 现在改成：**所有约束都在头部的事实行里**，正文之后什么都不写。
 *   · 本条性质  五值之一，一眼看出"这是新活"还是"这是回执"；
 *   · 回复对象  写死"交给谁"，不再靠祈使句劝阻；
 *   · 回派地址  只在"确实要回"时出现（回执类没有这一行）。
 * 于是"要不要回话"不再是一句话的语气强弱，而是**某些行存在/不存在**。
 */

/**
 * 本条消息的性质。中文常量而不是英文枚举：这是要给人看的（会话气泡、台账、
 * 排错时肉眼扫），而且 agent 在 `kind` 参数里写中文比写英文更不容易拼错。
 *
 *   · 新任务    新的一单活
 *   · 追加任务  同一个 thread 上的后续派发（插件按 thread 历史判定，agent 不用填）
 *   · 开工确认  收到就回的那一声「已收到，预计 X 分钟」
 *   · 进度汇报  长任务的中途进度
 *   · 结果汇报  最终结果
 *
 * 前两个由**插件**决定（发送方看得见 thread 历史，agent 看不见）；后三个由 agent
 * 在调 `mesh_run` 时**自己声明**（不填当「结果汇报」）。两边各管一半，谁也不猜。
 */
export const MESSAGE_KINDS = ["新任务", "追加任务", "开工确认", "进度汇报", "结果汇报"];

/** 回执类：发送方是"在回答一单"，不是"派新活"。只有这三种要 agent 自己声明。 */
export const REPLY_KINDS = ["开工确认", "进度汇报", "结果汇报"];

/** 合法值原样返回；空/未知返回空串，由调用方给默认值（**不是**兼容老对端）。 */
export function normalizeKind(value) {
  const s = String(value ?? "").trim();
  return MESSAGE_KINDS.includes(s) ? s : "";
}

export function isReplyKind(value) {
  return REPLY_KINDS.includes(String(value ?? "").trim());
}

/**
 * 发送端对"要不要回音"的声明。只剩两个值：
 *
 *   report —— 要开工确认 + 要结果（默认，绝大多数派发）
 *   ack    —— 只要开工确认，不要结果（派一单通知类的事，派完就走）
 *
 * 原来还有第三个 none（什么都不要），2026-12-14 删掉：台账 200 条派发里
 * report 195 / ack 1 / none 4，而那 4 条全是我自己在对端上做的探测，真实业务
 * 零使用；它还会与「派单必须分钟内看到回执」这条硬要求打架。
 *
 * 它**只影响提示词措辞与回派地址那一行**，不放宽任何闸门。
 */
export const REPLY_MODES = ["report", "ack"];

/** 非法/缺省一律按 report 处理 —— 宁可多要一次回音，也不静默丢结果。 */
export function normalizeReplyMode(value) {
  const s = String(value ?? "").trim().toLowerCase();
  return REPLY_MODES.includes(s) ? s : "report";
}

/**
 * 发送端对"这条发出去之后要不要等对方回话"的统一判据。
 *
 * 提示词（本文件）与看门狗（watchdog.js 的 phaseOf）必须读**同一个函数**，
 * 否则又会出现"提示词让对端别回、看门狗却还在等"的分裂。判据：
 *   · 回执类（开工确认/进度汇报/结果汇报）：默认不等；只有发送端显式声明
 *     expectReply === true（回执里明确要求对方回话）才等。
 *   · 派单类：replyMode === "report" 才等结果；ack 只要开工确认，不等；
 *     历史记录里 replyMode 为 none/其他非 report 值同样不等（兼容旧台账）。
 */
export function expectsReply(input) {
  const kind = normalizeKind(input?.kind) || (input?.isReply === true ? "结果汇报" : "新任务");
  if (isReplyKind(kind)) return input?.expectReply === true;
  const raw = input?.replyMode;
  const mode = raw === undefined || raw === null ? "report" : String(raw).trim().toLowerCase();
  return mode === "report";
}

/**
 * @param input 入参可能是两种形状：webhook delivery（deliveryId/source）或
 *   mesh task（id/from）。两条入站路径都会走到这里，所以统一做一次归一化 ——
 *   曾经因为只认前者，导致提示词里出现 "任务 undefined / 来自 undefined"。
 */
export function buildPrompt(input) {
  const id = input?.deliveryId ?? input?.id ?? "unknown";
  const from = input?.source ?? input?.from ?? "unknown";
  const thread = input?.thread || id;

  // 回派时该填的机器名。
  //
  // `from` 的形状是 `${machine}/${user}`（见 mesh_run / /mesh/api/send 里构造
  // payload 的地方），而 **mesh_run 的 peer 参数要的是机器名**，不是"机器名/用户"。
  // 直接把它塞进指令，对端 agent 就会派发到不存在的名字上。实测被 hos 抓到：
  // 它按指令直发被拒，自己改成机器名才成功 —— **agent 能自救不代表指令是对的**。
  const replyTo = String(input?.fromMachine || "").trim() || String(from).split("/")[0] || "unknown";

  const isReply = input?.isReply === true;
  // 性质：插件已经判好的就用；缺失时按"回执还是派发"给最保守的默认。
  const kind = normalizeKind(input?.kind) || (isReply ? "结果汇报" : "新任务");
  const answerOnly = isReplyKind(kind);
  const replyMode = normalizeReplyMode(input?.replyMode);
  const waitForReply = expectsReply({ ...input, kind, isReply });

  // 开工确认（2026-12-02 用户要求）：派单方要能在会话里看到"对端已接手"。
  // 回执不加：回执再要求 ack 就是互回执循环。
  const ACK_REQUEST = "收到后请先立刻回一条「已收到，预计 X 分钟」，再开始干活。";
  const rawTask = String(input?.task ?? "");
  // 派单方已经自己写了这条要求时不重复（否则模板会和手写各来一遍）。
  const hasAckRequest = /收到后请先[^\n]{0,20}回一条|回一条「已收到/.test(rawTask);
  const wantAck = !isReply && !answerOnly;
  const taskBody = wantAck && !hasAckRequest ? `${ACK_REQUEST}\n\n${rawTask}` : rawTask;

  // 回复对象：回执只回本机用户；派单类永远带上发送端（2026-12-14 用户拍板：
  // replyMode 只剩 report/ack，两者都要发送端，于是不必再判断）。
  // 回执类如果显式要求对方回话（expectReply），也要把发送端写进回复对象。
  const targets = answerOnly
    ? waitForReply
      ? `本机用户｜发送端(${replyTo})`
      : "本机用户"
    : replyMode === "ack"
      ? `本机用户｜发送端(${replyTo}·只回「已收到」)`
      : `本机用户｜发送端(${replyTo})`;

  // 回派地址：只在"确实要回"时出现。这一行是**动作**，不是劝导 —— 旧版把动作
  // 写在尾巴里，现在挪到头部，与「回复对象」挨着，读一行就知道结果该发给谁。
  const dispatchLine = answerOnly
    ? waitForReply
      ? `回派地址: peer=${replyTo}, thread=${thread}（这条回执需要你回话：用 mesh_run 回派，kind 填「结果汇报」；中途进度填「进度汇报」）`
      : ""
    : replyMode === "ack"
      ? `回派地址: peer=${replyTo}, thread=${thread}（只回开工确认，kind 填「开工确认」；结果不用回派）`
      : `回派地址: peer=${replyTo}, thread=${thread}（做完用 mesh_run 回派，kind 填「结果汇报」；中途进度填「进度汇报」）`;

  const header = [
    `[DSH Mesh 任务 ${id}]`,
    `来自: ${from}${input?.fromMachine ? ` (${input.fromMachine})` : ""}`,
    `线程: ${thread}`,
    `本条性质: ${kind}`,
    `回复对象: ${targets}`,
    dispatchLine,
  ].filter(Boolean);
  return [...header, "", taskBody].join("\n");
}
