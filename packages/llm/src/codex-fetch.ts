import type { Response as OpenAiResponse, ResponseOutputItem, ResponseStreamEvent } from 'openai/resources/responses/responses';

import { resolveCodexCredentials } from './codex-auth';

export const DEFAULT_CODEX_BASE_URL = 'https://chatgpt.com/backend-api/codex';

const jsonResponse = (status: number, body: unknown): Response =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

const errorResponse = (code: string | null | undefined, message: string): Response => {
  const status = code && /rate_limit|usage_limit/.test(code)
    ? 429
    : code && /context_length|invalid/.test(code) ? 400 : 502;
  return jsonResponse(status, { error: { message, ...(code ? { code } : {}) } });
};

const parseEvents = (sse: string): ResponseStreamEvent[] =>
  sse.split(/\r?\n\r?\n/).flatMap(block => {
    const data = block.split(/\r?\n/)
      .filter(line => line.startsWith('data:'))
      .map(line => line.slice('data:'.length).trim())
      .join('\n');
    return data && data !== '[DONE]' ? [JSON.parse(data) as ResponseStreamEvent] : [];
  });

/** Collapses a Responses event stream into the JSON response a non-streaming call would return. */
const aggregateStream = (sse: string): Response => {
  const items: ResponseOutputItem[] = [];
  for (const event of parseEvents(sse)) {
    switch (event.type) {
    case 'response.output_item.done':
      items[event.output_index] = event.item;
      break;
    case 'error':
      return errorResponse(event.code, event.message);
    case 'response.failed':
      return errorResponse(event.response.error?.code, event.response.error?.message ?? 'Codex response failed');
    case 'response.completed':
    case 'response.incomplete': {
      // The Codex backend may leave `output` empty here because the items were already streamed.
      const response: OpenAiResponse = event.response;
      const output = response.output?.length > 0 ? response.output : items.filter(Boolean);
      return jsonResponse(200, { ...response, output });
    }
    }
  }
  return errorResponse(undefined, 'Codex stream ended before the response completed');
};

/**
 * Adapts the SDK's non-streaming Responses calls to the ChatGPT Codex backend,
 * which authenticates with the Codex CLI login, only streams, and never stores.
 */
export const createCodexFetch = (inner: typeof fetch, authPath?: string): typeof fetch =>
  async (input, init) => {
    let credentials;
    try {
      credentials = await resolveCodexCredentials(authPath);
    } catch (error) {
      // An error thrown inside the SDK's fetch would be retried as a connection failure.
      return jsonResponse(401, { error: { message: error instanceof Error ? error.message : String(error) } });
    }

    const request = JSON.parse(init?.body as string) as Record<string, unknown>;
    const headers = new Headers(init?.headers);
    headers.set('accept', 'text/event-stream');
    headers.set('authorization', `Bearer ${credentials.accessToken}`);
    headers.set('chatgpt-account-id', credentials.accountId);
    headers.set('openai-beta', 'responses=experimental');
    headers.set('originator', 'cahciua');
    headers.delete('content-length');
    if (typeof request.prompt_cache_key === 'string') headers.set('session_id', request.prompt_cache_key);

    const response = await inner(input, {
      ...init,
      headers,
      body: JSON.stringify({
        ...request,
        store: false,
        stream: true,
        include: ['reasoning.encrypted_content'],
        parallel_tool_calls: true,
        tool_choice: 'auto',
        text: { verbosity: 'low' },
      }),
    });
    return response.ok ? aggregateStream(await response.text()) : response;
  };
