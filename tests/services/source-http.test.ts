/** Admission and cancellation at the public source HTTP boundary with an in-memory transport. */
import { afterEach, expect, it, vi } from 'vitest';
import { readSource, readSourceText } from '@/services/source-http.js';

afterEach(() => vi.unstubAllGlobals());

it('reads complete UTF-8 text at the decoded byte limit across chunks', async () => {
  const response = new Response(
    new ReadableStream<Uint8Array>({
      start(controller) {
        const bytes = new TextEncoder().encode('aé');
        controller.enqueue(bytes.subarray(0, 2));
        controller.enqueue(bytes.subarray(2));
        controller.close();
      },
    }),
  );
  await expect(readSourceText(response, 3)).resolves.toBe('aé');
  await expect(readSourceText(new Response(null), 3)).resolves.toBe('');
});

it('cancels an over-budget decoded stream and returns a typed format error', async () => {
  const cancel = vi.fn();
  const response = new Response(
    new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('ab'));
        controller.enqueue(new TextEncoder().encode('é'));
      },
      cancel,
    }),
    { headers: { 'Content-Length': '2' } },
  );
  await expect(readSourceText(response, 3)).rejects.toMatchObject({
    data: { reason: 'upstream_format', retryable: false },
  });
  expect(cancel).toHaveBeenCalledOnce();
  expect(response.body?.locked).toBe(false);
});

it('returns retry guidance when the shared archive queue cannot admit another read', async () => {
  const controller = new AbortController();
  const firstStarted = Promise.withResolvers<void>();
  const fetchMock = vi.fn(async (_url: URL, init: RequestInit) => {
    firstStarted.resolve();
    return new Promise<Response>((_resolve, reject) => {
      init.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true });
    });
  });
  vi.stubGlobal('fetch', fetchMock);
  const url = 'https://data.openaustralia.org.au/members/people.xml';
  const first = readSource(url, controller.signal);
  const firstSettled = Promise.allSettled([first]);
  await firstStarted.promise;
  const pending = Array.from({ length: 32 }, () => readSource(url, controller.signal));
  const settled = Promise.allSettled(pending);
  const extra = readSource(url, controller.signal);
  // A turn of the in-memory queue is sufficient to distinguish admission from backpressure.
  const result = await Promise.race([
    extra.then(
      () => null,
      (error) => error,
    ),
    new Promise((resolve) => setImmediate(() => resolve('queued'))),
  ]);
  controller.abort();
  await Promise.all([firstSettled, settled, extra.catch(() => undefined)]);
  expect(result).toMatchObject({
    data: {
      reason: 'pacer_shed',
      retryable: true,
      recovery: { hint: expect.stringContaining('Retry') },
    },
  });
  expect(fetchMock).toHaveBeenCalledTimes(1);
});
