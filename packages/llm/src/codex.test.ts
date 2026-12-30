import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { IncomingHttpHeaders } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { plainPrompt } from '@cahciua/contracts';
import { createLogg } from '@guiiai/logg';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { callLlm, createLlmConversation } from './index';
import type { OpenAiCodexResponsesEndpoint } from './types';

const logger = createLogg('codex-test');
const HOUR_SEC = 3600;

const makeJwt = (label: string, expiresInSec: number): string => {
  const encode = (value: unknown): string => Buffer.from(JSON.stringify(value)).toString('base64url');
  return [
    encode({ alg: 'none' }),
    encode({
      label,
      exp: Math.floor(Date.now() / 1000) + expiresInSec,
      'https://api.openai.com/auth': { chatgpt_account_id: 'acct-from-claim' },
    }),
    'sig',
  ].join('.');
};

const sse = (events: ReadonlyArray<Record<string, unknown>>): string =>
  events.map(event => `event: ${event.type as string}\ndata: ${JSON.stringify(event)}\n\n`).join('');

const messageItem = (text: string) => ({
  type: 'message',
  id: `msg_${text}`,
  role: 'assistant',
  status: 'completed',
  content: [{ type: 'output_text', text, annotations: [] }],
});

/** Completed event as the Codex backend sends it: usage present, `output` left empty. */
const completed = (id: string) => ({
  type: 'response.completed',
  response: {
    id,
    object: 'response',
    status: 'completed',
    output: [],
    usage: { input_tokens: 120, output_tokens: 20, input_tokens_details: { cached_tokens: 50 }, total_tokens: 140 },
  },
});

describe('openai-codex-responses', () => {
  let directory: string;
  let authPath: string;
  let endpoint: OpenAiCodexResponsesEndpoint;
  let requests: Array<{ url: string; headers: IncomingHttpHeaders; body: Record<string, unknown> }>;
  let replies: Array<{ status?: number; body: string }>;
  let closeServer: () => void;

  const writeAuth = (accessToken: string, accountId?: string): void => writeFileSync(authPath, JSON.stringify({
    OPENAI_API_KEY: null,
    tokens: {
      id_token: 'id-1',
      access_token: accessToken,
      refresh_token: 'refresh-1',
      ...(accountId ? { account_id: accountId } : {}),
    },
  }));

  const call = (text = 'hi') => callLlm({
    endpoint,
    system: 'sys',
    prompt: plainPrompt([{ kind: 'text', text }]),
    logger,
    label: 'probe',
  });

  beforeEach(async () => {
    directory = mkdtempSync(join(tmpdir(), 'codex-'));
    authPath = join(directory, 'auth.json');
    requests = [];
    replies = [];
    const server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (chunk: Buffer) => chunks.push(chunk));
      req.on('end', () => {
        requests.push({
          url: req.url ?? '',
          headers: req.headers,
          body: JSON.parse(Buffer.concat(chunks).toString()) as Record<string, unknown>,
        });
        const reply = replies.shift()!;
        res.writeHead(reply.status ?? 200, { 'content-type': reply.status ? 'application/json' : 'text/event-stream' });
        res.end(reply.body);
      });
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    closeServer = () => { server.close(); server.closeAllConnections(); };
    endpoint = {
      apiFormat: 'openai-codex-responses',
      model: 'gpt-codex-test',
      apiBaseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}/codex`,
      authPath,
    };
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    closeServer();
    rmSync(directory, { recursive: true, force: true });
  });

  it('sends the CLI login and rebuilds output from streamed items, replaying full history without storage', async () => {
    const token = makeJwt('valid', HOUR_SEC);
    writeAuth(token, 'acct-from-file');
    replies.push(
      {
        body: sse([
          // Items may finish out of order; `output_index` decides their position.
          {
            type: 'response.output_item.done',
            output_index: 1,
            item: { type: 'function_call', id: 'fc_1', call_id: 'call_1', name: 'send_message', arguments: '{"text":"你好"}' },
          },
          { type: 'response.output_item.done', output_index: 0, item: messageItem('first') },
          completed('resp_1'),
        ]),
      },
      { body: sse([{ type: 'response.output_item.done', output_index: 0, item: messageItem('second') }, completed('resp_2')]) },
    );

    const conversation = createLlmConversation({ endpoint, system: 'sys', logger, promptCacheKey: 'chat:C1' });
    const step1 = await conversation.step({ userPrompt: plainPrompt([{ kind: 'text', text: 'hi' }]), label: 'primary' });
    expect(step1.text).toBe('first');
    expect(step1.toolCalls).toMatchObject([{ callId: 'call_1', name: 'send_message', args: '{"text":"你好"}' }]);
    expect(step1.usage).toMatchObject({ inputTokens: 120, outputTokens: 20, cacheReadTokens: 50 });

    expect(requests[0]!.url).toBe('/codex/responses');
    expect(requests[0]!.headers).toMatchObject({
      authorization: `Bearer ${token}`,
      'chatgpt-account-id': 'acct-from-file',
      session_id: 'chat:C1',
    });
    expect(requests[0]!.body).toMatchObject({ stream: true, store: false, instructions: 'sys' });

    await conversation.recordToolResults([{ callId: 'call_1', content: [{ kind: 'text', text: 'ok' }] }]);
    const step2 = await conversation.step({ label: 'primary' });
    expect(step2.text).toBe('second');
    expect(requests[1]!.body.previous_response_id).toBeUndefined();
    expect((requests[1]!.body.input as Array<{ type: string }>).map(item => item.type))
      .toEqual(['message', 'message', 'function_call', 'function_call_output']);
  });

  it('refreshes an expiring login once for concurrent calls and keeps the rotated token in the CLI file', async () => {
    writeAuth(makeJwt('old', 60));
    const fresh = makeJwt('fresh', HOUR_SEC);
    const refresh = vi.fn(async (_url: string, _init: RequestInit) =>
      Response.json({ access_token: fresh, refresh_token: 'refresh-2' }));
    vi.stubGlobal('fetch', refresh);
    const body = sse([{ type: 'response.output_item.done', output_index: 0, item: messageItem('ok') }, completed('r')]);
    replies.push({ body }, { body });

    await Promise.all([call('a'), call('b')]);

    expect(refresh).toHaveBeenCalledTimes(1);
    expect(String(refresh.mock.calls[0]![1].body)).toContain('refresh_token=refresh-1');
    expect(requests.map(request => request.headers.authorization)).toEqual([`Bearer ${fresh}`, `Bearer ${fresh}`]);
    expect(requests[0]!.headers['chatgpt-account-id']).toBe('acct-from-claim');
    expect(JSON.parse(readFileSync(authPath, 'utf-8'))).toMatchObject({
      OPENAI_API_KEY: null,
      tokens: { id_token: 'id-1', access_token: fresh, refresh_token: 'refresh-2' },
    });
  });

  it('reports usage limits as retryable and a missing login or truncated stream as errors', async () => {
    writeAuth(makeJwt('valid', HOUR_SEC));
    replies.push(
      { body: sse([{ type: 'response.failed', response: { error: { code: 'rate_limit_exceeded', message: 'slow down' } } }]) },
      { status: 429, body: JSON.stringify({ error: { message: 'usage limit reached' } }) },
      { body: sse([{ type: 'response.output_item.done', output_index: 0, item: messageItem('partial') }]) },
    );
    await expect(call()).rejects.toMatchObject({ status: 429, retryable: true });
    await expect(call()).rejects.toMatchObject({ status: 429, retryable: true });
    await expect(call()).rejects.toMatchObject({ status: 502, retryable: true });

    rmSync(authPath);
    await expect(call()).rejects.toMatchObject({ status: 401, retryable: false, message: expect.stringContaining('codex login') });
    expect(requests).toHaveLength(3);
  });
});
