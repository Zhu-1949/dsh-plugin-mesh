# 出处与致谢 · Origin and Acknowledgements

本仓库是**个人使用的二次开发副本（私有）**，不是原创项目。
This repository is a **private, personal derivative work**, not an original project.

## 上游项目 · Upstream

| 项 | 值 |
|---|---|
| 项目 | `dsh-plugin-mesh` —— 把跑不完的活交给另一台电脑，跑完结果回到你面前 |
| 原作者 | **peng456** · <https://github.com/peng456> |
| 上游仓库 | <https://github.com/peng456/dsh-plugin-mesh> |
| 许可 | MIT（见本仓库 [`LICENSE`](./LICENSE)，版权行 `Copyright (c) 2026 peng456` 原样保留） |
| 本副本基线 | 上游标签 `plugin-v0.5.25`，commit `f0986ad6f0152bbb99a5f32d4715e8ee006b66e9` |

## 说明

- 代码、文档与设计几乎全部来自上游，**功劳归原作者**。本副本只做了少量本地定制（见下），仅供本人使用。
- 不对外分发、不代表上游立场、不向上游提交；上游的 issue 与邮箱是给上游项目用的，不是本副本的支持渠道。
- `package.json` 里的 `author` / `repository` / `homepage` 仍指向上游，这是**有意保留的溯源信息**，不是漏改。
- 若原作者认为本副本有不妥之处，请联系仓库所有者，我会立即调整或删除。

## 本地定制 · Local modifications

1. **`expectReply` 统一判据**：提示词（`lib/prompt.js`）与看门狗（`lib/watchdog.js`）读同一个 `expectsReply()`。派单类只有 `replyMode: report` 才等结果；回执三类默认不等，只有显式 `expectReply: true` 才等。
2. **统一入站头部**：所有入站消息（含首声开工确认）都走 `buildPrompt`，删除了专用的「系统转述……不要回派」尾注；是否需要回复只由头部 `回复对象` / `回派地址` 两行表达。
3. **看门狗两阶段兜底**：`no-reply`（一声都没有）与 `result-missing`（ack 到了、结果没到）分别计时，尊重对端在开工确认里承诺的工期（`ackEtaMs`），每阶段只提醒一次，并先探测对端状态再决定措辞。
4. **派单超时先问对端**：`GET /mesh/v1/tasks?ids=` 现算 `agentStatus`；running 只做状态通报，idle 需连续两次探测才判停滞。
5. **A 方案防回滚**：插件源码放在 `<profile>/plugin-src/`，`node_modules` 用软链、`package.json` 用 `link:`，避免插件管理器重铺时冲掉本地补丁。
6. **`client/client.js` 隐藏「检查更新」入口**（`MESH_NO_UPDATE_UI_V1`），避免误装上游包后补丁丢失。
7. **跨平台修复**：`/mesh/v1/file` 的越界判据改用 `path.relative`，Windows 反斜杠路径也能正确判断（原来在 Windows 上恒判越界）。

## 致谢 · Thanks

- 谢谢 **peng456** 写出并维护 `dsh-plugin-mesh`：把「另一台电脑」变成可以直接派活的同事，这个想法与实现的完成度都很高。
- 谢谢 **OMDSH**（<https://omdsh.dev/>）对上游项目的赞助。
- 谢谢 DeepSeek Harness 提供的插件机制，让这种改造成为可能。

---

上游是 MIT，本副本同样以 MIT 使用（保留原版权声明）。本副本与 DeepSeek 官方、与上游作者均无隶属关系。
