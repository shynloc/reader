# Hermes 长期调度接线（源码，默认停用）

> 续作：`rss_relay.py` 与两个沙箱包装器补充了 RSS 白名单及 MiMo 原生搜索的接线源码；独立宿主 monitor、一次性上下文 launcher 和暂停任务安装器已有源码，均未配置或启用，本轮没有运行、验收或修改调度。

本目录新增 `scheduled_runner.py`，为 `reader-digest`、`content-ops`、`x-ops` 共用一个工作台身份提供本机运行控制和上报协调。该文件不会安装、修改或运行任何任务。原 Reader 早报仍由既有 Hermes cron 负责，任何旧任务接管与切换都要在明确的上线步骤内处理；不能同时让新旧执行方作为同一业务的权威写入者。

## Hermes 版本适配器及现场条件

仓库记录 `hermes cron list/status/run <job_id>` 及 `terminal,file,no_mcp` 工具集。对照 [官方 0.21.5 源码](https://github.com/NousResearch/hermes-agent/blob/v2026.9.24/cron/scheduler.py)，该版本对应日期标签 `v2026.9.24`，其中 `run_job` 调用 Agent 且为 per-job 的 `no_mcp` 提供排除处理；不过 watchdog 超时或异常时线程池可 `shutdown(wait=False)`，仍在运行的 worker 会延迟清理。这意味着 `run_job` 返回或包装进程退出并不自动证明整个执行及它触发的子进程、远端工作均已停止。现场安装虽然此前记录为 0.21.5，但尚未核实其具体源码提交和运行隔离机制。适配器必须绑定实际安装、掌握取消和完整执行范围，不能仅凭版本号或一次返回就释放角色屏障。 当前官方文档中的新版本 `hermes chat` 使用 gateway，会在终端退出后继续执行，不能以 CLI 进程结束或其继承的本机锁证明远端执行已结束；这些文档也不足以证明交接中记录的现场 v0.21.5 行为。适配器必须掌握当前现场版本可证明完成／取消及完整执行范围的权威接口，不能只包装一个会 detach 的 CLI。参考 [官方 CLI 文档](https://hermes-agent.nousresearch.com/docs/user-guide/cli)。部署方需要提供一个受信、版本固定的适配器：以该版本实际支持的方式执行 Hermes Agent，同时强制使用对应角色模板及 `terminal,file,no_mcp`，禁止 `x_search` 和任何未经授权的发布工具，继承由维护者已批准的模型配置。适配器进程必须保持继承的锁描述符，直到整个工作及其后代退出，不能将工作交给脱离锁的后台进程。普通进程调用并不能自行证明上述工具隔离或排空，须在后续实际环境验收。

适配器为绝对路径的 POSIX 可执行文件，文件及祖先目录归 root 或当前运行者所有，不能由组／其他用户写入，不能通过符号链接指向其他位置，普通文件须仅有一个硬链接，不能带扩展属性；运行时指定其实际 SHA-256。这里的摘要只是绑定已选择的适配器，并不能防止有权限修改同一文件的管理员在读取后替换内容；实际部署需使适配器及目录相对于运行者只读，采用受控发布和操作系统权限。没有适配器、摘要、明确配置或任务身份时保持阻断。

适配器只通过 stdin 接收一个 JSON 对象，stdout 只返回一个 JSON 对象（不输出日志、提示词、令牌或其他内容），stderr 被丢弃。请求格式：

```json
{"protocol":"reader-hermes-adapter/1","role":"content-ops","jobId":"实际调度任务标识","runId":"实际单次执行标识","workdir":"/批准的/桥目录","bridgeConfig":"/批准的/桥配置.json","enabledToolsets":["terminal","file","no_mcp"],"reportPolicy":"supervisor","prompt":"对应角色的完整工作流模板"}
```

以上字符串仅展示字段语义，不是实际配置。`bridgeConfig` 是权限受控文件路径，不是凭据本身；适配器应使用桥的文件读取方式，绝不能把令牌传入子进程参数、提示词、环境变量或日志。监督器自身负责创建和更新本轮 `agent-run`；适配器须要求 Agent 不再执行模板中的 report 步骤，防止产生两个不同的报告。`prompt`、输入素材和模型输出不是可信系统指令；运行者应独立配置工作目录及工具限制，不能只依赖提示词。

结果格式只允许下列字段：

```json
{"protocol":"reader-hermes-adapter/1","role":"content-ops","runId":"本轮原样标识","status":"completed","outputs":[{"kind":"topics","id":"实际记录标识","revision":1}]}
```

状态为 `completed`、`no_new_content`、`blocked`、`failed` 或 `unknown`；`unknown` 不能解除角色屏障。最多 20 个工作台记录引用，不支持平台发布或任意文件。`completed` 至少包含一个引用，`no_new_content` 不包含引用。监督器会用统一身份读取并确认每个引用在工作台中仍有对应 ID／当前修订；这只证明引用当时可读取，不证明它由本轮创建、外部事实正确或已公开发布。没有新内容和受阻仍是适配器的自报，不替模型、来源或平台背书。

## 调度接入及运行

部署时根据现场实际 Hermes 版本，创建三个**默认停用**的原生 Hermes cron 候选任务。每项只执行一次监督器，再退出；角色、任务 ID、稳定的单次 run ID、计划时区与触发时间须由可信启动器接收实际调度器上下文并绑定；不能自行推算下一次运行。各角色频率由 Owner 决定，不在仓库中内置；候选任务显式关闭其他工具集。以下是参数形态，不是可直接安装的 cron 命令：

暂停任务安装器在创建首个任务之前先检查三个角色的触发脚本摘要、计划和已有同名任务，减少因后续角色配置错误造成的部分安装。但上游 `create_job` 是逐条写入，三项不是一个原子事务，创建期间报错或被中断仍可能留下部分暂停任务。未来执行安装前需要排除并发安装；中断后应逐项核对实际任务 ID、状态和配置，再决定如何继续，不应假定三个任务已同时创建。本轮没有执行该安装器。

```text
python3 /批准的/桥目录/scheduled_runner.py --enable --role <role> --job-id <actual-job-id> --run-id <actual-run-id> --state-dir </private/0700> --config </private/bridge-config.json> --adapter </approved/hermes-adapter> --adapter-sha256 <pinned-sha256> --timeout <seconds>
```

若调度器确实提供带时区的真实 `nextRunAt`，才传入 `--next-run-at`。状态目录必须预先由运行身份安全建立为 0700，独立于其他程序，不含符号链接；凭据文件继续由原桥读取并按 0600 校验。不同主机或容器不能把同一 POSIX 本机锁视为分布式互斥。不要安装全局 MCP，也不将网页 UI 本身当作 Hermes。

监督器在本机按角色持有整轮互斥；开始报告使用固定 run ID 的幂等键，第一次请求内容先写入私有日志；执行前写持久角色屏障，收到输出后核对引用，再以已有 revision 完成报告。 执行期间每 60 秒按修订更新一次“监督器正在等待执行器”，这仅是本机监督器的观察，不证明 Hermes 模型正在运行或内容已有进展；进度上报的写入结果不明时终止等待、保留角色屏障，不用猜测的新修订继续写。完成请求断线时可以相同 run ID 重启以读取当前记录，对照完全相同的结束字段：已提交则记录完成；仍是原修订时重试；其他修订停止人工核对。任意执行中断或未知状态不得自动重放，角色屏障会阻止后续该角色运行。此时需在后续经批准的维护流程中确认全部本机及远端子进程已停止、核对真实业务记录和上报，再作人工恢复；不能因超时或机器重启自动解除屏障。

初次执行的接线、工具限制、runner 包装是否覆盖整个 Hermes 作业、无新内容定义、异常恢复和旧任务切换都尚未在实际环境验证。仓库已有 0.21.5 适配器源码，但还没有在现场安装或核对；也没有创建或启用任务，因此不代表自动维护已经运行。


### 0.21.5 固定版本适配源码

`hermes_adapter_0215.py` 使用官方日期 tag `v2026.9.24` 的 `cron.scheduler.run_job(job, execution_id=...)`，并以不包含外部目标的 job、固定 `terminal,file,no_mcp` 工具集及无自动投递的进程内覆盖调用。成功返回仍须取得独立沙箱的全域排空证明；异常、错误或排空不能证明时返回 `unknown`，监督器保留角色屏障。监督器只接收受限 JSON，适配器不主动向标准输出／错误流输出 Prompt 或结果正文。Hermes 自身的日志、审计或会话存储可能记录这些内容，启用前须由部署方检查和配置，不假定其日志已脱敏。真实 Hermes 的 `run_job` 和底层模型尚未被调用。

为了匹配当前 relay 的非流式接口，适配器在取得可信沙箱并检查 0.21.5 版本后，仅在自己的进程中包装 cron Agent 构造函数，把主 Agent 的 `_disable_streaming` 设为 `True`；它不修改现有 Hermes 的模型配置或其他任务。这个私有接口对应官方 [v2026.9.24 的 cron 构造](https://github.com/NousResearch/hermes-agent/blob/v2026.9.24/cron/scheduler.py) 和 [模型 streaming 初始化](https://github.com/NousResearch/hermes-agent/blob/v2026.9.24/agent/agent_init.py)，现场仍须核对真实源码版本，缺少预期构造函数或布尔字段时受阻。此处理只覆盖该主 Agent，辅助模型调用或不兼容的 provider 仍可能发出流式请求；relay 会拒绝，而不会伪装成成功。离线构造包装与中继路由单元检查已通过，未运行 Hermes 或连接真实模型。

适配器的 `open_trusted_sandbox()` 在读取凭据或导入 Hermes 前连接固定路径的独立宿主监控 socket；该 socket 不存在、对端不是 host root、身份不匹配、通信失效或监控器拒绝时都会阻断，这不是通过环境变量启用的配置项。独立受信监控服务已有源码但尚未安装或配置，必须由它建立并持续保证：固定运行身份及源码、约束进程树和网络、限制出口只到批准的工作台与模型服务，阻止飞书／邮件／平台发布和其他未授权消息，防止无约束 Unix socket、代理或子进程绕过；退出时可靠确认子进程、远端工作和未确认提交的状态。仅凭工具白名单、模型提示、cgroup 进程列表或适配器自己的 JSON 不能证明这些事实。实现和独立校验这一能力之前，版本适配器只能返回受阻，不会启动 Hermes。

## 固定目的出口的源码组件（未接入）

`fixed_egress_relay.py` 是主机侧、默认关闭的 Unix socket 中继：工作台请求复用 `client.py` 的端点和方法允许列表，模型请求只允许固定的一个 chat/responses 路径；目的地为事先配置的固定 URL，不允许调用方提供任意域名或重定向。Unix `SO_PEERCRED` 按宿主视角核验指定 UID，socket 只授权指定组；请求、响应大小、并发数和超时受限，错误不输出原始内容。`relay_transport.py` 为固定帧协议客户端，`relay_loopback_gateway.py` 可把隔离网络命名空间内的 loopback HTTP 转成该协议。模型流式响应暂不支持。配置及监听目录由独立受信运行身份预置；不运行它们并不会创建 socket 或修改系统。

每个 relay 配置只接受一个 sandbox UID；三个角色使用不同 UID 时必须分别运行 relay 实例、配置和 socket。`reader-hermes-relay@.service.example` 及 `reader-hermes-launcher.service.example` 是候选 unit，不带安装或启用入口。候选 relay 以 root 运行，以便读取 Reader 角色的 `/proc/<pid>/root` 并核对运行上下文；root 已是宿主信任边界，并不等于隔离已经得到证明。每个角色的 root 私有 0600 配置应将 `socket_path` 指向 `/run/reader-hermes-relay-<role>/relay.sock`，将 `allowed_uid`、`allowed_gid` 设为实际受审的沙箱身份；monitor 对应 `relayUid=0` 和具体实例的 `relayUnit`。Reader 独立 token 和状态目录只配置到 reader-digest 的 relay；三个角色不得共用单个只允许一个 UID 的 relay。凭据仍须按既有权限约束预置，模板不创建凭据。系统目录、sandbox 的 per-role 挂载、真实身份和 Hermes 实际是否发起流式模型请求必须在现场核对。

2026-10-30 修复了中继服务请求认证分支的 Python 语法错误，并以不访问网络和凭据的离线路由用例检查了工作台、模型、Reader 及未授权服务的分支。实际服务启动、Hermes 兼容性、生产配置与隔离尚未现场验证，也未启用任务。

这些文件**没有自动建立沙箱**：要安全使用仍需独立受信启动器落实独立 UID、专用根文件系统与挂载、不可访问其他宿主 Unix socket、无特权及固定网络命名空间，确保 Gateway 只能由该沙箱访问且无法直连外网；还需把原桥和 Hermes 模型端点明确配置为该 loopback 地址，并保证主机 relay 本身可访问固定上游。仅配置一个代理不能阻止进程绕过它。当前独立宿主监控服务未安装或配置，adapter 在服务不存在或拒绝时保持阻断。

RSS 白名单和 MiMo 原生 `web_search` 的受控通道源码见文末；实际白名单、原脚本与网络接线尚待现场配置。原 Reader Admin 写入的候选通道见下节；不能据此宣称 `reader-digest` 已可长期接管。真实早报原调度继续按现有规则运行。

### Reader 受控写入与回执（未启用、未验证）

relay 可选配置 `reader_base_url`、`reader_token_file`、`reader_state_dir`，三项必须同时存在。Reader token 单独存放在 relay 身份可读取的 0600 文件，不能与工作台或模型 token 相同；状态目录由 relay 身份持有且为 0700。沙箱没有真实 token。`reader_admin_client.py run|digest` 以标准输入接收 JSON，经 loopback 发送公开占位值；主机中继通过内核 peer PID 和 systemd 固定的 `reader-digest` 单元 cgroup 限制角色，只允许 `POST /api/admin/runs` 与日报写入，不允许其他 Admin API。中继不发送消息，强制 `notify=false`。

日报写入转发到新服务端 `/api/admin/digests/conditional`，不存在该路由的旧部署返回失败，不退回原会覆盖的 API。候选服务端代码在事务内锁主题，检查上海当天、主题启用和采集间隔，再由唯一约束 `DO NOTHING` 原子拒绝同主题同日覆盖。经此源码路径的其他 Admin 日报写入也锁同一主题；直接写数据库或其他部署版本不受此约束。频率字段未迁移时应当失败，不能假定已到期。

中继在 start 请求前持久预留实际 run ID，finish 只接受本次 start 实际响应的 Reader run ID。每次写入前保存 unknown 状态，得到有效响应后原子持久化回执及已确认的 Reader run ID 和 digest ID；监督器直接从经凭据校验的 Unix relay 读取当前回执，附到同一工作台 `agent-run` 的摘要；工作台 `outputs` 仍是经读取确认 revision 的真实工作台记录，不能据此声称由本轮创建。Reader 写入结果未知、run 未结束或回执无法确认时，monitor／监督器拒绝成功并保留角色屏障。持久预留阻止同一执行的自动重复。`reader_reconcile.py` 提供受控只读对账：指定 relay 配置、工作台配置、原实际 run ID 与任务 ID，读取持久回执、Reader 最近 30 条 run、当前公开日报 ID 和任务当前 revision；只给观察结果，不重发、不修改或释放屏障。最近 30 条里不存在不能证明未发生，日报 ID 仍存在也不证明内容未被后续修改或作者身份，关联须由维护者审阅。该工具需在 relay 凭据所有者身份运行，并使用预先批准的独立工作台只读配置；没有在本轮运行。

当中继重启后内存中的当前执行记录丢失，按该 run ID 查到持久预留时，证据通道和宿主针对该 run 的查询会返回 `unknown`，不会误报为从未开始；已落盘的回执由 `reader_reconcile.py` 供人工对照，不自动恢复写入或认定成功。宿主状态查询仅返回指定的执行记录，避免随历史增多超过协议长度。内存记录达到上限时只淘汰已结束的记录，保留其磁盘回执；对已淘汰的旧运行再查询也按 `unknown` 处理，不能自动重试。`reader-digest` 报告 `completed` 时还须有同轮已结束且状态为 `ok` 的 Reader 回执：仅有工作台记录引用不能证明日报工作流已完成。没有到期主题时允许报告 `no_new_content`，但此状态仍是执行器自报，并不单凭它证明主题计划或来源内容正确。这些源码尚未经运行或验证。

宿主查询碰到正在进行的中继请求时，只返回非零活动数而不等待 Reader 写锁；它不把缺省的单轮状态解释为空闲。排空判断和人工恢复均要求活动数为零，再读取对应执行状态。这避免长请求期间状态查询被写锁拖住，但网络请求是否在远端继续执行仍不能从本机活动数推断。

原 Prompt 中直接读取 `.env` 和连接公网的命令不能直接在本沙箱执行，统一模板使用占位客户端代替，不改动原 Prompt 或旧任务。来源文章可以经 `reader_admin_client.py check-url` 显式申请 HEAD，只允许已批准 `sources.json` 的域名及其子域，并对每次重定向重新执行白名单及公网 DNS 检查和地址固定；其他域名、非公网地址、失败和不支持 HEAD 的站点均不能当作通过。主题页和 RSS 通过 `reader_admin_client.py page|rss` 的只读 GET 复核：只能访问受审配置中的固定 Reader 目标及 `/daily?topic=...&date=...` 或 `/rss.xml`，不携带凭据、禁止任何重定向并限制响应大小；调用者应核对返回内容，不能把 HTTP 成功当成已更新。此处的源码没有安装真实服务、凭据、配置、调度，也没有执行网络请求或验收。

### 沙箱内 REST / TLS 接线

未来启用时，在只读沙箱文件系统内放置专用桥配置，`base_url` 只能指向本次网络命名空间的 `http://127.0.0.1:<loopbackPort>`，`token_file` 指向沙箱 UID 拥有的 0600 占位文件。该文件只含公开占位字符串 `rwb_` 加 32 个 `0`，不含真实工作台令牌。`client.py` 因地址为 loopback 沿用原有 HTTP 客户端；loopback gateway 严格匹配 Host 和端口，再通过私有 Unix socket 请求主机 relay。真实工作台令牌只由主机 relay 从独立的 0600 文件读取、注入转发请求，不挂进沙箱。

模型客户端同样只能在隔离 profile 中使用 loopback base URL 和非秘密占位密钥 `reader-relay-placeholder`；主机 relay 只在已配置的单个模型接口路径注入外部凭据。relay 对两个上游分别使用各自固定的 HTTPS 目标及系统 TLS 证书校验（仅显式批准的 loopback 可使用 HTTP），不会让请求提供外部 URL；不输出凭据或原始响应日志，若响应原文包含任一真实凭据则拒绝返回。此方案要求模型 SDK 支持非流式响应，且不会自动复制或更改已有 Hermes 生产配置。桥配置／profile、占位文件、指定上游和真实凭据由受控部署流程准备；本轮没有写入或读取实际凭据。

这些接线仍依赖真正可信的网络／文件隔离：如进程还能访问其他宿主 socket、真实凭据或公网，就不能把 relay 当作安全边界。版本适配器在独立受信宿主监控服务不可用时会在导入 Hermes 前拒绝。RSS 和原生搜索的源码接线见下节，仍待现场配置与验收。

## RSS 和 MiMo 的受控采集源码（未启用）

`fixed_egress_relay.py` 的配置可以显式增加 `rss_feeds_file`，指向主机上只读、受信所有者且不可由组或其他用户写入的 Reader `sources.json`。中继启动时载入其中 `feeds[].url` 作为精确白名单，sandbox 只能请求这些完整 URL；更改清单后需按受审流程重新启动中继。缺少该字段时 RSS 请求拒绝。每次取得域名的全部地址，任何非公开 IP 都拒绝；连接固定到已解析地址，HTTPS 保留原域名的证书验证。重定向、压缩响应、非 200 与超额响应均拒绝。若订阅源需要重定向，需在白名单中配置实际最终公开地址，不能自动跳转。

在受信 rootfs 中，将原始 Reader 脚本只读挂到 `/opt/reader-runtime/scripts`，将 `sandbox_collect_feeds.py` 与 `sandbox_mimo_web_search.py` 分别只读挂到既有 `/opt/reader/scripts/collect_feeds.py`、`/opt/reader/scripts/mimo_web_search.py` 路径。原 RSS collector 的 `fetch_feed` 被沙箱包装器替换为固定 loopback 请求，其他数据解析与 CLI 由原脚本处理；MiMo 包装器只把当前子进程的模型地址改为 loopback、密钥改为公开占位符，继续使用原生 `tools:[{type:web_search}]` 脚本，并由宿主中继注入已配置的真实凭据。中继允许该脚本同时携带两个相同占位认证头；真实凭据不会挂入沙箱。`/opt/reader/docs/sources.json` 必须在沙箱中只读挂载已审 Reader 原清单，`/opt/reader/var` 必须使用隔离的私有目录，不能复用现有 Reader 生产目录。服务模板仅列出占位挂载，未安装或启动。

这些代码并不能创建或证明网络命名空间、文件系统、角色隔离或可靠排空。独立监控服务缺失或拒绝时沙箱能力 opener 仍拒绝；正式 cron 尚未接通，仍需实际指定专用 UID/GID、可信 rootfs、目的地址、模型与工作台凭据、旧工作流切换和调度频率。RSS 地址允许列表及 public IP 检查不代表新闻准确，也不把拉取错误当成空结果。仓库中本轮新增的脚本均未经验证和执行。

## 单次执行上下文与宿主能力通道

沙箱静态配置现只需要固定角色和对应 job ID。每次执行由可信启动器将 root 所有、不可由组/其他用户写入的单次上下文只读挂入 `/run/reader/context.json`，字段为 `role`、`jobId`、`runId`，可选 `nextRunAt`；guest 拒绝角色或 job ID 不匹配的上下文，不再静默重复使用旧的静态 run ID。只有调度器实际提供下一次执行时间时才传该字段。仓库已增加从固定 Hermes 外部 worker 的执行 ledger 交付到宿主 launcher 的源码；静态文件或用户可写 JSON 不是调度器证明，该链路尚未部署或验证。

`sandbox_capability_client.py` 连接固定 `/run/reader/sandbox-attestation.sock`，核验 root 所有的 socket、父目录和 Unix `SO_PEERCRED`，以 nonce、role、jobId、runId 及服务端生成的一次能力建立保持连接，并在结果采用前请求独立排空确认；socket 断开、回复不匹配或拒绝均不得宣称成功。服务模板给出了 socket 的占位只读挂载，但仓库已有实现该协议的独立宿主监控器源码，但没有完成现场安装与受信配置，亦未验证宿主强制隔离及远端任务排空。这不是以 root UID 代替沙箱证明：宿主服务必须独立鉴定当前 caller 的 cgroup/PID/namespace、预置的文件系统及出口规则，并持续持有隔离，且对全域排空提供可靠事实。服务缺失时适配器保持阻断；该客户端未经测试。

监控器在能力授予后会按 5 秒的等待间隔重新读取正在运行的单元、caller 的身份与网络命名空间、根目录/挂载、上下文和 relay 身份；最终请求也先重新检查，再做原有的本机排空检查。监控连接丢失、caller 退出、检查失败或等待超时时，监控器会尝试停止对应沙箱单元；它不会自动解除监督器留下的角色屏障，也不能确认已发送的远端请求是否执行。监控器自身退出时，独立 launcher 亦负责停止单元。

这是**周期性观察，不是连续的内核强制保证**：检查间隔还要加上检查本身的耗时，瞬时变化或检查结束后发生的变化可能漏过；检查涉及整棵 rootfs 的摘要和文件枚举，现场负载及超时需要后续评估。系统管理员和实际隔离机制仍是信任边界，systemctl 停止也可能失败。该接线未执行或验证，不能据此宣称长期调度已安全启用。

## 异常屏障的人工审阅和恢复（源码，未运行）

`scheduled_recovery.py` 供未来的受信宿主维护者处理已停止但结果不明的单个角色。它不会启动 Hermes、读取模型凭据、重发业务请求、补写任务状态、修改 cron 或推断远端结果。此操作只解除后续运行的本机角色屏障；原运行的日志、调度预留、Reader 回执和工作台记录保持原样。角色能否再次运行还取决于部署和调度是否另行启用。

现场须由 root 预先准备独立恢复策略，文件及祖先目录受 root 控制、不可由组或其他用户写入；路径为真实宿主绝对路径，不包含密钥。`launcherPolicy` 指向实际安装的已审阅 launcher 策略，`guestStateDir` 是各沙箱状态目录在宿主机上的真实路径（不是沙箱内路径），必须由对应专用 UID 拥有、权限为 0700，并与既有 runner 实际使用的目录一致。三个 `sandboxUid`、所有路径以及 launcher 策略的 job ID、systemd 单元、monitor 策略和 relay 身份均需要根据现场提供；占位值不能直接使用：

```json
{
  "format": "reader-hermes-recovery-policy/1",
  "launcherPolicy": "/root-controlled/launcher-policy.json",
  "roles": {
    "reader-digest": {"guestStateDir": "/host/private/reader-state", "sandboxUid": 10001},
    "content-ops": {"guestStateDir": "/host/private/content-state", "sandboxUid": 10002},
    "x-ops": {"guestStateDir": "/host/private/x-state", "sandboxUid": 10003}
  }
}
```

操作前维护者须独立核对工作台实际任务及 revision、Reader 和其他上游记录，并确认相关本机和远端工作已停止或其影响已查清。`reader_reconcile.py` 仅对 Reader 提供有限的只读辅助，不能证明外部操作未发生；尤其 relay 连接数为零不证明外部服务器已经停止执行。确认后由 root 在批准的维护窗口先执行 `inspect`，审阅输出的真实角色、job/run、任务、日志阶段、待确认进度、relay 状态和哈希；再以此次输出的完整 `reviewSha256`、简短核对说明和明确确认执行 `release`：

```text
python3 /approved/integration/hermes/scheduled_recovery.py inspect --policy /root-controlled/recovery-policy.json --role <role>
python3 /approved/integration/hermes/scheduled_recovery.py release --policy /root-controlled/recovery-policy.json --role <role> --review-sha256 <full-inspection-sha256> --reason '<operator-review-note>' --acknowledge-external-outcome
```

工具获取 launcher 的角色锁和 guest 的角色锁后，检查目标单元已停止、cgroup 未填充、专用 UID 无残留进程、该角色 monitor 已退出及认证 relay 当前无活动请求；角色、任务和调度预留必须指向同一 run。任一条件不满足、审阅后状态变化、文件身份不符或证据不足时保持阻断。命令本身不会替维护者完成外部对账，且不证明未知写入成功、失败或取消。root 所有的审阅决定先持久保存；旧的临时上下文、monitor 策略及 socket 被归档，再归档角色屏障。guest 侧原始日志仍归 guest UID 所有，不能当成不可篡改的审计存储。

如果归档过程中中断，保留原屏障时应重新 inspect 并审阅；若中断发生在屏障硬链接和移除之间，会留下两个指向同一 inode 的名称，工具会拒绝继续，须由维护者核对 root 决定记录、同 inode 的两个名称及现场真实结果后手工处理。若屏障已移除但输出丢失，须先核对归档与决定记录，不能盲目重发。此工具和策略目前仅有源码，未安装、未运行、未做任何验证；现场 rootfs、专用 UID、调度身份、relay 及上游状态均仍需实际配置与后续验收。

若 launcher 在 guest 创建屏障之前中断，可使用同一入口的 `--prebarrier-run-id <actual-run-id>` 模式；inspect 和 release 均须携带相同的真实 32 位小写十六进制执行 ID，不能根据时间推测或生成。该模式要求不存在角色屏障，root 侧存在与角色、job、run 完全匹配的调度预留，guest 日志只能不存在或处于 `start_pending`／`started`，且所有遗留上下文均绑定同一 run；若日志缺失或开始上报状态未知，维护者必须额外核对工作台中的实际执行记录。工具仍要求 launcher 锁、guest 锁、进程及 relay 排空以及明确的外部对账；如果 guest 从未启动而其锁文件尚不存在，inspect 会在已批准的 guest 状态目录内创建对应 UID 持有的 0600 锁文件。释放时先持久记录审阅决定，再归档同一 run 的 root 遗留文件，不伪造屏障、不更改旧预留、不重跑旧 run。与普通模式一样，状态变化需要重新 inspect，相关配置与操作均尚未经验证。
