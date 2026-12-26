# Reader · 自媒体工作台

看到一篇值得写的报道，先收进阅读中心，留下一句想追问的问题。等到动笔时，原文、笔记和选题理由就在稿件旁边。写完一份源稿，还能为公众号、X 等平台分别排版和预览。

[功能与截图](#功能与截图) · [部署工作台](#部署工作台) · [发布第一篇稿件之前](#发布第一篇稿件之前) · [旧版朝夕读报](docs/CLASSIC.md)

> [!IMPORTANT]
> **请先选对版本。** 下面展示的是新版自媒体工作台。当前仓库提供新版部署示例和旧版「朝夕读报」源码。新版应用源码和镜像尚未随仓库发布，直接构建根目录的 Dockerfile 会得到旧版阅读器。

| 手头有什么 | 从哪里开始 | 首次打开 |
| --- | --- | --- |
| 已有兼容的 Reader 工作台镜像 | [工作台部署教程](#部署工作台) | `127.0.0.1:5589` 创建管理员，`/daily` 阅读公开日报 |
| 只有这个 Git 仓库 | [从源码运行朝夕读报](docs/CLASSIC.md) | `127.0.0.1:5588` 阅读日报，`/admin` 管理主题 |

![Reader 工作总览，左侧为功能导航，中间展示近期素材和创作项目，右侧展示运行状态](.github/screenshots/home.jpg)

*截图取自本地运行的工作台。账号、文章、统计和稿件均为演示数据。点击图片可查看大图。*

## 功能与截图

以《旧报纸里的新线索，藏在跨栏的半句话里》为例，看看一条阅读笔记怎样变成一篇公众号稿件。

| 环节 | 可以做什么 |
| --- | --- |
| **工作总览** | 查看最近收录的资讯、待筛选选题、创作项目、待办排期和各项服务的运行状态。 |
| **阅读中心** | 手动保存素材、管理 RSS、导入 Reader 日报。按主题或来源筛选，搜索正文，把值得跟进的文章标为收藏或稍后读。 |
| **选题中心** | 从一条素材发起选题，关联更多资料，记下目标读者、切入角度、时效和还要核实的细节。 |
| **创作中心** | 在资料旁写 Markdown，查看预览和修订历史。从源稿创建微信公众号、X 普通帖、串帖或长文章等版本，比较不同平台的稿件。 |
| **发布管理** | 选择已保存的稿件和目标账号，检查排版，创建草稿、排期或人工待办。任务保留创建时选定的稿件修订。 |
| **数据中心** | 录入账号指标快照，导入 JSON 或 CSV，按账号查看数据并导出指标。 |
| **设置与外观** | 配置模型服务和账号，切换浅色、深色及动态视觉风格。AI 助手需要单独配置模型。 |

### 从一条笔记开始

在「阅读中心」点 **添加素材**，填入标题、来源和正文。这里的笔记记录了识别旧报纸时遇到的错句。点 **加入选题**，把问题写进「切入角度」，再补上需要核对的版面原图和图注。

![阅读中心的主题筛选、全文检索、素材卡片和加入选题入口](.github/screenshots/reading.jpg)

### 从选题写到平台稿件

保存选题后点 **开始创作**。左侧资料包保留原始材料，中间编辑源稿，右侧可向已配置的模型提问。源稿保存后，在「账号、平台与排版设置」里选微信公众号，点 **从当前正文创建平台版本**。之后可以独立修改平台稿，也能导出 Markdown、HTML、JSON 或含素材的 ZIP。

![创作中心，左侧是选题资料包，中间是 Markdown 源稿，右侧是可选的 AI 创作助手](.github/screenshots/create.jpg)

<details>
<summary><strong>查看登录界面和首次注册界面</strong></summary>

| 日常登录 | 新工作台首次注册 |
| --- | --- |
| ![工作台登录页](.github/screenshots/login.png) | ![创建管理员账户的空白表单](.github/screenshots/first-run.png) |

</details>

## 部署工作台

以下步骤用于在**空数据库**上启动独立工作台。需要 Bash、Git、OpenSSL、curl、Docker 和 [Docker Compose 插件](https://docs.docker.com/compose/install/)，以及一份已经取得的工作台镜像。仅有本仓库时，可直接按[旧版指南](docs/CLASSIC.md)跑通阅读、日报写入和订阅。

### 1. 核对镜像

```bash
git clone https://github.com/shynloc/reader.git
cd reader/docs/workbench
docker info >/dev/null
docker compose version
docker image ls
```

如果手里是可信的 Docker 镜像归档，先执行 `docker load -i /path/to/reader-workbench.tar`。将下方第一行换成实际的本地镜像名和标签。示例名称只用于说明，Compose 不会尝试从公共仓库拉取工作台镜像。

```bash
IMAGE='reader-workbench:local'
docker image inspect "$IMAGE" --format '{{.Os}}/{{.Architecture}}'
docker run --rm --network none --entrypoint sh "$IMAGE" -ec '
  cd /app
  for f in server.js scripts/migrate-deployment.mjs scripts/migrate-workbench.mjs \
           .next/server/app/daily/page.js; do
    test -f "$f" || { echo "缺少 $f"; exit 1; }
  done
  echo "已找到工作台入口、部署迁移和日报路由"
'
```

这一步检查目录结构。截图所用构建运行于 Linux/amd64，使用 Next.js 15.5.28。请按镜像架构选择主机。若缺少工作台迁移脚本或 `daily` 路由，先核对镜像版本。

### 2. 生成独立配置

在同一个终端的 `docs/workbench` 目录执行。脚本只用于首次安装，遇到已有文件会停止，保留原配置。

```bash
bash init.sh "$IMAGE"
docker compose config --quiet
```

[初始化脚本](docs/workbench/init.sh) 会创建两个仅当前用户可读写的文件。请用本地编辑器查看，勿提交或分享。

| 文件或变量 | 用途 |
| --- | --- |
| `.env` 中的 `POSTGRES_PASSWORD` | 数据库初始化密码。已有数据库的密码不会随文件修改自动变化。 |
| `WB_MASTER_KEY` | 工作台保存私密配置所用的主密钥。应独立备份，恢复原库时继续使用原值。 |
| `ADMIN_TOKEN` | 公开日报管理 API 使用的令牌。登录工作台使用邮箱和密码。 |
| `.env.owner-code` | 新库首次创建管理员时要填的一次性注册授权码。`.env` 中的 `WB_OWNER_SETUP_CODE_SHA256` 只存校验值。 |
| `APP_PORT` 和 `APP_URL` | 初始值分别为 `5589` 和 `http://127.0.0.1:5589`。若经反向代理对外提供服务，把 `APP_URL` 改成实际 HTTPS 地址，不加末尾斜杠。 |

### 3. 启动和验收

```bash
docker compose up -d
docker compose ps -a
docker compose logs --tail=50 migrate
```

[Compose 示例](docs/workbench/compose.yaml) 先等待 PostgreSQL 16 就绪，再执行迁移。正常情况下 `migrate` 以退出码 0 结束，`postgres` 和 `web` 显示 `healthy`。首次启动可能需要等待，待健康检查通过后再访问。

```bash
curl -fsS http://127.0.0.1:5589/api/health
curl -fsS -o /dev/null -w '日报页 HTTP %{http_code}\n' http://127.0.0.1:5589/daily
```

1. 在部署机器上打开 [Reader](http://127.0.0.1:5589/)。浏览器在另一台电脑时，可先看下方的 SSH 隧道示例。
2. 输入称呼、邮箱和至少 12 位的密码。将 `.env.owner-code` 文件中的一行授权码填入末栏，点 **创建并进入**。
3. 确认能进入「工作总览」。退出后用邮箱和密码重新登录，确认成功后妥善清理一次性授权码文件。
4. 在「阅读中心」手工保存一条素材，刷新后确认仍然存在。另开无痕窗口访问 [公开日报](http://127.0.0.1:5589/daily)，新库尚无日报属于正常状态。

本示例默认关闭定时执行器与自动发布。阅读、选题和手动写稿无需绑定外部账号。**已验证**本地构建产物配合 PostgreSQL 16 的迁移、首次注册、登录、素材录入、选题、写稿、公众号版本预览及数据库恢复。Compose 已通过配置检查，完整容器启动与外部平台发布仍需在目标环境验证。

### 4. 从另一台电脑访问

默认端口只绑定服务器回环地址。个人使用可在自己的电脑上运行下方命令，替换 SSH 用户和主机名。保持终端开启，用浏览器访问 `http://127.0.0.1:5589`。

```bash
ssh -N -L 5589:127.0.0.1:5589 user@your-server
```

使用域名时，先设置 DNS 和 HTTPS。可参考仓库的 [Nginx 模板](deploy/nginx-reader.conf)，把模板中的域名、证书路径和上游端口改成自己的配置。模板默认上游为旧版的 `5588`，工作台应改成 `127.0.0.1:5589`。模板中的 `http2 on` 需要 [Nginx 1.25.1 或更新版本](https://nginx.org/en/docs/http/ngx_http_v2_module.html#http2)。核对证书辅助文件和 HSTS 策略后再启用。

修改 `.env` 的 `APP_URL` 后，在 `docs/workbench` 目录执行以下命令。代理应保留原始 Host 和 HTTPS 协议信息。

```bash
docker compose up -d --no-deps --force-recreate web
sudo nginx -t && sudo systemctl reload nginx
```

## 发布第一篇稿件之前

打开「发布管理」，选择已保存的平台版本。右侧显示这份修订的预览。先核对标题、正文、封面、摘要和目标账号，再决定保存草稿、创建人工待办或安排发布。

![发布管理中选中微信公众号版本后的稿件检查与排版预览](.github/screenshots/publish.jpg)

| 目标 | 还要做什么 |
| --- | --- |
| 自动收集素材 | 先配置 RSS 来源和工作台定时执行器。示例设为 `WB_WORKER_DISABLED=1`。公开日报另需编辑与写入流程。 |
| 使用 AI 助手 | 在「设置」中添加模型服务，选择创作模型。模型密钥、额度和外部服务都需自行提供。 |
| 接入发布平台 | 配置目标账号与相应授权。示例设为 `WB_PUBLICATION_WORKER_DISABLED=1`。先通过人工流程验证稿件，不要把创建任务当作发布成功。 |

## 备份、升级与排错

[工作台运维步骤](docs/workbench/OPERATIONS.md) 包括数据库和媒体备份、恢复演练、升级检查及故障定位。升级前请同时保存镜像版本、数据库、媒体文件和 `.env`。工作台与旧版使用各自的 Compose 项目及数据卷，请勿直接互换。

| 遇到的现象 | 先检查 |
| --- | --- |
| 首页仍是剪贴板式「朝夕读报」 | 确认当前目录是 `docs/workbench`，镜像含工作台，访问的是 `5589/`。新版也保留了 `/daily`。 |
| 提示找不到镜像 | 对照 `docker image ls` 与 `.env` 的 `WORKBENCH_IMAGE`。仓库根目录的构建命令只生成旧版。 |
| 一次性注册授权码无效 | 确认输入的是同一次初始化生成的 `.env.owner-code` 原文。已有管理员时改用邮箱登录。 |
| 服务启动失败 | 在对应目录查看 `docker compose ps -a` 与 `docker compose logs --tail=80 postgres migrate web`，优先核对数据库连接、迁移退出码和端口占用。 |

## 参与开发

目前可以从源码开发[旧版阅读器](docs/CLASSIC.md)，或改进新版部署示例与文档。反馈问题时请附上版本、页面路径、复现步骤和脱敏后的错误信息，避免附带令牌、邮箱、私有稿件或数据库导出文件。
