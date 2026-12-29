# 邮箱配置教程：QQ 邮箱、Gmail 与 Microsoft 365 学校邮箱

> 用途：把 QQ 邮箱、Gmail 与学校 / 公司 Microsoft 365 邮箱接入本地邮件归档工具（如 Auxia / admin-assistant 这类基于 IMAP 的客户端）的配置说明。**邮件账号配置以本教程为准**；与其它文档冲突时按本教程执行。
> 说明：本文所有账号、授权码、路径均为示例占位符，**不要把真实授权码、应用专用密码写进仓库或配置文件**。

---

## 1. 共通前提

### 1.1 凭据存放方式

- 账号信息（服务器、端口、用户名、凭据文件路径）写在配置文件的 `accounts` 数组里。
- 密码 / 授权码 / 应用专用密码**只放在单独的本地凭据文件**（如 `~/.admin-assistant/tokens/<account-id>.json`），配置文件只引用该文件路径。
- 凭据文件格式（不同工具可能字段名不同，常见为 `authCode` / `password` / `authorizationCode`；本工具均支持）：

```json
{
  "authCode": "这里填授权码或应用专用密码"
}
```

- 把 `tokens/` 目录加入 `.gitignore`，不要提交到 GitHub；放在 `~/.admin-assistant/tokens/` 下（仓库目录之外）更稳妥。

### 1.2 通用账号配置结构（admin-assistant 示例）

```json
{
  "accounts": [
    {
      "id": "account-id",
      "provider": "imap",
      "address": "you@example.com",
      "displayName": "显示名称",
      "secretRef": {
        "type": "file",
        "path": "C:\\Users\\<用户名>\\.admin-assistant\\tokens\\<account-id>.json"
      },
      "imap": {
        "host": "imap.example.com",
        "port": 993,
        "secure": true,
        "user": "you@example.com"
      },
      "sync": {
        "lookbackDays": 30,
        "batchSize": 10
      },
      "rateLimit": {
        "minIntervalMs": 300,
        "maxIntervalMs": 600,
        "maxRetries": 4
      }
    }
  ]
}
```

要点：

- `provider` 固定为 `"imap"`（Gmail 也可以用 `provider: "imap"`，配合应用专用密码，不必走 OAuth）。
- 端口 993 必须配合 `secure: true`（SSL/TLS）。
- `sync.lookbackDays` 只约束首次全量同步（以及游标失效后的回退全量），日常增量同步按游标执行。
- `rateLimit` 控制请求间隔，避免触发服务商限频；默认值可能很保守，按需调小。

---

## 2. QQ 邮箱 IMAP 配置

### 2.1 开启 IMAP 并取得授权码

1. 登录 QQ 邮箱网页版（`https://mail.qq.com`）。
2. 进入 **设置 → 账户**（部分版本在“邮箱设置 → 账户”）。
3. 找到 **POP3/IMAP/SMTP/Exchange/CardDAV/CalDAV 服务**，开启 **IMAP/SMTP 服务**。
4. 按提示完成安全验证，**生成授权码**（QQ 邮箱的授权码是一串 16 位字符）。
5. 复制授权码保存到本地凭据文件；它只显示一次，忘记需重新生成。

> 注意：IMAP 登录密码是**授权码**，不是 QQ 登录密码，也不是 QQ 邮箱独立密码。

### 2.2 服务器参数

| 项目 | 值 |
| --- | --- |
| 收件服务器（IMAP） | `imap.qq.com` |
| 端口 / 加密 | `993` / SSL/TLS |
| 发件服务器（SMTP） | `smtp.qq.com`，端口 `465`（SSL）或 `587`（STARTTLS） |
| 用户名 | 完整 QQ 邮箱地址（如 `123456789@qq.com`） |
| 密码 | 授权码（16 位） |

> 本工具只需要收件（IMAP），不发信，SMTP 参数仅供其他客户端使用参考。

### 2.3 配置示例

凭据文件 `tokens/qq-1.json`：

```json
{
  "authCode": "<QQ邮箱授权码>"
}
```

账号配置：

```json
{
  "id": "qq-1",
  "provider": "imap",
  "address": "123456789@qq.com",
  "displayName": "QQ邮箱1",
  "secretRef": {
    "type": "file",
    "path": "C:\\Users\\<用户名>\\.admin-assistant\\tokens\\qq-1.json"
  },
  "imap": {
    "host": "imap.qq.com",
    "port": 993,
    "secure": true,
    "user": "123456789@qq.com"
  },
  "rateLimit": {
    "minIntervalMs": 600,
    "maxIntervalMs": 1200,
    "maxRetries": 4
  }
}
```

### 2.4 常见坑

- **默认限速过慢**：部分 IMAP 实现在未配置 `rateLimit` 时默认请求间隔过长（1～5 分钟），首次同步会看起来“卡死”；应显式设置 `rateLimit` 为秒级。本工具 QQ 默认 1–3 秒随机，可按本教程显式设为 600–1200 毫秒、`maxRetries: 4`。
- **只扫收件箱**：IMAP 同步通常只打开 `INBOX`，其他文件夹（已发送、垃圾箱等）不会归档。
- **600ms 左右间隔**已能稳定拉取；若频繁出现 `550 frequency limited`（频率限制），适当调大 `minIntervalMs` / `maxIntervalMs`。
- **不要随意删除本地索引或游标**：删除后重新同步可能触发全量重拉所有历史邮件。

---

## 3. Gmail IMAP 配置

### 3.1 重要变化（2025 年起）

- 自 **2025 年 1 月**起，个人 Gmail 账号的网页设置中**不再提供“启用 IMAP / 停用 IMAP”开关**，IMAP 访问**始终开启**，无需操作（参考 Google 官方帮助：Add Gmail to another email client）。
- 自 **2025 年 3 月 14 日**起，Google 不再支持仅用**账号密码**的 IMAP/SMTP/POP 基本认证（Less secure apps 停用）；必须使用 **OAuth** 或 **应用专用密码**（两步验证开启后生成）。
- 因此 **找不到“启用 IMAP”按钮是正常的**，直接去生成应用专用密码即可。

### 3.2 生成应用专用密码

1. 登录 Google 账号，打开 `https://myaccount.google.com/security`，开启 **两步验证（2-Step Verification）**。
2. 打开 `https://myaccount.google.com/apppasswords`（或设置中搜索“应用专用密码”）。
3. 输入应用名称（如 `admin-assistant`），点击创建。
4. 复制生成的 **16 位应用专用密码**（空格可省略）；关闭页面后无法再次查看，需重新生成。
5. 保存到本地凭据文件。

> 若打开应用专用密码页面提示不可用，常见原因：两步验证只绑定了安全密钥、登录的是 Workspace 组织账号（由管理员控制）、或账号处于高级保护计划中。

### 3.3 服务器参数

| 项目 | 值 |
| --- | --- |
| 收件服务器（IMAP） | `imap.gmail.com` |
| 端口 / 加密 | `993` / SSL/TLS |
| 发件服务器（SMTP） | `smtp.gmail.com`，端口 `465`（SSL）或 `587`（STARTTLS） |
| 用户名 | 完整 Gmail 地址（如 `you@gmail.com`） |
| 密码 | 16 位应用专用密码（**不是** Google 账号密码） |

> 本工具只需要收件（IMAP），不发信；SMTP 参数仅供其他客户端使用参考。
> 若客户端支持“使用 Google 账号登录（OAuth）”，优先用 OAuth；仅在不支持 OAuth 的客户端上使用应用专用密码。

### 3.4 配置示例

凭据文件 `tokens/gmail-1.json`：

```json
{
  "authCode": "<16位应用专用密码，空格可省略>"
}
```

账号配置：

```json
{
  "id": "gmail-1",
  "provider": "imap",
  "address": "you@gmail.com",
  "displayName": "Gmail",
  "secretRef": {
    "type": "file",
    "path": "C:\\Users\\<用户名>\\.admin-assistant\\tokens\\gmail-1.json"
  },
  "imap": {
    "host": "imap.gmail.com",
    "port": 993,
    "secure": true,
    "user": "you@gmail.com"
  },
  "sync": {
    "lookbackDays": 30,
    "batchSize": 10
  },
  "rateLimit": {
    "minIntervalMs": 300,
    "maxIntervalMs": 600,
    "maxRetries": 4
  }
}
```

### 3.5 常见坑

- **普通 Google 密码登录会失败**：必须用应用专用密码（且在两步验证开启前提下）。
- **修改 Google 账号密码后，所有应用专用密码会被撤销**，需要重新生成。
- Gmail 的标签（如“工作”、“学校”）在 IMAP 中会表现为文件夹；系统文件夹（All Mail、Sent、Spam、Trash 等）也会列出，但只同步 INBOX 的工具不会扫描它们。
- 首次同步邮件多时，建议设置 `sync.lookbackDays` 与较小的 `batchSize`，分批完成，避免单次请求过大被服务器断开。
- 单次拉取 40～80 封较稳妥；请求无间隔或批次过大时，Gmail 可能直接中断连接（表现为 `IMAP 请求失败`）。

---

## 4. 学校 / 公司邮箱：Microsoft 365（OAuth2 + IMAP XOAUTH2）

学校 / 公司邮箱（例如 `etud.univ-xx.fr`）通常托管在 Microsoft 365（Exchange Online）。它与 QQ / Gmail 的**根本区别**是：IMAP 服务器已关闭密码登录，只能用 OAuth2 换取访问令牌，再以 XOAUTH2 方式登录 IMAP。

### 4.1 为什么普通密码和 `provider: "imap"` 都不行

- IMAP 服务器对未登录连接的响应包含 `AUTH=XOAUTH2` 与 `LOGINDISABLED`（基础认证已全面关闭，账号密码、应用密码都登不上），`provider: "imap"` 的 `authCode` 密码登录会被直接拒绝。
- 旧的 `provider: "outlook"` 走 Microsoft Graph（`Mail.Read` / `User.Read`）；而 Thunderbird 等邮件客户端的公共应用身份只声明 IMAP / POP / SMTP 委派权限，拿它去要 Graph 权限会被拒绝。
- 因此要用专门的 `provider: "m365"`：**IMAP `outlook.office365.com:993`（TLS）+ XOAUTH2**，不需要注册应用、不需要 `secretRef`，令牌由 OAuth 登录生成。

### 4.2 前置条件

- 使用支持 `m365` 的 `admin-assistant`（含 `mail_auth` 工具与 `--auth` 授权入口）。不支持 `m365`、没有 `mail_auth` 的旧版需要先更新：
  1. 到源码仓库 `git pull`，执行 `npm install`（可选）与 `npm run build`，重新生成 `dist/admin-assistant.exe` 和 `dist/memory-mcp.exe`；两个产物要一起替换（只换一个可能导致另一个 server 启动失败）。
  2. 覆盖安装到固定目录（如 `D:\tools\admin-assistant\`）。若旧 exe 正在被宿主的 MCP 进程占用，先关闭宿主或把旧文件改名（如 `admin-assistant.exe.bak`）再复制新文件。
  3. 重启宿主或重载 MCP，让新进程生效。配置文件（`~/.admin-assistant/config.json`）支持热加载，但**替换可执行文件必须重启宿主**。
- Thunderbird 里已能正常登录该学校邮箱的，可直接参考它的服务器设置（通常是 `outlook.office365.com:993`、SSL、OAuth2），不需要在别处另找参数。

### 4.3 配置示例

在 `~/.admin-assistant/config.json` 的 `accounts` 数组里新增账号，最小配置只需 `id`、`provider`、`address`（`address` 必填，作为 IMAP 登录名）；**不需要 `secretRef`**：

```json
{
  "id": "school-mail",
  "provider": "m365",
  "address": "<学号>@etud.univ-xx.fr",
  "displayName": "学校邮箱",
  "sync": {
    "lookbackDays": 105
  }
}
```

默认值与可覆盖项（按需添加，不写即用默认）：

```jsonc
{
  "id": "school-mail",
  "provider": "m365",
  "address": "<学号>@etud.univ-xx.fr",
  "oauth": {
    "clientId": "9e5f94bc-e8a4-4e73-b8be-63364c29d753", // 默认借用 Thunderbird 公共客户端身份
    "authority": "https://login.microsoftonline.com/common",
    "scopes": ["https://outlook.office.com/IMAP.AccessAsUser.All", "offline_access"], // 最小权限，不含 Graph / SMTP.Send
    "redirectHost": "127.0.0.1", // 回环备用用；默认回调为 http://127.0.0.1:<port>
    "redirectPort": 0 // 0 = 随机端口
  },
  "imap": {
    "host": "outlook.office365.com",
    "port": 993,
    "secure": true,
    "user": "<学号>@etud.univ-xx.fr"
  }
}
```

要点：

- `oauth.clientId` 默认使用 Thunderbird 公共客户端 ID，同意页显示的应用名是“Thunderbird”而不是本工具，这属于正常现象（借用公共客户端身份，非正规做法，对方更改应用身份后可能失效）。
- 网络需要代理时，在顶层或账号级配置 `proxy`（如 `http://127.0.0.1:7890`）；IMAP 连接与微软登录、令牌请求都会走代理。带用户名密码的代理地址会被拒绝。
- 首次归档（`mode: "archive"`）受 `sync.lookbackDays` / `mail_sync` 的 `since` 限制；`mode: "search"` 只检索元数据、不落盘且不受此窗口约束；日常增量归档不受窗口限制。

### 4.4 授权：设备码（主）与回环（备）

授权必须由真人在浏览器完成，工具与脚本不会自动代登。两种方式选一：

**方式 A：设备码（默认，推荐）**

- 命令行（新版 exe 直接可用，不依赖宿主）：
  ```text
  D:\tools\admin-assistant\admin-assistant.exe --auth school-mail
  ```
  终端会打印微软返回的 `verification_uri`（通常为 `https://microsoft.com/devicelogin`）与一次性验证码（如 `XXXX-XXXX`，约 15 分钟内有效），并持续轮询等待登录。
- 或在宿主里调用 MCP 工具 `mail_auth`：`action: "start"`、`account: "school-mail"`，返回 `user_code`、`verification_uri`、`expires_on`；浏览器登录后再调用 `mail_auth`（`action: "poll"`），直到 `status: "authorized"`。

**方式 B：回环（设备码被租户策略拦下时的备用）**

```text
D:\tools\admin-assistant\admin-assistant.exe --auth school-mail --loopback
```

或 `mail_auth` 传 `method: "loopback"`（`action: "start"` 返回 `auth_url`，不自动打开浏览器）。本机会启动监听 `oauth.redirectHost`（默认 `127.0.0.1`）与 `oauth.redirectPort`（默认随机）的 HTTP 服务接回调，回调地址形如 `http://127.0.0.1:<端口>`（无尾部斜杠）。Thunderbird 注册的回调正是 `http://127.0.0.1:<随机端口>`，若提示回调不匹配（`redirect_mismatch` / `AADSTS50011`）则改回设备码或联系管理员。

**用户操作步骤（设备码）**

1. 打开浏览器访问终端 / 工具给出的 `verification_uri`（通常为 `https://microsoft.com/devicelogin`）。
2. 输入终端 / 工具给出的 `user_code`。
3. 用学校邮箱账号登录（可能要求 MFA / 双因素），在同意页确认权限后完成。
4. 终端出现“授权完成，token 已保存到：……”即成功；工具侧 `mail_auth` 返回 `authorized` 即成功。

**令牌与安全**

- 令牌只保存在 `~/.admin-assistant/tokens/<account-id>.json`（MSAL 缓存格式，0600 权限），不会出现在工具返回值、日志或终端明文里。
- 不要把这个文件提交到 Git 或分享给他人；它等同于该邮箱的登录态。
- 令牌静默续期，约 90 天有效期、每次使用自动换新，只要 90 天内用过就不必重新登录；续期失败会在 `status` 里显式报 `refresh_failed`，需要重新跑一次授权。

**常见授权状态与处理**

| 状态 / 报错 | 含义 | 处理 |
| --- | --- | --- |
| `pending` | 尚未在浏览器完成登录 | 完成登录后继续 `poll` |
| `authorized` | 授权完成，令牌已保存 | 默认调用 `mail_sync` 只检索元数据；如需归档，显式调用 `mail_sync({ "mode": "archive" })` 并先确认全局归档目录 |
| `expired` | 验证码已过期（约 15 分钟） | 重新执行 `--auth` 或 `mail_auth action=start` 拿新码 |
| `declined` | 用户取消或管理员拒绝 | 需要时重新发起授权 |
| `consent_required` | 需要用户同意权限（`AADSTS65001`） | 重新发起并在同意页同意；仍不行联系管理员 |
| `admin_consent_required` | 需要学校 IT 管理员批准（`AADSTS90094`） | 联系学校 IT 在 Entra ID 批准应用与权限后重试 |
| `blocked_by_policy` | 条件访问 / 应用审批策略阻断（`AADSTS53003` / `AADSTS53002`） | 设备码改用 `--loopback`；仍被拦联系管理员 |
| `mfa_required` | 需要在浏览器完成多因素认证（`AADSTS50076`） | 在浏览器完成 MFA 后重新授权 |
| `public_client_blocked` | 租户禁用设备码流程（`AADSTS7000218`） | 改用 `--loopback`；或自建应用后配置 `oauth.clientId` |
| `redirect_mismatch` | 回调地址不匹配（`AADSTS50011`） | 改用设备码，或把 `oauth.redirectHost` 设为应用注册的回调主机 |
| `network_error` | 连不上微软登录服务 | 检查网络 / 配置 `proxy` 后重新发起 |
| `failed` | 其它错误（消息已脱敏） | 重新发起；仍失败检查网络与代理，并查看 `~/.admin-assistant/audit.log` |

### 4.5 同步与验证

1. 授权完成后调用 `mail_sync`（MCP 工具，或经新版 exe 的服务入口）：默认 `mode: "search"` 只向邮箱查询元数据（不下载、不落盘），可用来确认账号连通与查看待归档邮件。**归档必须显式传 `mode: "archive"`**，且需要已配置 `mailArchiveRoot` 或本次传 `archiveDir`（全局绝对路径，支持 `~` 前缀展开）；两者都没有时工具返回 `need_archive_dir`，请先向用户询问归档目录，不要自行猜测。首次归档建议带时间窗口，避免一次拉全部历史：
   - MCP（归档）：`mail_sync({ "mode": "archive", "account": "school-mail", "since": "2026-09-11" })`；首次也可传 `"archiveDir": "D:/MailArchive"`，校验通过后会在开始归档前写回 `~/.admin-assistant/config.json` 的 `mailArchiveRoot` 并沿用
   - 也可在账号配置中写 `sync.lookbackDays` 作为默认窗口。
2. `mode: "archive"` 每次调用有**时间 / 封数预算**（默认单次约 20 秒、每账号最多 200 封），返回 `processed`、`remaining`、`hasMore`；`mode: "search"` 无进度状态、即时返回。未完成时进度会被保留并显示为“未完成同步”，**续传只在 `mode: "archive"` 下发生，且需用户明确要求后才可继续，不做后台自动续传**。
3. 归档结果（`mode: "archive"`）：`<mailArchiveRoot>/mail/<account-id>/YYYY-MM/<msgid>.md` 为邮件正文与附件链接，附件单独落在同名 `att/` 目录；`<mailArchiveRoot>/mail/index.db` 为 SQLite FTS5 全文索引（注意 `mail/` 这一层）。例如：
   - 正文：`<mailArchiveRoot>\mail\school-mail\2026-10\<message-id>.md`
   - 检索：`mail_list({ "account": "school-mail" })` 或 `mail_search({ "query": "...", "account": "school-mail" })`
   - 未配置 `mailArchiveRoot` 时，旧的项目内 `<inboxProjectRoot>/resources/文档汇总/mail/` 仅供只读工具回退，归档会被拒绝，旧归档不会自动迁移。
4. 只同步收件箱 `INBOX`，不会拉已发送、垃圾箱、草稿等文件夹。
5. 验证令牌健康：调用 `status()`，该账号应显示 `provider: "m365"`、`tokenHealth: "ok"`、`mailRoot` 与 `mailRootSource`（`config` / `legacy`）；归档停在半路会提示“有未完成的同步，请再次显式以 `mode: "archive"` 调用 `mail_sync` 继续”。

### 4.6 常见坑

- **用密码登不上是预期行为**：`LOGINDISABLED`，不是密码错。不要尝试把学校密码写进 `tokens/*.json` 或 `secretRef`。
- **不要拿 Thunderbird 的 clientId 去走 `provider: "outlook"` / Graph**：权限范围不匹配，会被拒；学校邮箱只用 `provider: "m365"`。
- **exe 升级后忘了重启宿主**：配置可以热加载，但运行中的旧 MCP 进程仍是旧代码；必须重载或重启宿主，否则看不到 `mail_auth` 和 `m365`。
- **升级时只替换了一个 exe**：两个可执行文件（`admin-assistant.exe`、`memory-mcp.exe`）要一起替换。
- **删除 `mail/index.db` 或同步游标**：会导致下次 `mode: "archive"` 调用回退全量重拉，不要删；中途停下保留进度，需用户显式以 `mode: "archive"` 调用 `mail_sync` 才续传，不做后台自动续传。
- **设备码被学校策略拦下**：先看状态码，按上表改用回环备用，或联系学校 IT；不要反复重试同一方式。
- **授权页显示 Thunderbird**：默认借用该公共客户端身份，属正常。

---

## 5. 三种邮箱配置对比

| 项目 | QQ 邮箱 | Gmail | Microsoft 365 学校 / 公司邮箱 |
| --- | --- | --- | --- |
| 认证方式 | IMAP 密码（授权码） | IMAP 密码（应用专用密码） | IMAP + OAuth2（XOAUTH2） |
| 凭据 | 16 位授权码，写入 `tokens/*.json` 的 `authCode` | 16 位应用专用密码，写入 `tokens/*.json` 的 `authCode` | 浏览器 OAuth 授权，MSAL 令牌缓存写到 `tokens/<id>.json`，配置里**不要**写 `secretRef` |
| 所需工具字段 | `provider: "imap"` | `provider: "imap"`（或自定义 OAuth） | `provider: "m365"`（新版 `admin-assistant`） |
| IMAP 服务器 | `imap.qq.com:993` | `imap.gmail.com:993` | `outlook.office365.com:993` |
| 加密 | SSL/TLS | SSL/TLS | SSL/TLS |
| 前置条件 | 网页开启 IMAP/SMTP 并生成授权码 | 开启两步验证并生成应用专用密码 | 新版工具 + 浏览器 OAuth 登录（可能需 MFA，受学校租户策略影响） |
| 首次授权 | 无，填授权码即可 | 无，填应用专用密码即可 | 必须人工：`--auth <账号id>` 或 `mail_auth`，设备码 / 回环 |
| 常见失败原因 | 用了 QQ 密码而非授权码；限速过慢 | 用了 Google 密码；未开两步验证；批次过大或无限速 | 用密码登 IMAP；用 `imap` / `outlook` provider；设备码被租户策略拦；未重启宿主用旧 exe |

---

## 6. 安全与排错清单

**安全**

- 授权码 / 应用专用密码只存在本地凭据文件，不写入配置文件、代码、日志、Issue 或 Git 历史。
- Microsoft 365 的 OAuth 令牌同样只保存在 `~/.admin-assistant/tokens/<account-id>.json`，不要提交、复制或分享；它等同于邮箱登录态。
- 一旦凭据泄露：QQ 邮箱重新生成授权码（旧授权码失效）；Gmail 到应用专用密码页面撤销后重新生成；Microsoft 365 令牌在 `status` 报 `refresh_failed` 或重新跑一次 `--auth` 覆盖，必要时在微软账户安全中心撤销应用授权。
- 归档目录、`tokens/` 目录、数据库文件不要提交到公开仓库。

**排错顺序**

1. 确认用户名是完整邮箱地址。
2. QQ / Gmail：确认密码类型正确（授权码 / 应用专用密码），并排除首尾空格；应用专用密码中的空格可去除。
3. 确认端口 993 与 SSL/TLS。
4. 首次同步长时间无响应：先看是否被限速卡住，再检查账号是否配置了合理的 `rateLimit`。
5. 出现 `IMAP 请求失败`：降低 `batchSize`、增加请求间隔后重试。
6. 同步中途停止：保留本地索引和游标，不要删除数据库，重新运行同步即可续传。
7. 学校 Microsoft 365 邮箱：先确认工具版本支持 `provider: "m365"`、配置里不要写 `secretRef`；`LOGINDISABLED` 说明用密码登了 IMAP，改走 OAuth；授权被拦按 4.4 的状态表处理；确认宿主已重启加载新版 exe。

---

## 7. 参考

- Gmail 官方帮助：Add Gmail to another email client — `https://support.google.com/mail/answer/7126229`
- Gmail 应用专用密码：`https://support.google.com/mail/answer/185833`
- Google Workspace 管理帮助：Turn POP & IMAP on or off for users — `https://knowledge.workspace.google.com/admin/sync/turn-pop-and-imap-on-or-off-for-users`
- QQ 邮箱帮助中心：如何在第三方客户端设置 IMAP — 以 QQ 邮箱网页版“设置 → 账户”页面说明为准
- Microsoft 365 IMAP / OAuth2 接入：IMAP 主机 `outlook.office365.com:993`（TLS），需 `https://outlook.office.com/IMAP.AccessAsUser.All` + `offline_access` 范围的 OAuth2 令牌；设备码登录入口以工具返回的 `verification_uri` 为准（通常为 `https://microsoft.com/devicelogin`）
