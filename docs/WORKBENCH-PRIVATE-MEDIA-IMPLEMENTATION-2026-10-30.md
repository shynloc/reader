# 非空媒体迁移：源码工程状态

## 2026-10-30：非空媒体准备与克隆 schema 探测

完整来源包（含媒体）经外层和内层认证及私有暂存后，可派生不可变的 prepare-only 来源能力，用于 reader6 的 schema prepare、其计划或 prepare 对账；该能力不能取得普通恢复 core permit，也不能用于 v2 的媒体/数据 apply，原零媒体恢复保护仍然保留。独立计划或 prepare 成功后只清理本次进程创建的媒体暂存；失败、apply 与对账保留现场。runner 输出后续签批所需的计划和持久回执摘要，清理异常明确标记需人工处理。

v4 隔离克隆可以在独立签批的 `read-only-plan.prepare` 中将 `prepareExpectedSchemaSha256` 指定为 64 个零，明确请求**回滚探测**：在与 Reader 源不同的受审目标 PG 上，独占锁六张公共表，在事务内仅运行固定 DDL 并计算实际 workbench22 schema 和 prepare plan 摘要，校验现有公共内容与序列不变后 ROLLBACK，再只读确认 reader6 前态未变化。该操作执行临时 DDL，`databaseReadOnly=false`，不提交 schema，不能作为真实 prepare。操作员应以 probe 输出的真实 schema/plan 摘要为下一次独立签批；此前零占位不是可用于写入的目标 schema。

可在可信离线源码环境使用 `node --import tsx scripts/production-prepare-review.ts --probe` 计算零占位对应的 `planningInputSha256`；之后也可用 `--schema-sha256=<探测实际摘要>` 计算正常准备计划的输入摘要。工具只做本地纯计算，不读取生产、签名或授权；实际 prepare 的独立签批还须绑定 probe 输出的真实 plan 和现场观察。

隔离 PG16 的同一 DDL/库存投影原语已验证：schema 摘要可计算、回滚后公共投影及序列不变；生产维护 gate、同镜像 runner 和完整迁移链仍未由此证明。失败后保留 lease/现场，不自动重试或放行。

## 本轮有限验证（2026-10-30）

针对 `applyProjectedTopicRowsInTransaction` 使用独立的内存 PGlite 做了两项聚焦验证：按完整前像更新并插入后保持序列不变、回滚恢复原始行；目标前像变化时拒绝写入。命令 `node --import tsx --test --test-concurrency=1 tests/workbench.topic-transaction-kernel.test.ts`，2 项通过。此验证仅覆盖事务内核，不证明 PostgreSQL 16、宿主围栏、媒体落地、联合提交或生产部署；现有 gate 和主题写入阻断保持原状。

生产目标中的现有 v3 文件落地内核已抽为私有固定路径函数，联合主题媒体安装入口可在同一 lease 下读取 MAC 联合 placement intent、核对前后摘要后复用排他暂存、硬链接和目录 fsync。该入口需要 target 内部持有独立 topic lease，而当前尚无受信执行器建立此状态，故始终在写入前拒绝；`authorization=not-granted` 的审阅记录不会被解释为写入许可。现有 gate 不变。该后续修改的 `tsconfig.private-release.json` 类型检查通过；尚未做 Linux 文件系统或真实生产验证，也不在此次先前已固定输入的候选镜像中。

固定 runner 新增 `authorize-execution`：在同一次进程和 apply lease 内完成原有主题双签准备、联合记录及媒体 placement intent，再向 stdout 输出仅含摘要的 `reader-production-topic-write-challenge/1`，从 stdin 等待单行紧凑 JSON 签批，最长 10 分钟并定期检查 gate。签批必须使用与准备审阅不同的 `reader-production-topic-write-review/1` 签名域，涵盖 binding、lease、执行记录和 placement intent。状态层重新观察真实目标、独立验证 Owner 和 host Ed25519 签名、持久消费 nonce 并写 MAC 授权记录；部分失败保留现场。此步骤只登记写入决定，不创建写能力或运行文件/数据库修改。

人工签批工具为 `scripts/sign-topic-write-review.ts`：将 runner 的完整 compact challenge 单行输入 `--prepare`，取得包含时限与随机 nonce 的待签正文；Owner 和 host 分别运行 `--sign`，将同一正文通过 stdin 输入，并分别通过已打开的 FD 3 提供各自 Ed25519 PKCS#8 DER 私钥，输出只含 `signature`。将两条签名分别作为 `ownerSignature`、`hostSignature` 合并进原待签正文，再以一行 compact JSON 交给保持运行的 runner stdin。密钥不得放在仓库、命令参数或环境变量；实际密钥隔离由操作员负责。宿主启动器尚未接好这一保持进程和双向输入输出的交互，签批必须在到期前完成；没有通过真实宿主通道测试。离线签名使用临时密钥的定向测试包含在 `workbench.topic-transaction-kernel.test.ts` 的 4 项通过结果中，不验证真实 gate、凭据或部署。

下一步仍需把该授权与同连接 native 事务能力绑定，再让主题 DML、私有数据恢复、媒体后像及持锁 pending 在同一执行中串联；必须处理非事务 `topics_id_seq` 的提交后推进与结果不明恢复。不能先写媒体再让恢复核心因 `topic_change_not_implemented` 失败；现有生产 gate 仍保持拒绝。

后续已接入候选 `execute-joint`：同进程复核 Owner/host 双签和 MAC 授权后，先独占持久记录本次尝试，再以固定 native 路径安装媒体；同一 PostgreSQL 连接通过 serializable 表锁完成已签主题前像 DML 与私有表恢复，复核完整后像、原序列和媒体后像，持锁写入持久 COMMIT pending，最后才尝试 COMMIT。任何失败保留围栏和现场，不自动重试；COMMIT 确认也只报告序列待处理，不能解除围栏。独占 attempt 在进程重启后仍阻止重复尝试。生产 gate 仍默认拒绝，该整个联合路径没有隔离端到端运行验证，不能宣称迁移或生产上线已完成。

宿主 launcher `/3` 增加固定 `--launch` 入口和非 TTY attach，分别由 FD 0 接收签名、FD 1 输出受限 challenge；它不接收或读取签名私钥。runner 容器须经策略确认 OpenStdin/StdinOnce，网关与持久 gate 连续检查；attach 中断保留未明现场。宿主脚本语法、帧匹配和错租约拒绝已做有限检查（Windows 上的帧测试仅 stub `fcntl`），没有运行 Docker 交互。主题计划及内存事务内核/离线签名共 37 项通过，private-release TypeScript 检查通过；这些不能替代完整联合执行、真实 PG16 或故障恢复验证。

仍未完成：独立授权和持久化的 COMMIT 后 `topics_id_seq` 推进、其不明结果恢复/终态；持续物理生产 fence 与实际宿主身份；完整联合执行的隔离验证及生产部署批准。上述代码不得用于绕开 gate 或据此提前释放围栏。

后续已补 COMMIT 确认后的序列推进：同一 backend 在 gate 下以 UTC/ISO 固定快照观察数据库、其他公共表/序列和媒体后像，先独占写入 MAC 序列 intent，再仅向更大的签批值执行 `setval`；确认后重读并写 MAC 完成记录。失败或掉线保留 intent 与围栏，不自动重试；独立对账只报告现场匹配及 intent/done，不推断未确认的 COMMIT 或释放权限。没有序列变更时不调用 setval。旧 v2 terminal 不能覆盖这些新记录。固定 runner 和宿主 attach 会报告受限的 pending/sequence 摘要及未明状态，不回传私钥。以上源码已通过 private-release 类型检查和 6 项定向隔离测试（包括序列分类和 PGlite setval 不随事务回滚），未验证真实 PG16、原生 gate、完整联合执行或崩溃恢复。持续物理 fence、正式执行终态/放行和现场配置仍未完成，生产 gate 仍拒绝。

## 续作：Reader 主题事务内核（未接生产）

`production-topic-execution.ts` 增加事务内主题行 DML 内核：检查投影摘要和固定 topics 列型、行 ID 与 slug 唯一性；仅插入明确投影的新行，或以所有字段的完整前像作为条件更新已存在行；每行以数据库 `RETURNING` 的规范文本核对后像，并在每次查询前后调用传入的 guard。事务必须为可写 serializable 且具有规定的文本转换设置。所有语句先根据投影准备再开始 DML；错误必须由调用方回滚整个事务。内核不执行序列更改、COMMIT 或恢复，也不认证签名、证明围栏或提供执行权限。传入的 guard 只是调用接口，不能自行视为原生隔离能力。

此函数尚未接入恢复核心、固定 runner 或媒体落地流程；`topic_change_not_implemented` 和生产 gate 保持阻断。后续仍须将完整审批记录与真实原生能力绑定同一事务、处理读写隔离连续性，先持久记录数据库与媒体联合 pending，再处理 COMMIT 未知结果、已确认提交后的非事务序列推进及人工对账。不能根据此内核宣称迁移、序列恢复或生产部署已完成。按用户要求此次未运行测试、构建、类型检查或线上操作。

## 续作：执行准备态的独立只读对账

固定 runner 增加 `reader-production-topic-envelope/1` 的 `execution-reconcile` 分支，接收独立 Owner/host 双签的 v3 reconcile scope；sourceOperationId 指向先前的执行准备操作，签批的 intentSha256 和宿主 checkpointSha256 均固定为该操作的 `topic-precommit` 记录摘要。读取代码重建 MAC 保护的计划、执行记录与 precommit 草稿，核对原计划签批记录、一次性 nonce、原 apply lease 和新宿主证明中的原 runner 与数据库 backend 身份，再以固定 native target 在门禁下只读观察数据库、公共表、主题序列和媒体；报告准备前现场是否变化。

此路径只能对账“事务未启动”的准备态，其 precommit 是草稿而不是数据库事务中的 COMMIT pending。即使观察到类似迁移后状态，也只能报告现场已变化，不能判定由本次准备操作提交。不会自动重试、修改序列、结束 lease 或解除围栏。实际 COMMIT pending 的持久化仍未接通：现有 native target 无法向状态层提供证明当前事务已持锁、媒体后像已确认且即将提交的不可伪造能力，因此不能把调用者自报值写成提交事实。还需设计并接通该事务能力、持久记录与提交调用的时序，以及真正的 COMMIT 不明结果对账。门禁仍拒绝，宿主签发侧仍需支持上述 checkpoint 语义；没有执行验证或部署。

## 续作：持锁事务与 pending 的接口边界

native target 增加仅模块私有 WeakMap 可持有的 opaque precommit capability 类型和状态层检查接口；没有公开构造器，当前没有任何签发器，所以所有调用在状态卷写入前拒绝。未来由 target 内部实现事务持有后，检查接口将核对同一连接与事务 ID、serializable 可写状态、全部固定表的 ACCESS EXCLUSIVE 锁、签批的数据库和公共表后像、主题序列仍处于前值、媒体后像和连续 gate；能力失效或消耗后不能复用。状态层增加此能力专用的 `topic-commit` pending 持久化分支，前后重新检查能力并关联原执行记录、媒体 intent、lease 和签批计划；它本身不执行 COMMIT、发放写许可或解除围栏。旧 v2 terminal 现在明确拒绝覆盖 topic 执行、precommit 或 commit 现场。

这些是尚不可到达的工程接口，不代表真实持锁能力或 pending 已能在生产生成。当前还存在明确的接线冲突：主题执行准备已经消费 apply lease，而媒体 intent 要求尚未消费的 lease，并且普通媒体恢复只接受 media-plan 回执，主题变更只有 topic-review 回执；不能简单重复领用 lease 或伪造回执。后续需要设计统一的一次性联合 lease 生命周期、固定 native 连接不向任意外部回调暴露、同一事务中按审阅计划执行主题与私有数据 DML、联合 intent 的创建次序、崩溃后保留现场和 COMMIT 未知对账，再设计提交确认后的非事务序列推进。实际宿主持续围栏及控制器事实同样仍未接通。没有运行测试、类型检查、构建、隔离脚本或部署。

## 续作：同一 lease 的主题与媒体联合准备记录

固定 runner 的主题 `prepare-execution` 分支现在要求 v3 媒体双签中的 `planReceiptSha256` 精确等于对应的 topic-review 回执摘要，且恢复计划摘要一致；这在领取 apply lease 前检查。主题独立执行双签完成后，使用同一个已消费的 lease、同一来源和 target，将执行记录、主题审阅、媒体双签上下文及重算的完整媒体前后计划写入单独的 `reader-production-topic-media-joint/1`。大计划分块写入 native 状态卷，每块和联合记录使用 MAC、独占创建与确认；写入前以 native target 重新检查数据库、主题和媒体前像。固定 runner 输出联合记录摘要。

新增只读重建入口逐块核对计划、完整主题回执、执行和 precommit 记录、相同 lease 及各前后摘要；执行准备对账可以识别已完成、缺失或部分写入的联合记录。任何部分记录都保留现场，不自动重试。该记录明确 `authorization=not-granted`、`transaction=not-started`、`media=not-installed`，不能冒充原有 v3 `media-intent` 或提交前 pending；v2/v3 的原有完成条件没有放宽。

这解决的是**联合准备证据如何共用一次 lease**，还没有接通同一次 lease 的媒体落地和主题数据库事务：现有普通 `persistProductionMediaIntentV3` 仍要求未消费的 lease 和普通 media-plan 回执，联合记录不能传给旧 writer。需后续实现专用 native 联合媒体安装和事务入口、将其与不可伪造的持锁能力及持久 pending 绑定，处理崩溃和非事务序列。门禁仍拒绝，持锁能力仍无签发器，源码本轮没有验证或上线。

## 续作：联合媒体放置意图与事务接口接线

固定 runner 在同一个已消费的 apply lease 上，继联合记录之后创建独立的 `reader-production-topic-media-placement-intent/1`，再次检查 native target 的数据库、主题、媒体前像并绑定联合记录摘要及完整媒体计划；意图的 MAC 状态可单独只读重建。它表示创建时观察到放置前现场，不能证明文件已经安装，也不授予媒体写入权限。执行准备对账现在会识别联合记录或放置意图写入不完整，保留现场。旧 v2 终态不能覆盖联合记录与意图，原 v3 media-intent 文件和安装接口的契约保持不变。

为避免将普通 v3 意图误当作主题意图，native target 为未来联合事务预留独立的 lease、放置意图与已安装状态；opaque 持锁能力接口和 topic COMMIT pending 状态接口已改为关联上述联合放置意图。它们目前没有事务持有者、媒体安装调用路径或能力签发器，所有持锁能力请求仍在写入 pending 前拒绝；旧 v3 安装器也不接受该意图。接下来仍需真正实现只允许 target 内部持有连接的联合媒体放置和主题/私有数据库事务、可靠的连续宿主围栏、断电恢复，以及提交确认后的序列推进。没有运行验证、构建或部署。

## 续作：事务帧边界与 COMMIT 未明对账

native target 增加内部事务帧结构，预定以同一 lease、事务 ID 和仍处于持锁阶段的对象身份约束 opaque precommit 能力；关闭 target 时也不得存在该事务帧。pending 写入尝试无论成功或失败都消耗能力，防止未来持锁失败后重复使用。当前没有创建事务帧或签发能力的入口，因此这些是拒绝式生命周期边界，不构成可运行的事务执行器。

状态层补充未来 `topic-commit` pending 的 MAC 读取与关联核对；固定 runner 增加独立签批的 `commit-reconcile` 只读入口，以宿主证明和媒体双签绑定确切 pending，再检查原 runner/backend 和固定 native target，分类观察到前态、后态、后态但序列尚未推进，或不一致。观察匹配不等于收到数据库 COMMIT 确认，不自动重试、推进序列、完成 lease 或释放围栏。当前 pending 无法生成，且生产 gate 仍默认拒绝；新的对账分支也没有执行验证或部署。后续仍需内部独占连接的事务执行器、连续宿主控制器、真实 pending 触发与崩溃恢复，以及序列单独持久化/推进。

本轮按用户要求不执行测试、构建、浏览器或线上操作。以下是源码能力，不是生产放行。

- `private-migration-media-stage.ts` 为可信服务器调用者创建仅当前 POSIX 用户可访问的私有暂存目录。文件分块接收，校验名称、目录身份、所有权、链接数、长度及摘要；归档最终认证和完整清单核对之前不产生可读能力。读取时再次核对文件与字节，并将结果交给只能暂存的 sink。暂存不写目标媒体目录，也不赋予发布权限。
- `private-migration-packet.ts` 可选接入该暂存；完整外层认证、原始数据库关系、文件及归档清单均通过后，暂存与经验证的包对象绑定；失败清理本次创建的暂存。没有传暂存时维持原行为。
- `private-release-media-candidate.ts` 在外层最终来源包与审阅指纹匹配后，创建媒体候选；候选只用于后续受控迁移，不是生产 release source。暂存是明文私有数据；进程意外终止可能保留暂存，须保留供人工受控处理，不能将其视为崩溃安全持久作业状态。
- `private-migration-media-plan.ts` 可从认证包和已观测目标清单生成不覆盖既有文件的前后清单；需逐项明确无关联媒体的处理。pending 结构同时记录数据库和媒体前后摘要；对账只分类并始终保留围栏，不自动重试或解除。它是纯计划逻辑，不能认证目标观察来源或代替受信持久日志。

当前并没有完成生产端文件落地：正式 source capability、host attestation、target 的空媒体断言及 v2 数据库 pending 尚未接入非空媒体计划。具体还需将独立宿主授权和持续围栏绑定同一源包、媒体目录和操作；建立带防重放与原子写入、fsync 的持久媒体 intent；在目标同文件系统安全创建暂存、无覆盖地落地并将目录 fsync；将媒体前后清单和数据库 pending 联合写入事务前持久记录；实现断电后从可信观测恢复、部分落地的收敛及未知 COMMIT 的只读对账；直到所有内容确认前保持围栏。现有 gate 与零媒体保护仍保持原样，不能把这一轮暂存或计划工具描述为生产媒体迁移完成。

本轮新增 `private-migration-media-fixture.ts`：仅接受已存在且具 nonce 标记的临时 fixture，先写带 MAC 和 fsync 的持久意图，再通过排他创建的私有暂存文件、硬链接和目录 fsync 做不覆盖落地；意外状态保留现场，恢复只做数据库／媒体清单分类，不自动重试。单文件 POSIX 落地内核与 fixture 主循环已拆分，fixture 是当前唯一实际调用者。`private-migration-media-production.ts` 给出了独立 gate、target、lease、状态存储、host、source 和媒体包的受保护入口；当前仍在触碰目标前明确抛 `production_media_intent_unconfigured`，因为真正可信的媒体 intent 和生产端连续控制尚未接入。这里没有实现 DB 与文件的原子提交，亦未放开上述生产限制。所有新增代码按用户要求均未验证。

后续新增独立 v3 源／宿主／目标／状态源码：

- `production-media-authority.ts` 将经最终来源包认证并完成私有暂存的候选封装为独立源能力；新的媒体审阅绑定原宿主证明、工作窗口、源与目标、媒体计划及前后清单，要求独立 Owner/宿主双签和持久防重放消费者。默认授权函数拒绝；旧 v2 schema 未放宽。
- `private-release-production-state.ts` 的 v3 状态代码使用现有固定原生状态卷、独立 v3 replay 键、单次 lease、分片完整前后清单和 MAC intent；媒体相关文件存在时旧 v2 terminal 不能关闭该租约。DB pending 可关联同一 intent，但不执行 COMMIT。runner 报告不作为独立事实。
- `production-media-target.ts` 在不可配置的真实 gate 打开后，才会连接固定目标并以原生 I/O 只读观察 PostgreSQL 和媒体清单；`production-media-coordinator.ts` 将带独立审阅的 reconcile 与持久 intent、真实只读目标摘要关联。无论比对结果如何都保留围栏和租约，不自动重试或释放。
- v3 apply 的 intent、目标卷文件落地、恢复核心、提交前 pending 及对账代码已接线，但在修改任何状态或数据之前仍明确拒绝，直到确定性协议和生产持续物理 fence 完成后续验收；独立签发 pin 和可信入口尚未配置。上述源码不能作为已完成生产发布的证明。按用户要求尚未运行任何验证。

v3 apply 编排源码已写入 `production-media-coordinator.ts`：持久 intent → 同一目标卷的私有暂存与排他链接 → 媒体摘要 → 恢复核心 → COMMIT 前持久数据库 pending；异常与成功均保留 lease 和围栏，恢复只读对账。但执行分支在写 intent 前仍由 `requireDeterministicDatabaseProtocol()` 无条件拒绝。原因是现有 v2 恢复核心使用 `transaction_timestamp()`，v3 的固定时间、只读投影和签名回执均是本轮新源码，尚不能据此认定投影与真实提交完全一致。还需完成这些协议的验收、可信签发及持续物理 fence，才能允许该流水线操作文件或数据库。生产 gate 本身仍默认拒绝。所有改动尚未执行任何验证。

确定性协议补充：v3 双签审阅记录显式固定迁移时间；恢复核心仅对 v3 使用该时间生成 Reader 队列，v2 继续使用原事务时间。v3 只读 `planProductionMediaV3` 可基于来源和目标快照投影数据库 after 摘要，把固定时间及计划哈希写入生产状态卷的 MAC 计划回执，确认后完成只读租约；最终 apply 审阅须签入该回执摘要，intent 写入前重新核对回执、原租约及 terminal。该计划是候选计算，不是成功恢复或数据库事实。为避免未经验证的投影误用于真实写入，`requireDeterministicDatabaseProtocol()` 当前仍在 apply 修改任何意图、文件或数据库前明确拒绝；真实 gate 亦仍拒绝。用户要求本轮不运行任何验证，因此这些新增源码与算法都尚未验证。

## 后续接线：确定性计划与写入前检查

`applyProductionMediaV3` 不再仅因确定性协议未配置而无条件中止。它在新建媒体 intent 或落文件之前，要求已经取得原生 gate、当前 v3 source/binding/lease；读取受信状态卷 MAC 计划回执并比对双签审阅的固定时间、恢复计划、媒体计划、数据库前后摘要；再次通过原生目标读取数据库与媒体当前摘要，确认均等于审阅的初始状态且没有恢复暂存目录，最后再次检查 gate。随后恢复核心在同一事务中计算真实数据库摘要，写入 COMMIT pending 之前必须等于签名的预测摘要；不符将拒绝提交并保留已落文件、intent 和围栏供对账。上述源码尚未运行验证，不能将候选投影当作已获证明，也不能将事务回滚当成文件回滚。

当前复用 v2 宿主 attestation；其零媒体字面条件描述的是迁入前目标，而非 v3 非空源包。v3 的来源指纹与 v2 宿主事实都由相同的来源审阅十字段构造，但宿主签发、独立信任锚和 gate 未接通时仍无法调用。故此接线不支持迁入前目标已有媒体的情形，不能声称非空目标能力或生产上线已经完成；所有代码仍未经本轮验证。

## v3 独立 envelope 与固定 runner 接线

新增 `production-media-envelope.ts`，提供独立 `reader-production-media-envelope/3` 结构：内含原 host/source/state 审阅、媒体计划、Owner+宿主媒体双签和独立 Owner 签批的 Reader baseline（对账时 baseline 为 null）。解析只确认结构与关联，不验证签名、不认证来源，也不授予执行。固定 runner 仅在已有原生预授权后读取经批准摘要绑定的完整 envelope 字节与密钥 FD；v3 分支将加密源完整认证、使用固定 `/run/reader-media-stage` 私有目录暂存，再将 v3 不透明来源能力交给两阶段输入授权。

`executeProductionMediaEntry` 重新以最终授权能力核对 envelope 原始字节摘要、先前已验证宿主 attestation 和来源指纹、Owner 的 host-profile 审阅，以及独立 Owner 的 Reader baseline；媒体审阅由 Owner+host 双签和状态卷一次性消费处理。然后 `runProductionMediaRelease` 依据已签 scope 打开固定原生 target，分别调只读计划、单次 apply 或只读 reconcile；所有路径保留围栏，不把断线判定为成功。宿主侧必须预置受审的 UID 100、0700、无符号链接的 `/run/reader-media-stage` 持久私有目录；不得与目标媒体目录、输入目录或公有静态目录共用。源暂存需人工受控生命周期管理，失败或中断不得自动清理未核对现场。

这些代码仍依赖尚未接通的真实 native gate 与 runner context；v2 宿主事实仍要求迁入前目标媒体为空。通过固定时间签名和提交前真实摘要比对实现接线不构成正确性验证；本轮用户要求不执行测试、类型检查、构建、探针或上线。已发现业务主题合并在恢复计划存在 `topic_change_not_implemented` 阻断，遇到目标主题与基线不同仍需后续实现/审阅，不应忽略或覆盖真实 Reader 数据。

## 续作：非空目标、原生媒体观察和签发入口

v3 新增独立 `reader-production-host-profile/3` 与 `reader-production-host-attestation/3` 及独立签名域，允许签入迁移前已有目标媒体以及恢复时已发生媒体落地的现场。与之分离，v2 profile/attestation 的零媒体条件和原签名域保持不变。v3 只签入可原生计算的文件清单摘要、文件数、字节数与本次恢复的 stage 状态；资产行数和引用数不进入该证明，整个数据库仍以单独的 PG 摘要绑定。

`scripts/host_media_observer.py` 读取 `/etc/reader-workbench/media-observation.json`，其 SHA 固定到 v3 profile，结合已审 runner 策略和 Docker volume 实际 mountpoint，逐文件读取并计算与工作台相同的清单摘要；以 inode、所有权、权限、大小、修改时间及二次目录观察阻止静默替换。残留 stage 只允许属于原待对账操作；在 hardlink 的暂存/目标双链接尚未清理时会拒绝，需人工保全现场。它不自行证明连续围栏、数据库结果或签发授权。

`scripts/host_media_attestation.py` 及 host entry 的 `--sign-media-attestation` 提供固定签发入口：必须先取得原生连续 gate、root 固定策略中的 Owner Ed25519 签批和 host 专用密钥，再取原生 gate 所持有的完整宿主上下文、核对上述媒体观察、一次性持久消费 Owner 审阅并签入独立 v3 签名域；签发前后均要求 gate 保持。gate 的 `get_reviewed_attestation_context` 仍依赖真实宿主控制器完成，缺失或无法证明连续围栏时保持拒绝。root、kernel、Docker socket、签发服务及固定密钥的安装和保护均是实际部署的独立前提，不是本机源码自行建立的事实。

## 续作：大包流式认证

非空媒体源候选不再将全部加密包缓存在内存并限制 128 MiB。外层 final 包验证器与内层 GCM/清单解析器通过一槽有背压的密文队列连接，外层未完成 receipt、长度、SHA 与 EOF 检查时不会向内层产生结束信号。解密中的文件只进入独立 0700 私有暂存，在外层、内层认证和来源审阅全部完成前不创建可用于生产迁移的来源能力；失败或取消会结束队列并清理本次暂存，不写目标。沿用 final 包 1 GiB 上限，且私有临时明文的空间需求按源媒体大小计算。异常断电仍可能留下需人工处理的私有暂存；没有执行验证。

宿主 v3 需在 root 受控 `/etc/reader-workbench/media-observation.json` 配置：`format=reader-host-media-observation/1`、writer `generation`、独立 `windowGeneration`、实际 `volumeName`、canonical `mediaPath`、与 attestation 一致的 `mediaDevice`/`mediaInode`/`mediaMode`，以及仅 reconcile 使用的原 `sourceOperationId`。签发服务需固定 root 受控的 `host-attestation-request.json`（仅 profile 和 Owner 审阅）、`host-public-key.der`（0644 SPKI）、`host-signing-key.der`（0600 PKCS#8），并将 Host 密钥的 SPKI SHA 与 Owner 已签审阅一致。配置不包含模型、数据库或平台密钥。policy 的 SHA 写入 v3 profile 的 `mediaObserverPolicySha256`；不能以 caller 自报路径替代 Docker volume 的本机 mountpoint。

固定签发入口依赖 native `get_reviewed_attestation_context(gate, profile_sha256)`：它必须从实际控制器产生完整无签名 v3 host attestation、保持同一连续 fence 和独立宿主事实，不得把输入 JSON 当作已观测事实。该接口当前处于未配置拒绝边界；完成代码接线不等于已部署或证明隔离。

## 续作：Reader 主题变更的审阅证据与恢复边界

恢复计划现在可以在三方合并可规划时生成只读主题变更投影，明确每个拟插入或修改的主题、分配 ID、变更前后公共表摘要和主题序列状态，同时单独固定其他公共表与其他序列摘要。实际 PostgreSQL 行文本由该计划事务中的固定类型转换计算；投影失败时保留原执行阻断。未发生主题变更的计划格式和既有保护保持原样。两个新模块已列入 production bundle 与 TypeScript 配置的固定源码清单，未运行编译或检查。

`production-topic-transition.ts` 将投影组织成待审候选记录，提供独立签名域和 Owner／宿主双签检查入口，并要求最终 runner 能力、同一宿主及 v3 媒体绑定、精确的恢复计划哈希和只读回执哈希；该检查支持 read-only-plan scope，返回的签名证据本身不授予执行权限。

v3 只读计划现在为仅受 `topic_change_not_implemented` 阻断、且已有完整投影的计划提供独立 `topic-review` 回执。完整恢复计划及投影分块写入原生状态卷，每块和回执均受既有 MAC、独占创建及目录确认保护；回执绑定计划哈希、来源、目标和已双签的媒体计划上下文，读取时重组并核对计划与投影摘要、原只读租约和终态。媒体计划上下文的双签发生在投影生成之前，因此回执明确记录这些签名**没有**签署投影。回执明确 `canApply=false`，且格式和名称均不同于 apply 接受的 media-plan 回执，不可替代生产执行许可。大于 40 MB 的计划拒绝落回执；中途失败可能留下分块或未完成租约，保留现场，不自动重试或清理。

新增 `persistProductionTopicProposal`：在同一原生只读计划 gate 和经认证的来源、宿主及回执下检查单独的 Owner／宿主双签，签名覆盖回执和候选 pending 哈希；先在原生状态卷持久消费一次 nonce，再写 MAC 保护的签批、proposal intent 和 proposal pending。它们都标记 `authorization=not-granted`、执行或提交尚未开始，**不是数据库 COMMIT pending**，也不允许写主题或序列。失败可能留下已消费 nonce、部分记录；不得自动重试、覆盖或清理。

`reviewProductionTopicProposal` 不再接受调用方提供的观察：它要求不透明的固定原生 target，核对回执、签批、nonce 和 proposal 记录后，在持续 gate 下从同一只读 PG 事务采集六张公共表的摘要和全部序列，并读取实际媒体清单。对账单独检查其他公共表与其他序列，分类前态、后态、仅数据库、仅序列和分歧；媒体不符、现场残留暂存或完整公共摘要不符时报告分歧。此协议只审阅尚未执行的提案，所有结果保留围栏，不提交、不自动重试或释放。真实执行后的未知 COMMIT 仍需专门的执行态 pending 和恢复协议，不能把提案记录当作执行事实。

固定 runner 已接入独立 `reader-production-topic-envelope/1`：完整 envelope 字节由原生 Owner 输入审阅的摘要固定，其精确字段为 `format`、`action`（`sign`、`reconcile` 或 `prepare-execution`）、`sourceOperationId`、`topicReview`（签批记录或对账时 null）和 `mediaEnvelope`。前两种动作使用新的、经原生授权和防重放的 v3 `read-only-plan` 宿主／媒体绑定；来源 operation ID 由已签完整输入明确指定，签批另外覆盖原主题回执和新绑定的摘要。runner 不接受路径、连接、观测或状态适配器参数；打开固定 target 后才进入签批或只读对账。初始主题计划输出包含操作 ID、回执和计划摘要及完整主题投影，供人工形成独立签批；每次后续运行仍需独立的一次性原生输入授权和媒体双签。所有分支保持 `canApply=false`、围栏及生产写入阻断。上述路径需要真实 gate、宿主、状态卷及已授权 runner，源码接线不表示这些设施已经部署或验证。

剩余实现不能只移除 `topic_change_not_implemented`：需要建立与真实执行状态绑定的原生 intent／COMMIT pending；在受控事务中仅应用经签审的主题行，校验其他五张公共表和其他序列不变，并让 guard 只接受已签的前后摘要。PostgreSQL 序列的 `setval` 不受事务回滚保障，需要在断电与未知 COMMIT 后分别对数据库行和序列进行对账，不能倒退序列或把文件回滚等同数据库回滚。完成上述原子边界之前，保留主题写入拒绝与持续围栏；可信 gate 未就绪仍拒绝生产操作。上述新增源码及其摘要算法均未验证，也没有执行上线或生产访问。

## 主题正式执行协议的候选结构

只读恢复计划现在也能在主题投影完整时计算包含主题修改的候选完整数据库 after 摘要；它仍设置 `canApply=false`，不能作为实际提交结果。`production-topic-execution.ts` 定义与提案分离的版本化执行 intent、单独执行签名域和 COMMIT pending **草稿**：固定原审阅、来源、目标、执行操作、恢复计划、媒体前后、公共表前后、完整数据库前后和时间；建议仅在数据库提交结果得到独立确认后考虑序列推进，并在序列状态未知时继续保留围栏。候选对账分别表示前态、观察到提交、已提交但序列未推进、仅序列变化和分歧，始终不自动重试、推进序列或释放；单独使用纯比较函数时，调用方观察不是事实。

`prepare-execution` 使用独立的 Owner／宿主执行双签，而非复用只授权提案的签批。它要求新的原生 `apply` runner 能力和同一 apply lease，重读原主题回执、提案记录和持久 nonce，在连续 gate 下从固定目标核对数据库、其他公共表及序列、主题序列和媒体的真实前态，再将独立 nonce、执行 intent 和 precommit 草稿写入原生 MAC 状态卷。失败保留已消费 nonce、现有记录与租约；不自动重试。该分支领取租约但不启动事务，不创建媒体或数据库写能力，草稿明确标记 `transaction=not-started`，**不是事务内 COMMIT pending**。此接线仍不能执行迁移；缺少真实 gate 时在接触目标和状态前拒绝。

v3 现有媒体审阅、计划回执和数据库 pending 明确要求公共数据前后摘要不变；主题提案签批又明确不授予执行权限。这两个已有契约不能被解释成主题写入授权。要真正执行，还需在受同一 gate 保证的媒体落地和受锁事务中，绑定真实提交前状态写入单独版本的原生 COMMIT pending，并接入仅接受签审主题前后状态的 guard；还要实现未知 COMMIT 时从实际 PG 与媒体重新观测的执行态恢复。单独推进序列也必须先有持久 intent、精确原/目标值和获认证的提交证据；任何错误或不确定状态持续保留围栏。可信 gate、当前宿主和数据身份、真实配置仍须后续现场确定；本轮未验证或上线。

### 非空媒体：候选与 Owner 处置

在 v4 新克隆目标的 `read-only-plan.prepare` 零摘要回滚探测完成后，runner 同时在受审媒体暂存卷根目录写入 `media-review-<operationId>.json`。它包含完成认证的源媒体条目和当次原生检查为空的目标清单；文件为 0600、独占创建、上限 32 MiB。普通控制通道只返回 `mediaCandidateSha256`、`mediaCandidateBytes`、`mediaCandidateOperationId` 与 `mediaCandidateUnreferencedCount`。候选不授权迁移；应由宿主受控导出功能按这些值核对并复制到 root 私有目录供审阅，不要手工构造清单或把大清单塞进控制通道。

Owner 审阅候选中 `requiresReview: true` 的每个条目后，以私有 JSON 文件明确记录：`{"format":"reader-media-owner-disposition/1","candidateSha256":"<runner 返回的候选文件 SHA-256>","retainUnreferenced":["<决定保留的 storageKey>"]}`。当前安装器支持保留全部未关联文件；若想删除或排除任何条目，当前实现会拒绝生成计划，不能代为默认处理。无未关联文件时数组必须显式为空。

离线运行发行包中的 `scripts/production-media-review.js`，按顺序传入：宿主核验复制的候选文件、runner 返回的候选 SHA-256、完整加密源包 `.rwbfp`、对应生产 release envelope、Owner 处置 JSON、仅当前用户可访问的私有暂存目录、尚不存在的计划输出路径；通过继承的 FD 3 提供主密钥。该工具重新完整认证源包与暂存媒体，逐项核对候选来源并调用既有计划生成器；结果文件独占创建且为 0600。它只产出 `authorization: not-granted` 的计划，并不签批或启动迁移。候选摘要必须来自受控 runner 结果，不能使用自行计算的伪造候选来替代此证据。后续仍需按发行流程对计划签批并在执行时重新核验源、目标和锁。

### 2026-10-30 非空媒体多阶段隔离检查

以候选镜像 `sha256:dd86efa5710c794af84a0c276938cbddd72c99926365b5836771abfb720e032b`、全新随机标记的内部网络、PostgreSQL 16 容器和三个隔离卷，运行 `scripts/verify-production-v3-isolated.ts`，进程退出码为 0。测试源包、媒体、数据库口令和签名密钥均为合成值；测试资源均在核对身份后清理。

实际结果：`probe → prepare → plan → apply` 四阶段全部成功；恢复后的 `assets` 记录与安装原图的 storage key、SHA-256 一致，公开数据保护摘要未改变；数据库 COMMIT 已确认。执行结果仍明确为 `reconcileRequired: true`、`productionReleaseReady: false`。测试 fixture 使用生产模块处理签名、租约、数据库和媒体文件，但用测试替身代替维护 gate；合成来源的冻结事实亦不代表真实源持锁。本次没有验证真实宿主 gate、生产多进程交接、真实媒体迁移或上线切换，也没有接触生产环境。

### 2026-10-30 v4 媒体终态隔离检查

候选镜像 `sha256:e87f3f98c33e52fcbe65dad910cae69d051558ba8eea6162b7f63ea5385233aa` 在全新随机标记的独立 PG16、内部网络和隔离卷中完成 `probe → prepare → plan → apply → reconcile`，执行器退出码 0，资源按身份核验后清理。源包与媒体数据、签名及口令均为合成夹具；安装原图与资产记录一致，公开数据及序列保护摘要保持一致，COMMIT 已确认；reconcile 通过新 PG 连接检查旧 backend 已不存在，并写入带媒体证据的持久终态。结果明确 `automaticRelease: false`、`productionReleaseReady: false`。

该用例以测试 gate 替身和合成的宿主签批事实运行，不能证明真实宿主持有者、旧宿主进程退出证明、生产多进程交接或实际发布。真实环境仍须由宿主独立验证持久终态和数据库、媒体、序列，再按受审流程决定后续切换。
