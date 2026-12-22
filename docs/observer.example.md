# 校园观察员本机联调样例

两期节目、作品、场所和角色全部为合成数据。以下时间表可脱离页面使用。仅在本机临时测试环境启用，不连接既有数据库。界面资源由调用方提供，示例仅给出渲染参数和像素。

## 启动与版本核对

在服务端工作树根目录使用 Node 24、已安装的开发依赖、本机 Docker 和本机已有的 `postgres:17-alpine` 镜像。使用独立 PowerShell 终端，保持标准输入打开。

```powershell
git rev-parse HEAD
git status --short
$env:NODE_ENV = 'test'
npm run dev:observer -- --isolated
```

只监听 `http://127.0.0.1:18084`。允许网页来源 `http://127.0.0.1:4321` 和 `http://localhost:4321`。如网页使用其他端口，例如 5173，改用 `npm run dev:observer -- --isolated 5173`。不能指定其他主机、外部数据库或远程 Docker。不要设置 `DATABASE_URL`、`PG*` 或 `DOCKER_HOST`。无需启动其他学校服务。样例不读取 .env，无发布或控制用 HTTP 路由。

启动打印本次容器名、URL、代码提交 `revision`、工作树是否有改动 `dirty`、节目类型 `kind`、期版 `edition` 和现场模式 `mode`。在另一终端核对以下结果。响应头 `X-Observer-Example` 应与启动时的 Git 提交一致，有改动会追加 `-dirty`。期版另与 `edition.episodeId`、`edition.revision` 比对。不要记录访问标识。

```powershell
$base = 'http://127.0.0.1:18084/v1/observer'
(Invoke-WebRequest -UseBasicParsing "$base/environment").Headers['X-Observer-Example']
Invoke-RestMethod "$base/current" | Select-Object status,kind,episodeId,revision,durationMs
Invoke-RestMethod "$base/environment" | Select-Object state,serverNow,sampledAt,validUntil,sources,places
```

按[接口文档](api.md)读取 `current`、`frame`、`canvas-validity` 和 `environment`。初始为 `day` 与 `quiet`。在启动终端输入下列命令，每次一行。每个档期从切换时起有效一小时。时间均为 UTC Unix 毫秒，节目位置为相对毫秒，区间左闭右开。

- `status` 显示当前版本与时间。`day`、`guess`、`none` 分别发布新的白天期、猜画期、无节目状态。旧期版复核应停止。重新进入取得新索引。
- 在 `guess` 中输入 `revoke1` 或 `revoke2`，从授权更新事务提交起，该组的帧和画布续验返回 410。第一组撤回且第二组有效时 `nextMs=30000`，无后续有效组时为显式 `null`。旧版不会恢复。再次输入 `guess` 开始新一期。
- `active` 显示广场一人，`quiet` 为空，`partial` 仅社团侧有效且广场一人，`stale` 令两来源的采样时间停在切换前 5001 毫秒，`down` 令两来源不可用。输入 `active` 或 `quiet` 恢复新鲜来源。现场切换即时作用于后续读取，不改变节目帧。
- 每次成功切换输出的 `changed` 是服务端完成操作后的确认时间，`serverNow` 是打印状态时的时间。以变更前后两次读取对照，已发出的旧回复仍须遵守原 `validUntil`。现场和节目分开记录。
- `stop` 关闭监听并删除本次容器及其内存数据库。确认终端输出 `Removed` 和本次容器名。异常中断时，将启动打印的完整 `observer-example-…` 名称填入 `$name`，用 `docker ps -a --filter "name=^/$name$"` 核对本次容器与回环端口后，如仍存在，仅执行 `docker rm -f $name`。可用 `docker ps -a --filter "name=^/$name$"` 确认无残留。关闭测试终端。

## 白天期对照

`durationMs=40000`。记录日为 2026-01-05，时间按 UTC+08:00。每段独立，`sourceKind=recorded`。解说与字幕相同。表中角色颜色为合成素材名，无个人身份字段。

| 位置区间 | 记录时刻 | sceneKey | focus / targets | 公开事实 |
|---|---|---|---|---|
| 0–10000 | 15:00:00 | library | single / p1 | 图书馆，蓝色机器人一位 |
| 10000–20000 | 15:00:10 | playground | group / p1,p2 | 操场，蓝色和橙色各一位 |
| 20000–30000 | 15:00:20 | playground | single / p1 | 橙色已离开，蓝色仍在 |
| 30000–40000 | 15:00:30 | playground | environment / 空 | 空操场，字幕和解说为空 |

`manifestVersion=sample-v1`，画面 960×540，整图可用，左上角为原点。p1 使用 `blue`，p2 使用 `orange`。锚点依次为图书馆 (480,360)，操场 (360,360) 和 (600,360)，第三段仅 (360,360)。外框左上角相对锚点偏移 (−48,−128)，大小 96×128。单人取角色外框，双人取 (260,180,440,240)，空场取全图。到达 40000 切换到独立现场。

## 午夜期对照

`durationMs=60000`。两组均使用 `sample-v1` 的 `gallery`，无角色，`focus.kind=art`，取全图。每幅画均为 16×16 完整色格。记录时刻为 2026-01-04 00:00:00 和 00:00:30（UTC+08:00），创作日单独给出。每一组内同一画布。出题文案为「猜猜画的是什么？」，收尾为「本轮结束。」。只有揭晓段返回答案。

| 组 | createdOn | question | hint | 提示 | reveal | 答案 | closing |
|---|---|---|---|---|---|---|---|
| 1 | 2026-01-01 | 0–10000 | 10000–20000 | 晴天抬头能看到它。 | 20000–25000 | 太阳 | 25000–30000 |
| 2 | 2026-01-02 | 30000–40000 | 40000–50000 | 它能载人过河。 | 50000–55000 | 小船 | 55000–60000 |

19999、49999 毫秒仍是提示，20000、50000 毫秒进入揭晓。到达 60000 切换到独立现场。
