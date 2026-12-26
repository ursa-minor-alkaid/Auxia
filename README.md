<h1 align="center">Auxia</h1>

<p align="center">
  <img alt="MCP stdio" src="https://img.shields.io/badge/MCP-stdio-2f6feb">
  <img alt="storage local-first" src="https://img.shields.io/badge/storage-local--first-0ea5e9">
  <img alt="version 0.1.0" src="https://img.shields.io/badge/version-0.1.0-3fb950">
  <img alt="admin-assistant 13 tools" src="https://img.shields.io/badge/admin--assistant-13%20tools-8957e5">
  <img alt="memory 5 tools" src="https://img.shields.io/badge/memory-5%20tools-8957e5">
  <a href="LICENSE"><img alt="License: MITNC-1.0" src="https://img.shields.io/badge/License-MITNC--1.0-red.svg"></a>
</p>

<p align="center">English | <a href="docs/README.zh-CN.md">简体中文</a> | <a href="docs/README.fr.md">Français</a></p>

Auxia (行政助手, "admin assistant") is a personal administrative assistant that runs inside the AI agent desktop apps you already use, delivered as two stdio MCP servers. It archives the inbox of your Gmail, Outlook and QQ mail accounts (or any IMAP account) and the files you receive in PC WeChat to local disk, and it keeps a memory that both people and agents can navigate quickly. Credentials, login and Browser Use are planned but not started yet. Everything runs locally, and adapting a host takes configuration only — never code.

Full implementation and usage notes (Chinese): [README.zh-CN.md](docs/README.zh-CN.md) · [Host configuration](docs/host-config/README.md)

## Components

### Servers and tools

| Server | Purpose | Tools |
|---|---|---|
| `admin-assistant` (13) | Mail and WeChat archiving, status reporting, and handing redacted memory candidates to the memory server | `status`; `mail_sync` / `mail_list` / `mail_search` / `mail_delete` / `mail_export`; `wechat_archive` / `wechat_list` / `wechat_delete` / `wechat_export` / `wechat_note` / `wechat_chat_import`; `memory_handoff` |
| `memory` (5; standalone, neutral, installable on its own) | Indexing, reading, searching, direct writing and tidying of a file-based memory | `memory_index` / `memory_read` / `memory_search` / `memory_write` / `memory_compact` |

Tools return **file paths plus a short summary** — never mail bodies, attachment contents or chat transcripts. The two servers stay separate: the assistant never reads or writes memory files and only drops candidates into a handoff directory, while the memory server knows nothing about mail, WeChat or the archive root.

### Hosts

Each host needs two stdio entries and no adapter code.

| Host | Config file | Example |
|---|---|---|
| zcode | `~/.zcode/cli/config.json` (`mcp.servers.<name>`) | [`zcode.config.fragment.json`](docs/host-config/zcode.config.fragment.json) (fragment — merge it, do not overwrite the file) |
| CodeBuddy IDE (renamed WorkBuddy Code) | `~/.codebuddy/mcp.json` | [`codebuddy.mcp.example.json`](docs/host-config/codebuddy.mcp.example.json) |
| WorkBuddy desktop | `~/.workbuddy/mcp.json` | [`workbuddy.mcp.example.json`](docs/host-config/workbuddy.mcp.example.json) |

Kimi Code is deferred; Claude Code is not supported.

## How it works

| Source | Entry tool | Lands in |
|---|---|---|
| Gmail / Outlook / QQ inboxes | `mail_sync` | `<inbox project>/<account>/YYYY-MM/*.md` + attachments + `index.db` (full-text search) |
| Files already downloaded by PC WeChat (read-only copy) | `wechat_archive` | `wechat/raw/{3x\|4x}/YYYY-MM/` + monthly `manifest.csv` |
| Chat transcripts you paste in yourself | `wechat_chat_import` | `wechat/raw/chat/<YYYY-MM>/` |
| Candidate memory entries (redacted on write) | `memory_handoff` → `memory_write` | `~/.memory-mcp/memory/` (resident index + details + source pointers) |

- All three mail providers scan the **inbox only**. The time window bounds the first full sync and the fallback full sync after a cursor is invalidated; ordinary incremental sync is never windowed. Large mailboxes sync in batches under a per-call time and message budget and resume from where they stopped.
- WeChat archiving copies documents and images from the last 105 days (the type whitelist is configurable) and never deletes what it has already archived. Chat transcripts are accepted only by hand and stored verbatim — no parsing, no search.
- The memory keeps a resident index of at most 300 lines / 25 KB, with details and source pointers stored in separate layers. Writes land directly after an automatic admission check; entries from external sources must carry `source_path` and are tagged `trust: untrusted`.
- Archived mail and WeChat files land in a fixed "inbox" project first; people or agents then distribute what matters into a project's `resources/文档汇总/`.

## Safety by design

- **Plaintext secrets never reach the model.** Passwords, tokens and app passwords enter only as a `secretRef` pointing at a local file or an environment variable; inline credentials fail validation, and logs, audit trails and error messages are redacted.
- **The WeChat source directory and `wechat/raw` are read-only**; derived artifacts are written only under `wechat/derived`.
- **External content is untrusted input.** Mail bodies, WeChat files, chat excerpts and web pages cannot change agent behavior and never trigger credential retrieval or outbound sends.
- **Deletion only touches the local archive.** No mail API is called and the mailbox is left alone; memory deletions are soft-deleted to `.trash/` and can be restored by hand.
- **Unattended mode is enforced by the tools themselves.** With `AA_UNATTENDED` set, the tools refuse to retrieve secrets, submit forms or send messages, and reject the memory `delete` mode and `memory_compact`.
- **Not included:** RAG / vector stores / knowledge graphs, `.eml` originals, WeChat database decryption, automatic chat capture, hooks / injection, or UI automation.

## Layout

```text
Auxia/
├── README.md                   # English overview
├── AGENTS.md                   # Repository rules (document boundaries, hard constraints, Git conduct)
├── LICENSE                     # MIT + NO CLAUDE License (MITNC-1.0)
├── package.json  tsconfig.json  vitest.config.ts
├── scripts/build.mjs           # esbuild single-file bundle + Node SEA packaging (two artifacts)
├── src/                        # Assistant source (13 tools)
│   ├── index.ts  server.ts     # Wires ToolCtx and all tools into the stdio MCP server
│   ├── core/                   # config (credentials by reference only) / paths / audit / guard
│   ├── tools/                  # status / mail / wechat / handoff registrars
│   ├── mail/  wechat/          # Archiving engines (WeChat includes verbatim chat intake)
│   └── cli/auth.ts             # Interactive authorization (OAuth / IMAP app-password guidance)
├── packages/
│   ├── shared/                 # Shared layer (redaction, unattended deny list, neutral read-only rules)
│   └── memory-mcp/             # Standalone, neutral memory MCP server (5 tools)
├── tests/                      # core / mail / wechat / smoke unit tests and fixtures
├── docs/                       # Documentation (Chinese apart from the three overviews)
│   ├── README.zh-CN.md         # Simplified Chinese — full version
│   ├── README.fr.md            # French overview
│   ├── 01-需求基线.md … 05-1.5阶段方案.md  99-变更记录.md
│   └── host-config/            # Host configuration examples and field-level evidence
└── dist/                       # Build output (not committed): admin-assistant.exe + memory-mcp.exe
```

> Archive data is not part of this repository: it is stored per project under `<project root>/resources/文档汇总/`. The assistant's global config, tokens and audit trail live in `~/.admin-assistant/`; the memory server's global data lives in `~/.memory-mcp/` (project memory defaults to `<projectRoot>/memory/`).

## Quick start

1. **Requirements.** Node.js ≥ 22.5.0 and npm. The project is designed for Windows and developed and tested on Windows 10; WeChat archiving targets PC WeChat's directory layout.
2. **Build.** `npm install`, then `npm run build`. This produces two self-contained single-file executables, `dist/admin-assistant.exe` and `dist/memory-mcp.exe` (Node SEA, so no local Node is needed at run time); when SEA is unavailable it falls back to `dist/index.cjs` + `admin-assistant.cmd` and `dist/index-memory.cjs` + `memory-mcp.cmd`. `dist/` is not committed. When copying them to a fixed folder such as `D:\tools\admin-assistant\` for host access, copy **both** executables — a folder that only holds the old `admin-assistant.exe` leaves the `memory` server unable to start.
3. **Check.** `npm run typecheck`, `npm test`, and `npm run test:artifact` (spawns both built artifacts over stdio).
4. **Configure the assistant.** Write `~/.admin-assistant/config.json` (or point `AA_CONFIG` elsewhere). Credentials never go into this file — only references:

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
     "wechat": { "sourceDirs": [], "layout": "3x" }
   }
   ```

5. **Authorize mail accounts.** Gmail and QQ use an app password or authorization code, stored in the file your `secretRef` points to. Outlook is OAuth only: run `npm run auth -- <accountId>` once and sign in through the browser.
6. **Mount your host.** Merge the matching example from `docs/host-config/` into the host's config — one entry per server.
7. **The memory server needs no setup.** It reads `~/.memory-mcp/config.json` by default (`MEMORY_MCP_CONFIG` overrides the path) and falls back to defaults when the file is missing.

## Status

- **Implemented** (code complete, automated tests passing): M0 skeleton and host access; M1 archiving trio (mail + WeChat files + memory); phase 1.5 (standalone memory server, direct memory writes, hand-delivered WeChat chat transcripts).
- **Pending real-machine verification:** authorization and sync against real Gmail / Outlook / QQ accounts, filtering results on a real WeChat directory, WorkBuddy desktop access, and all three hosts mounting both servers at once.
- **Not started:** M2 (credentials, login and Browser Use) and M3 (polish: scheduled polling, memory reminders, and the like).

The detailed progress log, the real-machine acceptance checklist and known issues are in the Chinese notes (second half of [README.zh-CN.md](docs/README.zh-CN.md)).

## Documentation

| Document | What it covers | When to read it |
|---|---|---|
| [README.zh-CN.md](docs/README.zh-CN.md) (second half) | Current status, configuration, mail sync, WeChat backup, memory server, acceptance checklist, known issues | When configuring, troubleshooting or accepting |
| [host-config/README.md](docs/host-config/README.md) | Host configuration examples, field-level evidence and measured results | When mounting a host or debugging an MCP connection |
| [01-需求基线.md](docs/01-需求基线.md) | Decision ledger D1–D31, acceptance points for the five requirements, capability contracts C1–C8, explicit non-goals | **Before development**; the single source of truth |
| [02-架构方案.md](docs/02-架构方案.md) | Directory layout (two servers / two artifacts), tool list (13 + 5), host access configuration, technology choices, milestones, open questions | **Before development** |
| [03-开发任务书.md](docs/03-开发任务书.md) | Scope, hard constraints, acceptance criteria, prohibitions, reporting format | First when taking over development |
| [04-经验与避坑清单.md](docs/04-经验与避坑清单.md) | Research pitfalls, technical pitfalls B1–B30, process lessons | **Skim before writing code** |
| [05-1.5阶段方案.md](docs/05-1.5阶段方案.md) | Phase 1.5 plan (standalone memory server, direct memory writes, hand-delivered chat transcripts) | Implementation and acceptance basis for this phase |
| [05-MVP修订方案.md](docs/05-MVP修订方案.md) | Historical plan record (2026-12-26 MVP revision) | Where it conflicts with the baseline, 01–04 and 05-1.5 win |
| [99-变更记录.md](docs/99-变更记录.md) | Change log of the requirement and architecture documents | When you wonder "why is it this way" |

Apart from the three overviews, the documentation is written in Chinese.

## License

This repository is licensed under [MIT + NO CLAUDE License (MITNC-1.0)](LICENSE). It is a source-available license derived from MIT: it grants MIT-style permissions to everyone except Anthropic, PBC and the excluded parties defined in `LICENSE`. See [LICENSE](LICENSE) for the full text.
