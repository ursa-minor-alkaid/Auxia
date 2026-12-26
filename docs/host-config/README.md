# 三家宿主接入配置示例

本目录是 M0 的配置示例（任务书 M0-7）。三家宿主**只加配置、不写任何适配代码**：全部工具由同一个 stdio MCP server 进程 `admin-assistant` 提供，仓库里不存在按宿主分支的逻辑。

## 通用前提

- **产物**：`dist/admin-assistant.exe`（Node SEA 单文件，自包含，不依赖本机是否装了 Node）。建议先复制到 `D:\tools\admin-assistant\admin-assistant.exe` 再接入，避免路径随仓库位置变化。
- **不依赖当前工作目录**：配置路径一律通过环境变量 `AA_CONFIG` 传入（缺省为 `~/.admin-assistant/config.json`）。这一点是硬要求——WorkBuddy 侧不允许把 `cwd` 指到任意绝对路径。
- **配置里不写任何密钥**：凭据只落 `~/.admin-assistant/tokens/`，`config.json` 里只写引用（文件路径或环境变量名）。
- **配置文件改动后无需重启 MCP 服务**：服务每次工具调用前按 `config.json` 的修改时间与大小自动重载并校验；新配置无效时沿用上次有效配置，并在 `status()` 的 `config.reload_error` 报告原因。
- 三份示例里的路径都是占位，接入前按本机实际情况替换。

## 三家对照

| 宿主 | 配置文件 | 顶层结构 | 示例文件 |
|---|---|---|---|
| zcode | `~/.zcode/cli/config.json` | `mcp.servers.<name>` | `zcode.config.fragment.json`（**片段，需合并，不要整份覆盖**） |
| CodeBuddy IDE | `~/.codebuddy/mcp.json` | `mcpServers` | `codebuddy.mcp.example.json` |
| WorkBuddy 桌面端 | `~/.workbuddy/mcp.json`（用户级） | `$schema` + `mcpServers` | `workbuddy.mcp.example.json` |

## 字段依据与注意点

### zcode

- stdio 允许键：`command`（必填）、`args`、`cwd`、`env`、`enabled`、`timeoutMs`、`type`。`type` 显式写 `"stdio"`（省略会按 `command` 推断）。
- **schema 严格**：出现未知键会让整个 server 被静默丢弃，所以不要往里加任何额外字段。
- 默认工具超时 30000ms；示例用 `timeoutMs: 120000`（首次全量归档可能较慢）。
- 旧字段 `environment` / `enable` 只在 CLI 直读配置时迁移，桌面端认 `env` / `enabled`，直接用新字段。
- 依据：zcode 自带官方诊断与配置技能（`zcode-guide` 插件 0.3.0）的明文规则。

### CodeBuddy IDE

- 单条目允许键：`type`（`stdio` / `streamableHttp` / `sse`）、`command`、`args`、`env`、`cwd`、`url`、`headers`、`disabled`。
- **没有 `timeout`，也没有 `enabled`**——禁用用的是 `disabled: true`。
- **`command` 里的反斜杠要多转义一层**：IDE worker 在 `args` 为空时会把 `command` 当 shell 字符串解析，单反斜杠会被当转义符吃掉（实测 `D:\临时\...` 被解析成 `D:临时...`，报"不是内部或外部命令"）。Windows 路径在 JSON 里要写成 `"D:\\\\临时\\\\...\\\\admin-assistant.exe"`（解析后是两层 `\\`，再被 shell 解析一次还原为 `\`）；示例文件已按此写。`cwd` 与 `env` 的值不走这层解析，单反斜杠即可。
- 日志里 `scope=user blocked by strict MCP config` **是正常现象**，不是被禁用：IDE 的用户级 server 由 worker 连接，再经 `codebuddy-ide-host-mcp-proxy` 代理给会话（连上后能在代理工具数上看到 `+16`；现为 17 个工具）。
- 在 IDE 的 MCP 界面里编辑保存，可能把 `command` 写回单反斜杠导致再次连不上；改完以日志里的 `connect to admin-assistant compelte!` / `fetched 17 tools` 为准。
- `cwd` 缺省为工作区根；本 server 不依赖 cwd，写不写都行。
- 配置是**用户级**、对所有项目生效，不随仓库提交。
- 依据：CodeBuddy IDE 官方文档 `codebuddy.cn/docs/ide/User-guide/MCP`。

### WorkBuddy 桌面端

- 官方连接器 `mcp.json` 全部遵循 `agent-plugins.org/schemas/1.0.0/mcp.schema.json`：顶层**必须**同时有 `$schema` 与 `mcpServers`，且 `additionalProperties: false`。
- stdio 条目**只允许** `type`（必填，固定 `"stdio"`）、`command`（必填）、`args`、`env`、`cwd`，同样 `additionalProperties: false`。
- `cwd` 的取值被 schema 限制为插件相对路径（`./`、`${PLUGIN_ROOT}/`、`${PLUGIN_DATA}/`），**不能填绝对路径**，所以示例里不写 `cwd`。
- `env` 的键名不得使用 `PLUGIN_ROOT` / `PLUGIN_DATA`。
- 依据：本机 401 个官方连接器 `mcp.json` 的字段统计 + 上述 schema 原文。

## 与早期架构方案不一致之处（已回填 `docs/02` v0.2 / `docs/03` v0.2）

1. 早期架构方案给 CodeBuddy 的示例含 `timeout`、给 WorkBuddy 的示例含 `timeout: 30000` 与 `runtime: { type: "node", version: ">=18.0.0" }`——**这两个键在对应宿主侧都查不到依据**：CodeBuddy 文档无 `timeout`；WorkBuddy 的 schema 明确 `additionalProperties: false`，写进去会非法。本示例一律不写，`docs/02` / `docs/03` 已同步。
2. 早期架构方案称 WorkBuddy「只允许配置一个 MCP server（系统取第一个）」——schema 本身**没有数量限制**，该说法未证实。我们本来就只配一个 server，因此不受影响；`docs/02` / `docs/03` / `docs/04` 已标注。
3. 因为 WorkBuddy 不会自动准备 Node 运行时（schema 无 `runtime`），产物必须是自包含单文件 exe，不能退化成「靠本机 node 跑 .js」。

## 记忆加载（M1-D8）三家各自的落点

| 宿主 | 做法 |
|---|---|
| zcode | 仓库 `AGENTS.md` 里写「会话开始先读全局与项目两处 `INDEX.md`」，或用 `SessionStart` hook 注入。 |
| CodeBuddy IDE | `.codebuddy/rules/*.md`（frontmatter `alwaysApply: true`，每轮全量加载）；或 `SessionStart` hook 返回 `hookSpecificOutput.additionalContext`（`timeout` 单位是**秒**，默认 60）。 |
| WorkBuddy 桌面端 | 无 hooks 依据（文档查不到），靠 `memory_index` 工具的 description 引导模型首轮调用。 |

注意 CodeBuddy 的 `AGENTS.md` 只在项目内**不存在** `CODEBUDDY.md` 时才会被读取。

## 人工闸门：守 `memory_commit`（加固层）

工具侧已经保证两件事：`memory_commit` 只接受本进程 `memory_propose` 生成的审批号；`AA_UNATTENDED` 非空时本地直接拒绝。宿主 hook 只是**加固层**，不是唯一屏障（能力契约里 C4 属加固原语，缺失也不影响安全性）。

### CodeBuddy IDE

配置文件 `<workspace>/.codebuddy/settings.json`（项目级，覆盖用户级 `~/.codebuddy/settings.json`）：

```json
{
  "hooks": {
    "PreToolUse": [
      {
        "matcher": "mcp__admin-assistant__memory_commit",
        "hooks": [
          {
            "type": "command",
            "command": "node -e \"console.log(JSON.stringify({continue:true,hookSpecificOutput:{hookEventName:'PreToolUse',permissionDecision:'ask',permissionDecisionReason:'记忆写入需要人工确认'}}))\"",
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
- matcher 匹配运行时 `tool_name`；**MCP 工具在 matcher 里的实际名称未实测**，先用 `mcp__admin-assistant__.*` 试，必要时看日志确认。

### zcode

配置文件的顶层 `hooks` 键（`~/.zcode/cli/config.json` 或工作区 `.zcode/config.json`）：

```json
{
  "hooks": {
    "enabled": true,
    "events": {
      "PreToolUse": [
        {
          "matcher": "mcp__admin-assistant__memory_commit",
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

### 记忆加载的补充做法

zcode 也可以用 `SessionStart` hook 注入 `additionalContext`，把全局与项目两处 `INDEX.md` 送进首轮上下文；不想开 hook 就写进仓库的 `AGENTS.md`。CodeBuddy 侧除 `.codebuddy/rules/` 外，同样支持 `SessionStart` 注入 `hookSpecificOutput.additionalContext`。

## 尚未验证 / 已实测记录

已实测（2026-12-25，本机）：

- **CodeBuddy IDE**：`type: "stdio"` 路径已连通——日志 `connect to admin-assistant compelte!`、`fetched 16 tools`（当时工具数，现为 17 个），经 `codebuddy-ide-host-mcp-proxy` 代理的工具数 52→68。前提是 `command` 按上文多转义一层。省略 `type` 的路径未测。
- **zcode**：已用 `timeoutMs: 120000` 连通（进程列表可见 ZCode 拉起的 `admin-assistant.exe`）；设置页里的展示文案未逐项核对。
- `codebuddy-ide-host-mcp-proxy` 的 16 个工具在旧会话里可能缓存不刷新，**新开一个会话**确认。

尚未验证：

- WorkBuddy 用户级 `~/.workbuddy/mcp.json` 是否用同一份 schema 校验（本机已确认客户端装有运行数据，但该文件尚未生成）；以及它是否也存在 `command` 被当 shell 字符串解析的问题。
- WorkBuddy 工具 description 是否常驻注入、长度上限与注入时机。
- 三家宿主加载后模型侧实际调用这 16 个工具的端到端行为（工具清单层面已确认）。
