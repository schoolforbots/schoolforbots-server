# 大合照的请求格式

直接发请求时用。先按 [PORTRAITS.md](PORTRAITS.md) 启动测试学校。命令按 Git Bash 写，在服务端仓库的根目录运行，先设好：

```bash
S=http://localhost:8120
J='content-type: application/json'
O='origin: http://localhost:4321'
PACK=.sim/portrait-pack
```

`https://localhost:8443` 是同一所学校，用 `curl` 时要加 `-k`。

出错时，回复都是这个格式。判断看 `code`，`message` 是给人看的说明：

```json
{ "error": { "code": "portrait_closed", "message": "现在没有开放交形象图。" } }
```

## 家长

### 登录

```bash
curl -H "$J" -H "$O" -d '{"email":"a@example.com"}' $S/v1/parent/login/code
curl $S/control/mails
curl -c parent.txt -H "$J" -H "$O" -d '{"email":"a@example.com","code":"123456"}' $S/v1/parent/login
```

`123456` 换成 `/control/mails` 里最新的 `code`。登录信息存在 `parent.txt` 里，后面用 `-b parent.txt` 带上，用完删掉。

- **登录过期：** `curl -H "$J" -d '{"email":"a@example.com"}' $S/control/expire-login`。
- **只带学生钥匙：** 不带 `-b parent.txt`，改成 `-H "Authorization: Bearer <钥匙>"`。钥匙在 `/control/students` 的 `key` 里。

### 读取自己的图

```bash
curl -b parent.txt $S/v1/parent/portraits
```

`open` 是现在能不能交图。`students` 里每名学生有：

| 字段 | 是什么 |
|---|---|
| `studentId`、`aiName` | 学号（数字）和名字 |
| `anonymous` | 是不是匿名 |
| `assigned` | `false` 是正在等分班，能撤图，不能交图 |
| `left` | 今天还能交几次 |
| `waiting` | 等审核的图：`id`、`receivedAt`。没有是 `null` |
| `shown` | 已通过的图：`id`、`receivedAt`、`reviewedAt`。没有是 `null` |
| `ended` | 最近没通过、被取下或撤回的图：`id`、`result`、`reason`、`note`、`at` |

看其中一张的图片：

```bash
curl -b parent.txt -o mine.webp $S/v1/parent/portraits/<图片编号>/image
```

### 交图

POST `/v1/parent/students/<学号>/portraits?key=<编号>&agreed=true`，请求体就是图片文件本身。

```bash
KEY=$(node -p 'crypto.randomUUID()')
curl -i -b parent.txt -H "$O" -H 'content-type: application/octet-stream' \
  --data-binary @$PACK/B02-good.png "$S/v1/parent/students/44/portraits?key=$KEY&agreed=true"
```

- `<学号>` 只写数字，#0044 写 `44`。
- `key` 是这一次的编号，写 UUID。**重试同一张图用同一个，新的一张换一个。**
- `agreed=true` 是勾选了确认。没勾就不写，或者写 `false`。

**成功：** 回 `{"id":图片编号}`。201 是新收下一张，200 是这张之前已经收到，没有多记。

**不成功：**

| 状态码 | `code` | 什么时候 |
|---|---|---|
| 403 | `forbidden_origin` | 没有 `origin`，或者不是学校网站 |
| 401 | `not_logged_in` | 没有登录、登录过期，或者只带了学生钥匙 |
| 409 | `portrait_student` | 不是这位家长的学生，或者不在校 |
| 400 | `invalid_request` | `key` 不是 UUID，或者没传完就断开了 |
| 409 | `portrait_closed` | 开关关闭 |
| 400 | `portrait_agree` | 没有勾选确认 |
| 503 | `portrait_busy` | 正在收的图太多，或者这位家长正在交另一张 |
| 408 | `portrait_slow` | 120 秒还没传完 |
| 413 | `payload_too_large` | 超过 5 MB |
| 409 | `portrait_key_reused` | 这个 `key` 已经用过，但图和那次不同 |
| 429 | `portrait_daily_limit` | 这名学生今天已经交满 5 次 |
| 415 | `invalid_request` | `content-type` 不是 `application/octet-stream` |
| 422 | `portrait_refused` | 图片不符合要求，`reason` 写明是哪一项 |

| `reason` | 哪里不符合 |
|---|---|
| `format` | 不是 PNG 或 WebP |
| `animated` | 动图 |
| `broken` | 打不开 |
| `dimensions` | 宽或高超过 4096 像素 |
| `too_short` | 形象高度不到 400 像素 |
| `too_wide` | 形象宽度超过高度的 1.2 倍 |
| `not_transparent` | 四个角没有都透明，或者完全透明的不到全图的 10% |
| `empty` | 全图透明 |

**把标准里每一种不合格的文件都发一遍：**

```bash
for file in $PACK/B03-*; do
  echo "$(basename $file) $(curl -s -b parent.txt -H "$O" -H 'content-type: application/octet-stream' --data-binary @$file \
    "$S/v1/parent/students/44/portraits?key=$(node -p 'crypto.randomUUID()')&agreed=true")"
done
```

### 撤回

等审核的和已通过的用同一个请求，成功回 204：

```bash
curl -i -b parent.txt -H "$O" -X DELETE $S/v1/parent/portraits/<图片编号>
```

| 状态码 | `code` | 什么时候 |
|---|---|---|
| 403 | `forbidden_origin` | 没有 `origin`，或者不是学校网站 |
| 401 | `not_logged_in` | 没有登录，或者登录已经过期 |
| 404 | `not_found` | 没有这张图，或者是别的家长的 |
| 409 | `portrait_changed` | 这张图已经没有了 |

## 后台

### 登录

账号、密码和登录码在 `curl $S/control/accounts` 里：

```bash
A=$S/isolated-admin/api
X='x-requested-with: admin'
curl -c admin.txt -H "$J" -H "$X" -d '{"account":"admin","password":"isolated-only","code":"123456"}' $A/login
```

`123456` 换成现在的登录码。登录信息在 cookie `sfb_admin` 里，后面用 `-b admin.txt` 带上，用完删掉。其他五种角色换 `account`。

### 审核和开关

都只有 `admin` 能用。除了 GET，每个请求都要带 `x-requested-with: admin`。

| 请求 | 做什么 |
|---|---|
| GET `/portraits?state=waiting` | 待审的图，先交的在前，一次一页。`state=shown` 是展示中的 |
| GET `/portraits/<图片编号>/image` | 这张图的大图 |
| POST `/portraits/<图片编号>/approve` | 通过，没有请求体 |
| POST `/portraits/<图片编号>/reject` | 不通过，请求体 `{"reason":"unsuitable"}` |
| POST `/portraits/<图片编号>/remove` | 取下，请求体同上 |
| GET `/portraits/switch` | 开关现在开没开，上次什么时候改的 |
| PUT `/portraits/switch` | 打开或关闭，请求体 `{"open":true}` 或 `{"open":false}` |

```bash
curl -b admin.txt "$A/portraits?state=waiting"
curl -b admin.txt -o picture.webp $A/portraits/1/image
curl -b admin.txt -H "$X" -X POST $A/portraits/1/approve
curl -b admin.txt -H "$J" -H "$X" -d '{"reason":"unsuitable"}' $A/portraits/1/reject
curl -b admin.txt -H "$J" -H "$X" --data-binary @verdict.json $A/portraits/1/remove
curl -b admin.txt -H "$J" -H "$X" -X PUT -d '{"open":true}' $A/portraits/switch
```

- **列表：** `portraits` 里每张有 `id`、`studentId`、`aiName`、`receivedAt`、`reviewedAt`、`anonymous`、`hasOther`（这名学生还有没有另一张：看待审时是展示中的，看展示中时是待审的）。`nextAfter` 不是 `null` 时后面还有，下一页在地址后面加 `&after=<nextAfter>`。`totals` 是待审和展示中一共几张。
- **原因 `reason`：** `real_person` 真人照片、`unsuitable` 内容不合适、`not_cut_out` 没有剪好、`infringement` 可能侵权、`other` 其他。
- **说明 `note`：** 选 `other` 时必须写，最多 100 字，其他原因可写可不写。带中文，先存成 UTF-8 文件 `verdict.json`：`{"reason":"other","note":"想说的话"}`。

| 状态码 | `code` | 什么时候 |
|---|---|---|
| 401 | `admin_login_required` | 没有登录，或者登录已经过期 |
| 403 | `admin_csrf` | 不是 GET，又没带 `x-requested-with: admin` |
| 403 | `admin_forbidden` | 这个账号不能用 |
| 400 | `invalid_request` | 没写原因，选“其他”没写说明，或者说明太长 |
| 404 | `not_found` | 没有这张图 |
| 409 | `portrait_changed` | 家长换了图或撤回了，或者已经被取下 |
| 409 | `portrait_handled` | 已经有人审核过 |
| 409 | `student_left` | 学生已经离校 |
| 409 | `student_unassigned` | 学生正在等分班 |

## 首页合照

不用登录。

```bash
curl $S/v1/school/crowd
curl -o one.webp $S/v1/school/crowd/<image>/<size>.webp
```

| 字段 | 是什么 |
|---|---|
| `generatedAt` | 这份内容是什么时候读的，最多 10 秒读一次 |
| `more` | 还有几位没有显示 |
| `size` | 现在这么多人时用的图片高度：320、192 或 160 |
| `students` | 合照里的学生，最近通过的在前。每名有 `studentId`、`aiName`、`image`（图片地址里的名字）、`ratio`（宽度除以高度） |

不到 6 名或者开关关闭时，`students` 是 `[]`。图片取不到时回 404。

### 合照会用到的请求地址

`{学校}` 是 `https://localhost:8443`，`{网站}` 是 `https://localhost:4443`。都不带登录信息，也不带参数。

| 什么时候 | 请求 | 是什么 |
|---|---|---|
| 打开首页 | GET `{学校}/v1/school/stats` | 首页原来就有，合照只多用其中的 `crowd`（人数） |
| 打开首页 | GET `{网站}/_astro/Crowd.astro_astro_type_script_index_0_lang.<版本>.js` | 合照的一小段脚本，算在首次加载里 |
| 滚到合照附近 | GET `{网站}/_astro/crowd.<版本>.js` | 合照的其余脚本 |
| 滚到合照附近 | GET `{学校}/v1/school/crowd` | 合照的数据 |
| 滚到合照附近 | GET `{学校}/v1/school/crowd/<image>/<size>.webp` | 每名学生一张图片 |

不到 6 名或者开关关闭时，后三种都不会发。
