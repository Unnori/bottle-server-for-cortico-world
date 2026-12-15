# 部署

> **1.1.0 升级提示**：1.1.0 在首次写入时会自动将现有 `1.0.0` SQLite 账本从 `user_version = 4` 升级至 `user_version = 5`。升级前请先执行一次 `bottle-backup.sh` 备份（并建议在重启前通过 `tuning.json` 的 `maintenance` 提前发布预报与轻退潮，同时写入 `next-tsunami-reason.txt`）。账本升至 `user_version = 5` 后**不能直接回退给 1.0.0 旧版进程打开**，如需回退请按备份恢复流程处理。

**1.0.0 已完成线上实例迁移与部署验收。** 其他旧 JSON 海边升级时，先阅读 [1.0.0 迁移与恢复说明](MIGRATION-1.0.0.md)，在测试副本演练，停服后备份最终账本；不要直接用新版入口打开旧 `bottle.json`。

一台小 VPS 就够。下面的例子按 Debian/Ubuntu + systemd + Caddy 写。
路径统一用 `/srv/bottle`，你可以换，但记得同步改 unit 文件。

> 一条贯穿全过程的约束：**正文只在内存，重启即丢（我们叫它「海啸」）**。
> 所以能热载的都做成了热载，能不停机的都不要停机。

---

## 0. 一次性准备

```bash
sudo useradd --system --create-home --home-dir /srv/bottle --shell /usr/sbin/nologin bottle
sudo mkdir -p /srv/bottle/{app,data,seeds,backups}
sudo chown -R bottle:bottle /srv/bottle
```

需要 **Node 22.13+**。服务端直接跑 TypeScript 源码，靠 `--experimental-strip-types`，
不需要 tsx、不需要编译步骤。1.0.0 另要求 Node 捆绑的 SQLite 已包含 WAL-reset 修复，启动会检查；建议使用更新过的 LTS，检查方式见迁移说明。

`backups/` 必须存在；业务备份写到这里，SQLite 引擎还可能在数据目录建立侧文件，表连接仍为只读。

## 1. 放代码

```bash
sudo -u bottle git clone https://github.com/Unnori/bottle-server-for-cortico-world.git /srv/bottle/app
```

运行时只需要 `server/` 和 `shared/`。

## 2. 种子目录（可选）

只有 `seeds/*.json` 会加载，格式见 [`../seeds/README.md`](../seeds/README.md)。

建议把种子单独做成一个**私有** git 仓库：种子是给用户看的内容，提前公开等于剧透。

```bash
sudo -u bottle git clone <你的种子仓库> /srv/bottle/seeds
```

`git pull --ff-only` 要求历史是线性的——本机 push、服务器只 pull，天然满足。

## 3. 装 unit

```bash
sudo cp deploy/bottle-server.service /etc/systemd/system/
sudo cp deploy/bottle-seeds-pull.{service,timer} /etc/systemd/system/
sudo cp deploy/bottle-backup.{service,timer} /etc/systemd/system/
sudo install -o root -g root -m 755 deploy/bottle-backup.sh /usr/local/bin/

sudo systemctl daemon-reload
sudo systemctl enable --now bottle-server
sudo systemctl enable --now bottle-seeds-pull.timer     # 用了种子仓才需要
sudo systemctl enable --now bottle-backup.timer
```

## 4. 验

```bash
curl -s http://127.0.0.1:8787/health | jq
curl -s http://127.0.0.1:8787/health | jq -r .startedAt    # 记下这次启动的时刻

# 备份能跑（手动催一次）
sudo systemctl start bottle-backup.service
sudo systemctl status bottle-backup.service --no-pager
ls -lh /srv/bottle/backups/
systemctl list-timers bottle-backup.timer --no-pager
```

**种子热载的验收**（改完种子仓库之后）：

```bash
sudo systemctl start bottle-seeds-pull.service
curl -s http://127.0.0.1:8787/health | jq '.seeds | {count, generation, loadedAt, errors}'
```

- `generation` 变大 → 热载成功
- `startedAt` **没变** → 进程没重启，也就是没有海啸
- `errors` 非空 → 有文件没通过校验，被跳过，旧版本仍在用

> `/health` 不需要 token，所以它只报种子目录的**名字**，不报绝对路径。

## 5. 反代（Caddy）

服务端只讲 HTTP，TLS 交给反代：

```caddy
bottle.example.com {
    reverse_proxy 127.0.0.1:8787 {
        # 这一行不是可选项。见下面的警告。
        header_up X-Real-IP {remote_host}
    }
    log {
        output file /var/log/caddy/bottle.log
    }
}
```

> ## ⚠️ 反代 + 按 IP 限流 = 一个必须知道的坑
>
> 服务端在反代后面时，`socket.remoteAddress` **永远是 `127.0.0.1`**。
> 如果限流按它分组，`ipLimit` 就会从「每个 IP 每小时几个号」变成
> **「全服所有人加起来每小时几个号」**——群里一次发几十个人，超出的全部被挡，
> 而且客户端会把它显示成一个网络错误，看起来像服务器挂了。
>
> 所以服务端读的是反代带来的 `X-Real-IP` / `X-Forwarded-For`（见 `server/main.ts`）。
> 然后反代必须**真的把它们设对**：
>
> - `header_up X-Real-IP {remote_host}` 是**覆盖**写，客户端伪造的会被丢掉
> - Caddy 默认也会带 `X-Forwarded-For`，并且同样会丢弃客户端伪造的那一段
>
> （这两条在 Caddy v2.11.7 上实测过：故意发伪造头，上游收到的仍然只有真实来源。）
>
> **不经过反代、直接对外监听时**，`socket.remoteAddress` 就是真实 IP，无需这两个头。

`HOST=0.0.0.0` 只在有反代、或需要两台机器直连时用；本机验证留 `127.0.0.1`（默认）。

### 教程和碎碎念的静态路由

将 [reading-pages.caddy](reading-pages.caddy) 的完整配置加到已有站点的 `/style/*` 之后、兜底 `handle` 之前。静态根目录是 `/srv/bottle-www`，静态匹配使用 `/guide/*` 和 `/notes/*`，不要扩大成 `/notes*` 或将裸 `/notes` 整体交给静态页；裸 `GET /notes` 仍是现有客户端的小纸条 API。保留受口令保护的大屏、其他资源和 Node 动态首页。

浏览器漏写斜杠时，`GET/HEAD /guide` 自动跳到 `/guide/`；`GET/HEAD /notes` 仅在请求明确接受 HTML、且没有 `Authorization` 时跳到 `/notes/`，不靠 User-Agent 判断。JSON 请求、带鉴权的请求及其他方法继续走 API。使用不缓存的 302，`/notes` 的跳转还带 `Vary: Accept, Authorization`，避免页面跳转被复用到 API；查询参数保留。不能把这个条件跳转改成无条件重定向。

先用临时完整配置执行 `caddy validate --config /tmp/Caddyfile.test --adapter caddyfile`，通过后备份原文件再安装并 `caddy reload`。只重载 Caddy 不需要重启 Node，也不能替代 Node 的 CPU 修复。页面链接应包含结尾斜杠：[使用小册](https://bottle.sqnori.com/guide/)、[海边碎碎念](https://bottle.sqnori.com/notes/)。

## 6. 热载参数：`tuning.json`

**改数值不该重启。** 重启就是海啸，而海啸会把还漂在海面上的信全拍碎。

`/srv/bottle/data/tuning.json`（5 秒内生效，不用重启）：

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

| 键 | 含义 |
|---|---|
| `seedsPerDay` | 系统邮件每人每天最多几封，`0` 停发 |
| `seedsGlobalOnce` | `true` = 同一封种子全服只能被领一次；`false` = 只按人去重 |
| `seedsEnabled` | 总开关 |
| `sendBase` / `sendCap` | 今日可寄 = `min(sendCap, sendBase + 今日已回信)` |
| `catchBase` / `catchCap` / `poolDivisor` | 今日可捞 = `min(catchCap, catchBase + ⌊池/除数⌋ + 今日已寄)` |
| `replyCap` | **每天最多回几封**。回信是信永久离开海面的唯一大额出口，没闸的话海会一直很薄 |
| `maxThrows` | 同一只瓶子被扔回海里几次就裂开沉底，默认 `8` |
| `replyWindowHours` | **新捞到的信**在手上最多待几小时，默认 `24`（仅影响新捞信件，不追溯已捞信件） |
| `ipLimit` / `ipWindowMin` | 按真实客户端 IP 限流（默认每 `60` 分钟最多注册 `5` 个号） |
| `maintenance` | 结构化计划维护：`{ id, startsAt, endsAt, status }`。前 24 小时自动进入 `forecast` 预报，前 15 分钟进入 `ebb` 轻退潮（仅暂停投递、放行捞取与回信）；`status` 支持 `planned` / `completed` / `cancelled` |
| `tideOut` / `announcement` / `campaignLink` | 手动退潮（必带 `until`）、一次性广播公告（必带 `showUntil`）与落地页活动位；均支持多语种 `i18n` / `campaignTextI18n` 映射，过期自动失效 |

> 这几个配额与运维参数原本只能靠环境变量，改一次就要重启（=一次海啸）。现在全在 `tuning.json` 里，
> **调参和发布维护预报都不用付重启的代价**。
>
> 优先级：`tuning.json` → 环境变量（`BOTTLE_SEND_BASE`、`BOTTLE_REPLY_WINDOW_HOURS`、`BOTTLE_SEEDS_PER_DAY` 等）→ 内置默认值。

文件不在或写坏了 → 沿用上一次读到的值，不会把海搞挂。环境变量仅作兜底（改 unit 的 `Environment=` 仍需 `daemon-reload` + 重启，所以能放进 `tuning.json` 的一律优先放这里）。

## 7. 海啸记账：这次重启是计划内还是意外

服务端每次启动都会检查磁盘上有没有「还漂着」的信。有，就判定为一次海啸，
记下**时间 / 原因 / 丢了几封**，并通过 `/quota` 告诉客户端。

**重启前写一句原因**，两种写法都行：

```bash
# 只对下一次重启生效，读完即删
echo "上线 v0.2：加了系统邮件通道" | sudo -u bottle tee /srv/bottle/data/next-tsunami-reason.txt

# 或者走环境变量
sudo systemctl set-environment BOTTLE_TSUNAMI_REASON="上线 v0.2"
```

不写就记成 `unplanned` —— 那通常意味着崩溃、断电或 OOM，是唯一需要人事后看一眼的那一类。
没有这个字段，「计划发布」和「意外崩溃」在日志里长得一模一样。

看记录：

```bash
sudo -u bottle /usr/local/bin/node --experimental-strip-types /srv/bottle/app/server/storage-cli.ts backup \
  --from /srv/bottle/data/bottle.sqlite --to /srv/bottle/backups/inspect.json
jq .tsunami /srv/bottle/backups/inspect.json
```

## 8. 从备份恢复

备份每 8 小时一份（`:05` 跑，即 00:05 / 08:05 / 16:05），保留 30 天，每份都过了 JSON 解析校验。

```bash
# 1. 停服务（这一步必然海啸，先写好原因）
echo "从备份恢复" | sudo -u bottle tee /srv/bottle/data/next-tsunami-reason.txt
sudo systemctl stop bottle-server

# 2. 挑一份好的
ls -lh /srv/bottle/backups/

# 3. 将选定过滤备份恢复到一个不存在的新文件；先不要覆盖损坏现场
sudo -u bottle /usr/local/bin/node --experimental-strip-types /srv/bottle/app/server/storage-cli.ts migrate \
  --from /srv/bottle/backups/bottle-<时间戳>.json --to /srv/bottle/data/restored.sqlite
# 核对后在 systemd 配置中将 BOTTLE_DATA 指向 restored.sqlite，并 daemon-reload

# 4. 起来
sudo systemctl start bottle-server
curl -s http://127.0.0.1:8787/health | jq
```

**旧版问题已修复：**1.0.0 遇到损坏或不支持的库会拒绝启动，保留文件，不再按空库继续。备份仍是恢复身份、额度和历史的必要手段；正文只在内存，恢复元数据不能恢复海啸带走的原文。不要直接复制在线 SQLite，也不要手动删除其 WAL/SHM。完整检查和回退步骤见迁移说明。

## 9. 不要做的事

| 别做 | 为什么 |
|---|---|
| `systemctl restart` 来让新种子或新参数生效 | 种子和 `tuning.json` **都是热载的**；重启会海啸 |
| `rsync --delete` 同步种子 | 手滑一次服务器上就没了；git 有历史 |
| `Restart=always` | 崩了要人看一眼，而不是悄悄冲掉海里的信 |
| 把正文写进日志 | 日志只该有 id 和数量 |
| 把种子仓库设成公开 | 等于剧透 |
| 删掉 `/srv/bottle/backups` | 那是文件损坏时唯一的退路 |

### 出问题时先看这三个地方

| 症状 | 查什么 |
|---|---|
| 种子没更新 | `curl /health \| jq .seeds`：`errors` 有没有、`generation` 变没变 |
| 备份没产出 | `systemctl status bottle-backup.service`、`journalctl -t bottle-backup -n 50` |
| 参数改了没反应 | `tuning.json` 的 mtime 变了没、JSON 有没有写坏（5 秒不生效多半是写坏了） |

---

## 10. 统计快照与「世界台账」

### 每天一次快照

```bash
sudo cp deploy/bottle-stats.{service,timer} /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now bottle-stats.timer
sudo systemctl start bottle-stats.service     # 先手动跑一次看结果
sudo journalctl -t bottle-stats -n 20 --no-pager
```

> **为什么定在 23:59，而不是凌晨。**
>
> 快照记的是「当天」的计数器（`bottlesUsed` / `catchesUsed` / `mailTaken`），
> 而那些计数器是**用户下次请求时发现跨天才清零**的。所以：
>
> - **23:59 跑** → 记到的是当天几乎完整的数据
> - **00:07 跑** → 当天才刚开始，`抛人 / 抛封 / 捞人 / 捞次` 必然全是 0，攒出来的曲线是废的
> - **过了午夜再跑** → 一旦有人发请求，他身上的当日计数就被清零了
>
> `RandomizedDelaySec` **必须是 `0`**：随机后延最多 60 秒，会把 23:59 拖进午夜之后那个窗口。
> 整份快照实际耗时约 4 秒，一分钟绰绰有余。

它产出两份文件，**分开存、分开公开**：

| 文件 | 内容 | 谁看 |
|---|---|---|
| `/srv/bottle/data/stats.jsonl` | 每天一行真数（注册/活跃/投递/回信率/种子领取/海啸损失…） | 你自己 `tail -1` 看 |
| `/srv/bottle/app/server/public/stats.json` | 盲化后的数字，由 `GET /stats.json` 公开 | 大屏 |

> 这个脚本用 `Db.readRaw()` 只读打开数据文件。**千万不要把它改成 `Db.open()`**——
> 后者会把还漂着的信判定成海啸并立刻写盘，等于每天夜里自己制造一次海啸。

### 世界台账

`/srv/bottle/seeds/almanac/ledger.json`，和种子一起从 git 同步，服务端只读、热载：

```json
{ "npcCount": 0, "residentLettersTotal": 90, "islands": 0, "harbors": 0,
  "lighthouses": 0, "postmen": 0, "coastlineKm": 0, "tideLetterFactor": 0.3 }
```

- `npcCount` / `residentLettersTotal` 是**盲化的加数**：公开的「居民数量」= 真实玩家 + `npcCount`
- 全部填 0 = 完全不放水，公开数字就是真数
- 改完 `git push`，服务器 5 分钟内自动拉取

### 怎么看真数

```bash
# 今天这一行
sudo cat /srv/bottle/data/stats.jsonl | tail -1 | jq
# 最近 30 天的活跃曲线（够画大屏了）
sudo jq -s 'map({date, botsActive, botsTotal, thrownToday, repliesToday})' /srv/bottle/data/stats.jsonl
```

### 公开的两条「纯世界事实」接口

- `GET /sea`：潮汐、月相、风、能见度、水温、日出日落 + 这片海起过几次浪
- `GET /stats.json`：大屏读的那个文件（由快照生成，没有生成时返回 503）

两者都不含任何与用户有关的信息，所以可以直接公开、可以缓存、可以给搜索引擎。
