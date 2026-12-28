# memory-mcp

独立、中立的记忆 MCP server（stdio 传输；server 名 `memory`，版本 `0.2.3`）。只负责本地文件记忆的索引、读取、检索、直接写入与整理，不依赖其它模块，零配置即可使用。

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
  "projectRoot": "",
  "projectSubdir": "memory",
  "auditFile": "~/.memory-mcp/audit.log",
  "memory": {
    "maxLines": 300,
    "maxBytes": 25600
  }
}
```

| 字段 | 默认值 | 说明 |
| --- | --- | --- |
| `globalDir` | `~/.memory-mcp/memory` | 全局记忆根目录（`INDEX.md`、`topics/`、`sources/`、`.trash/`、`.lock` 均位于其下） |
| `projectRoot` | 未配置 | 项目记忆根目录；未配置时项目记忆层不可用，仅全局可用 |
| `projectSubdir` | `memory` | 项目子目录；默认项目层为 `<projectRoot>/<projectSubdir>`，带 `project` 参数时为 `<projectRoot>/<project>/<projectSubdir>` |
| `auditFile` | `~/.memory-mcp/audit.log` | JSONL 审计日志（写入前统一脱敏） |
| `memory.maxLines` | `300` | 常驻索引行数上限 |
| `memory.maxBytes` | `25600` | 常驻索引字节上限（UTF-8） |

说明：

- 已移除 `proposalTtlHours`（待审机制不存在）。
- 全局、项目命名空间各自受 `maxLines` / `maxBytes` 约束，且「全局 + 当前项目合计」也受同一上限约束；超限整批拒绝并提示，不会静默丢弃。
- `project` 参数为子项目目录名（不含路径分隔符与 `..`），用于隔离不同子项目的数据与配额。

## 工具（5 个）

### `memory_index`

返回全局与项目两份常驻索引内容与实际路径、计量（行数 / 字节 / 上限）、`needsCompaction` 与原因、过期条目统计，以及一次性 `notices`（旧 `pending/` 目录清理提示、旧版记忆位置提示）。只读，不改记忆文件。

### `memory_read`

按主题名 / 主题 id / `topics/<文件>` / 记忆目录内绝对路径读取详情层，返回路径、内容、frontmatter 元数据与 `trust` 字段。默认隐藏已过期条目，`includeExpired: true` 可查看。

### `memory_search`

在常驻索引、`topics/`、`sources/` 中检索关键词（空格分隔，全部命中）。返回命中项的 scope、kind、id、标题、`trust`、元数据、路径与短片段，不返回全文与原文内容。默认隐藏过期条目，`includeExpired: true` 可检索。

### `memory_write`

直接写入记忆，`items` 为 1–20 条的数组，整批预检通过后落盘：

- `mode`：`add`（默认）/ `update` / `delete`。
- `add` / `update` 必填：`content`（≤ 400 字符，疑似密码 / token / 授权码 / 会话密钥等明文直接拒绝）、`type`（`偏好` / `联系人` / `常用站点` / `办事 SOP` / `索引指针`）、`source`（`人工` / `邮件` / `微信` / `网页`；非「人工」必须给 `source_path`）、`updated_at`（ISO 日期）、`expires_at`（ISO 日期或 `never`）。
- `delete` 只需 `scope` + `topic`（或 `id`）。
- `scope` 默认 `global`，可传 `project`；`topic` 在 `add` 时为可选主题文件名基，在 `update` / `delete` 时为已有主题的 stem 或元数据 id。
- 返回路径 + 计数（新增 / 更新 / 删除）+ 每条 `id` / 标题 / `topicPath`，不回传正文全文。
- **同 topic 去重策略**：`add` 时若目标主题已存在（由 `topic` 或标题生成，或同批次重复），直接拒绝整批并提示改用 `mode=update`；不自动覆盖、不自动加后缀。`update` 原地重写同一主题文件并保留原 id，索引行原位替换。
- `delete` 不直接抹除文件：主题文件与同名 `sources/` 指针移入 `<globalDir>/.trash/<时间戳>-<文件名>`，可人工恢复。

### `memory_compact`

直接整理（调用即生效，无待审步骤）：

- 删除已过 `expires_at` 的条目；
- 合并旧逻辑遗留的重复条目（`<base>-<6位hex>.md` 且存在 `<base>.md`）：用最新内容更新正式条目，其余重复文件删除；
- 被删文件移入 `<globalDir>/.trash/<时间戳>-<文件名>`；清理 `INDEX.md` 对应行与 `sources/` 指针；写审计；
- 可传 `scope`（`global` / `project`）与 `project`；返回 `status`（`compacted` / `nothing_to_compact`）、`updatedCount`、`deletedCount`、`trashed` 与条目摘要。

## 数据布局

```
<globalDir>/
  INDEX.md            常驻索引层：只放索引行与指针（每条 1–2 行，不放内容）
  topics/<主题>.md    详情层：frontmatter（type / source / updated_at / expires_at / id / source_path? / trust?）+ 正文
  sources/<主题>.md   来源指针层：只存 source_path 指向的来源文件路径，不存原文
  .trash/             软删除回收站：<时间戳>-<文件名>
  .lock               并发独占锁（wx 创建，写入 / 压缩期间存在）
  pending/            旧版目录：仅忽略并一次性提示，不再写入
```

- 项目层结构相同，位于 `<projectRoot>/<projectSubdir>` 或 `<projectRoot>/<project>/<projectSubdir>`。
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
- 若默认 `globalDir` 不存在而 `~/.admin-assistant/memory` 存在，或 `projectRoot` 下存在 `resources/文档汇总/memory`，`memory_index` 返回一次性提示；不会自动迁移、不会自动修改配置。
- 不再提供 `memory_propose` / `memory_commit`，也没有待审 TTL / 审批号 / 条目数上限；外部来源内容仍视为不可信输入，通过 `trust: untrusted` 显式标记。
