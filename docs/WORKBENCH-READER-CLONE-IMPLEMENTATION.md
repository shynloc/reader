# Reader 数据库克隆接线

`scripts/host_clone_pg_import.py` 是受审宿主上的候选代码，不会导入或修改原 Reader 卷，也不会切换域名或授予迁移 gate。它依赖 root、内核和 Docker 管理员可信；准备目录、策略、独立签批和源冻结服务必须由后续正式维护流程配置。本轮没有运行实际创建或导入。

固定 `fresh-pg.json` 指定 `reader-fresh-pg-policy/1`、维护 `generation`、具有 `readerwb-pg-<32位hex>` 命名的新卷和新容器、`readerwb-pgnet-<32位hex>` 内部 bridge 网络及 ID、PG16 镜像 ID、最终 dump 的 SHA-256 和字节数、Owner 公钥摘要、已审 runner 策略摘要。网络必须是已存在的独立 internal bridge；创建和导入期间不得有其他容器，运行阶段只允许该 PG 和已审 runner。独立 `pg-provision` 与 `pg-import` Owner 签批分别单次消费；已存在同名资源或部分意图均拒绝，失败时不删除或自动重试。固定 root-only 持久目录 `/var/lib/reader-workbench/fresh-pg` 需预先提供受控 `.lock`。

创建与导入阶段只读取已审克隆策略，不要求包含新 PG 容器 ID 的 runner binding 已存在；创建后才可将实际容器 ID 纳入独立受审 runner binding。读取“已完成”证据时会核对后续 runner 策略、固定 host alias 和网络身份，避免形成需要提前知道 Docker 生成容器 ID 的循环依赖。只读库存 observer 在已核验的 stopped 和 running 阶段可暂时占用 runner 地址；它必须符合固定镜像、命令、非特权和只读挂载约束，不能由任意调用者报一个 ID 代替容器观察。

创建新库前会对已冻结的原 PostgreSQL 容器实际非回环 IPv4 做密码认证：从受控密码文件读取的密码必须登录原 `reader` 库并匹配其 system identifier 和 database OID，随机错误密码必须明确被拒。新库初始化后对同一密码再做正反认证。密码仅经受限描述符和容器 exec 标准输入传递，不在参数或日志中输出。原库回环连接的 HBA 可能为 `trust`，因此不能使用 `127.0.0.1` 的登录成功作为密码正确的证明。密码文件应使用 UTF-8 且避免 CRLF；认证、地址或文件身份不符时停止。

导入器从 `/var/lib/reader-workbench/reader-clone-input/reader.dump` 读取 root:root 0600 的 PG custom 格式文件，逐字节核对签批的摘要和长度后，向新容器的本地 PostgreSQL socket 执行 `pg_restore --exit-on-error --single-transaction`。对象 owner 与 ACL 不予省略；若原角色在目标不存在，恢复会失败并回滚。普通数据库 dump 不包含集群角色和成员关系，源冻结的 SQL 检查因此只接受指定的默认 `reader` 角色和系统角色，遇到额外角色、显式成员、角色设置、非默认数据库 owner/ACL/设置时拒绝。执行前后检查同一源冻结 holder、数据库 backend、导出 snapshot 与文件摘要；任何意外保留 intent 和克隆现场。输入目录由源冻结服务持锁，本模块只读 dump，不争用该锁。PG 登录密码以预配置的受限文件只读挂载，不写入命令参数或日志。

只读 `require_completed_reader_clone()` 重读创建和导入的持久记录、两个独立 Owner 签批、原源冻结活锁、卷 inode、PG 容器和数据库身份及专网成员，返回绑定的完成证据；这不等于持续物理围栏、正式 gate 或公开切换许可。源服务使用 SHARE 锁覆盖审阅的 Reader 业务表，但源超级用户、host root 和 Docker 管理员须遵守约定，不可直接修改序列或绕开锁；旧 Hermes 任务是否暂停由现场单独处理。

当前仍须在真实受审运行窗口配置并审阅 `fresh-pg.json`、两项签批、网络、PG16 镜像及凭据文件；需要确定 PG 对象 ACL 还原要求，再做必要的隔离 PG16 导入、异常恢复和与宿主 gate 的联动检查。若源锁中断或无法确认结果，停止并人工核对；不能以历史备份、空库、调用方 JSON 或签批本身冒充最新源数据。
