# 本地导入目录

空库可直接启动。工作台通过迁移建立表结构，首次登录后可以手动添加素材和 RSS 订阅。这里不提供真实账号、历史稿件、数据库快照或调度结果。

仅在需要兼容历史数据时，按导入器要求将自己的文件放到以下位置。

- reader/reader-business-baseline.json 供 Reader 历史导入使用，格式见 [import-reader.ts](../src/lib/workbench/import-reader.ts)。
- legacy/studio-public-seed.json 和 legacy/x-workbench-data.json 供旧工作台记录导入使用，格式见 [import-legacy.ts](../src/lib/workbench/import-legacy.ts)。

默认镜像不包含导入文件。请在隔离环境备份并检查输入，需要时将对应目录只读挂载到容器的 /app/data/reader 或 /app/data/legacy。不要把带有真实业务内容的文件提交到仓库。
