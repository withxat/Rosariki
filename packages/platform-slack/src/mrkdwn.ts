import { appendRichTextNodes, walkRichText } from '@cahciua/contracts';
import type { RichTextNode } from '@cahciua/contracts';

const MENTION_RE = /<@([A-Z0-9]+)(?:\|[^<>\n]*)?>/g;

// Slack only treats `*`, `_`, and `~` as markup at word edges, so `snake_case_name` stays literal.
const MRKDWN_RE = new RegExp([
  '```([\\s\\S]*?)```',
  '`([^`\\n]+)`',
  '<([^<>\\n]+)>',
  ...['\\*', '_', '~'].map(mark =>
    `(?<![A-Za-z0-9_])${mark}(?!\\s)([^${mark}\\n]+)(?<!\\s)${mark}(?![A-Za-z0-9_])`),
].join('|'), 'g');

const decodeEntities = (text: string): string =>
  text.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');

const splitLabel = (token: string): readonly [target: string, label: string | undefined] => {
  const sep = token.indexOf('|');
  return sep === -1 ? [token, undefined] : [token.slice(0, sep), token.slice(sep + 1)];
};

/** User IDs mentioned in raw mrkdwn, so callers can resolve display names before parsing. */
export const collectMentionedUserIds = (text: string): string[] =>
  [...new Set([...text.matchAll(MENTION_RE)].map(match => match[1]!))];

const parseToken = (
  token: string,
  mentionNames: ReadonlyMap<string, string>,
): RichTextNode => {
  const [target, label] = splitLabel(token);
  if (target.startsWith('@')) {
    const userId = target.slice(1);
    const name = label ? decodeEntities(label) : (mentionNames.get(userId) ?? userId);
    return {
      type: 'link',
      href: `slack://user?id=${userId}`,
      children: [{ type: 'text', text: `@${name.replace(/^@/, '')}` }],
    };
  }
  if (target.startsWith('#'))
    return { type: 'text', text: label ? `#${decodeEntities(label)}` : target };
  if (target.startsWith('!')) {
    if (target.startsWith('!date^')) return { type: 'text', text: decodeEntities(label ?? target) };
    const name = label ? decodeEntities(label) : target.slice(1);
    return { type: 'text', text: `@${name.replace(/^@/, '')}` };
  }
  if (/^[a-z][a-z0-9+.-]*:/i.test(target)) {
    return {
      type: 'link',
      href: decodeEntities(target),
      children: label ? parseMrkdwn(label, mentionNames) : [{ type: 'text', text: decodeEntities(target) }],
    };
  }
  return { type: 'text', text: decodeEntities(`<${token}>`) };
};

// Slack still tokenizes links inside code spans; show the visible text only.
const decodeCode = (text: string): string =>
  decodeEntities(text.replace(/<([^<>\n]+)>/g, (_match, token: string) => {
    const [target, label] = splitLabel(token);
    return label ?? target;
  }));

/** Parses Slack mrkdwn into platform-neutral rich text; mentions become `slack://user?id=` links. */
export const parseMrkdwn = (
  text: string,
  mentionNames: ReadonlyMap<string, string> = new Map(),
): RichTextNode[] => {
  const nodes: RichTextNode[] = [];
  let cursor = 0;
  for (const match of text.matchAll(MRKDWN_RE)) {
    if (match.index > cursor)
      appendRichTextNodes(nodes, [{ type: 'text', text: decodeEntities(text.slice(cursor, match.index)) }]);
    cursor = match.index + match[0].length;

    const [, pre, code, token, bold, italic, strike] = match;
    if (pre !== undefined)
      nodes.push({ type: 'pre', text: decodeCode(pre).replace(/^\n|\n$/g, '') });
    else if (code !== undefined)
      nodes.push({ type: 'code', text: decodeCode(code) });
    else if (token !== undefined)
      appendRichTextNodes(nodes, [parseToken(token, mentionNames)]);
    else if (bold !== undefined)
      nodes.push({ type: 'bold', children: parseMrkdwn(bold, mentionNames) });
    else if (italic !== undefined)
      nodes.push({ type: 'italic', children: parseMrkdwn(italic, mentionNames) });
    else if (strike !== undefined)
      nodes.push({ type: 'strike', children: parseMrkdwn(strike, mentionNames) });
  }
  if (cursor < text.length)
    appendRichTextNodes(nodes, [{ type: 'text', text: decodeEntities(text.slice(cursor)) }]);
  return nodes;
};

export const richTextToPlainText = (nodes: readonly RichTextNode[]): string => {
  let plain = '';
  walkRichText(nodes, node => {
    if ('text' in node) plain += node.text;
  });
  return plain;
};
