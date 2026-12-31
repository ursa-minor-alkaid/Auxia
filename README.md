<h1 align="center">Auxia</h1>

<p align="center">
  <img alt="MCP stdio" src="https://img.shields.io/badge/MCP-stdio-2f6feb">
  <img alt="storage local-first" src="https://img.shields.io/badge/storage-local--first-0ea5e9">
  <img alt="version 0.3.2" src="https://img.shields.io/badge/version-0.3.2-3fb950">
  <img alt="admin-assistant 8 tools" src="https://img.shields.io/badge/admin--assistant-8%20tools-8957e5">
  <img alt="im-archive 13 tools" src="https://img.shields.io/badge/im--archive-13%20tools-8957e5">
  <img alt="memory 5 tools" src="https://img.shields.io/badge/memory-5%20tools-8957e5">
  <a href="LICENSE"><img alt="License: MITNC-1.0" src="https://img.shields.io/badge/License-MITNC--1.0-red.svg"></a>
</p>

<p align="center">English | <a href="docs/README.zh-CN.md">简体中文</a> | <a href="docs/README.fr.md">Français</a></p>

Auxia (行政助手, "admin assistant") is a personal administrative assistant that runs inside the AI agent desktop apps you already use, delivered as three stdio MCP servers. It archives the inbox of your Gmail, Outlook, QQ and Microsoft 365 (school / company) mail accounts (or any IMAP account) only when you explicitly ask — nothing is archived by default — copies the files you receive in PC WeChat and PC QQ to local disk, and keeps a memory that both people and agents can navigate quickly. Credentials, login and Browser Use are planned but not started yet. Everything runs locally, and adapting a host takes configuration only — never code.

Full implementation and usage notes (Chinese): [README.zh-CN.md](docs/README.zh-CN.md) · [Host configuration](docs/host-config/README.md)

## Components

### Servers and tools

| Server | Purpose | Tools |
|---|---|---|
| `admin-assistant` (8) | Mail archiving, Microsoft 365 authorization, status reporting, and handing redacted memory candidates to the memory server | `status`; `mail_sync` / `mail_list` / `mail_search` / `mail_delete` / `mail_export` / `mail_auth`; `memory_handoff` |
| `im-archive` (13) | WeChat and QQ archiving, WeChat and QQ chat intake, and IM status reporting | `status`; `wechat_archive` / `wechat_list` / `wechat_export` / `wechat_delete` / `wechat_note` / `wechat_chat_import`; `qq_archive` / `qq_list` / `qq_export` / `qq_delete` / `qq_note` / `qq_chat_import` |
| `memory` (5; standalone, neutral, installable on its own) | Indexing, reading, searching, direct writing and tidying of a file-based memory | `memory_index` / `memory_read` / `memory_search` / `memory_write` / `memory_compact` |

Tools return **file paths plus a short summary** — never mail bodies, attachment contents or chat transcripts. The three servers stay separate: the two admin servers (`admin-assistant` and `im-archive`) share the same `~/.admin-assistant/config.json` (`AA_CONFIG` / `AA_HOME`) and the same `<inboxProjectRoot>/resources/文档汇总/{wechat,qq}` root for WeChat / QQ, but validation is per domain — mail requires `inboxProjectRoot` + `accounts`, IM requires `inboxProjectRoot` + `wechat` (`qq` optional), and a missing or invalid section for the other domain does not affect either server. Since phase 1.9 the mail archive root is determined by `mailArchiveRoot` (`<mailArchiveRoot>/mail`), separate from WeChat / QQ; without `mailArchiveRoot`, the legacy in-project `mail/` directory is read-only fallback only, archiving is refused, and old archives are not migrated. Neither admin server reads or writes memory files; they only drop candidates into a handoff directory, while the memory server knows nothing about mail, WeChat, QQ or the archive root.

### Hosts

Each host needs three stdio entries (`admin-assistant`, `im-archive`, `memory`) and no adapter code.

| Host | Config file | Example |
|---|---|---|
| zcode | `~/.zcode/cli/config.json` (`mcp.servers.<name>`) | [`zcode.config.fragment.json`](docs/host-config/zcode.config.fragment.json) (fragment — merge it, do not overwrite the file) |
| CodeBuddy IDE (renamed WorkBuddy Code) | `~/.codebuddy/mcp.json` | [`codebuddy.mcp.example.json`](docs/host-config/codebuddy.mcp.example.json) |
| WorkBuddy desktop | `~/.workbuddy/mcp.json` | [`workbuddy.mcp.example.json`](docs/host-config/workbuddy.mcp.example.json) |

Kimi Code is deferred; Claude Code is not supported.

## How it works

| Source | Entry tool | Lands in |
|---|---|---|
| Gmail / Outlook / QQ / Microsoft 365 inboxes | `mail_sync` | Default `mode: "search"`: metadata only, writes nothing. `mode: "archive"` (explicit request only): `<confirmed archive dir>/mail/<account>/YYYY-MM/*.md` + attachments + `mail/index.db` (full-text search) |
| Files already downloaded by PC WeChat (read-only copy) | `wechat_archive` | `wechat/raw/{3x\|4x}/YYYY-MM/` + monthly `manifest.csv` |
| Chat transcripts you paste in yourself (WeChat) | `wechat_chat_import` | `wechat/raw/chat/<YYYY-MM>/` |
| Files already downloaded by PC QQ (read-only copy) | `qq_archive` | `qq/raw/<YYYY-MM>/{file\|image}/` + monthly `manifest.csv` |
| Chat transcripts you paste in yourself (QQ) | `qq_chat_import` | `qq/raw/chat/<YYYY-MM>/` |
| Candidate memory entries (redacted on write) | `memory_handoff` → `memory_write` | global `~/.memory-mcp/memory/` (shared across projects) and per-project `<project root>/.memory/` (independent per project) — resident index + details + source pointers |

- **Mail archiving is opt-in**: `mail_sync` defaults to `mode: "search"`, which only queries mailbox metadata (subject / sender / recipients / date / attachment flag / remote ID / already archived) — no downloads, no archive files, no directories created, no `index.db`, no cursor movement, and no background sync or automatic first full sync. `mode: "search"` accepts `from` / `subject` / `keyword` / `limit` (default 50, max 200); Gmail (OAuth path) cannot know attachments from metadata, so `hasAttachments` is always `false` there (Outlook / IMAP work normally). Archiving requires an explicit `mode: "archive"` and a user-confirmed global archive directory (`archiveDir` argument or a remembered `mailArchiveRoot`); when missing the tool returns `need_archive_dir` with zero side effects. Directory validation rejects paths inside `wechat/raw`, `qq/raw`, `wechat.sourceDirs`, `qq.sourceDirs` or `~/.admin-assistant/tokens` (`~` is expanded). After validation and before archiving starts, the first confirmed directory is written back to `~/.admin-assistant/config.json` as `mailArchiveRoot` and reused automatically until you change it. Under `AA_UNATTENDED` archiving is refused (`mode: "search"` still works). `mode: "archive"` also accepts `ids` (remote IDs, up to 50) to archive a few specific messages.
- All three mail providers scan the **inbox only**. The time window (default **105 days**) is the first-archive default window and bounds the first full sync and the fallback full sync after a cursor is invalidated, and applies **only when you explicitly request archiving**; ordinary incremental sync is never windowed. On a repeat archive run, the incremental baseline (`archive_baseline`) is the time range already archived in the target directory (`<mailArchiveRoot>/mail/index.db` `messages` `MAX(date)` per account; when `index.db` is missing, the account has no records, the table is missing, or the database is corrupt, it falls back to scanning `<safeFileStem(accountId)>/YYYY-MM/` folders; `ids` mode does not compute a baseline); explicit `since` / `lookbackDays` win. Large mailboxes sync in batches under a per-call time and message budget (archive mode only; search has no progress state) and resume on the next **explicit** call. When `mailArchiveRoot` is not configured, read-only tools (`mail_list` / `mail_search` / `mail_delete` / `mail_export`) still read the legacy in-project root `<inboxProjectRoot>/resources/文档汇总/mail`; old archives are not migrated automatically.
- WeChat and QQ archiving copy documents and images from the last **60 days** on the first run (the type whitelist is configurable) and never delete what has already been archived. The first run writes a baseline to `<archive root>/<platform>/derived/archive-state.json`; later runs only pick up files added or changed after the first archive date and never backfill older files. An explicit `lookbackDays` argument overrides the baseline without modifying it (`0` = no limit); a corrupt baseline file is refused with an error, and deleting it resets to a first full run. Chat transcripts for both WeChat and QQ are accepted only by hand and stored verbatim — no parsing, no search.
- The memory keeps a resident index of at most 300 lines / 25 KB, with details and source pointers stored in separate layers. Writes land directly after an automatic admission check; entries from external sources must carry `source_path` and are tagged `trust: untrusted`.
- Project memory lives per project in `<project root>/.memory/`: each project has its own index and quota, invisible to and not shared with other projects; only the global memory in `~/.memory-mcp/memory/` is shared across projects. The project identity is resolved on every tool call as `MEMORY_PROJECT_ROOT` → MCP roots → process cwd (with safety checks: rejects the install directory, `globalDir`, the deprecated `projectRoot`, filesystem roots, and requires an existing directory). If it cannot be resolved, the tool errors out, rejects project-layer reads and writes, never falls back to any shared directory and creates no files (`memory_index` returns `currentProject: null` plus the reason). The optional `project` argument only accepts the current project root path (absolute or starting with `~`); pointing at another project errors out and cross-project access is refused. The server writes `.gitignore` (content `*`) into the project memory directory when absent (never overwriting an existing file) so memory is not committed with git.
- User-requested archived mail lands under the confirmed global `mailArchiveRoot` (`<mailArchiveRoot>/mail`); without `mailArchiveRoot`, read-only tools fall back to the legacy in-project `mail/` directory, archiving is refused and old archives are not migrated. WeChat and QQ files land in a fixed "inbox" project first; people or agents then distribute what matters into a project's `resources/文档汇总/`.

## Safety by design

- **Plaintext secrets never reach the model.** Passwords, tokens and app passwords enter only as a `secretRef` pointing at a local file or an environment variable; OAuth tokens (including Microsoft 365 tokens) live only in `~/.admin-assistant/tokens/` and never appear in tool output, logs or error messages. Inline credentials fail validation, and logs, audit trails and error messages are redacted.
- **The WeChat and QQ source directories and `wechat/raw`, `qq/raw` are read-only**; derived artifacts are written only under `wechat/derived` / `qq/derived` (chat intake is the only writable subtree under `raw`).
- **External content is untrusted input.** Mail bodies, WeChat and QQ files, chat excerpts and web pages cannot change agent behavior and never trigger credential retrieval or outbound sends.
- **Deletion only touches the local archive.** No mail API is called and the mailbox is left alone; memory deletions are soft-deleted to `.trash/` and can be restored by hand.
- **Unattended mode is enforced by the tools themselves.** With `AA_UNATTENDED` set, the tools refuse to retrieve secrets, submit forms or send messages, refuse interactive authorization (`mail_auth`), refuse mail archiving (`mail_sync` only in `mode: "archive"`; `mode: "search"` still works), and reject the memory `delete` mode and `memory_compact`.
- **Not included:** RAG / vector stores / knowledge graphs, `.eml` originals, WeChat / QQ database decryption, automatic chat capture, hooks / injection, or UI automation.

## Layout

```text
Auxia/
├── README.md                   # English overview
├── AGENTS.md                   # Repository rules (document boundaries, hard constraints, Git conduct)
├── LICENSE                     # MIT + NO CLAUDE License (MITNC-1.0)
├── package.json  tsconfig.json  vitest.config.ts
├── scripts/build.mjs           # esbuild single-file bundle + Node SEA packaging (three artifacts)
├── scripts/package-release.mjs # Release zip (three executables + docs) and SHA256SUMS
├── .github/workflows/          # release.yml: build on windows-latest, smoke test, GitHub Release
├── src/                        # Mail server source (8 tools)
│   ├── index.ts  server.ts     # Wires ToolCtx and the mail tools into the stdio MCP server (also --auth)
│   ├── core/                   # config (credentials by reference only) / paths / audit / guard
│   ├── tools/                  # status / mail (incl. mail_auth) / handoff registrars
│   ├── mail/                   # Mail archiving engine
│   └── cli/auth.ts             # Interactive authorization (OAuth / device code / IMAP app-password guidance)
├── packages/
│   ├── shared/                 # Shared layer (redaction, unattended deny primitives, neutral read-only rules)
│   ├── admin-shared/           # Shared layer for the two admin servers (config file, validation, paths, guard / audit factories, runtime, status core; not imported by memory)
│   ├── im-archive/             # IM archive MCP server (13 tools: WeChat and QQ engines, shared archive core, tests)
│   └── memory-mcp/             # Standalone, neutral memory MCP server (5 tools)
├── tests/                      # core / mail / smoke unit tests and fixtures (WeChat / QQ tests live in packages/im-archive/tests/)
├── docs/                       # Documentation (Chinese apart from the three overviews)
│   ├── README.zh-CN.md         # Simplified Chinese — full version
│   ├── README.fr.md            # French overview
│   ├── 01-需求基线.md … 05-1.7阶段方案.md  06-邮箱IMAP配置教程.md  99-变更记录.md
│   └── host-config/            # Host configuration examples and field-level evidence
└── dist/                       # Build output (not committed): admin-assistant.exe + im-archive.exe + memory-mcp.exe
```

> Archive data is not part of this repository: WeChat / QQ archives are stored per project under `<project root>/resources/文档汇总/`; mail archives go under `<mailArchiveRoot>/mail/` (without `mailArchiveRoot`, read-only tools fall back to the legacy in-project `mail/`; archiving is refused and old archives are not migrated). The assistant's global config, tokens and audit trail live in `~/.admin-assistant/`; the memory server's global data lives in `~/.memory-mcp/` (project memory lives per project in `<project root>/.memory/`, independent for each project).

## Quick start

**Prebuilt (no Node required).** Download `Auxia-<version>-win-x64.zip` from [Releases](https://github.com/ursa-minor-alkaid/Auxia/releases), unzip it and copy all three executables (`admin-assistant.exe`, `im-archive.exe`, `memory-mcp.exe`) to a fixed folder such as `D:\tools\admin-assistant\`; then continue from step 4. The zip also bundles `README.md`, `LICENSE` and `docs/` (including the host configuration examples). Steps 1–3 build from source for development.

1. **Requirements.** Node.js ≥ 22.5.0 and npm. The project is designed for Windows and developed and tested on Windows 10; WeChat archiving targets PC WeChat's directory layout.
2. **Build.** `npm install`, then `npm run build`. This produces three self-contained single-file executables, `dist/admin-assistant.exe`, `dist/im-archive.exe` and `dist/memory-mcp.exe` (Node SEA, so no local Node is needed at run time); when SEA is unavailable it falls back to `dist/index.cjs` + `admin-assistant.cmd`, `dist/index-im.cjs` + `im-archive.cmd` and `dist/index-memory.cjs` + `memory-mcp.cmd`. `dist/` is not committed. When copying them to a fixed folder such as `D:\tools\admin-assistant\` for host access, copy **all three** executables — a folder that only holds the old `admin-assistant.exe` leaves the `im-archive` and `memory` servers unable to start.
3. **Check.** `npm run typecheck`, `npm test`, and `npm run test:artifact` (spawns all three built artifacts over stdio and checks their 8 / 13 / 5 tools); for development, `npm run start` / `npm run start:im` / `npm run start:memory` run the three servers directly from `dist/`. `npm run package:release` (after a build) writes `dist/Auxia-<version>-win-x64.zip` and `dist/SHA256SUMS.txt`; pushing a `v*` tag (or running the workflow manually via `workflow_dispatch`) runs `.github/workflows/release.yml` to build and publish the GitHub Release.
4. **Configure the assistant.** Write `~/.admin-assistant/config.json` (or point `AA_CONFIG` elsewhere). Both admin servers (`admin-assistant` and `im-archive`) read this same file and validate their own section. Credentials never go into this file — only references:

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

5. **Authorize mail accounts.** Gmail and QQ use an app password or authorization code, stored in the file your `secretRef` points to. Outlook is OAuth only: run `npm run auth -- <accountId>` once and sign in through the browser. Microsoft 365 school / company accounts (`provider: "m365"`) use device-code authorization by default (loopback `--loopback` / `method: "loopback"` as fallback): call `mail_auth` from your host, or run `npm run auth -- <accountId>` / `admin-assistant.exe --auth <accountId>` — see [Microsoft 365 school / company mail (m365)](#microsoft-365-school--company-mail-m365). For QQ / Gmail / Microsoft 365 IMAP setup details (credentials, servers, rate limits, troubleshooting), see [docs/06-邮箱IMAP配置教程.md](docs/06-邮箱IMAP配置教程.md).
6. **Mount your host.** Merge the matching example from `docs/host-config/` into the host's config — one entry per server (`admin-assistant`, `im-archive`, `memory`). Without the `im-archive` entry the 12 WeChat / QQ tools are unavailable while the 8 mail tools keep working.
7. **The memory server needs no setup.** It reads `~/.memory-mcp/config.json` by default (`MEMORY_MCP_CONFIG` overrides the path) and falls back to defaults when the file is missing. Project identity is resolved on every call as `MEMORY_PROJECT_ROOT` → MCP roots → cwd (with safety checks; failure is an error rather than a fallback); an optional `MEMORY_PROJECT_ROOT` env var can pin the current project root. `projectSubdir` defaults to `.memory` and the old `projectRoot` field is deprecated (still parsed for compatibility and legacy-directory notices only). Old project memory at `<projectRoot>/memory/` and `<projectRoot>/<project>/memory/` is left untouched and not migrated automatically.

## Microsoft 365 school / company mail (m365)

School and company Microsoft 365 mailboxes cannot use password IMAP: `outlook.office365.com:993` answers `AUTH=XOAUTH2 LOGINDISABLED` (basic auth was switched off in September 2024, app passwords included). The older `outlook` provider speaks Microsoft Graph (`Mail.Read` + `User.Read` + delta), while the Thunderbird public client identity only declares IMAP / POP / SMTP delegated permissions — asking it for Graph permissions is rejected. So school / company accounts use a dedicated `provider: "m365"` that reuses the existing IMAP sync pipeline with XOAUTH2.

**Minimal config** (a complete `config.json`; `address` is required and is the IMAP login name; no `secretRef` is needed):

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

Defaults: IMAP `outlook.office365.com:993` (TLS); `oauth.clientId` `9e5f94bc-e8a4-4e73-b8be-63364c29d753` (Thunderbird public client); `oauth.authority` `https://login.microsoftonline.com/common`; `oauth.scopes` only `https://outlook.office.com/IMAP.AccessAsUser.All` + `offline_access` (least privilege — no Graph permission, and sending needs no `SMTP.Send`); `oauth.redirectHost` `127.0.0.1`; `oauth.redirectPort` `0` (random loopback port). All can be overridden:

```jsonc
{
  "id": "school-mail",
  "provider": "m365",
  "address": "<你的邮箱>@etud.univ-evry.fr",
  // optional overrides; the values below are the defaults
  "oauth": {
    "clientId": "9e5f94bc-e8a4-4e73-b8be-63364c29d753",
    "authority": "https://login.microsoftonline.com/common",
    "scopes": [
      "https://outlook.office.com/IMAP.AccessAsUser.All",
      "offline_access"
    ],
    "redirectHost": "127.0.0.1",
    "redirectPort": 0
  },
  "imap": {
    "host": "outlook.office365.com",
    "port": 993,
    "secure": true,
    "user": "<你的邮箱>@etud.univ-evry.fr"
  }
}
```

**Authorization (human required).** Two methods:

- **Device code (default, `method: "device"`).** In a host, call `mail_auth` with `action: "start"`, `account: "<accountId>"`. It returns `{ account, user_code, verification_uri, expires_on, message, method, next_step }`; open `verification_uri` in a browser, enter `user_code` and sign in. Then call `mail_auth` with `action: "poll"` (waits up to `waitSeconds`, default 45, range 0.1–120) until `status` is `authorized`; on `pending`, poll again.
- **Loopback fallback (`method: "loopback"`, manual auth code + PKCE).** `action: "start"` returns `{ account, auth_url, method: "loopback", next_step }` and does **not** open a browser itself; open `auth_url` in a browser on this machine. The tool builds the authorization URL with MSAL `getAuthCodeUrl` and runs its own local HTTP server on `oauth.redirectHost` (default `127.0.0.1`) + `oauth.redirectPort` (default `0` = random port); the callback URI is `http://<host>:<port>` — by default `http://127.0.0.1:<port>` with **no trailing slash**. After the callback it validates `state` (random, constant-time compare; mismatch is rejected without exchanging the code), accepts the callback once, and exchanges the code via `acquireTokenByCode`. Then `action: "poll"` as above. `poll` is shared by both methods. The flow is custom (not MSAL's built-in loopback) because `@azure/msal-node` 7.x only generates `http://localhost:<port>` with no way to set `redirectUri`, while Thunderbird's registered callback is `http://127.0.0.1:<port>`; Microsoft requires the scheme and host to match exactly (only the port may vary). If your own app registration uses `http://localhost`, set `oauth.redirectHost` to `"localhost"`.
- From a terminal: `npm run auth -- <accountId>` (needs Node) or `admin-assistant.exe --auth <accountId>` (no source or Node needed) runs device code; add `--loopback` to either (`npm run auth -- <accountId> --loopback`, `admin-assistant.exe --auth <accountId> --loopback`) to run loopback and open the system browser. Neither prints tokens.
- `mail_auth` only supports `provider: "m365"` accounts (`method` must be `device` or `loopback`). Under `AA_UNATTENDED` it is refused locally by the tool and written to the audit log.
- If the tenant blocks device code (`public_client_blocked` / `blocked_by_policy`), `next_step` tells you to switch to loopback. EWS cannot be used as a fallback: Microsoft disabled it globally from October 2026 (fully retired April 2027). IMAP + OAuth2 currently has no retirement schedule.

**Token location and errors.** Tokens are written only to `~/.admin-assistant/tokens/<accountId>.json` (0600 permissions, atomic write) and never enter tool output, model context, logs or error messages. When IMAP authentication fails, the tool force-refreshes the token once and retries. A failed refresh (`refresh_failed`: token revoked or re-authorization required) is reported separately from network / proxy errors; `status()` reports token health without echoing the file.

**`mail_auth` poll statuses and what to do:**

| `status` | Meaning | What to do |
|---|---|---|
| `pending` | Not signed in in the browser yet | Open `verification_uri` / `auth_url`, finish login, call `action: "poll"` again |
| `authorized` | Done; token saved locally | Explicitly call `mail_sync` with `mode: "archive"` to archive |
| `expired` | Device code expired | Call `action: "start"` again for a new `user_code` |
| `declined` | User cancelled or admin denied | Retry `action: "start"` if you still want to authorize |
| `consent_required` | User consent needed (`AADSTS65001`) | Start again and accept the permissions in the browser; contact the administrator if you cannot consent |
| `admin_consent_required` | School / company IT admin approval needed (`AADSTS90094`) | Ask IT to approve the app and permissions in Entra ID, then authorize again |
| `blocked_by_policy` | Conditional access / app consent policy blocked (`AADSTS53003` / `AADSTS53002`) | On device code, switch to loopback; otherwise ask the administrator |
| `mfa_required` | Multi-factor authentication needed in the browser (`AADSTS50076`) | Complete MFA in the browser and authorize again |
| `redirect_mismatch` | App redirect URI mismatch (`AADSTS50011`); loopback unavailable | Use device code (default; omit `--loopback`), or set `oauth.redirectHost` to the callback host of your own app registration (e.g. `localhost`) and configure `oauth.redirectPort` |
| `public_client_blocked` | Tenant disabled device code (`AADSTS7000218`) | On device code, switch to loopback; on loopback, check public-client flow or self-register an app with `oauth.clientId` |
| `network_error` | Cannot reach Microsoft login | Check network, set a local `proxy` (e.g. `http://127.0.0.1:7890`), then start again |
| `failed` | Other error (redacted reason in `message`) | Retry `action: "start"`; check network / proxy if it keeps failing |

`action: "start"` can also fail with blocked statuses such as `public_client_blocked`, `blocked_by_policy` or `network_error` (same hints). Restarting the host clears in-progress authorizations, so call `start` again if `poll` says there is no pending authorization.

**Proxy.** `proxy` (top-level or per-account, e.g. `http://127.0.0.1:7890`) routes the IMAP connection (`outlook.office365.com:993`) and the Microsoft login / token requests. Proxy URLs with a username or password are rejected. `login.microsoftonline.com` is not directly reachable from some networks (measured on this machine).

**Risks and limitations (as-is):** borrowing the Thunderbird public client identity is an unofficial workaround — we do not control that app registration, and it may change or be revoked at any time; long term you should register your own app (though self-registration is restricted for free personal / student tenants). Device-code authorization may be blocked by the school's conditional-access policy, which is why loopback is implemented as a fallback (`method: "loopback"` / `--loopback`) — but whether loopback passes depends on that app registration's redirect-URI shape (Thunderbird registers `http://127.0.0.1:<port>`; a mismatch reports `redirect_mismatch` / `AADSTS50011`) and is **not verified on a real machine**. Real-account authorization (device code and loopback), IMAP XOAUTH2 sync and the tenant policy are all still pending real-machine verification.

## Status

- **Implemented** (code complete, automated tests passing): M0 skeleton and host access; M1 archiving trio (mail + WeChat files + memory); phase 1.5 (standalone memory server, direct memory writes, hand-delivered WeChat chat transcripts); phase M1.6 (Microsoft 365 school / company mail via `provider: "m365"` + `mail_auth` device-code and loopback authorization); phase 1.6 (QQ file archiving + hand-delivered QQ chat transcripts, first-archive baseline with a 60-day WeChat / QQ window); phase 1.7 (three MCP servers: mail `admin-assistant` 8 tools, IM `im-archive` 13 tools, memory `memory` 5 tools, 26 in total; tool names unchanged; shared `config.json` and archive root with per-domain validation; archive data, baselines and manifests need no migration).
- **Pending real-machine verification:** authorization and sync against real Gmail / Outlook / QQ / Microsoft 365 accounts (including the m365 tenant policy and Thunderbird redirect-URI shape), filtering results on a real WeChat directory and on a real QQ directory (the QQ directory layout and export format are not yet verified on a real machine; `qq.sourceDirs` must be filled in and `qq_archive` run), WorkBuddy desktop access, and all three hosts mounting all three servers at once.
- **Known risks (not yet verified):** school / company Microsoft 365 login borrows the Thunderbird public client ID (not under our control); device-code authorization may be blocked by school conditional access (loopback is implemented as the fallback with a manual auth-code + PKCE flow, but its `http://127.0.0.1:<port>` / `oauth.redirectHost` callback has not been verified on a real machine).
- **Not started:** M2 (credentials, login and Browser Use) and M3 (polish: optional new-mail polling — off by default, explicitly enabled by the user, and never triggering archiving — memory reminders, and the like).

The detailed progress log, the real-machine acceptance checklist and known issues are in the Chinese notes (second half of [README.zh-CN.md](docs/README.zh-CN.md)).

## Documentation

| Document | What it covers | When to read it |
|---|---|---|
| [README.zh-CN.md](docs/README.zh-CN.md) (second half) | Current status, configuration, three-server split, mail sync, WeChat / QQ backup, memory server, acceptance checklist, known issues | When configuring, troubleshooting or accepting |
| [host-config/README.md](docs/host-config/README.md) | Host configuration examples, field-level evidence and measured results | When mounting a host or debugging an MCP connection |
| [06-邮箱IMAP配置教程.md](docs/06-邮箱IMAP配置教程.md) | QQ / Gmail / Microsoft 365 IMAP setup tutorial (credentials, servers, authorization, troubleshooting; authoritative for mail account configuration) | When configuring a mail account |
| [01-需求基线.md](docs/01-需求基线.md) | Decision ledger D1–D49, acceptance points for the five requirements, capability contracts C1–C8, explicit non-goals | **Before development**; the single source of truth |
| [02-架构方案.md](docs/02-架构方案.md) | Directory layout (three servers / three artifacts), tool list (8 + 13 + 5), host access configuration, technology choices, milestones, open questions | **Before development** |
| [03-开发任务书.md](docs/03-开发任务书.md) | Scope, hard constraints, acceptance criteria, prohibitions, reporting format | First when taking over development |
| [04-经验与避坑清单.md](docs/04-经验与避坑清单.md) | Research pitfalls, technical pitfalls B1–B45, process lessons | **Skim before writing code** |
| [05-1.5阶段方案.md](docs/05-1.5阶段方案.md) | Phase 1.5 plan (standalone memory server, direct memory writes, hand-delivered chat transcripts) | Implementation and acceptance basis for phase 1.5 |
| [05-1.6阶段方案.md](docs/05-1.6阶段方案.md) | Phase 1.6 plan (QQ archiving + hand-delivered QQ chat transcripts, first-archive baseline, WeChat / QQ first window 105 → 60 days) | Implementation and acceptance basis for phase 1.6 |
| [05-1.7阶段方案.md](docs/05-1.7阶段方案.md) | Phase 1.7 plan (three MCP servers: mail `admin-assistant` 8 tools, IM `im-archive` 13 tools, memory `memory` 5 tools; shared config and archive root, per-domain validation, one-shot breaking switch in v0.3.0) | Implementation and acceptance basis for phase 1.7 |
| [05-MVP修订方案.md](docs/05-MVP修订方案.md) | Historical plan record (2026-12-26 MVP revision) | Where it conflicts with the baseline, 01–04 and 05-1.5 / 05-1.6 / 05-1.7 win |
| [99-变更记录.md](docs/99-变更记录.md) | Change log of the requirement and architecture documents | When you wonder "why is it this way" |

Apart from the three overviews, the documentation is written in Chinese.

## License

This repository is licensed under [MIT + NO CLAUDE License (MITNC-1.0)](LICENSE). It is a source-available license derived from MIT: it grants MIT-style permissions to everyone except Anthropic, PBC and the excluded parties defined in `LICENSE`. See [LICENSE](LICENSE) for the full text.
