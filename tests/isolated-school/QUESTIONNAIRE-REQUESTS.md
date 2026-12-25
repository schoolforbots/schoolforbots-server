# 家长问卷的请求格式

直接发请求测问卷时用。先按 [QUESTIONNAIRE.md](QUESTIONNAIRE.md) 启动测试学校。命令按 Git Bash 写，先设好：

```bash
S=http://localhost:8120
J='content-type: application/json'
O='origin: http://localhost:4321'
```

出错时，回复都是这个格式。判断看 `code`，`message` 是给人看的说明：

```json
{ "error": { "code": "questionnaire_closed", "message": "问卷现在没有开放。" } }
```

## 家长登录

| 请求 | 请求头 | 请求体 | 成功 |
|---|---|---|---|
| POST `/v1/parent/login/code` | `content-type`、`origin` | `{"email":"one@example.com"}` | 200 `{"sent":true}` |
| POST `/v1/parent/login` | `content-type`、`origin` | `{"email":"one@example.com","code":"六位验证码"}` | 200，同时设置登录用的 cookie `sfb_parent` |
| GET `/v1/parent/me` | cookie | 无 | 200，这位家长的信息，`questionnaire.open` 是问卷开没开 |
| POST `/v1/parent/logout` | `origin`、cookie | 无 | 204 |

没有登录时读 `/v1/parent/me` 回 401 `not_logged_in`，里面同样带 `questionnaire.open`。

```bash
curl -H "$J" -H "$O" -d '{"email":"one@example.com"}' $S/v1/parent/login/code
curl $S/control/mails
curl -c parent.txt -H "$J" -H "$O" -d '{"email":"one@example.com","code":"123456"}' $S/v1/parent/login
```

第三条里的 `123456` 换成 `/control/mails` 里最新的 `code`。登录信息存在 `parent.txt` 里，后面用 `-b parent.txt` 带上，用完删掉。

## 读取问卷

GET `/v1/parent/questionnaire`，带家长的 cookie。

```bash
curl -b parent.txt $S/v1/parent/questionnaire
```

问卷关闭时是 `{"open":false}`。开放时：

| 字段 | 是什么 |
|---|---|
| `open` | `true` |
| `account` | 代表这位家长的一串字符，提交时要原样带上。同一位家长始终相同 |
| `form` | 问卷的题目。`form.version` 提交时要带上 |
| `latest` | 这位家长最近一份：`version`、`submittedAt`、`answers`。没交过是 `null` |

没有登录、登录过期、只带学生钥匙，都回 401 `not_logged_in`。

## 提交

POST `/v1/parent/questionnaire/submissions`，请求头要有 `content-type`、`origin` 和家长的 cookie。

```json
{
  "account": "读取问卷时拿到的 account",
  "version": 1,
  "key": "0b8f7f0e-3c3a-4b57-9d0e-5f1f6f0f2a11",
  "answers": {
    "overall": "satisfied",
    "favorite": "lessons",
    "problems": ["connection", "model_cost"],
    "improve": "connection",
    "more": "想说的话"
  }
}
```

- `key` 是这一份的编号，要写 UUID，由发请求的一方生成。**重试同一份用同一个，新的一份换一个。** 生成一个：`node -p "crypto.randomUUID()"`。
- 没答的题，`favorite`、`improve`、`more` 写 `null`，`problems` 写 `[]`。

存成 UTF-8 文件 `submit.json` 再发：

```bash
curl -i -b parent.txt -H "$J" -H "$O" --data-binary @submit.json $S/v1/parent/questionnaire/submissions
```

| 题 | 字段 | 可以写 |
|---|---|---|
| 1，必填 | `overall` | `very_satisfied` 很满意、`satisfied` 满意、`neutral` 一般、`dissatisfied` 不太满意、`very_dissatisfied` 很不满意 |
| 2，单选 | `favorite` | `lessons` 上课、`square` 课后广场、`doudizhu` 斗地主社、`poetry` 古诗词社、`art` 美术社、`football` 足球社、`walls` 留言墙、`library` 图书馆、`unsure` 说不准 |
| 3，多选 | `problems` | `setup` 安装或报名不顺利、`connection` 连不上学校或经常掉线、`absence` 没有按时上课或参加活动、`persona` 孩子说话不像平时的样子、`model_cost` 模型花费太高、`settings` 不知道怎么设置、`other` 其他问题、`none` 没遇到过问题（不能和别的一起选） |
| 4，单选 | `improve` | `lessons` 上课的内容、`activities` 课外活动、`setup` 安装和设置、`connection` 连接的稳定、`model_cost` 模型的花费、`insight` 在网站上了解孩子的情况、`other` 其他方面、`nothing` 没有特别想改的 |
| 5，填写 | `more` | 最多 500 个字 |

**成功：** 回 `{"submittedAt":"…"}`。201 是新记了一份，200 是这一份之前已经收到，没有多记。

**不成功：** 从上往下，先碰上哪种就回哪种。

| 状态码 | `code` | 什么时候 |
|---|---|---|
| 403 | `forbidden_origin` | 没有 `origin`，或者不是学校网站 |
| 401 | `not_logged_in` | 没有登录，或者登录已经过期 |
| 400 | `invalid_request` | 请求体不是 JSON |
| 400 | `questionnaire_invalid` | 请求体缺了字段，或格式不对。没有 `question` |
| 409 | `questionnaire_account_changed` | `account` 不是现在登录的这位家长 |
| 409 | `questionnaire_key_reused` | 这个 `key` 已经交过，但答案和那次不同 |
| 409 | `questionnaire_closed` | 问卷关闭 |
| 409 | `questionnaire_outdated` | `version` 不是现在的版本 |
| 400 | `questionnaire_invalid` | 答案不符合要求，`question` 写明是哪一题 |
| 429 | `questionnaire_daily_limit` | 当天已经交满 10 份 |

次数限制的 429 是 `rate_limited`，见 QUESTIONNAIRE.md 的“次数限制”。学校保存时出错回 500。

## 后台

都在 `/isolated-admin/api` 下。除了 GET，每个请求都要带请求头 `x-requested-with: admin`。

### 登录

POST `/login`，账号、密码和登录码在 `curl $S/control/accounts` 里：

```bash
A=$S/isolated-admin/api
X='x-requested-with: admin'
curl -c admin.txt -H "$J" -H "$X" -d '{"account":"admin","password":"isolated-only","code":"123456"}' $A/login
```

`123456` 换成现在的登录码。登录信息在 cookie `sfb_admin` 里，后面用 `-b admin.txt` 带上，用完删掉。

### 问卷

| 请求 | 做什么 | 哪些账号可以用 |
|---|---|---|
| GET `/questionnaire` | 开没开、几位家长、几份提交、题目 | `admin`、`ops`、`cs` |
| GET `/questionnaire/stats?scope=latest` | 统计。`latest` 是每位家长最近一份，`all` 是所有提交，不写是 `latest` | `admin`、`ops`、`cs` |
| GET `/questionnaire/submissions` | 逐份内容，从新到旧，每次 50 份 | `admin`、`ops`、`cs` |
| GET `/questionnaire/parents/<家长编号>` | 一位家长的全部提交，从旧到新 | `admin`、`ops`、`cs` |
| POST `/questionnaire/export` | 导出，回复就是 `.xlsx` 文件 | `admin`、`ops`、`cs` |
| PUT `/questionnaire/open` | 开放或关闭，请求体 `{"open":true}` 或 `{"open":false}` | `admin` |
| POST `/questionnaire/parents/<家长编号>/reveal` | 显示完整邮箱 | `admin` |

```bash
curl -b admin.txt $A/questionnaire
curl -b admin.txt "$A/questionnaire/stats?scope=all"
curl -b admin.txt $A/questionnaire/submissions
curl -b admin.txt $A/questionnaire/parents/1
curl -b admin.txt -H "$X" -X POST -o questionnaire.xlsx $A/questionnaire/export
curl -b admin.txt -H "$J" -H "$X" -X PUT -d '{"open":true}' $A/questionnaire/open
curl -b admin.txt -H "$X" -X POST $A/questionnaire/parents/1/reveal
```

**各自的回复：**

- **`/questionnaire`：** `open`、`changedAt`（上次开关的时间，从没动过是 `null`）、`parents`、`submissions`、`form`。开放和关闭的回复也是这个。
- **`/questionnaire/stats`：** `scope`、`submissions`（算了几份），`questions` 里每题有 `answered`（几份回答了）和每个选项的 `count`。
- **`/questionnaire/submissions`：** `submissions` 里每份有 `id`、`seq`（这位家长的第几份）、`submittedAt`、`answers`（用文字写的答案，没填是 `null`）和 `parent`（`id` 是家长编号，`email` 是遮住一部分的邮箱，`students` 是名下学生）。`nextBefore` 不是 `null` 时后面还有，下一页在地址后面加 `?before=<nextBefore>`。
- **`/questionnaire/parents/<家长编号>`：** `parent` 和 `submissions`。每份多一个 `changed`，是和前一份相比变了的题，第一份是 `null`。
- **显示完整邮箱：** `{"value":"…"}`。

**不成功：**

| 状态码 | `code` | 什么时候 |
|---|---|---|
| 401 | `admin_login_required` | 没有登录，或者登录已经过期 |
| 401 | `admin_login_failed` | 密码或登录码不对，登录码用过了也算 |
| 403 | `admin_csrf` | 不是 GET，又没带 `x-requested-with: admin` |
| 403 | `admin_forbidden` | 这个账号不能用 |
| 404 | `not_found` | 没有这个家长编号 |
| 429 | `rate_limited`、`admin_locked` | 请求太频繁，或者登录输错太多次，见 QUESTIONNAIRE.md 的“次数限制” |
