import { describe, expect, it } from 'vitest';
import { API_RETRY_STALL_ATTEMPT, formatApiRetryStatus } from '../../src/apiRetryFormat';

describe('formatApiRetryStatus', () => {
  it('keeps transient retries (<4) non-stalled', () => {
    expect(formatApiRetryStatus({ attempt: 1, maxRetries: 10, error: 'unknown' })).toEqual({
      text: 'Retrying (1/10)…',
      stalled: false,
    });
    expect(formatApiRetryStatus({ attempt: 3, maxRetries: 10, error: 'server_error', errorStatus: 503 })).toEqual({
      text: 'Retrying (3/10)…',
      stalled: false,
    });
  });

  it('surfaces a visible Stalled: API retry N/M warning at attempt >= 4 with cause/status', () => {
    const unknown = formatApiRetryStatus({
      attempt: API_RETRY_STALL_ATTEMPT,
      maxRetries: 10,
      error: 'unknown',
      errorStatus: null,
      retryDelayMs: 4200,
    });
    expect(unknown).toEqual({
      text: 'Stalled: API retry 4/10 (unknown)',
      stalled: true,
      variant: 'warning',
    });

    const http503 = formatApiRetryStatus({
      attempt: 6,
      maxRetries: 10,
      error: 'server_error',
      errorStatus: 503,
      retryDelayMs: 12000,
    });
    expect(http503).toEqual({
      text: 'Stalled: API retry 6/10 (503 server_error)',
      stalled: true,
      variant: 'warning',
    });
  });
});
