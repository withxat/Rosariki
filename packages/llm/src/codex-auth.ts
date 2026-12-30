import { readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const TOKEN_URL = 'https://auth.openai.com/oauth/token';
// Public OAuth client of the Codex CLI, whose login this module reuses:
// https://github.com/openai/codex/blob/main/codex-rs/login/src/auth/manager.rs
const CLIENT_ID = 'app_EMoamEEZ73f0CkXaXp7hrann';
const JWT_AUTH_CLAIM = 'https://api.openai.com/auth';
const REFRESH_BUFFER_MS = 5 * 60_000;

interface CodexAuthFile {
  tokens?: {
    access_token?: string;
    refresh_token?: string;
    account_id?: string;
  };
  last_refresh?: string;
}

export interface CodexCredentials {
  readonly accessToken: string;
  readonly accountId: string;
}

const defaultAuthPath = (): string =>
  join(process.env.CODEX_HOME ?? join(homedir(), '.codex'), 'auth.json');

const decodeJwtPayload = (token: string): Record<string, unknown> => {
  const payload = token.split('.')[1];
  if (!payload) throw new Error('Codex access token is not a JWT; run `codex login` again');
  return JSON.parse(Buffer.from(payload, 'base64url').toString('utf-8')) as Record<string, unknown>;
};

const readAuthFile = (authPath: string): CodexAuthFile & { tokens: { access_token: string; refresh_token: string; account_id?: string } } => {
  let raw: string;
  try {
    raw = readFileSync(authPath, 'utf-8');
  } catch (error) {
    throw new Error(`Cannot read Codex auth at ${authPath}; run \`codex login\` on this machine or set authPath / CODEX_HOME`, { cause: error });
  }
  const file = JSON.parse(raw) as CodexAuthFile;
  const { access_token, refresh_token } = file.tokens ?? {};
  if (!access_token || !refresh_token)
    throw new Error(`Codex auth at ${authPath} has no OAuth tokens; run \`codex login\``);
  return { ...file, tokens: { ...file.tokens, access_token, refresh_token } };
};

const refreshAuthFile = async (authPath: string): Promise<string> => {
  const file = readAuthFile(authPath);
  const response = await fetch(TOKEN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'refresh_token',
      refresh_token: file.tokens.refresh_token,
      client_id: CLIENT_ID,
    }),
  });
  if (!response.ok)
    throw new Error(`Codex token refresh failed (HTTP ${response.status}); run \`codex login\` again if it persists`);
  const refreshed = await response.json() as { access_token?: string; refresh_token?: string };
  if (!refreshed.access_token) throw new Error('Codex token refresh returned no access token');
  // Refresh tokens rotate, so the shared file must be updated or the Codex CLI loses its login.
  const next: CodexAuthFile = {
    ...file,
    tokens: {
      ...file.tokens,
      access_token: refreshed.access_token,
      refresh_token: refreshed.refresh_token ?? file.tokens.refresh_token,
    },
    last_refresh: new Date().toISOString(),
  };
  writeFileSync(authPath, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 });
  return refreshed.access_token;
};

const inflightRefreshes = new Map<string, Promise<string>>();

/** Reads the Codex CLI login, refreshing it once per file when the access token is about to expire. */
export const resolveCodexCredentials = async (authPath = defaultAuthPath()): Promise<CodexCredentials> => {
  const { tokens } = readAuthFile(authPath);
  let accessToken = tokens.access_token;
  const expiresAtSec = decodeJwtPayload(accessToken).exp;
  if (typeof expiresAtSec !== 'number' || Date.now() >= expiresAtSec * 1000 - REFRESH_BUFFER_MS) {
    const refresh = inflightRefreshes.get(authPath)
      ?? refreshAuthFile(authPath).finally(() => { inflightRefreshes.delete(authPath); });
    inflightRefreshes.set(authPath, refresh);
    accessToken = await refresh;
  }

  const claim = decodeJwtPayload(accessToken)[JWT_AUTH_CLAIM] as { chatgpt_account_id?: string } | undefined;
  const accountId = tokens.account_id ?? claim?.chatgpt_account_id;
  if (!accountId) throw new Error(`Codex auth at ${authPath} has no ChatGPT account ID; run \`codex login\` again`);
  return { accessToken, accountId };
};
