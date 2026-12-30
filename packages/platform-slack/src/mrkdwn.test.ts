import { describe, expect, it } from 'vitest';

import { markdownToMrkdwn } from './markdown-to-mrkdwn';
import { parseMrkdwn, richTextToPlainText } from './mrkdwn';

describe('parseMrkdwn', () => {
  it('turns mentions into slack:// links named from the label, the resolved names, or the bare ID', () => {
    const content = parseMrkdwn('hi <@U1|al> &amp; <@U2> <@U3>', new Map([['U2', '张三']]));
    expect(content).toEqual([
      { type: 'text', text: 'hi ' },
      { type: 'link', href: 'slack://user?id=U1', children: [{ type: 'text', text: '@al' }] },
      { type: 'text', text: ' & ' },
      { type: 'link', href: 'slack://user?id=U2', children: [{ type: 'text', text: '@张三' }] },
      { type: 'text', text: ' ' },
      { type: 'link', href: 'slack://user?id=U3', children: [{ type: 'text', text: '@U3' }] },
    ]);
    expect(richTextToPlainText(content)).toBe('hi @al & @张三 @U3');
  });

  it('parses links, channels, broadcasts, code, and formatting nested around tokens', () => {
    expect(parseMrkdwn('*see <https://e.com?a=1&amp;b=2|_docs_>* in <#C1|general> <!here> <!subteam^S1|@ops> `a &lt; b`')).toEqual([
      {
        type: 'bold',
        children: [
          { type: 'text', text: 'see ' },
          { type: 'link', href: 'https://e.com?a=1&b=2', children: [{ type: 'italic', children: [{ type: 'text', text: 'docs' }] }] },
        ],
      },
      { type: 'text', text: ' in #general @here @ops ' },
      { type: 'code', text: 'a < b' },
    ]);
  });

  it('leaves identifiers, arithmetic, and escaped angle brackets literal', () => {
    const text = 'snake_case_name 2 * 3 * 4 &lt;@U1&gt;';
    expect(parseMrkdwn(text)).toEqual([{ type: 'text', text: 'snake_case_name 2 * 3 * 4 <@U1>' }]);
  });

  it('keeps formatting markers inside code blocks', () => {
    expect(parseMrkdwn('```\n*a* _b_\n```')).toEqual([{ type: 'pre', text: '*a* _b_' }]);
  });
});

describe('markdownToMrkdwn', () => {
  const visible = (text: string): string => markdownToMrkdwn(text).replaceAll('​', '');

  it('converts Markdown formatting and spaces CJK text', () => {
    expect(visible('**bold** and *it* ~~no~~ [x](https://e.com)')).toBe('*bold* and _it_ ~no~ <https://e.com|x>');
    expect(visible('使用Hello世界')).toBe('使用 Hello 世界');
    expect(visible('||secret||')).toBe('_secret_');
  });

  it('passes Slack control tokens through unescaped, in order', () => {
    expect(visible('<@U1> see <#C1|general>, <!here> :eyes:')).toBe('<@U1> see <#C1|general>, <!here> :eyes:');
  });
});
