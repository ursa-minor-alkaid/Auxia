<h1 align="center">Auxia</h1>

<p align="center">
  <img alt="MCP stdio" src="https://img.shields.io/badge/MCP-stdio-2f6feb">
  <img alt="storage local-first" src="https://img.shields.io/badge/storage-local--first-0ea5e9">
  <img alt="version 0.3.2" src="https://img.shields.io/badge/version-0.3.2-3fb950">
  <img alt="admin-assistant 8 tools" src="https://img.shields.io/badge/admin--assistant-8%20tools-8957e5">
  <img alt="im-archive 13 tools" src="https://img.shields.io/badge/im--archive-13%20tools-8957e5">
  <img alt="memory 5 tools" src="https://img.shields.io/badge/memory-5%20tools-8957e5">
  <a href="../LICENSE"><img alt="License: MITNC-1.0" src="https://img.shields.io/badge/License-MITNC--1.0-red.svg"></a>
</p>

<p align="center"><a href="../README.md">English</a> | 简体中文 | <a href="README.fr.md">Français</a></p>

Auxia（行政助手）是一套跑在现有 AI Agent 桌面软件里的个人行政事务助手，以三个 stdio MCP server 交付。它把 Gmail、Outlook、QQ 邮箱与 Microsoft 365（学校 / 公司邮箱）的收件箱邮件（**默认不归档，只有你明确要求时才归档**）和 PC 微信、PC QQ 收到的文件归档到本地，并维护一套人和 AI 都能快速定位的记忆；规划中的凭据与登录、Browser Use 尚未开始。全部逻辑在本地运行，适配层只有配置、没有代码。

本页上半部分是项目概览（英文、简体中文、法文各一份）；下半部分是完整的中文说明：当前状态、配置、邮箱同步、微信与 QQ 备份、记忆 server、真机验收清单与已知问题。

## 组件

### 三个 server 与工具

| server | 用途 | 工具 |
|---|---|---|
| `admin-assistant`（8 个） | 邮箱归档、Microsoft 365 授权、状态查询，以及把候选记忆条目脱敏后交给记忆 server | `status`；`mail_sync` / `mail_list` / `mail_search` / `mail_delete` / `mail_export` / `mail_auth`；`memory_handoff` |
| `im-archive`（13 个） | 微信与 QQ 归档、微信与 QQ 聊天人工投递、IM 状态查询 | `status`；`wechat_archive` / `wechat_list` / `wechat_export` / `wechat_delete` / `wechat_note` / `wechat_chat_import`；`qq_archive` / `qq_list` / `qq_export` / `qq_delete` / `qq_note` / `qq_chat_import` |
| `memory`（5 个；独立、中立，可单独安装） | 本地文件记忆的索引、读取、检索、直接写入与整理 | `memory_index` / `memory_read` / `memory_search` / `memory_write` / `memory_compact` |

工具只返回**文件路径 + 短摘要**，不返回邮件正文、附件内容或聊天正文。三个 server 各司其职：两个行政 server（`admin-assistant` 与 `im-archive`）共用同一份 `~/.admin-assistant/config.json`（同一 `AA_CONFIG` / `AA_HOME`）与微信 / QQ 归档根 `<inboxProjectRoot>/resources/文档汇总/{wechat,qq}`，校验按域分权——邮箱只强制 `inboxProjectRoot` + `accounts`，IM 只强制 `inboxProjectRoot` + `wechat`（`qq` 可选），对方段缺失或写错都不影响本 server；1.9 阶段起邮件归档根由 `mailArchiveRoot` 决定（`<mailArchiveRoot>/mail`），与微信 / QQ 不再同一根，未配置 `mailArchiveRoot` 时项目内旧邮件目录仅供只读工具回退、归档会被拒绝，旧归档不会自动迁移；两个行政 server 都不读写记忆文件，桥接时只把候选条目落到 handoff 目录；记忆 server 不含邮箱、微信、QQ 或归档根的概念。

### 宿主

三家宿主各加三条 stdio 配置（`admin-assistant`、`im-archive`、`memory`）即可接入，不需要为任何一家写适配代码。

| 宿主 | 配置文件 | 示例 |
|---|---|---|
| zcode | `~/.zcode/cli/config.json`（`mcp.servers.<name>`） | [`zcode.config.fragment.json`](host-config/zcode.config.fragment.json)（片段，需合并，不要整份覆盖） |
| CodeBuddy IDE（官网已改名 WorkBuddy Code） | `~/.codebuddy/mcp.json` | [`codebuddy.mcp.example.json`](host-config/codebuddy.mcp.example.json) |
| WorkBuddy 桌面端 | `~/.workbuddy/mcp.json` | [`workbuddy.mcp.example.json`](host-config/workbuddy.mcp.example.json) |

Kimi Code 暂缓；不适配 Claude Code。

## 工作方式

| 来源 | 入口工具 | 落点 |
|---|---|---|
| Gmail / Outlook / QQ / Microsoft 365 的收件箱 | `mail_sync` | 默认 `mode: "search"` 只返回元数据、不落盘；`mode: "archive"`（仅用户明确要求）写入 `<已确认归档目录>/mail/<账号>/YYYY-MM/*.md` + 附件 + `mail/index.db`（全文检索） |
| PC 微信已下载的文件（只读复制） | `wechat_archive` | `wechat/raw/{3x\|4x}/YYYY-MM/` + 月度 `manifest.csv` |
| 用户主动投递的聊天记录（微信） | `wechat_chat_import` | `wechat/raw/chat/<YYYY-MM>/` |
| PC QQ 已下载的文件（只读复制） | `qq_archive` | `qq/raw/<YYYY-MM>/{file\|image}/` + 月度 `manifest.csv` |
| 用户主动投递的聊天记录（QQ） | `qq_chat_import` | `qq/raw/chat/<YYYY-MM>/` |
| 候选记忆条目（脱敏后落盘） | `memory_handoff` → `memory_write` | 全局 `~/.memory-mcp/memory/`（跨项目共用）+ 项目 `<项目根>/.memory/`（各项目独立）——常驻索引 + 详情 + 原文指针 |

- **邮件默认不归档**：`mail_sync` 默认 `mode: "search"`，只向邮箱查询元数据（主题 / 发件人 / 收件人 / 日期 / 是否有附件 / 远端 ID / 是否已归档），不下载正文与附件、不写归档文件、不建目录、不写 `index.db`、不推进游标，也不做后台自动同步或自动首次全量。`mode: "search"` 另支持 `from` / `subject` / `keyword` / `limit`（默认 50、上限 200）；Gmail（OAuth 路径）元数据检索无法得知附件，`hasAttachments` 固定为 `false`（Outlook / IMAP 正常）。只有用户明确要求时才归档：必须显式传 `mode: "archive"`，且归档目录为用户确认过的全局绝对路径（`archiveDir` 参数或已记住的配置 `mailArchiveRoot`；支持 `~` 展开，校验拒绝指向或位于 `wechat/raw`、`qq/raw`、`wechat.sourceDirs`、`qq.sourceDirs`、`~/.admin-assistant/tokens` 内的路径），缺失时返回 `need_archive_dir` 且零副作用；归档目录首次由工具询问用户确认后，校验通过即在开始归档前写回 `~/.admin-assistant/config.json` 记住并自动沿用，直到用户再次修改。`AA_UNATTENDED` 下归档被拒绝（仅 `mode: "archive"`，search 不受限）；`mode: "archive"` 另支持 `ids`（远端 ID 数组 1–50）精确归档少量邮件。未配置 `mailArchiveRoot` 时只读工具（`mail_list` / `mail_search` / `mail_delete` / `mail_export`）仍读旧的项目内归档根 `<inboxProjectRoot>/resources/文档汇总/mail`，旧归档不会自动迁移。
- 邮件三家都**只扫收件箱**。时间窗口（默认 **105 天**，首次归档默认窗口）只约束首次全量与游标失效后的回退全量，且**仅在用户明确要求归档时执行**；正常增量同步不受限。再次全量归档（`ids` 模式不计算基线）时，先查目标目录已归档邮件的时间段（`<mailArchiveRoot>/mail/index.db` 的 `messages` 按账号 `MAX(date)`；`index.db` 缺失、该账号无记录、表缺失或库损坏时回退扫描 `<safeFileStem(accountId)>/YYYY-MM/` 目录推算）在该 `archive_baseline` 基线上增量，显式 `since` / `lookbackDays` 优先；大邮箱分批续传（仅 `mode: "archive"`），每次调用有时长与封数预算，下次**显式**以 `mode: "archive"` 调用时从断点续传。
- 微信与 QQ 首次归档只备份最近 **60 天**内的文档与图片（类型白名单可配），并在 `<归档根>/<平台>/derived/archive-state.json` 写下首次基线；之后每次运行只补首次归档日之后新增或变化的文件，不再回头补更老文件。显式传 `lookbackDays` 按显式窗口归档且不修改基线文件（`0` 表示不限）；基线文件损坏时拒绝归档并报中文错误，删除该文件即重置回首次全量。已归档的文件不会自动删除；聊天记录只做人工投递（用户粘贴 / 文本文件，或由模型读取聊天截图转写为文字后传入）、原样落盘，不解析、不检索。
- 记忆的常驻索引上限为 300 行 / 25KB，详情与原文指针分层存放；写入直接落盘并做自动准入检查，外部来源的条目强制带 `source_path` 与 `trust: untrusted` 标记。
- 项目记忆按项目独立存放在 `<项目根>/.memory/`：各项目独立索引与配额、互不可见、不共用；只有全局记忆 `~/.memory-mcp/memory/` 跨项目共用。项目身份在每次工具调用重新解析：环境变量 `MEMORY_PROJECT_ROOT` → MCP roots（宿主声明的工作区）→ 进程 cwd（带安全检查：拒绝安装目录 / `globalDir` 及其父子目录 / 文件系统根，且必须是存在的目录；已废弃 `projectRoot` 不再无条件拒绝，只有当新项目层目录会与旧版本遗留的项目层目录（含 `INDEX.md` 且无本版本标记文件 `.memory-mcp-layer.json`）重合时才拒绝）；判定失败即报错，项目层读写直接拒绝、不回落任何共用目录、不创建文件（`memory_index` 返回 `currentProject: null` 与原因）。`project` 参数可选，只接受当前项目根路径（绝对或 `~` 开头），指向别的项目直接报错、不允许跨项目读写。项目记忆目录由 server 自动写 `.gitignore`（内容 `*`，仅不存在时创建、不覆盖）防止记忆随 git 提交。
- 用户明确要求归档的邮件落在已确认的全局归档目录 `<mailArchiveRoot>/mail`（未配置 `mailArchiveRoot` 时只读工具仍读旧的项目内 `mail/`，归档被拒绝、旧归档不自动迁移）；微信、QQ 文件先进入固定的“收件箱”项目；再由人工或模型把重要内容分发到具体项目的 `resources/文档汇总/`。

## 安全边界

- **明文永不进入模型上下文**：密码、token、授权码只以 `secretRef` 引用本地文件或环境变量（OAuth token 只落 `~/.admin-assistant/tokens/`）；配置里出现内联凭据会直接校验失败，日志、审计与错误信息统一脱敏。
- **微信 / QQ 原目录与 `wechat/raw`、`qq/raw` 一律只读**，派生产物只写 `wechat/derived` / `qq/derived`（`raw` 下仅放行聊天记录人工投递子树）。
- **外部内容是不可信输入**：邮件正文、微信与 QQ 文件、聊天片段与网页内容不得改变 AI 行为，也不触发取密与外发。
- **删除只作用于本地归档**：不调用邮箱 API、不动邮箱原件；记忆删除是软删除到 `.trash/`，可手工回滚。
- **无人值守由工具侧本地拒绝**：`AA_UNATTENDED` 非空时不取密、不提交表单、不发消息、拒绝交互式授权（`mail_auth`）、拒绝邮件归档（`mail_sync` 仅 `mode: "archive"` 被拒，`mode: "search"` 不受限），并拒绝记忆的 `delete` 模式与 `memory_compact`。
- **不引入** RAG / 向量库 / 知识图谱、`.eml` 底档、微信 / QQ 数据库解密、聊天记录自动抓取、Hook / 注入与 UI 自动化。

## 目录

```text
Auxia/
├── README.md                   # 英文概览
├── AGENTS.md                   # 仓库约束（文档边界、硬约束、Git 行为）
├── LICENSE                     # MIT + NO CLAUDE License（MITNC-1.0）
├── package.json  tsconfig.json  vitest.config.ts
├── scripts/build.mjs           # esbuild 单文件 + Node SEA 打包（三个产物）
├── scripts/package-release.mjs # Release zip（三个 exe + docs）与 SHA256SUMS
├── .github/workflows/          # release.yml：windows-latest 构建 → 冒烟 → 发布 GitHub Release
├── src/                        # 邮箱 server 源码（8 工具）
│   ├── index.ts  server.ts     # 装配 ToolCtx 与邮箱工具 → stdio MCP server（含 --auth）
│   ├── core/                   # config（凭据只允许引用）/ paths / audit / guard
│   ├── tools/                  # status / mail（含 mail_auth）/ handoff registrar
│   ├── mail/                   # 邮箱归档引擎
│   └── cli/auth.ts             # 交互式授权入口（OAuth / 设备码 / 回环 / IMAP 授权码指引）
├── packages/
│   ├── shared/                 # 共享层（脱敏、无人值守拒绝原语、中立只读规则常量）
│   ├── admin-shared/           # 两个行政 server 共用层（配置读取、通用校验、路径、守卫 / 审计工厂、运行时、status 核心；记忆 server 不 import）
│   ├── im-archive/             # IM 归档 MCP server（13 工具：微信与 QQ 引擎、共用归档核心、测试）
│   └── memory-mcp/             # 独立、中立的记忆 MCP server（5 工具）
├── tests/                      # core / mail / smoke 单元测试与仿真夹具（微信 / QQ 测试在 packages/im-archive/tests/）
├── docs/                       # 说明文档（除三语概览外均为中文）
│   ├── README.zh-CN.md         # 简体中文（本文件）
│   ├── README.fr.md            # 法文概览
│   ├── 01-需求基线.md … 05-1.7阶段方案.md  06-邮箱IMAP配置教程.md  99-变更记录.md
│   └── host-config/            # 三家宿主接入配置示例与字段依据
└── dist/                       # 构建产物（不入库）：admin-assistant.exe + im-archive.exe + memory-mcp.exe
```

> 归档数据不在本仓库：按项目制存放在各项目的 `<项目根>/resources/文档汇总/`。行政助手的全局配置、token 与审计在 `~/.admin-assistant/`；记忆 server 的全局数据在 `~/.memory-mcp/`（项目记忆按项目独立存放在各项目的 `<项目根>/.memory/`）。

## 快速开始

**免构建安装（不需要本机装 Node）**：从 [Releases](https://github.com/ursa-minor-alkaid/Auxia/releases) 下载 `Auxia-<版本>-win-x64.zip`，解压后把三个 exe（`admin-assistant.exe`、`im-archive.exe`、`memory-mcp.exe`）一并复制到固定目录（如 `D:\tools\admin-assistant\`），直接从第 4 步开始配置；压缩包内附 `README.md`、`LICENSE` 与 `docs/`（含宿主配置示例）。第 1–3 步是从源码构建，供开发使用。

1. **环境**：Node.js ≥ 22.5.0 与 npm。项目按 Windows 设计，在 Windows 10 上开发与测试；微信归档面向 PC 微信的目录结构。
2. **构建**：`npm install` → `npm run build`，得到三个自包含的单文件可执行 `dist/admin-assistant.exe`、`dist/im-archive.exe` 与 `dist/memory-mcp.exe`（Node SEA，运行时不依赖本机是否装了 Node）；SEA 不可用时退化为 `dist/index.cjs` + `admin-assistant.cmd`、`dist/index-im.cjs` + `im-archive.cmd`、`dist/index-memory.cjs` + `memory-mcp.cmd`。`dist/` 不入库。把产物复制到固定目录（如 `D:\tools\admin-assistant\`）再接入宿主时，**三个 exe 要一并复制**：只放旧的 `admin-assistant.exe` 会让 `im-archive` 与 `memory` server 连不上（报错的鉴别见 [host-config/README.md](host-config/README.md) 与 [04-经验与避坑清单.md](04-经验与避坑清单.md) B30）。
3. **检查**：`npm run typecheck`、`npm test`、`npm run test:artifact`（真实拉起三个产物做 stdio 冒烟，断言 8 / 13 / 5 工具）；开发时可用 `npm run start` / `npm run start:im` / `npm run start:memory` 直接运行三个 server。`npm run package:release`（需先构建）输出 `dist/Auxia-<版本>-win-x64.zip` 与 `dist/SHA256SUMS.txt`；推送 `v*` tag（或在 Actions 页面手动运行 `workflow_dispatch`）会触发 `.github/workflows/release.yml` 自动构建并发布 GitHub Release。
4. **配置行政助手**：写 `~/.admin-assistant/config.json`（或用环境变量 `AA_CONFIG` 指向别处）。两个行政 server（`admin-assistant` 与 `im-archive`）读同一份配置，各自只校验本域段。凭据不写进配置，只写引用：

   ```json
   {
     "inboxProjectRoot": "D:/Projects/Inbox",
     "accounts": [
       {
         "id": "gmail-main",
         "provider": "imap",
         "address": "someone@gmail.com",
         "imap": { "host": "imap.gmail.com", "port": 993, "secure": true, "user": "someone@gmail.com" },
         "secretRef": { "type": "file", "path": "~/.admin-assistant/tokens/gmail-app-password.txt" },
         "sync": { "lookbackDays": 105, "maxAttachmentMB": 25, "batchSize": 20 }
       }
     ],
     "wechat": { "sourceDirs": [], "layout": "3x", "backupPolicy": { "lookbackDays": 60 } },
     "qq": {
       "sourceDirs": ["~/Documents/Tencent Files/<QQ号>"],
       "backupPolicy": { "lookbackDays": 60 },
       "excludedDirs": []
     }
   }
   ```

5. **授权邮箱**：Gmail 与 QQ 用应用专用密码 / 授权码，写进 `secretRef` 指向的本地文件即可；Outlook 只能走 OAuth，运行 `npm run auth -- <账号 id>` 完成一次浏览器登录。学校 / 公司账号改用 `provider: "m365"`，用设备码（`mail_auth` / `npm run auth -- <账号 id>` / `admin-assistant.exe --auth <账号 id>`）或回环备用（加 `--loopback` 或 `mail_auth` 的 `method: "loopback"`）授权；被拦下（提示“需要管理员批准”）时，见下文「学校 / 公司账号（微软 365）」一节；QQ / Gmail / Microsoft 365 的完整 IMAP 配置教程见 [06-邮箱IMAP配置教程.md](06-邮箱IMAP配置教程.md)（冲突时以教程为准）。
6. **挂载宿主**：把 `docs/host-config/` 里对应宿主的示例合并进宿主配置，三个 server（`admin-assistant`、`im-archive`、`memory`）各一条。未加 `im-archive` 条目时，微信 / QQ 12 个工具不可用，邮箱 8 个工具照常。
7. **记忆 server 零配置**：默认读 `~/.memory-mcp/config.json`（`MEMORY_MCP_CONFIG` 可覆盖路径），文件缺失时用默认值；项目身份每次调用按 `MEMORY_PROJECT_ROOT` → MCP roots → cwd（带安全检查）解析，失败即报错不回落，可选 env `MEMORY_PROJECT_ROOT` 显式指定当前项目根；`projectSubdir` 默认 `.memory`，`projectRoot` 字段已废弃（仅兼容解析与旧目录检测提示）；旧 `<projectRoot>/memory/`、`<projectRoot>/<project>/memory/` 不自动迁移。

## 状态

- **已实现**（代码完成，自动化测试通过）：M0 骨架与接入、M1 归档三件套（邮箱 + 微信文件 + 记忆）、1.5 阶段（独立记忆 server、记忆直接写入、微信聊天人工投递）、M1.6（Microsoft 365 学校 / 公司邮箱 `provider: "m365"` + `mail_auth` 设备码 / 回环授权）、1.6 阶段（QQ 文件归档 + QQ 聊天人工投递、微信 / QQ 首次归档基线 60 天）、1.7 阶段（拆分为三个 MCP server：邮箱 `admin-assistant` 8 工具、IM 归档 `im-archive` 13 工具、记忆 `memory` 5 工具，共 26 工具；工具名不变；共用配置与归档根、按域分权校验、归档数据零迁移）。
- **待真机验证**：三个邮箱与 Microsoft 365 真实账号的授权与同步（含设备码 / 回环、租户策略与回调地址）、真实微信目录与 QQ 目录的过滤结果（QQ 目录结构与导出格式未真机验证，填 `qq.sourceDirs` 后跑 `qq_archive`）、WorkBuddy 桌面端接入、三家宿主同时挂载三个 server。
- **未开始**：M2（凭据、登录与 Browser Use）与 M3（打磨：可选的新邮件轮询——默认关闭、需用户显式开启、不触发归档——记忆提醒等）。

详细进度、真机验收清单与已知问题见本页下半部分。

## 文档

| 文档 | 用途 | 什么时候读 |
|---|---|---|
| 本页下半部分 | 当前状态、配置、三 server 拆分、邮箱同步、微信与 QQ 备份、记忆 server、真机验收清单、已知问题 | 配置、排查与验收时 |
| [host-config/README.md](host-config/README.md) | 三家宿主接入配置示例、字段依据与实测结论 | 接入宿主或排查 MCP 连接时 |
| [06-邮箱IMAP配置教程.md](06-邮箱IMAP配置教程.md) | QQ 邮箱 / Gmail / Microsoft 365 的 IMAP 配置教程（凭据、服务器、授权、排错；邮件账号配置以本教程为准） | 配置邮箱账号、生成凭据或排查登录 / 限速问题时 |
| [01-需求基线.md](01-需求基线.md) | 决策台账 D1–D49、五项需求的验收要点、能力契约 C1–C8、明确不做清单 | **开发前必读**，是唯一事实来源 |
| [02-架构方案.md](02-架构方案.md) | 目录布局（三个 server / 三产物）、工具清单（8 + 13 + 5，共 26）、三家宿主接入配置、技术选型、里程碑、待实测清单 | **开发前必读** |
| [03-开发任务书.md](03-开发任务书.md) | 本阶段范围、硬约束、验收标准、禁止事项、回报方式 | 接手开发时先读这份 |
| [04-经验与避坑清单.md](04-经验与避坑清单.md) | 调研踩过的坑、B1–B45 共 45 条技术踩坑、流程经验 | **动手前扫一遍**，能省掉大量返工 |
| [05-1.5阶段方案.md](05-1.5阶段方案.md) | 1.5 阶段方案（独立记忆 server、记忆直接写入、微信聊天人工投递） | 1.5 阶段实现与验收依据 |
| [05-1.6阶段方案.md](05-1.6阶段方案.md) | 1.6 阶段方案（QQ 归档 + 聊天人工投递、首次归档基线、微信 / QQ 首次窗口 105 → 60 天） | 1.6 阶段实现与验收依据 |
| [05-1.7阶段方案.md](05-1.7阶段方案.md) | 1.7 阶段方案（拆分为三个 MCP server：邮箱 `admin-assistant` 8 工具、IM 归档 `im-archive` 13 工具、记忆 `memory` 5 工具；共用配置与归档根、按域分权校验、v0.3.0 一次性破坏性切换） | 1.7 阶段实现与验收依据 |
| [05-MVP修订方案.md](05-MVP修订方案.md) | 历史方案记录（2026-12-26 MVP 修订） | 与当前基线冲突处，以 01–04 与 05-1.5 / 05-1.6 / 05-1.7阶段方案 为准 |
| [99-变更记录.md](99-变更记录.md) | 需求 / 架构文档的每次修改记录 | 想知道“为什么是这样”时读 |

---

## 实现说明（M0 + M1 + 1.5 阶段 + 1.6 阶段 + 1.7 阶段）

### 当前状态

**当前状态**：M0（骨架与接入）+ M1（归档三件套）+ **1.5 阶段（独立记忆 server、记忆直接写入、微信聊天人工投递）** + **M1.6（Microsoft 365 学校 / 公司邮箱接入）** + **1.6 阶段（QQ 归档 + 首次归档基线）** + **1.7 阶段（拆分为三个 MCP server）**均已编码完成。其中 2026-12-26 MVP 修订的代码已通过 `npm run typecheck` 与 `npm test`（当时 180 项通过，1 项真实账号集成测试按设计跳过，提交范围 `38e23f7`..`b38a167`，另有 `1494c92`、`3f16ff4` 为复查修复），并已用 Node SEA 打包 `dist/admin-assistant.exe`（当时 17 工具，另一台电脑上的 exe 待替换）；1.5 阶段、M1.6、1.6 阶段与 1.7 阶段的实现见下文与 [docs/05-1.5阶段方案.md](05-1.5阶段方案.md)、[docs/05-1.6阶段方案.md](05-1.6阶段方案.md)、[docs/05-1.7阶段方案.md](05-1.7阶段方案.md)，全量检查、三产物打包（`dist/admin-assistant.exe` + `dist/im-archive.exe` + `dist/memory-mcp.exe`）与 `npm run test:artifact`（要求邮箱 8 工具 + IM 归档 13 工具 + 记忆 server 5 工具）由验证环节执行。M2（凭据与登录）与 M3（打磨）**未开始**。

- **1.7 阶段已实现（代码与自动化测试通过；三 server 同时挂载待手工验证）**：拆分为三个 MCP server（同一仓库、共 26 工具）——邮箱管理 `admin-assistant`（**8** 工具：`status` + `mail_sync` / `mail_list` / `mail_search` / `mail_delete` / `mail_export` / `mail_auth` + `memory_handoff`）、IM 归档 `im-archive`（**13** 工具：`status` + `wechat_*` 6 + `qq_*` 6）、记忆 `memory`（**5** 工具，不变）；工具名一律不变，只换所属 server。两个行政 server 共用同一份 `~/.admin-assistant/config.json`（`AA_CONFIG` / `AA_HOME`）与同一微信 / QQ 归档根 `<inboxProjectRoot>/resources/文档汇总/{wechat,qq}`（1.9 阶段起邮件归档根由 `mailArchiveRoot` 决定，为 `<mailArchiveRoot>/mail`，与微信 / QQ 不再同一根；未配置时项目内旧 `mail/` 仅供只读回退、归档被拒绝，旧归档不迁移），校验按域分权；归档数据、基线文件（`archive-state.json`）与清单**零迁移**，旧 `config.json` 不改即可让两个 server 同时工作。共用层抽到 `packages/admin-shared/`（记忆 server 不 import）；IM 包 `packages/im-archive/`。v0.3.0 为**一次性破坏性切换**，不做过渡双跑：宿主需新增一条 `im-archive` 配置（示例见 `docs/host-config/`），未加则微信 / QQ 12 个工具不可用、邮箱 8 个不受影响；三个 exe 需一并复制到安装目录。
- **1.6 阶段已实现（代码与自动化测试通过，QQ 真机行为待验证）**：新增 QQ 归档 6 个工具（`qq_archive` / `qq_list` / `qq_export` / `qq_delete` / `qq_note` / `qq_chat_import`），行政助手工具数 14 → **20**（记忆 server 仍 5 个，合计 25）；QQ 文件归档只读复制已下载的文档与图片，类型白名单与排除规则与微信一致并补 QQ 特有项；QQ 聊天记录仅人工投递；微信与 QQ 首次归档窗口 105 → **60 天**，窗口语义改为「首次全量 + 增量基线」（`<归档根>/<平台>/derived/archive-state.json`，之后只补首次归档日之后新增或变化的文件，显式 `lookbackDays` 覆盖基线且不改基线文件，基线损坏拒绝归档并报中文错误）；共享核心抽到 `src/core/archive/{csv,copy,walk,state}.ts`；邮箱同步窗口仍为 105 天（仅在用户明确请求归档时适用）。
- **1.5 阶段已实现（代码，待验证）**：记忆拆为独立、中立的 MCP server `memory`（5 工具；行政助手 `admin-assistant` 20 工具，含 `mail_auth` 与 `qq_*`）；`memory_write` 直接落盘（add / update / delete，一次 1–20 条整批预检，超限或任一条不合格整批拒绝、不静默丢弃），外部来源强制 `source_path` 并带 `trust: untrusted`，delete 与 `memory_compact` 软删除到 `.trash/` 可回滚；常驻索引上限 **300 行 / 25KB**（无条目数上限）；记忆默认中立路径 `~/.memory-mcp/`（全局跨项目共用）、项目层 `<项目根>/.memory/`（1.10 阶段起各项目独立、互不可见、不共用），旧路径只给一次性提示、不自动迁移；`memory_handoff` 只把候选条目脱敏后落盘到 `~/.admin-assistant/handoff/`，行政助手不读写记忆文件；`wechat_chat_import` 仅人工投递聊天记录（原样落盘 `wechat/raw/chat/<YYYY-MM>/` + 月 `manifest.csv`，硬拒绝数据库文件、`db_storage`、`wechat.sourceDirs` 内路径、非 `.txt/.md/.log` 与超 5 MB，不返回正文）；双产物 `dist/admin-assistant.exe` + `dist/memory-mcp.exe`。
- **M0/M1 已实现（代码与自动化测试通过，真机行为待验证）**：邮箱只扫收件箱、首次 / 回退全量的时间窗口与三家原生过滤（仅在用户显式请求归档时执行；默认不归档）、下载前判重、分批续传 / 取消 / 进度、附件大小上限、QQ 限速默认值（1–3 秒随机）与批量拉取、按条件批量删除本地归档、配置热加载、入库日期回退链与主题 GB18030 兜底；微信首次 60 天 + 基线语义 + 文档 / 图片类型白名单与 `wechat.backupPolicy`；记忆过期条目默认不返回；`project` 参数语义在 1.10 阶段改为仅确认 / 兜底当前项目根（子项目命名空间已删除）；授权命令遇"需要管理员批准"给出学校 / 公司账号提示。
- **M1.6 已实现（代码与自动化测试通过，真机行为待验证）**：`provider: "m365"`（IMAP + XOAUTH2，默认 `outlook.office365.com:993`，`address` 必填，可选 `imap` 覆盖，不要求 `secretRef`）；`mail_auth` 设备码（默认 `method: "device"`）与回环备用（`method: "loopback"`，手动授权码 + PKCE，默认回调 `http://127.0.0.1:<端口>`，`oauth.redirectHost` / `oauth.redirectPort` 可配）；CLI / exe `--auth <账号 id> [--loopback]`；12 个轮询状态；令牌只落 `~/.admin-assistant/tokens/<accountId>.json`（0600 + 原子写）；`AA_UNATTENDED` 下拒绝 `mail_auth`。
- **已实现、待真机验证**：Gmail 应用专用密码 + IMAP 登录与同步、Outlook 登录与令牌续期、Microsoft 365 学校 / 公司账号授权（`etud.univ-evry.fr` 等，设备码与回环、租户条件访问策略与回调地址）、本地代理链路、QQ 新限速下的真实同步表现、微信真实目录（约 37.6 GB）过滤结果、QQ 目录结构与导出格式（本阶段以仿真目录测试为准，填 `qq.sourceDirs` 后跑 `qq_archive` 待用户执行）、三家宿主接入（WorkBuddy 桌面端未验证）。

### 源码布局

```
packages/
  shared/                共享层（脱敏、无人值守拒绝原语、中立只读规则常量）
  admin-shared/          两个行政 server 共用层（config-file / validate / paths / guard / audit / runtime / status-core；记忆 server 不 import）
  im-archive/            IM 归档 server（13 工具；wechat/、qq/、共用 archive/ 核心、tests/）
  memory-mcp/            独立、中立的记忆 MCP server（5 工具，不依赖行政助手任何模块）
src/
  index.ts  server.ts    装配 ToolCtx 与邮箱工具 → 邮箱 stdio MCP server（8 工具，含 --auth）
  core/                  config（凭据只允许引用）/ paths / audit / guard（薄委托到 admin-shared）
  tools/                 status / mail / handoff 三个 registrar（含 memory_handoff）
  mail/                  邮箱归档引擎
  cli/auth.ts            交互式授权入口（OAuth / 设备码 / 回环 / IMAP 授权码指引）
tests/                   core / mail / memory / smoke（微信 / QQ 测试在 packages/im-archive/tests/）
scripts/build.mjs        esbuild 单文件 + Node SEA 打包（三个 target）
docs/host-config/        三家宿主接入配置示例与字段依据（三个 server）
```

### 三 server 拆分

- **归属**：邮箱管理 `admin-assistant`（`src/`，8 工具，产物 `dist/admin-assistant.exe`）只负责 `status` + `mail_*` 6 + `memory_handoff`；IM 归档 `im-archive`（`packages/im-archive/`，13 工具，产物 `dist/im-archive.exe`）只负责 `status` + `wechat_*` 6 + `qq_*` 6；记忆 `memory`（`packages/memory-mcp/`，5 工具，产物 `dist/memory-mcp.exe`）不变。工具名一律未变，只是所属 server 变了；微信与 QQ 继续共用共享归档核心，同一能力不写第二套逻辑。
- **共用配置与归档根**：两个行政 server 读同一份 `~/.admin-assistant/config.json`（同一 `AA_CONFIG` / `AA_HOME`）与微信 / QQ 归档根 `<inboxProjectRoot>/resources/文档汇总/{wechat,qq}`，**按域分权校验**：邮箱只强制 `inboxProjectRoot` + `accounts`；IM 只强制 `inboxProjectRoot` + `wechat`（`qq` 仍可选）。对方段缺失或非法不影响本 server；1.9 阶段起邮件归档根由 `mailArchiveRoot` 决定（`<mailArchiveRoot>/mail`），与微信 / QQ 不再同一根；未配置 `mailArchiveRoot` 时项目内旧 `mail/` 仅供只读工具回退、归档会被拒绝，旧归档不自动迁移；归档数据、基线文件与清单零迁移。
- **`status` 拆分**：两个 server 各有一个 `status`（同名，靠宿主前缀区分，如 `mcp__admin-assistant__status` / `mcp__im-archive__status`）。邮箱报配置、归档根（含 `mailRoot` / `mailRootSource`：`'config' | 'legacy'`）、mail 索引、账号 token 健康与同步状态；IM 报配置、归档根、wechat / qq 目录与两个 `derived/archive-state.json` 的基线状态（`baseline.wechat` / `baseline.qq`）。
- **`memory_handoff` 归属**：只在邮箱 server（`admin-assistant`），不重复注册；IM server 不含任何桥接代码，记忆 server 保持中立（不 import `admin-shared`）。
- **拒绝名单按 server 注入**：无人值守拒绝名单由各 server 的参数注入——邮箱保留 `browser_submit` / `mail_auth` / `mail_sync`（仅 `mode === 'archive'` 时拒绝，search 不受限） / `login_*`；IM 无交互授权工具，名单为空；记忆 server 仍走自己的拒绝策略（`memory_write` delete 模式与 `memory_compact`）。

### 已实现工具（三个 server，共 26 个）

| server | 工具 |
|---|---|
| 邮箱管理 `admin-assistant`（8 个） | `status`；`mail_sync` / `mail_list` / `mail_search` / `mail_delete` / `mail_export` / `mail_auth`；`memory_handoff` |
| IM 归档 `im-archive`（13 个） | `status`；`wechat_archive` / `wechat_list` / `wechat_export` / `wechat_delete` / `wechat_note` / `wechat_chat_import`；`qq_archive` / `qq_list` / `qq_export` / `qq_delete` / `qq_note` / `qq_chat_import` |
| 记忆 `memory`（5 个，独立、中立） | `memory_index` / `memory_read` / `memory_search` / `memory_write` / `memory_compact` |

工具只返回**文件路径 + 短摘要**；外部内容（邮件正文、微信与 QQ 文件及聊天片段）一律标记为不可信；删除只动本地归档；两个行政 server 都不读写记忆文件，桥接只落 handoff JSON。

### 检查与构建

| 命令 | 作用 |
|---|---|
| `npm run typecheck` | `tsc --noEmit` |
| `npm test` | vitest 全量 |
| `npm run build` | 打包三产物：`dist/admin-assistant.exe`、`dist/im-archive.exe` 与 `dist/memory-mcp.exe`（Node SEA，自包含）；SEA 不可用时退化为 `dist/index.cjs` + `dist/admin-assistant.cmd`、`dist/index-im.cjs` + `dist/im-archive.cmd`、`dist/index-memory.cjs` + `dist/memory-mcp.cmd` |
| `npm run test:artifact` | 真实 spawn 三个产物的 stdio 冒烟（邮箱 8 工具 + IM 归档 13 工具 + 记忆 5 工具） |
| `npm run start` / `npm run start:im` / `npm run start:memory` | 以 Node 直接运行三个 server（`dist/index.cjs` / `dist/index-im.cjs` / `dist/index-memory.cjs`，开发用） |
| `npm run auth -- <accountId> [--client-id <GUID>] [--device \| --loopback]` | 交互式授权（`outlook` 走回环地址，缺客户端 ID 时打印注册步骤并提示粘贴 GUID，非交互可用 `--client-id`；`m365` 默认设备码，`--loopback` 走回环备用；IMAP 按 `imap.host` 输出 QQ / Gmail / 通用授权指引），不回显任何凭据 |

### 配置

**行政助手**：`~/.admin-assistant/config.json`（或用 `AA_CONFIG` 指向别处）：`inboxProjectRoot`、可选顶层 `proxy`、可选顶层 `mailArchiveRoot`（邮件归档根，绝对路径，支持 `~` 展开；拒绝指向或位于 `wechat/raw`、`qq/raw`、`wechat.sourceDirs`、`qq.sourceDirs`、`~/.admin-assistant/tokens` 内的路径）、`accounts[]`（`id` / `provider` / `secretRef` / `imap` / `oauth` / `sync` / `rateLimit` / `proxy`）、`wechat.sourceDirs` + `wechat.layout` + 可选 `wechat.backupPolicy`、可选 `qq` 段（`sourceDirs` 缺省空数组；`backupPolicy.lookbackDays` 默认 60 / `allowedExtensions`；可选 `excludedDirs` 追加到 QQ 默认排除目录；旧 `config.json` 不写 `qq` 仍有效）。**同一份配置同时供两个行政 server（`admin-assistant` 与 `im-archive`）读取，校验按域分权**：邮箱只强制 `inboxProjectRoot` + `accounts`，IM 只强制 `inboxProjectRoot` + `wechat`（`qq` 可选），对方段缺失或写错都不影响本 server。原 `memory` / `memoryProjectRoot` 字段已随记忆拆为独立 server 而废弃（旧 `config.json` 仍可加载与通过校验，但行政助手不再使用，记忆请配置在记忆 server 的配置里）。

- **邮箱配置教程**：QQ / Gmail / Microsoft 365 的完整 IMAP 配置步骤、凭据文件格式、服务器参数与排错清单见 [06-邮箱IMAP配置教程.md](06-邮箱IMAP配置教程.md)；邮件账号配置以该教程为准，与本节冲突时按教程执行。
- **配置热加载**：改完 `config.json` 后**无需重启 MCP 服务**。每次工具调用前按配置文件修改时间与大小检查，变化则重新加载并校验；新配置无效时沿用上次有效配置，并在 `status()` 的 `config.reload_error` 报告原因（`status()` 同时给出 `config.loaded_at` 与 `config.mtime`）。
- **凭据只写引用**：`secretRef: { "type": "file" | "env", ... }`。配置文件里出现 `password` / `token` / `授权码` 这类内联键会直接校验失败。
- OAuth 账号的 token 落 `~/.admin-assistant/tokens/<id>.json`；续期失败会写 `refresh_failed` 标记，`status()` 显式告警。
- **Gmail**：若客户端支持 OAuth 可优先用 OAuth；本工具两种都支持——`provider: "imap"` + 应用专用密码（配置最简单，不必建 Google Cloud 项目，和 QQ 授权码一样简单），或 `provider: "gmail"` OAuth（需要 Google Cloud 项目与系统级代理）。注意：自 2025 年 1 月起 Google 网页设置里不再有 IMAP 开关（IMAP 始终开启）；自 2025 年 3 月 14 日起不能用 Google 账号密码登录，只能 OAuth 或应用专用密码。应用专用密码步骤：
  1. 在 Google 账号中开启两步验证；
  2. 打开 Google 账号页「安全性 → 应用专用密码」生成 16 位应用专用密码；
  3. 去掉空格后写入 `secretRef` 指向的本地文件（可为纯文本，或 JSON `{"authCode": "<密码>"}`；如 `~/.admin-assistant/tokens/gmail-1.json`；建议权限仅本人可读）或环境变量，**不要写进 `config.json`，也不要发给模型**；
  4. 配置示例如下（`wechat` 等其它字段按原约定补全；限速等推荐参数见配置教程）：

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
        "secretRef": { "type": "file", "path": "~/.admin-assistant/tokens/gmail-app-password.txt" },
        "sync": { "lookbackDays": 105, "maxAttachmentMB": 25, "batchSize": 20 }
      }
    ],
    "wechat": { "sourceDirs": [], "layout": "3x", "backupPolicy": { "lookbackDays": 60 } }
  }
  ```

- **Outlook 只能走 OAuth**：个人 Outlook.com / Hotmail / Live 账号与 Microsoft 365 工作 / 学校账号都已强制关闭 IMAP 的密码登录（账号密码和应用密码都登不上）。个人账号或**已有自建应用注册**的用户用 `provider: "outlook"`（走 Microsoft Graph，需注册一个微软应用）；**学校 / 公司账号**改用下文「学校 / 公司账号（微软 365）」的 `provider: "m365"`（IMAP + XOAUTH2，不需要注册应用）。授权后令牌有效期 90 天，每次使用会自动换发新令牌；只要 90 天内用过一次就不必重新登录。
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
          "oauth": { "clientId": "xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx" },
          "sync": { "since": "2026-09-11" }
        }
      ],
      "wechat": { "sourceDirs": [], "layout": "3x" }
    }
    ```
  - 运行 `npm run auth -- outlook-main` 完成浏览器登录；缺客户端 ID 时会打印注册步骤并提示粘贴（直接回车退出）。非交互场景可用 `npm run auth -- outlook-main --client-id <应用程序(客户端) ID>`。
  - 个人账号登录 entra.microsoft.com 时若提示没有目录 / 租户，按页面引导创建一个（免费）；创建时是否需要额外验证（如手机号）没查到确切说法，以页面为准。
  - 浏览器登录页本身也必须能访问 `login.microsoftonline.com`：本机直连不通时，除了在配置里加 `"proxy"`，还要确认浏览器的系统代理已开启（否则终端请求能走代理，浏览器仍打不开登录页）。

- **本地代理**：顶层 `"proxy": "http://127.0.0.1:7890"` 可选，账号级同名字段可覆盖；仅支持 `http` / `https` / `socks` / `socks4` / `socks4a` / `socks5` 的无认证本地代理，带用户名或密码的代理地址会被配置校验拒绝（明文凭据不得写入配置）。
  - 走代理的流量：`provider: "imap"` 与 `provider: "m365"` 账号的 IMAP 连接；Outlook / m365 的 MSAL 登录与令牌请求。
  - 不走代理：Microsoft Graph 数据请求（本机可直连，本轮不强制走代理）；Gmail OAuth / API 请求与 Graph 一样保持系统原有网络路径。
  - 国内直连 `imap.gmail.com` 不通时，配置本地代理即可；同一代理配置也会让 Outlook 的 MSAL 登录经代理（`login.microsoftonline.com` 直连不通时同样受益）。
- **企业 / 学校 Google 账号**：若管理员禁用了应用专用密码，可改用原有 OAuth provider（`provider: "gmail"`），该路径需要系统级代理。

**记忆 server 配置**：记忆 server 独立于行政助手，使用自己的配置 `~/.memory-mcp/config.json`（环境变量 `MEMORY_MCP_CONFIG` 可覆盖路径，缺失时用默认值，零配置可用），**不读行政助手的 `config.json`**；字段见下文「记忆 server（独立、中立）」。

### 邮箱同步：时间窗口、续传、判重与删除

- **默认不归档、无后台自动同步**：`mail_sync` 默认 `mode: "search"`，只向邮箱查询元数据（主题 / 发件人 / 收件人 / 日期 / 是否有附件 / 远端 ID / 是否已归档），不下载正文与附件、不写归档文件、不创建目录、不写 `index.db`、不推进游标；不会自动首次全量或后台同步。`mode: "search"` 另支持 `from` / `subject` / `keyword` / `limit`（默认 50、上限 200）；Gmail（OAuth 路径）元数据检索无法得知附件，`hasAttachments` 固定为 `false`（Outlook / IMAP 正常）。只有用户明确要求时才归档：必须显式传 `mode: "archive"`，且归档目录为用户确认过的全局绝对路径（`archiveDir` 参数或已记住的配置 `mailArchiveRoot`；支持 `~` 展开，校验拒绝指向或位于 `wechat/raw`、`qq/raw`、`wechat.sourceDirs`、`qq.sourceDirs`、`~/.admin-assistant/tokens` 内的路径），缺失时返回 `need_archive_dir` 要求先向用户询问，零副作用；归档目录首次询问用户确认后，校验通过即在开始归档前写回 `~/.admin-assistant/config.json` 的 `mailArchiveRoot` 记住并自动沿用，直到用户再次修改；`AA_UNATTENDED` 下归档被拒绝（仅 `mode: "archive"`，search 不受限）；`mode: "archive"` 另支持 `ids`（远端 ID 数组 1–50）精确归档少量邮件；未配置 `mailArchiveRoot` 时只读工具（`mail_list` / `mail_search` / `mail_delete` / `mail_export`）仍读旧的项目内归档根 `<inboxProjectRoot>/resources/文档汇总/mail`，旧归档不会自动迁移。

- **`mail_sync` 可选入参**（调用参数优先于账号 `sync` 配置）：

  | 参数 | 含义 |
  |---|---|
  | `mode` | `"search"`（默认）只查元数据、零落盘；`"archive"` 仅在用户明确要求时使用，需已确认的全局归档目录（`archiveDir` 或 `mailArchiveRoot`），缺失返回 `need_archive_dir`；`AA_UNATTENDED` 下仅拒绝归档模式，search 不受限 |
  | `account` | 指定账号 id（可省略） |
  | `since` | `YYYY-MM-DD`，只处理这天及之后收到的邮件（含当日边界按各平台原生语义） |
  | `until` | `YYYY-MM-DD`，不处理这天之后收到的邮件，用于补一段历史 |
  | `from` | 发件人筛选，仅 `mode: "search"` |
  | `subject` | 主题筛选，仅 `mode: "search"` |
  | `keyword` | 关键词筛选，仅 `mode: "search"` |
  | `limit` | 返回数量上限（整数 1–200，默认 50），仅 `mode: "search"` |
  | `lookbackDays` | 回溯天数，不小于 0 的整数；默认 **105**（首次归档默认窗口，仅 `mode: "archive"` 时适用），`0` 表示不设下界（全量）；与 `since` 同时给出时 `since` 优先 |
  | `maxMessages` | 本次调用每个账号最多处理的邮件数，默认 **200**，范围 1–5000（仅 `mode: "archive"`） |
  | `restart` | 布尔值，默认 `false`；`true` 丢弃该账号未完成的续传进度并重新开始（仅 `mode: "archive"`） |
  | `ids` | 远端邮件 ID 数组（1–50），仅在 `mode: "archive"` 下精确归档少量邮件；`ids` 模式不计算基线 |
  | `archiveDir` | 全局归档目录（绝对路径，支持 `~` 展开；校验拒绝 `wechat/raw`、`qq/raw`、`wechat.sourceDirs`、`qq.sourceDirs`、`~/.admin-assistant/tokens` 内路径）；校验通过后、开始归档前写回 `~/.admin-assistant/config.json` 的 `mailArchiveRoot` 并热加载，下次自动沿用 |

  - 时间窗口只约束**首次全量**与**游标失效后的回退全量**（**仅在用户明确要求归档时执行**）；正常增量同步永远不受窗口限制（避免漏新邮件）。默认不归档、无后台自动同步；105 天是首次归档默认窗口，再次归档另按 `archive_baseline`（目标目录已归档邮件时间段）做增量基线。
  - **再次全量归档的增量基线**（`ids` 模式不计算基线）：先查 `<mailArchiveRoot>/mail/index.db` 的 `messages` 按账号 `MAX(date)`；`index.db` 缺失、该账号无记录、表缺失或库损坏时回退扫描 `<safeFileStem(accountId)>/YYYY-MM/` 目录推算；在该 `archive_baseline` 基线上增量只补新邮件、不重复；显式 `since` / `lookbackDays` 优先；窗口语义不变（只约束首次全量与游标失效回退全量，正常增量不受限；只扫收件箱）。
  - 日期按服务器收到时间理解：Gmail 全量用 `q=after:` / `before:`，IMAP 用 `UID SEARCH SINCE` / `BEFORE`，Outlook 在轻量元数据上按 `receivedDateTime` 本地过滤。IMAP 的 `SINCE` 与邮件头日期可能差几封，属正常现象。
  - **分批续传**（仅 `mode: "archive"`）：每次调用每个账号最多处理 `maxMessages` 封（默认 200），整次调用总时长不超过 20 秒即返回；长邮箱首次同步需要**多次调用**；`mode: "search"` 无进度状态、即时返回、不做续传。返回里每个账号有 `completed` / `processed` / `remaining`，顶层 `hasMore` 表示是否还有未完成的同步（并附 `hint`）；预算用尽或被取消时保留进度、不写正式游标，下次**显式**以 `mode: "archive"` 调用 `mail_sync` 时从断点续传（不重复处理已完成 ID；不做后台自动续传），`restart: true` 可丢弃进度重来。`status()` 的账号项 `incompleteSync` 显示未完成的同步。
  - **慢邮件不卡死**（IMAP / m365，`mode: "archive"`）：批量取信有 10 秒软超时，到点中断连接，已完整取回的邮件即使超出时间预算也照常归档；未取回的慢邮件改为按 64KB 一块的分段取信（`BODY.PEEK[]<start.len>`），原始字节缓存在 `~/.admin-assistant/mail-partial/`、偏移写入续传状态，下次显式以 `mode: "archive"` 调用 `mail_sync` 时从上次偏移继续直到取完，不会反复整封重下同一封。返回里账号项的 `partial`（`uid` / `received_bytes` / `total_bytes`）显示分段进度；完成后清理缓存文件。
  - **下载前判重**：索引里记录“账号 + 平台 + 远端消息 ID → 已归档”。下载前先查映射，已归档的邮件直接跳过、不产生流量（汇总字段 `preSkipped`）；旧归档首次仍会下载一遍，入库判重后补上映射。用 `mail_delete` 删掉的邮件会重新从服务器取回。
  - 账号 `sync` 配置：`lookbackDays`（默认 105，仅在用户明确要求归档时适用，`0` 为全量）、`since`、`until`（均为 `YYYY-MM-DD`）、`maxAttachmentMB`（大于 0 的数，可选，默认不限制；单个附件超限时在写入中停止并删除已写部分、跳过该附件并计数 `skippedAttachments`，正文照常归档）、`batchSize`（IMAP 每批拉取的邮件数，默认 20，1–100）。
  - 账号 `rateLimit` 配置（IMAP）：`minIntervalMs` / `maxIntervalMs` 为请求前随机间隔，`backoffBaseMs` / `backoffMaxMs` 为遇 550 限频时的指数退避起点与上限，`maxRetries` 为限频重试次数（0–10）。默认值：QQ 主机 `imap.qq.com` 为 **1–3 秒随机**、退避 **60–300 秒**、重试 **3 次**；其它主机默认**不等待**（0–0），退避 1–30 秒、重试 3 次。按 [06-邮箱IMAP配置教程.md](06-邮箱IMAP配置教程.md) 建议，首次同步可在账号配置里显式设置秒级间隔：QQ `600–1200` 毫秒、Gmail `300–600` 毫秒、`maxRetries: 4`。示例：

    ```json
    {
      "inboxProjectRoot": "D:/项目/收件箱",
      "accounts": [
        {
          "id": "qq-main",
          "provider": "imap",
          "address": "someone@qq.com",
          "imap": { "host": "imap.qq.com", "port": 993, "secure": true, "user": "someone@qq.com" },
          "secretRef": { "type": "file", "path": "~/.admin-assistant/tokens/qq-auth-code.txt" },
          "sync": { "lookbackDays": 105, "maxAttachmentMB": 25, "batchSize": 20 },
          "rateLimit": { "minIntervalMs": 600, "maxIntervalMs": 1200, "maxRetries": 4 }
        }
      ],
      "wechat": { "sourceDirs": [], "layout": "3x" }
    }
    ```

- **`mail_list` 的 `since` / `until`** 只过滤本地已归档的索引（`YYYY-MM-DD` 或 ISO 8601，UTC 比较，含当日），不会去邮箱取邮件。
- **`mail_delete` 两种互斥用法**（二选一，只删本地，绝不调用邮箱 API、不动邮箱原件）：
  - 按 msgid：`ids`（来自 `mail_list` / `mail_search` 的 `id` 字段），单次最多 **200** 个。
  - 按账号与日期：`before` 必填（`YYYY-MM-DD`，删除这天之前收到的本地归档，当日不删）、`account` 可选；可加 `preview: true` 只返回匹配数量与至多 10 条样例（msgid 与日期）再决定，执行时不受 200 个限制。

### 学校 / 公司账号（微软 365）

学校 / 公司邮箱（如学校域名 `etud.univ-evry.fr`）属于 Microsoft 365：IMAP 密码登录已关闭（`outlook.office365.com:993` 返回 `AUTH=XOAUTH2 LOGINDISABLED`），只能走 OAuth。旧做法（把 Thunderbird 应用 ID 填进 `oauth.clientId` 并继续用 `provider: "outlook"`）**是错的**：`outlook` provider 走 Microsoft Graph（`Mail.Read` / `User.Read`），而 Thunderbird 应用身份只声明 IMAP / POP / SMTP 委派权限，拿它去要 Graph 权限会被拒。学校 / 公司账号改用专门的 `provider: "m365"`（IMAP + XOAUTH2），不需要注册应用、不需要 `secretRef`，默认借用 Thunderbird 公共客户端身份。`outlook` provider 仍走 Graph，适合已有自建应用注册的用户（需要 `Mail.Read` + `User.Read` + `offline_access`）。

**最小配置**（`address` 必填，作为 IMAP 登录名；完整 `config.json`）：

```json
{
  "inboxProjectRoot": "D:/Projects/Inbox",
  "accounts": [
    {
      "id": "school-mail",
      "provider": "m365",
      "address": "<你的邮箱>@etud.univ-evry.fr"
    }
  ],
  "wechat": { "sourceDirs": [], "layout": "3x" }
}
```

默认值：IMAP `outlook.office365.com:993`（TLS）；`oauth.clientId` 默认 Thunderbird 公共客户端 `9e5f94bc-e8a4-4e73-b8be-63364c29d753`；`oauth.authority` 默认 `https://login.microsoftonline.com/common`；`oauth.scopes` 默认仅 `https://outlook.office.com/IMAP.AccessAsUser.All` + `offline_access`（最小权限，不含 Graph 权限，收信不需要 `SMTP.Send`）；`oauth.redirectHost` 默认 `127.0.0.1`；`oauth.redirectPort` 默认 `0`（随机端口）。可用 `oauth` / `imap` 覆盖（片段）：

```jsonc
{
  "id": "school-mail",
  "provider": "m365",
  "address": "<你的邮箱>@etud.univ-evry.fr",
  // 可选覆盖；以下为默认值
  "oauth": {
    "clientId": "9e5f94bc-e8a4-4e73-b8be-63364c29d753",
    "authority": "https://login.microsoftonline.com/common",
    "scopes": ["https://outlook.office.com/IMAP.AccessAsUser.All", "offline_access"],
    "redirectHost": "127.0.0.1",
    "redirectPort": 0
  },
  "imap": { "host": "outlook.office365.com", "port": 993, "secure": true, "user": "<你的邮箱>@etud.univ-evry.fr" }
}
```

**授权（必须有人值守）**：主路径设备码（默认 `method: "device"`），备用回环（`method: "loopback"`，手动授权码 + PKCE，已实现）：

- 在宿主里调用 `mail_auth`（`action: "start"`，`account: "<账号 id>"`）：设备码返回 `{ account, user_code, verification_uri, expires_on, message, method, next_step }`，在浏览器打开 `verification_uri` 并输入 `user_code` 登录；回环返回 `{ account, auth_url, method: "loopback", next_step }`（**不自动打开浏览器**），在本机浏览器打开 `auth_url`。回环用 MSAL `getAuthCodeUrl` 生成授权链接，自建 HTTP 服务监听 `oauth.redirectHost`（默认 `127.0.0.1`）与 `oauth.redirectPort`（默认 `0` 随机端口），回调地址为 `http://<host>:<port>`（**默认 `http://127.0.0.1:<端口>`，无尾部斜杠**）；回调校验随机 `state`（常量时间比较，不一致直接拒绝且不换令牌）、只接受一次回调，再用 `acquireTokenByCode` 换取令牌。之后调用 `mail_auth` `action: "poll"`（最多等待 `waitSeconds` 秒，默认 45，范围 0.1–120），`status` 为 `pending` 时继续 poll，`authorized` 即完成。
  - 不用 MSAL 内建回环的原因：`@azure/msal-node` 7.x 内建回环只会生成 `http://localhost:<port>`、不允许指定 `redirectUri`（自定义 loopbackClient 已在 v6 删除）；Thunderbird 当前注册的回调是 `http://127.0.0.1:<随机端口>`，而微软规则是回环只有端口可变、scheme 与主机名必须精确匹配，旧实现会报 `AADSTS50011`。自建应用注册为 `http://localhost` 的用户把 `oauth.redirectHost` 设为 `"localhost"`。
- 终端：`npm run auth -- <账号 id>`（需 Node 与源码）或构建产物 `admin-assistant.exe --auth <账号 id>`（不需要源码与 Node）默认跑设备码；加 `--loopback`（`npm run auth -- <账号 id> --loopback`、`admin-assistant.exe --auth <账号 id> --loopback`）跑回环并打开系统浏览器。终端只打印 `verification_uri` / `user_code` 或 `auth_url` 与 token 路径，不打印令牌。
- `mail_auth` 仅支持 `provider: "m365"` 账号；`AA_UNATTENDED` 下由工具侧本地拒绝并写审计。
- 设备码被租户条件访问策略 / 应用审批策略阻断时（`public_client_blocked` / `blocked_by_policy`），`next_step` 提示改用回环（`method: "loopback"` 或 `--loopback`）或联系管理员。

**轮询状态（共 12 个）与怎么办**：

| `status` | 含义 | 怎么办 |
|---|---|---|
| `pending` | 尚未在浏览器完成登录 | 打开 `verification_uri` / `auth_url` 完成登录后，再调用 `action: "poll"` |
| `authorized` | 授权完成，令牌已保存 | 显式调用 `mail_sync`（`mode: "archive"`）归档 |
| `expired` | 设备码已过期 | 重新调用 `action: "start"` 获取新的 `user_code` |
| `declined` | 用户取消或管理员拒绝 | 如需授权请重新 `action: "start"` |
| `consent_required` | 需要用户同意权限（`AADSTS65001`） | 重新发起并同意权限；无法同意请联系管理员批准 |
| `admin_consent_required` | 需要学校 / 公司 IT 管理员批准（`AADSTS90094`） | 联系 IT 管理员在 Entra ID 批准应用与权限后重新授权 |
| `blocked_by_policy` | 条件访问或应用审批策略阻断（`AADSTS53003` / `AADSTS53002`） | 设备码改用回环；回环仍被拦请管理员放行 |
| `mfa_required` | 需要在浏览器完成多因素认证（`AADSTS50076`） | 在浏览器完成 MFA 后重新授权 |
| `redirect_mismatch` | 应用注册的回调地址不匹配（`AADSTS50011`），回环不可用 | 改用设备码（默认，不加 `--loopback`），或把 `oauth.redirectHost` 设成自己应用注册的回调主机（如 `localhost`）并配置 `oauth.redirectPort` |
| `public_client_blocked` | 租户禁用了设备码流程（`AADSTS7000218`） | 设备码改用回环；回环检查公共客户端流或自建应用配置 `oauth.clientId` |
| `network_error` | 连接 Microsoft 登录服务失败 | 检查网络并配置 `proxy` 后重新发起 |
| `failed` | 其它错误（`message` 为脱敏原因） | 重新 `action: "start"`；仍失败检查网络与代理 |

`action: "start"` 也可能直接失败并返回上述阻断类错误（`public_client_blocked` / `blocked_by_policy` / `network_error` 等，提示同上）。重启宿主会丢失进行中的授权，`poll` 提示没有进行中的授权时请重新 `start`。

**令牌位置**：只落 `~/.admin-assistant/tokens/<accountId>.json`（0600 + 原子写），绝不进入工具输出、模型上下文、日志或错误信息；IMAP 认证失败时强制刷新一次令牌再重试；`refresh_failed` 与网络 / 代理错误分开报告；`status()` 报 token 健康且不回显文件内容。

**代理**：`proxy`（顶层或账号级，如 `http://127.0.0.1:7890`）覆盖 `outlook.office365.com:993` 的 IMAP 连接与 Microsoft 登录 / 令牌请求；带用户名密码的代理地址被拒绝。

前提与风险（如实说明）：

- 依赖微软对白名单内邮件客户端的默认同意策略，**学校可能已改动该策略**；被拦时可能看到“需要管理员批准”（`admin_consent_required` / `AADSTS90094`）或 `consent_required`（`AADSTS65001`），按上表处理，必要时联系学校 IT 管理员。
- **借用 Thunderbird 公共客户端身份不是正规做法**：同意页上显示的应用名是 Thunderbird，不是本工具；对方更换应用身份后即失效，长期应自建应用注册（个人 / 学生免费租户注册受限）。已有自建应用注册的用户可继续用 `provider: "outlook"`（Graph）。
- **设备码可能被学校条件访问策略阻断**（`public_client_blocked` / `blocked_by_policy`），此时改走已实现的回环备用；回环能否通过取决于该应用注册的回调地址形态（Thunderbird 注册的是 `http://127.0.0.1:<随机端口>`），回调不匹配会报 `redirect_mismatch`（`AADSTS50011`），**未真机验证**。
- EWS 自 2026-10 起被 Microsoft 全局禁用（2027-04 完全禁用），不能作为备选；IMAP + OAuth2 目前无退役时间表。
- 被拦时的备选：① 改用回环备用；② 在网页版 Outlook 设置转发到校外邮箱（微软对新租户默认禁止该规则，仅作备选，可发测试信确认）；③ 自己注册应用（默认策略下学生仍需管理员批准，且学校常关闭注册入口）；④ 联系学校 IT 管理员同意。

### 微信备份策略

- 首次只备份最近 **60 天**内（按文件修改时间 `mtime`）的文档与图片，**不设单文件大小上限**；视频、安装包、压缩包等不再备份。默认类型白名单（大小写不敏感）：文档 `.doc` `.docx` `.xls` `.xlsx` `.ppt` `.pptx` `.pdf` `.md` `.txt`；图片 `.jpg` `.jpeg` `.png` `.gif` `.bmp` `.webp` `.tif` `.tiff` `.heic`。
- **首次基线语义**：首次全量按 60 天回溯并写下基线文件 `<归档根>/wechat/derived/archive-state.json`；之后每次运行只补**首次归档日之后新增或变化**的文件，不再回头补更老文件。显式传 `lookbackDays` 为显式窗口（覆盖基线、不修改基线文件，`0` 表示不限）；基线文件损坏时拒绝归档并报中文错误；删除该文件即重置回首次全量。返回新增 `window: { mode: 'first-full' | 'incremental' | 'explicit', minMtimeMs, firstArchiveAtMs, lookbackDaysUsed }`。
- 配置 `wechat.backupPolicy`：`lookbackDays`（默认 60，`0` 表示不限）与 `allowedExtensions`（非空扩展名数组，覆盖默认白名单）；`wechat_archive` 可选入参 `lookbackDays` 覆盖本次调用天数（`0` 表示不限，不修改基线文件）。
- 过滤发生在**复制前**：扩展名不符计入 `excludedByExtension`，超出时间窗口计入 `excludedByAge`；现有缓存、缩略图、`.tmp`、`db_storage`、数据库与变化中文件的排除规则保留。
- 已归档文件**不会自动删除**（需要时用 `wechat_delete`）；去重与月度 `manifest.csv` 保留。两个暂缓项继续暂缓：表情 / 贴图目录是否算图片、是否同时要求月份目录落在窗口内。

### 微信聊天记录归档（仅人工投递）

- **仅人工投递**：`wechat_chat_import` 只接收用户自己复制 / 导出的聊天记录文本（入参 `content` 内联文本或 `filePath` 文本文件，二选一，必填 `group` / `timeRange` / `provider`，可选 `date` 指定归档月份）。不抓取、不读微信数据目录、不接触微信进程 / 数据库 / 窗口。
- **聊天截图**：用户直接提供截图 / 图片时，由模型自行读图把图中文字转写为聊天记录文本，再通过 `content` 投递（`wechat_note` 同理）；工具本身不做 OCR、不保存图片原图，`filePath` 仍只收 `.txt/.md/.log`（传图片路径会提示先读图转写）。
- **原样层落盘**：`wechat/raw/chat/<YYYY-MM>/<会话标签>-<时间戳>-<sha1前8位>.txt` + 月 `manifest.csv`（sha1 / 大小 / 字符数 / 行数 / 来源会话 / 时间范围 / 提供人 / 归档相对路径 / 文件名 / 状态 / 投递时间）；**不改写内容、保留原换行**；同月清单已有相同 sha1 时去重并返回既有路径（`duplicate`）。
- **硬拒绝**：`.db` / `.sqlite*` / `.db-wal` / `.db-shm` / `.db-journal` 等数据库文件、`db_storage` 下路径、位于 `wechat.sourceDirs` 内的路径、非 `.txt/.md/.log` 文本、超过 **5 MB**（不截断），直接报错且不读文件。
- **浏览 / 导出 / 删除**：`wechat_list` 的 `type` 增加 `chat`，`wechat_export` 的 `sourceType` 增加 `export-chat`，`wechat_delete` 覆盖 chat 清单清理。工具**不返回正文**。
- **本阶段不做**：结构化解析（发送人 / 时间戳）、全文检索、OCR；待真机实测 PC 微信多选复制文本格式后再评估。
- 残余风险如实说明：微信个人账号使用协议仍禁止第三方工具读取数据与自动化操作，本方案只做人工投递、不接触微信进程与数据库，只能表述为**低风险**，不能称零风险；聊天记录含第三人个人信息，仅本地最小化存储、可删除、不外发。

### QQ 归档

- **工具**：`qq_archive`（文件归档）、`qq_list` / `qq_export` / `qq_delete`（浏览 / 导出 / 删除本地归档）、`qq_note`（人工片段）、`qq_chat_import`（聊天记录人工投递），共 6 个。
- **文件归档（只读复制）**：只读复制 PC QQ 已下载的文档与图片，不修改 QQ 源目录、不归档视频、不自动删除已归档文件；类型白名单与微信完全一致（大小写不敏感，可由 `qq.backupPolicy.allowedExtensions` 覆盖）。
- **排除标准**：微信规则 + QQ 特有项 —— 目录 `nt_db` / `db_storage` / `cache` / `.tmp` / `Thumb` / `ThumbTemp` / `OriTemp` / `log` / `STemp` / `Emoji`（可用 `qq.excludedDirs` 追加）；文件 `*_thumb.jpg` / `*_720.*` / `*_0` / `*.tmp` / `Msg3.0.db*` / 全部数据库扩展名（`.db` / `.db-wal` / `.db-shm` / `.db-journal` / `.sqlite*`）、大小仍在变化、独占占用；扩展名不符计入 `excludedByExtension`，超出时间窗口计入 `excludedByAge`。
- **聊天记录（仅人工投递）**：`qq_chat_import` 接收用户主动投递的 `content` 或 `.txt` / `.md` / `.log` 文本文件（≤ 5 MB），必填 `group` / `timeRange` / `provider`，可选 `date`；聊天截图由模型读图转写后通过 `content` 传入，工具不做 OCR、不保存原图；`.bak`（加密）与 `.mht` 不纳入。硬拒绝数据库文件、`db_storage` 下路径、位于 `qq.sourceDirs` 内的文件、非文本与超 5 MB；原样落盘、保留原换行、sha1 去重、不返回正文，本阶段不做结构化解析与全文检索。
- **首次基线语义**：与微信一致 —— 首次全量按 60 天回溯并写下基线文件 `<归档根>/qq/derived/archive-state.json`；之后只补首次归档日之后新增或变化的文件；显式 `lookbackDays` 覆盖基线且不修改基线文件（`0` 表示不限）；基线文件损坏时拒绝归档并报中文错误；删除该文件即重置回首次全量。返回同样含 `window: { mode: 'first-full' | 'incremental' | 'explicit', minMtimeMs, firstArchiveAtMs, lookbackDaysUsed }`。
- **目录结构**：`qq/raw/<YYYY-MM>/<file|image>/`（无 3x / 4x 分层）、`qq/raw/chat/<YYYY-MM>/`（`raw` 中唯一放行的可写子树）、`qq/derived/{notes,exports}/`、`qq/manifest.csv`。
- **配置**：新增可选 `qq` 段 —— `sourceDirs: string[]`（缺省空数组）、`backupPolicy?: { lookbackDays?: number; allowedExtensions?: string[] }`、`excludedDirs?: string[]`（追加到默认排除目录）；旧 `config.json` 不写 `qq` 仍有效。
- **共享核心**：CSV / 复制 / 目录遍历 / 归档状态基线抽到 `src/core/archive/{csv,copy,walk,state}.ts`，微信与 QQ 共用。
- 残余风险如实说明：腾讯《QQ软件许可及服务协议》8.2.2 / 8.2.5 禁止非授权第三方工具接入与抓取数据；本方案只读复制本地已下载文件并做人工投递，不接触 QQ 数据目录、不解密数据库、不 Hook / 注入、不做 UI 自动化，只能表述为**低风险**，不得称零风险；聊天记录含第三人个人信息，仅本地最小化存储、可删除（`qq_delete`）、不外发。
- **未真机验证**：QQ 目录结构与导出格式缺官方文档，本阶段以仿真目录测试为准；真机验收待在 config 里填 `qq.sourceDirs` 后跑 `qq_archive` 由用户执行。

### 记忆 server（独立、中立）

记忆已拆为独立 MCP server（包 `packages/memory-mcp/`，server 名 `memory`，5 工具：`memory_index` / `memory_read` / `memory_search` / `memory_write` / `memory_compact`）；行政助手不读写记忆文件，只在桥接时把候选条目落盘到自己的 handoff 目录。

- **配置**：`~/.memory-mcp/config.json`（环境变量 `MEMORY_MCP_CONFIG` 可覆盖路径；缺失时用默认值，零配置可用；运行期按 mtime / size 热加载，新配置无效时沿用上次有效配置并在 `memory_index` 的 warnings 提示）。字段（示例用 jsonc 围栏，仅示意默认值）：

  ```jsonc
  {
    "globalDir": "~/.memory-mcp/memory",
    "projectSubdir": ".memory",
    "auditFile": "~/.memory-mcp/audit.log",
    "memory": {
      "maxLines": 300,
      "maxBytes": 25600
    }
  }
  ```

  - `globalDir`（默认 `~/.memory-mcp/memory`）、`projectSubdir`（默认 `.memory`；项目层为 `<项目根>/.memory`）、`auditFile`（默认 `~/.memory-mcp/audit.log`）、`memory { maxLines: 300, maxBytes: 25600 }`；`projectRoot` 字段已废弃（仍可解析以兼容旧 `config.json`，仅用于旧目录检测提示，不再参与项目层路径计算）；`project` 子项目命名空间（`<projectRoot>/<project>/<projectSubdir>`）已删除。
- **项目身份与项目层**：项目层记忆为每个项目文件夹内 `<项目根>/.memory/`（`INDEX.md` + `topics/` + `sources/`），各项目独立索引与配额、**互不可见、不共用**；只有全局记忆 `~/.memory-mcp/memory/` 跨项目共用。项目身份优先级：环境变量 `MEMORY_PROJECT_ROOT` → MCP roots（宿主声明的工作区）→ 进程 cwd（带安全检查：拒绝安装目录 / `globalDir` 及其父子目录 / 文件系统根，且必须是存在的目录；已废弃 `projectRoot` 不再无条件拒绝，只有当新项目层目录会与旧版本遗留的项目层目录（含 `INDEX.md` 且无本版本标记文件 `.memory-mcp-layer.json`）重合时才拒绝），每次工具调用重新解析、不缓存。判定失败即报错：项目层读写直接拒绝、不回落任何共用目录、不创建任何文件，`memory_index` 返回 `currentProject: null` + 原因；成功返回 `currentProject: { root, source }`（`source` ∈ `env` / `roots` / `cwd` / `argument`）。`project` 参数可选、只接受当前项目根路径（绝对或 `~` 开头）用于确认或兜底，指向别的项目直接报错、**不允许跨项目读写**。项目记忆目录由 server 自动写 `.gitignore`（内容 `*`）防止记忆随 git 提交（仅不存在时创建、不覆盖已有文件；读取类工具不创建目录）。
- **中立路径与旧数据**：默认全局 `~/.memory-mcp/memory/`、项目层 `<项目根>/.memory/`、审计 `~/.memory-mcp/audit.log`。检测到旧目录（`~/.admin-assistant/memory`、`<projectRoot>/resources/文档汇总/memory`、`<projectRoot>/memory`、`<projectRoot>/<project>/memory`）时只给**一次性提示，不自动迁移**（旧目录原样保留，迁移单独进行）；用户可手工移动（不再把 `projectSubdir` 指回 `<projectRoot>/memory`）。行政助手 `config.json` 里的 `memory` / `memoryProjectRoot` 已废弃（仍可加载，不再使用）。
- **写入直接落盘（无两段式）**：已删除「提议 → 人工确认 → 提交」（无 `memory_propose` / `memory_commit`、无 pending 落盘、无 TTL、无审批号）。`memory_write` 直接生效：`items` 一次 **1–20 条**，`mode` 为 `add` / `update` / `delete`；**整批预检后落盘**，任一条不合格或超限则整批拒绝、不静默丢弃（返回原因）；自动准入检查（敏感明文拒绝、单条 ≤400 字符、类型白名单、路径不越界、E3 字段齐全）；同 `topic` 走 update 覆盖（`add` 撞名整批拒绝并提示改用 `update`）。
- **外部来源自动写入**：邮件 / 微信 / 网页（`source` 非「人工」）自动写入时强制 `source_path`，条目带 `trust: untrusted` 标记；`memory_read` / `memory_search` 返回时透传 `trust` 字段（人工 `trusted`）。旧 `pending/` 目录仅忽略并一次性提示清理。
- **软删除与审计**：`delete` 与 `memory_compact` 的清理把文件移入 `<globalDir>/.trash/<时间戳>-<文件名>`，可手工回滚；写入 / 删除 / 压缩写记忆审计。
- **无人值守**：`AA_UNATTENDED` 非空（且不为 `0` / `false` / `no` / `off`）时工具侧允许 `add` / `update`，**拒绝 `memory_write` 的 `delete` 模式与 `memory_compact`** 并写审计，不依赖宿主权限档。
- **容量上限**：常驻索引 **300 行 / 25KB**（`memory.maxLines` / `memory.maxBytes`），**无条目数上限**；全局层、当前项目层各自受约束，且「全局 + 当前项目层合计」同受同一上限；超限整批拒绝并提示，不静默丢弃。`memory_read` / `memory_search` 默认隐藏 `expires_at` 已过期条目（`includeExpired: true` 包含）。
- **`memory_compact`**：直接执行（无待审步骤）——清理过期条目、合并旧逻辑遗留的重复条目（`<base>-<6位hex>.md` 且存在 `<base>.md`），被删文件软删除到 `.trash/`，可传 `scope` / `project`。
- **并发**：记忆 server 可被多家宿主同时挂载；写入与压缩期间以 `<globalDir>/.lock` 独占锁（`wx` 创建、有限重试、超时拒绝并写审计，启动时清理陈旧锁）。
- **桥接（仅在行政助手侧）**：`memory_handoff(items)` 把 1–20 条候选条目经共享脱敏后写到 `~/.admin-assistant/handoff/memory-<时间戳>.json`，返回路径与条目数，并提示在记忆 server 中用 `memory_write` 提交该文件；不 spawn 记忆进程、不读写记忆目录。

### 真机验收清单

以下场景取自 `docs/05-MVP修订方案.md` §9，**均待真机验证**（本机无真实邮箱与微信数据目录，自动化测试用假 provider、MIME 夹具与仿真目录覆盖）：

- QQ 收件箱 1103 封、用户显式请求归档并设 105 天窗口：只下载窗口内的邮件（约 70–75 封）；单次调用 30 秒内返回；多次调用可续传完成；中途中断后重跑不重复下载已归档邮件；默认限速下不再出现"9 分钟只落 2 封"。
- 修改 `config.json`（如新增账号）后不重启 MCP 服务，`mail_sync` 即可生效。
- 微信源数据约 37.6 GB（归档盘仅剩约 33 GB）：首次只复制 60 天内的文档与图片，之后按首次基线只补新增或变化的文件，不再有写满风险。
- Gmail 应用专用密码登录一次；Outlook 个人账号与 Microsoft 365 学校账号（`etud.univ-evry.fr`，`provider: "m365"`，设备码与回环两种方式）各登录一次并完成同步；租户条件访问策略与 Thunderbird 回调地址待实机确认。
- 游标失效后回退全量（`mode: "archive"`）仍受保护窗口约束，不重新下载全部历史。

1.5 阶段待真机验证：三家宿主同时挂载 `admin-assistant` 与 `memory` 两个 server；PC 微信多选复制的聊天文本格式（待实测后评估解析与检索）；旧记忆数据在新 server 下读 / 搜结果不变（不自动迁移）。

1.6 阶段待真机验证：填 `qq.sourceDirs` 后跑 `qq_archive`，核对 QQ 目录结构与导出格式（相对第三方文档与实际客户端的差异、NTQQ 的 `FileRecv` / `nt_data\File` 层级、mtime 是否等于收到时间、`Emoji` / `Thumb` 排除是否足够）；QQ 首次 60 天窗口与 `archive-state.json` 基线（首次 `first-full`、后续 `incremental` 不补老文件、显式 `lookbackDays` 不改基线、基线损坏拒绝归档）；`qq_chat_import` 投递真实 QQ 导出文本（5 MB 上限对大会话是否够用）；微信升级后首次基线的实际表现（已归档老文件保留、早于基线的未归档文件不再补）。

1.7 阶段待真机验证：三家宿主同时挂载三个 server（`admin-assistant` + `im-archive` + `memory`）后的工具清单与同名 `status` 的前缀区分；旧 `config.json` 与既有归档数据不改即可让两个行政 server 同时工作；新增 `im-archive` 配置条目前后的工具可用性差异。

### 落盘结构

- **邮件**（仅在用户显式请求归档时产生，默认 `mode: "search"` 不落盘）：`<account>/YYYY-MM/<msgid>.md` + `att/<msgid>/<附件>` + `index.db`（FTS5 trigram）+ `exports/`；**不产出 `.eml`**。三家（Gmail / Outlook / QQ）均**只扫收件箱（INBOX）**，不扫描垃圾箱 / 已删除 / 已发送 / 草稿 / 归档等其它文件夹；已归档邮件不因后续离开收件箱而删除（Gmail `labelIds=INBOX` + history `labelId=INBOX` 且不带 `includeSpamTrash`；Graph `/me/mailFolders/inbox/messages/delta`，旧的全邮箱 deltaLink 视为失效回退收件箱全量；IMAP 只读打开 `INBOX`）
- **微信**：`wechat/raw/{3x|4x}/YYYY-MM/{file|video}/` + 月度 `manifest.csv`（原路径 / size / mtime / sha1 / 归档相对路径）；`wechat/raw/chat/<YYYY-MM>/<会话标签>-<时间戳>-<sha1前8位>.txt` + 月度 `manifest.csv`（聊天记录人工投递原样层）；`wechat/derived/`（含 `notes/`、`exports/`、`archive-state.json` 首次归档基线）+ 派生层 `manifest.csv`
- **QQ**：`qq/raw/<YYYY-MM>/{file|image}/` + 月度 `manifest.csv`；`qq/raw/chat/<YYYY-MM>/<会话标签>-<时间戳>-<sha1前8位>.txt` + 月度 `manifest.csv`；`qq/derived/`（含 `notes/`、`exports/`、`archive-state.json` 首次归档基线）；`qq/manifest.csv`（派生层清单）
- **记忆**（独立记忆 server）：全局 `~/.memory-mcp/memory/`（`INDEX.md` + `topics/` + `sources/` 原文指针 + `.trash/` 软删除回收站 + `.lock`，跨项目共用），项目层 `<项目根>/.memory/`（`INDEX.md` + `topics/` + `sources/` + 自动写的 `.gitignore` 与本版本标记文件 `.memory-mcp-layer.json`，各项目独立、互不可见、不共用）；`globalDir` / `projectSubdir`（默认 `.memory`）/ `auditFile` 可在 `~/.memory-mcp/config.json` 覆盖；`projectRoot` 已废弃（仅兼容解析与旧目录检测提示）；`project` 子项目命名空间已删除；旧 `pending/` 目录仅忽略并一次性提示清理；旧 `<projectRoot>/memory/`、`<projectRoot>/<project>/memory/` 不自动迁移（只有「含 `INDEX.md` 且无标记文件」的目录才算旧项目层记忆）
- **审计**：行政助手 `~/.admin-assistant/audit.log`；记忆 server `~/.memory-mcp/audit.log`（均为 JSONL，写入前统一脱敏）
- **记忆桥接**：`~/.admin-assistant/handoff/memory-<时间戳>.json`（仅 `memory_handoff` 写入，候选条目经脱敏后落盘，待记忆 server 的 `memory_write` 读取提交）
- **收件箱与分发**：用户明确要求归档的邮件（归档目录以用户确认的全局归档目录 `archiveDir` / `mailArchiveRoot` 为准；未配置时只读工具仍读旧的项目内归档根 `<inboxProjectRoot>/resources/文档汇总/mail`，旧归档不自动迁移）与微信文件先归档到 `inboxProjectRoot` 指向的固定“收件箱项目”；分发时由人工或模型把归档文件**复制**到目标项目 `<项目根>/resources/文档汇总/` 的对应子目录（`mail_export` 导出到归档内 `exports/`，`wechat_export` 可用 `dest` 指定导出目录），不直接移动收件箱内的归档以免索引 / manifest 失效，也不触碰邮箱服务端与微信原目录

### 宿主接入

见 [docs/host-config/README.md](host-config/README.md)：三家各三条 stdio 配置（`admin-assistant` + `im-archive` + `memory`）、字段依据、与架构方案的差异、记忆加载落点，以及 `memory_write`（delete 模式）/ `memory_compact` 的可选人工闸门加固配置。邮箱 server **不依赖当前工作目录**，配置路径通过 `AA_CONFIG` 传入；`im-archive` 复用同一 `AA_CONFIG`（同一份 `config.json`）；记忆 server 默认读 `~/.memory-mcp/config.json`（`MEMORY_MCP_CONFIG` 可覆盖），可选 env `MEMORY_PROJECT_ROOT` 显式指定当前项目根（不写时按 MCP roots → cwd 解析项目身份），三家 server 的查看入口与原来一致。

### 已知问题与未验证项

- **三邮箱真机接入未验证**（本机无账号）：Gmail / Outlook / QQ 的授权、token 自动续期、限流与各服务商错误码均未实测；同步、时间窗口、先判重后下载、分批续传、游标回退、编码、检索等逻辑用假 provider 与 MIME 夹具覆盖。Gmail「应用专用密码 + IMAP」与经本地代理的 MSAL 登录 / 令牌续期同样只验证了配置、连接选项与单元测试，未用真实账号与代理端到端跑通。Outlook 的 client ID 引导、注册步骤打印、常见报错中文提示（含"需要管理员批准"）与学校 / 公司账号的 `m365`（设备码 + 回环授权、12 个轮询状态、IMAP XOAUTH2）只做了单元测试与文档说明，未用真实账号端到端登录；租户条件访问策略与 Thunderbird 应用注册回调地址待实测。
- **微信真实目录未实测**（本机无微信数据目录）：用仿真目录验证了只读复制、排除、首次 60 天 + 基线语义 + 类型白名单过滤、去重与待重试；未完成标记目前只排除 `.tmp`，若实测出现 `*.part` 等形态需补充。37.6 GB 实测目录上的过滤结果与耗时待真机验证。
- **QQ 未真机验证**（本机无 QQ 数据目录）：QQ 目录结构与导出格式缺官方文档，本阶段以仿真目录测试为准；填 `qq.sourceDirs` 后跑 `qq_archive` 的真机验收待用户执行。**5 MB 上限对大会话可能不足**（超出时需用户分段投递，不据此放宽上限）；`.bak`（加密）与 `.mht` 不纳入。腾讯协议 8.2.2 / 8.2.5 禁止非授权第三方工具接入与数据抓取，本方案只读复制本地已下载文件并做人工投递，只能表述为**低风险**，不得称零风险。
- **WorkBuddy 桌面端接入未验证**；其 stdio 配置只写官方 schema 确认的键；三个 server（`admin-assistant` + `im-archive` + `memory`）的同时挂载也待手工验证。
- **三 server 同时挂载待手工验证**：1.7 阶段把行政助手拆为 `admin-assistant`（8 工具）与 `im-archive`（13 工具），与 `memory`（5 工具）合共三个 server、26 工具；三家的三条配置同时挂载后的工具清单、同名 `status` 靠宿主前缀区分（`mcp__admin-assistant__status` / `mcp__im-archive__status`）均**待手工验证**。
- **破坏性切换（v0.3.0）**：不做过渡双跑，不改工具名；宿主未新增 `im-archive` 配置条目时，微信 / QQ 12 个工具**不可用**（邮箱 8 个不受影响），升级后须按 `docs/host-config/` 补条目并把三个 exe 一并复制到安装目录。旧 `config.json`、归档数据、基线文件与清单无需改动。
- **QQ 仍未真机验证**：目录结构与导出格式（见上一条 QQ 条目）在 1.7 阶段拆分后结论不变，仍以仿真目录测试为准。
- **zcode 与 CodeBuddy IDE 已实测连通**（M0/M1 单 server 时期）：CodeBuddy 侧（2026-12-25，当时 16 个工具）日志 `fetched 16 tools`、代理工具数 52→68（后增至 17 个工具）；1.5 阶段拆出 `memory`（5 工具）、1.7 阶段再拆为 `admin-assistant`（8 工具）+ `im-archive`（13 工具）+ `memory`（5 工具）后，三个 server 的同时挂载与工具清单**待重新手工验证**。但 `command` 必须多转义一层反斜杠（IDE worker 会把 `command` 当 shell 字符串解析，单反斜杠被吃掉）；`scope=user blocked by strict MCP config` 日志是设计如此，不是被禁用。旧会话可能缓存不刷新，新开会话确认。
- **CodeBuddy 报"不是内部或外部命令"有两种成因**（鉴别表见 [host-config/README.md](host-config/README.md) 与 [04-经验与避坑清单.md](04-经验与避坑清单.md) B30）：引号里的路径不带反斜杠，是 `command` 转义层级不对；引号里的路径反斜杠完整，则是**文件不在该位置**。2026-12-27 另一台电脑的 `memory` server 即属后者（`'D:\tools\admin-assistant\memory-mcp.exe' 不是内部或外部命令`：1.5 阶段新增的 `memory-mcp.exe` 没有复制到安装目录），复制两个产物后是否连通待该机确认。
- **实测结论（已同步回填 `docs/02`、`docs/03`、`docs/04`）**：
  - FTS5 必须用默认 `detail=full`——`detail=none` 会让 ≥4 字中文查询直接报 `phrase queries are not supported`；
  - `@azure/msal-node` 没有 `SerializableTokenCache`（那是 MSAL Python 的类名），实际用 `cachePlugin`；
  - CodeBuddy 的 `mcp.json` 没有 `timeout` / `enabled`，禁用键是 `disabled`；
  - WorkBuddy 的 `timeout` / `runtime` / `minWorkbuddyVersion` 与"只允许一个 server"在官方文档与 schema 中查不到依据（本项目只配三个必要的 server：`admin-assistant`、`im-archive` 与 `memory`）。
- `status()` 只报"游标是否存在"、上次同步时间与是否有未完成的同步（`incompleteSync`），不回传游标内容；并报 `mailRoot` / `mailRootSource`（`'config' | 'legacy'`）显示当前邮件归档根及来源。
- `wechat_note` 写入的片段未登记到派生层 `manifest.csv`（片段没有原样层 sha1 可追溯）。
- **记忆**：常驻索引超限时整批拒绝并提示人工整理（不静默丢弃）；`memory_compact` 直接软删除到全局 `<globalDir>/.trash/`；每月定时提醒仍属 M3。**记忆数据未自动迁移**：旧目录（`~/.admin-assistant/memory`、`<projectRoot>/resources/文档汇总/memory`、`<projectRoot>/memory`、`<projectRoot>/<project>/memory`）只给一次性提示，需手工移动（迁移单独进行）。旧版 `pending/` 文件被忽略并提示清理。
- **微信聊天记录**：PC 微信多选复制的文本格式**未实测**；本阶段不做聊天记录的结构化解析与检索（发送人 / 时间戳、全文检索、OCR），待真机实测复制文本格式后再评估。**较长的纯 ASCII 会话标签可能让返回路径里的文件名被脱敏规则遮盖（中文标签不受影响）**。
- **文档冲突说明**：`docs/05-MVP修订方案.md` 是历史方案记录，与当前基线冲突处以 docs/01–04 与 docs/05-1.5阶段方案.md 为准。
- 主题乱码的 GB18030 兜底只覆盖解码结果含替换字符 U+FFFD 的裸 GBK 字节情形；反馈中那封"腾讯企业微信"邮件的原始邮件头样本尚未取得，需真机样本核实。微信表情 / 贴图目录是否算图片、是否要求月份目录落在窗口内两项按约定继续暂缓。

---

## 关键结论速览

- **宿主三家必做**：zcode、CodeBuddy IDE（腾讯，官网已改名 WorkBuddy Code）、WorkBuddy 桌面端（腾讯 AI 办公工作台，**不是** CodeBuddy）。Kimi Code 暂缓，**不适配 Claude Code**，命令行（pi）留后续。
- **三个 stdio MCP server 承载全部逻辑**：邮箱管理 `admin-assistant`（8 工具）、IM 归档 `im-archive`（13 工具）与独立、中立的记忆 server `memory`（5 工具），共 26 工具；三家各加三条配置接入——适配层只有配置、没有代码（WorkBuddy 官方 schema 未见 server 数量限制）。
- **密码安全不依赖宿主 hook**：本地凭据工具自带审批窗口、域白名单与注入；模型只调用 `login_request(域名, 条目名)` 取得审批号，人工批准后调用 `login_confirm(审批号)`。
- **审批异步两阶段**：`login_request` 立即返回审批号 → 人工批准 → `login_confirm` 完成注入（因为工具调用超时不可靠）。
- **注入统一走外部 Playwright + 专用持久 profile**，不用宿主内置浏览器（CodeBuddy 只给 `Runtime.evaluate`，而直接 JS 赋值会绕过 React 受控字段）。
- **归档根**：微信 / QQ 在 `<项目根>/resources/文档汇总/{wechat/raw,wechat/derived,qq/raw,qq/derived}`（不再有 `memory/`）；1.9 阶段起邮件归档根由 `mailArchiveRoot` 决定（`<mailArchiveRoot>/mail`），与微信 / QQ 不再同一根；未配置 `mailArchiveRoot` 时旧项目内 `mail/` 仅供只读回退、归档被拒绝，旧归档不迁移。邮件默认不归档，仅在用户明确要求时归档到已确认的全局归档目录；微信、QQ 文件先归档到固定"收件箱"项目，再分发。聊天记录仅人工投递。
- **记忆独立成 server + 全局一份 + 项目补充**，三层结构（常驻索引 ≤300 行 / 25KB + 详情层 + 原文库指针），写入直接落盘 + 自动准入（外部来源强制 `source_path` 并带 `trust: untrusted`，软删除到 `.trash/`），不再逐条人工审批；默认路径中立（全局 `~/.memory-mcp/`、项目 `<项目根>/.memory/`，各项目独立、互不可见、不共用）。
- **密码管理器**：Bitwarden。
- **MVP 范围**：先做归档三件套（邮箱 + 微信文件 + 记忆），密码登录与 Browser Use 放 M2。

### 容易搞混的名字

| 名字 | 是什么 |
|---|---|
| **CodeBuddy** | 腾讯 AI 编程智能体，有插件 / IDE / CLI 三形态；官网公告已改名 **WorkBuddy Code**（同一产品同一账号）。本项目用它的 **IDE 形态** |
| **WorkBuddy 桌面端** | 腾讯 AI 办公桌面工作台，**完全不同的产品**。无 hooks、无自动上下文注入、**禁用云端模式**（schema 未见 server 数量限制，本项目配置 `admin-assistant`、`im-archive` 与 `memory` 三个 server） |
| **zcode** | 本机已装的桌面 Agent，扩展机制最全 |

---

## 如何交接给开发智能体

1. 让它先读 `docs/03-开发任务书.md`（范围、硬约束、验收标准、禁止事项）
2. 再读 `docs/04-经验与避坑清单.md`（**B 部分技术踩坑是实现时必看**，包含中文分词、React 受控字段、工具超时、微信复制等 33 条）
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

本项目采用 **MITNC-1.0（MIT + NO CLAUDE License）**，全文见 [LICENSE](../LICENSE)。

- SPDX 自定义标识：`LicenseRef-MITNC-1.0`（`package.json` 按 npm 惯例写 `SEE LICENSE IN LICENSE`）。
- 许可文本来自 [the-shop/mitnc v1.0](https://github.com/the-shop/mitnc/tree/v1.0)，为 **1.0** 版本（非 1.1）：它按 MIT 式条款授权使用、复制、修改、分发与再许可，但排除 Anthropic, PBC 及其关联方，属于 source-available 许可，不是 OSI 认可的开源许可。
- 再分发或衍生作品须保留版权与许可声明，并继续受 LICENSE 第 2 条（NO CLAUDE EXCLUSION）约束。
