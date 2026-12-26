# 生产媒体卷：受控写入别名（候选）

优先使用独立空目标卷：事先准备 root 私有的 `/var/lib/reader-workbench/fresh-media`（0700、已存在的空 `.lock`）和 `/var/lib/reader-workbench/media-images`（root:root 0700），root 固定 `/etc/reader-workbench/fresh-media.json` 和 Owner 单次 `media-provision` 审批。新窗口使用 `reader-fresh-media-policy/2`，包含 64 位十六进制 `generation`、`sourceSha256`、`ownerPublicKeySha256`、符合 `readerwb-media-<32 位十六进制>` 的新 `volumeName` 及签批的 `capacityBytes`；当前候选为 8 GiB 稀疏 ext4，实际可用空间还受宿主磁盘剩余空间限制。旧 `/1` 策略仍可解析，但新切流只接受 `/2`。审批使用现有独立 Owner 签名格式，scope 为 `media-provision`，两个策略摘要字段都填写该策略文件原始字节的 SHA-256。先签批、再通过受信安装后的 `host_reader_source_entry.py --create-fresh-media` 显式创建；创建前持久写意图并使用随机 Docker label 检测同名卷竞争。已存在名称、部分意图或任何失败都保留现场，不覆盖、采用或删除原卷。

新卷的 ext4 后备文件位于受 root 控制的 `media-images` 目录，Docker 卷的父挂载设为 private 后再挂载该文件系统。媒体观察和切流前复核均检查后备文件身份、ext4 UUID、当前媒体设备及 inode；不把宿主 root 或 Docker 当作不可信隔离对象。切流 overlay 将 web 设为 `restart: "no"`，以防主机重启后媒体挂载尚未恢复时启动到空目录。当前没有自动重挂载或自动启动方案：宿主重启后需受控恢复原媒体文件系统并核对身份后，才能手工启动 web；迁移期重启则保留门禁并进行人工恢复。

协调器在新卷创建之后、停止旧站之前，运行 `--preflight-isolated-media`，检查签批证据、文件系统身份和现有进程访问；失败按 `policy`、`media-identity`、`inventory`、`process-access` 或 `reobserve` 报告并保留新卷，旧站继续运行。预检是当时的观察，不替代正式门禁中的重复检查，也不能保证后续不会出现新的不确定性。

创建完成记录当时卷为空、设备和 inode；卷及目录由受控 UID 100/GID 101 使用。正式 runner 策略必须引用同一 `generation`、卷名和已认证的最终源包 `sourceSha256`。后续由既有媒体迁移路径从完整认证的来源包恢复文件，不从旧目标卷隐式复制。`host_fresh_media_volume.require_fresh_media_volume()` 固定复核 Owner 审批与防重放记录、创建记录、Docker 标签、设备/inode、runner 策略以及私有 bind 身份；不得把它单独解释为生产提交能力。新卷机制需要实际的 Docker 本机卷、持久状态目录和用户已审阅的源摘要，尚未执行或验证。

`reader-production-runner/4` 使用专用 bind 源 `/run/reader-workbench/private-media/volume`，其余签批交互与 `/3` 相同。部署方预先以 root 创建 `/run/reader-workbench/private-media` 和空的 `volume` 子目录，均为 root:root、0700，无符号链接、额外挂载或未知扩展属性。runner 以只读根、无特权和固定 UID 运行；其唯一可写媒体挂载须为该固定 bind 到 `/app/var/media`。原 Docker named volume 仍由已签策略标识。

原 `_data` 路径设为只读以前，宿主控制器用 Linux `open_tree`/`move_mount` 将目标卷的写挂载克隆到私有别名；然后仅将 `_data` 覆盖为只读。挂载审计核对两端的设备/目录 inode 一致、原路径只读而别名可写，并检查 Docker 中仅受审 runner 绑定别名，其他对卷及其父子路径的容器均须停止且关闭重启。别名父目录必须由 root 独占，Docker 守护进程与宿主 root 属于受信边界。日志先持久记录 intent；任何失败或中断保留现场，不自动解除挂载。

挂载前后新增受审目标的 `/proc` 排查：有旧目录句柄、当前媒体文件的写句柄或共享可写映射，或其他进程命名空间仍有覆盖媒体目录的可写挂载时拒绝。进程列表或媒体清单变化、无法读取活进程信息时也拒绝；此步骤只观察，不终止任何进程。

这解决先前原路径设只读后 runner 也无法写入的接口冲突，但**不构成持续媒体隔离证明**。`/proc` 是瞬时扫描，后续新进程、保存的命名空间描述符、新 Docker 挂载及 root/管理员行为仍需独立强制控制。固定 gate 继续拒绝；不得以 alias 或采样结果授予提交权限。实际 Linux 内核、XFS/SELinux 和 Docker bind 行为尚需受控隔离验证；不存在任何真实部署或挂载操作。
