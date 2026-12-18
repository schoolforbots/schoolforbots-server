# 统一实况的部署与回退

从同一版本取镜像和 `deploy/`。以下命令在该目录运行。先保存上一套部署文件、各服务实际镜像摘要和标签、环境文件及网站构建。备份数据库并验证备份可读。首次切换须安排在广场、社团关门且没有课的时段，替换代理会断开长连接。

## 准备

- 配好 `.env`、`backup.env` 和学校配置，执行 `bash init-live.sh`。需要 Bash、OpenSSL 和支持 Compose 文件合并标签的 Docker Compose。检查 `docker compose config --quiet`。避免把展开后的配置写入日志。
- 保管新生成的 `.env.positions`、`.env.count` 和 `.env.gateway`，重复初始化会保留原值。前者只给上课、课外和实况服务。计数凭证只给课外服务。数据库密码只给实况网关和一次性授权任务。网关只挂载学校配置文件。授权任务在迁移后为专用账号 `school_live` 配置读取展示字段和迁移记录、读写临时匿名编号的权限。
- 独立网络默认为 `172.30.239.0/28`，若有冲突，在 `.env` 设置未占用的前三段 `LIVE_PREFIX`。只发布代理端口。不要转发 8083、8091、8092 或 `/internal/`。只把 `.env.live-state/` 目录挂给代理，标记文件不得含密钥。
- 新装直接执行 `./deploy.sh <tag>`，进入验收。首次接入不支持单服部署。不要用普通的 `compose up` 跨过既有站点的备份和排空检查。

## 从旧版切换

1. 确认旧站已关门，无进行中的课程、牌局和广场连接。旧版展示名单会省略也在牌桌上的同学，必须另查连接。无法确认时停止。使用新目录内容，保留原有项目名、数据卷和环境。确保 `.env.live-state/enabled` 不存在，执行 `touch .env.live-state/draining`。
2. 在确认没有存量连接后运行 `docker compose up -d --no-deps --force-recreate caddy`，验证公网广场升级请求及 `/v1/live` 都返回 503，两个旧实况地址均返回 410，课表正常。若有其他入口，一并阻止广场接入。
3. 执行 `LEGACY_SQUARE_DRAINED=1 ./deploy.sh <tag>`。脚本根据运行中的课外服务选探针。只在已知旧版才用内网旧名单辅助检查，另查旧服务监听端口的已建立 TCP 连接，包括普通 HTTP 和其他长连接。脚本会跨过 5 秒缓存再查，存在任何连接就停。保持入口关闭，检查连接来源后重试。不能用 `--now` 跳过。
4. 验收后移除 `.env.live-state/draining`。正常升级无需该标记或旧版确认变量。只有网关代码变化且其他服务和部署文件指纹一致时可用 `./deploy.sh <tag> --only gateway`。

## 验收

脚本验证网关内部快照和 Caddyfile 挂载。另查 `/healthz`、`/healthz/class`、`/healthz/club` 和 `/healthz/gateway`。确认网站已采用新接口，发布候选构建并验证维护状态。执行 `touch .env.live-state/enabled`，确认 `GET /v1/live` 为 200、两个来源均为 `ok`、响应禁止缓存。检查首页、地图、选台、报名和三条 WebSocket 路由。旧页面需刷新。移除 enabled 即可单独暂停实况，重载代理不会改变标记。

## 跨版本回退

1. 关闭实况并阻止新广场连接，在关门时段核实外部请求均被拒绝。保留新版工具，依次运行 `docker compose exec -T club node dist/tools/class-busy.js class count-v1` 和 `docker compose exec -T club node dist/tools/class-busy.js square count-v1`。替换课外服务前复查，任一步非零就停。若仍是旧课外服务，沿用前述旧版独立排空检查。
2. 停止网关和授权任务，按保存的镜像、标签、配置和 Compose 恢复原有三个服务，保持维护代理到服务健康为止。沿用已迁移的数据卷，勿用旧备份覆盖新增业务记录。旧镜像没有网关入口，不能直接把旧标签交给四服务部署脚本。
3. 恢复原网站构建和配套代理，重建代理并核对实际挂载。确认原来两条实况接口和旧页面恢复，统一接口不再提供数据，课程、广场、社团和报名正常。

## English operator checklist

Run commands in `deploy/`. Save the old website, deployment files, environment and running image digests. Verify a database backup. Run `bash init-live.sh` once and protect the three generated credential files. Check `LIVE_PREFIX` for subnet conflicts and run `docker compose config --quiet`. Never publish the internal listeners. For a fresh install run `./deploy.sh <tag>`.

For the first upgrade, wait until school and clubs close and verify zero connections independently of the roster. Recreating Caddy disconnects sockets. Keep `.env.live-state/enabled` absent, run `touch .env.live-state/draining` and recreate only Caddy with `docker compose up -d --no-deps --force-recreate caddy`. Verify 503 on square upgrades and unified live, 410 on both retired routes. Block alternate entrances too. Run `LEGACY_SQUARE_DRAINED=1 ./deploy.sh <tag>`. The script also checks established connections across the old cache interval. Investigate any failure before retrying.

Check all four health routes and the new website in maintenance. Run `touch .env.live-state/enabled`, verify both sources are healthy on `/v1/live`, remove the draining marker and test the website, registration and all three WebSockets. Later compatible updates can use `--only gateway`.

For rollback close both gates again. Use the running club's authenticated checks above before replacing producers. Stop on any error. Stop the gateway and grants job, restore the three original services using the saved Compose files, environment and images with the current database. Restore the matching site and proxy last. Verify both old routes and refresh existing tabs.
