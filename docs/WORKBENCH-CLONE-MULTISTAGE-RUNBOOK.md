# 克隆窗口多阶段维护操作手册（候选）

本文记录现有代码的固定入口和签批交接，并非生产发布许可。源码尚未完成隔离端到端验证；尤其是各阶段 envelope、媒体审批及全部部署配置的可执行装配仍待补齐。不能只凭本文直接切换生产。原 Reader 数据库使用活锁快照；不停止 cron、不直接写序列的约束，以及 root、Docker 管理员和 PG 超级用户信任边界见 `WORKBENCH-READER-SOURCE-FREEZE.md`。

## 角色与材料

- 宿主操作人负责在审阅过的 Linux 宿主安装固定 artifact、固定路径和启动 holder；不得掌握 Owner 私钥。
- Owner 在独立环境审阅策略、窗口、数据摘要、阶段动作、镜像和容器身份，并用已有私钥通过 FD 3 签批。每个动作和阶段使用新的审批、nonce 和 operation ID；不得以某次签名作为其他步骤的许可。
- 事先提供固定本机安装、独立的新 PG/媒体/state/stage 卷、internal Docker 网络、受审固定镜像和同一个 runner 容器、当前来源包、数据库密码和 master 凭据、已审隔离策略和所需持久目录。目录与各字段模式以 `WORKBENCH-READER-SOURCE-FREEZE.md`、`WORKBENCH-READER-CLONE-IMPLEMENTATION.md`、`WORKBENCH-CLONE-BOOTSTRAP-DELIVERY.md` 及相应宿主模块为准。不要把真实密钥写入命令参数、环境变量、仓库或日志。
- fresh PG 策略包含受审 runner 策略 SHA；先创建固定 runner 容器以取得其 ID，runner 所用 root 控制的媒体别名目录需预置；待 fresh PG 真正创建后，再用其实际 ID 完成 runner binding。容器此前保持停止，PG/媒体创建从不采用已有同名目标。

## 持有源锁、创建克隆和取得候选

无人值守执行可使用 `node scripts/coordinate-clone-provision.mjs <本机配置.json>`：先核对本地真实 source 包、候选目录、固定源策略及已安装的 source-freeze systemd unit（字节摘要、FragmentPath、无 drop-in）；随后自动生成并单次签发媒体、源锁、克隆 PG 和导入审批，使用活锁返回的实际 dump 摘要生成 PG 策略。克隆导入后由宿主只读采集 PG/HBA、网络、媒体和旧 writer 身份，生成 v2 clone-only quarantine 等策略及独立签批，再启动本机自动 workflow。Owner 私钥仅通过本机 FD 3 进入签名器。源锁由固定 systemd unit 持有，不依赖本机 SSH 会话或电脑运行；unit 不启用、也不自动重启，若中途失败不会被协调器自动停止。原 source-release 仍是单独的最终操作。

provision JSON 必须恰含 `sshAlias`、`ownerKeyPath`、`ownerPublicKeySha256`、`freezePolicyPath`、`baseFactsPath`、`freshPgFactsPath`、`sourcePackagePath`、`baseOutputDirectory`、`pgOutputDirectory`、`sourceObservationPath`、`runnerIPv4`、`postcloneFactsPath`、`postcloneOutputDirectory`、`workflowPath`、`restartPolicyPath`。所有输出须为工作区 `qa/` 下尚不存在的直接子项；source、策略和事实文件必须已存在。runner 必须在实际创建时固定该 IPv4 且保持停止，宿主观察会核对容器网络配置与地址空闲；后续媒体 observation 模板从 postclone 的实际输出读取。workflow 使用 `scripts/create-clone-workflow.mjs` 生成，引用未来生成的 `baseOutputDirectory/production-runner.json`、`postcloneOutputDirectory/quarantine.json` 与 `postcloneOutputDirectory/media-observation.json`。流程不修改现存 Reader 源卷，不自动解锁源端或切流。任一结果不明时保留日志和 source holder，不自动重复操作。

在源锁前，宿主重新观察与原 PG 共网、固定 loopback 入口的唯一旧 web，独立签批后先持久记录其原 restart policy，再将它改为 `no` 并停止旧 web；切流后保持该限制以防旧站自动复活。另需预先创建 root:root 0700 `/var/lib/reader-workbench/reader-restart-window` 及其中 root:root 0600 `.lock`。仅当源锁尚未启动、原 source input 目录仍未使用、流量切换目录尚不存在且旧 web 身份不变时，可使用 `node scripts/restore-reader-restart.mjs <恢复配置.json>` 以另一份 Owner 单次签批恢复原 restart policy 并启动旧 web；配置恰含 `sshAlias`、`ownerKeyPath`、`ownerPublicKeySha256`、`restartPolicyPath`。任何更晚的状态均需独立回退方案，不自动恢复旧写入。此限制只覆盖已识别的旧 web；Hermes 暂停及未知直连需另行处理。

`scripts/prepare-clone-policy-candidates.py` 可以在本地按阶段生成部分未签策略，读取已观察的非秘密事实和现有加密来源包，不连接宿主、不复制来源包或签名，也不自动安装。每次 `--output` 必须是工作区 `qa/` 下尚不存在的新目录；生成后打印各文件的原始字节 SHA-256。每个 `--facts` 文件为严格的 JSON 对象，多余、缺失、空摘要或不合格式的字段会被拒绝。事实必须来自实际观察或明确选定的新目标，不得使用占位值。该工具不能证明观察仍然有效；宿主在执行前仍须独立核验并执行既有 Owner 签批。

1. 固定 runner 容器已创建但保持停止、release 镜像及四个新目标名称确定后，以实际完整容器 ID、镜像 ID 和名称准备 `base-facts.json`：字段为 `runnerId`、`runnerName`、`runnerImage`、`networkName`、`mediaVolume`、`stateVolume`、`stageVolume`。运行：

   ```sh
   python scripts/prepare-clone-policy-candidates.py base --freeze /path/to/reader-freeze.json --facts /path/to/base-facts.json --source-package /path/to/source.rwbfp --output /absolute/workspace/qa/new-base-candidate
   ```

   `production-runner.json` 的 source SHA 从实际加密包计算；同目录 `fresh-media.json` 使用同一来源摘要和已审 Owner pin。`runnerId` 是固定容器完整 ID，不是名称。base 阶段不需要克隆 PG ID。
2. 在实际活源锁产生 `reader-source-writes-frozen/1` 状态后，把该真实非秘密状态保存为本地 JSON；准备 `fresh-pg-facts.json`，恰含 `volumeName`、`containerName`、`networkId`、`imageId`，均取自新目标和已观察的网络／镜像身份。运行：

   ```sh
   python scripts/prepare-clone-policy-candidates.py fresh-pg --freeze /path/to/reader-freeze.json --facts /path/to/fresh-pg-facts.json --runner /absolute/workspace/qa/new-base-candidate/production-runner.json --source-observation /path/to/source-freeze-observation.json --output /absolute/workspace/qa/new-pg-candidate
   ```

   工具核对观察中的源容器、数据库、generation 和 window，并从观察取得真实 dump SHA 和字节数；不会猜测这些值。观察文件不能替代活锁，创建和导入前宿主会再次检查。
3. 新 PG 创建并观察到实际完整容器 ID 和运行网络信息后，准备 `binding-facts.json`，恰含 `postgresId`、`networkId`、`runnerIPv4`、`hostUid`、`hostGid`，运行：

   ```sh
   python scripts/prepare-clone-policy-candidates.py binding --freeze /path/to/reader-freeze.json --facts /path/to/binding-facts.json --runner /absolute/workspace/qa/new-base-candidate/production-runner.json --output /absolute/workspace/qa/new-binding-candidate
   ```

4. 新媒体卷真实建立后，可用 `media-fence` 阶段生成 `media-fence.json`；其 facts 恰含现场观察的 `mediaPath`、`mediaDevice`、`mediaInode`、`mediaUid`、`mediaGid`。命令与 binding 相同，仅将阶段和 facts 改为 `media-fence` 与对应文件，并指定新输出目录。媒体路径必须与实际 runner 的媒体卷固定路径一致。
5. 取得实际 PG 策略摘要、两侧 IP、入口接口和受保护服务后，可用 `network-fence` 阶段生成 `network-fence.json`；facts 恰含 `postgresPolicySha256`、`postgresIPv4`、`runnerIPv4`、`runnerIngressInterface`、`bootProtectedUnits`、`postgresUnit`、`containerRuntimeUnit`。端口固定为 5432；一个 unit 可为 null，但至少有一个必须属于受保护 unit 列表。

`quarantine.json`、PG HBA、后续 profile 和各项审批仍需实际目标创建、现场观察和独立签批，生成器不会以推测值补齐。

在独立 Owner 审批 `reader-freeze` 和固定源配置就绪后，由 root 启动并持续持有：

```sh
python3 -I /usr/local/lib/reader-workbench/host_reader_source_entry.py --serve
```

该进程的同一活数据库事务持有 SHARE 锁和最终导出。另一个 root 会话在分别取得独立 `media-provision`、`pg-provision`、`pg-import` 签批后，按配置准备好的固定卷、网络和凭据执行：

```sh
python3 -I /usr/local/lib/reader-workbench/host_reader_source_entry.py --create-fresh-media
python3 -I /usr/local/lib/reader-workbench/host_reader_source_entry.py --create-reviewed-pg
python3 -I /usr/local/lib/reader-workbench/host_reader_source_entry.py --import-reviewed-pg
```

每个入口检查独立审批、源锁身份及其持久 intent；已有目标或不完整执行会拒绝。新 PG 创建后补齐与实际 ID 绑定的 runner binding、HBA/媒体隔离策略和对应 Owner 审批。在源锁仍存活时启动同一个交互式维护 holder：

```sh
python3 -I /usr/local/lib/reader-workbench/host_quarantine_entry.py --operate-clone
```

以下均在该进程的标准输入中逐行发送，不是 shell 命令：

```text
status
observe-inventory
observe-profile
```

`observe-inventory` 只读输出克隆 PG 身份、三个 inventory 摘要及公共投影/序列摘要。`observe-profile` 读取 root:root 0600 的固定 `profile-candidate-request.json`，汇总未签的完整 profile：业务字段由请求明确提出，来源收据、卷、网络、runner、媒体、状态、数据库和源锁由宿主独立观察。请求精确字段见 `WORKBENCH-CLONE-BOOTSTRAP-DELIVERY.md`。候选本身不授权操作。观察期间 holder 和同一源锁必须持续存活。

## Owner 签批与阶段执行

Owner 将 `observe-profile` 输出中的 `profile` 交给离线候选工具检查。把已审 private release 闭包复制到独立受信环境并设 `review_release=/absolute/path/to/verified-private-release`；host artifact 的独立 `sign-host-quarantine-review.mjs` 也须通过受信渠道交付。示例输入文件由操作人自行准备，不包含密钥：

```sh
node "$review_release/scripts/prepare-host-profile-review.js" --assemble < profile-fragments.json
node "$review_release/scripts/prepare-host-profile-review.js" --sign < host-profile-sign-input.json 3< owner-private-key.der > host-attestation-request.json
node /absolute/verified-host-artifact/scripts/sign-host-quarantine-review.mjs --prepare < host-review-parameters.json > host-review-unsigned.json
node /absolute/verified-host-artifact/scripts/sign-host-quarantine-review.mjs --sign < host-review-unsigned.json 3< owner-private-key.der > host-review-signed.json
node "$review_release/scripts/sign-runner-input-review.js" < runner-input-sign-input.json 3< owner-private-key.der > runner-input-review.json
```

`profile-fragments.json` 格式为 `{"fragments":[<完整 profile 或无冲突的字段对象>]}`；签发 profile 的输入含 `profile`、`hostPublicKeySpkiBase64`、`ownerPublicKeySha256`；输入签批工具的输入含 `review` 和 `ownerPublicKeySha256`。这些工具不会生成密钥、接触网络或选择生产目标。单项隔离签批具体 scope 及两个摘要的定义见 `WORKBENCH-HOST-APPROVAL-SIGNING.md` 和各目标策略；不能混用 SHA。签名交付采用受控安全通道，宿主对应 `/etc/reader-workbench/*.json` 文件均应 root:root 0600。

同一 holder 内每个阶段按顺序：

1. 交付已审 profile 请求、`clone-gate.json` 与单次 `clone-gate-approval.json`；输入 `activate-gate`。gate 验证同一源锁、克隆和媒体、隔离、审阅签名及有效期。
2. 输入 `sign-attestation`。操作人把本次返回的证明嵌入经过审阅的本阶段 envelope 并写入固定 `production-input/envelope.json`；Owner 对实际 envelope SHA、source SHA、profile、host key、runner ID、动作和有效期另签 `runner-input-review.json`，同时交付本阶段 `production-runner-approval.json`。
3. 输入 `assemble-bootstrap`，随后输入 `launch`。bootstrap 只以独占创建生成；runner 重新校验 Owner 和 host 签名、源包、目标与 live gate，并在结果中返回各阶段可供下一阶段审阅的摘要。证明最多有效 120 秒，签名交付必须预先安排。
4. 只有进程正常退出、明确报告成功且没有待复核的 stage 清理，holder 才追加完成日志。输入 `next-stage`，holder 核实旧 runner 停止、release 数据库连接消失、源锁未变，并将本次签批、client、bootstrap 和 envelope 以 operation ID 归档，不覆盖。它随后重新进入候选状态；为下一阶段准备新的候选请求和独立签批。

本机可用 `node scripts/coordinate-clone-stage.mjs /absolute/path/stage-config.json` 串联上述 `prepare`、`media` 和 topic envelope 阶段的短时证明、双签、交付与启动。运行前须完成现有宿主隔离、源活锁和本地受审材料，用户明确授权后才可运行。配置必须恰含下列字段：

- `sshAlias`：使用已认证 SSH 配置中的名称，严格校验 host key；`releaseDirectory` 指向本机受审 private release bundle，工具核对其 manifest 所有输出摘要。
- `ownerKeyPath`、`ownerPublicKeyPath`、`hostPublicKeyPath`、`expectedOwnerSha256`、`expectedHostSha256`：本机 Owner 私钥路径、公钥文件、host 公钥文件及其已审 SHA。私钥只作为已有本机签名器的 FD 3 传递，不经 SSH 传输；host 私钥始终留在宿主。
- `writerPolicyPath`、`runnerPolicyPath`、`mediaObservationPath`、`sourcePackagePath`、`profileRequestPath`：本机已审 quarantine/runner 策略、由真实媒体观察生成的 media observation 模板、实际加密包和该阶段 profile candidate request。工具在连接前计算来源包 SHA 并核对 runner 策略；宿主仍独立验证全部事实。每阶段独占交付媒体观察策略，对账阶段绑定实际 source operation，完成后一并归档。
- `readerBaselinePath`：已签基线的本机路径，或该阶段不需要基线时为 null。`mode` 为 `prepare` 或 `media`；`prepareExpectedSchemaSha256` 按该阶段实际要求提供。prepare 阶段的 `mediaPlanPath` 和 `mediaInputs` 均为 null；media 阶段须提供真实计划路径，以及恰含 `migrationTimestamp`、`planReceiptSha256`、`restorePlanSha256`、`databaseAfterSha256`、`intentSha256` 的对象，未使用项以既有签名器要求的空字符串表示。
- `archiveAfterSuccess`：布尔值。普通阶段使用 true，只有 runner 明确成功后才调用 `next-stage` 并归档；最终需要保持 gate 的 reconcile 使用 false。
- `topic`：普通阶段为 null；topic 阶段为恰含 `action`、`sourceOperationId` 的对象。action 可为 `sign`、`reconcile`、`prepare-execution`、`authorize-execution`、`execute-joint`、`execution-reconcile` 或 `commit-reconcile`，对应真实前序 operation 和阶段范围；必须使用 media 模式。对需要签批的 action，宿主在活 gate 中认证并重建先前投影、receipt 和已签 media binding，协调器依据返回事实通过本机 Owner FD 3 签名，再请求宿主独立复核并签名。交互写入的单次 challenge 由本机签署 Owner 决策后直接送给同一 holder；宿主重新核对 MAC 状态、双签和媒体前态后才附加 host 签名。

协调器维护一个 SSH holder；首阶段结束后，它在标准输出给出 runner 原始结果及归档结果，并等待标准输入中的下一份配置文件路径，逐行处理，以便下一阶段使用上一阶段真实产物。要结束可输入 `exit`。对 `archiveAfterSuccess=false` 的最终已确认 reconcile，可输入 `release-clone`，它先在同一 holder 独立观察终态并取得候选，再以本机 Owner 签批和固定路径交付执行克隆交接；该动作不切流、不释放原 Reader 源锁。切流、旧任务停写和源锁释放仍须按下文另行处理。任一输入、签名、连接或阶段失败时工具停止，不重试或清理远端日志；需按实际持久状态人工复核。关闭协调器输入会结束 holder，因此后续阶段交接期间必须保持它和源锁存活。此协调流程仅做过合成检查，尚未完成实际多阶段联机演练。

同一入口也接受 `reader-clone-automatic-workflow/1` 配置，字段恰为 `format`、`sourcePackagePath`、`stages`、`finish`，可无用户输入顺序处理多个阶段。启动时从实际加密包读取候选 source ID 和包 SHA；候选标记为未认证，各阶段仍由宿主 source observer 使用原 master 完整认证。每个阶段包含唯一 `name`、上述 `config`（其中 `profileRequestPath` 为 null）及内嵌 `profileRequest`。JSON 中 `{"$uuid":true}` 生成新 operation ID；`{"$ref":["先前阶段名","outcome","runnerResult","字段名"]}` 只读取实际前序输出；`{"$ref":["source","sourceId"]}` 读取候选 source ID；`{"$planningPrepare":<真实或上述引用的schema摘要>}` 派生 prepare planning 摘要。缺失引用、格式错误和阶段身份变化均停止，不提供默认事实。可用 `when` 的 `ref` 与 `equals` 根据真实前序值选择阶段。

前一 apply 成功归档后，可安排独立的 `{"name":"名称","observeReconcile":{"operationId":<前序引用>,"sourceId":<source引用>,"checkpointSha256":<前序引用>}}` 步骤。holder 在活 source lock 下校验 MAC lease、实际 checkpoint、已完成 runner 身份，以及旧进程和 PG backend 已消失，并返回可供下一 profile 的真实 reconcile 字段。`finish` 为 `release-clone` 时需最后阶段保留 gate，完成原生终态校验后自动交接克隆；为 `wait` 时进程保持 gate 由监督进程管理。该编排器不会产生共同历史 baseline，也不会自动消解未确定的冲突；未提供真实可验证的基线及其他必需材料时必须停止。

成功的 prepare schema probe 若返回真实媒体候选，也可安排 `{"name":"名称","prepareMediaPlan":{"fromStage":"probe阶段名称","outputDirectory":"/绝对工作区/qa/新的目录"}}`。协调器只从宿主固定 root 保管目录读取该 operation 的候选，并与 runner 返回的字节数和 SHA 核对；按当前全部保留策略生成 disposition，再在本机以现有 `.env.local` 的 master 通过 FD 3 调用已审 media helper，重新认证 source 并生成计划。master 不写入文件、不打印、不经 SSH 回传，helper 子进程环境不包含 master；候选、已签 probe envelope、决策和计划在新的本地 0700 staging 目录中保存，失败保留现场。计划路径和 SHA 可由下一阶段以 `$ref` 引用。

准备完成后可安排 `{"name":"名称","observePreparedInventory":true}`，在仍持锁的候选 gate 下独立观察 workbench22 的真实数据库摘要；接着 `{"name":"名称","signUnknownBaseline":{"fromStage":"已有真实来源与目标身份的阶段","inventoryStage":"刚才观察的名称","outputDirectory":"/绝对工作区/qa/新的目录"}}` 用本机 Owner FD 3 签发明确的“共同基线未知”记录（初始 resolutions 为空），并由受审工具验证签名和三个实际指纹后生成 restore planning 摘要。这不会把线上当前数据伪装为历史共同祖先。若只读 plan 返回 `review-required`，它不产生 apply receipt；必须依据实际问题和允许的决议重新审阅，不可猜测缺失的身份或自动宣称冲突已解决。

根据实际产物执行 `read-only-plan.prepare`、`prepare`、`read-only-plan.restore` 和 `apply`。每一步需新 operation ID；后一步必须审阅前一步的 plan 和持久 receipt，而不是仅依赖进程退出码。预期 schema 摘要不能手填猜测；非空媒体应完整认证并按阶段约束处理。所有阶段完成后，域名切换、恢复服务、Hermes 定时任务以及现场验收另走独立计划，本文的 `launch` 不会自动上线或释放隔离。

首个 `read-only-plan.prepare` 可使用 Owner 与 host 独立审阅和签批的全零 `prepareExpectedSchemaSha256` 标记，表示仅在受控克隆事务中探测 schema，执行固定 DDL 后强制回滚并复核原公共投影、序列和 reader6 inventory。它不是实际 expected hash，也不授权正式 prepare。只有该阶段成功后，才把输出的真实 `expectedPreparedSchemaSha256` 和 `planSha256` 交给 Owner 审阅，以新 operation ID 和全新签批执行 prepare。

离线计算 probe 的 `planningInputSha256` 可运行：

```sh
printf '%s' '{"expectedPreparedSchemaSha256":"0000000000000000000000000000000000000000000000000000000000000000"}' | node "$review_release/scripts/prepare-production-envelope.js" --prepare-planning
```

输出仅是未授权的规划输入摘要；将其填入该阶段 candidate request，最终 envelope 的 `prepareExpectedSchemaSha256` 也使用同一个全零探测标记。

## 媒体审批和 envelope 离线组装

在同一活窗口获得 `sign-attestation` 结果后，使用以下离线工具；所有输入为 UTF-8 JSON，输出单行紧凑 JSON。先准备 `binding-input.json`，严格包含 `hostProfile`、`hostAttestation`、`hostPublicKeySpkiBase64`、`hostPublicKeySha256`：

```sh
node "$review_release/scripts/prepare-production-envelope.js" --binding < binding-input.json > binding-candidate.json
node "$review_release/scripts/prepare-production-envelope.js" --prepare-media < media-prepare-input.json > owner-media-sign-input.json
node "$review_release/scripts/prepare-production-envelope.js" --sign-media < owner-media-sign-input.json 3< owner-private-key.der > owner-media-signature.json
node "$review_release/scripts/prepare-production-envelope.js" --assemble < envelope-assembly-input.json > envelope.json
node "$review_release/scripts/prepare-production-envelope.js" --prepare-runner-input < runner-prepare-input.json 4< envelope.json 5< source.rwbfp > runner-input-sign-input.json
node "$review_release/scripts/sign-runner-input-review.js" < runner-input-sign-input.json 3< owner-private-key.der > runner-input-review.json
sha256sum envelope.json
```

binding 工具核验 host 证明并给出 `baseHostBindingFingerprint`；它不持久消费 nonce、不授予 gate。Owner media 签名输入含精确 `claim` 和 `expectedPublicKeySha256`。Owner 对 claim 签名后，将 `{"format":"reader-host-media-sign-request/1","claim":<同一 claim>,"ownerSignature":<Owner 签名>}` 以 root:root 0600 交付到 `/etc/reader-workbench/media-sign-request.json`。在已执行 `sign-attestation` 的同一 holder 中输入 `sign-media-review`；受信 host 入口核验 Owner 签名、当前 gate、源锁、同次 host proof、真实媒体观察、操作身份和时效后，用已有 host 私钥经内存 FD 签名，只输出 `hostSignature`，不会输出私钥。两份签名分别放入 `mediaReview.ownerSignature` 和 `mediaReview.hostSignature`。claim 的字段和作用域由 `production-media-authority.ts` 的真实签名字节函数校验，不能省略缺失的来源、计划或持久 receipt 事实。单窗口中同一 gate 只签一次；失败保留现场，不复用 nonce。

`media-prepare-input.json` 恰含 `hostProfile`、`hostAttestation`、`ownerReview`、`hostPublicKeySpkiBase64`、`ownerPublicKeySpkiBase64`、`ownerPublicKeySha256`、`mediaPlan`、`migrationTimestamp`、`planReceiptSha256`、`restorePlanSha256`、`databaseAfterSha256`、`intentSha256`。其中计划、迁移时间和各 receipt/结果摘要取自真实已审产物；plan 阶段不使用的 receipt、restore、after、intent 字段可填空字符串。工具验证 profile 和两项签名事实、真实 plan 结构、目标身份及有效期，自动生成 claim 中的固定身份、scope、nonce 和时间；它不会自行授予许可。apply 和 reconcile 仍必须提供各自真实前序数据，缺失时拒绝。

`runner-prepare-input.json` 恰含 `hostPublicKeySpkiBase64`、`ownerPublicKeySpkiBase64`、`ownerPublicKeySha256`；FD 4 和 FD 5 分别读取实际 envelope 和加密来源文件，流式计算其精确 SHA。工具验证 profile、proof、Owner 签名及媒体双签后生成完整 unsigned runner review 和 Owner 公钥 pin，随后由 Owner 审阅并签名。不要以自填摘要代替这两个实际文件；本流程只读取已提供文件，不输出来源内容或密钥。

`envelope-assembly-input.json` 必须恰含 `mode`（`prepare` 或 `media`）、`hostProfile`、`hostAttestation`、`ownerReview`、`hostPublicKeySpkiBase64`、`ownerPublicKeySpkiBase64`、`ownerPublicKeySha256`、`readerBaseline`、`prepareExpectedSchemaSha256`、`mediaPlan`、`mediaReview`。prepare 模式的 `mediaPlan` 和 `mediaReview` 为 null；媒体模式须提供实际已认证的计划与两方签名。工具从 profile 派生 source/state，检查 Owner 与 host 签名、host proof、基线签名和 envelope 结构，再输出精确 bytes；`sha256sum` 的结果交给独立 runner-input 审阅并签批。host proof 的有效期、持续 gate、来源包完整认证、mediaPlan 与包实际内容的重算、持久防重放和最终事务仍由正式 runner 再次检查，离线组装结果本身不授予执行权。基线可使用既有 `scripts/review-reader-baseline.ts` 独立审阅并通过 FD 签名。

成功的 schema 探测若产生媒体候选，holder 会核验本次 operation ID、摘要、字节数、固定 stage 卷和候选结构，再将候选独占复制到预置 root:root 0700 `/var/lib/reader-workbench/media-candidates/media-review-<operationId>.json`。Owner 安全取得候选、原加密源包和该阶段 release envelope，按 stdout 中的候选 SHA 校验。`decision.json` 必须是 `{"format":"reader-media-owner-disposition/1","candidateSha256":"<候选实际 SHA>","retainUnreferenced":[<逐项同意保留的 storage key>]}`；当前只支持全部保留，遗漏、重复或其他处置均拒绝。受审私有环境使用已构建 release 内的工具，并以该环境拥有的 0700 目录作为临时 stage：

```sh
node "$review_release/scripts/production-media-review.js" /absolute/candidate.json <candidate-sha256> /absolute/source.rwbfp /absolute/probe-envelope.json /absolute/decision.json /absolute/private-stage /absolute/new-media-plan.json 3< master-key-fd-source
```

该工具重新完整认证加密包及其媒体，核对候选中逐项清单，使用原 `createPrivateMediaInstallPlan` 创建未授权 plan；输出文件独占创建、0600。务必由具备 master 密钥的受信操作环境经已打开 FD 提供密钥，不得将密钥写进命令行或日志。正式 runner 仍从完整认证的实际来源和受审目标重建并比较计划，离线输入无法自行授予能力。取得基线与前序 receipt 后才能进行后续审批。现阶段尚无贯穿所有阶段的完整自动组装与独立隔离演练，不得把签名或结构检查当作完整上线验收。

## 失败与恢复边界

一旦输入、签名、有效期、源锁、卷、进程、数据库连接、状态、归档或持久日志检查失败，停止操作并保留现场。存在 intent 但没有确认完成、连接中断、COMMIT 结果不明或 stage 清理待复核时，不得重复该 operation、删除日志、复用 nonce 或自动恢复旧写入；需先独立核查实际 PG 事务、source lock、runner 状态、state checkpoint 和媒体状态，再决定受审的 reconcile 或人工恢复。`next-stage` 只在明确成功后可用；它不会替代人工检查不确定事务。这个工作流尚未在隔离环境完整执行，因此成功与恢复路径仍需现场前的针对性验证。

v4 的后续 reconcile 可重启同一固定容器，但候选和 Owner 签批必须从已完成阶段的不可覆盖记录携带 `priorRunnerHostPid`、`priorRunnerStartTicks`；宿主在签发前独立核对旧 PID/启动时间记录、容器已停止和旧数据库 backend 已消失，在新连接时拒绝相同进程身份。v2/v3 的不同容器要求不变。该身份检查不自行完成媒体终态或解除维护围栏。

## 已确认终态后的克隆卷交接

经独立签批的 v4 媒体 reconcile 只有在原生只读观察的数据库、媒体和序列与已认证的 apply after 一致时才会写 `applied-verified` 终态；未知、残留 stage 或不一致继续保留围栏。该阶段正常退出后，仍在同一活 holder 输入 `observe-terminal`：宿主重新验证 MAC、终态和全部 lease/pending/intent/媒体清单，独立重算 PG、六序列和媒体摘要。再输入 `prepare-release`，它生成仅供 Owner 审阅的 `reader-clone-cutover-release/1` policy，包括终态摘要、source freeze generation、原生卷和 clone PG 身份、当前 nft 表实际摘要；候选不授权释放。

将候选 `policy` 的精确 JSON 字节以 root:root 0600 保存为 `/etc/reader-workbench/cutover-release.json`，计算该文件原始字节 SHA-256。Owner 依照 `sign-host-quarantine-review.mjs` 为 `cutover-release` 单次签批，其中 `writerPolicySha256` 为候选 policy 的同名字段，`pgPolicySha256` 为 `cutover-release.json` 的原始字节 SHA-256，`generation` 和 `ownerPublicKeySha256` 来自固定受审窗口。把签批以 root:root 0600 交付 `/etc/reader-workbench/cutover-release-approval.json`；预置空的 root:root 0700 `/var/lib/reader-workbench/cutover-release`（仅含 root:root 0600 `.lock`）。在同一 holder 输入 `release-clone`。

释放前重新核对终态、Owner 审批、同一源锁及固定 runner；持久 intent 写入后，保持 nft 防护并恢复克隆 PG 的已审原 HBA，确认不存在旧客户端和准备事务，再发送 SIGTERM 并等待 clone PG 正常退出。只有停止后才删除与 Owner 审阅摘要一致的固定 nft 表，卸载受审媒体 alias 和只读覆盖，最后逐步 fsync 日志。返回 `reader-clone-cutover-ready/1` 只表示克隆卷可交接，`trafficSwitched=false`；不会重启服务、切换域名、恢复旧 writer、暂停旧 cron 或释放原 Reader 活锁。流量切换、旧任务停写、源锁释放及回退需在实际现场另行明确安排和独立审阅。任何部分失败保持日志和当前状态，不自动反向操作或重试。此 host 控制链仍未做完整隔离或真实联机验证。

## 切流确认后的原 Reader 写入口封闭及源锁释放

仅在操作人确认真实流量已进入新工作台后进行；工具不会修改代理或切流。先以 root 在固定宿主运行 `python3 -I /usr/local/lib/reader-workbench/host_reader_source_entry.py --observe-source-release <完整web容器ID> <完整postgres容器ID> --operator-confirmed`。参数中的确认是操作人明确声明，工具不会声称独立证明外部流量；它会独立核对两个健康容器、Compose 项目和共同网络、已审克隆卷及 PostgreSQL 身份、完成的 cutover 记录、活源锁和当前原 PG HBA 身份。候选不授予任何权限。源 PG 当前实现要求数据卷内标准 `pg_hba.conf` 为 70:70、0600；不符合时拒绝而不改动，需现场调整部署方案。

将候选的 `policy` 原样保存为 root:root 0600 `/etc/reader-workbench/source-release.json`，Owner 审阅 `operatorConfirmedTrafficOnTarget=true` 和 `oldBusinessConnectionsWillBeTerminated=true` 后，对其原始字节 SHA-256 使用 `sign-host-quarantine-review.mjs` 的 `source-release` scope 单次签批：`pgPolicySha256` 为该文件摘要，`writerPolicySha256`、`generation` 取 policy 同名字段，`ownerPublicKeySha256` 取既有受审窗口。签批保存为 root:root 0600 `/etc/reader-workbench/source-release-approval.json`。预置空的 root:root 0700 `/var/lib/reader-workbench/source-release`，仅含 root:root 0600 `.lock`。随后运行 `python3 -I /usr/local/lib/reader-workbench/host_reader_source_entry.py --release-source`。

签批消费、写入不可覆盖 intent 后，工具备份原 HBA 和属性，安装仅容器内本地 reader 管理、拒绝所有 TCP 的固定 HBA 并重载；拒绝存在 prepared transaction 的情形，终止除持锁会话及本次管理会话外的旧业务连接，确认排空，最后以进程身份绑定的 pidfd 停止原 source holder 并核验其后端消失。期间不会启动旧 writer，不会切流。停机和排空可能中断旧连接；任何失败保留实际状态和日志，不能自动重试或恢复。原 HBA 恢复需另行独立审阅和实施，本入口不提供自动恢复。宿主 root、Docker 管理权和 PG 超级用户属于可信边界；容器内本地管理通道不能用作旧业务通道。上述宿主操作仅实现，尚未进行完整隔离或真实联机验证。
