import autocorrect from 'autocorrect-node';
import { slackifyMarkdown } from 'slackify-markdown';

const SPOILER_RE = /\|\|([^|\n]+)\|\|/g;
const SLACK_TOKEN_RE = /<[@#!][^<>\n]+>|:[\p{L}\p{N}_+'-]+:/gu;
// GFM autolinks end only at whitespace, so CJK punctuation and the text after it would join the URL.
const URL_BEFORE_CJK_PUNCTUATION_RE = /(?<!\]\(|[<`])https?:\/\/[^\s<>`，。、；：！？（）【】「」『』《》“”‘’…]+(?=[，。、；：！？（）【】「」『』《》“”‘’…])/g;
// Private-use delimiters survive both AutoCorrect and slackify untouched.
const PLACEHOLDER_RE = /\uE000(\d+)\uE001/g;

/**
 * Converts model Markdown into Slack mrkdwn, applying CJK/Latin spacing first.
 * Slack control tokens (`<@U…>`, `<#C…|name>`, `<!here>`) and `:emoji:` names are
 * lifted out during conversion: slackify escapes tokens that contain a `|label`,
 * and CJK spacing would break names such as `:猫mao:`.
 */
export const markdownToMrkdwn = (text: string): string => {
  if (text.length === 0) return text;
  const tokens: string[] = [];
  const lifted = text.replace(SLACK_TOKEN_RE, token => `\uE000${tokens.push(token) - 1}\uE001`);
  // Slack has no spoiler markup.
  const markdown = autocorrect.formatFor(
    lifted.replace(SPOILER_RE, '_$1_').replace(URL_BEFORE_CJK_PUNCTUATION_RE, '<$&>'),
    'md',
  );
  return slackifyMarkdown(markdown)
    .replace(/\n+$/, '')
    .replace(PLACEHOLDER_RE, (match, index: string) => tokens[Number(index)] ?? match);
};
