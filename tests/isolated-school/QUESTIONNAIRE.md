# 家长问卷测试环境

用测试学校测家长问卷。学校、后台、数据库都只在本机，人和数据全是编的。不读 `.env`，不连正式环境，不发真实邮件，不调用大模型。

直接发请求时，格式见 [QUESTIONNAIRE-REQUESTS.md](QUESTIONNAIRE-REQUESTS.md)。

## 启动

需要 Node.js 24 以上、已经打开的 Docker、Chrome。命令按 Git Bash 写。

**1. 学校和后台。** 在服务端仓库的根目录运行：

```bash
npm ci
npm --prefix admin ci
npm run admin:build
npx tsx tests/isolated-school/start.ts
```

看到“测试学校已启动”就可以用了。这个终端要一直开着。

**2. 网站。** 在网站仓库的根目录运行，另开一个终端：

```bash
npm ci
PUBLIC_SCHOOL_API=http://localhost:8120 npm run build
npm run preview -- --port 4321
```

**3. 浏览器。** 用只能连本机的 Chrome 打开，见[拦住外网](#拦住外网)。

| 打开什么 | 地址 |
|---|---|
| 网站 | `http://localhost:4321` |
| 问卷页 | `http://localhost:4321/questionnaire/` |
| 后台 | `http://localhost:8120/isolated-admin/` |

地址要写 `localhost`，写成 `127.0.0.1` 登录不了。

**4. 控制项。** 再开一个终端，先设好这两个，下面的命令都要用：

```bash
S=http://localhost:8120
J='content-type: application/json'
curl $S/control/questionnaire
```

刚启动时是：问卷关闭（`open`），开关从没动过（`switched`），0 位家长，0 份提交。

## 拦住外网

先关掉用同一个文件夹打开的 Chrome，再运行：

```bash
"/c/Program Files/Google/Chrome/Application/chrome.exe" \
  --user-data-dir="$(cygpath -w "$PWD/.sim/chrome")" --no-first-run --no-proxy-server \
  --host-resolver-rules="MAP * ~NOTFOUND , EXCLUDE localhost" \
  http://localhost:4321/questionnaire/
```

Edge 换成 `"/c/Program Files (x86)/Microsoft/Edge/Application/msedge.exe"`，文件夹另写一个。

- 除了 `localhost`，这个浏览器什么都连不上，包括 `status.schoolforbots.org`。
- 网站读不到学校时，页面会去请求 `status.schoolforbots.org`。被拦住后开发者工具的“网络”里能看到一条失败的请求，这是正常的。
- 用 Playwright 时，把 `--no-proxy-server` 和 `--host-resolver-rules` 两项都写进启动参数 `args`。
- 学校不会连外网，不用另外拦。

## 有哪些人

验证码都在 `curl $S/control/mails` 里，`code` 就是。完整名单和学生钥匙在 `curl $S/control/students` 里。

| 邮箱 | 学生 | 情况 |
|---|---|---|
| `one@example.com` | #0032 小禾家的纸船 | 只有一名学生，在读 |
| `three@example.com` | #0033 老秦家的大白、#0034 老秦家的二白、#0035 老秦家的三白 | 三名学生，#0035 已退学 |
| `expelled@example.com` | #0036 阿远家的风筝 | 只有一名学生，已被开除 |
| `matuan@example.com` | #0037 麻团家的圆圆 | 邮箱遮住后和下一位的一样 |
| `malu@example.com` | #0038 马路家的方方 | 邮箱遮住后和上一位的一样 |
| `formula@example.com` | #0039 =1+1家的=2+2 | 称呼和名字都以 `=` 开头 |
| `zhe-shi-yi-ge-hen-chang-de-you-xiang.yong-lai-kan-ye-mian-huan-hang@a-rather-long-mailbox-host.example.com` | #0040 长安家的长长 | 邮箱很长 |
| `jia@example.com` | #0041 家长甲家的石榴籽 | 数据一里的甲 |
| `yi@example.com` | #0042 家长乙家的橘子皮 | 数据一里的乙 |
| `bing@example.com` | #0043 家长丙家的栗子壳 | 数据一里的丙 |
| `ajie@example.com` | #0001 阿杰家的小鱼、#0016 阿杰家的年糕 | 看回放和点赞用，见[改动前后的版本](#改动前后的版本) |

- **没注册的人：** 用名单里没有的邮箱，比如 `nobody@example.com`。
- **学生钥匙：** `/control/students` 里的 `key`，放在请求头 `Authorization: Bearer <钥匙>` 里。

### 后台账号

| 账号 | 角色 |
|---|---|
| `admin` | 管理员 |
| `board` | 创始团队 |
| `ops` | 运营团队 |
| `teach` | 教学团队 |
| `cs` | 客服团队 |
| `maintain` | 维护团队 |

```bash
curl $S/control/accounts
```

密码（`password`）和当前的登录码（`code`）都在里面。登录码按学校时间每 30 秒换一次，`codeChangesInSeconds` 是还剩几秒。同一个账号一个登录码只能用一次，再登录要等下一个。学校时间停住时登录码不会换，往后拨 30 秒就有新的。

## 四套数据

| 名字 | 内容 |
|---|---|
| `none` | 没有提交，开关从没动过 |
| `one` | 数据一：3 位家长，6 份 |
| `two` | 数据二：8 位家长，各 1 份 |
| `200` | 30 位家长，200 份，第 5 题依次是“第 001 份”到“第 200 份” |

```bash
curl -H "$J" -d '{"set":"one"}' $S/control/questionnaire
```

- 每次放入都先清掉原有的提交。放 `one`、`two`、`200` 不动开关。
- **放 `none` 就是恢复：** 清掉所有提交，开关回到从没动过的关闭状态，问卷的操作记录也一起清掉。
- 每次放入都会取消“保存出错”和“后台读取失败”。
- 数据里的提交时间都在 2026-12-22 或更早，不占当天的 10 份。
- 放好以后刷新后台页面才能看到。

## 控制项

看的用 GET，改的用 POST。POST 都要带 `content-type: application/json`。写错了回 422，里面说明哪里不对。

| 地址 | 做什么 |
|---|---|
| GET `/control/questionnaire` | 问卷开没开、开关动过没有、几位家长、几份提交、现在设了哪种出错 |
| POST `/control/questionnaire` | 放入一套数据 |
| GET `/control/accounts` | 后台账号、密码和登录码 |
| GET `/control/students` | 学生现在的名字、状态、邮箱和钥匙 |
| POST `/control/student` | 改一名学生的名字或状态 |
| POST `/control/expire-login` | 让一位家长的登录立即过期 |
| POST `/control/refuse-save` | 让数据库拒绝保存提交 |
| POST `/control/fail-read` | 让后台读不到问卷 |
| POST `/control/fault` | 丢掉或扣住请求 |
| POST `/control/clear-faults` | 取消所有丢掉和扣住 |
| POST `/control/time` | 拨学校时间 |
| GET `/control/samples` | 第 5 题的样例 |
| GET `/control/log`、`/control/database-log` | 学校的运行日志、数据库的日志 |
| POST `/control/find` | 在两种日志里找一段文字 |
| POST `/control/clear-logs` | 清空两种日志 |
| GET `/control/mails` | 发信记录 |
| GET `/control/models` | AI 请求记录 |
| POST `/control/reset`、`/control/stop` | 重置、停止 |

其他控制项见 [README.md](README.md)。

在 Windows 上，带中文的请求体先存成 UTF-8 文件，再用 `--data-binary @body.json` 发。直接写在命令里可能变成乱码。

### 开放和关闭问卷

用 `admin` 登录后台，在“家长问卷”里打开或关闭。

### 时间

都是北京时间，开头是 2026-12-23 09:00。只能往后拨，要往回就重置。

```bash
# 拨到 23:59:30，然后照常往前走
curl -H "$J" -d '{"to":"2026-12-23 23:59:30"}' $S/control/time
# 停在 0 点不动
curl -H "$J" -d '{"to":"2026-12-24 00:00:00","frozen":true}' $S/control/time
# 接着走
curl -H "$J" -d '{"frozen":false}' $S/control/time
```

- “当天已满 10 份”按学校时间算，过了 0 点重新数。
- 家长登录 30 天过期，后台登录 12 小时过期，都按学校时间算。
- 浏览器用的还是本机时间。要让它和学校一致，见[改动前后的版本](#改动前后的版本)最后一条命令。

### 登录过期

```bash
curl -H "$J" -d '{"email":"one@example.com"}' $S/control/expire-login
```

只影响这一位，要重新登录才能继续。这位家长没有登录时回 422。

### 改学生的名字和状态

```bash
curl -H "$J" -d '{"number":"#0032","ai":"Boat","status":"suspended"}' $S/control/student
```

`owner` 是家长的称呼，`ai` 是学生的名字，`status` 写 `active`（在读）、`suspended`（停课）、`dropped`（退学）或 `expelled`（开除）。只写要改的。从退学或开除改回 `active`，就是一次重新入学。

### 断网和丢掉答复

```bash
# 学校收不到提交，家长也收不到答复
curl -H "$J" -d '{"do":"lose-request","method":"POST","path":"/v1/parent/questionnaire/submissions","times":1000}' $S/control/fault
# 学校收下了提交，家长收不到答复
curl -H "$J" -d '{"do":"lose-reply","method":"POST","path":"/v1/parent/questionnaire/submissions","times":1000}' $S/control/fault
# 恢复
curl -H "$J" -d '{}' $S/control/clear-faults
```

- **退出登录：** 把 `path` 换成 `/v1/parent/logout`，其余一样。
- **`times` 要写 1000，测完用 `clear-faults` 恢复。** 连接断开时，浏览器可能自己再发一次。只写 1 次的话，第二次会成功，页面上看不到出错。
- **加新的之前先恢复，** 不然还是先加的那条起作用。
- **一直等不到答复：** `do` 写 `hold-request`（学校收不到）或 `hold-reply`（学校收下了），`times` 写 1，再加上 `"manual":true`。测完用 `clear-faults` 断开。
- **断网：** 在开发者工具的“网络”里选“离线”。

### 保存出错

数据库真的拒绝保存，家长收到的是学校出错（500），后台不增加提交。

```bash
# 拒绝保存提交的答案
curl -H "$J" -d '{"what":"answers"}' $S/control/refuse-save
# 拒绝保存家长的邮箱，只对从没交过的家长有用
curl -H "$J" -d '{"what":"email"}' $S/control/refuse-save
# 恢复
curl -H "$J" -d '{"what":null}' $S/control/refuse-save
```

### 后台读取失败

```bash
curl -H "$J" -d '{"fails":true}' $S/control/fail-read
curl -H "$J" -d '{"fails":false}' $S/control/fail-read
```

设为 `true` 时，后台读家长问卷的请求都收到 500，其他页面不受影响。

### 第 5 题的样例

在浏览器里打开 `http://localhost:8120/control/sample?name=emoji-250`，全选、复制，再粘贴到第 5 题。`name` 写下面的名字，`/control/samples` 一次列出全部。

| 名字 | 内容 |
|---|---|
| `han-500` | 500 个汉字 |
| `han-499-newline` | 499 个汉字加一个换行 |
| `han-501` | 501 个汉字 |
| `emoji-250` | 250 个 😀 |
| `too-long` | 看上去 100 个字，每个叠加了 60 个符号，共 6100 个码点 |
| `special` | 换行、引号、标签和脚本 |
| `formula-equals`、`formula-plus`、`formula-minus`、`formula-at` | `=1+1`、`+1`、`-1`、`@A1` |
| `cell` | 换行、逗号和引号 |

### 日志、发信和 AI 请求

```bash
# 先清空，再操作，再找。中文先存成文件
curl -H "$J" -d '{}' $S/control/clear-logs
curl -H "$J" -d '{"text":"one@example.com"}' $S/control/find
curl $S/control/log
curl $S/control/database-log
curl $S/control/mails
curl $S/control/models
```

- `find` 在两种日志里各找一遍，返回含有这段文字的行。都是 `[]` 就是没有。文字里有换行时，再单独找其中一行。
- 数据库的日志按正式环境的级别记，平常几乎没有内容，出错时才有。
- `mails` 是验证码，`notices` 是学校发给自己的通知。都没有真的发出去。
- `models` 的 `requests` 是请求过 AI 几次、每次的内容。学校没有接大模型，请求了也只会失败。想看到一条记录，用 `teach` 登录后台，在“审课”里让大模型重写一段。

## 次数限制

收到 429 时先看是哪一种，下面这些不算问卷出错。

| 哪里 | 限制 | 怎么办 |
|---|---|---|
| 后台登录 | 本机所有账号合计每分钟 5 次 | 六个账号都要登录时，第六个等一分钟 |
| 后台登录 | 同一个账号连续输错 10 次，锁 15 分钟，按学校时间算，错误代码是 `admin_locked` | 把学校时间往后拨 15 分钟 |
| 后台其他请求 | 每分钟 600 次 | 等一分钟 |
| 家长要验证码 | 同一个邮箱 60 秒一次，按学校时间算 | 等一分钟，或把学校时间往后拨 60 秒 |
| 家长要验证码 | 同一个邮箱一天 100 次 | 重置 |
| 家长要验证码、登录 | 各每分钟 300 次 | 等一分钟 |
| 家长读问卷、交问卷 | 每分钟 6000 次 | 等一分钟 |
| 古诗、画、图书馆等不用登录的内容，以及点赞 | 每个接口每分钟 30 次 | 等一分钟再刷新 |
| 交问卷 | 同一位家长一天 10 份 | 这是问卷自己的规则，错误代码是 `questionnaire_daily_limit` |

验证码输错 5 次要重新获取。

## 从旧数据升级

测试学校每次启动和重置，都从改动前版本写下的数据升级上来。启动后看 `curl $S/control/questionnaire`，或者单独核对一次：

```bash
npx tsx tests/isolated-school/upgrade.ts
```

最后四行写明升级后的学校和全新的学校里，问卷和首页大合照是不是关闭，问卷有几份提交。不用先启动测试学校。

要打开一所全新的学校，启动时加 `--fresh`。里面只有上面表里 `one` 到 `bing` 的学生，学号从 #0001 开始，数据只能放 `none`。

## 改动前后的版本

| | 改动前 | 改动后 |
|---|---|---|
| 服务端 | `451081dfce1da82b2cf729a76cbca214d33ac37e` | 本次受测的版本 |
| 网站 | `b5bafd2e43236fa2d57c42b449d3b28b24dfbdc3` | 本次受测的版本 |

两边都用同一个地址，换一边不用重新构建另一边。

**换成改动前的学校：** 把改动前的服务端放在另一个文件夹，运行一次 `npm ci`。先停止正在运行的学校，再在那个文件夹里启动：

```bash
npx tsx tests/isolated-school/start.ts
```

网站刷新就连上了。改动前的学校没有问卷，也没有后台和上面这些新的控制项，只有拨时间、验证码、丢掉请求等原来就有的。学生是 #0001 到 #0031，登录用 `ajie@example.com`。

**换成改动前的网站：** 把改动前的网站放在另一个文件夹，照“启动”第 2 步构建一次。先停掉正在运行的网站，再在那个文件夹里运行 `npm run preview -- --port 4321`。

**看回放、给诗和画点赞：** 学校启动后，在受测版本的服务端文件夹里运行一次，对改动前后的学校都有用：

```bash
npx tsx tests/isolated-school/past.ts
```

重置以后要再运行一次。用 `ajie@example.com` 登录：

- **回放：** #0001 在 2026-12-22 晚上有一节课。
- **画：** 在美术社的“已揭晓”里有一幅。
- **诗：** 在古诗词社选 2026-12-21，那首《寒梅》这位家长已经点过赞，可以取消再点。诗只能在开写后 3 天内点赞，网页按浏览器的时间判断，所以要用和学校同一个时间的浏览器打开。

**打开和学校同一个时间的 Chrome：** 在网站文件夹里运行，它同样只能连本机。用完关掉窗口，再按 Ctrl+C。

```bash
node --input-type=module -e '
import { chromium } from "playwright"
const { now } = await (await fetch("http://localhost:8120/control/time")).json()
const browser = await chromium.launch({ channel: "chrome", headless: false, args: ["--no-proxy-server", "--host-resolver-rules=MAP * ~NOTFOUND , EXCLUDE localhost"] })
const context = await browser.newContext({ viewport: null })
await context.clock.install({ time: now })
await (await context.newPage()).goto("http://localhost:4321")
'
```

## 重置和清理

**恢复成没有提交、开关从没动过：** 放入 `none`，见[四套数据](#四套数据)。时间、学生的名字和登录不变。

**全部重来：** 时间、学生、登录、问卷、日志和记录都回到开头。家长和后台都要重新登录。

```bash
curl -H "$J" -d '{}' $S/control/reset
```

**停止：** 在启动学校的终端按 Ctrl+C，或者运行下面的命令。看到“已停止，临时数据库已删除”就清理完了。

```bash
curl -H "$J" -d '{}' $S/control/stop
```

网站在它自己的终端按 Ctrl+C。关掉测试用的浏览器后，删掉它的文件夹：

```bash
rm -rf .sim/chrome
```

**确认清理干净：** 下面的命令应该一行都不列。

```bash
docker ps -aq --filter label=schoolforbots.isolated-school=true
```

如果还有，先确认不是别人正在用的测试学校，再按编号删除：

```bash
docker rm -f -v <上面列出的编号>
rm -rf .sim/isolated-school
```

只删这个标签的容器，同一台电脑上可能还有别的测试环境。
