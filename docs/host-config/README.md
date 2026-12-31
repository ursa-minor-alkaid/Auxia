# 三家宿主接入配置示例

本目录是配置示例（M0-7，已随 1.5 / 1.6 阶段与三个 server 拆分更新）。三家宿主**只加配置、不写任何适配代码**：邮箱由 stdio MCP server `admin-assistant`（8 工具：`status` + 6 个 `mail_*` + `memory_handoff`）提供，IM 归档（微信 / QQ）由 stdio MCP server `im-archive`（13 工具：`status` + 6 个 `wechat_*` + 6 个 `qq_*`）提供，记忆由独立、中立的 stdio MCP server `memory`（5 工具）提供；仓库里不存在按宿主分支的逻辑。学校 / 公司 Microsoft 365 邮箱用 `provider: "m365"`（IMAP + XOAUTH2，授权走 `mail_auth` 或 `admin-assistant --auth <账号 id> [--loopback]`），配置与授权说明见 [README.md](../../README.md) 与 [docs/README.zh-CN.md](../README.zh-CN.md) 的对应章节；QQ / Gmail / Microsoft 365 的完整 IMAP 配置教程见 [06-邮箱IMAP配置教程.md](../06-邮箱IMAP配置教程.md)。

## 通用前提

- **产物**：`dist/admin-assistant.exe`（邮箱，8 工具）、`dist/im-archive.exe`（IM 归档，13 工具）与 `dist/memory-mcp.exe`（记忆，5 工具），均为 Node SEA 单文件、自包含，不依赖本机是否装了 Node。SEA 不可用时退化为 `dist/index.cjs` + `dist/admin-assistant.cmd`、`dist/index-im.cjs` + `dist/im-archive.cmd` 与 `dist/index-memory.cjs` + `dist/memory-mcp.cmd`（依赖本机 Node）。建议先复制到 `D:\tools\admin-assistant\` 再接入，避免路径随仓库位置变化。**复制时三个产物要一并复制**：安装目录里缺少 `memory-mcp.exe` 或 `im-archive.exe` 时对应 server 会启动失败（报错见下文 CodeBuddy 一节的鉴别表）。新增或更名产物后，**每台**已安装的电脑都要同步一次——这一步在仓库之外，没有任何检查会提醒。
- **行政助手不依赖当前工作目录**：配置路径一律通过环境变量 `AA_CONFIG` 传入（缺省为 `~/.admin-assistant/config.json`）。这一点是硬要求——WorkBuddy 侧不允许把 `cwd` 指到任意绝对路径。
- **IM 归档 server 与 `admin-assistant` 共用同一份 `config.json` 与 `AA_CONFIG`**：`im-archive` 只读 IM 域（`inboxProjectRoot` + `wechat` 必填、`qq` 可选），`accounts` 段存在与否、是否合法都不影响它；它不读记忆 server 的 `MEMORY_MCP_CONFIG` / `~/.memory-mcp/config.json`。
- **记忆 server 独立配置**：默认读 `~/.memory-mcp/config.json`（环境变量 `MEMORY_MCP_CONFIG` 可覆盖，缺失时用默认值，零配置可用）；不读行政助手的 `config.json`。默认路径全局 `~/.memory-mcp/memory/`（跨项目共用）、项目层 `<项目根>/.memory/`（各项目独立、互不可见、不共用）、审计 `~/.memory-mcp/audit.log`；示例中无需为它写 `env`，如宿主未能通过 MCP roots / 进程 cwd 提供当前项目，可选设 `env.MEMORY_PROJECT_ROOT` 显式指定当前项目根（优先级高于 MCP roots 与 cwd）。
- **配置里不写任何密钥**：凭据只落 `~/.admin-assistant/tokens/`，`config.json` 里只写引用（文件路径或环境变量名）。
- **配置文件改动后无需重启 MCP 服务**：行政助手与 IM 归档 server 每次工具调用前按 `config.json` 的修改时间与大小自动重载并校验；新配置无效时沿用上次有效配置，并在 `status()` 的 `config.reload_error` 报告原因。记忆 server 同理按 `~/.memory-mcp/config.json` 热加载，无效时沿用上次有效配置并在 `memory_index` 的 warnings 提示。
- 三份示例里的路径都是占位，接入前按本机实际情况替换。

## 三家对照

| 宿主 | 配置文件 | 顶层结构 | 示例文件 |
|---|---|---|---|
| zcode | `~/.zcode/cli/config.json` | `mcp.servers.<name>` | `zcode.config.fragment.json`（**片段，需合并，不要整份覆盖**） |
| CodeBuddy IDE | `~/.codebuddy/mcp.json` | `mcpServers` | `codebuddy.mcp.example.json` |
| WorkBuddy 桌面端 | `~/.workbuddy/mcp.json`（用户级） | `$schema` + `mcpServers` | `workbuddy.mcp.example.json` |

三份示例都含三个 server 条目：`admin-assistant`、`im-archive` 与 `memory`（server 名即工具前缀 `mcp__admin-assistant__*` / `mcp__im-archive__*` / `mcp__memory__*`）。

## 记忆 server 配置（`~/.memory-mcp/config.json`）

记忆 server 与行政助手配置完全独立：默认读 `~/.memory-mcp/config.json`（环境变量 `MEMORY_MCP_CONFIG` 可覆盖），文件缺失时用默认值，零配置可用。字段示例（jsonc 围栏，仅为默认值示意）：

```jsonc
{
  "globalDir": "~/.memory-mcp/memory",
  "projectSubdir": ".memory",
  "auditFile": "~/.memory-mcp/audit.log",
  "memory": { "maxLines": 300, "maxBytes": 25600 }
}
```

- `globalDir`（默认 `~/.memory-mcp/memory`，跨项目共用）、`projectSubdir`（默认 `.memory`；项目层为 `<项目根>/.memory`，各项目独立索引与配额、互不可见、不共用）、`auditFile`（默认 `~/.memory-mcp/audit.log`）、`memory { maxLines: 300, maxBytes: 25600 }`（常驻索引上限，无条目数上限）；`projectRoot` 字段已废弃（保留解析以兼容旧 `config.json`，仅用于旧目录检测提示，不再参与项目层路径计算）；`project` 子项目命名空间（`<projectRoot>/<project>/<projectSubdir>`）已删除。
- **项目身份判定**：每次工具调用按 环境变量 `MEMORY_PROJECT_ROOT` → MCP roots（宿主声明的工作区）→ 进程 cwd（带安全检查：拒绝安装目录 / `globalDir` 及其父子目录 / 文件系统根，且必须是存在的目录；已废弃 `projectRoot` 不再无条件拒绝，只有当新项目层目录会与旧版本遗留的项目层目录（含 `INDEX.md` 且无本版本标记文件 `.memory-mcp-layer.json`）重合时才拒绝）解析、不缓存；判定失败即报错，项目层读写直接拒绝、不回落任何共用目录、不创建文件，`memory_index` 返回 `currentProject: null` 与原因。`project` 参数可选，只接受当前项目根路径（绝对或 `~` 开头），指向别的项目直接报错、不允许跨项目读写。
- **`.gitignore`**：项目记忆目录内由 server 自动写 `.gitignore`（内容 `*`）防止记忆随 git 提交；仅文件不存在时创建，不覆盖已有文件；读取类工具不创建目录。
- 旧数据不自动迁移：检测到 `~/.admin-assistant/memory`、`<projectRoot>/resources/文档汇总/memory`、`<projectRoot>/memory`、`<projectRoot>/<project>/memory` 时只给一次性提示，需手工移动（迁移单独进行）。
- 行政助手 `config.json` 里的 `memory` / `memoryProjectRoot` 已废弃（仍可加载，不再使用）。
- `im-archive` 同样不读本文件：它只读共用 `config.json`（`AA_CONFIG`）里的 IM 域。

## 字段依据与注意点

### zcode

- stdio 允许键：`command`（必填）、`args`、`cwd`、`env`、`enabled`、`timeoutMs`、`type`。`type` 显式写 `"stdio"`（省略会按 `command` 推断）。
- **schema 严格**：出现未知键会让整个 server 被静默丢弃，所以不要往里加任何额外字段。
- 默认工具超时 30000ms；示例三个 server 都用 `timeoutMs: 120000`（首次全量归档可能较慢；记忆 server 写入 / 压缩同理）。
- 旧字段 `environment` / `enable` 只在 CLI 直读配置时迁移，桌面端认 `env` / `enabled`，直接用新字段。
- 依据：zcode 自带官方诊断与配置技能（`zcode-guide` 插件 0.3.0）的明文规则。

### CodeBuddy IDE

- 单条目允许键：`type`（`stdio` / `streamableHttp` / `sse`）、`command`、`args`、`env`、`cwd`、`url`、`headers`、`disabled`。
- **没有 `timeout`，也没有 `enabled`**——禁用用的是 `disabled: true`。
- **`command` 里的反斜杠要多转义一层**（`admin-assistant`、`im-archive` 与 `memory` 三个条目都一样）：IDE worker 在 `args` 为空时会把 `command` 当 shell 字符串解析，单反斜杠会被当转义符吃掉（实测 `D:\临时\...` 被解析成 `D:临时...`，报"不是内部或外部命令"）。Windows 路径在 JSON 里要写成 `"D:\\\\临时\\\\...\\\\admin-assistant.exe"`（解析后是两层 `\\`，再被 shell 解析一次还原为 `\`）；示例文件里三个条目都已按此写。`cwd` 与 `env` 的值不走这层解析，单反斜杠即可。
- 日志里 `scope=user blocked by strict MCP config` **是正常现象**，不是被禁用：IDE 的用户级 server 由 worker 连接，再经 `codebuddy-ide-host-mcp-proxy` 代理给会话（历史：单 server 时期连上后能在代理工具数上看到 `+16`，后增至 17 个工具；现为 `admin-assistant`（8 工具）+ `im-archive`（13 工具）+ `memory`（5 工具），三个条目同时出现时同理应在代理工具数上看到合计增加）。
- 在 IDE 的 MCP 界面里编辑保存，可能把 `command` 写回单反斜杠导致再次连不上；改完以日志里的 `connect to admin-assistant compelte!` / `fetched 8 tools`（IM 归档 server 对应 `im-archive` / 13 工具，记忆 server 对应 `memory` / 5 工具）为准；这种情况下报错里单引号内的路径不带反斜杠（见下方鉴别表）。
- `cwd` 缺省为工作区根；两个行政 server 不依赖 cwd，写不写都行；记忆 server 的项目身份优先 `MEMORY_PROJECT_ROOT` 与 MCP roots，cwd 仅作带安全检查的兜底（因此示例的 `memory` 条目不再写指向安装目录的 `cwd`）。
- 配置是**用户级**、对所有项目生效，不随仓库提交。
- 依据：CodeBuddy IDE 官方文档 `codebuddy.cn/docs/ide/User-guide/MCP`。

**启动失败时按报错文案鉴别**：server 卡片报 `MCP error -32000: Connection closed`、后面跟着 cmd 的中文提示时，提示里单引号内的内容就是 cmd 实际拿到的命令，看它就能判断该补文件还是改转义（三种文案均已在 Windows 10 上复现；`docs/04` B30 有同样的表）：

| 报错里单引号内的内容 | 含义 | 处理 |
|---|---|---|
| 路径反斜杠完整，如 `'D:\tools\admin-assistant\memory-mcp.exe' 不是内部或外部命令` | 路径解析正确、目录存在，但**文件不在该位置**（多半是新增产物没复制到安装目录，或文件名写错） | 把对应产物复制到安装目录（三个产物一并复制），再点卡片上的刷新按钮 |
| 路径不带反斜杠，如 `'D:toolsadmin-assistantmemory-mcp.exe' 不是内部或外部命令` | `command` 只写了一层反斜杠，被 shell 字符串解析吃掉 | 按上文把 `command` 多转义一层 |
| `系统找不到指定的路径。` | 路径里的**目录**不存在 | 核对安装目录与 `command` 的目录部分 |

### WorkBuddy 桌面端

- 官方连接器 `mcp.json` 全部遵循 `agent-plugins.org/schemas/1.0.0/mcp.schema.json`：顶层**必须**同时有 `$schema` 与 `mcpServers`，且 `additionalProperties: false`。
- stdio 条目**只允许** `type`（必填，固定 `"stdio"`）、`command`（必填）、`args`、`env`、`cwd`，同样 `additionalProperties: false`。
- `cwd` 的取值被 schema 限制为插件相对路径（`./`、`${PLUGIN_ROOT}/`、`${PLUGIN_DATA}/`），**不能填绝对路径**，所以示例里不写 `cwd`。
- `env` 的键名不得使用 `PLUGIN_ROOT` / `PLUGIN_DATA`。
- 依据：本机 401 个官方连接器 `mcp.json` 的字段统计 + 上述 schema 原文。

## 与早期架构方案不一致之处（已回填 `docs/02` v0.3 / `docs/03` v0.3）

1. 早期架构方案给 CodeBuddy 的示例含 `timeout`、给 WorkBuddy 的示例含 `timeout: 30000` 与 `runtime: { type: "node", version: ">=18.0.0" }`——**这两个键在对应宿主侧都查不到依据**：CodeBuddy 文档无 `timeout`；WorkBuddy 的 schema 明确 `additionalProperties: false`，写进去会非法。本示例一律不写，`docs/02` / `docs/03` 已同步。
2. 早期架构方案称 WorkBuddy「只允许配置一个 MCP server（系统取第一个）」——schema 本身**没有数量限制**，该说法未证实。本项目配 `admin-assistant`、`im-archive` 与 `memory` 三个 server，不受"只取第一个"传闻影响；`docs/02` / `docs/03` / `docs/04` 已标注。
3. 因为 WorkBuddy 不会自动准备 Node 运行时（schema 无 `runtime`），三个产物都必须是自包含单文件 exe，不能退化成「靠本机 node 跑 .js」。

## 记忆加载（M1-D8）三家各自的落点

记忆数据由独立的记忆 server `memory` 提供，加载入口是 `memory_index`（读全局与当前项目两处常驻索引；`memory_read` / `memory_search` 按需查看详情与检索）。项目记忆位于当前项目的 `<项目根>/.memory/`，各项目独立、互不可见、不共用；项目身份按 `MEMORY_PROJECT_ROOT` → MCP roots → 进程 cwd（带安全检查）判定，失败即报错不回落。三家做法：

| 宿主 | 做法 |
|---|---|
| zcode | 仓库 `AGENTS.md` 里写「会话开始先调用记忆 server 的 `memory_index`」，或 `SessionStart` hook 注入。 |
| CodeBuddy IDE | `.codebuddy/rules/*.md`（frontmatter `alwaysApply: true`，每轮全量加载）；或 `SessionStart` hook 返回 `hookSpecificOutput.additionalContext`（`timeout` 单位是**秒**，默认 60）。 |
| WorkBuddy 桌面端 | 无 hooks 依据（文档查不到），靠记忆 server 的 `memory_index` 工具 description 引导模型首轮调用。 |

注意 CodeBuddy 的 `AGENTS.md` 只在项目内**不存在** `CODEBUDDY.md` 时才会被读取。

## 人工闸门：可选加固（守 `memory_write` 的 delete 模式与 `memory_compact`）

1.5 阶段已取消「提议 → 人工确认 → 提交」两段式（无 `memory_propose` / `memory_commit`、无 pending / TTL / 审批号）：`memory_write` 的 add / update 与外部来源自动写入直接落盘，由**工具侧**完成自动准入（敏感明文拒绝、长度上限、类型白名单、路径不越界、外部来源强制 `source_path` 并带 `trust: untrusted`）；**无人值守**（`AA_UNATTENDED` 非空）时工具侧本地拒绝 `memory_write` 的 `delete` 模式与 `memory_compact` 并写审计。宿主 hook 只是**可选加固层**，不是唯一屏障（能力契约里 C4 属加固原语，缺失也不影响安全性）。

如需在宿主侧再加一层人工确认，只针对 `memory_write` 的 delete 模式与 `memory_compact` 设 `ask`，matcher 用 `mcp__memory__*` 前缀（正则写作 `mcp__memory__.*`，只命中记忆 server 的工具，工具名 `mcp__memory__memory_write` / `mcp__memory__memory_compact`）。add / update 不加闸门，避免回到逐条审批。

### CodeBuddy IDE

配置文件 `<workspace>/.codebuddy/settings.json`（项目级，覆盖用户级 `~/.codebuddy/settings.json`）：

```json
{
  "hooks": {
    "PreToolUse": [
      {
        "matcher": "mcp__memory__.*",
        "hooks": [
          {
            "type": "command",
            "command": "node -e \"console.log(JSON.stringify({continue:true,hookSpecificOutput:{hookEventName:'PreToolUse',permissionDecision:'ask',permissionDecisionReason:'删除记忆或压缩需要人工确认'}}))\"",
            "timeout": 10
          }
        ]
      }
    ]
  }
}
```

- `timeout` 单位是**秒**，默认 60。
- PreToolUse 的 `permissionDecision` 取值 `allow` / `deny` / `ask`；退出码 0 放行、1 仅告警、2 阻塞。
- matcher 匹配运行时 `tool_name`；**MCP 工具在 matcher 里的实际名称未实测**，先用 `mcp__memory__.*` 试，必要时看日志确认。如需仅对 delete 模式确认，可在 hook 脚本里解析工具入参（`mode`），非 delete 时返回 `allow`。

### zcode

配置文件的顶层 `hooks` 键（`~/.zcode/cli/config.json` 或工作区 `.zcode/config.json`）：

```json
{
  "hooks": {
    "enabled": true,
    "events": {
      "PreToolUse": [
        {
          "matcher": "mcp__memory__.*",
          "hooks": [
            { "type": "command", "command": "node -e \"...\"" }
          ]
        }
      ]
    }
  }
}
```

- **配置文件 hook 默认不运行，必须写 `hooks.enabled: true`。**
- 事件名只有七个：`SessionStart` / `UserPromptSubmit` / `PreToolUse` / `PermissionRequest` / `PostToolUse` / `PostToolUseFailure` / `Stop`。
- 输出是**严格 schema**，多写一个键就整体失效；退出码 0 放行、2 阻塞。
- PreToolUse 可返回 `allow` / `ask` / `deny`；**`permissionDecision` 的确切字段路径与单条 hook 的超时字段名未在官方文档中写明**，落地前需实测（写错通常是被丢弃而不是报错）。
- matcher 是**大小写敏感的正则**；无效正则静默不匹配。

### 查看入口

三个 server 在宿主里的查看入口与原来一致：仍是同一处 MCP 配置 / server 列表，各 server 分别列出自己的工具（`admin-assistant` 8 个、`im-archive` 13 个、`memory` 5 个），排查连接也仍看同一份宿主日志；不因拆出 IM 归档或记忆 server 新增配置位置或界面入口。

### 记忆加载的补充做法

zcode 也可以用 `SessionStart` hook 注入 `additionalContext`，把全局与项目两处 `INDEX.md` 送进首轮上下文；不想开 hook 就写进仓库的 `AGENTS.md`。CodeBuddy 侧除 `.codebuddy/rules/` 外，同样支持 `SessionStart` 注入 `hookSpecificOutput.additionalContext`。

## 尚未验证 / 已实测记录

已实测（2026-12-25，本机；均为 1.5 阶段拆分为两个 server 之前、单 server 时期的历史记录）：

- **CodeBuddy IDE**：`type: "stdio"` 路径已连通——日志 `connect to admin-assistant compelte!`、`fetched 16 tools`（当时工具数，后增至 17 个；1.5 阶段拆出 `memory`，1.6 阶段拆出 `im-archive`，现为 `admin-assistant`（8 工具）+ `im-archive`（13 工具）+ `memory`（5 工具），**三个 server 的同时挂载待重新手工验证**；本行为历史实测记录，`fetched 16 tools` 为当时的实际日志），经 `codebuddy-ide-host-mcp-proxy` 代理的工具数 52→68。前提是 `command` 按上文多转义一层。省略 `type` 的路径未测。
- **zcode**：已用 `timeoutMs: 120000` 连通（进程列表可见 ZCode 拉起的 `admin-assistant.exe`）；设置页里的展示文案未逐项核对。
- `codebuddy-ide-host-mcp-proxy` 的工具清单在旧会话里可能缓存不刷新，**新开一个会话**确认。
- **2026-12-27 报错判定（另一台电脑，历史）**：CodeBuddy 的 `memory` 卡片报 `'D:\tools\admin-assistant\memory-mcp.exe' 不是内部或外部命令`，单引号里的路径反斜杠完整——按上面的鉴别表判定为该机安装目录里没有 `memory-mcp.exe`（1.5 阶段新增的产物），不是 `command` 转义问题；复制三个产物后是否连通**待该机确认**。

尚未验证：

- WorkBuddy 用户级 `~/.workbuddy/mcp.json` 是否用同一份 schema 校验（本机已确认客户端装有运行数据，但该文件尚未生成）；以及它是否也存在 `command` 被当 shell 字符串解析的问题。
- WorkBuddy 工具 description 是否常驻注入、长度上限与注入时机。
- 三家宿主同时挂载 `admin-assistant`、`im-archive` 与 `memory` 三个 server 的端到端行为（工具清单层面待验证，含工具前缀 `mcp__im-archive__*` / `mcp__memory__*` 与可选 hook matcher）。
