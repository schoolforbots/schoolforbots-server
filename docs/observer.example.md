# 校园观察员本机模拟环境

用真实的报名服务、后台和网关，配上临时数据库和合成数据，试校园观察员的三个接口、后台撤画和关美术社。只有学校时钟、校历、谁在哪里和画是合成的。不连既有数据库，不发邮件，不调用大模型。

## 启动

需要本机 Docker 和已经下载的 `postgres:17-alpine`。要看后台页面，先运行 `npm run admin:build`。

```powershell
$env:NODE_ENV = 'test'
npm run dev:observer -- --isolated
```

- 地址是 `http://127.0.0.1:18084`，只监听本机。只接受来自 `http://127.0.0.1:4321` 和 `http://localhost:4321` 的网页。换端口用 `npm run dev:observer -- --isolated 网页端口 服务端口`。
- 环境里有 `DATABASE_URL`、`DOCKER_HOST` 或 `PG` 开头的变量，`NODE_ENV` 不是 `test`，或者没有 `--isolated`，都会拒绝启动。
- 启动时打印容器名、提交 `revision`、工作树有没有改动 `dirty`，以及地址。
- 代理后面是真实服务，所以 `/v1/live`、`/v1/parent/me` 这些接口也能用。

## 命令

命令只能在启动它的终端里输入，每行一条，每条回一行 JSON。没有任何接口接受这些命令。

| 命令 | 作用 |
| --- | --- |
| `clock 2027-01-14T23:59:50+08:00` | 把学校时钟拨到这一刻，之后照常走 |
| `advance 6000` | 往前拨多少毫秒 |
| `break 2027-01-15 2027-02-20` | 从哪天放假，哪天开学。开学日未定写 `-`。`term` 取消放假 |
| `scene …` | 安排谁在哪里，见下文。`scene quiet` 是没有人 |
| `sources ok` | 两路来源正常。还有 `class-down`、`club-down`、`down`，`frozen` 是样本停在这一刻，`aged 4500` 是样本总是 4.5 秒前的 |
| `draw 2 unrevealed telling` | 换成 2 幅合格的画（0 到 3），再加几幅不合格的 |
| `edition 60000 10000 30000` | 停止自动出新一期，马上出一期：整期 60 秒，第一幅 10 秒到期，第二幅 30 秒到期。后两个可以不写 |
| `edition auto`、`edition failed` | 恢复自动出新一期。装作制作失败 |
| `remove 1` | 通过后台接口移除第 1 幅合格的画。最先播的是第 1 幅 |
| `artclub off`、`artclub on` | 通过后台接口关闭、打开美术社 |
| `admin` | 给出后台页面的地址和这次运行的账号、密码、验证码，用来在页面上操作 |
| `hold check`、`hold wire` | 扣住 `current` 和 `frame` 的回复：`check` 是核对之后、发出前最后一次检查之前，`wire` 是服务已经放行、还没到网络上 |
| `release` | 放行所有扣住的回复 |
| `watch` | 对照上一次 `watch` 以来哪些表变了，并给出学生、消息、出勤、猜画和匿名编号的数量 |
| `log` | 取出并清空发送记录 |
| `parent` | 建一个合成的家长登录，给出 Cookie |
| `status`、`help`、`stop` | 现状、命令列表、停止并删除容器 |

用 `edition 毫秒` 固定一期以后，不会自动补出新的一期。这一期有画被撤下或到期、还有别的画可选时，首次进入一直是 `PROGRAM_PENDING`，直到输入 `edition auto`，或者再出一期。已经进入的人不受影响。

不合格的画有：`unrevealed` 没揭晓，`later` 以后才揭晓，`removed` 已移除，`misdated` 创作日对不上，`repeated` 答案和别的画重复，`telling` 答案出现在字幕里。

`scene` 后面写任意几项，每次都重新安排：

| 写法 | 意思 |
| --- | --- |
| `primary:lesson:3` | 小学部 3 人在上课。学部还有 `junior`、`senior`，自习是 `study` |
| `primary:lesson:3:doors` | 开门候课。`dismissal` 是下课收尾 |
| `talk:2` | 广场上 2 人在对话，可以写几项。只有 1 人时不算对话 |
| `square:4` | 广场上 4 人，没在对话 |
| `table:2` | 斗地主桌上占座 2 人，最多 3 人 |
| `library:1`、`art:1`、`playground:1`、`poetry:1` | 到访 |
| `ends:8000` | 8 秒后所有人散场 |

## 核对撤权

时间都是启动以来的毫秒数，来自同一个不会跳变的时钟。每次撤画或关闭美术社，不论用命令还是用后台页面，都会打印一行 `withdrawal`：`clicked` 收到请求，`committed` 写库完成，`done` 返回成功。

`log` 的每条记录有 `asked`（请求到达）、`sent`（服务放行）、`out`（发到网络），以及状态、错误码、位置，和有没有画、有没有答案。不记访问标识、期次和修订。

1. `watch`，然后在网页上或用请求看一会儿节目。
2. `hold check`，让网页续期一次。`status` 里的 `holding` 变成 1。
3. `remove 1`。约 2.3 秒后返回，再 `release`。
4. `log`。`sent` 晚于 `done` 的记录里，`drawing` 都应是 `false`，扣住的那条是 `POLICY_UNKNOWN`。
5. `watch`。只应有画、操作记录和后台登录相关的表变化。

`hold wire` 扣住的回复会在撤权之后才到网页，用来核对网页自己会不会拒绝到期的画。这时 `sent` 在 `done` 之前，`out` 在之后。

## 停止和清理

输入 `stop`，或按 Ctrl+C。确认打印 `Removed` 和容器名。异常中断时，用启动时打印的完整名字清理：

```powershell
docker rm -f observer-example-…
```

数据只在容器的内存里，删掉容器就没有了。

这里的结果只能证明本机这套组合的行为，不能代替正式环境的验收。
