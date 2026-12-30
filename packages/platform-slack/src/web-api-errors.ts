/** Slack Web API error code (such as `message_not_found`) carried by a rejected call, if any. */
export const getSlackErrorCode = (error: unknown): string | undefined => {
  if (!(error instanceof Error) || !('data' in error)) return undefined;
  const data = error.data;
  return typeof data === 'object' && data !== null && 'error' in data && typeof data.error === 'string'
    ? data.error
    : undefined;
};
