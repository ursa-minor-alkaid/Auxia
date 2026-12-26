// README 的 JSON 配置示例与配置校验、学校 / 公司账号说明的一致性检查。
// 配置示例与「学校 / 公司账号」说明都在 README 的完整中文版里。
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { validateConfig } from '../../src/core/config.js';

/** README 的完整中文版。 */
const README_ZH_CN = 'docs/README.zh-CN.md';

/** 提取 README 里的全部 ```json 代码块（每块都应是完整 config.json 示例）。 */
function extractJsonBlocks(markdown: string): string[] {
  const blocks: string[] = [];
  const pattern = /```json\r?\n([\s\S]*?)```/g;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(markdown)) !== null) blocks.push(match[1] ?? '');
  return blocks;
}

describe('README 配置示例与说明的一致性', () => {
  const readme = readFileSync(join(process.cwd(), README_ZH_CN), 'utf8');

  it('每个 JSON 配置示例都是合法 JSON 且能通过配置校验', () => {
    const blocks = extractJsonBlocks(readme);
    expect(blocks.length).toBeGreaterThanOrEqual(2);
    for (const [index, block] of blocks.entries()) {
      let parsed: unknown;
      expect(() => {
        parsed = JSON.parse(block);
      }, `README 第 ${index + 1} 个 JSON 示例不是合法 JSON`).not.toThrow();
      expect(
        () => validateConfig(parsed),
        `README 第 ${index + 1} 个 JSON 示例未通过配置校验`,
      ).not.toThrow();
    }
  });

  it('包含「学校 / 公司账号」一节与 Thunderbird 应用 ID，并指向授权提示', () => {
    expect(readme).toContain('学校 / 公司账号');
    expect(readme).toContain('9e5f94bc-e8a4-4e73-b8be-63364c29d753');
    expect(readme).toContain('etud.univ-evry.fr');
    expect(readme).toContain('需要管理员批准');
  });
});
