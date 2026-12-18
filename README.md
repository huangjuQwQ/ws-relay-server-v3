# ws-relay-server v3.0.0

Roblox 脚本平台的 **一体化服务端**：双类型白名单验证 + 在线标记 + 指令下发。
无数据库，纯 JSON 文本文件存储，可直接部署到 **Uppcoder Spark**（免费档，Express 框架）。

> 核心原则：**UID 是身份证（不可变），ID 是外衣（可改名）**。

## 目录结构

```
.
├── index.js               # Uppcoder 平台入口薄壳（只 require('./server.js')）
├── server.js              # HTTP 服务：客户端接口 + 管理接口
├── store.js               # 数据访问层：JSON 原子写入 + 内存在线会话
├── migrate.js             # 旧 GitHub whitelist.json → data/whitelist.json
├── package.json
├── .env.example           # 环境变量示例（复制成 .env，.env 不提交）
├── .gitignore
├── whitelist.example.json # 旧格式迁移源文件的示例（真实数据不要提交）
├── data/                  # 运行时生成（不提交）：whitelist.json、commands.json
└── avatars/               # 运行时生成（不提交）：<uid>.png
```

## 环境变量表

| 变量 | 必填 | 默认 | 说明 |
| --- | --- | --- | --- |
| `ADMIN_TOKEN` | 是 | 无（未设置时用临时随机值并打警告） | 管理接口鉴权令牌，用请求头 `x-admin-token` 传；由 Uppcoder 面板注入，不要写死在代码里 |
| `APP_PORT` | 否 | 8000 | 平台注入的端口，**优先级最高**；`APP_PORT → PORT → 8000` |
| `PORT` | 否 | 8000 | 本地兜底端口 |
| `DATA_DIR` | 否 | `./data` | 白名单与指令队列目录（放平台持久磁盘） |
| `AVATAR_DIR` | 否 | `./avatars` | 头像缓存目录 |
| `RATE_LIMIT_MAX` | 否 | `0` | 单 IP 每分钟请求上限（只管 `/verify` 与 `/poll`），`0` = 关闭 |

启动日志会打印：监听端口（含来源）、`DATA_DIR`、`AVATAR_DIR`、是否检测到 `ADMIN_TOKEN`（不打印值）、限流状态。

## 本地跑一遍

```bash
npm install
cp .env.example .env          # 改掉 ADMIN_TOKEN
npm start                     # 或 node index.js
curl http://localhost:8000/status
```

## 迁移说明（migrate.js）

旧格式（GitHub 上的 `whitelist.json`）：

```json
{ "whitelist": [ { "uid": 123, "username": "A", "key": "HJ-0001", "expires": "2026-01-01 23:59:59" } ] }
```

步骤：

```bash
cp whitelist.example.json whitelist.json   # 把你的真实旧白名单放成项目根目录的 whitelist.json
npm run migrate                            # 也可单独 node migrate.js
```

规则：

- 按 `uid` 去重，`data/whitelist.json` 里已存在的记录**跳过**（幂等，可重复执行）。
- `expires` 一律按 **UTC+8** 解析；只给日期（`2026-06-01`）按当天 `23:59:59`。
- 类型判定「卡密优先」：有非空 `key`/`key_content` → `type='key'`；完全没有卡密内容 → `type='email'`、`key_content=null`。
- 同时出现 `type='email'` 与非空卡密 → 按 key 处理并打印 `[warn]`。
- 缺 `uid` 或缺 `expires` 的记录跳过并计数，最后打印：`导入成功 N 条（卡密 X / 邮箱 Y），跳过 M 条`（`Y` 只统计完全没有任何卡密内容的记录）。
- **服务端启动时会自动跑一次迁移**（幂等）；没有根目录 `whitelist.json` 时只打印一句「跳过迁移」，不报错。
- 注意：根目录的 `whitelist.json`（真实玩家数据）**不要提交**到仓库，仓库里只保留 `whitelist.example.json`。

## 客户端接口契约摘要

全部**无 token、无签名**；参数错误返回 400，其余裁决一律返回 200。

### POST /verify

```json
{ "uid": 123456, "id": "PlayerName", "serverName": "游戏名", "jobId": "服务器实例ID", "avatarUrl": "https://..." }
```

| 情况 | 命中 UID | 命中 ID | 结果 |
| --- | --- | --- | --- |
| A 完全命中且在有效期内 | 是 | 是 | 放行 |
| B 仅命中 UID（改名）且在有效期内 | 是 | 否 | 放行，记 `last_seen_id` 与 `id_history`，默认**不覆盖** `current_id` |
| C 均未命中 | 否 | 否 | 踢出 `no_whitelist` |
| D 仅命中 ID（他人冒用） | 否 | 是 | 踢出 `no_whitelist`（提示与 C **完全一致**） |
| 过期 | — | — | 踢出 `expired` |

放行（卡密长期版）：

```json
{ "allow": true, "uid": 123456, "id": "PlayerName", "type": "key", "expiresAt": 1735689600000, "key": "卡密内容", "idUpdated": false }
```

放行（邮箱当天版）：

```json
{ "allow": true, "uid": 123456, "id": "PlayerName", "type": "email", "expiresAt": 1735689600000, "key": null, "idUpdated": false }
```

踢出：

```json
{ "allow": false, "reason": "no_whitelist", "uid": 123456, "id": "PlayerName" }
```

- `expiresAt` 为毫秒时间戳；`type` 必返；`key` 在 `email` 下必须为 `null`。
- `idUpdated=true` 表示服务端记录了新名字（写进 `last_seen_id` / `id_history`）。
- **只有 UID、没有 ID 的白名单记录（例如邮箱插件/管理端加人时没填名字）**：玩家下次出现时（`/verify` 或 `/poll`）服务端会**自动把这次提交的 ID 补成主 ID**（`current_id`），补过之后不再自动改（改名仍走 `confirm-rename`）。
- 头像抓取是异步的、不阻塞响应：请求里带 `avatarUrl` 就用它；**没带时服务端会自己按 UID 去 Roblox 公开缩略图接口取**（`thumbnails.roblox.com/v1/users/avatar-headshot`，每个 uid 最多每 10 分钟查一次），所以头像不依赖脚本上报。被踢出的请求不缓存。
- 抓到的内容会做**图片魔数校验**（PNG/JPEG/GIF/WebP），非图片（例如 CDN 返回的错误页）一律不写入；
  已存在但内容不是图片的旧缓存会被删掉重下（避免一次坏抓永久坏图）。失败/体积 >5MB 静默。

### GET /poll?uid=&id=&serverName=&jobId=

- 无 token；每次请求刷新内存在线会话，**超过 15 秒没心跳自动下线**（定时任务每 5 秒清理一次）。

```json
{ "code": 200, "data": { "online": [ { "uid": 123, "id": "A" } ], "command": null } }
```

有待执行指令时：

```json
{ "code": 200, "data": { "online": [ { "uid": 123, "id": "A" } ], "command": { "cmdId": "uuid", "type": "script", "payload": "..." } } }
```

取出后**立即写 `delivered_at` 并落盘**，避免重复下发。（`data.self` 是本次心跳的回显，可忽略。）

### GET /leave?uid=

删除该 uid 的在线会话，返回 `{ "code": 200 }`。

### GET /ack?cmdId=&uid=

写 `acked_at` 并落盘，返回 `{ "code": 200 }`；**不存在的 cmdId 也返回 200**。

### GET /status（自定义健康检查；`/health` 保留同样逻辑）

```json
{ "ok": true, "time": 1735689600000 }
```

## 管理 API 速查表

所有管理接口需请求头 `x-admin-token: <ADMIN_TOKEN>`，不等返回 `401`。
响应统一为 `{ "code": 200, "data": ... }`；出错为 `{ "code": <状态码>, "error": "<业务码>" }`。

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/admin/online` | 在线玩家列表，每条含 `uid,id,server_name,job_id,last_ping,avatar_url`（`avatar_url = /avatar/<uid>`） |
| GET | `/admin/players?type=key\|email` | 白名单全部记录，含 `uid,current_id,last_seen_id,id_history,type,key_content,expires_at,created_at,updated_at`；**每条必含 `type`** |
| POST | `/admin/command` | 请求 `{ targetUid, type, payload }`，`type` ∈ `script/kick/notify`；返回 `{ cmdId }` |
| POST | `/admin/whitelist` | 请求 `{ uid, id, type, key, expiresAt }`；**有卡密优先**：`key` 非空 → 强制 `type='key'`；`key` 为空 → `type='email'`、`key_content=null`；`type='key'` 却没卡密 → `400 KEY_CONTENT_REQUIRED` |
| DELETE | `/admin/whitelist/:uid` | 删除白名单 |
| POST | `/admin/confirm-rename/:uid` | 把 `last_seen_id` 提升为 `current_id` |
| GET | `/avatar/:uid` | 静态返回 `avatars/<uid>.png`（图片直链，无 token） |
| DELETE | `/admin/avatar/:uid` | 清掉该 uid 的头像缓存（下次放行时会重新抓，缓存坏了就靠它） |

```bash
curl -H "x-admin-token: $ADMIN_TOKEN" https://<你的平台域名>/admin/online
curl -X POST -H "x-admin-token: $ADMIN_TOKEN" -H "Content-Type: application/json" \
  -d '{"uid":123456,"id":"PlayerA","key":"HJ-0001","expiresAt":1893427199000}' \
  https://<你的平台域名>/admin/whitelist
```

## 双类型白名单说明

两种类型共用同一份 `data/whitelist.json`，用 `type` 区分：

| 类型 | `type` | 卡密 `key_content` | 有效期 |
| --- | --- | --- | --- |
| 卡密长期版 | `key` | 非空字符串 | 由管理员设置 `expires_at`；未设置时默认到 2100-01-01（视为长期） |
| 邮箱验证当天有效版 | `email` | `null` | 通常为当天 23:59:59（UTC+8）；未设置时自动取当天 23:59:59 |

- **有效期判断只看 `expires_at`**，与类型无关。
- `email` 类型放行响应里 `key` 必须为 `null`。
- 管理端可用 `?type=key|email` 筛选、按标签区分显示。

## 字段冲突与优先级规则

**任何环节均以卡密优先。**

1. **类型判定优先级：`key` > `email`**
   - 任意输入源（`/admin/whitelist`、`migrate.js`、批量导入）只要提供了非空卡密内容，就强制 `type='key'`，忽略同时出现的 `type='email'` 声明，并打印 `[warn] 检测到 email 与 key 并存，按 key 处理 uid=...`。
   - 仅当完全没有卡密内容时，才判定为 `email`。
2. **字段命名边界（避免撞车）**

   | 概念 | 字段名 | 禁止混用 |
   | --- | --- | --- |
   | 白名单卡密内容 | 存储 `key_content` / 请求与响应 `key` | 不得用 `token`、`secret`、`password` |
   | 管理端鉴权凭证 | 请求头 `x-admin-token`、环境变量 `ADMIN_TOKEN` | 不得用 `key`、`cardKey` |
   | 白名单类型 | `type`，取值仅 `key` / `email` | 不与指令的 `type`（`script/kick/notify`）共用枚举 |
   | 在线会话的服务器实例 | 存储 `job_id` / 请求参数 `jobId` | 不得写成 `placeId`、`serverId` |
   | 玩家游戏内名称 | 客户端参数 `id`（对应 `current_id`）/ `last_seen_id` | 不得用 `name` 表示 UID，不得用 `username` 表示字段名 |
   | 服务端口 | `APP_PORT` → `PORT` → `8000` | 不得写死 3000 等 |

3. **存储层约束**：`type='key'` 时 `key_content` 必须非空；`type='email'` 时 `key_content` 必须为 `null`。写入前校验；读取旧数据 `type` 为空时自动补全并**回写文件**。
4. **响应输出规则**：`key` 字段在 `email` 下恒为 `null`；被纠正过类型的记录以纠正后为准。

## 文本存储方案与原子写入说明

- 不用数据库、不用 ORM，全部 JSON 文本文件；**Node 单线程同步写入 + 原子替换**（先写 `xxx.json.tmp`，再 `fs.renameSync` 覆盖目标文件），避免读到写一半的文件。
- 启动时把 `data/whitelist.json`、`data/commands.json` 读进内存；文件不存在时自动创建 `{ "whitelist": [] }` / `{ "commands": [] }`，并确保 `data/`、`avatars/` 目录存在（`fs.mkdirSync(..., { recursive: true })`）。
- 每次写操作**立即落盘**，不做延迟批量写；写失败只打印错误并保留内存数据，接口返回 500，进程不崩。
- 在线会话 `online_sessions` **只存内存（Map）**，不落盘，进程重启即清空（符合「15 秒未心跳自动下线」语义）。
- 平台持久磁盘 2GB、重启不丢，每晚自动备份 `data/` 与 `avatars/`。

## GitHub 私有仓库创建与推送步骤

```
1. 在 GitHub 新建仓库，选择 Private。
2. 本地初始化并推送：
   git init
   git add .
   git commit -m "init"
   git branch -M main
   git remote add origin https://github.com/<你的用户名>/<仓库名>.git
   git push -u origin main
3. 为 Uppcoder 生成只读 token：
   GitHub → Settings → Developer settings → Personal access tokens → Fine-grained tokens
   → Generate new token
   → Repository access：Only select repositories → 选中该私有仓库
   → Permissions：Contents = Read-only
   → 生成后复制 token（只显示一次）
4. 在 Uppcoder 的 Express 卡片中填入：
   仓库地址：https://github.com/<你的用户名>/<仓库名>
   Access Token：上一步生成的 token
```

> 仓库**公开或私有都可以**：平台填仓库地址即可；公开仓库不需要 access token，私有仓库才需要上一步那个只读 token。

> `.gitignore` 已排除 `node_modules/`、`.env`、`data/`、`avatars/`、`*.tmp`、`*.log`：
> `data/` 与 `avatars/` 由平台持久磁盘在运行时生成，`.env` 由平台面板注入。

## Uppcoder Spark 部署步骤

```
1. 注册 portal.uppcoder.com（建议 GitHub 一键登录）。
2. Stacks → Create → Blank stack → 框架选 Express → 不添加任何数据库组件。
3. 填入私有仓库地址与只读 token。
4. 环境变量面板添加 ADMIN_TOKEN=<随机长字符串>。
5. 点击 Deploy，等待约 2 分钟。
6. 部署完成后获得 https://xxxx.apps-3.websson.cloud 地址。
7. 验证：
   - GET /status 返回 { ok: true }
   - POST /verify 测试放行/踢出
   - GET /admin/online（带 x-admin-token）返回在线列表
   - GET /poll 可被 Roblox 客户端通过 HTTPS 访问
8. 客户端脚本中的 PLATFORM_URL 改为该 https 地址。
9. 免费档不能绑自定义域名，如需绑域名需升级付费档。
10. 每周手动下载 data/whitelist.json 到本地作为额外备份（平台虽有每晚备份）。
```

平台特性对照（写代码时必须遵守）：

| 特性 | 平台行为 | 代码侧应对 |
| --- | --- | --- |
| 入口查找顺序 | `index.js` → `package.json main` → `server.js` → `app.js` → `npm start` | 提供 `index.js` 薄壳，`main` / `scripts.start` 都指向它 |
| 启动命令 | 执行 `node --watch index.js` | `index.js` 直接 `require('./server.js')` |
| 端口注入 | 注入 `APP_PORT`（默认 8000） | `APP_PORT → PORT → 8000`，禁止写死 |
| 健康检查 | 平台占用 `/health` | 自定义健康检查用 `/status`，`/health` 保留但不依赖 |
| 常驻 | 免费档 always-on，不休眠 | 无需保活脚本 |
| 持久化 | 2GB 持久磁盘，每晚自动备份 `data/`、`avatars/` | 直接写本地文件即可 |
| 环境变量 | 面板注入 `ADMIN_TOKEN` | 代码不得硬编码，未注入时用临时随机值并警告 |
| 免费档限制 | 不能绑自定义域名；每天 500 CPU 秒；禁止代理/隧道 | 客户端 `PLATFORM_URL` 填平台给的 `*.websson.cloud` |
| 私有仓库 | 平台从 GitHub 拉取代码 | 仓库须私有，平台需只读 access token |

## 已知风险

- **客户端接口无 token、无签名**：任何人拿到域名即可伪造心跳（顶掉在线列表 / 制造假在线）、提前取走指令、写入 `last_seen_id`。这是与原 ws-relay-server 一致的既定取舍；如需收紧，可加共享密钥 + 签名（会改变客户端契约，本次未做）。
- `/poll` 取指令即标记 `delivered_at`，**取走后不重发**；客户端崩溃可能丢指令。
- `id` 改名逻辑默认不覆盖 `current_id`，需管理员 `confirm-rename` 才落地。
- 头像下载只做体积上限（5MB）与静默失败，不校验图片真实格式。
- 免费档每天 500 CPU 秒：`/poll` 心跳频繁时（如 5 秒一次 × 大量玩家）需留意；建议客户端轮询间隔 ≥ 5 秒。
- 内存限流默认关闭；若开启，Roblox 同机房出口 IP 可能共享，需自行调大阈值。
