# 隔离后台

一个只供测试的教务后台：真实的服务端代码和打包后的后台页面，加一个控制页，可以拨学校时间、加假期、让课表读取失败。

每次启动都新建一个临时 PostgreSQL，里面只有编的账号和课文。它只在本机能打开，不读 `.env`，不连正式数据库，不调用大模型，不发邮件，也没有定时任务。`tests/` 不进正式镜像。

## 启动

需要 Node.js 24 以上和已经打开的 Docker。在仓库根目录依次运行：

```bash
npm ci
npm --prefix admin ci
npm run admin:build
npx tsx tests/isolated-admin/start.ts
```

看到“隔离后台已启动”就可以用了：

- 控制页：http://localhost:8099/control
- 后台：http://localhost:8099/isolated-admin/

8099 被占用时在命令后面写别的端口，例如 `npx tsx tests/isolated-admin/start.ts 8100`。改了 `admin/src` 要重新打包，改了 `src` 要重新启动。

用 Chrome、Edge 或 Firefox 打开，地址写 `localhost`。登录 Cookie 带 Secure，Safari 在本机地址上不收。

## 登录

控制页上有三个账号的密码和现在的登录码。

| 账号 | 用来 |
|---|---|
| `teacher1` | 教务，审课和排课 |
| `teacher2` | 教务，扮演另一位同事 |
| `helper` | 没有审课权限，核对拒绝 |

- 登录码按学校时间算，手机上的验证器用不了。
- 每个账号同一个码只能用一次。刚登录过又要登录，等控制页换出下一个码。
- 一分钟内最多登录 5 次，超过了等一分钟。
- 登录 12 小时后失效，按学校时间算。时间拨过了 12 小时就要重新登录。
- 两位教务要同时登录，用两个互不相通的浏览器环境，例如一个普通窗口加一个无痕窗口。同一个环境里后登录的会顶掉先登录的。

## 控制项

| 控制项 | 做什么 |
|---|---|
| 学校时间 | 拨到以后的某个时刻，然后照常往前走。不能往回拨，要回到开头用重置 |
| 假期 | 加一段假期或撤回。复课日是恢复上课的那一天，不填就是还没定 |
| 课表读取 | 只让后台的课表读取返回 503，其他读取和保存照常。再按一次恢复 |
| 已开课 | 把某天某学部标为已经开课。只有重置能取消 |
| 重置 | 换一个新的临时数据库，时间、假期、课文回到开头，所有登录失效 |

控制页改完，后台页面不会自己知道，要像平时一样切换标签页或刷新。

**跨天：** 开头是 2027-03-03（周三）20:00。先拨到 23:50 打开课文，再拨到次日 00:10。这样登录还没过期。

**课表一天不剩：** 加一段从 2027-03-03（今天）开始、不填复课日的假期。

也可以用命令控制，例如：

```bash
curl http://localhost:8099/control/state
curl -H 'content-type: application/json' -d '{"to":"2027-03-04 00:10"}' http://localhost:8099/control/time
curl -H 'content-type: application/json' -d '{"from":"2027-03-08","reopensOn":"2027-03-10"}' http://localhost:8099/control/add-holiday
curl -H 'content-type: application/json' -d '{"from":"2027-03-08"}' http://localhost:8099/control/remove-holiday
curl -H 'content-type: application/json' -d '{"fails":true}' http://localhost:8099/control/queue
curl -H 'content-type: application/json' -d '{"date":"2027-03-04","division":"primary"}' http://localhost:8099/control/begin
curl -H 'content-type: application/json' -d '{}' http://localhost:8099/control/reset
```

学部写 `primary`（小学部）、`junior`（初中部）或 `senior`（高中部）。Windows PowerShell 里把 `curl` 换成 `curl.exe`，并按它的规则给引号转义，或者直接用控制页。

## 开头的课文

没写的格子还没有课文。2027-03-06 和 03-07 是周末。

| 日期 | 小学部 | 初中部 | 高中部 |
|---|---|---|---|
| 03-03 周三（今天） | 已通过 | 待审 | 待审 |
| 03-04 周四 | 待审 | 待审 | 已通过 |
| 03-05 周五 | 待审 | 待审 | 有红笔标记 |
| 03-08 周一 | 指定了题目，已通过 | 指定了题目，待审 | 指定了题目，还没有课文 |
| 03-09 周二 | 指定了题目，还没有课文 | 待审 | |
| 03-10 周三 | | | 待审 |

课文由人工粘贴，不会自动生成。粘贴框要的是 JSON，可以用这一段：

```json
{"title":"粘贴的一课","segments":[{"text":"第一段讲稿","gist":"第一段要点"},{"text":"第二段讲稿","gist":"第二段要点"},{"text":"第三段讲稿","gist":"第三段要点"},{"text":"第四段讲稿","gist":"第四段要点"},{"text":"第五段讲稿","gist":"第五段要点"}],"callOnQuestions":{"review":"前面讲了什么？","extension":"还能想到什么？"}}
```

## 停止和清理

在终端里按 Ctrl+C，看到“已停止，临时数据库已删除”就好了。

终端被直接关掉时，临时数据库的容器可能还留着。先查，有列出来的再按编号删：

```bash
docker ps --filter label=schoolforbots.isolated-admin
docker rm -f 容器编号
```
