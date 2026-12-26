// README 的 JSON 配置示例与配置校验、学校 / 公司账号说明的一致性检查。
// 三份 README 各带配置示例；「学校 / 公司账号」说明在完整中文版里。
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { validateConfig } from '../../src/core/config.js';

/** README 的完整中文版。 */
const README_ZH_CN = 'docs/README.zh-CN.md';

/** 三份 README：根目录英文概览、完整中文版、法文概览。 */
const READMES = ['README.md', README_ZH_CN, 'docs/README.fr.md'];

/** 读取仓库根目录下的文档。 */
function readDoc(relativePath: string): string {
  return readFileSync(join(process.cwd(), relativePath), 'utf8');
}

/** 提取文档里的全部 ```json 代码块（每块都应是完整 config.json 示例）。 */
function extractJsonBlocks(markdown: string): string[] {
  const blocks: string[] = [];
  const pattern = /```json\r?\n([\s\S]*?)```/g;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(markdown)) !== null) blocks.push(match[1] ?? '');
  return blocks;
}

describe('README 配置示例与说明的一致性', () => {
  it('每份 README 的 JSON 配置示例都是合法 JSON 且能通过配置校验', () => {
    let total = 0;
    for (const file of READMES) {
      const blocks = extractJsonBlocks(readDoc(file));
      expect(blocks.length, `${file} 应至少有一个 JSON 配置示例`).toBeGreaterThanOrEqual(1);
      for (const [index, block] of blocks.entries()) {
        let parsed: unknown;
        expect(() => {
          parsed = JSON.parse(block);
        }, `${file} 第 ${index + 1} 个 JSON 示例不是合法 JSON`).not.toThrow();
        expect(
          () => validateConfig(parsed),
          `${file} 第 ${index + 1} 个 JSON 示例未通过配置校验`,
        ).not.toThrow();
      }
      total += blocks.length;
    }
    expect(total).toBeGreaterThanOrEqual(2);
  });

  it('完整中文版包含「学校 / 公司账号」一节与 Thunderbird 应用 ID，并指向授权提示', () => {
    const readme = readDoc(README_ZH_CN);
    expect(readme).toContain('学校 / 公司账号');
    expect(readme).toContain('9e5f94bc-e8a4-4e73-b8be-63364c29d753');
    expect(readme).toContain('etud.univ-evry.fr');
    expect(readme).toContain('需要管理员批准');
  });
});
