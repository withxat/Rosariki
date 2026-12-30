import autocorrect from 'autocorrect-node';
import { slackifyMarkdown } from 'slackify-markdown';

const SPOILER_RE = /\|\|([^|\n]+)\|\|/g;
const SLACK_TOKEN_RE = /<[@#!][^<>\n]+>/g;
// Private-use delimiters survive both AutoCorrect and slackify untouched.
const PLACEHOLDER_RE = /\uE000(\d+)\uE001/g;

/**
 * Converts model Markdown into Slack mrkdwn, applying CJK/Latin spacing first.
 * Slack control tokens (`<@U…>`, `<#C…|name>`, `<!here>`) are lifted out during
 * conversion because slackify escapes tokens that contain a `|label`.
 */
export const markdownToMrkdwn = (text: string): string => {
  if (text.length === 0) return text;
  const tokens: string[] = [];
  const lifted = text.replace(SLACK_TOKEN_RE, token => `\uE000${tokens.push(token) - 1}\uE001`);
  // Slack has no spoiler markup.
  const markdown = autocorrect.formatFor(lifted.replace(SPOILER_RE, '_$1_'), 'md');
  return slackifyMarkdown(markdown)
    .replace(/\n+$/, '')
    .replace(PLACEHOLDER_RE, (match, index: string) => tokens[Number(index)] ?? match);
};
