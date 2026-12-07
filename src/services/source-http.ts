/** Text transport for the public archives. The bulk archive admits one request per second. */
import { McpError, rateLimited, serviceUnavailable } from '@cyanheads/mcp-ts-core/errors';
import { createPacer, withRetry } from '@cyanheads/mcp-ts-core/utils';

const maxQueueDepth = 32;
const mib = 1024 * 1024;
type SourcePolicy = {
  pacer: ReturnType<typeof createPacer>;
  maxBytes: number;
  mediaType?: string;
};
const sources = new Map<string, SourcePolicy>([
  [
    'https://data.openaustralia.org.au',
    {
      pacer: createPacer({
        name: 'openaustralia',
        minStartGapMs: 1_000,
        maxConcurrent: 1,
        maxQueueDepth,
      }),
      maxBytes: 32 * mib,
    },
  ],
  [
    'https://handbookapi.aph.gov.au',
    {
      pacer: createPacer({ name: 'handbook', maxConcurrent: 2, maxQueueDepth }),
      // The Handbook's full individuals collection is about 7 MB.
      maxBytes: 24 * mib,
      mediaType: 'application/json',
    },
  ],
  [
    'https://raw.githubusercontent.com',
    {
      pacer: createPacer({ name: 'crosswalk', maxConcurrent: 1, maxQueueDepth }),
      maxBytes: 2 * mib,
    },
  ],
]);

/** 304 retains a validated local copy. 404 is interpreted by the source-specific reader. */
export interface SourceResponse {
  headers: Headers;
  status: 200 | 304 | 404;
  text: string;
}

/** Reads a complete UTF-8 body, counting bytes after HTTP decompression. */
export async function readSourceText(response: Response, maxBytes: number): Promise<string> {
  if (!response.body) return '';
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let bytes = 0;
  let text = '';
  try {
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) return text + decoder.decode();
      bytes += chunk.value.byteLength;
      if (bytes > maxBytes) {
        try {
          await reader.cancel();
        } catch {
          // Cancellation can fail if the transport has already closed the stream.
        }
        throw serviceUnavailable('The parliamentary source response exceeded its size limit.', {
          reason: 'upstream_format',
          retryable: false,
        });
      }
      text += decoder.decode(chunk.value, { stream: true });
    }
  } finally {
    reader.releaseLock();
  }
}

/** Read and retry the complete response under the calling operation's cancellation signal. */
export function readSource(
  url: string,
  signal: AbortSignal,
  headers?: ConstructorParameters<typeof Headers>[0],
): Promise<SourceResponse> {
  const address = new URL(url);
  const source = sources.get(address.origin);
  if (!source || address.username || address.password)
    throw new Error('Unexpected parliamentary source origin');
  const requestHeaders = new Headers(headers);
  requestHeaders.set(
    'User-Agent',
    'australia-parliament-mcp-server (+https://github.com/cyanheads/australia-parliament-mcp-server)',
  );
  return withRetry<SourceResponse>(
    ({ signal: attempt }) =>
      source.pacer.run(
        async () => {
          const deadline = AbortSignal.any([attempt, AbortSignal.timeout(30_000)]);
          try {
            const response = await fetch(address, {
              headers: requestHeaders,
              signal: deadline,
              redirect: 'error',
            });
            if (response.status === 200) {
              const mediaType = response.headers
                .get('content-type')
                ?.split(';', 1)[0]
                ?.trim()
                .toLowerCase();
              if (source.mediaType && mediaType !== source.mediaType) {
                try {
                  await response.body?.cancel();
                } catch {
                  // Cancellation can fail if the transport has already closed the stream.
                }
                throw serviceUnavailable(
                  'The parliamentary source returned an unexpected content type.',
                  { reason: 'upstream_unavailable', status: response.status, retryable: true },
                );
              }
              return {
                status: 200 as const,
                headers: response.headers,
                text: await readSourceText(response, source.maxBytes),
              };
            }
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
  ).catch((error: unknown) => {
    if (!(error instanceof McpError) || error.data?.reason !== 'pacer_shed') throw error;
    throw rateLimited(
      'The parliamentary source queue is busy.',
      {
        ...error.data,
        retryable: true,
        recovery: { hint: 'Retry after the waiting source requests have finished.' },
      },
      { cause: error },
    );
  });
}
