/** Admission and cancellation at the public source HTTP boundary with an in-memory transport. */
import { afterEach, expect, it, vi } from 'vitest';
import { readSource, readSourceText } from '@/services/source-http.js';

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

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

it('retries non-JSON 200 Handbook responses, cancels their bodies, and succeeds on parameterized JSON', async () => {
  vi.useFakeTimers();
  const cancels: ReturnType<typeof vi.fn>[] = [];
  let calls = 0;
  const fetchMock = vi.fn(async () => {
    const attempt = calls++;
    if (attempt < 2) {
      const cancel = vi.fn();
      cancels.push(cancel);
      return new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new TextEncoder().encode('<!DOCTYPE html><html>Maintenance</html>'));
            controller.close();
          },
          cancel,
        }),
        {
          status: 200,
          headers: {
            'content-type': attempt === 0 ? 'text/html; charset=utf-8' : 'text/plain',
          },
        },
      );
    }
    return new Response('{"value":[]}', {
      status: 200,
      headers: { 'content-type': 'application/json; odata.metadata=minimal' },
    });
  });
  vi.stubGlobal('fetch', fetchMock);

  const settled = readSource(
    'https://handbookapi.aph.gov.au/api/individuals',
    new AbortController().signal,
  ).then(
    (value) => ({ ok: true as const, value }),
    (error: unknown) => ({ ok: false as const, error }),
  );
  await vi.advanceTimersByTimeAsync(15_000);
  const outcome = await settled;
  if (!outcome.ok) throw outcome.error;

  expect(outcome.value).toMatchObject({ status: 200, text: '{"value":[]}' });
  expect(fetchMock).toHaveBeenCalledTimes(3);
  expect(cancels[0]).toHaveBeenCalledOnce();
  expect(cancels[1]).toHaveBeenCalledOnce();
});

it.each([
  ['text/html; charset=utf-8', { 'content-type': 'text/html; charset=utf-8' }],
  ['text/plain', { 'content-type': 'text/plain' }],
  ['missing content-type', {}],
] as const)(
  'fails retryable upstream_unavailable after retrying persistent %s Handbook 200 responses',
  async (_label, headers) => {
    vi.useFakeTimers();
    const cancels: ReturnType<typeof vi.fn>[] = [];
    const fetchMock = vi.fn(async () => {
      const cancel = vi.fn();
      cancels.push(cancel);
      return new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new TextEncoder().encode('<html>Starting up</html>'));
            controller.close();
          },
          cancel,
        }),
        { status: 200, headers },
      );
    });
    vi.stubGlobal('fetch', fetchMock);

    const pending = readSource(
      'https://handbookapi.aph.gov.au/api/parliaments',
      new AbortController().signal,
    );
    const settled = pending.then(
      () => {
        throw new Error('Expected non-JSON Handbook response to fail');
      },
      (error: unknown) => error,
    );
    await vi.advanceTimersByTimeAsync(15_000);
    const error = await settled;

    expect(error).toMatchObject({
      data: { reason: 'upstream_unavailable', retryable: true },
    });
    expect(fetchMock).toHaveBeenCalledTimes(3);
    for (const cancel of cancels) expect(cancel).toHaveBeenCalledOnce();
  },
);

it('accepts uppercase/parameterized JSON on Handbook and leaves OpenAustralia and crosswalk media types unaffected', async () => {
  vi.useFakeTimers();
  const fetchMock = vi.fn(async (input: URL | string) => {
    const url = String(input);
    if (url.startsWith('https://handbookapi.aph.gov.au/')) {
      return new Response('[{"Name":"individuals","DateEnd":"2026-12-07T02:00:00Z"}]', {
        status: 200,
        headers: { 'content-type': 'APPLICATION/JSON; charset=utf-8' },
      });
    }
    if (url.startsWith('https://data.openaustralia.org.au/scrapedxml/')) {
      return new Response('<html>listing</html>', {
        status: 200,
        headers: { 'content-type': 'text/html;charset=UTF-8' },
      });
    }
    if (url.startsWith('https://data.openaustralia.org.au/members/')) {
      return new Response('<people/>', {
        status: 200,
        headers: { 'content-type': 'application/xml' },
      });
    }
    return new Response('person count,aph id\n1,A1\n', {
      status: 200,
      headers: { 'content-type': 'text/plain; charset=utf-8' },
    });
  });
  vi.stubGlobal('fetch', fetchMock);
  const signal = new AbortController().signal;

  const all = Promise.all([
    readSource('https://handbookapi.aph.gov.au/api/endpointservice', signal),
    readSource('https://data.openaustralia.org.au/scrapedxml/representatives_debates/', signal),
    readSource('https://data.openaustralia.org.au/members/people.xml', signal),
    readSource(
      'https://raw.githubusercontent.com/openaustralia/openaustralia-parser/master/data/people.csv',
      signal,
    ),
  ]);
  await vi.advanceTimersByTimeAsync(5_000);
  const [endpoint, listing, people, csv] = await all;

  expect(endpoint).toMatchObject({ status: 200 });
  expect(listing).toMatchObject({ status: 200, text: '<html>listing</html>' });
  expect(people).toMatchObject({ status: 200, text: '<people/>' });
  expect(csv).toMatchObject({ status: 200, text: 'person count,aph id\n1,A1\n' });
  expect(fetchMock).toHaveBeenCalledTimes(4);
});
