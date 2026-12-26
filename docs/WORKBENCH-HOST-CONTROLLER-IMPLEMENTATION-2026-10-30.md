# 宿主维护闸门：本轮实现及尚缺的强制隔离

本次按要求只编写源码，没有执行脚本、测试、构建、检查、运行服务或操作生产。以下两个新增模块是待接入组件，不能打开生产闸门，也不表示可执行真实迁移：

- `scripts/host_release_peer.py` 为未来宿主控制器与容器 runner 的 Unix 连接提供身份绑定：host 侧 `SO_PEERCRED`、Linux pidfd、进程启动时刻、Docker cgroup ID 和主机 PID/user 命名空间。受审的容器 ID、UID/GID 和启动时刻须由独立控制器提供，不能从客户端请求自行采信。进程身份不是授权，也不是持续写入围栏。对不认识的 cgroup、用户命名空间或非本机 Docker 宿主拒绝。
- `scripts/host_writer_quarantine.py` 为受审的明确 systemd 服务和 Docker 容器提供受限隔离动作：固定 root 控制的策略文件通过现有持久维护日志的 genesis 摘要绑定；先比对容器 ID、名称和镜像，再持久 mask 指定服务、关闭容器自动重启并停止容器；失败时不自动解除已有隔离。该模块不安装、启动或重启服务，没有单独执行入口，也不接入 gate。执行动作前要求对应 Owner 签名并消费一次性审批。它不能阻止 Docker 管理员显式启动容器、未知写入者、直接数据库连接或媒体写入；因此返回值明确为未证明完整隔离，也不推进现有维护日志到 FENCE_ACTIVE。

## 仍需的工程闭环

1. **独立审批与启动**：现有 Owner 签名与防重放实现尚未接到宿主策略、日志 genesis、隔离控制器、runner 的不可更改身份和窗口。需要明确批准策略及固定信任锚的生成/分发/轮换方式，不能把 root 可写的文件、脚本参数、状态标志或 runner 自报视作独立签批。
2. **实际数据库连接强制隔离**：必须对真实 PostgreSQL 的网络和所有 Unix socket 安装并持续保持拒绝策略，列举超级用户、本地 socket、复制/备份连接和管理账户，处理已存在的连接及准备事务；防止配置被重载/替换或守护进程重启后失效。单次观测、定时巡检、HBA 文件存在和停止已知 Web 容器都不能保证持续阻断；管理员能够写入的渠道必须由独立可信机制明确控制。现有 HBA 候选和备份模块未实现安装、持久拒绝、会话排空或授权接线。
3. **媒体与非容器写入者隔离**：识别所有实际的目录挂载、宿主进程、远程进程和文件代理；围栏必须在整个迁移与不确定 COMMIT 对账期间不可被已授权写入者绕开。单靠暂停列在策略内的容器无法阻止新容器、Docker socket、非容器进程或其他主机访问共享存储。
4. **可靠控制器和 runner 生命周期**：宿主服务须在重启后先读取已持久的未完成窗口并保持拒绝，禁止自动恢复写入；受控启动必须将固定镜像、容器 ID、已签策略和不可伪造的操作期租约绑定，控制器与 runner 通信中断或失联时确保 runner 及数据库连接不能继续产生新的未授权提交。不同 Linux 主机/WSL/Docker Desktop 的 PID 与 mount namespace 不可直接混同，`host_release_peer.py` 的身份信息仍需与真实 Docker 主机审阅配置独立绑定。
5. **原生 gate 接线**：待独立审批、上述持续物理控制、持久防重放、后端连接绑定及恢复状态完整后，才能为 `openProductionMaintenanceGate` 和 `assertProductionMaintenanceGate` 配置真正的 native 通道。必须覆盖最后一次 guard 到 COMMIT、COMMIT 结果返回到持久终态之间的窗口；中断时保留隔离与 pending，先独立只读对账，绝不能把周期检测、socket 在线、单次采样或签名报告当作持续强制隔离。
6. **上线输入**：上述实施还需要真实主机由用户审阅并固定的 Docker daemon/网络、PG 实例和管理角色、写入服务/容器及全部远程连接、媒体卷与挂载、宿主服务安装方式和独立审批信任锚；当前会话未探查现场。正式变更须形成具名备份、冻结、回退及旧任务切换方案，并按此前约定取得针对性批准。

在以上闭环完成前，原生 gate 和 HBA 控制器继续默认拒绝；两个新模块不能使生产具备发布条件。后续验收和用户反馈应覆盖故障、强杀、重启、重连、权限变化、未确认提交和真实主机身份，不得沿用旧 fixture 结论。

## 已编写的受限 PostgreSQL 隔离组件（尚未执行）

`scripts/host_postgres_quarantine.py` 实现可由未来受信宿主控制器调用的、范围受限的 HBA 操作，不作为 CLI 在导入时执行。它不打开生产 gate。受限条件是：实际 Linux Docker 宿主的初始 user/PID 命名空间，PostgreSQL 16 及其 peer PID 与控制器位于同一个 mount/PID 命名空间，`hba_file` 精确为 `/run/reader-workbench/hba/pg_hba.conf` 且该文件和目录在 ext4；本地 socket 固定为 `/run/reader-workbench/pg/.s.PGSQL.5432`；已有 root PostgreSQL 超级用户可用 local peer 连接，且原始 HBA 已容许所需管理连接。原 host observer 固定配置、备份目录、隔离日志和 PG 隔离日志必须事先独立安全配置。任何条件缺失时拒绝，不改目标配置。当前未核查真实宿主是否满足这些条件；普通 Docker 私有 mount namespace 与 WSL 跨虚拟机情形可能直接被拒绝。

宿主 root 控制的 `/etc/reader-workbench/pg-fence.json` 为严格结构：`version` 固定为 1，`generation` 为 64 位小写十六进制，`systemIdentifier` 与 `databaseOid` 为 PostgreSQL 身份十进制字符串，`originalHbaSha256` 为原 HBA 摘要，`runnerIPv4` 为经审阅且规范化的单个地址。写入者隔离策略 `/etc/reader-workbench/quarantine.json` 增加 `pgFencePolicySha256` 字段，绑定前者确切字节摘要；该策略本身仍须匹配独立维护日志 genesis 中的 generation 和 evidence。此绑定不等于 Owner 签名或审批，创建这些文件和 genesis 不是本轮动作。

组件在获得以上固定配置和已有权限后，先只读核对 PG/socket/HBA 身份及没有预备事务，再将原 HBA 写入现有受控持久备份，并在 `/var/lib/reader-workbench/pg-fence` 留下 fsync 的 intent。它在同一目录创建 root 所有、PG 组只读的候选文件并原子替换 HBA，规则仅放行 root 的本地 peer 管理和所选 IPv4 上的 `reader` 角色，拒绝其他 local/TCP 及复制连接；发起 reload 后检查规则解析错误并要求配置加载时刻变化，继而终止已有 client backend / walsender 并拒绝残留会话和预备事务。安装、重载与排空各阶段单独落持久记录。遇到失败、进程退出、超时或后续重启，源码不自动恢复旧 HBA、不自动解除隔离，也不会把未知结果写成成功；必须读取 intent 和阶段记录后由可信控制器/人工对账。实际 PG 配置、目录挂载或不同 namespace 所导致的失败不自动回退。

此组件不阻止 root 本地管理员执行数据库写入，不证明受审 IP 仍属于同一 runner，也不强制限制未纳入固定路径的 PostgreSQL socket、其他服务器或共享媒体卷；新 HBA 对已建立连接的排空是一次操作而非无限期禁写。重启后 HBA 是否仍由 PostgreSQL 使用取决于真实服务的固定配置和挂载，源码没有完成服务启动保护。root 或 Docker 管理员可改变配置、身份或启动容器，须由独立可信部署边界控制。故它不能单独证明连续围栏，未接入 `openProductionMaintenanceGate` 或授予 COMMIT/释放权限；仍需要独立 Owner 签批及防重放、完整外部写入者控制、可信 runner 身份与生命周期、强制 PG/媒体隔离和异常提交对账。

## 本轮新增独立签批与受限控制通道

`host_quarantine_approval.py` 在宿主侧读取固定的 Owner Ed25519 SPKI 公钥、固定动作审批文件和附着于独立日志 genesis 的策略指纹。审批内容包含格式、`writers` 或 `postgres` 动作、窗口 generation、写入者策略摘要、PG 策略摘要、Owner 公钥摘要、随机 nonce、签发及过期毫秒时刻，采用域 `reader-workbench:host-quarantine-review:v1` 加 NUL 和按键排序的紧凑 JSON 作为签名字节。最长有效期 15 分钟。签名校验使用固定主机 OpenSSL 和内存 fd，成功后先在预置 root 私有 ext4 日志顺序追加单次消费记录并 fsync；重试同一个 nonce 拒绝。写入者隔离及 PG 隔离各自要求单独签批。重放日志只能在受信 root、原文件系统和不回滚存储的前提下提供保证；该组件没有外部防回滚锚，不能防御 root 删除或回滚整个状态目录。

`quarantine.json` 除原字段外还须包含 `ownerPublicKeySha256` 与 `pgFencePolicySha256`，绑定独立审批公钥及 PG 策略。公钥文件 `/etc/reader-workbench/owner-key.der` 须为 44 字节 Ed25519 SPKI、root:root 0644；两个固定审批文件 `writer-approval.json` / `postgres-approval.json` 为 root:root 0600。root 目录 `/var/lib/reader-workbench/host-review-replay` 和 `.lock` 必须预先受控配置，模块不会创建信任锚、签名、审批或清理日志。审批消费后进程失联或下一步失败，不能自动复用或撤销该 nonce；需审阅持久状态并签发新的准确审批。该批准仅是受限隔离动作的授权，不授权迁移、连接器发布或恢复服务。

`host_release_status_channel.py` 与 `production-host-status-channel.ts` 提供预留的固定 Unix socket 状态帧和宿主 peer/pidfd 绑定接口。每次连接限定操作、序号、随机 nonce、已审 profile 与窗口；当前只支持 `hello` 和 `status`，固定返回 `physical_fence_unconfigured`、`mayCommit=false`、`mayRelease=false`，没有监听器、服务安装或 gate 接线。该通道不能证明外部物理围栏，客户端文件权限检查也不能代替宿主安装及 ACL 的独立控制。生产 gate 继续无条件拒绝；未来若要开放，必须先补齐完整持续强制隔离和已签单次操作租约，不得将此状态通道返回当作放行信号。

这些新模块均为源码，尚未运行、检查、构建、验收或应用到真实机器；预期 host namespace、OpenSSL、PG 授权、目录挂载、SIG reload、单次消费和失联恢复等都尚待后续验收。

## Runner IPv4 归属的受限宿主接线

`scripts/host_docker_runner_binding.py` 为固定受审 Docker 控制通道增加源码级绑定：要求配置 `runnerId`、`runnerName`、`runnerImage`、`postgresId`、`networkId`、`networkName`、`runnerIPv4`、`hostUid`、`hostGid`；全部由宿主可信控制器从独立审阅的配置提供，绝不接受 runner 请求来选取。它要求宿主 Unix socket 收到的 peer PID 等于固定 Docker runner 的实际 host PID，peer cgroup 属于同一容器，runner 镜像、只读根、非特权、用户、PID/network 模式与指定网络/IP 一致；还检查目标主机可见的有效 UID/GID、空能力、`no_new_privs` 与没有 user namespace 映射，并要求指定 bridge 的当前成员仅含该 runner 与固定 PG 容器。状态通道构造及每次读取前后使用该绑定；无法建立或对象发生变化时关闭/拒绝。

这些是有限时间的宿主观察，不会防止 Docker 管理员在观察之间变更网络、端点、路由或启动其他容器；也不识别其他宿主接口、本机 PostgreSQL socket、root/超级用户、额外数据库实例和共享媒体写入者。它因此仍固定返回 `continuousFenceVerified=false`、`mayCommit=false`，不能授权 gate。要真正绑定 HBA 的 runner IP，必须由独立持久机制同时阻止未知容器和宿主进程访问/伪造该地址、确保经过相同 PG 和网络且在整个事务及不确定结果期间生效，并将签批绑定到网络、镜像、容器、PG 与具体窗口。当前源码既未安装此机制，也未接入任何批准的正式入口。

固定 runner 绑定配置 `/etc/reader-workbench/runner-binding.json` 必须是 root:root 0600，字段严格为上述九项。其确切文件字节的 SHA-256 写入 `quarantine.json` 的 `runnerPolicySha256`；再由 Owner 隔离签批绑定完整 `quarantine.json` 摘要。`open_reviewed_runner_binding` 需要调用者持有现有独占维护日志，并核对其 genesis 的策略摘要与 generation；该策略来源检查只为将观察绑定到批准材料，不会把观察提升为持续隔离或 gate 权限。状态通道只接受此种绑定。此策略的生成、密钥配置和签批均未执行。

## 受控状态 runner 与宿主监听（源码，未启用）

`host_release_service.py`、`host_release_entry.py` 和 `reader-workbench-status-runner.service` 增加了一个可安装的受限宿主服务骨架；Dockerfile 将专用 `reader-host-status-client.cjs` 放入 `/app/release-status/client.cjs`，不改变三条迁移脚本清单。该客户端仅做 `hello/status`，固定接受 `physical_fence_unconfigured`、`mayCommit=false`、`mayRelease=false`，不读取密码或连接数据库。宿主服务只接受已创建、已审镜像 ID 和容器 ID、`/usr/local/bin/node /app/release-status/client.cjs` 的固定命令；要求非特权、只读根、丢弃全部能力、no-new-privileges、无设备与暴露端口、禁止密钥环境变量，并仅以只读 bind 挂载预置 `/run/reader-release-control`。禁止挂载媒体、迁移状态卷或其他目录。此 status-only runner 不是生产迁移 runner，不能执行 prepare/apply/reconcile。

`quarantine.json` 新增 `runnerServicePolicySha256`，绑定 root:root 0600 的 `runner-service.json` 确切文件字节；该文件仅含 `format=reader-status-service/1`、`generation`、`profileSha256` 和 `runnerPolicySha256`。`runner-binding.json` 确定已创建 runner、PG、网络和 host uid/gid，须匹配策略与日志。启动动作需 Owner 单独签发 `scope=runner` 的一次性隔离审批 `runner-approval.json`，签批通过后先向预置 root 私有 ext4 `/var/lib/reader-workbench/runner-session` 写入不可覆盖并 fsync 的 intent，再绑定固定 socket、启动已审容器、按实际 host PID 与 pidfd 接入；已有 intent 或残留 socket 均拒绝自动重试，需先人工查看。固定 `/run/reader-release-control/client.json` 须是 root:root 0644，内容仅有 `profileSha256` 和 `generation`，与签批策略一致。socket 为 root:101 0660、目录 root:101 0750；服务禁止覆盖已有 socket。

服务正常退出时试图停止确切容器并追加停止记录；Docker 启动返回不确定也会尝试停止。systemd 示例的 `ExecStopPost` 调用固定的 stop-only 清理路径，该路径要求存在匹配策略和 genesis 的原始持久 intent，只可停止原 ID 容器；不会启动服务、释放围栏或删除业务数据。SIGKILL、主机断电、Docker 失败或清理未运行时仍可能残留容器、socket 或结果不明的持久记录；restart policy 固定为 `no`，不自动重启，也不自动恢复或清除现场。状态 runner 因命令和挂载约束不具备迁移职责；这些限制尚未执行或验收，不能证明真实 Docker/PG 拓扑中的强制安全。

生产维护 gate 依旧无条件拒绝；独立签批、宿主 root/文件完整性、未完成窗口、真实数据库与媒体持续围栏、runner 生命周期和 COMMIT 对账仍未串成可授予生产写入的闭环。新增服务文件仅作待审源码，没有安装、启用、运行、构建或验证。

## 固定生产 runner 启动路径（默认拒绝）

新增 `host_production_runner.py` 和容器内 `private-production-runner.ts`。宿主 `launch_fixed_production_runner()` 的第一步调用 `host_production_authority.open_native_production_gate()`；该 native 函数目前不读取参数、配置、文件、环境或网络，始终拒绝。即使未来完善宿主 gate，必须再由它独立绑定受审 runner 策略摘要，才能读取策略或执行后续步骤；状态通道响应、签名审批、客户端 JSON 或轮询结果均不能自行创建该能力。

宿主预置 root:root 0600 `production-runner.json`，严格字段为 `format=reader-production-runner/1`、`generation`、`runnerId`、`runnerName`、`runnerImage`、`networkName`、`mediaVolume`、`stateVolume`、`sourceSha256`、`envelopeSha256`。确切文件字节摘要由 `quarantine.json.productionRunnerPolicySha256`、维护日志 genesis 及 Owner 单次 `production-runner` 隔离审批间接绑定；完整物理 gate 和此审批缺一不可。候选容器必须先被审阅/创建并固定完整容器 ID 与不可变镜像，宿主 launcher 不创建或更名容器。

准入路径要求镜像固定命令 `/bin/sh /app/release-production/launcher.sh`、用户 100:101、只读根、非特权、全能力丢弃、no-new-privileges、无设备/端口、restart=no，环境变量仅限非密钥的白名单。挂载只能是已审媒体和状态卷（可写），以及固定输入、仅存放 FD 3/4 凭据的私有目录、控制 socket 目录三个只读 bind；无 Docker socket 或额外挂载。固定包与 envelope 在宿主分别流式计算 SHA-256 并核对审阅摘要；秘密目录只检查属主、类型和权限，不读取字节。实际信任锚、目录和数据不是由该源码自动创建。

满足真实 gate 后，宿主为明确 scope 单次消费 Owner 审批，在预置 root 私有 ext4 `/var/lib/reader-workbench/production-runner` 创建不可覆盖并 fsync 的 intent（含窗口、容器及输入摘要），再启动固定容器并写入 started 记录；启动超时或进程失联不自动重试、不清除 intent、不解除围栏，须另行对账。容器启动脚本只打开固定 secret 文件作为 FD 3/4，并执行固定编译入口，不把密钥写到命令行或环境。编译入口先调用原生工作台 gate，再调用不接受用户输入的独立 runner 输入授权；两者当前均无条件拒绝。授权真正实现后入口才读取固定 envelope，核对 Owner 授权的摘要与动作，并以固定输入流追加源码包 SHA-256 校验；生产协调器在完整认证输入前不得执行目标写入。

当前 `executeProductionReleaseEntry` 仍无条件拒绝，native runner 输入授权也未实现；生产 gate、持久强制隔离、可信 secret 输入、媒体 v3 授权与目标协调、启动后跨进程持续持锁、COMMIT 未知后的独立对账仍未串通。Dockerfile 和私有 release bundle 清单已加入源码与启动文件，但本轮未构建、运行或验证；历史 bundle 与镜像不覆盖它们。代码存在并不意味着生产 runner 已可执行迁移。

## 独立的 runner 输入签批绑定（未配置 native 信任）

`production-runner-input-review.ts` 增加与宿主隔离审批分开的 Owner Ed25519 输入审阅：签名域固定，严格绑定 source 包 SHA-256、envelope SHA-256、真实 source capability、host profile 与 host key、固定镜像、runner 容器、窗口 generation、动作、review ID 和有效期。签名有效后复用原生持久 Owner 审批重放消费者，先消费独立 review，再返回进程内不可伪造的 capability；每次取用还要重新要求相同 source、host、state store 与 gate。该消费者复用现有密钥认证状态目录，仅在状态目录和 master 保留且未被可信 root 回滚时具备持久单次消费保证。

`production-runner-authorization.ts` 已连接该授权接口，但其 native 上下文读取器与输入审阅模块的 native Owner 信任锚仍无条件拒绝，二者都不接受调用方提供的 key pin、I/O 或授权回调。生产入口先等待真实 gate，因当前 gate 未实现而在读取 source 或密钥前拒绝；即使未来 gate 配置成功，也必须完成独立 native 上下文与 Owner 信任锚，再通过签批/防重放，才能获取输入摘要。签批不等于持续物理围栏，不能授予 COMMIT 或解除隔离。

这条授权链仍未与宿主签发器、真实 owner 密钥安装/吊销、固定 socket 通道和生产协调器形成端到端生产操作；上述新增仅为源码，未进行测试、类型检查、构建、运行或上线。

## 后续接线（源码，未运行）

生产 runner 的输入授权拆成两阶段：不可变镜像中预置的 Owner Ed25519 公钥是信任锚；固定 root 管理的宿主 bootstrap 文件包含 Owner 签名的输入审阅、host profile、state profile、host 公钥及 host 签名观测。先核对 Owner 签名与 profile 指纹，再按已审 profile 打开固定 native 状态卷、消费 host nonce、核验 host 证明及 bootstrap gate。此阶段只允许读取签名绑定的准确源包、envelope 和凭据 FD，不授予目标或事务权限。包完整认证后，再核对 source capability 并消费持久 Owner 防重放，才能向协调器提供不透明的已完成授权。v2 和 v3 来源使用各自的 opaque getter，不接受普通调用方对象替代。

Owner 公钥及 SHA pin 仅从只读镜像内 `/app/release-production/trust/owner.spki` 与 `owner.sha256` 读取；默认目录不带实际 key，缺失即拒绝。部署者需由 Owner 独立审阅带公钥的不可变镜像 digest，私钥不能放入镜像、仓库或配置。读取会拒绝信任路径及祖先上的覆盖挂载、非 root 文件、符号链接和可写根文件系统。这里仍以受信内核、容器 runtime 和外部独立审核为边界，不防御宿主 root 替换整个镜像或攻击内核。

`openProductionMaintenanceGate` 已增加固定状态 socket 的只读观察，缺失/失败和有效状态均继续拒绝；此行为改变了旧版“默认拒绝之前绝不读固定文件/网络”的语义，旧相关测试和镜像证据不覆盖后续源码。状态 channel 仅返回 mayCommit=false，不代表生产物理隔离。source、state、宿主材料及签名均不能独立创建 gate；连续强制阻止未知写入者、所有数据库连接与共享媒体写入、控制器异常时的持久封锁及 COMMIT 不明对账仍未完成。

宿主 runner 审阅配置增加独立 `/2` 变体，除了 v1 既有挂载，还必须将不同于目标媒体和状态卷的独立受审卷挂载到 `/run/reader-media-stage`，用于 v3 媒体暂存；v1 挂载契约保持原样。具体物理设备、目标卷身份、属主/模式和可恢复空间必须由现场审阅，配置代码不代表相关设施已建立。上述变更没有运行、构建或验证。

固定原生 bootstrap 文件位于 `/run/reader-release-control/bootstrap.json`，宿主必须预置 root:101、0640、单链接普通文件且目录为 root:101、0750。外层固定六字段 `format`（`reader-production-runner-bootstrap/1`）、`hostProfile`、`stateProfile`、`hostPublicKeySpkiBase64`、`hostAttestation`、`runnerInputReview`。Owner 签署的 runner input review 独立绑定 `profileSha256`、host 公钥 SHA、source/envelope 摘要、source capability 指纹、镜像、runner ID、窗口及动作。进程先以镜像内 Owner pin 验签，检查 host profile 与受签摘要一致，state profile 的字段与该 profile 一致；随后使用固定原生状态卷及其宿主 nonce 消费器验证 host 签名，不接受 bootstrap 自带回调或状态 I/O。入口依旧先调用真实 gate，其不可用时不会读取该文件；即使未来 gate 可获取，bootstrap 校验和完整 source 核验仍然是不同阶段，任何一步失败不授予事务或写入能力。缺少 bootstrap、受审镜像 Owner pin、有效签名、状态卷或可信 host 证明均拒绝。

媒体 v3 的宿主签发器调用 `host_production_authority.get_reviewed_attestation_context(gate, profile_sha256)`。该接口先核验原生 gate，当前在读取 profile 或事实之前拒绝；它预留的输出必须来自持有完整连续围栏的原生控制器，包含与独立 Owner 签批匹配的 profile、实际运行窗口、排空与身份事实。不能以调用方 profile、单次媒体/数据库观察、状态响应或未认证 runner 日志拼出成功证明。目前该原生事实生产器与完整围栏均未实现，因此宿主媒体签发、生产 gate 和迁移仍不可执行；未运行验证。

## 宿主控制器持有者生命周期（新增源码，未运行）

`scripts/host_fence_lifetime.py` 提供独立的 root 宿主持有者：要求预置 `/var/lib/reader-workbench/fence-lifetime` 为 root:root 0700 的 ext4 专用目录、root:root 0600 `.lock`，以及已审核的写入者策略与维护日志 genesis。它以 `fence-holder` 专用 Owner 签批及持久 nonce 防重放授权创建持有者；在独占 flock 下持有自身 pidfd，绑定初始 PID、进程启动时刻、boot ID、受审策略与 Owner pin，并将 intent 以独占创建和 fsync 持久化。异常或宿主重启后 intent 不自动删除，后续自动重开会拒绝；正常关闭也保留独立的停止记录，要求人工对账，不自动释放维护状态。相关 `fence-holder-approval.json` 须独立签批，审批不授权任何迁移、提交、重试或围栏释放。

该持有者只证明受审控制器及其持久状态的有限生命周期，并不能阻止 PostgreSQL、其他主机进程或共享媒体卷的写入；其 status 固定 `physicalFenceVerified=false`、`mayCommit=false`、`mayRetry=false`、`mayRelease=false`。本机 root/内核与 Docker 管理员仍属信任边界，root 可回滚整份日志；需要独立防回滚锚。真实网络/socket 的持续拒绝、所有写入者/共享媒体的内核强制隔离、断线时 PostgreSQL 事务和 COMMIT 不明时的保留／独立对账仍未实现，生产 gate 继续拒绝。当前代码没有运行、检查或验收；不得将持有者存活、flock 或 pidfd 状态当作持续物理围栏。

## 审批隔离步骤的宿主会话编排

新增 `scripts/host_quarantine_coordinator.py`，供可信宿主服务按持有者、已审写入者隔离、已审 PostgreSQL 隔离的顺序调用。每个组件继续自行消费独立作用域的 Owner 审批，并在动作前写持久意图；步骤中途失败不会自动恢复或释放先前隔离，现场保留给后续人工对账。会话 `status()` 仅表示这些步骤在同一受控进程中获得返回，持续显示 `physicalFenceVerified=false`、`mayCommit=false`、`mayRetry=false` 和 `mayRelease=false`。

这补充了隔离步骤的源码编排，但不构成新的 gate，也不证明未知连接、其他 socket、共享媒体或 Docker 管理动作已被内核强制阻断。真实拓扑必须先明确，安全控制需要在完整事务及 COMMIT 未知状态中持续生效；仍不能把会话返回或定时检测当成物理约束。本轮未执行该代码、任何验证或生产操作。

## 内核 IPv4 过滤与启动屏障（本轮源码，未执行）

`scripts/host_network_quarantine.py` 可由可信 root 控制器显式调用，读取 root:root 0600 的 `network-fence.json`。该文件严格包含 `format=reader-host-network-fence-policy/1`、原窗口 `generation`、`postgresPolicySha256`、`postgresIPv4`、`runnerIPv4`、`runnerIngressInterface`、`postgresPort=5432`、`bootProtectedUnits`、`postgresUnit`、`containerRuntimeUnit`；unit 名称必须位于受审列表，两个后者至少一个非空，若策略含 Docker 容器则必须指定容器运行时 unit。实际 IP、宿主 veth 和 unit 名均需要未来根据真实环境配置，不使用虚构值。

独立 `network-fence` Owner 审批复用 `reader-host-quarantine-review/1`：`writerPolicySha256` 是原写入者策略摘要，`pgPolicySha256` 字段在此 scope 下明确表示完整 `network-fence.json` 的 SHA-256；网络策略自身再绑定原 PostgreSQL 策略摘要和窗口。审批单次消费后，组件先在 root 私有 ext4 `network-fence` 状态目录 fsync 不可覆盖 intent，再通过固定 `/usr/sbin/nft -f -` 单次事务安装 `inet reader_wb_pg_quarantine`：对配置的 PostgreSQL IPv4:5432，只允许来自指定 runner IPv4 和宿主入口 veth 的转发，其余转发和宿主直接 output 访问丢弃。步骤失败保留 intent，不自动清理、重试、恢复旧服务或移除 nft 规则。

`scripts/host_boot_guard.py` 是可放入受审 systemd unit 的 `ExecStartPre`：读取上述 root 控制的固定 policy，确认 unit 在 `bootProtectedUnits`，非阻塞独占五个预配置意图目录的锁；只要目录不可读、锁仍被维护控制器占用、路径身份变化或任何持久意图/未知文件存在，就拒绝该 unit 启动。部署前需为**每个**受审 unit 审阅并安装固定 drop-in，例如 `[Service]` 下使用 `ExecStartPre=+/usr/bin/python3 -I /usr/local/lib/reader-workbench/host_boot_guard.py --unit=<受审实际unit>`；此处是参数形式，不是已安装服务。恢复必须人工核对持久意图、数据库/媒体和异常提交，不自动删除记录或放行。五个目录须预置为 root:root 0700 且位于受控 ext4，分别为 `fence-lifetime`、`network-fence`、`pg-fence`、`production-runner`、`runner-session`，每个 `.lock` 为 root:root 0600。

内核 nft 表在控制器退出后保留，但**重启会清空**；启动屏障只能约束已安装 drop-in 的 systemd unit，不能阻止管理员、直接 Docker API/其他启动路径、现有打开的媒体文件、其他主机、IPv6、其他目标地址、NAT 后不同路径或 PostgreSQL Unix socket。也不能在 `ExecStartPre` 完成到服务实际启动之间消除新维护窗口的竞争。以上仅是有限粒度的网络控制及重启屏障，不是持续完整物理围栏，`mayCommit=false`，gate 仍拒绝。尚需受审宿主实际拓扑、明确可信管理员及媒体/数据库内核约束和控制器完整生命周期。本轮仅写源码，没有安装 drop-in、运行 nft 或作任何验证。
# 媒体路径的有限只读限制（未构成生产门禁）

`scripts/host_media_quarantine.py` 提供独立、显式调用的宿主步骤：在受信任的 Linux root/Docker 管理边界内，读取预先配置并单独由 Owner 审批的 `media-fence.json`，将卷名绑定到既有生产 runner 的受审配置，核对 Docker 命名卷的固定挂载路径和目录设备、inode、UID/GID，拒绝共享传播和子挂载，并在持久化意图之后，通过 Linux 新挂载 API 创建已只读的脱离式挂载，再一次性附着到该宿主路径。策略包含 `format=reader-host-media-fence-policy/1`、`generation`、`runnerPolicySha256`、`volumeName`、`mediaPath`、`mediaDevice`、`mediaInode`、`mediaUid`、`mediaGid`。单独的 `media-fence` 审批用现有签名格式，在 `pgPolicySha256` 字段绑定上述策略文件的 SHA-256，在 `writerPolicySha256` 字段绑定写入者策略的 SHA-256；审批一次性消费，所有真实值由部署阶段提供。需要预置 root 控制的 `/var/lib/reader-workbench/media-fence/.lock` 及其目录；意图和安装记录不自动清除。启动阻断入口已将该目录纳入持久意图检查。

**这只限制宿主当前挂载命名空间中该路径的新访问，不代表整个卷已隔离。** 先前打开的文件或可写映射、同一文件系统的其他挂载、已有容器挂载、Docker 随后建立的新挂载、其他命名空间或特权管理员都可能绕过；现有 runner 仍直挂 Docker 命名卷，本组件也没有实现只有受审 runner 可写或禁止其他服务挂载。它不创建可写私有别名，不使 `physicalFenceVerified` 或 `mayCommit` 为真。完成这些能力仍需部署拓扑、受审的容器运行时授权和覆盖已打开文件的可靠强制隔离；缺少这些之前生产入口继续拒绝。该代码尚未运行或验证，也未在任何机器上安装挂载或修改服务。

## 媒体限制步骤的协调接线（源码，未执行）

`HostQuarantineSession` 现在在分别完成写入者、网络与 PostgreSQL 步骤后，显式调用需要独立 `media-fence` Owner 审批的媒体路径限制。各组件返回窗口 generation 及已审策略摘要，协调器将其与持有者窗口、写入者策略、PG 策略和生产 runner 策略做一致性绑定；阶段失败保留此前隔离和持久意图，不自动回退、重试或释放。状态仅表明这四个步骤曾返回，不证明这些限制在此后仍然成立，也不能授予任何提交或迁移权限。此协调器不会在模块导入或打包时自动启动。宿主的实际路径、卷身份、审批和持久状态仍须独立准备，完整物理 gate 继续默认拒绝。本次没有运行脚本、测试、构建、类型检查或修改现网。

`host_quarantine_entry.py --hold` 和 `reader-workbench-quarantine-holder.service` 补充固定宿主进程入口：经独立部署、审批及人工启动后才会依次执行上述步骤，步骤返回后持有进程直到收到终止信号；该单元没有 Install 部分，也不会自动重启或自动启动。正常结束只关闭持有者并留下记录，异常结束保留持久意图和已有隔离；都不会自行恢复写入。此进程不监测所有资源，也不能使 gate 开放；服务处于运行状态不代表四步已完成或隔离持续有效。宿主源码包白名单包含该入口和单元，但未实际打包、安装或运行。真实部署前必须根据宿主 systemd、Docker、PostgreSQL、媒体路径、受审管理员边界和逐项签批审阅，并完成后续验收。

## 签发上下文的部分原生观测（源码，尚不能签发）

`host_production_diagnostics.py` 增加 gate 后置的有限原生观测路径。它只接收目标 profile 摘要作为索引，从固定宿主文件重新读取并验签 Owner 审阅材料；然后由既有只读 PG 和媒体观察器独立采集瞬时事实，核对数据库身份、版本及媒体清单与签名 profile 的对应关系，结束时再次核对审阅材料、有效期和 gate。结果刻意使用独立的 diagnostic 格式，仅含有限计数、摘要与采样时间，并明确声明排空、暂停定时任务和连续隔离未证明；不可作为 host attestation、提交许可或恢复许可。

`get_reviewed_attestation_context` 在原生 gate 检查通过后可调用该路径，但仍无条件拒绝生成签发上下文。当前根本没有可接受的 gate，所以调用会在读取宿主输入之前拒绝；没有任何新路径能通过调用方提交 profile、数据、回调或状态自报绕过此限制。PG 瞬时连接清单不表示整个窗口无写入，媒体清单不表示所有挂载和已打开文件被隔离。必须另行实现并持续强制完整隔离、可信排空和安全调度暂停，以及未知 COMMIT 的对账后，才能评估逐项接通真正的签发上下文。该源码和源码包清单没有运行或验证，也没有采集真实环境。

## 宿主源文件独立打包（本轮源码，未执行）

`scripts/build-host-release.mjs` 为宿主 Python 模块、状态服务文件和两份工程说明提供固定白名单的独立源文件包。`--plan` 只输出文件清单；显式 `--output-dir <new absolute directory>` 才创建新目录，复制白名单文件并生成 SHA-256 清单。该步骤不安装、签名或启动服务，不读取环境文件或凭据；失败时保留部分输出供人工核对。包与容器内 TypeScript runner 独立分发。清单摘要不代表独立审批、真实隔离、构建成功或生产放行；宿主安装路径、文件所有权、可信签名及实际策略仍须另行审阅。该脚本本轮未运行或验证。

## Docker 私有 namespace 的 HBA 身份观察

本轮仅只读查看了实际旧 Reader 部署：PostgreSQL 使用私有 PID 和 mount namespace，`hba_file=/var/lib/postgresql/data/pg_hba.conf`，socket 位于 `/var/run/postgresql`，数据在 Docker 命名卷 `reader_reader_pg`；观察时 PG 为 16.14，卷的文件系统为 XFS，HBA 文件为 70:70、0600。宿主路径和容器路径的 HBA 当时指向同一 dev/inode。宿主报告的 LSM 名单含 SELinux 与 BPF。以上仅是采样，不是窗口时的可复用身份或连续围栏证明；没有读取 HBA 内容、修改生产或停服务。

新增 `scripts/host_container_hba_snapshot.py` 作为**只读前置观察**：预置 root 管控的 `pg-container.json`（`format=reader-container-pg-hba/1`）必须通过现有 writer policy 的 `pgFencePolicySha256` 及维护日志 genesis 绑定，精确列出 generation、container/image/volume、实际主机 PID/start ticks、容器 PID/mount namespace、HBA 原摘要及 UID/GID/mode。观察使用固定 Docker socket／固定 volume 路径和 pidfd，比较宿主命名卷中打开的 HBA 与该容器 `/proc/<pid>/root` 中同一文件的身份；二次检查容器和进程、文件以及策略，返回摘要与扩展属性名称，不返回 HBA 正文。该模块已列入宿主源码包，**不执行替换、HBA reload、连接排空或 gate 开放**；仅完成 Python 语法编译，没有在主机安装或运行。

此观察并不解决 SELinux、ACL 和 XFS 上的受控原子替换、备份恢复、数据库 socket 认证、PG 重载／已有连接排空，以及跨网络／媒体持续隔离。现有持久日志与 HBA 安装器要求 ext4、无扩展属性、受限 LSM、宿主同 namespace 和独立 root 本地 peer 管理连接；实际观察的拓扑与这些假设不一致。因此不能把新观察接成现有写入能力，不能将已核对 dev/inode 当作 Owner 审批或安全 reload，也不能以关闭 gate 的判断替代这些待完成的生产能力。需要设计并在独立环境验证 XFS fsync／原子替换、完整保留并核对 SELinux 标签与 ACL、绑定容器本地 PG 管理连接与 PID，完成独立签批和不确定 reload/COMMIT 恢复后再接入。

后续增加 `scripts/host_container_hba_control.py` 并接入宿主隔离协调器：按绑定到维护日志的精确 `pg-container.json` 策略和独立 `postgres` Owner 签批，核对 PG 容器、卷、PID、namespace、系统标识、数据库 OID、runner 及原 HBA，再将原文件和扩展属性值保存到预置私有 `pg-container-fence` 日志；在同一卷排他创建新 HBA、保留 `security.selinux` 和 POSIX access ACL，核对属主／模式和完整属性值后 fsync、原子替换、目录 fsync，并以容器内固定本地 socket、固定 `reader` 超级用户执行 reload 和会话排空。未知扩展属性或无法完全继承时拒绝。启动阻断候选增加此持久意图目录；部署方需预置该目录和锁。

该路径以可信 host root／Docker 管理员和 PG 容器内本地进程为边界；新 HBA 仅允许容器本地 `reader` 管理和受审 runner IPv4，其他本地、远程和复制连接拒绝。按实际现场只读观察，本地 socket 可以由 70:70 身份以 `reader` 连接，但仍须在维护窗口独立核对。已执行 Python 语法和固定规则文本的最小本机检查，没有执行 HBA 修改、独立 Linux/XFS 属性保全或容器管理命令的隔离验证。独立审批与部分现有日志仍经 `backup._security_visibility()` 等拒绝 SELinux/BPF 和 XFS，因此此分支在当前现场仍不能实际完成；它不构成连续数据库／媒体围栏，也不打开原生 gate。中断后的标签、备份、HBA reload 和会话状态须保留日志并单独对账。

随后对宿主审批和日志的有限兼容做了源码接线：受信任宿主 root、内核和 LSM 策略的前提下，已知 SELinux／BPF LSM 不再因名称直接拒绝，未知 LSM 仍拒绝；root 受控配置和日志的可读 `security.selinux` 标签允许存在，未知扩展属性（包括配置／日志 ACL）仍拒绝。日志挂载检查增加 XFS，继续使用排他创建、文件和目录 fsync；HBA 替换单独允许并逐项保留 SELinux 标签和原 access ACL。维护 holder、writer 策略、Owner 审批、重放日志和受保护单元入口使用这些有限检查。模拟属性的本机检查只证明已知标签可通过、未知属性被拒绝，未模拟 Linux LSM 或文件系统；该兼容本身不证明隔离或赋予权限。

先前“审批组件一定拒绝 SELinux/BPF 和 XFS”的说明是修改前状态。现在仍有真实阻断：宿主媒体观察／媒体路径隔离仍有限制 ext4 和属性；容器 PG 与媒体的隔离覆盖、旧任务排空、重启后持久围栏、宿主签发上下文与容器 native gate 尚未贯通。特别是 SELinux/BPF 的存在与安全标签可读不能证明其具体策略；当前采用受信任单机管理员边界，未来须在隔离 XFS／SELinux 环境确认标签继承、拒绝未知 ACL／属性、fsync 与中断行为后，再审核部署配置。没有变更生产。

随后将宿主媒体观察和路径只读限制的文件系统选择扩展为 ext4／XFS，并对目录、文件和暂存目录接受经检查的 `security.selinux` 标签；未知属性及 ACL 继续拒绝。观察文件内容前后比较标签和文件身份，媒体观察器也接受联合执行所用的 `reader-production-runner/3`。发布 runner 的来源文件、秘密文件、受控 socket 目录、状态服务入口及 PG 观察配置采用相同的受控标签检查；秘密只检查文件身份和属性，不读取密钥内容。上文“媒体路径仍限制 ext4”的说法为此前状态。

这些变更仍不构成跨 mount namespace 的媒体持续围栏：已有可写挂载、打开文件、映射或新容器都未由只读挂载自动阻止。host 原生 gate 与容器 gate 均仍拒绝，host 签发上下文仍不可产生。最终现场还需要真实受审策略、容器及卷身份、独立信任材料、单机管理员边界、精确旧任务暂停方式和异常提交恢复；XFS／SELinux 上的真实属性保全、挂载及故障行为须在隔离环境完成必要检查。此次只执行 Python 语法和模拟标签／未知属性检查，没有安装或操作生产。

`host_media_mount_audit.py` 进一步接入媒体只读限制步骤：使用固定 runner 策略和固定 Docker socket 两次枚举所有容器及挂载，发现非受审 runner 容器关联同一卷或覆盖其宿主路径时，要求其已停止且重启策略为 `no`；发现运行中或重启策略不合规即拒绝。runner 自身也须为预设容器、精确卷和路径、重启策略 `no`，在隔离安装前须停止。两次观察及策略不一致拒绝；结果不打印其他容器身份。该审计不枚举宿主/其他 namespace 的已有挂载、打开文件、共享映射，也不阻止后续启动新容器；返回 `continuousFenceVerified=false`，不能作为 native gate。已用模拟 Docker 输出检查非 runner 容器停止与运行两种情况，未运行真实 Docker。

宿主 holder 现在周期检查同一维护 generation、已审策略和上述 Docker 媒体挂载；runner 开始后固定容器 ID／名称／镜像与主机 PID／start ticks，发现不一致或重新启动则终止 holder。正常退出或观察失败时，holder 尝试仅终止由维护 genesis 和持久 holder intent 绑定的生产 runner；systemd 候选单元的 `ExecStopPost` 提供异常进程退出后的额外 stop-only 尝试。它不重试、不删除记录、不判断数据库 COMMIT，也不解除围栏。Docker/主机不可用时停止可能失败；直接运行而非使用该 systemd 单元、强杀期间、重启及断电均有不同缺口。周期检查存在时间间隔，无法取代内核强制隔离，仍无法证明其他 namespace 或打开文件已被约束。未运行真实 Docker、systemd 或生产服务。

## v4 克隆对象身份与 source freeze（源码阶段）

v4 宿主证明独立绑定原 Reader 数据库活 SHARE 锁、锁后端、最终 dump 的 SHA/大小及 source freeze 窗口，**不声称 cron 已暂停**。`host_production_authority.get_reviewed_attestation_context` 已能比较源锁服务、新 PG clone、新媒体卷、state marker、受审 runner 和媒体清单的部分真实观察；仍在缺少完整数据库清单与其他原生事实时拒绝签发。现有 v2/v3 签名域和规则不变。

`host_clone_identity.observe_clone_identities()` 为 v4 增加可复算的明确规范：卷身份以固定域加规范 JSON（名称、local driver/scope、实际 device/inode）计算；runner 配置以固定域加规范 JSON（固定校验通过后的 image/命令、环境、权限和绑定）计算；网络字段绑定 internal bridge、受审 PG 和 runner ID 及 runner IPv4，计算时检查已连接成员只属于该集合，runner 实际连接后另由 peer 绑定检查。此网络摘要是**受审计划拓扑**，并非声称尚未启动的 runner 已连接。bundle 身份为从停止的受审 runner 容器只读复制的固定 release manifest 精确字节 SHA-256；镜像 ID 固定且文件归属镜像。`--observe-clone-identities` 可提供审阅输入，本轮没有在生产执行该命令。

源锁、PG/媒体 clone 和身份 hash 仍未构成完整维护能力：native gate 及完整 host proof 尚未真正开放；数据库 schema、数据和公共库存 hash 需要使用固定只读库存算法从相同 clone 连接独立计算，源包 receipt、writer 排空和剩余事实也需真实观察。上述计算不能以 Owner 输入代替，也不能据此推断 COMMIT。代码只经过定向语法/类型及签名域检查，未在真实 Docker/XFS/PG 执行。
