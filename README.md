# dsh-plugin-mesh

面向 DeepSeek Harness（DSH）的跨设备协作插件。本仓库是 [peng456/dsh-plugin-mesh](https://github.com/peng456/dsh-plugin-mesh) `plugin-v0.5.25` 的二次开发版；以下说明针对**本仓库 main 分支**，不是上游的功能承诺。

> **版本范围**：当前 `plugin-v0.6.0` 标签和已发布的 0.6.0 资产早于 main 上的安装脚本等修正。固定该标签安装的是旧快照，不包含后续 main 的修改；本文不保证适用于旧标签。

## 能做什么

- **发现设备**：局域网通过 UDP 组播、启动和周期性端口扫描发现其他 Mesh 实例；设备页展示在线状态及其上报的系统、能力等信息。
- **异步派发任务**：在设备页发送任务，或在聊天消息开头使用 `@机器名`；接收方可创建或复用会话执行。派发成功仅表示请求被接收，不代表任务完成。对端 agent 可回传开工确认、进度和结果；回执依赖对端实际运行及网络，不保证必达。
- **查看记录和提醒**：任务页显示近期收发记录、状态及失败信息。默认看门狗在等待回音或结果过久时进行探测和提醒；它不是可靠的分布式作业队列，也不保证恢复中断任务。
- **互联网组网**：可配置 Tailscale/Headscale 的 tsnet 通道，支持多个 tailnet；功能需可用的控制服务、授权和网络。
- **设备入口**：界面提供访问对端 DSH Web 和 SSH 终端的入口；是否能连接取决于对端服务、权限及网络。SSH 是可选功能，需额外安装 `ssh2`。
- **连接控制**：可分别关闭局域网、互联网连接，或全部关闭；状态保存在本机。

## 安装

需要可运行的 DSH 和 Node.js 20 或更高版本。每台参与设备都需安装并运行插件；实际兼容性取决于该 DSH 宿主提供的服务。插件包本身没有声明运行时 npm dependencies，DSH 的服务由宿主提供；互联网组网和 SSH 有额外条件，见下文。

安装本仓库当前 main（非固定版本）：

```bash
dsh plugin --profile web add github:Zhu-1949/dsh-plugin-mesh
```

将 `web` 换成目标 profile；`desktop` profile 请在 DSH Desktop 自带终端中使用 `--profile desktop`。省略版本引用是在安装时选择默认分支，不代表后台持续跟踪 main；重现特定代码可使用固定提交引用。安装后重启对应 DSH 实例。**不要使用不带仓库地址的 `dsh plugin add dsh-plugin-mesh`**：npm 同名包属于上游，不是本二改版。

也可克隆本仓库后执行 `./install.sh --profile web`；脚本默认 profile 为 `desktop`，需要 Python 3。脚本默认尝试安装与本地 `package.json` 版本对应的 GitHub 标签，而不是当前工作树；若要复制克隆的当前代码，明确使用 `./install.sh --profile web --local`。本地复制会修改目标 profile 的 `package.json` 并创建 `.bak`，请先确认目标 profile 和现有配置。卸载使用对应的 `./install.sh --profile web --uninstall`；本地复制安装时也可加 `--local`。

### 检查更新

插件更新读取本仓库的 `version.json` 和对应 GitHub Release 资产，并按版本号判断是否升级，不追踪 main 的每次提交。当前 main 和旧 release 都是 0.6.0，因此检查更新不会把同版本的 main 修复推送给已安装的 0.6.0；需要安装更新的源码快照或等待新版本发布。

## 开始使用

1. 在两台设备分别安装并重启 DSH，在 Mesh 面板为设备设置便于区分的名字。
2. 确认局域网连接已开启；默认 TCP 端口为 `45917`、组播 UDP 端口为 `45892`。网络和防火墙需允许相应通信；发现失败时可在面板发起局域网探测。
3. 在「设备」选择在线设备并发任务，或在会话开头输入 `@机器名` 后接任务内容。通过「任务」查看记录与回执。
4. 派发后若没有结果，检查对端会话、任务状态和网络；接收不等于执行完成，超时提醒也不是完成证明。

同一主机端口被占用时，服务可退回随机端口；这可能影响依赖固定端口的扫描。可用组播发现，或配置额外扫描端口。

### 互联网通道

在 Mesh「连接 → 互联网组网」中添加通道并按界面填写授权信息；默认 `tsnetEnabled` 为 `false`，不会仅因安装就加入 tailnet。首次使用会下载用户态 sidecar：当前代码使用上游 `peng456/dsh-plugin-mesh` 的 `sidecar-v2` 资产，并以源码内固定的 SHA-256 校验。下载需要网络；Tailscale/Headscale 控制服务和中继等是外部服务，不属于本仓库。保护授权码和本地状态文件。

### SSH 终端

对端需运行可访问的 SSH 服务并完成 SSH 身份验证；本机宿主还需能解析可选模块 `ssh2`。缺少它不影响其他 Mesh 功能。插件的错误提示建议在 profile 环境中安装该模块；安装依赖可能需要批准构建脚本，具体以宿主包管理器提示为准。

## 安全与资源边界

- **默认不要求配对**（`requirePairing: false`）：在可达的局域网中，其他 Mesh 设备可能向本机派发会唤醒 agent 的任务。只在可信网络启用；不要将默认端口直接暴露到公网。
- 可在「连接 → 配对码」两端设置相同的码并开启要求；配对码通过局域网明文 HTTP 头传递，不能抵御网络监听，也不是加密通道。远端 Web 入口转发真实 DSH 界面，并受 Mesh 配对策略约束，不是只读查看器：默认免配对时，能访问 Mesh 的设备可能获得 DSH Web 访问能力，即使 Web 本身仅监听回环地址。新任务的 `workspace-write` 权限不约束整个 Web 界面。对不可信网络应关闭局域网 Mesh，或另用可信的加密网络和访问控制。
- 收到的任务是外部输入，agent 可能执行命令并访问文件。新建会话默认 `permissionPreset: workspace-write`、`agentPreset: standard`；空或非绝对路径的 `workspaceRoot` 使用 `<profile>/mesh/mesh-receive-task`（无法确定 profile 时使用 Mesh 根目录下的同名目录）；同一 profile 的任务共用该目录。请按环境设置权限和工作目录，不要把默认配置当成对不可信设备的完整隔离。
- 默认存在防循环唤醒限额和冷却；触发时任务可能只入箱、不自动唤醒。限速不能保证阻止所有循环，agent 往返仍可能消耗 token 和机器资源。
- `mesh_switch` 和界面可关闭通信；互联网关闭会停止 sidecar，但保留通道配置；关闭连接不会停止已经运行的 agent 任务。关闭后如要恢复需显式打开。

## Agent 工具

| 工具 | 用途 |
| --- | --- |
| `mesh_peers` | 查看发现的设备、在线状态和能力。 |
| `mesh_scan` | 主动扫描局域网。 |
| `mesh_run` | 异步派发任务；可用 `thread` 关联对话、`newSession` 强制新会话。 |
| `mesh_tasks` | 查看本机近期收发记录。 |
| `mesh_switch` | 按 `all`、`lan` 或 `internet` 范围关闭或打开。 |

同一事项复用 `thread` 可复用对端会话；派单默认请求开工确认和结果，也可设置只要确认。对端回执是否到达取决于执行和网络。

## 配置与排障

插件配置入口见 [`cordis.patch.yml`](cordis.patch.yml)，主要默认值如下。注意其中 `workspaceRoot` 的旧注释说回退用户主目录，但实际代码使用下表所列目录。

| 配置 | 默认值 |
| --- | --- |
| `port` | `45917` |
| `useMulticast` / `scanOnStart` | `true` / `true` |
| `scanIntervalMs` | `60000`；`0` 关闭周期扫描 |
| `requirePairing` | `false` |
| `atDispatch` | `true`，只识别消息开头的 `@机器名` |
| `agentPreset` / `permissionPreset` | `standard` / `workspace-write` |
| `workspaceRoot` | 空，使用 Mesh 根目录下的 `mesh-receive-task` |
| `watchdogTimeoutMs` | `300000`；`0` 关闭超时兜底 |

- **看不到对端**：检查双方 DSH 和 Mesh 是否运行、局域网开关、防火墙、网段与端口，然后尝试扫描。多实例随机端口可能需要额外配置。
- **派发被拒绝**：检查目标是否启用配对、双方配对码是否一致，以及设备是否在线。
- **任务已接收但没运行或没结果**：检查任务记录、对端会话和限流状态；短消息或命中限流时可能只入箱。检查回程网络；不要把一次接收成功当作任务成功。
- **互联网或 SSH 连接失败**：分别检查 sidecar 下载与校验、授权和控制服务，或检查 `ssh2`、对端 SSH 服务及登录凭据。

## 开发与许可

在仓库中运行 `npm run check` 和 `npm test`；部分加载检查允许缺少由 DSH 宿主提供的依赖，不能代替真实 DSH 环境下的端到端测试。发版信息见 [`AGENTS.md`](AGENTS.md)，问题反馈至 [本仓库 Issues](https://github.com/Zhu-1949/dsh-plugin-mesh/issues)。英文说明 [`README.en.md`](README.en.md) 尚未按本次中文重写同步，应以代码为准。

MIT 许可，详见 [`LICENSE`](LICENSE) 和 [`NOTICE.md`](NOTICE.md)。感谢原作者 [peng456](https://github.com/peng456)。
