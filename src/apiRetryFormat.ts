export interface ApiRetryMeta {
  errorStatus?: number | null;
  retryDelayMs?: number;
}

export interface ApiRetryStatusDisplay {
  text: string;
  stalled: boolean;
  variant?: 'warning';
}

/** Attempt threshold at which an API retry loop is surfaced as stalled (no auto-abort). */
export const API_RETRY_STALL_ATTEMPT = 4;

/**
 * Formats an `api_retry` event for the thread status card.
 * Attempts 1-3 keep the normal "Retrying (N/M)…" copy; attempt >= 4 surfaces a
 * visible "Stalled: API retry N/M" warning with the error cause/status when known.
 */
export function formatApiRetryStatus(event: {
  attempt: number;
  maxRetries: number;
  error: string;
  errorStatus?: number | null;
  retryDelayMs?: number;
}): ApiRetryStatusDisplay {
  const ratio = event.maxRetries > 0 ? `${event.attempt}/${event.maxRetries}` : `${event.attempt}`;
  if (event.attempt >= API_RETRY_STALL_ATTEMPT) {
    const parts: string[] = [];
    if (typeof event.errorStatus === 'number') parts.push(String(event.errorStatus));
    if (event.error) parts.push(event.error);
    const cause = parts.length > 0 ? ` (${parts.join(' ')})` : '';
    return {
      text: `Stalled: API retry ${ratio}${cause}`,
      stalled: true,
      variant: 'warning',
    };
  }
  return {
    text: `Retrying (${ratio})…`,
    stalled: false,
  };
}
