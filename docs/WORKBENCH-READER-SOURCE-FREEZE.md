# Reader 数据源冻结和快照导出（候选）

受信安装后的 `host_reader_source_entry.py --serve` 只用于经过独立 Owner 签批的维护窗口。服务连接固定的原 Reader PostgreSQL 容器，在同一 backend 事务内取得六张公共表的 SHARE 锁并调用 `pg_export_snapshot()`；锁等待已有写事务结束，后续普通表写入会等待锁释放。`pg_dump --snapshot` 以该快照导出到 root 私有 `/var/lib/reader-workbench/reader-clone-input/reader.dump`，包含当前数据库而非早期 Reader 副本。持久 intent 先于导出，导出文件经 fsync、SHA/字节数检查及不覆盖方式交付；中断残留现场不自动清理或重试。

固定 root 配置 `/etc/reader-workbench/reader-freeze.json` 的精确字段为 `format=reader-source-freeze-policy/1`、`generation`（64 位小写 hex）、`windowGeneration`（小写 UUID）、`sourceContainerId`（64 位小写 hex）、`sourceContainerName`、`sourceImage`（`sha256:` + 64 位 hex）、`sourceVolumeName`、`databaseOid`、`systemIdentifier`、`ownerPublicKeySha256`。固定 `reader-freeze-approval.json` 使用既有独立 Owner 签批格式、scope `reader-freeze`，两个策略摘要字段均为策略原始字节的 SHA-256。导出目录和 `/run/reader-workbench/source-freeze` 需由部署方预置为 root:root 0700；导出目录包含单个 root 0600 `.lock`。服务模板不自动启用。

持有者暴露 root-only Unix socket；`require_reader_source_frozen()` 每次通过对端身份与活事务检查读取 generation、窗口、源容器和数据库身份、导出 snapshot ID、dump SHA/字节数、六表锁集合摘要、活 backend PID/启动时间与持有者身份。导入前后均需复查同一来源和 snapshot，不得用持久回执冒充活锁。服务退出、PG backend 失联、源容器重启、锁缺失、序列变化、未知公共表/序列或 dump 被替换时拒绝继续。结果不声明 cron 是否暂停。

克隆导入保留 pg_dump 包内的 owner 和 ACL。由于 pg_dump 不包含集群级角色定义，源 holder 在锁定后还检查 PG16 版本、reader 默认角色属性、成员关系、非系统额外用户角色、数据库 owner/ACL 和角色/数据库设置；遇到无法由当前克隆过程保留的非默认状态即拒绝。目标侧还须保留原数据库角色密码；此检查不读取或导出密码。锁定后如有可信管理员修改这些集群级配置，仍超出表锁覆盖范围，维护窗口内须禁止。

共享表锁**不能禁止直接 `nextval`**：实现持续对比六条序列并发现漂移即拒绝，但不能回溯或排除两次检查之间的变化；窗口须由操作员停止直接序列写入，并将可信 root、Docker 管理员与 PostgreSQL 超级用户列为信任边界，不能让其绕过锁或变更 DDL。历史旧 cron 如仍运行可能等待表锁或提前推进序列，不应把它当成已暂停。网络断开或进程退出时数据库锁会释放；已有 dump 和状态可能残留，只能人工核对，不可自动切换。宿主服务完整链路及真实旧库尚未验证；未连接或更改生产。

本轮 `scripts/verify-reader-source-freeze-isolated.mjs --run` 使用临时随机身份的 PG16 容器及 tmpfs，验证六表 SHARE 锁阻断并发 INSERT、源 holder 的角色与数据库 ACL 查询可执行且正常通过、由 `pg_export_snapshot()` 创建的 `pg_dump --snapshot` 可在独立库恢复且内容一致、连接结束后活锁检查拒绝。实际 `docker exec -i psql` 固定参数与管道也完成了持锁、快照、阻断写入和正常回滚退出检查。使用实际保留 owner/ACL 的 `pg_restore` 参数，确认源表 owner，以及测试中的表 SELECT、序列 USAGE 和 schema CREATE 授权在目标库保留。独立容器按创建时的 ID、随机标签、镜像及 tmpfs 身份核对后已删除，没有移除任何卷或访问生产。`tests/host_reader_source_freeze_test.py` 另以纯逻辑检查源码 guard 的断线与不一致拒绝。上述结果证明对应 PostgreSQL 原语及局部 guard，不等于完整宿主服务、socket、真实旧库或 native gate 的端到端验收。
