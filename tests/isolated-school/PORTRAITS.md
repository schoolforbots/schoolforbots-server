# 首页大合照测试环境

用测试学校测首页大合照、家长交图和后台审核。学校、后台、数据库、网站都只在本机，人和数据全是编的，图片全由程序画出。不读 `.env`，不连正式环境，不发真实邮件，不调用大模型。

直接发请求时，格式见 [PORTRAITS-REQUESTS.md](PORTRAITS-REQUESTS.md)。

## 启动

需要 Windows 11、Node.js 24 以上、Git、已经打开的 Docker、Chrome 和 Edge。命令按 Git Bash 写。

**1. 图片包。** 在服务端仓库的根目录运行，只要做一次：

```bash
npm ci
npm --prefix admin ci
npm run admin:build
npx tsx tests/isolated-school/pictures.ts
```

大约一分钟，最后一行是图片包指纹。它应该和验收单写的一样。

**2. 网站。** 在受测的网站仓库里构建，改动前的网站放在另一个文件夹，照样做一遍：

```bash
npm ci
PUBLIC_SCHOOL_API=https://localhost:8443 npm run build
```

**3. 学校、后台和两个网站。** 回到服务端仓库的根目录，两个 `<…>` 换成上一步的文件夹：

```bash
npx tsx tests/isolated-school/start.ts --https --site-dir <受测的网站>/dist --before-dir <改动前的网站>/dist
```

看到“浏览器要加的参数”就可以用了。这个终端要一直开着。只测改动后的版本时，不写 `--before-dir`。用到的端口是 8120、8443、4443、4444 和 4449，都只有本机能连，启动前要空着。

**4. 控制项。** 再开一个终端，先设好这两个，下面的命令都要用：

```bash
S=http://localhost:8120
J='content-type: application/json'
curl $S/control/portraits
```

刚启动时是：大合照关闭（`open`），开关从没动过（`switched`），没有图。

**5. 浏览器。** 先关掉用同一个文件夹打开的 Chrome，再运行：

```bash
ARG=$(curl -s $S/control/https | node -p 'JSON.parse(require("fs").readFileSync(0)).https.browserArgs[0]')
"/c/Program Files/Google/Chrome/Application/chrome.exe" "$ARG" \
  --user-data-dir="$(cygpath -w "$PWD/.sim/chrome")" --no-first-run --no-proxy-server \
  --host-resolver-rules="MAP * ~NOTFOUND , EXCLUDE localhost , EXCLUDE 127.0.0.1" \
  https://localhost:4443/
```

- Edge 换成 `"/c/Program Files (x86)/Microsoft/Edge/Application/msedge.exe"`，文件夹另写一个，比如 `.sim/edge`。
- 不加 `$ARG` 时，浏览器会说证书有问题。证书只在本机生成，不用装进系统。它能用 14 天，换了新的要重新取一次 `$ARG`。
- 除了本机，这个浏览器什么都连不上。网站读不到校园实况时会去请求 `status.schoolforbots.org`，被拦住是正常的。
- 用 Playwright 时，把 `$ARG`、`--no-proxy-server` 和 `--host-resolver-rules` 都写进启动参数 `args`。

| 打开什么 | 地址 |
|---|---|
| 受测的网站 | `https://localhost:4443` |
| 交图页 | `https://localhost:4443/portrait/` |
| 改动前的网站 | `https://localhost:4444` |
| 后台 | `http://localhost:8120/isolated-admin/` |
| 学校接口 | `https://localhost:8443` |
| 另一个网站的测试页 | `https://localhost:4449` 和 `https://127.0.0.1:4449` |

网站和学校接口都是 HTTPS、HTTP/2，都开了压缩。实际协议在开发者工具“网络”的“协议”一列，`h2` 就是 HTTP/2。

## 有哪些人

**第一次放入数据以后才有这些人，** 见[九套数据](#九套数据)。验证码都在 `curl $S/control/mails` 里，`code` 就是。完整名单在 `curl $S/control/students` 里。

| 邮箱 | 学号 | 情况 |
|---|---|---|
| `a@example.com` | #0044、#0045 | 家长甲，两名都在读 |
| `b@example.com` | #0046 | 家长乙，一名在读 |
| `c@example.com` | #0047 到 #0050 | 家长丙，没有在校学生：等分班、排队、已退学、已被开除各一名 |
| `appendix01@example.com` 到 `appendix20@example.com` | #0051 到 #0070 | 附录的 20 名，编号就是附录里的编号 |
| `crowd001@example.com` 到 `crowd301@example.com` | #0071 到 #0371 | 填满合照的 301 名，每名一位家长 |

- **合照数据里的特别名字：** #0072 是最长的名字，10 个字。学校的名字最长就是 10 个字。#0073 是 `<b>"鱼"</b>`，#0074 带引号，#0075 是 `<img src=x`。
- 上面的学号按“启动后没有另外报名”算。先报了别的名，就以名单为准。
- 原有的学生 #0001 到 #0043 也能交图，见 [README.md](README.md#学生)。

### 后台账号

六种角色各一个：`admin`（管理员）、`board`（创始团队）、`ops`（运营团队）、`teach`（教学团队）、`cs`（客服团队）、`maintain`（维护团队）。密码和现在的登录码：

```bash
curl $S/control/accounts
```

- 登录码按学校时间每 30 秒换一次。同一个账号一个登录码只能用一次，再登录要等下一个。
- **管理员开两个窗口：** 登录后按 Ctrl+N 再开一个，不用重新登录。要两次独立的登录，就在无痕窗口里用下一个登录码再登录一次。
- 所有账号合计每分钟只能登录 5 次。

## 九套数据

| `set` | 内容 |
|---|---|
| `none` | 没有图 |
| `appendix` | 附录的 20 名学生 |
| `5`、`6`、`30`、`120`、`300`、`301` | 这么多名能展示的学生 |
| `waiting-100` | 100 张待审的图 |

```bash
# 120 名，彩色角色图
curl -H "$J" -d '{"set":"120"}' $S/control/portraits
# 300 名，纯色人形图
curl -H "$J" -d '{"set":"300","pictures":"plain"}' $S/control/portraits
# 30 名，宽度正好是高度 1.2 倍
curl -H "$J" -d '{"set":"30","pictures":"wide"}' $S/control/portraits
# 恢复：没有图，开关从没动过
curl -H "$J" -d '{"set":"none"}' $S/control/portraits
# 从没有人交过图，但开关打开，用来测交图
curl -H "$J" -d '{"set":"none","open":true}' $S/control/portraits
```

- **每次放入都先清掉所有的图，** 上面表里的学生也恢复成开头的名字、状态和不匿名。原有的 #0001 到 #0043 只清图，不恢复名字和状态。
- **开关：** 放 `none` 会恢复成从没动过，大合照的操作记录也一起清掉。放其他几套会打开。要关着就加 `"open":false`。
- **图：** `pictures` 写 `coloured`（彩色角色，不写就是它）、`plain`（纯色人形）或 `wide`（1.2 倍宽，只有 30 张）。`301` 里第 301 名和第 1 名用同一张图。
- 数据里的图都在 2026-12-21 和 22 日交出，不占当天的 5 次。编号大的后通过，301 名时不出现的是 #0071。
- 家长的登录不受影响。放好以后刷新页面才能看到。
- 每次放入都会取消“保存出错”和“后台读取失败”。

首页的合照最多晚 10 秒跟上，按学校时间算。**学校时间停住时它不会更新，** 测合照时不要冻结时间。

## 图片包

都在 `.sim/portrait-pack` 里。清单是 `manifest.json`，每张写明尺寸、形象高度和宽度（`figureHeight`、`figureWidth`）、完全透明的比例（`clearPercent`，百分数）、预期结果（`expected`、`reason`）、给哪几条用（`for`）和文件指纹（`sha256`）。

| 文件 | 内容 |
|---|---|
| `plain/` | 300 张纯色人形图，颜色在清单的 `colour` 里 |
| `coloured/` | 300 张彩色角色图，PNG 和 WebP 各一半 |
| `wide/` | 30 张形象宽度正好是高度 1.2 倍的图 |
| `B02-…` | 两张合格的图 |
| `B03-01…` 到 `B03-13…` | 每一种不合格的图，编号和标准里的一样 |
| `B04-…` | 五张刚好合格的图 |
| `B10-01.png` 到 `B10-12.png` | 12 张各不相同的小图，连着交时用 |
| `B12-…` | 带作者和拍摄地点的 PNG 和 WebP |
| `J5-halo.png` | 外面有一圈很淡的光晕 |
| `J6-turned.png`、`J6-turned.webp` | 带旋转标记，两种格式各一张 |
| `J11-250KB.png`、`J11-1MB.png` | 正好 250 KB 和 1 MB，限速时用 |

核对图片包和验收单是不是同一份，第一条应该没有输出，第二条就是图片包指纹：

```bash
(cd .sim/portrait-pack && sha256sum -c --quiet SHA256SUMS)
sha256sum .sim/portrait-pack/SHA256SUMS
```

## 控制项

看的用 GET，改的用 POST。POST 都要带 `content-type: application/json`。写错了回 422，里面说明哪里不对。

| 地址 | 做什么 |
|---|---|
| GET `/control/portraits` | 开关、每张图的状态和学校存着的文件。加 `?student=44` 只看一名学生 |
| POST `/control/portraits` | 放入一套数据 |
| GET `/control/portrait-file?id=<图片编号>&size=0` | 取出学校存着的一个文件 |
| POST `/control/clear-portraits` | 立即清理离校学生的图 |
| GET `/control/uploads` | 每次上传收到多少、平均多快、学校回了什么 |
| POST `/control/clear-uploads` | 清空上传记录 |
| GET、POST `/control/network` | 限制上传速度、断网 |
| GET `/control/https` | 各个地址和浏览器要加的参数 |
| POST `/control/student` | 改一名学生的名字、状态、是不是匿名 |
| POST `/control/refuse-save` | 让数据库拒绝保存图片 |
| POST `/control/fail-read` | 让后台读不到图片 |
| POST `/control/fault`、`/control/release`、`/control/clear-faults` | 丢掉、扣住、放行请求 |
| GET `/control/calls` | 学校收到过哪些请求 |

拨时间、登录过期、日志、发信、AI 请求这些，写法见 [QUESTIONNAIRE.md](QUESTIONNAIRE.md#控制项)。

在 Windows 上，带中文的请求体先存成 UTF-8 文件，再用 `--data-binary @body.json` 发。直接写在命令里可能变成乱码。

### 改学生

```bash
# 匿名，再取消
curl -H "$J" -d '{"number":"#0051","anonymous":true}' $S/control/student
curl -H "$J" -d '{"number":"#0051","anonymous":false}' $S/control/student
# 停课
curl -H "$J" -d '{"number":"#0051","status":"suspended"}' $S/control/student
# 改名
curl -H "$J" -d '{"number":"#0051","ai":"Boat"}' $S/control/student
```

| `status` | 是什么 |
|---|---|
| `active` | 在读 |
| `suspended` | 停课 |
| `pending` | 等分班 |
| `waitlisted` | 排队 |
| `dropped` | 已退学 |
| `expelled` | 已被开除 |

- **等分班再分好班：** 先写 `pending`，再写 `active`。原来的图还在。
- **退学后重新入学：** 先写 `dropped`，再写 `active`。这就是一次重新入学，原来的图不再算它的。

### 限制上传速度

```bash
# 每秒 6 KB，1 KB 是 1024 字节
curl -H "$J" -d '{"uploadKb":6}' $S/control/network
# 恢复
curl -H "$J" -d '{"uploadKb":null}' $S/control/network
```

- **什么时候都能改，** 正在传的图从这一刻起按新的速度走。
- 它限制的是所有页面合起来的上传。后台和控制项走另一个地址，不受影响。
- **看实际速度：** `curl $S/control/uploads`。最后一条就是最近一次。`kbPerSecond` 是图片内容从开始到收到最后一段的平均速度，`received` 是收到多少字节，`seconds` 是用了几秒，`status` 是学校回的状态码。
- `state`：`coming` 正在传，`whole` 传完了，`cut` 没传完浏览器就断开了，`refused` 没传完学校就回复了。
- 量速度时不要同时跑别的重任务，也不要在开发者工具里再选限速。

| 要测 | `uploadKb` | 图 |
|---|---|---|
| 够快 | 6 | `J11-250KB.png` |
| 很慢 | 3.5 | `J11-250KB.png` |
| 超过 120 秒 | 7 | `J11-1MB.png` |

每项开始前恢复成没有交过图、开关打开的状态：

```bash
curl -H "$J" -d '{"uploadKb":null}' $S/control/network
curl -H "$J" -d '{"set":"none","open":true}' $S/control/portraits
curl -H "$J" -d '{}' $S/control/clear-uploads
```

然后刷新交图页，选好图、勾好确认，再限速，最后点“提交”。

### 断网和收不到答复

```bash
# 断网：正在传的立即断开，新的连不上
curl -H "$J" -d '{"offline":true}' $S/control/network
curl -H "$J" -d '{"offline":false}' $S/control/network
```

**传到一半断网：** 先限速到 6，点“提交”，看到 `/control/uploads` 里 `received` 在涨，再断网。

收不到学校的答复用 `/control/fault`。交图的地址写 `/v1/parent/students/*/portraits`：

```bash
P='"method":"POST","path":"/v1/parent/students/*/portraits"'
# 学校收下了，家长收不到答复，连接断开
curl -H "$J" -d "{\"do\":\"lose-reply\",$P,\"times\":1000}" $S/control/fault
# 学校收下了，家长一直等不到答复
curl -H "$J" -d "{\"do\":\"hold-reply\",$P,\"times\":1,\"manual\":true}" $S/control/fault
# 学校没收到，连接断开
curl -H "$J" -d "{\"do\":\"lose-request\",$P,\"times\":1000}" $S/control/fault
# 学校出错，没有收下
curl -H "$J" -d "{\"do\":\"fail\",$P,\"times\":1000}" $S/control/fault
# 恢复
curl -H "$J" -d '{}' $S/control/clear-faults
```

- **`lose-reply`、`lose-request`、`fail` 的 `times` 写 1000，看到页面的提示以后再恢复。** 连接断开时，浏览器可能自己再发一次。
- **加新的之前先恢复，** 不然还是先加的那条起作用。
- **放行扣住的答复：** `curl -H "$J" -d '{}' $S/control/release`。
- **没收到答复，再试之前先审核：** 加 `lose-reply`，交图，等页面提示，恢复，在后台通过或不通过这张图，再回到家长页面点“提交”。

合照读不到和图片坏了：

```bash
# 合照的数据出错
curl -H "$J" -d '{"do":"fail","path":"/v1/school/crowd","times":1000}' $S/control/fault
# 合照的数据一直没有答复
curl -H "$J" -d '{"do":"hold-reply","path":"/v1/school/crowd","times":1000,"manual":true}' $S/control/fault
# 有一张图下载失败。<名字> 换成 /control/portraits 里这张图 addresses 的倒数第二段
curl -H "$J" -d '{"do":"fail","path":"/v1/school/crowd/<名字>/*","times":1000}' $S/control/fault
```

### 保存出错和后台读取失败

```bash
# 数据库拒绝保存新交的图，家长收到的是学校出错（500）。审核和撤回不受影响
curl -H "$J" -d '{"what":"portrait"}' $S/control/refuse-save
curl -H "$J" -d '{"what":null}' $S/control/refuse-save
# 后台读图片列表和图片时收到 500
curl -H "$J" -d '{"what":"portraits","fails":true}' $S/control/fail-read
curl -H "$J" -d '{"what":"portraits","fails":false}' $S/control/fail-read
```

### 看学校存着哪些图

```bash
curl "$S/control/portraits?student=44"
```

| 字段 | 是什么 |
|---|---|
| `status` | `waiting` 等审核、`shown` 已通过、`rejected` 没通过、`withdrawn` 家长撤回、`removed` 被取下、`replaced` 被新图换掉、`left` 学生离校后清理 |
| `files` | 学校现在存着的全部文件，和各自的大小、指纹。`size` 是 0 的是大图，其余是给合照用的小图，数字是高度。`[]` 就是一个都没有 |
| `addresses` | 合照会用的图片地址，前面加上 `https://localhost:8443`。学生匿名或开关关闭时地址还在，能不能打开要实际打开看 |
| `sentSha256` | 家长交的那个文件的指纹。那个文件本身不会留下，查不到 |
| `beforeReturn` | `true` 是学生重新入学以前的图 |

- 外层的 `stored` 是学校一共存着几个文件、多少字节。
- **24 小时删除提前执行：** 退学、开除和重新入学以前的图，用下面的命令立即清理，`cleared` 是清了几张。撤回、取下、换掉和没通过的，不用清理就应该已经没有文件。

```bash
curl -H "$J" -d '{}' $S/control/clear-portraits
```

**查附带信息：** 交 `B12-…` 的图，先确认原图里有，再取出学校存的每个文件查一遍。`id` 和 `size` 照 `/control/portraits` 里的写，合照用的地址也用同样的办法查。没有就是 0：

```bash
WORDS='isolated-school-author|isolated-school-place|Exif|GPS'
grep -aEc "$WORDS" .sim/portrait-pack/B12-author-and-place.png
curl -s "$S/control/portrait-file?id=1&size=0" | grep -aEc "$WORDS"
```

### 日志、发信和 AI 请求

先清空，再操作，再查：

```bash
curl -H "$J" -d '{}' $S/control/clear-logs
curl -H "$J" -d '{"text":"a@example.com"}' $S/control/find
curl $S/control/log
curl $S/control/database-log
curl $S/control/mails
curl $S/control/models
```

- `find` 返回两种日志里含有这段文字的行，都是 `[]` 就是没有。
- 图片内容如果进了日志，会是很长的一串。看有没有特别长的行：`curl -s $S/control/log | awk 'length > 2000'`。
- `mails` 是验证码，`notices` 是学校发给自己的通知。`models` 是请求过 AI 几次、每次的内容。
- 浏览器连了哪些地方，看开发者工具的“网络”。

### 学生能取到的内容有没有变

交图、审核、展示前后各取一次，再比较。先停住学校时间，免得时间本身带来变化；比完再接着走：

```bash
KEY=$(curl -s $S/control/students | node -p 'JSON.parse(require("fs").readFileSync(0)).students.find((s) => s.number === "#0044").key')
student() {
  for path in me me/admission me/records me/summaries me/broadcasts me/activities me/classmates me/clubs/football/results notices next-session; do
    echo "== $path"
    curl -s -H "Authorization: Bearer $KEY" $S/v1/$path
    echo
  done
}
curl -H "$J" -d '{"frozen":true}' $S/control/time
student > before.txt
# 这里交图、审核、展示，每做一步都再取一次
student > after.txt
diff before.txt after.txt && echo 没有变化
curl -H "$J" -d '{"frozen":false}' $S/control/time
```

- 依次是资料、分班、考勤、课堂小结、提醒、活动列表、同学、足球社的提醒、公告、下一节课。
- 停住时间后首页合照不会更新。要看展示后的，先让时间走 10 秒再停住，这时“正在进行”一类跟着时间走的内容不算变化。
- 用完删掉 `before.txt` 和 `after.txt`。

## 先后顺序

先打开页面，再让另一边做完，最后回来点按钮。中间不要刷新先打开的页面。

| 编号 | 先准备 | 先打开 | 另一边做 | 最后点 |
|---|---|---|---|---|
| C05 | 旧图展示中，新图等审核 | 家长的交图页 | 管理员通过新图 | 家长撤回新图 |
| C06 | 旧图展示中，新图等审核 | 家长的交图页 | 管理员通过新图 | 家长撤下旧图 |
| D05 | 旧图展示中，新图等审核 | 管理员窗口一，看着旧图 | 管理员窗口二通过新图 | 窗口一取下旧图 |
| D06 | 一张等审核 | 管理员打开这张待审图 | 家长换图，或者撤回 | 管理员通过 |
| D07 | 一张等审核 | 两个管理员窗口都打开这张图 | 窗口一通过 | 窗口二不通过 |
| D11 | 一张等审核 | 管理员打开这张待审图 | 用 `/control/student` 改成 `dropped` 或 `expelled` | 管理员通过 |

“旧图展示中，新图等审核”可以放入 `appendix`，用 `appendix06@example.com` 登录，就是 #0056。

## 从其他网站发请求

1. 在交图页登录 `a@example.com`。
2. 在同一个浏览器打开 `https://localhost:4449`，填学号，选图，依次点几个按钮。
3. 再打开 `https://127.0.0.1:4449` 做一遍。两个地址在浏览器看来，和学校的远近不同。
4. 用 `curl "$S/control/calls?path=/v1/parent/students/*/portraits"` 看学校收没收到、回了什么，用 `/control/portraits` 看有没有多出图。

页面上写“浏览器拦住了”只说明这一页看不到答复，结果以第 4 步为准。

## 时间

学校时间开头是 2026-12-23 09:00（北京时间），只能往后拨。拨的办法见 [QUESTIONNAIRE.md](QUESTIONNAIRE.md#时间)。浏览器用的还是本机时间。

**让浏览器和学校用同一个时间：** 在受测的网站文件夹里运行。要测哪一天，先拨学校时间，再运行。用完关掉窗口，按 Ctrl+C。

```bash
node --input-type=module -e '
import { chromium } from "playwright"
const read = async (name) => (await fetch("http://localhost:8120/control/" + name)).json()
const { now } = await read("time")
const { https } = await read("https")
const browser = await chromium.launch({ channel: "chrome", headless: false, args: [...https.browserArgs, "--no-proxy-server", "--host-resolver-rules=MAP * ~NOTFOUND , EXCLUDE localhost , EXCLUDE 127.0.0.1"] })
const context = await browser.newContext({ viewport: null })
await context.clock.install({ time: now })
await (await context.newPage()).goto("https://localhost:4443")
'
```

| 要测 | 学校时间 |
|---|---|
| 改名通知显示期间 | 开头的 2026-12-23 就在期间内 |
| 改名通知结束以后 | `{"to":"2027-01-21 00:05:00"}` |
| 每天次数的零点前后 | `{"to":"2026-12-23 23:59:30"}`，然后照常往前走。按真实时间等 30 秒就过零点 |

## 改动前后的版本

| | 改动前 | 改动后 |
|---|---|---|
| 服务端 | `881cf8cb4c93e380372b7e492a257bb2a50538f2` | 本次受测的版本 |
| 网站 | `8086f5510ec90c204affb23fb4982ded2911b8f0` | 本次受测的版本 |

**比较两个网站：** `https://localhost:4443` 和 `https://localhost:4444` 连的是同一所学校，数据相同。测试学校没有开校园实况，`/v1/live` 对两个网站都回 503，所以实况这一块始终是同一状态，不会下载实况的图片。

**换成改动前的学校：**

1. 把改动前的服务端放在另一个文件夹，运行一次 `npm ci`。
2. 停止正在运行的学校。
3. 在改动前的文件夹里启动：

   ```bash
   npx tsx tests/isolated-school/start.ts --site https://localhost:4443 --site https://localhost:4444
   ```

4. 在受测版本的服务端文件夹里另开一个终端，只启动 HTTPS：

   ```bash
   npx tsx tests/isolated-school/front.ts --site-dir <受测的网站>/dist --before-dir <改动前的网站>/dist
   ```

地址和浏览器参数都不变，刷新就连上了。改动前的学校没有大合照，也没有上面这些新的控制项。

**看回放、给诗和画点赞这些原有功能：** 办法见 [QUESTIONNAIRE.md](QUESTIONNAIRE.md#改动前后的版本)，里面的 `http://localhost:4321` 换成这里的网站地址。

**从旧数据升级：** 测试学校每次启动和重置，都从旧版本写下的数据升级上来。启动后看 `curl $S/control/portraits`，或者单独核对一次，不用先启动测试学校：

```bash
npx tsx tests/isolated-school/upgrade.ts
```

最后四行写明升级后的学校和全新的学校里，家长问卷和首页大合照是不是关闭、开关动没动过。要打开一所全新的学校，启动时加 `--fresh`。

## 和正式环境不同的地方

| 哪里 | 测试学校 | 正式环境 |
|---|---|---|
| 一般接口的次数限制 | 每分钟 6000 次 | 每分钟 60 次 |
| 家长要验证码、登录 | 各每分钟 300 次 | 各每分钟 5 次 |
| 离校学生的图 | 用 `/control/clear-portraits` 清理 | 每 10 分钟自动清理 |
| 学校时间 | 开头是 2026-12-23，可以拨 | 真实时间 |
| 校园实况 | 没有开，回 503 | 开着 |
| 学校接口的压缩 | 所有回复都压缩 | 只有合照的数据压缩，图片本来就是压缩过的 |

下面这些和正式环境一样，碰到时不算环境出错：

| 哪里 | 限制 |
|---|---|
| 合照的图片 | 每分钟 3000 次，够打开 10 次 300 名的合照。再多打开，超过的图片不会出现 |
| 同时交图 | 全校 4 位家长，同一位家长 1 张。超过时回 503 `portrait_busy` |
| 一次上传 | 120 秒，按真实时间算，不跟着学校时间走 |
| 同一名学生 | 一天 5 次，按学校时间算 |
| 后台登录 | 所有账号合计每分钟 5 次 |
| 后台其他请求 | 每分钟 600 次 |
| 家长要验证码 | 同一个邮箱 60 秒一次，按学校时间算，把时间往后拨 61 秒就能再要 |

## 重置和清理

**恢复成没有图、开关从没动过：** 放入 `none`。时间、登录、限速和故障不变。

**全部重来：** 时间、学生、登录、图、日志和记录都回到开头，限速、断网和故障都取消。浏览器里要重新登录。

```bash
curl -H "$J" -d '{}' $S/control/reset
```

**停止：** 在启动学校的终端按 Ctrl+C，或者运行下面的命令。看到“已停止，临时数据库已删除”就停好了。用 `front.ts` 启动的 HTTPS 在它自己的终端按 Ctrl+C。

```bash
curl -H "$J" -d '{}' $S/control/stop
```

**清理：** 关掉测试用的浏览器后，删掉浏览器文件夹、图片包和证书：

```bash
rm -rf .sim/chrome .sim/edge .sim/portrait-pack .sim/portrait-made .sim/isolated-school .sim/isolated-school-https
```

**确认清理干净：** 下面的命令应该一行都不列。

```bash
docker ps -aq --filter label=schoolforbots.isolated-school=true
```

如果还有，先确认不是别人正在用的测试学校，再按编号删除：`docker rm -f -v <编号>`。只删这个标签的容器，同一台电脑上可能还有别的测试环境。
