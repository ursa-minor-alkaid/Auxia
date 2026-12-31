# memory-mcp

独立、中立的记忆 MCP server（stdio 传输；server 名 `memory`，版本 `0.3.2`）。只负责本地文件记忆的索引、读取、检索、直接写入与整理，不依赖其它模块，零配置即可使用。

## 安装与运行

- 运行环境：Node.js `>= 22.5.0`。
- 包内不新增第三方依赖；构建产物为 `dist/index-memory.cjs`，同一流程（`npm run build`）还会打出 SEA 单文件 `dist/memory-mcp.exe`（自包含，不依赖本机 Node）。
- 把产物复制到固定目录供宿主接入时，要与 `admin-assistant.exe` **一并更新**：安装目录里缺 `memory-mcp.exe` 时宿主会报"不是内部或外部命令"（鉴别方法见 `docs/04` B30）。
- 构建后由宿主以 stdio 方式启动：

```json
{
  "mcpServers": {
    "memory": {
      "command": "node",
      "args": ["<路径>/dist/index-memory.cjs"]
    }
  }
}
```

- 也可作为独立包安装（`bin` 名为 `memory-mcp`，指向 `dist/index-memory.cjs`）。
- 所有日志写 stderr；stdout 只输出 JSON-RPC。

## 配置

默认配置文件：`~/.memory-mcp/config.json`；环境变量 `MEMORY_MCP_CONFIG` 可指向其它路径。配置文件缺失时使用默认值（零配置可用）。运行期按配置文件 mtime / size 热加载：新配置有效则生效；新配置无效则沿用上次有效配置（原因记录在 `configState.reloadError`，`memory_index` 的 warnings 会提示）。

```json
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

| 字段 | 默认值 | 说明 |
| --- | --- | --- |
| `globalDir` | `~/.memory-mcp/memory` | 全局记忆根目录（`INDEX.md`、`topics/`、`sources/`、`.trash/`、`.lock` 均位于其下）；跨项目共用，位置与结构不变 |
| `projectSubdir` | `.memory` | 项目子目录；项目层为 `<项目根>/<projectSubdir>`（即 `<项目根>/.memory`）；默认值在 1.10 阶段由 `memory` 改为 `.memory` |
| `projectRoot` | 已废弃 | 保留解析以兼容旧 `config.json`，仅用于旧目录检测提示，不再参与项目层路径计算 |
| `auditFile` | `~/.memory-mcp/audit.log` | JSONL 审计日志（写入前统一脱敏） |
| `memory.maxLines` | `300` | 常驻索引行数上限 |
| `memory.maxBytes` | `25600` | 常驻索引字节上限（UTF-8） |

说明：

- 已移除 `proposalTtlHours`（待审机制不存在）。
- 全局层、当前项目层各自受 `maxLines` / `maxBytes` 约束，且「全局 + 当前项目层合计」也受同一上限约束；超限整批拒绝并提示，不会静默丢弃。
- 已删除 `project` 子项目命名空间语义：不再存在 `<projectRoot>/<project>/<projectSubdir>`；`project` 参数现在可选、**只接受当前项目根路径**（绝对或 `~` 开头），用于确认或兜底，指向别的项目直接报错，不允许跨项目读写项目记忆。

项目身份与项目层：

- 项目层记忆位于每个项目文件夹内 `<项目根>/.memory/`（内含 `INDEX.md` + `topics/` + `sources/`）；各项目独立索引与配额、**互不可见、不共用**，只有全局记忆跨项目共用。
- 项目身份判定优先级：环境变量 `MEMORY_PROJECT_ROOT` → MCP roots（宿主声明的工作区）→ 进程 cwd（带安全检查：拒绝安装目录 / `globalDir` 及其父子目录 / 文件系统根，且必须是存在的目录；已废弃 `projectRoot` 不再无条件拒绝，只有当新项目层目录会与旧版本遗留的项目层目录（含 `INDEX.md` 且无本版本标记文件 `.memory-mcp-layer.json`）重合时才拒绝）；每次工具调用重新解析，不缓存。
- 判定失败即报错：项目层读写直接拒绝，不回落任何共用目录、不创建任何文件；`memory_index` 返回 `currentProject: null` 与原因。
- 项目记忆目录内由 server 自动写 `.gitignore`（内容 `*`）防止记忆随 git 提交；仅当文件不存在时创建，不覆盖已有文件；读取类工具不创建目录。
- 旧数据不自动迁移：`<projectRoot>/memory/`、`<projectRoot>/<project>/memory/` 原样保留，`memory_index` 只给一次性提示。

## 工具（5 个）

### `memory_index`

返回全局与当前项目两份常驻索引内容与实际路径、`currentProject: { root, source }`（`source` ∈ `env` / `roots` / `cwd` / `argument`；项目判定失败时 `currentProject: null` 与原因）、计量（行数 / 字节 / 上限）、`needsCompaction` 与原因、过期条目统计，以及一次性 `notices`（旧 `pending/` 目录清理提示、旧版记忆位置提示）。只读，不改记忆文件（项目目录不存在时不创建目录与 `.gitignore`）。

### `memory_read`

按主题名 / 主题 id / `topics/<文件>` / 记忆目录内绝对路径读取详情层，返回路径、内容、frontmatter 元数据与 `trust` 字段。默认隐藏已过期条目，`includeExpired: true` 可查看。

### `memory_search`

在常驻索引、`topics/`、`sources/` 中检索关键词（空格分隔，全部命中）。返回命中项的 scope、kind、id、标题、`trust`、元数据、路径与短片段，不返回全文与原文内容。默认隐藏过期条目，`includeExpired: true` 可检索。

### `memory_write`

直接写入记忆，`items` 为 1–20 条的数组，整批预检通过后落盘：

- `mode`：`add`（默认）/ `update` / `delete`。
- `add` / `update` 必填：`content`（≤ 400 字符，疑似密码 / token / 授权码 / 会话密钥等明文直接拒绝）、`type`（`偏好` / `联系人` / `常用站点` / `办事 SOP` / `索引指针`）、`source`（`人工` / `邮件` / `微信` / `网页`；非「人工」必须给 `source_path`）、`updated_at`（ISO 日期）、`expires_at`（ISO 日期或 `never`）。
- `delete` 只需 `scope` + `topic`（或 `id`）。
- `scope` 默认 `global`，可传 `project`（项目层）；`project` 参数可选、只接受当前项目根路径（绝对或 `~` 开头），指向别的项目直接报错；项目判定失败时项目层读写被拒绝、不回落、不创建文件。`topic` 在 `add` 时为可选主题文件名基，在 `update` / `delete` 时为已有主题的 stem 或元数据 id。
- 返回路径 + 计数（新增 / 更新 / 删除）+ 每条 `id` / 标题 / `topicPath`，不回传正文全文。
- **同 topic 去重策略**：`add` 时若目标主题已存在（由 `topic` 或标题生成，或同批次重复），直接拒绝整批并提示改用 `mode=update`；不自动覆盖、不自动加后缀。`update` 原地重写同一主题文件并保留原 id，索引行原位替换。
- `delete` 不直接抹除文件：主题文件与同名 `sources/` 指针移入全局 `<globalDir>/.trash/<时间戳>-<文件名>`（项目条目文件名带项目根前缀），可人工恢复。

### `memory_compact`

直接整理（调用即生效，无待审步骤）：

- 删除已过 `expires_at` 的条目；
- 合并旧逻辑遗留的重复条目（`<base>-<6位hex>.md` 且存在 `<base>.md`）：用最新内容更新正式条目，其余重复文件删除；
- 被删文件移入全局 `<globalDir>/.trash/<时间戳>-<文件名>`（项目条目文件名带项目根前缀）；清理 `INDEX.md` 对应行与 `sources/` 指针；写审计；
- 可传 `scope`（`global` / `project`）与 `project`；返回 `status`（`compacted` / `nothing_to_compact`）、`updatedCount`、`deletedCount`、`trashed` 与条目摘要。

## 数据布局

```
<globalDir>/
  INDEX.md            常驻索引层：只放索引行与指针（每条 1–2 行，不放内容）
  topics/<主题>.md    详情层：frontmatter（type / source / updated_at / expires_at / id / source_path? / trust?）+ 正文
  sources/<主题>.md   来源指针层：只存 source_path 指向的来源文件路径，不存原文
  .trash/             软删除回收站：<时间戳>-<文件名>（项目条目带项目根前缀）
  .lock               并发独占锁（wx 创建，写入 / 压缩期间存在）
  pending/            旧版目录：仅忽略并一次性提示，不再写入
```

- 项目层位于每个项目文件夹内 `<项目根>/.memory/`（`projectSubdir` 默认 `.memory`；内含 `INDEX.md` + `topics/` + `sources/` + server 自动写的 `.gitignore`（内容 `*`）与本版本标记文件 `.memory-mcp-layer.json`），各项目独立索引与配额、互不可见、不共用；`.trash/` 与 `.lock` 仍在全局 `<globalDir>`。
- 标记文件 `.memory-mcp-layer.json`（内容 `{"kind":"project-layer","schema":1}`）在项目层首次写入时创建，用于区分本版本创建的项目层与旧版本遗留目录：只有「含 `INDEX.md` 且没有该标记」的目录才被当作旧项目层记忆保护（不写入、不迁移、只提示）。
- 旧 `<projectRoot>/memory/` 与 `<projectRoot>/<project>/memory/` 原样保留、不自动迁移。
- 信任标记：`source` 非「人工」的条目写入 topics 时带 `trust: untrusted`；`memory_read` / `memory_search` 返回 `trust` 字段（人工 `trusted`，外部 `untrusted`）。
- 审计：`action` 为 `memory_write` / `memory_compact`，`result` 为 `ok` / `rejected` / `limit_exceeded` / `error`；无人值守拒绝额外记录 `action=memory_write:delete` 或 `memory_compact`、`result=denied`。
- 并发：写入与压缩期间以 `<globalDir>/.lock` 独占锁（`wx` 创建、约 2 秒重试、超时拒绝并写审计）；启动时清理超过 10 分钟的陈旧锁。

## 无人值守策略

环境变量 `AA_UNATTENDED` 非空且不为 `0` / `false` / `no` / `off` 时视为无人值守：

- 拒绝 `memory_write` 的 `delete` 模式（`add` / `update` 允许）；
- 拒绝 `memory_compact`；
- 拒绝由工具侧本地执行并写审计，不依赖宿主权限档。

## 与旧数据的兼容

- 数据格式保持不变：`INDEX.md`、`topics/*.md`（四字段 frontmatter，另加 `id` / `source_path` / 外部来源 `trust: untrusted`）、`sources/` 指针。
- 旧 `pending/` 目录会被忽略；首次 `memory_index` 返回一次性清理提示（不自动删除）。
- 若默认 `globalDir` 不存在而 `~/.admin-assistant/memory` 存在，或检测到 `<projectRoot>/resources/文档汇总/memory`、`<projectRoot>/memory`、`<projectRoot>/<project>/memory`，`memory_index` 返回一次性提示；不会自动迁移、不会自动修改配置（旧目录原样保留，迁移单独进行）。
- `projectRoot` 旧字段仍可解析（兼容旧 `config.json`），仅用于旧目录检测提示；项目记忆已不再写在这些旧位置，而是每个项目文件夹内 `<项目根>/.memory/`。
- 不再提供 `memory_propose` / `memory_commit`，也没有待审 TTL / 审批号 / 条目数上限；外部来源内容仍视为不可信输入，通过 `trust: untrusted` 显式标记。
