# 05 · MVP 修订方案

> 日期：2026-12-26　　状态：已确认（2026-12-26）；需求与架构文档已同步；代码已全部实现（2026-12-26），待真机验证
>
> 依据：① 用户 2026-12-26 在开发对话中的明确指令；②《MCP调试问题反馈1.md》《MCP调试问题反馈2.md》（原文一字不动地保留在附录 A、B）；③ 仓库当前代码（`main`，`a8f63ee`）；④ `docs/01`–`docs/04`。
>
> 优先级：用户反馈与需求文档冲突时，以用户反馈为准。需要改动文档的地方集中在 §8。

## 0. 现状基线

| 项 | 现状 |
|---|---|
| 代码范围 | M0（骨架与接入）+ M1（归档三件套）已完成 |
| 今天的提交 | `76eb8cc` 三家只扫收件箱；`71bc2ac` Gmail 改走应用专用密码 + IMAP、代理支持；`a8f63ee` Outlook 授权引导与报错提示。三者均已提交，未推送、未重新打包 |
| 检查 | `npm run typecheck` 通过；`npm test` 103 项通过、1 项按设计跳过（真实账号集成用例） |
| 用户手上的版本 | 另一台电脑的 `D:\tools\admin-assistant\admin-assistant.exe` 是今天改动之前打的包。所以"垃圾箱和已删除一起拉""Outlook 跨文件夹""限速拖慢所有邮箱"三条在仓库里已经解决，但用户那边还看得到 |
| 真机验证 | Gmail 应用专用密码、Outlook 登录、代理链路都只做了配置、单元测试和连通性验证（经代理到 `imap.gmail.com` 握手成功，到微软登录接口返回 200），没有用真实账号端到端跑通 |

## 1. 逐条处置总表

"现状"一栏是对**当前仓库代码**逐条核对的结果，不是对用户手上那个包。

### 1.1 邮箱接入（本次对话）

| 编号 | 内容 | 现状 | 处置 | 详见 |
|---|---|---|---|---|
| A1 | 三个邮箱只扫收件箱 | 已完成 | — | §2.1 |
| A2 | Gmail 改走"应用专用密码 + IMAP" | 已完成，待真机验证 | — | §2.1 |
| A3 | 本机代理支持 | 已完成 | — | §2.1 |
| A4 | Outlook 授权做顺 | 已完成，待真机验证 | — | §2.1 |
| A5 | 学校邮箱（巴黎萨克雷）怎么接 | 未处理 | 新增做法说明 | §2.3 |
| A6 | 文档与反馈冲突 | 未处理 | 列出待改条目 | §8 |

### 1.2 《MCP调试问题反馈1》

| 编号 | 问题 | 现状 | 处置 | 详见 |
|---|---|---|---|---|
| P1 | 项目记忆绑定 `inboxProjectRoot`，多个子项目共用一份 | 仍存在 | 采纳：命名空间参数 + 可选配置；不默认取客户端工作目录 | §7.1 |
| P2 | 记忆只能追加，不能更新或删除，缺维护工具 | 仍存在 | 采纳；更新、删除、压缩走"提议 → 确认 → 提交" | §7.2 |
| P3 | 待审条目只在内存、30 分钟过期 | 仍存在 | 采纳：落盘、延长有效期、可查询 | §7.3 |
| P4 | QQ 默认限速每次 1–5 分钟 | 部分解决：非 QQ 主机已不等待，QQ 仍是 1–5 分钟 | 采纳：降默认值、退避分开配、批量拉取、文档化 | §3.5 |
| P5 | 配置只在启动时加载一次 | 仍存在 | 采纳：按文件修改时间自动重载 | §4 |
| 附 | 使用方临时规避方式 | — | 原文保留在附录 A；本轮实现后不再需要 | — |

### 1.3 《MCP调试问题反馈2》

| 编号 | 问题 | 现状 | 处置 | 详见 |
|---|---|---|---|---|
| C1 | `mail_sync` 没有时间范围参数（§一、§二第 1 点） | 仍存在 | 采纳 | §3.1 |
| C2 | 三家全量分支不做日期过滤（§一、§四第 2 点） | 部分解决：Gmail 已去掉垃圾箱和已删除，Outlook 已限定收件箱；日期过滤都没有 | 采纳；Outlook 改为在轻量元数据上过滤 | §3.2 |
| C3 | 游标失效一回退就重新全量（§二第 3 点、§三） | 仍存在 | 采纳：保护窗口 + 先判重 | §3.6 |
| C4 | `mail_list` 的 `since` / `until` 只过滤本地，容易误解（§二第 4 点） | 仍存在 | 采纳：文案澄清 | §3.7 |
| C5 | 下载完整邮件后才判重，没有附件上限（§二第 5 点） | 仍存在 | 采纳：先判重后下载；附件上限作为可选开关 | §3.3、§3.7 |
| C6 | 中途取消或超时不能续传（§二第 6 点、§四第 4 点） | 仍存在 | 采纳：分批续传；进度通知作为附加项 | §3.4 |
| C7 | 主题乱码、入库日期回退（§六） | 部分定位 | 日期回退可修；乱码需要原始样本 | §5 |
| C8 | 微信改为"近 105 天 + 类型白名单"（§七） | 仍存在 | 采纳，含 7.4 的暂缓项 | §6 |
| — | 实测数据与临时规避步骤（§一的对比表、§五） | — | 作为验收基准；原文保留在附录 B | §9 |

## 2. 邮箱接入与登录

### 2.1 已完成的三步

| 改动 | 用户得到什么 | 还差什么 |
|---|---|---|
| 三家只扫收件箱（`76eb8cc`） | Gmail 只列收件箱、增量只看收件箱新增；Outlook 只对收件箱做增量，旧的全邮箱游标会自动重做收件箱全量；QQ 本来就是。邮件离开收件箱不删本地归档 | 真机验证 |
| Gmail 走应用专用密码（`71bc2ac`） | 开两步验证，生成 16 位应用专用密码，当授权码用，连 `imap.gmail.com:993`。不过期，不用建 Google 云项目 | 真机验证；企业或学校 Google 账号若被禁用应用专用密码，改用原来的 OAuth 方式 |
| 代理支持（`71bc2ac`） | 配置 `proxy`（如 `http://127.0.0.1:7890`）后，IMAP 连接与 Outlook 的登录、令牌请求走代理；带用户名密码的代理地址会被拒绝 | — |
| Outlook 授权做顺（`a8f63ee`） | 缺应用 ID 时打印注册步骤，可粘贴或用 `--client-id`；常见报错追加中文"怎么办"；授权码和令牌打码 | 真机验证 |

调研结论（已联网核实）：

- **Gmail**：个人账号的应用专用密码加普通 IMAP 仍可用，须开两步验证。Google 口头不推荐，没有查到停用时间表。
- **Outlook**：个人版和 Microsoft 365 都已关闭 IMAP 密码登录，账号密码和应用密码都登不上，只能 OAuth。授权不会 7 天过期：令牌有效期 90 天，每次使用自动换新。
- **本机网络**：`imap.gmail.com`、谷歌 API、`login.microsoftonline.com` 直连不通；QQ、微软 Graph 和邮件服务器直连可达；本机代理 `127.0.0.1:7890` 可用。

### 2.2 本轮还要做

- 重新打包，并替换另一台电脑上的 exe（见 §9）。
- 真机验证：Gmail 应用专用密码登录、Outlook 登录与续期、学校账号授权。
- README 增补"学校 / 公司账号"一节，内容见 §2.3。

### 2.3 学校邮箱（Université Paris-Saclay，微软 365）

调研结论：

- 用户在埃弗里校区，学校邮箱域名为 `etud.univ-evry.fr`（微软 365，网页版 `outlook.office365.com`）。用户已用 Thunderbird 登录该账号成功，说明学校租户放行了白名单内的邮件客户端。学校没有公布 IMAP 参数，也没有说明是否允许转到校外邮箱。
- **默认策略下，用户可以自己同意"白名单里的邮件客户端"读邮件**，Thunderbird 的应用身份在白名单里。所以不用自己注册应用，也不用找管理员，只要用学校账号登录一次并同意。本工具先把同一应用 ID 填入 `oauth.clientId`，用授权命令登录；若读邮件权限不被放行，再实现"IMAP + OAuth"的 Outlook 接入作为后备。前提是学校没有改过这条默认策略；被拦时会显示"需要管理员批准"。
- **转发到校外邮箱**：微软对新租户默认禁止，规则能建但不生效，发件人会收到退信。大概率走不通，但试一下成本很低。
- **自己注册应用**：默认策略下学生不能自己同意读邮件权限，仍然要管理员批准；大学还常直接关掉学生注册应用的入口。
- POP、EWS 受同一条策略限制，绕不过去。

做法与顺序：

1. **先试"借用已验证的邮件客户端身份"**：把 Thunderbird 的应用 ID 填进账号的 `oauth.clientId`，运行授权命令，用学校账号登录并同意。现有代码已支持，不需要改代码。
2. 不行再试转发：在网页版 Outlook 设转发到 QQ 邮箱，发一封测试信看能否收到。
3. 再不行，找学校 IT 批准。

需要用户知道的两点（已确认，见 §10）：

- 这不是正规做法。同意页上显示的应用名是 Thunderbird，不是本工具；对方更换应用身份后就会失效。
- 能否成功取决于学校的实际策略，只能试了才知道。授权时的回调地址能否对上，也需要实测。

本轮改动：README 增补这一节；授权命令遇到"需要管理员批准"时的提示里，补上"学校或公司账号可先试上述办法，或联系管理员"。

## 3. 邮件同步

### 3.1 时间范围参数（C1）

`mail_sync` 新增可选入参，对三个平台都生效：

| 参数 | 含义 |
|---|---|
| `since` | `YYYY-MM-DD`，只处理这天及之后收到的邮件 |
| `lookbackDays` | 回溯天数，与 `since` 二选一，`since` 优先 |
| `until` | `YYYY-MM-DD`，不处理这天之后收到的邮件，用于补一段历史 |
| `maxMessages` | 本次调用最多处理多少封，默认值见 §3.4 |

账号配置新增 `sync`：`{ lookbackDays }` 或 `{ since }`，用于该账号的首次全量和游标失效后的回退全量。

规则：

- 时间窗口**只约束全量分支**，即首次同步和游标失效回退。正常增量永远不受限，否则会漏新邮件。反馈里建议的 `initialOnly` 开关就是这个语义，所以默认如此，不需要单独的开关。
- 日期按"服务器收到时间"判断。
- 调用时传的参数优先于账号配置。

已确认（2026-12-26）：账号不配置时默认回溯 105 天，与微信一致，配 `lookbackDays: 0` 表示全量。

### 3.2 三家各自过滤，不下载超范围的邮件（C2）

| 平台 | 做法 |
|---|---|
| Gmail | 全量枚举加 `q=after:YYYY/MM/DD`，有 `until` 时加 `before:`；保持只列收件箱 |
| Outlook | 仍走收件箱增量接口枚举 ID，只取 `id`、收到时间、是否有附件，不下载正文；在本地按收到时间过滤后再下载。不用 `$filter`：这个接口是否支持没有把握，需要实测 |
| IMAP | 有窗口时改用 `UID SEARCH SINCE`，有 `until` 时加 `BEFORE`，不再只按 UID 数值下界。反馈里"旧邮件移回收件箱会拿到大 UID"正是数值过滤不可靠的原因 |

已知差异：IMAP 的 `SINCE` 按服务器收到时间判断，与邮件头里的日期可能差几封，即反馈里 70 封与 75 封的差别。这是正常现象，会写进工具说明。

### 3.3 先判重，后下载（C5）

现状：三个平台都是先下载完整邮件，入库时才按 `Message-ID` 判重。索引表里没有各平台的远端消息 ID。

改法：

- 新增映射表，记录"账号 + 平台 + 远端消息 ID → 已归档"。远端 ID 分别是 Gmail 的 `messageId`、Outlook 的 `id`、IMAP 的 `uidvalidity + uid`。
- 下载前先查这张表，已归档的直接跳过，不产生流量。
- 旧归档没有映射：第一次仍会下载一遍，入库判重后补上映射，之后不再重复。

### 3.4 分批续传、进度与取消（C6，以及 P4 里的续传部分）

约束，已调研：

- zcode 调工具默认 30 秒超时，可配；CodeBuddy 和 WorkBuddy 的超时没有依据。
- 进度通知要求客户端在请求里带进度令牌。三家宿主是否带、是否展示，都没有证据。
- 取消时 SDK 会给出取消信号，但现在的工具处理函数拿不到它。

改法：

- **每次调用只跑一批**：默认最多 200 封或运行 20 秒就返回。返回里写明"还有更多"和进度，再次调用时从落盘的进度继续。
- **每 20 封落盘一次进度**：Gmail 记页令牌和处理位置，Outlook 记下一页链接，IMAP 记最后完成的 UID。一轮跑完才写正式游标，游标语义不变。
- **取消与超时**：把请求上下文传进工具处理函数，在小批之间检查取消信号。被取消时保留进度，返回"已中断，可续传"。
- **进度通知作为附加项**：请求带进度令牌时才发送，不作为主路径。
- **进度查询**：`status()` 显示各账号是否有未完成的同步。
- 工具说明写明"首次同步大邮箱需要多次调用"。

### 3.5 QQ 限速默认值、批量拉取、文档化（P4）

现状：QQ 账号默认每次请求前等 1–5 分钟，每封邮件都要等一次，并且逐封拉取。`rateLimit` 字段在配置校验和工具说明里都没有解释。

改法：

- 默认请求间隔降为 1–3 秒随机。具体数值真机实测后再定；反馈建议 300 毫秒到 1 秒，先取保守值。
- 550 限频的退避单独配置，不再和日常间隔共用一个上限。默认从 1 分钟起、最长 5 分钟，重试 3 次。
- IMAP 批量拉取：一次请求取 20 个 UID 的原文，数量可配。Gmail 和 Outlook 没有取原始邮件的批量方式，保持逐封。
- `rateLimit` 进配置校验，写明字段、取值范围和默认值，并写进工具说明和 README。
- 非 QQ 主机默认不等待，这一条已完成。

### 3.6 游标失效后的保护窗口（C3）

时间窗口同样作用于回退全量。加上 §3.3 的先判重，游标失效后不会再把全部历史重新下载一遍。反馈 §五 的提醒"官方支持前切勿重置游标"，在本轮实现后不再必要。

### 3.7 其它（C4，以及 C5 的附件部分）

- `mail_list` 的说明写清：`since` 和 `until` 只过滤本地已归档的索引，不会去邮箱取邮件。
- 附件大小上限：新增可选配置，默认不限制（2026-12-26 已确认）；超限的附件跳过，并在返回里计数。
- 按条件批量删除：`mail_delete` 支持按账号和日期删除本地归档，先返回数量预览再执行，只动本地。按 ID 删除的单次 200 上限保留。这对应反馈里"上千封残留要分批删"。

## 4. 配置热加载（P5）

- 每次工具调用前按配置文件的修改时间检查，变了就重新加载并校验。校验失败时继续用上一次有效的配置，并在 `status()` 里报告原因。
- `status()` 增加配置的加载时间，不再有"启动快照"的问题。
- README 与宿主配置说明写明：改配置后无需重启。

## 5. 邮件解析（C7）

- **日期回退到抓取时间**：已定位。归档函数支持传入服务器收到时间，但三个平台都没有传，所以邮件头日期解析失败时直接落到当前时间。改法：平台把服务器收到时间传进去，即 IMAP 的内部时间、Gmail 的 `internalDate`、Outlook 的 `receivedDateTime`；邮件头日期失败时用它，两者都没有才用当前时间。
- **主题乱码**：现在完全依赖邮件解析库解码，没有兜底。改法：解码结果出现替换字符或典型乱码特征时，用 GB18030 重新解码原始邮件头。需要先拿到那封"腾讯企业微信"邮件的原始邮件头做样本，标为待核实后修。

## 6. 微信备份策略（C8）

| 项 | 规则 |
|---|---|
| 时间窗口 | 以文件修改时间为准，只处理最近 105 天内的文件。默认 105 天，可配置，可在调用时覆盖 |
| 类型白名单 | 文档 `.doc` `.docx` `.xls` `.xlsx` `.ppt` `.pptx` `.pdf` `.md` `.txt`；图片为常见图片格式。大小写不敏感。白名单优先于现有的视频和文件分类，不再归档视频 |
| 单文件大小 | 不设上限，用户已确认 |
| 过滤时机 | 复制前：先判扩展名，拿到修改时间后再判时间窗口 |
| 排除原因统计 | 区分"扩展名不符"和"超出时间窗口"。现有的缓存、缩略图、临时文件、数据库排除规则保留 |
| 配置入口 | `wechat.backupPolicy`，含 `lookbackDays` 和 `allowedExtensions`；`wechat_archive` 增加可选的 `lookbackDays` |
| 已归档数据 | 不自动删除，需要时用 `wechat_delete` |
| 去重与清单 | 月清单与跨路径去重保留；其它微信工具行为不变 |

- 排除原因写进返回摘要。已确认（2026-12-26）：不新增清单列（涉及 W3 的列约定）。
- 暂缓的两项保持暂缓：表情和贴图目录是否算图片；是否同时要求月份目录落在窗口内。实现时沿用修改时间，不覆盖表情和贴图目录。
- 需求文档：D13"不做前置过滤、全量归档"对微信不再适用，由本策略替代。D14"全量保留"仍适用于已归档的内容。
- 验收：用反馈里的实测目录跑一次，源数据约 37.6 GB，归档盘只剩 33 GB，要确认不再有写满风险。

## 7. 记忆

### 7.1 项目记忆根解耦（P1）

现状：项目记忆固定在 `<inboxProjectRoot>\resources\文档汇总\memory`。父目录下的多个子项目共用一份索引和配额。

改法：

- 记忆工具增加可选参数 `project`，即子项目目录名（不含路径分隔符）；记忆落在 `<归档根>\<project>\resources\文档汇总\memory\`，各子项目有独立的索引和配额。
- 配置增加可选的 `memoryProjectRoot`。配置了 `memoryProjectRoot` 时以它代替归档根；未配置时沿用现在的位置，旧数据不动。
- 不默认取 MCP 客户端的工作目录：三家宿主拉起服务进程时的工作目录是什么，没有实测过，不能作为依据。
- `memory_index` 返回实际使用的路径。
- D23"全局一份 + 项目补充"不变。

### 7.2 更新、删除、压缩与过期（P2）

- **过期过滤**：读与检索默认不返回已过有效期的条目，提供参数可显式包含。
- **就地更新**：提议时指定已有条目的主题或 ID，确认后原地更新文件和索引行，不再生成带后缀的新文件。
- **删除**：提议删除，人工确认后执行，连带清理原文库指针文件和索引行。
- **压缩**：`memory_compact` 生成方案，包括合并重复和清理过期，作为待审提议返回，人工确认后执行。
- **为什么不用"立即生效"的更新和删除工具**：D11 规定记忆落盘必须经人工确认；三家宿主都没有真正的只读权限档，直接删除会让无人值守任务也能改记忆。这是对反馈建议的调整，用户已确认接受（见 §10 第 2 条）。
- **计数**：只统计带指针的标准索引行，手写的备注行不再占配额。
- **描述与实现一致**：`memory_commit` 的说明改成与实际行为一致，即有过期条目只告警，不拦截写入。
- **超限口径统一**：提交前的预检与 `memory_index` 用同一套判断。
- 反馈里的最小复现步骤，即同名主题二次提交、过期后仍能搜到，作为验收用例。

### 7.3 待审条目持久化（P3）

- 待审批次与条目落到本地磁盘，提议和提交都读写它。进程重启或换进程后仍可提交。
- 有效期默认 24 小时，可配 `memory.proposalTtlHours`。过期文件在下次提议或提交时清理。
- `memory_index` 列出当前待审条目的数量和摘要。
- 无人值守时拒绝提交的规则不变。
- 返回的提示改为明确写出"待审条目保存在本地磁盘，重启后仍可提交，有效期 X 小时"。

## 8. 需要同步的文档条目

按 AGENTS.md，这些属于需求对话的职责。用户已确认以反馈为准，并由本开发会话直接改（见 §10 第 9 条）。

| 文档 | 条目 | 怎么改 |
|---|---|---|
| docs/01 | D6 | Gmail 主路径改为 IMAP + 应用专用密码，OAuth 为备选 |
| docs/01 | D13、R2"明确不做"里的前置过滤、W2 | 邮箱：只扫收件箱，加可配置时间窗口。微信：近 105 天，加类型白名单 |
| docs/01 | D14、N2 | 口径改为"已归档内容全量保留" |
| docs/01 | D17 | 补充按条件批量删除本地归档 |
| docs/01 | D10、D11、E4、E7、E8 | 更新、删除、压缩走"提议 → 确认 → 提交"；过期条目默认不返回 |
| docs/01 | D23 | 补充命名空间参数 |
| docs/02 | §8 选型、§10 待实测项、§11 映射表 | QQ 限速、Gmail 接入、分批续传、代理 |
| docs/03 | M1-B11、M1-D2、§5、§6.1、§8 第 9 条 | 限速默认值；压缩提前到本轮；新增本轮任务 |
| docs/04 | B4、B17–B21 | Gmail 应用专用密码、Outlook 90 天滚动、代理、超时与分批 |
| docs/99 | 变更记录 | 追加一条 |

## 9. 实施顺序、验收与部署

每批的节奏：改代码、补测试、更新 README，检查通过后提交，再由独立验证者复核。

1. QQ 限速默认值、批量拉取、`rateLimit` 文档化。先让首次同步可用。
2. 分批续传、取消、进度。
3. 时间范围参数、三家过滤、账号配置。
4. 先判重后下载。
5. 配置热加载。
6. 解析修复：日期回退；主题乱码拿到样本后再修。
7. 微信策略。
8. 记忆：过期过滤与计数，然后更新、删除、压缩，然后待审持久化，最后命名空间。
9. README 增补学校邮箱一节。
10. 文档同步、重新打包、真机验收。

M2 和 M3 的其余内容不受影响。

验收场景，直接取自反馈里的实测：

- QQ 收件箱 1103 封、设 105 天窗口：只下载窗口内的邮件，约 70–75 封；单次调用在 30 秒内返回；多次调用后续传完成；中途取消后重跑，不重复下载已归档的邮件。
- 默认限速下不再出现"9 分钟只落 2 封"。
- 游标失效后重跑，不重新下载全部历史。
- 改 `config.json` 新增账号后，无需重启即可同步。
- 同名主题二次提交会原地更新；过期条目默认搜不到；提议后重启进程仍可提交。
- 微信 37.6 GB 源数据只复制 105 天内的文档和图片。
- Gmail 应用专用密码、Outlook、学校账号各登录一次并完成同步。

部署：重新打包前先结束残留的 `admin-assistant.exe` 进程，否则打包会失败。然后替换另一台电脑上的 `D:\tools\admin-assistant\admin-assistant.exe`，并跑 `npm run test:artifact`。

## 10. 用户已确认的决定

2026-12-26 用户逐条确认如下：

1. 邮件默认回溯天数：默认 105 天，`0` 表示全量。
2. 记忆的更新、删除、压缩：接受"提议 → 确认 → 提交"，见 §7.2。
3. 项目记忆根：按方案，用"工具参数 `project` 加可选配置 `memoryProjectRoot`"，见 §7.1。
4. 附件大小上限：按方案，默认不限制（可选配置）。
5. 批量删除：按方案，新增按条件批量删除本地归档。
6. 微信的两个暂缓项：按方案，继续暂缓。
7. 学校邮箱：采用"借用已验证的邮件客户端身份"，学校邮箱域名 `etud.univ-evry.fr`；用户已用 Thunderbird 登录该账号成功。
8. 待审条目有效期：默认 24 小时。
9. §8 的文档：由开发会话直接改文档；改完先汇报，暂不改代码。

---

## 11. 实施状态

**已实现（2026-12-26），待真机验证。**

- 文档：`docs/02`（v0.3）、`docs/03`（v0.3）、`docs/04`（更新 B4、B15、B17–B20、C5，新增 E1–E6）、`docs/99`（追加一条）、`docs/host-config/README.md`（配置热加载说明）与 `README.md`（实现说明与真机验收清单）均已回填同步，`docs/05` 标记为已确认；`docs/01`（v1.2）的实现状态标签在 2026-12-26 的文档对齐中回填。
- 代码：本轮修订已全部实现并提交，提交范围 `38e23f7`..`b38a167`（其中 `1494c92`、`3f16ff4` 为复查修复）；授权命令对"需要管理员批准"的提示随后在 `4eec4d2` 补齐。`npm run typecheck` 通过，`npm test` 180 项通过、1 项真实账号集成测试按设计跳过；新增 README 配置示例一致性测试（`tests/core/readme-config.test.ts`）。2026-12-26 已重新打包，`npm run build` / `npm run test:artifact` 通过（产物冒烟要求 17 个工具齐全，含 `memory_compact`）；另一台电脑上的 exe 待替换。
- 待真机验收项（同 §9）：
  - QQ 收件箱 1103 封设 105 天窗口：只下载窗口内约 70–75 封；单次 30 秒内返回；多次调用可续传完成；中途中断后重跑不重复下载已归档邮件；默认限速下不再出现"9 分钟只落 2 封"。
  - 游标失效后回退全量仍受窗口约束，不重新下载全部历史。
  - 改 `config.json` 新增账号后无需重启即可同步。
  - 同名主题二次提交原地更新；过期条目默认搜不到；提议后重启进程仍可提交（自动化测试已覆盖，建议真机复验）。
  - 微信 37.6 GB 源数据只复制 105 天内的文档与图片。
  - Gmail 应用专用密码、Outlook 个人账号、学校账号（`etud.univ-evry.fr`，借用白名单邮件客户端应用身份）各登录一次并完成同步；Outlook 收件箱增量与按 `receivedDateTime` 过滤的真实行为。
  - 反馈中主题乱码邮件的原始邮件头样本核实 GB18030 兜底效果。
- 已知限制：
  - 本机无真实邮箱、无微信数据目录，以上真机项全部未验证；验证前不宣称完成。
  - 学校 / 公司账号借用 Thunderbird 应用身份不是正规做法，依赖学校默认同意策略，对方更换应用身份即失效，回调地址能否对上待实测；读邮件权限仍被拦时"IMAP + OAuth"后备尚未实现。
  - 主题乱码兜底只覆盖解码结果含替换字符 U+FFFD 的裸 GBK 字节情形，样本未取得。
  - 微信的两个暂缓项继续暂缓：表情 / 贴图目录是否算图片、是否同时要求月份目录落在窗口内。
  - 记忆每月定时提醒与轮询仍属 M3；`memory_compact` 只生成待审方案，确认后由 `memory_commit` 执行。

---

## 附录 A：《MCP调试问题反馈1.md》原文

> 以下为用户反馈原文，一字未改，仅作归档。处置见 §1.2 与 §3、§4、§7。

````markdown
# admin-assistant MCP 记忆功能问题反馈

> 反馈日期：2026-12-26
> 服务端版本 / 位置：`D:\tools\admin-assistant\admin-assistant.exe`（2026-12-26 部署版本，内嵌 Node JS bundle，源码模块标注 `src/memory/service.ts`、`src/memory/metrics.ts`、`src/tools/memory.ts`）
> 客户端：CodeBuddy IDE（stdio 方式连接，`AA_CONFIG=C:\Users\Errui\.admin-assistant\config.json`）
> 说明：以下问题均通过 MCP 工具实测（`status` / `memory_index`）并核对二进制内嵌源码确认，非猜测。

---

## 问题 1：`scope: "project"` 绑定 `inboxProjectRoot`，导致“项目记忆”跨子项目共享（设计耦合问题）

### 现象

`config.json` 中配置：

```json
{
  "inboxProjectRoot": "E:\\Wk400-Have_to_行政",
  "accounts": [],
  "wechat": { "sourceDirs": [], "layout": "4x" }
}
```

`memory_index()` 返回的 project 层路径为：

```text
E:\Wk400-Have_to_行政\resources\文档汇总\memory\
（INDEX.md 位于该目录下）
```

### 源码依据

- `layerFromBase(scope, base)` 与 `resolveMemoryLayers(ctx)` 中，project 层 `base` 直接取自 `ctx.paths.archive.memory`（即 `<inboxProjectRoot>\resources\文档汇总\memory`），与调用方 MCP 进程的 `cwd`（当前工作区 `E:\Wk400-Have_to_行政\Wk420-法国行政事宜`）无关。
- `normalizeScope()` 只接受 `"global"` 或 `"project"`，没有其他项目命名空间。

### 影响

当 `inboxProjectRoot` 设为多个并列项目的父目录（如 `E:\Wk400-Have_to_行政`，下面同时有 `Wk410-信息汇总`、`Wk420-法国行政事宜`、`Wk4A0-简历及相关`）时，所有子项目的 `scope: "project"` 记忆都写进同一个 `INDEX.md` 和 `topics/`。不同项目的联系人、SOP、索引指针混杂在一起，检索（`memory_search`）互相串扰；合计上限（200 行 / 25KB / 100 条）也被多个项目共同消耗。

### 改进建议

- 将“记忆 project 根”与“邮件/微信归档根（`inboxProjectRoot`）”解耦，允许单独配置 `memoryProjectRoot`（或默认取 MCP 客户端工作区根目录）。
- 或在 `memory_propose` / `memory_index` / `memory_search` 增加可选的 `projectId` / `namespace` 子空间参数，隔离同一 `inboxProjectRoot` 下的多个子项目。

---

## 问题 2：`memory_commit` 只能追加、不能更新或删除，且缺少配套的维护工具（功能缺陷）

### 现象

1. 对已存在的 `topic` 再次 `memory_propose` → `memory_commit` 后，**不会覆盖原文件**，而是新建一个带随机后缀的文件，并在 `INDEX.md` 末尾追加一行新索引。
2. 用 `memory_read(topic="<原名>")` 读取时，**返回的仍是旧文件内容**。
3. 设 `expires_at` 为过去日期后，条目只是被 `memory_index` 报为“过期”并触发 `needsCompaction: true` 警告，**不会被删除，也仍然会被 `memory_read` 和 `memory_search` 正常返回**。
4. 当 `INDEX.md` 达到硬上限（200 行 / 25KB / 100 个列表条目）时，后续任何 `memory_commit` 都被拒绝（报 `limit_exceeded`），提示“压缩合并与 memory_compact 待后续实现”——但当前工具列表里**没有 `memory_update`、`memory_delete`、`memory_compact` 或任何更新/删除工具**。

### 源码依据

- `commitMemory()` 内对每个待写条目调用 `chooseTopicStem(base, entry.id, reserved)`：`reserved` 集合同时包含 `topics/*.md` 与 `sources/*.md` 的文件名基，一旦重名就返回 `${base}-${entryId前6位hex}`，冲突时再追加 `-2`、`-3`。
- 落盘用 `writeFileSync(topicPath, ...)` 写新文件，`appendIndexLine(existing, ...)` 无条件在末尾追加 `- [<type>] <title> — topics/<stem>.md`；**没有任何读取旧条目、替换旧条目或移除旧索引行的逻辑**。
- `readMemory()` 匹配顺序为：`stem 精确相等` → `meta.id` → `title` → `stem` 前缀。因此旧文件（精确 stem）永远优先于新的 `<stem>-xxxxxx.md` 被返回。
- `searchMemory()` 与 `readMemory()` **均未检查 `expires_at` 是否过期**，只原样返回元数据；过期信息只在 `collectExpiredEntries()`（供 `memory_index` 警告计数）和 `memory_commit` 对待审项的过期检查中用到。
- `INDEX.md` 条目计数 `countIndexEntries()` 用正则 `/^\s*(?:[-*+]|\d+[.)])\s+\S/` 匹配所有列表项（含普通 `- 说明` 行），因此手工在 `INDEX.md` 里写普通备注行也会消耗 100 条的条目配额。
- 超限保护只检查 `metrics2.withinLimits`（行/字节/条目数），`commitMemory` 描述里提到的“存在过期条目则暂停写入”在源码中实际**未实现**（描述与实现不一致）。

### 影响

- 记忆无法通过官方工具闭环维护：“去重、就地更新、清理过期条目”只能靠用户或 AI **绕过 MCP 工具，直接手工编辑/删除 `topics/`、`sources/` 和 `INDEX.md` 文件**，破坏了 `INDEX.md` 与 `topics/` 由工具统一管理的约定，也容易误改格式。
- 过期条目清不掉 → `memory_index()` 持续报 `needsCompaction: true`，形成永远消不掉的警告噪声；同时过期旧信息仍会被 `memory_read` / `memory_search` 当作有效记忆返回，误导决策。
- 共享项目层（见问题 1）一旦满 100 条或 25KB，所有项目的新增记忆写入全部卡死，且 MCP 自身无恢复手段。

### 最小复现步骤

1. 调用 `memory_propose` 提交一条 `scope: "project", topic: "demo-topic", content: "版本A"`，确认后 `memory_commit`，得到 `topics/demo-topic.md` 和一条索引。
2. 再次提交 `topic: "demo-topic", content: "版本B"` 并 commit，得到 `topics/demo-topic-xxxxxx.md`，`INDEX.md` 变为两行。
3. 调用 `memory_read(topic="demo-topic", scope="project")`：返回“版本A”。
4. 将 `demo-topic` 的 `expires_at` 设为昨天（新建一条设置昨日 `expires_at` 的条目亦可）：`memory_index()` 报过期警告，但 `memory_search` 仍能搜到该条。

### 改进建议

- 增加 `upsert` / 更新语义：显式传已存在的 `topic`（或新增 `memory_update` 工具）时，原地更新 `topics/<stem>.md` 与对应 `INDEX.md` 行，保留或更新 `id`、`updated_at`，而不是生成随机后缀新文件。
- 增加 `memory_delete(id 或 topic 或 stems[])`（连带清理 `sources/<stem>.md` 与 `INDEX.md` 对应行）和 `memory_compact`（合并索引、清除已过期条目）。
- `memory_read` / `memory_search` 默认过滤已过 `expires_at` 的条目（或提供 `include_expired` 参数显式开启）。
- 修正 `memory_commit` 的工具描述，使其与实际是否检查过期条目一致；`countIndexEntries` 只统计含 `topics/...md` 指针的标准索引行。

---

## 问题 3：`memory_propose` 待审数据只存进程内存且 30 分钟过期（可靠性风险）

### 现象

`memory_propose` 返回的 `approvalId` 与各条目 `id` **仅保存在 MCP 服务端进程的内存里**，30 分钟后过期。一旦超过 30 分钟，或 MCP 进程重启 / 换进程处理，调用 `memory_commit` 就会报“未知待审 id”或“待审条目已过期”，只能重新走一遍 propose。

### 源码依据

- `service.ts` 中 `var pendingEntries = new Map()`、`var pendingBatches = new Map()` 为模块级内存 Map，无任何磁盘持久化或快照恢复。
- `MEMORY_PROPOSAL_TTL_MS = 30 * 60 * 1e3`（30 分钟）；`proposeMemory` 将 `expiresAtMs = nowMs + MEMORY_PROPOSAL_TTL_MS` 写入批次与单条记录。
- `commitMemory` 对不在 `pendingEntries` / `pendingBatches` 中的 id 一律抛出 `MemoryError("未知的待审 id...")`，且 `denyIfUnattended("memory_commit")` 会在 `AA_UNATTENDED` 非空时直接拒绝。

### 影响

- **人工审阅超过 30 分钟即失效**：记忆审批本来就需要人类阅读、思考、确认，人工审阅半小时间隔很常见，超时后全部作废，体验很差。
- **进程生命周期脆弱**：stdio MCP 服务在 IDE 窗口重载、崩溃重启、多客户端（如同时开 CodeBuddy 与 WorkBuddy）各自拉起独立 stdio 进程时，A 进程 propose 的 id 无法在 B 进程 commit；多窗口同时运行时更容易踩到。
- 会话交接困难：新会话看不到上一会话内存中的待审清单，也没有工具能查询“当前有哪些未 commit 的待审项”。

### 改进建议

- 将待审批次与条目持久化到磁盘（如 `~/.admin-assistant/memory/pending/<approvalId>.json`，文件内不含敏感明文或加密存储），并在 `propose` / `commit` 时读写该存储、支持跨进程与跨重启恢复。
- 延长默认 TTL（如 24–72 小时）或允许配置（`config.memory.proposalTtlHours`），并提供 `memory_pending_list()` 工具供查询当前待审项。
- 若保留 30 分钟限制，至少在 `memory_propose` 返回的 `note` 中明确写出“仅当前进程内存有效、重启即失效”，而不只是写“待审条目仅保存在进程内存中”。

---

---

## 问题 4：QQ IMAP 默认限速为每次请求 1～5 分钟，首次全量同步实际不可用（2026-12-26 新增实测）

### 现象

配置好一个 IMAP 账号（QQ 邮箱，`provider: "imap"`，未显式设置 `rateLimit`）后调用 `mail_sync` 做首次全量同步，进程运行 **9 分钟没有任何返回**，检查本地归档 SQLite `messages` 表只落盘了 **2 封**邮件，游标 `sync_state` 尚未写入（0 行）。

而直接测试该邮箱 IMAP（`imap.qq.com:993`）登录、打开 INBOX、搜索 UID 全部在 **2.1 秒**内完成，说明网络、授权码与邮箱本身都没有问题。

### 源码依据

- `src/mail/providers/imap.ts`（bundle 内 `readRateLimitConfig`）中默认值为：
  - `minIntervalMs` 默认 **`6e4`（60,000 毫秒 = 60 秒）**；
  - `maxIntervalMs` 默认 **`3e5`（300,000 毫秒 = 5 分钟）**；
  - `maxRetries` 默认 `3`。
- `RealImapApi.throttle()` 在**第一次之后的每一次 IMAP 请求前**（包括 `listUidsSince` 以及循环里每一封邮件的 `fetchRaw`），都先 `sleep` 一个 `minIntervalMs` 到 `maxIntervalMs` 之间的随机毫秒数（平均 **180 秒 / 封**）。
- `fetchRaw` 是逐封 `client.fetchOne(...)` 下载完整原始 MIME，没有批量拉取；同步 `await ingest(...)` 串行执行。
- 按默认值，一个 1103 封邮件的收件箱首次同步理论耗时约 **1103 × 3 分钟 ≈ 55 小时**，工具调用方（客户端超时或进程回收）几乎必然在此之前中断。

### 影响

- 首次同步看起来“卡死/无响应”，实际是在长时间睡眠节流；外部调用超时后任务被中断，`sync_state` 游标不推进（`partial`），下次重跑从头重新列出全部 UID 并逐封重新下载 MIME（去重发生在下载之后的 `ingest` 环节），浪费流量与请求配额。
- `readRateLimitConfig` 读取的是 `account.rateLimit`，但 `validateAccount` 和工具文档中均未提及该配置项的存在与默认值，用户只能看源码或读报错日志才能发现。

### 改进建议

- 默认 `minIntervalMs` / `maxIntervalMs` 改为合理量级（例如 300ms / 1000ms），遇到真正的 QQ 550 频率限制时再走指数退避（此时退避上限 `maxDelayMs` 应与节流间隔分开配置，例如 `frequencyBackoffMs`，不要用同一个 `maxIntervalMs` 同时控制“日常节流上限”和“550 退避上限”）。
- 支持批量 `fetch`（如每批 20–50 个 UID 一次拉取）而非逐封 `fetchOne`。
- 在 `mail_sync` 中支持断点续传或至少在 `sync_state` 记录已完成 UID 集合，避免 partial 失败后从头重复下载已归档邮件；`mail_sync` 工具描述中公开 `rateLimit` 配置字段。
- 在 `mail_sync` 运行期间支持进度上报（MCP `notifications/progress`），方便客户端展示实时进度。

---

## 问题 5：MCP 服务进程只在启动时加载一次 `config.json`，新增/修改账号后不重启不生效（2026-12-26 实测）

### 现象与源码依据

在 IDE 已连接 `admin-assistant` MCP 的情况下，向 `config.json` 的 `accounts` 数组新增一个 IMAP 账号后，调用运行中的 `mail_sync` 仍按旧的空账号列表执行；`main()`（`src/index.ts`）中 `const config = loadConfig(process.env)` 只在启动时执行一次并存入 `ctx.config`，`syncMail(ctx, ...)` 直接读取 `ctx.config.accounts`，不会重新读盘。

### 影响与建议

- 新增或修改邮箱账号后，用户必须重启 IDE 内的 MCP 服务才能同步，而 MCP 配置文档与 `status` 返回中都没有提示这一点。
- 建议 `mail_sync` 每次执行前重新 `loadConfig()`（或将 `loadConfig` 放在 `ctx` 的 getter 中按 mtime 缓存刷新），或在 `status` / `mail_sync` 返回中提示“当前配置为进程启动时快照，改动需重启生效”。

---

## 附：使用方临时规避方式（供参考，非根治）

在 MCP 工具补齐前，我们在项目 `AGENTS.md` 中约定了以下规避规则：

1. 针对问题 1：不改共享归档根，本项目条目在 `title` 与 `topic` 中强制带 `Wk420` 前缀，靠命名空间软隔离。
2. 针对问题 2：新增条目走 `propose → 人工确认 → commit`；**修正已有条目不再 propose**，改为直接 `Edit` 对应的 `topics/<stem>.md`（保留 frontmatter 的 `id` 并刷新 `updated_at`，必要时同步改 `INDEX.md` 行）；**删除**改为征得用户同意后手工删 `topics/<stem>.md`（含同名 `sources/` 文件）并删掉 `INDEX.md` 对应行。
3. 针对问题 3：在 `propose` 后当轮就提示用户确认并尽快 commit；若报未知 id 或超时，则重新 `memory_propose`。
4. 针对问题 4：在 `config.json` 的 IMAP 账号中显式配置 `"rateLimit": { "minIntervalMs": 600, "maxIntervalMs": 1200, "maxRetries": 4 }` 覆盖默认 1–5 分钟节流；首次 1103 封同步放后台长任务执行。
5. 针对问题 5：改完 `config.json` 后，IDE 常驻 MCP 若未重启，用一次性 `admin-assistant.exe` stdio 子进程发送 JSON-RPC `initialize` + `tools/call(mail_sync)` 触发同步（写入同一个归档目录与 `index.db`）；同步后用 `mail_list` / `mail_search` 检索不受影响。

````

---

## 附录 B：《MCP调试问题反馈2.md》原文

> 以下为用户反馈原文，一字未改，仅作归档。处置见 §1.3 与 §3、§5、§6、§9。

````markdown
# admin-assistant MCP 邮件同步问题反馈 2：首次同步不支持时间范围限制（Gmail / Outlook / IMAP 三个平台全部强制全量拉取）

> 反馈日期：2026-12-26
> 服务端版本 / 位置：`D:\tools\admin-assistant\admin-assistant.exe`（2026-12-26 版本，内嵌 bundle 源码模块 `src/mail/sync.ts`、`src/mail/index.ts`、`src/mail/providers/imap.ts`（`src/mail/providers/gmail.ts`）、`src/mail/providers/outlook.ts`、`src/tools/mail.ts`）
> 适用范围（重要）：**Gmail（`provider: "gmail"`）、Outlook（`provider: "outlook"`）、通用 IMAP（`provider: "imap"`）三个邮箱平台全都是同一规则**——首次同步（或增量游标失效回退全量时）一律不带任何日期筛选，强制枚举并逐封下载全量历史邮件。
> 实测对象：QQ 邮箱 IMAP（`imap.qq.com:993`），账号 `qq-1`；Gmail 与 Outlook 部分由同一 bundle 内源码逐一核对确认。

---

## 一、问题概述：首次 `mail_sync` 没有 `since` / `lookbackDays` 参数，三个平台全量分支都不做日期过滤

用户只想让首次同步拉取“最近三个半月”的邮件，但 `mail_sync` **没有任何时间范围、回溯天数或数量上限参数**，而且 `syncMail` 把同步逻辑统一委托给三个 provider 各自的 `sync({ cursor, ingest })`，三个 provider 的 `full` 分支全都是“**只要有全量触发条件，就枚举全部远端消息 ID 再逐封下载完整 MIME**”，没有任何一家的全量分支读取日期下界：

| 平台（`provider`） | 触发 `full` 全量的条件 | 全量时如何枚举邮件 | 是否支持首次日期过滤 / 附带问题 |
| --- | --- | --- | --- |
| **Gmail**（`gmail`） | 无 `cursor.historyId`（首次），或增量 `history` 返回 404（`history_expired`）触发 `reset = "history_expired"` | 调 `api.listMessageIds()` 分页拉 `/gmail/v1/users/me/messages?maxResults=500&includeSpamTrash=true` | **完全不支持日期参数**（URL 里不带 `q` / `after:` / `newer_than:`），且写死了 **`includeSpamTrash=true`：连垃圾邮件和回收站里的邮件一起全量下载**；下载用 `/messages/{id}?format=raw` 逐封拉完整原始邮件 |
| **Outlook**（`outlook`） | 无 `cursor.deltaLink`（首次），或 delta 过期（`isOutlookDeltaExpired`）触发 `reset = "delta_expired"` | 初始请求 `initialDeltaUrl = ${GRAPH_BASE}/me/messages/delta?$select=id,receivedDateTime,hasAttachments`，按 `nextLink` 翻页攒全量 ID | **完全不支持日期参数**：`getDelta` 只拼 `deltaLink` / `nextLink` 或初始 URL，从不追加 `$filter` 日期过滤；且用的是 `/me/messages/delta`（**跨整个邮箱文件夹枚举**，范围比 IMAP 只扫 INBOX 还大）；下载用 `/me/messages/{id}/$value` 逐封拉 MIME |
| **IMAP**（`imap`，含 QQ 邮箱） | 无游标（首次）或 `UIDVALIDITY` 变化（`uidvalidity_changed`） | `listUidsSince(null)` → 硬编码 `range = "1:*"`，`client.fetch("1:*", { uid: true }, ...)` | **完全不支持日期参数**：从不调用 IMAP `SEARCH` / `UID SEARCH SINCE`，也不按 `INTERNALDATE` 过滤；且只扫 `INBOX`；下载用 `fetchOne(..., { source: true })` 逐封拉完整 MIME |

### IMAP 实测对比数据（另外两家同理放大）

| 指标 | 数值 |
| --- | --- |
| 测试邮箱 INBOX 总邮件数 | **1103 封**（日期跨度约 2020-10 ～ 2026-12） |
| 最近三个半月（`2026-09-11` 起，`UID SEARCH SINCE 11-Sep-2026`）实际邮件数 | **70 封**（仅占总数的 **6.4%**） |
| 首次全量同步被迫额外处理的超范围历史邮件 | **约 1033 封（93.6%）**，多为 2020–2022 年营销邮件、游戏客服邮件等无关内容 |

在 IMAP 默认限速下（见 `MCP调试问题反馈1.md` 问题 4，默认每次 IMAP 请求间隔 1～5 分钟），拉这 1103 封理论要跑约 55 小时；即便手动覆盖 `rateLimit` 到 0.6–1.2 秒间隔，跑了约 15 分钟也只入库 115 封（其中 **114 封**是 2026-09-11 之前不需要的旧邮件），用户只能手动取消任务，然后再手工清理本地残留文件和索引。Gmail（含垃圾邮件/回收站）和 Outlook（跨全邮箱文件夹）在首次全量时的邮件量只会更大。

---

## 二、源码依据（三平台共通机制）

1. **`mail_sync` 的 inputSchema 对三家统一封死参数**：`additionalProperties: false`，参数只有 `account`（可选），没有 `since`、`until`、`days`、`lookbackDays` 或 `maxMessages`。传入日期参数会直接被 schema 拒绝，三个平台一视同仁。
2. **三个 provider 的全量枚举函数都不接受日期下界**：
   - `src/mail/sync.ts` 的 `syncMail` 调 `provider.sync({ account, cursor, ctx, ingest })` 时**没有把任何日期/数量配置传给 provider**（只传了游标 `cursor`）。
   - `createGmailProvider`：`mode === "full"` 分支调 `api.listMessageIds()`（无参）；`listMessageIds` 拼 `URLSearchParams({ maxResults: "500", includeSpamTrash: "true" })`，无 `q`。
   - `createOutlookProvider`：`mode === "full"`（或 `delta_expired`）时把 `request` 置为 `{}`；`getDelta` 里 `if (request.deltaLink) ... else if (request.nextLink) ...` 否则直接用 `this.initialDeltaUrl`（固定字符串，无 `$filter`）。
   - `createImapProvider`：`api.listUidsSince(null)` 中 `const range = afterUid === null ? "1:*" : `${afterUid}:*`;`，随后直接 `client.fetch(range, { uid: true }, ...)`，无 `SEARCH SINCE`。
3. **增量游标过期也会触发全量重拉（三家共通）**：不只是第一次配置账号会全量。Gmail `historyId` 过期（HTTP 404）、Outlook delta token 过期、IMAP `UIDVALIDITY` 变化时，三个 provider 都会自动 `mode = "full"` / `reset = ...` 重新拉全量——即便本地已经只想要“近几个月”，一次游标过期就会把所有历史邮件再枚举下载一遍。
4. **检索工具的日期参数不能限制下载范围（极易误导用户）**：`mail_list` 工具支持 `since` / `until` 参数，但它只过滤**本地已归档 SQLite 索引**（用于浏览本地归档清单），与 `mail_sync` 从远端拉取邮件的范围完全无关，对三个平台都是如此。
5. **逐封下载完整 MIME（含全部附件），下载后才判重**：三个平台都是先拉完整 raw（Gmail `format=raw` base64url、Outlook `/$value` rfc822、IMAP `source: true`），进入 `ingest`（`archiveRawMessage`）时才做 `index.getRecord(msgid)` 去重；未见附件总大小上限或“跳过大附件”选项。
6. **首次/全量同步中途取消或超时不可断点续传（三家共通）**：
   - `syncMail` 在整个 `provider.sync` 循环结束后才 `index.setCursor(...)` 写入游标；循环过程中不更新 `sync_state`。
   - 一旦用户取消任务、客户端超时或进程被杀（本次实测取消后 `sync_state` 表为 **0 行**），已落盘的邮件（本次 115 封）虽然留在 `mail/` 和 `index.db` 里，但游标仍是空。
   - 下次再调 `mail_sync` 三个平台都会重新走 `full` 分支，对所有远端消息 **重新下载完整原始邮件和附件**，直到进入 `ingest` 时才发现 `msgid` 已存在而标记 `skipped`（重复消耗流量、API 配额与带宽）。

---

## 三、影响（对三个平台均成立）

- **首次使用体验劝退**：Gmail、Outlook、QQ 等常用邮箱往往有几千上万封历史邮件（Gmail 还会额外拉垃圾邮件和回收站，Outlook 还会跨文件夹拉），用户只想备份近几个月工作邮件，却被迫全量下载数年前的垃圾邮件与超大附件，耗时数小时到数天、占用大量磁盘和带宽，并容易触发频率限制（IMAP 550 / Gmail API rateLimit / Graph throttling）。
- **游标过期即灾难重演**：三家平台增量游标都有有效期（Gmail historyId 几天就过期、Graph delta token 会过期、IMAP UIDVALIDITY 会变），一旦过期且不支持日期过滤，自动全量重扫就会再次拉取全邮箱历史。
- **取消即重来，惩罚用户**：越是因为全量太大而取消，越陷入“下次重跑还要重新下载已归档部分”的循环（三家判重都在下载之后），且本地留下大量不符合预期的超范围归档文件，需要人工逐条用 `mail_delete` 清理（`mail_delete` 每次最多 200 个 id，上千封残留还得分批删）。
- **底层绕过手段三家不通、且都不可靠**：
  - IMAP 本次靠直接往 SQLite `sync_state` 插预置游标 `{"uidvalidity": ..., "uidnext": 952}` 骗进 `incremental` 分支才勉强缩窄 UID 范围，结果仍因高 UID 旧日期邮件多拉 168 封、被迫二次 `mail_delete` 清理；Gmail 的 `historyId` 和 Outlook 的 `deltaLink` 是服务端签发的游标，**用户根本没法像 UID 数字那样手工预置一个“近三个半月”的起始游标**，非首次全量不可绕。这进一步说明问题必须在 provider 全量分支和 `mail_sync` 入参层解决。

---

## 四、改进建议（统一覆盖三个 provider）

1. **`mail_sync` 与账号配置同时支持时间范围参数（对 gmail / outlook / imap 全部生效）**：
   - 工具入参增加可选 `since`（`YYYY-MM-DD`）/ `until` / `lookbackDays`（回溯天数，如 `105`）与 `initialOnly` / `maxMessages`（首拉最多 N 封）。
   - 账号配置增加 `sync.lookbackDays` 或 `sync.since`（例如 `sync: { initialSince: "2026-09-11" }` 或 `initialLookbackDays: 105`），在首次无游标、以及游标失效回退 `full` 时同样作为保护窗口生效；正常增量同步仍按服务端游标增量，不漏新邮件。
   - `syncMail` 把归一化后的时间下界参数传入 `provider.sync({ account, cursor, ctx, ingest, filter })`。
2. **三个平台各自使用原生服务端过滤，而不是拉下来再本地过滤**：
   - **Gmail**：`listMessageIds` 增加 `q` 参数（如 `after:2026/09/11`），并默认 `includeSpamTrash=false`（垃圾邮件和回收站默认不拉，提供显式开关才包含）。
   - **Outlook**：初始 delta URL 拼接 `$filter=receivedDateTime ge <ISO时间>`（或 Graph 支持的查询参数）；如只需收件箱可用 `/me/mailFolders/inbox/messages/delta` 或提供文件夹范围选项。
   - **IMAP**：在 `listUidsSince` 或全量分支中，当存在日期下界时改用 `client.search({ since: cutoffDate }, { uid: true })`（`UID SEARCH SINCE dd-Mon-yyyy`），不要只靠 `uid >=` 数值比较（实测旧邮件移回收件箱会产生高 UID 旧日期）。
3. **先判重、后下载（三平台共用的断点友好逻辑）**：`messages` 表记录 `provider` 维度的远端消息 ID（如新增 `provider_id` 列存 Gmail messageId / Outlook id / IMAP `uidvalidity + uid`），重跑时在 `getRaw` / `fetchRaw` **之前**先跳过已归档的消息 ID，避免中断后重复下载几百上千封已落盘的邮件。
4. **分块推进游标 + 进度回调（三平台统一在 `syncMail` 实现）**：按批（例如每 50 封）处理并阶段性持久化已处理进度与中间游标（Gmail 可暂存已处理 ID 断点、Outlook 用 `nextLink` 作页级游标、IMAP 用最后完成的 UID），同时通过 MCP `notifications/progress` 或流式日志报告 `processed / total`，让用户随时能看到进度。
4. **分块推进游标 + 进度回调**：按批（例如每 50 封）处理并阶段性持久化已处理进度，同时通过 MCP `notifications/progress` 或流式日志报告 `processed / total`，让用户随时能看到“已处理 X / Y 封”，而不是黑盒等待。

---

## 五、使用方本次临时规避步骤（记录备查）

1. 停止全量同步进程（用户取消后台任务）。
2. 用官方 `mail_delete(ids=[...])` 删除本地已归档但早于截止日 `2026-09-11` 的 114 封邮件（仅删本地 Markdown、附件与 SQLite 索引，不影响服务器）。
3. 通过 IMAP `UID SEARCH SINCE 11-Sep-2026` 取得最小 UID `min_uid = 952` 与当前 `UIDVALIDITY`，向 `mail/index.db` 的 `sync_state` 写入初始游标 `{"uidvalidity": ..., "uidnext": min_uid}`。
4. 调用未修改的官方 `mail_sync(account="qq-1")`：它走增量分支抓取 `UID >= min_uid` 的现存邮件，完成后自动把游标更新为服务器最新 `uidnext`（`last_result="ok"`），后续日常 `mail_sync` 即恢复为标准增量同步。
5. **二次清理（实测必要）**：预置 `uidnext=952` 这一办法只按 UID 数字下界过滤，**不能替代服务端 `SINCE` 日期过滤**。本次 `mail_sync` 实际抓到 `UID ∈ [952, 1197]` 的现存邮件共 243 封（`added: 237, skipped: 6`），但其中 **168 封**是旧日期邮件（`date` 在 2017–2024 年，估计是重新移回收件箱导致分配了新 UID、或邮件头 `Date` 与 `INTERNALDATE` 不一致），只有 75 封 `date >= 2026-09-11`（IMAP `SINCE` 服务端查到的是 70 封，另有约 5 封差异来自邮件头 `Date` 与 `INTERNALDATE` 边界时区差）。
6. **最终结果**：再用官方 `mail_delete` 删掉这 168 封（`deleted: 168, remote_untouched: true`），并清理 51 个残留空月份目录后，本地归档库 `qq-1` 精确保留 **75 封**（2026-09-11 至 2026-12-26），`messages` 与 `messages_fts` 均为 75 行，游标为 `{"uidvalidity":1763345757,"uidnext":1198}`（`last_result="ok"`）。
   - 残余风险：以后若 `UIDVALIDITY` 变化触发自动全量重扫（或人为删 `index.db` / `sync_state`），仍会走 `1:*` 拉全部历史。因此官方支持 `initialSince` / `lookbackDays` 前，切勿重置游标。

---

## 六、附带观察：部分邮件主题乱码与入库日期回退（⚠️待开发者核实）

在验证 `mail_list` 输出时发现：
- 有邮件（如 `id: "imap:uid:1134"`，发件人 `"腾讯企业微信" <10000@qq.com>`）的 `subject` 在返回 JSON 中显示为乱码（`΢���յ��ĺ...`，典型 GBK 字节被按错误编码解码的特征）。
- 另有邮件 msgid 为 `1138232815.1226.1614000788116.JavaMail.root@smtpdm.aliyun.com`（msgid 时间戳 `1614000788116` 对应 2021-02-23），但入库 `date` 却是 `2026-12-26T03:08:24.158Z`（本次同步抓取时间），导致它靠“抓取时间”混进了本次日期过滤窗口。
- 怀疑 `parseHeaderInfo` / `mail-parser` 对无标准 `Date` 头、非法编码或未解码 `=?...?=` 头字段的处理存在回退逻辑缺陷，建议检查头部 charset 解码与 `Date` 解析失败时误用 `internalDate` / `new Date()` 的行为。

---

## 七、新增修改要求：微信备份改为「近 105 天 + 白名单类型」的轻量策略（替代当前全量归档）

> 需求提出日期：2026-12-26
> 目标模块：`src/wechat/archive.ts`（`archiveWechat` / `walkDirectory`）、`src/wechat/exclude.ts`（`checkExcluded` / `classifyKind`）、`src/tools/wechat.ts`（`wechat_archive`）、`src/core/config.ts`（`WechatConfig`）
> 与 D13 的关系：D13「不做前置过滤、全量归档」对微信域**作废**，改由本节策略替代；邮件域的 `mail_sync` 全量问题仍按第一～六节单独处理。

### 7.1 用户口径（明确要求）

只备份**最近 105 天**内的：

1. 文档：`.doc`、`.docx`、`.xls`、`.xlsx`、`.ppt`、`.pptx`、`.pdf`、`.md`、`.txt`（用户 2026-12-26 确认：在 docx / pdf / ppt / md / txt 基础上包含 `.pptx` / `.doc` / `.xlsx` / `.xls`）
2. 图片：常见图片格式（`.jpg` / `.jpeg` / `.png` / `.gif` / `.bmp` / `.webp` / `.tif` / `.tiff` / `.heic` 等；继续排除 `*_thumb.jpg` 缩略图与 `Cache` 目录）

**不备份**：视频、安装包、压缩包及其他一切不在上述白名单内的大文件（例如 `.mp4` / `.mov` / `.avi` / `.mkv`、`.exe` / `.msi` / `.apk` / `.dmg` / `.pkg` / `.bat` / `.cmd`、`.zip` / `.rar` / `.7z` / `.tar` / `.gz` / `.bz2` / `.xz`、`.iso`、`.db` 等）。

### 7.2 具体规则（建议实现口径）

| 项 | 规则 |
| --- | --- |
| 时间窗口 | 以文件 `mtime` 为准，只处理 `now - 105 天 <= mtime <= now`；`lookbackDays` 默认 105，可配置 / 传参覆盖 |
| 类型白名单 | 文档 `.doc` / `.docx` / `.xls` / `.xlsx` / `.ppt` / `.pptx` / `.pdf` / `.md` / `.txt` ＋ 图片扩展名白名单，大小写不敏感；**白名单优先于现有 `classifyKind` 的 video / file 分类**，不再按 `Video/` 目录或视频扩展名归档视频 |
| 单文件大小上限 | **不设上限**（用户 2026-12-26 确认）：白名单内的文档和图片无论多大都备份，仅通过类型与时间窗口控制范围 |
| 过滤时机 | 必须在**复制前**过滤：`src/wechat/archive.ts:164` 的 `checkExcluded` 做扩展名白名单判定，`lstat` 拿到 `mtime` 后、`emit` 之前做 105 天窗口判定；不要“先复制再删” |
| 排除原因统计 | `manifest.csv` 或返回摘要中区分 `excluded_by_extension`、`excluded_by_age`、`excluded_existing`（现有 `cache` / `db_storage` / `thumb` / `tmp` / `database` 规则保留） |
| 配置入口 | `WechatConfig` 增加 `backupPolicy`（如 `lookbackDays: 105`、`allowedExtensions: [...]`，**不含 `maxFileSizeMB`**）；`wechat_archive` 的 `inputSchema` 目前为 `{}`（`additionalProperties: false`，见 `src/tools/wechat.ts:123-132`），建议增加可选 `lookbackDays` 覆盖 |
| 滚动窗口与已归档数据 | 每次 `wechat_archive` 按运行时的近 105 天滚动过滤；已归档在 `wechat/raw` 的历史文件**不自动删除**（保留原样层只读与 D14 全量保留），需要清理时由用户显式调 `wechat_delete` |
| 去重与清单 | 保留现有 `manifest.csv`（原路径 / size / mtime / sha1 / 归档相对路径）与跨路径 sha1 去重逻辑；`wechat_list` / `wechat_export` / `wechat_delete` / `wechat_note` 行为不变 |

### 7.3 现状依据与必要性

- `src/wechat/archive.ts:318-339` 的 `archiveWechat` 无参数，遍历 `config.wechat.sourceDirs` 全量枚举；`src/wechat/archive.ts:150-184` 的 `walkDirectory` 只调用 `checkExcluded` 排除 `cache` / `db_storage` / `.tmp` / `*_thumb.jpg` / 数据库文件，没有日期下界、没有扩展名白名单、没有体积上限。
- `src/wechat/exclude.ts:36` 的 `EXCLUDED_DIR_NAMES` 与 `:54` 的 `checkExcluded` 是黑名单；`:75` 的 `classifyKind` 把 `Video/` 目录与视频扩展名标成 `video` 后照常归档，并未排除。
- `src/core/config.ts:29-32` 的 `WechatConfig` 仅有 `sourceDirs` 与 `layout`，无策略字段；`src/tools/wechat.ts:123-132` 的 `wechat_archive` 入参为空对象。
- 本机实测：`E:\Sτ000-Laptop\Sτ020-Cache\Wechat\WeChat Files\wxid_girfjufa4hk322\FileStorage\File` 4602 个 / 35 GB，`Video` 1801 个 / 2.6 GB；另两个账号合计 10 个 / 13 MB。源数据约 37.6 GB，而归档根所在 E 盘仅余 33.31 GB，当前逻辑下首次全量必然写满磁盘；按 105 天 + 文档 / 图片白名单过滤后，首次归档体量应大幅下降（具体数值需在实现后实测统计）。

### 7.4 已确认与暂缓项

- **已确认（2026-12-26）**：文档白名单包含 `.pptx` / `.doc` / `.xlsx` / `.xls`（见 7.1、7.2）；**不设单文件大小上限**（见 7.2）。
- **⚠️暂缓（用户要求先不管，实现前沿用现有口径 `mtime` 且不覆盖表情 / 贴图目录）**：
  1. “图片”是否包含微信表情 / 贴图目录（`CustomEmotion`、`MsgAttach`）？当前 `sourceDirs` 只配了 `FileStorage/File` 与 `FileStorage/Video`，不覆盖这些目录。
  2. 日期判定用 `mtime`，还是同时要求所在 `YYYY-MM` 月份目录落在近 105 天窗口内？

````
