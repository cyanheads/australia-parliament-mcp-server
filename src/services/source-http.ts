/** Text transport for the public archives. The bulk archive admits one request per second. */
import { McpError, rateLimited, serviceUnavailable } from '@cyanheads/mcp-ts-core/errors';
import { createPacer, withRetry } from '@cyanheads/mcp-ts-core/utils';

const sources = new Map([
  [
    'https://data.openaustralia.org.au',
    createPacer({ name: 'openaustralia', minStartGapMs: 1_000, maxConcurrent: 1 }),
  ],
  ['https://handbookapi.aph.gov.au', createPacer({ name: 'handbook', maxConcurrent: 2 })],
  ['https://raw.githubusercontent.com', createPacer({ name: 'crosswalk', maxConcurrent: 1 })],
]);

/** 304 retains a validated local copy. 404 is interpreted by the source-specific reader. */
export interface SourceResponse {
  headers: Headers;
  status: 200 | 304 | 404;
  text: string;
}

/** Read and retry the complete response under the calling operation's cancellation signal. */
export function readSource(
  url: string,
  signal: AbortSignal,
  headers?: ConstructorParameters<typeof Headers>[0],
): Promise<SourceResponse> {
  const address = new URL(url);
  const pacer = sources.get(address.origin);
  if (!pacer || address.username || address.password)
    throw new Error('Unexpected parliamentary source origin');
  const requestHeaders = new Headers(headers);
  requestHeaders.set(
    'User-Agent',
    'australia-parliament-mcp-server (+https://github.com/cyanheads/australia-parliament-mcp-server)',
  );
  return withRetry(
    ({ signal: attempt }) =>
      pacer.run(
        async () => {
          const deadline = AbortSignal.any([attempt, AbortSignal.timeout(30_000)]);
          try {
            const response = await fetch(address, {
              headers: requestHeaders,
              signal: deadline,
              redirect: 'error',
            });
            if (response.status === 200)
              return {
                status: 200 as const,
                headers: response.headers,
                text: await response.text(),
              };
            await response.body?.cancel();
            if (response.status === 304 || response.status === 404)
              return { status: response.status, headers: response.headers, text: '' };
            const data = { reason: 'upstream_unavailable', status: response.status };
            if (response.status === 429)
              throw rateLimited('The parliamentary source has temporarily limited requests.', {
                ...data,
                retryAfter: response.headers.get('Retry-After'),
              });
            throw serviceUnavailable('The parliamentary source could not serve this request.', {
              ...data,
              retryable: [408, 500, 502, 503, 504].includes(response.status),
            });
          } catch (error) {
            attempt.throwIfAborted();
            if (error instanceof McpError) throw error;
            if (!(error instanceof TypeError) && !deadline.aborted) throw error;
            throw serviceUnavailable(
              'The parliamentary source connection failed.',
              { reason: 'upstream_unavailable', retryable: true },
              { cause: error },
            );
          }
        },
        { signal: attempt },
      ),
    {
      operation: 'Read public parliamentary source',
      signal,
      maxRetries: 2,
      deadlineMs: 60_000,
      maxDelayMs: 8_000,
    },
  );
}
