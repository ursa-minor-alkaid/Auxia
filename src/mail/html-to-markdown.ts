// 自写 HTML → Markdown 转换（不引入转换库）。覆盖邮件常见结构：标题、段落、换行、强调、链接、
// 图片、列表、引用、代码块、表格拆分为可读文本；去除 script/style 与所有未知标签。
// 取舍：列表统一用 `-`（有序列表不保留编号）、嵌套列表不缩进、表格只保留单元格文本并用 `|` 分隔。

const NAMED_ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
  ensp: ' ',
  emsp: ' ',
  thinsp: ' ',
  ndash: '–',
  mdash: '—',
  hellip: '…',
  copy: '©',
  reg: '®',
  trade: '™',
  laquo: '«',
  raquo: '»',
  ldquo: '“',
  rdquo: '”',
  lsquo: '‘',
  rsquo: '’',
  middot: '·',
  bull: '•',
  times: '×',
  divide: '÷',
  deg: '°',
  euro: '€',
  pound: '£',
  yen: '¥',
  cent: '¢',
  sect: '§',
  para: '¶',
  plusmn: '±',
  frac12: '½',
  frac14: '¼',
  frac34: '¾',
  sup2: '²',
  sup3: '³',
  shy: '',
  zwj: '',
  zwnj: '',
};

export function decodeHtmlEntities(input: string): string {
  return input.replace(/&(?:#x([0-9a-fA-F]+)|#(\d+)|([A-Za-z][A-Za-z0-9]{1,31}));/g, (match, hex, dec, name) => {
    if (typeof hex === 'string' && hex !== '') {
      const cp = Number.parseInt(hex, 16);
      return Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff ? safeFromCodePoint(cp) : match;
    }
    if (typeof dec === 'string' && dec !== '') {
      const cp = Number.parseInt(dec, 10);
      return Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff ? safeFromCodePoint(cp) : match;
    }
    if (typeof name === 'string') {
      const key = name.toLowerCase();
      return Object.prototype.hasOwnProperty.call(NAMED_ENTITIES, key) ? NAMED_ENTITIES[key]! : match;
    }
    return match;
  });
}

function safeFromCodePoint(cp: number): string {
  try {
    return String.fromCodePoint(cp);
  } catch {
    return '';
  }
}

function getAttr(tag: string, name: string): string | null {
  const re = new RegExp(`\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, 'i');
  const m = re.exec(tag);
  if (!m) return null;
  const raw = m[1] ?? m[2] ?? m[3] ?? '';
  return decodeHtmlEntities(raw).trim();
}

function stripTags(input: string): string {
  return input.replace(/<[^>]*>/g, '');
}

export function htmlToMarkdown(html: string): string {
  if (html === '') return '';
  let s = html.replace(/\u0000/g, '');

  // 注释与不可见块整体移除
  s = s.replace(/<!--[\s\S]*?-->/g, '');
  s = s.replace(/<(script|style|head|title|template|noscript)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, '');

  const stash: string[] = [];
  const keep = (text: string): string => {
    const token = `\u0000${stash.length}\u0000`;
    stash.push(text);
    return token;
  };

  // 1) 代码块（保留原始空白与换行）
  s = s.replace(/<pre\b[^>]*>([\s\S]*?)<\/pre\s*>/gi, (_m, inner: string) => {
    const code = decodeHtmlEntities(stripTags(inner))
      .replace(/\r\n?/g, '\n')
      .replace(/^\n+|\n+$/g, '');
    return `\n\n${keep('```\n' + code + '\n```')}\n\n`;
  });

  // 2) 行内代码
  s = s.replace(/<code\b[^>]*>([\s\S]*?)<\/code\s*>/gi, (_m, inner: string) => {
    const code = decodeHtmlEntities(stripTags(inner)).replace(/\s+/g, ' ').trim();
    return code === '' ? '' : keep('`' + code.replace(/`/g, '\\`') + '`');
  });

  // 3) 图片与链接（先保护，避免内层文字被后续强调规则改写）
  s = s.replace(/<img\b[^>]*>/gi, (tag: string) => {
    const src = getAttr(tag, 'src');
    if (!src) return '';
    const alt = getAttr(tag, 'alt') ?? '';
    return keep(alt === '' ? `![](${src})` : `![${alt}](${src})`);
  });
  s = s.replace(/<a\b([^>]*)>([\s\S]*?)<\/a\s*>/gi, (_m, attrs: string, inner: string) => {
    const hrefRaw = getAttr(`<a ${attrs}>`, 'href') ?? '';
    const text = decodeHtmlEntities(stripTags(inner)).replace(/\s+/g, ' ').trim();
    const href = /^\s*javascript:/i.test(hrefRaw) ? '#' : hrefRaw;
    if (href === '') return text;
    return keep(text === '' ? href : `[${text}](${href})`);
  });

  // 4) 块级标题（内层已保护行内元素；直接去标签取文字）
  s = s.replace(/<h([1-6])\b[^>]*>([\s\S]*?)<\/h\1\s*>/gi, (_m, level: string, inner: string) => {
    const text = decodeHtmlEntities(stripTags(inner)).replace(/\s+/g, ' ').trim();
    if (text === '') return '\n\n';
    return `\n\n${'#'.repeat(Number(level))} ${text}\n\n`;
  });

  // 5) 引用块
  s = s.replace(/<blockquote\b[^>]*>([\s\S]*?)<\/blockquote\s*>/gi, (_m, inner: string) => {
    const text = decodeHtmlEntities(
      stripTags(inner.replace(/<\/(?:p|div|li|tr|h[1-6])\s*>/gi, '\n').replace(/<br\s*\/?>/gi, '\n')),
    )
      .split('\n')
      .map((line) => line.replace(/[ \t]+/g, ' ').trim())
      .filter((line) => line !== '')
      .map((line) => `> ${line}`)
      .join('\n');
    return text === '' ? '\n\n' : `\n\n${text}\n\n`;
  });

  // 6) 列表
  s = s.replace(/<\/?(?:ul|ol)\b[^>]*>/gi, '\n');
  s = s.replace(/<li\b[^>]*>/gi, '\n- ');
  s = s.replace(/<\/li\s*>/gi, '');

  // 7) 表格：拆成以 | 分隔的行
  s = s.replace(/<\/t[dh]\s*>/gi, ' | ');
  s = s.replace(/<\/tr\s*>/gi, '\n');
  s = s.replace(/<t(?:able|head|body|foot|r)\b[^>]*>/gi, '\n');

  // 8) 行内强调
  s = s.replace(/<(strong|b)\b[^>]*>([\s\S]*?)<\/\1\s*>/gi, (_m, _t: string, inner: string) => {
    const text = inner.trim();
    return text === '' ? '' : `**${text}**`;
  });
  s = s.replace(/<(em|i)\b[^>]*>([\s\S]*?)<\/\1\s*>/gi, (_m, _t: string, inner: string) => {
    const text = inner.trim();
    return text === '' ? '' : `*${text}*`;
  });
  s = s.replace(/<(del|s|strike)\b[^>]*>([\s\S]*?)<\/\1\s*>/gi, (_m, _t: string, inner: string) => {
    const text = inner.trim();
    return text === '' ? '' : `~~${text}~~`;
  });

  // 9) 换行 / 分隔线 / 段落块
  s = s.replace(/<br\s*\/?>/gi, '\n');
  s = s.replace(/<hr\b[^>]*>/gi, '\n\n---\n\n');
  s = s.replace(
    /<\/?(?:p|div|section|article|header|footer|main|aside|figure|figcaption|address|center)\b[^>]*>/gi,
    '\n\n',
  );

  // 10) 去除剩余未知标签并解码实体
  s = s.replace(/<[^>]*>/g, '');
  s = decodeHtmlEntities(s);
  s = s.replace(/\u00a0/g, ' ');

  // 11) 先清理正文空白，再还原受保护片段（保留代码块与行内代码内部空白）
  s = cleanupMarkdown(s);
  for (let guard = 0; guard < 8 && s.includes('\u0000'); guard += 1) {
    s = s.replace(/\u0000(\d+)\u0000/g, (match, index: string) => {
      const value = stash[Number(index)];
      return value === undefined ? match : value;
    });
  }

  return s.trim();
}

export function textToMarkdown(text: string): string {
  return cleanupMarkdown(text.replace(/\r\n?/g, '\n'));
}

function cleanupMarkdown(input: string): string {
  const lines = input
    .replace(/[ \t\f\v]+/g, ' ')
    .split('\n')
    .map((line) => line.replace(/[ \t]+$/g, ''));
  const joined = lines.join('\n').replace(/\n{3,}/g, '\n\n');
  return joined.trim();
}
