# Reader 工作台运维

[返回部署教程](../../README.md#部署工作台) · [查看 Compose 示例](compose.yaml)

以下命令仅用于本目录的工作台示例。请从 `docs/workbench` 运行，确保当前项目名和正在运行的实例一致。先用 `docker compose ps -a` 核对实例。

## 备份

数据库保存账号、素材、选题和稿件，媒体文件在单独的数据卷中。恢复私密配置还需要原来的 `WB_MASTER_KEY`。请用安全的方式另外备份 `.env`，保存好对应版本的工作台镜像，勿将这些文件加入仓库。

选择一个允许短暂停机的时段，暂停外部写入任务。以下 Bash 命令会暂时停止 Web 服务，在仓库外创建备份，检查两个归档的目录，并在退出时重新启动 Web 服务。只在 Web 服务原本运行时执行。

```bash
(
  set -euo pipefail
  umask 077
  backup="$HOME/reader-backups/$(date +%Y%m%d-%H%M%S)"
  mkdir -p "$HOME/reader-backups"
  mkdir "$backup"
  docker compose images > "$backup/images.txt"
  docker compose stop web
  trap 'docker compose start web' EXIT
  docker compose exec -T postgres pg_dump -U reader -d reader -Fc > "$backup/reader.dump"
  docker compose run --rm -T --no-deps --entrypoint tar web \
    -C /app/var/media -cf - . > "$backup/media.tar"
  docker compose exec -T postgres pg_restore --list < "$backup/reader.dump" >/dev/null
  tar -tf "$backup/media.tar" >/dev/null
  printf '备份位置 %s\n' "$backup"
)
```

确认 `web` 恢复健康后再开启外部写入。归档目录可读只说明文件能被识别，仍需在新环境验证恢复结果。可参考 [PostgreSQL 16 备份说明](https://www.postgresql.org/docs/16/backup-dump.html)。

## 在新环境演练恢复

选用全新的 Compose 项目名和空数据卷，先核对备份来源。下例使用同一台机器中现有的镜像和 `.env`，通过新项目名隔离数据，使用回环端口 `15589`。在隔离的测试机上操作时，请先准备匹配的原镜像及原配置。演练期间保持后台执行器关闭，不要接入真实发布账号或外部任务。

```bash
(
  set -euo pipefail
  backup="$HOME/reader-backups/替换成备份目录名"
  test -s "$backup/reader.dump" && test -s "$backup/media.tar" || exit 1
  project="reader-check-$(date +%Y%m%d%H%M%S)"
  export APP_PORT=15589 APP_URL=http://127.0.0.1:15589
  echo "演练项目 $project"
  docker compose -p "$project" up -d --wait postgres
  docker compose -p "$project" exec -T postgres \
    pg_restore --exit-on-error --no-owner -U reader -d reader < "$backup/reader.dump"
  docker compose -p "$project" run --rm -T --no-deps --entrypoint tar web \
    -C /app/var/media -xf - < "$backup/media.tar"
  docker compose -p "$project" up -d --no-deps web
  docker compose -p "$project" ps -a
)
```

记录上面打印的演练项目名。服务健康后，在独立浏览器会话访问 `http://127.0.0.1:15589`，用原账号登录，抽查素材、图片、项目源稿和平台版本。完成后使用 `docker compose -p 实际演练项目名 stop` 停止演练实例。日常停机保留卷，避免使用 [`down -v`](https://docs.docker.com/reference/cli/docker/compose/down/)，该选项会删除数据卷。

## 升级和回退

1. 备份当前数据库、媒体、应用配置和镜像，确认恢复演练成功。保留旧版的明确镜像标签。
2. 取得新的兼容工作台镜像并核对迁移说明。在演练实例验证迁移、登录、保存与读取后，再安排正式切换。单独拉取 Git 仓库只会更新公开文件。
3. 修改当前实例 `.env` 中的 `WORKBENCH_IMAGE`，保留密钥和数据库配置。停掉旧 Web 容器后运行以下命令。

```bash
docker compose config --quiet
docker compose up -d
docker compose ps -a
docker compose logs --tail=50 migrate
```

4. 迁移失败时先停止切换，保留日志并核实数据状态。如果新迁移与旧版不兼容，请用原镜像和升级前备份在独立项目恢复，验收通过后再切换代理。不要让旧镜像直接写入未确认兼容的新库。

## 定位问题

| 现象 | 排查顺序 |
| --- | --- |
| 迁移容器退出 | 退出码 0 表示执行完成。非零时查看迁移日志，确认镜像存在 `scripts/migrate-deployment.mjs`、PostgreSQL 已就绪、配置与旧卷一致。 |
| 确认已登录却无法保存 | 先在服务器回环地址复现，再核对公开域名、HTTPS、代理转发的 Host 和 `APP_URL`。 |
| 图片或私密配置失效 | 核对媒体卷是否挂在 `/app/var/media`，是否可写，以及恢复时是否使用原有主密钥。 |
| 首页提示待接入 | 本示例不包含外部调度器、模型账号或社交平台授权。查看工作总览中各服务的独立状态。 |
