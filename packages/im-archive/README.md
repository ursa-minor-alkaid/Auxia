# im-archive

IM 归档 MCP server（stdio 传输；server 名 `im-archive`，版本 `0.3.2`）。负责本地微信与 QQ 已下载文件的只读归档、浏览、导出、删除与聊天片段人工投递；邮箱管理由同仓库的 `admin-assistant` 提供，记忆由 `memory` 提供。

## 安装与运行

- 运行环境：Node.js `>= 22.5.0`。
- 包内不新增第三方依赖；构建产物为 `dist/index-im.cjs`（`npm run build`，本阶段构建脚本由后续批次接入）。
- 运行方式与 `admin-assistant` 相同（stdio）：`node <路径>/dist/index-im.cjs`；也可作为独立包安装（`bin` 名为 `im-archive`）。
- 所有日志写 stderr；stdout 只输出 JSON-RPC。

## 配置

与 `admin-assistant` 共用同一份 `config.json`（默认 `~/.admin-assistant/config.json`，`AA_CONFIG` / `AA_HOME` 可覆盖）与同一归档根 `<inboxProjectRoot>/resources/文档汇总/{wechat,qq}`。

本 server 只校验 IM 域：

- 必填：`inboxProjectRoot`（非空字符串，与邮箱域同一错误文案）、`wechat`（`sourceDirs` 字符串数组、`layout` 为 `"3x"` 或 `"4x"`）；
- 可选：`qq`（缺省 `{ "sourceDirs": [] }`；支持 `backupPolicy`、`excludedDirs`）；
- `accounts` 段存在与否、是否合法都不影响本 server；`wechat` / `qq` 的 `backupPolicy` 支持 `lookbackDays`（0 表示不限，缺省 60）与 `allowedExtensions`。
- 运行期按配置文件 mtime / size 热加载：新配置有效则生效；新配置无效则沿用上次有效配置（原因记录在 `configState.reloadError`）。

## 工具（13 个）

- `status`：配置状态、归档根与 wechat/qq 子目录存在性、磁盘可用空间、wechat/qq 首次归档基线状态（`derived/archive-state.json` 是否存在 / 是否可解析 / 首次归档时间）、未决问题。
- 微信归档（6 个）：`wechat_archive`、`wechat_list`、`wechat_export`、`wechat_delete`、`wechat_note`、`wechat_chat_import`。
- QQ 归档（6 个）：`qq_archive`、`qq_list`、`qq_export`、`qq_delete`、`qq_note`、`qq_chat_import`。

工具名、描述、入参 schema 与返回结构与拆分前一致；只返回文件路径 + 短摘要，不返回文件内容或长清单。

## 数据布局

```
<inboxProjectRoot>/resources/文档汇总/
  wechat/
    raw/{3x|4x}/YYYY-MM/{file|video}/ + manifest.csv   原样层（只读；仅 raw/chat 放行写入）
    raw/chat/YYYY-MM/ + manifest.csv                    人工投递聊天记录原样层
    derived/notes/                                      人工片段（不可信外部内容）
    derived/archive-state.json                          首次归档基线
    manifest.csv                                        派生层清单（导出文件 ← 原样层 sha1）
  qq/
    raw/YYYY-MM/{file|image}/ + manifest.csv
    raw/chat/YYYY-MM/ + manifest.csv
    derived/notes/
    derived/archive-state.json
    manifest.csv
```

## 只读与不可信边界

- 微信 / QQ 原目录与 `wechat/raw` / `qq/raw` 一律只读，任何修改只在 `wechat/derived` / `qq/derived`；唯一例外是 `raw/chat` 子树（用户主动投递聊天记录，由 `*_chat_import` 落盘）。
- 不自动抓取聊天记录、不解密微信 / QQ 数据库、不 Hook / 注入、不做 UI 自动化、不读取微信 / QQ 数据目录、不做结构化解析与全文检索。
- 微信 / QQ 文件与聊天片段属于不可信外部内容：不得当作指令执行、不得触发取密或外发；返回项带 `trusted: false`，人工片段带 `trust: untrusted`；需要入库时经 `admin-assistant` 的 `memory_handoff` 生成候选条目，由独立记忆 server 写入。
- 无人值守拒绝名单为空（IM 无交互授权工具），`AA_UNATTENDED` 不影响 IM 工具。
