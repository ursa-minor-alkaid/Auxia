// 真实账号集成测试：无凭据时整体 skip（三 provider 真机接入留作「未验证」）。
// 运行方式（需自行准备 config.json、token 与网络）：AA_MAIL_INTEGRATION=1 npx vitest run tests/mail/integration.test.ts
import { describe, expect, it } from 'vitest';
import { loadConfig } from '../../src/core/config.js';
import { createConfigState, createPaths } from '../../src/core/paths.js';
import { createAudit } from '../../src/core/audit.js';
import { createGuard } from '../../src/core/guard.js';
import type { ToolCtx } from '../../src/tools/types.js';
import { syncMail } from '../../src/mail/sync.js';
import { listArchived } from '../../src/mail/query.js';

const enabled = process.env.AA_MAIL_INTEGRATION === '1';

describe.skipIf(!enabled)('真实邮箱集成（需凭据，默认 skip）', () => {
  it('真实账号 mail_sync 归档后可 list（Gmail / Outlook / IMAP 按配置）', async () => {
    const config = loadConfig(process.env);
    expect(config.configured).toBe(true);
    const paths = createPaths(config, process.env);
    const audit = createAudit(paths.home.auditLog);
    const guard = createGuard({ audit, env: process.env });
    const configState = createConfigState(paths.home.configFile);
    const ctx: ToolCtx = { config, paths, audit, guard, configState };
    const summary = await syncMail(ctx);
    expect(summary.failed).toBe(0);
    const listed = listArchived(ctx, { limit: 5 });
    expect(listed.total).toBeGreaterThanOrEqual(0);
  });
});
