# 行政助手

为个人行政事务（多邮箱、微信文件、大量网站登录与在线表单）提供一套跑在现有 AI Agent 桌面软件里的助手能力：把邮件与微信文件归档到本地供后续按需查看，把常用密码安全地用于网站登录，并维护一套人和 AI 都能快速定位的记忆。

**当前状态**：M0（骨架与接入）+ M1（归档三件套）**已编码完成**。`npm run typecheck`、`npm test`（103 项通过，1 项真实账号集成测试按设计跳过）、`npm run build`（Node SEA 单文件 `dist/admin-assistant.exe`）、`npm run test:artifact`（产物 stdio 冒烟）全部通过。M2（凭据与登录）与 M3（打磨）**未开始**。

> 真机验收仍有缺口：三邮箱需要真实账号与 OAuth 应用、微信需要真实数据目录、WorkBuddy 桌面端接入未验证。zcode 与 CodeBuddy IDE 已实测连通（CodeBuddy 需对 `command` 多转义一层，见 docs/host-config/）。详见下文「已知问题与未验证项」。

---

## 文档索引

| 文档 | 用途 | 什么时候读 |
|---|---|---|
| [docs/01-需求基线.md](docs/01-需求基线.md) | 决策台账 D1–D25、五项需求的验收要点、能力契约 C1–C8、明确不做清单 | **开发前必读**，是唯一事实来源 |
| [docs/02-架构方案.md](docs/02-架构方案.md) | 目录布局、工具清单、三家宿主接入配置、技术选型、里程碑、待实测清单 | **开发前必读** |
| [docs/03-开发任务书.md](docs/03-开发任务书.md) | 本阶段范围、硬约束、验收标准、禁止事项、回报方式 | 接手开发时先读这份 |
| [docs/04-经验与避坑清单.md](docs/04-经验与避坑清单.md) | 调研踩过的坑、24 条技术踩坑、流程经验 | **动手前扫一遍**，能省掉大量返工 |
| [docs/99-变更记录.md](docs/99-变更记录.md) | 需求 / 架构文档的每次修改记录 | 想知道"为什么是这样"时读 |
| [docs/host-config/README.md](docs/host-config/README.md) | 三家宿主接入配置示例、字段依据与实测结论（代码在 `docs/host-config/*.json`） | 接入宿主或排查 MCP 连接时读 |

---

## 目录结构

```
行政助手开发（临时）/
  README.md                 ← 你在这里
  AGENTS.md                 仓库约束（文档边界、硬约束、Git 行为）
  docs/                     需求、架构、任务书、避坑清单、变更记录
  docs/host-config/         三处宿主接入配置示例与说明
  src/                      源码（M0 + M1）
  tests/                    单元测试、仿真夹具与 stdio / 产物冒烟
  scripts/build.mjs         esbuild 单文件 + Node SEA 打包
  package.json  tsconfig.json  vitest.config.ts
  dist/                     构建产物（已 gitignore）
  .gitignore
```

> 归档数据**不在**本仓库：按项目制存放在各项目的 `<项目根>/resources/文档汇总/`，全局配置与记忆在 `~/.admin-assistant/`。

---

## 实现说明（M0 + M1）

### 源码布局

```
src/
  index.ts  server.ts     装配 ToolCtx 与全部工具 → 单个 stdio MCP server
  core/                   config（凭据只允许引用）/ paths / audit / guard（脱敏 + 无人值守本地拒绝）
  tools/                  status + mail / wechat / memory 三个 registrar
  mail/  wechat/  memory/ 三个域的引擎
  cli/auth.ts             交互式授权入口（OAuth / IMAP 授权码指引）
tests/                    core / mail / wechat / memory / smoke
scripts/build.mjs         esbuild 单文件 + Node SEA 打包
docs/host-config/         三家宿主接入配置示例与字段依据
```

### 已实现工具（同一个 server，共 16 个）

`status`；`mail_sync` / `mail_list` / `mail_search` / `mail_delete` / `mail_export`；`wechat_archive` / `wechat_list` / `wechat_export` / `wechat_delete` / `wechat_note`；`memory_index` / `memory_propose` / `memory_commit` / `memory_read` / `memory_search`。

工具只返回**文件路径 + 短摘要**；外部内容（邮件正文、微信文件与聊天片段）一律标记为不可信；删除只动本地归档。

### 检查与构建

| 命令 | 作用 |
|---|---|
| `npm run typecheck` | `tsc --noEmit` |
| `npm test` | vitest 全量 |
| `npm run build` | 打包 `dist/admin-assistant.exe`（Node SEA，自包含） |
| `npm run test:artifact` | 真实 spawn 产物的 stdio 冒烟 |
| `npm run auth -- <accountId> [--client-id <GUID>]` | 交互式授权（OAuth 走回环地址；Outlook 缺客户端 ID 时打印注册步骤并提示粘贴 GUID，非交互可用 `--client-id`；IMAP 按 `imap.host` 输出 QQ / Gmail / 通用授权指引），不回显任何凭据 |

### 配置

`~/.admin-assistant/config.json`（或用 `AA_CONFIG` 指向别处）：`inboxProjectRoot`、可选顶层 `proxy`、`accounts[]`（`id` / `provider` / `secretRef` / `imap` / `oauth` / `rateLimit` / `proxy`）、`wechat.sourceDirs` + `wechat.layout`、`memory.maxLines` / `maxBytes` / `maxEntries`。

- **凭据只写引用**：`secretRef: { "type": "file" | "env", ... }`。配置文件里出现 `password` / `token` / `授权码` 这类内联键会直接校验失败。
- OAuth 账号的 token 落 `~/.admin-assistant/tokens/<id>.json`；续期失败会写 `refresh_failed` 标记，`status()` 显式告警。
- **Gmail 推荐走「应用专用密码 + IMAP」**（不必建 Google Cloud 项目，配置和 QQ 授权码一样简单）：
  1. 在 Google 账号中开启两步验证；
  2. 打开 Google 账号页「安全性 → 应用专用密码」生成 16 位应用专用密码；
  3. 去掉空格后写入 `secretRef` 指向的本地文件（建议权限仅本人可读）或环境变量，**不要写进 `config.json`，也不要发给模型**；
  4. 配置示例如下（`wechat` 等其它字段按原约定补全）：

  ```json
  {
    "inboxProjectRoot": "D:/项目/收件箱",
    "proxy": "http://127.0.0.1:7890",
    "accounts": [
      {
        "id": "gmail-main",
        "provider": "imap",
        "address": "someone@gmail.com",
        "imap": { "host": "imap.gmail.com", "port": 993, "secure": true, "user": "someone@gmail.com" },
        "secretRef": { "type": "file", "path": "~/.admin-assistant/tokens/gmail-app-password.txt" }
      }
    ],
    "wechat": { "sourceDirs": [], "layout": "3x" }
  }
  ```

- **Outlook 只能走 OAuth**：个人 Outlook.com / Hotmail / Live 账号与 Microsoft 365 工作 / 学校账号都已强制关闭 IMAP 的密码登录（账号密码和应用密码都登不上），因此必须一次性注册一个微软应用并用 `provider: "outlook"` 授权。授权后令牌有效期 90 天，每次使用会自动换发新令牌；只要 90 天内用过一次就不必重新登录。
  - 注册步骤（与 CLI 打印的文案共用 `src/mail/outlook-setup.ts` 中的同一个导出常量）：
    1. 浏览器打开 https://entra.microsoft.com ，用要归档的微软账号登录（个人 Outlook / Hotmail / Live 账号，或公司 / 学校账号都可以）。个人账号如果提示没有目录 / 租户，按页面引导创建一个（免费）。
    2. 左侧「应用注册」→「新注册」。名称随意；「支持的帐户类型」选「任何组织目录中的帐户和个人 Microsoft 帐户」；点「注册」。
    3. 左侧「身份验证」→「添加平台」→ 选「移动和桌面应用程序」→ 在重定向 URI 里勾选 `http://localhost` →「配置」。
    4. 同一页往下，「高级设置」→「允许公共客户端流」选「是」→「保存」。
    5. （建议）左侧「API 权限」→「添加权限」→ Microsoft Graph →「委托的权限」→ 勾选 `Mail.Read`、`User.Read`、`offline_access`。
    6. 左侧「概述」，复制「应用程序(客户端) ID」。
  - 配置示例（`clientId` 也可留空，首次运行授权命令时按提示粘贴并保存到 token 文件）：
    ```json
    {
      "inboxProjectRoot": "D:/项目/收件箱",
      "proxy": "http://127.0.0.1:7890",
      "accounts": [
        {
          "id": "outlook-main",
          "provider": "outlook",
          "address": "someone@outlook.com",
          "secretRef": { "type": "file", "path": "~/.admin-assistant/tokens/outlook-main.json" },
          "oauth": { "clientId": "xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx" }
        }
      ],
      "wechat": { "sourceDirs": [], "layout": "3x" }
    }
    ```
  - 运行 `npm run auth -- outlook-main` 完成浏览器登录；缺客户端 ID 时会打印注册步骤并提示粘贴（直接回车退出）。非交互场景可用 `npm run auth -- outlook-main --client-id <应用程序(客户端) ID>`。
  - 个人账号登录 entra.microsoft.com 时若提示没有目录 / 租户，按页面引导创建一个（免费）；创建时是否需要额外验证（如手机号）没查到确切说法，以页面为准。
  - 浏览器登录页本身也必须能访问 `login.microsoftonline.com`：本机直连不通时，除了在配置里加 `"proxy"`，还要确认浏览器的系统代理已开启（否则终端请求能走代理，浏览器仍打不开登录页）。

- **本地代理**：顶层 `"proxy": "http://127.0.0.1:7890"` 可选，账号级同名字段可覆盖；仅支持 `http` / `https` / `socks` / `socks4` / `socks4a` / `socks5` 的无认证本地代理，带用户名或密码的代理地址会被配置校验拒绝（明文凭据不得写入配置）。
  - 走代理的流量：`provider: "imap"` 账号的 IMAP 连接；Outlook 的 MSAL 登录与令牌请求。
  - 不走代理：Microsoft Graph 数据请求（本机可直连，本轮不强制走代理）；Gmail OAuth / API 请求与 Graph 一样保持系统原有网络路径。
  - 国内直连 `imap.gmail.com` 不通时，配置本地代理即可；同一代理配置也会让 Outlook 的 MSAL 登录经代理（`login.microsoftonline.com` 直连不通时同样受益）。
- **企业 / 学校 Google 账号**：若管理员禁用了应用专用密码，可改用原有 OAuth provider（`provider: "gmail"`），该路径需要系统级代理。

### 落盘结构

- **邮件**：`<account>/YYYY-MM/<msgid>.md` + `att/<msgid>/<附件>` + `index.db`（FTS5 trigram）+ `exports/`；**不产出 `.eml`**。三家（Gmail / Outlook / QQ）均**只扫收件箱（INBOX）**，不扫描垃圾箱 / 已删除 / 已发送 / 草稿 / 归档等其它文件夹；已归档邮件不因后续离开收件箱而删除（Gmail `labelIds=INBOX` + history `labelId=INBOX` 且不带 `includeSpamTrash`；Graph `/me/mailFolders/inbox/messages/delta`，旧的全邮箱 deltaLink 视为失效回退收件箱全量；IMAP 只读打开 `INBOX`）
- **微信**：`wechat/raw/{3x|4x}/YYYY-MM/{file|video}/` + 月度 `manifest.csv`（原路径 / size / mtime / sha1 / 归档相对路径）；`wechat/derived/`（含 `notes/`、`exports/`）+ 派生层 `manifest.csv`
- **记忆**：全局 `~/.admin-assistant/memory/` 与项目 `resources/文档汇总/memory/`，各含 `INDEX.md` + `topics/`（全局另有 `sources/` 原文指针）
- **审计**：`~/.admin-assistant/audit.log`（JSONL，记录归档 / 删除 / 导出等操作，写入前统一脱敏）
- **收件箱与分发**：全量邮件与微信先归档到 `inboxProjectRoot` 指向的固定“收件箱项目”；分发时由人工或模型把归档文件**复制**到目标项目 `<项目根>/resources/文档汇总/` 的对应子目录（`mail_export` 导出到归档内 `exports/`，`wechat_export` 可用 `dest` 指定导出目录），不直接移动收件箱内的归档以免索引 / manifest 失效，也不触碰邮箱服务端与微信原目录

### 宿主接入

见 [docs/host-config/README.md](docs/host-config/README.md)：三家各一条 stdio 配置、字段依据、与架构方案的差异、记忆加载落点，以及守 `memory_commit` 的人工闸门配置。server **不依赖当前工作目录**，配置路径通过 `AA_CONFIG` 传入。

### 已知问题与未验证项

- **三邮箱真机接入未验证**（本机无账号）：Gmail / Outlook / QQ 的授权、token 自动续期、限流与各服务商错误码均未实测；同步、游标回退、编码、检索等逻辑用假 provider 与 MIME 夹具覆盖。Gmail「应用专用密码 + IMAP」与经本地代理的 MSAL 登录 / 令牌续期同样只验证了配置、连接选项与单元测试，未用真实账号与代理端到端跑通。Outlook 的 client ID 引导、注册步骤打印与常见报错中文提示只做了单元测试（mocked 授权函数），未用真实账号端到端登录。
- **微信真实目录形态未实测**（本机无微信数据目录）：用仿真目录验证了只读复制、排除、去重与待重试；未完成标记目前只排除 `.tmp`，若实测出现 `*.part` 等形态需补充。
- **WorkBuddy 桌面端接入未验证**；其 stdio 配置只写官方 schema 确认的键。
- **zcode 与 CodeBuddy IDE 已实测连通**：CodeBuddy 侧日志 `fetched 16 tools`、代理工具数 52→68，但 `command` 必须多转义一层反斜杠（IDE worker 会把 `command` 当 shell 字符串解析，单反斜杠被吃掉）；`scope=user blocked by strict MCP config` 日志是设计如此，不是被禁用。旧会话可能缓存不刷新，新开会话确认。WorkBuddy 桌面端仍未配置验证。
- **实测结论（已同步回填 `docs/02`、`docs/03`、`docs/04`）**：
  - FTS5 必须用默认 `detail=full`——`detail=none` 会让 ≥4 字中文查询直接报 `phrase queries are not supported`；
  - `@azure/msal-node` 没有 `SerializableTokenCache`（那是 MSAL Python 的类名），实际用 `cachePlugin`；
  - CodeBuddy 的 `mcp.json` 没有 `timeout` / `enabled`，禁用键是 `disabled`；
  - WorkBuddy 的 `timeout` / `runtime` / `minWorkbuddyVersion` 与"只允许一个 server"在官方文档与 schema 中查不到依据（本项目仍只配一个 server）。
- `status()` 只报"游标是否存在"与上次同步时间，不回传游标内容。
- `wechat_note` 写入的片段未登记到派生层 `manifest.csv`（片段没有原样层 sha1 可追溯）。
- 记忆超限时只**暂停写入并提示人工整理**；压缩合并与 `memory_compact` 属 M3。

---

## 关键结论速览

- **宿主三家必做**：zcode、CodeBuddy IDE（腾讯，官网已改名 WorkBuddy Code）、WorkBuddy 桌面端（腾讯 AI 办公工作台，**不是** CodeBuddy）。Kimi Code 暂缓，**不适配 Claude Code**，命令行（pi）留后续。
- **一个 stdio MCP server 承载全部逻辑**，三家各加一条配置接入——适配层只有配置、没有代码（WorkBuddy 官方 schema 未见 server 数量限制，本项目仍只配一个）。
- **密码安全不依赖宿主 hook**：本地凭据工具自带审批窗口、域白名单与注入；模型只调用 `login_request(域名, 条目名)` 取得审批号，人工批准后调用 `login_confirm(审批号)`。
- **审批异步两阶段**：`login_request` 立即返回审批号 → 人工批准 → `login_confirm` 完成注入（因为工具调用超时不可靠）。
- **注入统一走外部 Playwright + 专用持久 profile**，不用宿主内置浏览器（CodeBuddy 只给 `Runtime.evaluate`，而直接 JS 赋值会绕过 React 受控字段）。
- **归档按项目制**：`<项目根>/resources/文档汇总/{mail,wechat/raw,wechat/derived,memory}`；全量邮件与微信先归档到固定"收件箱"项目，再分发。
- **记忆全局一份 + 项目补充**，三层结构（常驻索引 ≤200 行 / 25KB / 约 100 条 + 详情层 + 原文库指针），写入需人工审阅（`memory_propose` → 确认 → `memory_commit`）。
- **密码管理器**：Bitwarden。
- **MVP 范围**：先做归档三件套（邮箱 + 微信文件 + 记忆），密码登录与 Browser Use 放 M2。

### 容易搞混的名字

| 名字 | 是什么 |
|---|---|
| **CodeBuddy** | 腾讯 AI 编程智能体，有插件 / IDE / CLI 三形态；官网公告已改名 **WorkBuddy Code**（同一产品同一账号）。本项目用它的 **IDE 形态** |
| **WorkBuddy 桌面端** | 腾讯 AI 办公桌面工作台，**完全不同的产品**。无 hooks、无自动上下文注入、**禁用云端模式**（schema 未见 server 数量限制，本项目只配一个） |
| **zcode** | 本机已装的桌面 Agent，扩展机制最全 |

---

## 如何交接给开发智能体

1. 让它先读 `docs/03-开发任务书.md`（范围、硬约束、验收标准、禁止事项）
2. 再读 `docs/04-经验与避坑清单.md`（**B 部分技术踩坑是实现时必看**，包含中文分词、React 受控字段、工具超时、微信复制等 24 条）
3. 再读 `docs/01-需求基线.md` 的决策台账与验收要点
4. 然后读 `docs/02-架构方案.md` 全文
5. 遇到"待实测项"：**先实测并记录结论**再继续，不要凭猜测实现

---

## 文档与实现的分工

- **需求与交接文档**：`docs/01-需求基线.md` 是唯一事实来源，不被实现细节修改；`docs/02`–`docs/04` 在开发过程中不随手改写，阶段收尾经确认后按实测结论回填。
- **实现说明随代码更新**：本 README 的“当前状态 / 实现说明 / 已知问题”与 `docs/host-config/` 说明由开发侧随实现同步。
- **实测结论与文档更新**：M0/M1 实测结论已回填 `docs/02`、`docs/03`、`docs/04`（记录在 `docs/99-变更记录.md`）；需求决策仍以 `docs/01-需求基线.md` 为唯一事实来源。
- **需求缺口或需求级变化**：由需求对话修订 `docs/01`、`docs/02`，并在 `docs/99-变更记录.md` 追加记录。

**唯一事实来源**：`docs/01-需求基线.md`。其他文档若与之冲突，以需求基线为准。

---

## 许可

本项目采用 **MITNC-1.0（MIT + NO CLAUDE License）**，全文见 [LICENSE](LICENSE)。

- SPDX 自定义标识：`LicenseRef-MITNC-1.0`（`package.json` 按 npm 惯例写 `SEE LICENSE IN LICENSE`）。
- 许可文本来自 [the-shop/mitnc v1.0](https://github.com/the-shop/mitnc/tree/v1.0)，为 **1.0** 版本（非 1.1）：它按 MIT 式条款授权使用、复制、修改、分发与再许可，但排除 Anthropic, PBC 及其关联方，属于 source-available 许可，不是 OSI 认可的开源许可。
- 再分发或衍生作品须保留版权与许可声明，并继续受 LICENSE 第 2 条（NO CLAUDE EXCLUSION）约束。
