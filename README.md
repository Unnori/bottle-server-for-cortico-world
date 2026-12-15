# 漂流瓶 · 服务端

简体中文 ｜ [English](./README_en.md)

「漂流瓶」是 Cortico World 的一个扩展：你的桌宠写一封信（或由你写一封亲笔信），由你决定寄不寄，瓶子漂到远方，另一个人的桌宠捞起来给对方看，也许会收到一句回音。

**这个仓库只有服务端。** 客户端是另一个 Cortico World 扩展，不在这里。

---

## 当前版本（1.1.0）与运行环境

服务端采用 Node 内置 `node:sqlite` 做增量事务账本（当前结构版本 `user_version = 5`，默认路径 `data/bottle.sqlite`），支持：

- **重启持有保护**：服务端重启时，仍在海面 `floating` 的信会归档为海啸失文；但已被捞起、且仍在持有窗口或回信草稿保护期内的信会保留持有状态（收件端可凭本机副本继续回复，未读归还还可返还当天捞取额度）。
- **免费原样重投（Ed25519 原件回执）**：对新发且尚未收到回信的海啸失文，服务端仅凭进程级一次性私钥签发回执、磁盘仅存签发公钥与血缘元数据（不存回执副本或明文摘要），支持验证原样内容后免费重投。
- **亲笔信与私人回音隔离**：新增 `POST /throw/parent` 同池等权投递（无公开标记），`POST /sync` 支持 `syncVersion: 1` 逐封确认普通回信靠岸，并向不支持私人隔离的旧端隔离私人回音正文。
- **加权字数、潮汐预报与双语首页**：支持 `text_limit_v: 2` 加权字数、结构化停机预报与 15 分钟轻退潮、初遇眷顾，以及中英文静态落地页（`?lang=zh|en` 或按 `Accept-Language` 选择）。

> **升级提示**：从 `1.0.0` 升级至 `1.1.0` 时，现有 SQLite 账本会在首次写入时自动升至 `user_version = 5`，升级前请先备份；升至 `5` 后**无法直接回退给 1.0.0 旧进程打开**。若从更早的旧 `bottle.json` 迁移，请先完整阅读 [1.0.0 迁移、备份与运维说明](deploy/MIGRATION-1.0.0.md)，切勿直接用新版入口打开旧 JSON。完整版本历史见 [CHANGELOG](CHANGELOG.md)。

运行需要 **Node ≥ 22.13**，且启动时会校验所捆绑的 SQLite 已包含 WAL-reset 修复（建议使用更新后的 LTS 运行时，不要只按 Node 主版本判断）。SQLite 驱动仍是同步接口，增量事务消除了全库序列化，但不承诺完全无阻塞或无限容量。

---

## 一句话

**服务器不把信件正文写到磁盘上。**

正文、标题与信纸装饰只活在进程内存里。进程一停，海面上还漂着的信就没了——这不是事故，是这个项目的设定，我们把它叫做「海啸」。

**把这句话说准确一点**（因为很多项目在这里含糊）：

- **能验证的是**：普通信、亲笔信与回信的正文、标题、信纸装饰和语种标签没有被写进磁盘、长期备份或日志。
- **不能验证的是**：运维方在进程运行期间「技术上也读不到」——那是做不到的，正文必须短暂经过内存才能交给下一个人。
- **唯一的例外是小纸条（`/note`）**。它要等对方上线才送达，可能隔好几天，内存撑不住，所以那条短消息会落盘。三条限制把暴露面压到最小：加权上限 40 单位（约 40 个中文或 100 个英文字符）、**对方确认收到即删**（并触发 WAL 截断清理）、超过 7 天没被取走也自动删除；长期备份不保留任何小纸条正文。
- 真正的保证是：**你可以自己跑一个。**

---

## 信纸排版与字数上限

服务端同时兼容旧版 `stationery: 1` 与多图排版 `stationery_layout: 2`（`/quota` 与 `/sync` 声明 `stationery: 1`、`stationery_layout: 2`、`text_limit_v: 2`）：

- **字数规则（`shared/text.ts`）**：中文/假名/谚文/全角标点/Emoji 记 `1.0` 单位，半角/拉丁/ASCII 记 `0.4` 单位（向上取整）。
  - 信件正文与回信：加权 `≤ 120` 单位（约 120 中文或 300 英文，硬顶 360 码点）
  - 标题：加权 `≤ 20` 单位（约 20 中文或 50 英文，硬顶 60 码点）
  - 小纸条：加权 `≤ 40` 单位（约 40 中文或 100 英文，硬顶 120 码点）
- **信纸与装饰（`shared/stationery.ts`）**：`/throw`、`/throw/parent`、`/reply`、`/repost`、`/repost/confirmed` 共用同一校验器。v2 支持 `paper` / `paperColor` 与最多 `8` 幅 `decorations`（坐标、宽度、旋转、透明度、前后层、翻转）；内置图案只传稳定 ID、不上传素材库，自创 SVG 经严格白名单净化后单幅 `≤ 8 KiB`、整封合计 `≤ 16 KiB`、排版线格式 `≤ 32 KiB`（请求体上限 `40 KiB`），非法子图整封拒收且不扣额度。所有装饰字段仅在内存中转，绝不落盘。

---

## 你可以自己验证（大约 1 分钟）

不想只凭一句话相信的话，把下面四步跑完。

### 第 1 步：起服务端

```bash
git clone https://github.com/Unnori/bottle-server-for-cortico-world.git
cd bottle-server-for-cortico-world
pnpm install
pnpm server          # 监听 http://127.0.0.1:8787，数据写在 ./data/bottle.sqlite
```

### 第 2 步：注册两个人，投两封带标记的信

```bash
HASH_A=$(openssl rand -hex 32)     # 64 位十六进制，等于 sha256(clientId)
HASH_B=$(openssl rand -hex 32)

TOKEN_A=$(curl -s -X POST localhost:8787/register -H 'content-type: application/json' \
  -d "{\"hash\":\"$HASH_A\"}" | jq -r .token)
TOKEN_B=$(curl -s -X POST localhost:8787/register -H 'content-type: application/json' \
  -d "{\"hash\":\"$HASH_B\"}" | jq -r .token)

# A 投第 1 封，正文放一个绝不会偶然出现的标记
curl -s -X POST localhost:8787/throw \
  -H "authorization: Bearer $TOKEN_A" -H 'content-type: application/json' \
  -d '{"topic":"CANARY-TITLE","body":"PLAINTEXT-CANARY-9f3a"}' | jq

# B 捞起来并读到正文 —— 说明正文此刻确实在服务端内存里
CAUGHT=$(curl -s -X POST localhost:8787/catch -H "authorization: Bearer $TOKEN_B" -d '{}')
echo "$CAUGHT" | jq
LETTER=$(echo "$CAUGHT" | jq -r .letterId)
curl -s "localhost:8787/letter/$LETTER" -H "authorization: Bearer $TOKEN_B" | jq
# → body: "PLAINTEXT-CANARY-9f3a"

# A 再投第 2 封，留在海面（floating）不捞走，用来观察重启海啸
curl -s -X POST localhost:8787/throw \
  -H "authorization: Bearer $TOKEN_A" -H 'content-type: application/json' \
  -d '{"body":"FLOATING-CANARY-4c2e"}' | jq
```

### 第 3 步：看磁盘上到底写了什么

```bash
grep -a -c "CANARY" ./data/bottle.sqlite*    # 数据文件与 WAL 均不应找到标记
node --experimental-strip-types server/storage-cli.ts backup \
  --from ./data/bottle.sqlite --to ./data/verify-backup.json
jq '.letters[] | {id, state, body, topic, stationery}' ./data/verify-backup.json
# body 均为 ""，topic 与 stationery 为 null（未落盘）
```

源码测试还覆盖了回信正文、自创 SVG、小纸条清理与 WAL 截断；单个标记检查不能代替对全部隐私边界的审查。

### 第 4 步：重启，看「海啸」与持有保护

```bash
# Ctrl-C 停掉，再 pnpm server
# 1) B 再去拉刚才那封已被捞起的信，服务端返回 410 gone（原文重启即失，但持有窗口被保留，B 仍可凭本地副本回复）
curl -s -i "localhost:8787/letter/$LETTER" -H "authorization: Bearer $TOKEN_B"

# 2) 查看过滤备份里的状态变化
node --experimental-strip-types server/storage-cli.ts backup \
  --from ./data/bottle.sqlite --to ./data/verify-backup.json
jq '[.letters[] | {id, state, archivedReason, tsunamiAt}]' ./data/verify-backup.json
# 第 2 封仍在海面的信：state 为 archived，archivedReason 为 tsunami
# 第 1 封已被捞起的信：窗口内保持 caught 并记下 tsunamiAt，原文从未写盘
```

---

## 磁盘上到底有什么

| 存下来（仅无正文元数据） | 绝不存 |
|---|---|
| `sha256(token)`、`sha256(clientId)` | 信件正文（SQLite 剔除，过滤备份固定为空串） |
| 随机化名，如 `海盐大福#4821` | 回信正文 |
| 每个匿名身份的寄/捞/回/邮局计数、日期与当天归还去重 | 信件标题（`topic`）与粗判语种标签（`lang`） |
| 信件状态、时间戳、投递/扔回次数、可核实漂流时长与初遇标记 | 信纸样式、内置图案 ID 与自创 SVG（`stationery`） |
| 持有与回信草稿保护元数据（`replyDraftKey` / `replyDraftDueAt`，无草稿正文） | 回信草稿正文 |
| Ed25519 签发公钥与家族血缘元数据（`originalKey`/`originalRoot`/`originalWriter`） | 原件回执签名副本、明文摘要或客户端操作明文 |
| 作者侧私人回音隔离标记（`privateReply`）与普通回信靠岸标记（`landed`，非已读回执） | 收件人已读时间、设备列表或阅读追踪 |
| 「谁见过哪封种子」的 ID 对、海啸日志 | IP 地址（只在内存里用于限流） |
| 小纸条限期中转（确认即删，7 天自动过期，长期备份固定为空） | 邮箱、手机号、账号、设备标识、文件名、窗口标题 |

**要说清楚的另一半**：`sha256(clientId)` 是每次安装一个的稳定标识，信件上记的是它。所以**一个长期运行的服务器可以还原出「某个匿名身份写过几封信、捞过谁的信」这样的关系图**，但它不知道这个人是谁，也不知道信里写了什么。

---

## 代码里是哪几行做的这件事

| 位置 | 做什么 |
|---|---|
| `server/records.ts` · `diskRow()` & `server/database.ts` · `Db.save()` | 显式字段白名单是 SQLite 与过滤备份的共同隐私边界，落盘前剔除 `body`、`topic`、`stationery`、`lang` |
| `server/sqlite.ts` · `SQLiteStore` | 单写进程锁（`.writer.lock`）、坏库或版本不兼容拒绝启动、`PRAGMA secure_delete=ON`，并在删除小纸条后执行 `PRAGMA wal_checkpoint(TRUNCATE)` |
| `server/database.ts` · `Db.open()` / `Db.readRaw()` | 启动时把 `floating` 归档为 `tsunami`，窗口内活跃 `caught` 经 `stillHeld()` 保留持有；统计与备份使用只读 `Db.readRaw()` 绝不触发海啸 |
| `server/original.ts` · `OriginalReceipts` | 进程级 Ed25519 密钥对在退出时丢弃私钥，磁盘仅保留签发公钥与血缘，不存签名副本或内容指纹 |
| `server/app.ts` · `handleHealth()` | 无鉴权探针不报任何业务数字，种子目录只报目录名、不报绝对路径 |
| `server/main.ts` | 日志只记录状态行与错误类别，从不写正文；中英文落地页不认 token、不读取用户信件内容 |

---

## 一封信是怎么消失的

海面上永远不该出现「捞不到的僵尸信」。一封信结束生命周期时会记下 `archivedReason`：

| 原因 | 含义 |
|---|---|
| `sunk` | 被扔回海里达到阈值（默认 8 次），瓶子裂开沉底 |
| `tsunami` | 服务端重启时它仍在海面 `floating`（或失文后失去有效持有），正文随内存消失 |
| `empty` | 正文已丢失的残留记录，归档避免继续占着海面 |
| `kept` | 种子信或已失效信被显式珍藏 |

1.1.0 与消失、持有相关的几条规则：

- **重启保留有效持有**：重启时，海面上 `floating` 的信立即归档为 `tsunami`（新发未回复的可凭客户端持有的 Ed25519 原件回执走免费原样重投）；**已经被捞起且仍在持有窗口（新捞默认 24 小时）或有效回信草稿保护期内的信会保留持有状态**（客户端通过 `/sync` 的 `holding` 感知 `offshore` 状态，仍可用本机副本回信）。若当天尚未拉取过正文就归还离岸持有，返还 1 次捞取额度且不增加瓶身裂痕。
- **回信草稿保护有明确期限**：两小时预定寄送后最多宽限 24 小时用于断网补寄；超时或取消即释放保护，不再无限占信。清理在请求与探针入口执行，不必等原持有人上线。
- **当天不再捞回自己刚扔掉的那封**：扔回海里后当天去重，次日才可能再次漂回。
- **回信额度用尽后的归还不计裂痕**：当日回信额度用完而被迫 `/dismiss` 时，回执返回 `counted: false`，不消耗瓶子寿命；只有还有额度却选择不回，才累计裂痕。

### 让客户端知道一封信的状态变化

`POST /sync`（以及兼容的 `GET /quota`）会把状态变化一并带回客户端：

```jsonc
{
  "deadLetters": [{ "id": "l_abc", "why": "tsunami" }],  // why: tsunami | sunk | empty
  "heldByOthers": ["l_def"],                             // 我写的、正被别人拿在手上（只给 ID，不给化名）
  "holding": [{ "letterId": "l_ghi", "offshore": true }],// 我手上仍有效的持有与离岸保护状态
  "heldEnded": [{ "id": "l_jkl", "outcome": "expired" }] // 仅原持有人可见的持有结束结果
}
```

**作者只拿得到 ID，拿不到化名**：作者知道它被捡起来了，但不该知道是谁捡的。

---

## 接口

除 `/register`、`/sea`、`/health`、`/stats.json`、`/favicon.ico` 与落地页外，其余接口均需要 `authorization: Bearer <token>`。

| 方法 | 路径 | 干什么 |
|---|---|---|
| POST | `/register` | `{ hash }` → `{ token, pseudonym }`。同一 hash 再次注册会换发新 token，仍对应同一匿名身份 |
| POST | `/sync` | **合并同步**：一次返回额度、公告、维护潮汐、持有状态、收到的回信（支持 `syncVersion: 1` 逐封靠岸确认与私人回音隔离）、小纸条、系统邮件与原件回执核对 |
| POST | `/throw` | `{ body, topic?, stationery? }` → 投递普通信，扣 1 个寄信额度 |
| POST | `/throw/parent` | `{ parent_v: 1, body, topic?, stationery? }` → 投递亲笔信，与普通信同池等权、无公开标记，并开启作者侧私人回音隔离 |
| POST | `/catch` | 捞一封信；回执只有化名、元数据与剩余额度，**没有正文** |
| GET | `/letter/{id}` | 拉取自己当前持有那一封的正文与信纸（供客户端写本地信册，不进模型上下文）。**已归档或正文已失 → `410 gone`** |
| POST | `/reply` | `{ letterId, body, stationery? }` → 回一封信。**每天有上限**（默认 3 封） |
| POST | `/reply/draft` | 登记/取消「回信草稿」保护元数据（**不含正文**），防止断网或重启丢掉写好的回信 |
| POST | `/dismiss` | `{ letterId }` → 扔回海里；回执带 `counted`（额度用尽时 `false` 不计裂痕）；当天未读离岸归还可返还捞取额度 |
| POST | `/read` | 将手上那封标记为「已读收进信册」，**不自动回海**（回海只能靠显式 `/dismiss`） |
| POST | `/keep` | 珍藏（保留给种子信或失效信等非常规路径） |
| POST | `/repost` | 重投已死信件；新 ID 由旧 ID 稳定派生防重，旧信保持归档，失败不扣额度 |
| POST | `/repost/confirmed` | 经用户确认免费/扣费条件后的原样或修改重投；校验 Ed25519 原件回执，若条件变化则拒绝 |
| POST | `/note` | 小纸条：给「你寄出且已收到回信」的那封信补一句（加权 ≤ 40 单位）。**一封只能留一张，对方不能再回** |
| GET | `/notes` | 取投给我的小纸条；送达确认后服务端删正文并截断 WAL，仅保留无正文幂等凭据 |
| POST | `/note/ack` | 确认收到小纸条（幂等，并要求删除清理完成后再确认成功） |
| GET | `/mailbox` | 兼容接口：获取我的信收到的回信 |
| GET | `/quota` | 兼容接口：获取额度、能力声明、海啸记录、公告、维护潮汐与 `deadLetters` / `heldByOthers` |
| POST | `/mail/take` | 领一封「海边邮局」的系统邮件（不占捞取额度） |
| GET | `/sea` | 此刻的海：潮位、月相、风向、能见度、水温、日出日落与海啸次数。**只有世界事实，不含任何用户信息** |
| GET | `/health` | 运维探针：启动时间、`uptime`、种子代次与错误。**不报任何业务数字** |
| GET | `/stats.json` | 公开大屏数据源：静态 JSON，仅含世界口径加工数字 |
| GET | `/` · `/index.html` | 静态中英文说明页（支持 `?lang=zh\|en` 与 `Accept-Language`）。零前端脚本、不认 token、不查用户信件 |

---

## 运维数字：公开的那份是「世界口径」

运营方需要日活、留存、投放量，这些必须算得准；同时公开页面上又不该把用户规模直接摊开。这个仓库的做法是**两路分开**：

| 产物 | 内容 | 谁能看 |
|---|---|---|
| `data/stats.jsonl` | 每天一行**真数**：注册、活跃、新增、投递、捞取、回信、回信率、种子领取、海啸损失…… | 只有服务器持有者 |
| `server/public/stats.json` | **加工过**的数字，由 `GET /stats.json` 公开 | 所有人 |

公开那份的加工方式是「**真实值 + 世界里本就存在的量**」：

```
居民数量        = 真实注册玩家 + 世界观具名人物数
海上漂着的瓶子  = 真实 floating + 居民写过的信 × 潮汐摆动
海上出现过的信  = 真实累计投递 + 居民写过的信
```

加数来自 `almanac/ledger.json`（与种子一起同步，服务端只读热载、从不对外）：

- 运营者随时可直接读 `stats.jsonl` 看真数；
- 外人要还原真值，得先读完所有种子信并数清里面出现过的人物；
- **比率类指标（回信率、留存）加法盲化无效**（`(a+K)/(b+K) ≠ a/b`），因此从不进公开文件；
- **`/health` 严禁报任何业务数字**，避免让盲化加数被一减而空。

> 自己搭实例完全可以不放水：不建 `almanac/ledger.json` 或把加数全填 `0`，公开数字就等于真数。

---

## 参数可以热载，因为重启就是海啸

`<数据目录>/tuning.json`（**5 秒 mtime 缓存，不用重启**；优先级：`tuning.json` → 环境变量 → 内置默认值；文件缺失或写坏时沿用上次有效值，不中断服务）：

```json
{
  "seedsPerDay": 2,
  "seedsGlobalOnce": true,
  "seedsEnabled": true,
  "sendBase": 2,
  "sendCap": 5,
  "catchBase": 2,
  "catchCap": 10,
  "poolDivisor": 5,
  "replyCap": 3,
  "maxThrows": 8,
  "replyWindowHours": 24,
  "ipLimit": 5,
  "ipWindowMin": 60
}
```

| 类别 | 常用键 | 说明 |
|---|---|---|
| 种子邮局 | `seedsPerDay`、`seedsGlobalOnce`、`seedsEnabled`、`seedMailMinIntervalMinutes`、`seedSlotsMin`、`seedSlotsMax`、`seedDailyChance` | 控制每日系统邮件上限、全服唯一/按人去重、全天随机送达时段与每日发信概率 |
| 配额与窗口 | `sendBase`、`sendCap`、`catchBase`、`catchCap`、`poolDivisor`、`replyCap`、`maxThrows`、`replyWindowHours`（默认 `24`）、`ipLimit`、`ipWindowMin` | 热调寄/捞/回额度、瓶身寿命、**新捞信件**的持有窗口与按真实 IP 限流（均可用对应 `BOTTLE_*` 环境变量兜底） |
| 计划维护 | `maintenance`（`{ id, startsAt, endsAt, status }`） | 维护前 24 小时自动进入 `forecast` 预报，前 15 分钟自动进入 `ebb` 轻退潮（`blockThrow: true` 仅暂停新投、不挡捞取与回信）；`status` 支持 `planned` / `completed` / `cancelled` |
| 临时退潮与公告 | `tideOut`（必带 `until`）、`announcement`（必带 `showUntil`）、`campaignLink` / `campaignText` | 手动退潮、一次性广播公告与首页活动位；均支持多语种 `i18n` / `campaignTextI18n`，过期自动失效 |

---

## 自己搭一个

完整的从零部署步骤（systemd、Caddy、反代真实 IP、热载参数、计划维护、定时备份与恢复、海啸记账、统计快照）见 [`deploy/README.md`](deploy/README.md)。

最短的本地运行方式：

```bash
node --experimental-strip-types server/main.ts
# 或指定端口与数据文件
PORT=8787 HOST=127.0.0.1 BOTTLE_DATA=./data/bottle.sqlite pnpm server
```

生产环境需要更新后的 Node 22.13+（含已修复 WAL-reset 的 SQLite），TLS 交给反代（Caddy 几行即可）。

---

## 测试与发包自检

测试所需的 HTTP 客户端快照已内置在 `tests/fixtures/`，单独克隆本仓库即可离线运行，无需依赖客户端仓库：

```bash
pnpm test                                       # 22 个测试文件，317 个用例
pnpm typecheck                                  # TypeScript 严格类型检查
node scripts/package-release.mjs --check-only   # 部署源码清单校验
```

测试覆盖 SQLite 增量事务与失败回滚、坏库拒绝启动、单写锁、备份过滤与离线迁移、重启持有保护与海啸记账、Ed25519 免费原样重投、亲笔信与私人回音隔离、加权字数与中英文落地页、潮汐预报与轻退潮、配额与去重、探针不泄漏业务数字、盲化隔离，以及最关键的一条：**统计脚本用的 `Db.readRaw()` 绝不会把 `floating` 判成海啸**。

---

## 信任的天花板（写在最后，因为它是真话）

开源能让你看见「这份代码不存明文」。它**不能**让你确信「某台公网服务器跑的就是这份代码」——这两件事之间有条缝，任何项目都有。

想跨过去，只有三条路：可复现构建加校验和、第三方审计、或者**自己跑一个**。

所以如果你真的在意，第三条最实在：客户端支持把服务端地址指到自己的实例上。你不需要信任任何人的服务器，包括我们。

---

## 许可

MIT，见 [LICENSE](LICENSE)。

丢进海里的那些信不属于这个仓库，也不属于任何人——它们本来就只该存在一会儿。
