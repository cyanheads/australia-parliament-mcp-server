/** @fileoverview Integration coverage for the daily member snapshot and its persistent cache. */
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { logger } from '@cyanheads/mcp-ts-core/utils';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { memberDataSchema } from '@/services/members/member-types.js';
import { MembersService } from '@/services/members/members-service.js';
import {
  createParliamentSources,
  handbookUrl,
  parliamentFetch,
} from '../fixtures/parliament-sources.js';

let networkNow = Date.now();

describe('member snapshot', () => {
  let directory: string;
  let cache: string;
  let routes: ReturnType<typeof createParliamentSources>;
  const request = () => new AbortController().signal;

  function stubFetch() {
    const dispatch = parliamentFetch(routes);
    // Let the real pacer progress independently of the cache's fixed wall clock.
    const fetch = vi.fn(async (...args: Parameters<typeof dispatch>) => {
      try {
        return await dispatch(...args);
      } finally {
        networkNow += 1000;
      }
    });
    vi.stubGlobal('fetch', fetch);
    return fetch;
  }

  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), 'auparl-member-snapshot-'));
    cache = join(directory, 'members.json');
    routes = createParliamentSources();
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.spyOn(Date, 'now').mockImplementation(() => networkNow);
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    vi.useRealTimers();
    vi.unstubAllGlobals();
    await rm(directory, { recursive: true, force: true });
  });

  it.each(['2026-07-02', '2026-12-02'])(
    'refreshes the persisted member snapshot at 03:00 UTC on %s',
    async (date) => {
      const fetch = stubFetch();
      vi.setSystemTime(new Date(`${date}T02:07:00Z`));
      routes.set(`${handbookUrl}endpointservice`, () =>
        Response.json([{ Name: 'individuals', DateEnd: `${date}T02:06:00Z` }]),
      );
      await new MembersService(cache).snapshot(request());
      fetch.mockClear();
      const service = new MembersService(cache);

      vi.setSystemTime(new Date(`${date}T02:59:59.999Z`));
      const early = await service.snapshot(request());
      expect(early.upstream_refresh).toEqual([
        { entity: 'individuals', refreshed_at: `${date}T02:06:00Z` },
      ]);
      expect(fetch).not.toHaveBeenCalled();

      vi.setSystemTime(new Date(`${date}T03:00:00Z`));
      const refreshed = await service.snapshot(request());
      expect(refreshed.fetched_at).toBe(`${date}T03:00:00.000Z`);
      expect(fetch).toHaveBeenCalledTimes(routes.size);
      await expect(service.snapshot(request())).resolves.toBe(refreshed);
      await expect(new MembersService(cache).snapshot(request())).resolves.toMatchObject({
        fetched_at: `${date}T03:00:00.000Z`,
      });
      expect(fetch).toHaveBeenCalledTimes(routes.size);
    },
  );

  it('joins both OData pages and seat histories once for simultaneous callers, then reuses the disk cache', async () => {
    const fetch = stubFetch();
    const service = new MembersService(cache);
    const cancelled = new AbortController();
    const first = service.snapshot(cancelled.signal);
    const second = service.snapshot(request());
    cancelled.abort();
    await expect(first).rejects.toMatchObject({ name: 'AbortError' });
    const snapshot = await second;
    expect(fetch).toHaveBeenCalledTimes(routes.size);
    expect(fetch.mock.calls.map(([url]) => String(url))).toContain(
      `${handbookUrl}individuals?page=2`,
    );
    expect(snapshot.upstream_refresh).toEqual([
      { entity: 'individuals', refreshed_at: '2026-11-26T02:06:00Z' },
    ]);
    expect(snapshot.history('a1')).toMatchObject({
      name: 'Ada McKay',
      houses: ['representatives', 'senate'],
      middle_names: null,
      service: [
        {
          house: 'representatives',
          electorate: 'Bay',
          state: 'New South Wales',
          parliaments: [47],
        },
        { house: 'senate', electorate: null, state: 'Queensland', parliaments: [46] },
      ],
      ministries: [{ role: 'Minister', ministry_id: 3, portfolio: 'Education' }],
      shadow_ministries: [{ role: 'Shadow Minister', ministry_id: 5, portfolio: 'Health' }],
    });
    expect(snapshot.history('uk.org.publicwhip/lord/30002')?.phid).toBe('A1');
    expect(snapshot.history('person/10003')).toMatchObject({
      phid: null,
      handbook_available: false,
      state: 'New South Wales',
    });
    expect(snapshot.resolveMember('mckay adie')).toEqual({
      phid: 'A1',
      person_id: 'person/10001',
      term_id: null,
      name: 'Ada McKay',
    });
    expect(() => snapshot.resolveMember('mckay')).toThrow(
      expect.objectContaining({
        data: {
          reason: 'ambiguous_member',
          candidates: [
            { phid: 'A1', person_id: 'person/10001', term_id: null, name: 'Ada McKay' },
            { phid: 'B2', person_id: 'person/10002', term_id: null, name: 'Ben McKay' },
          ],
        },
      }),
    );
    const ada = snapshot.identityForTerm('uk.org.publicwhip/member/20002', 'The Speaker');
    expect(ada).toEqual({
      phid: 'A1',
      person_id: 'person/10001',
      term_id: 'member/20002',
      name: 'The Speaker',
    });
    expect(snapshot.partyAtDate(ada, '2024-01-01')).toEqual({
      party: 'Independent',
      abbreviation: 'IND',
      office_code: 'SPK',
    });
    expect(snapshot.partyAtDate(snapshot.identityForTerm('member/20001'), '2023-12-31')).toEqual({
      party: 'Liberal Party of Australia',
      abbreviation: 'LIB',
      office_code: null,
    });
    expect(snapshot.partyAtDate(snapshot.identityForTerm('member/20003'), '2020-01-01')).toEqual({
      party: 'Liberal Party of Australia',
      abbreviation: 'LIB',
      office_code: null,
    });
    expect(snapshot.serviceAtDate(ada, 'representatives', '2023-12-31')).toBe(false);
    expect(snapshot.serviceAtDate(ada, 'representatives', '2024-01-01')).toBe(true);
    expect(snapshot.serviceAtDate(ada, 'senate', '2024-01-01')).toBe(false);
    const unknown = snapshot.identityForTerm('member/29999', 'Unknown Member');
    expect(unknown).toEqual({
      phid: null,
      person_id: null,
      term_id: 'member/29999',
      name: 'Unknown Member',
    });
    expect(snapshot.serviceAtDate(unknown, 'representatives', '2024-01-01')).toBeNull();
    expect(Object.isFrozen(snapshot.history('A1')?.party_service)).toBe(true);
    await expect(service.snapshot(request())).resolves.toBe(snapshot);
    const restarted = await new MembersService(cache).snapshot(request());
    expect(restarted.history('A1')).toEqual(snapshot.history('A1'));
    expect(fetch).toHaveBeenCalledTimes(routes.size);

    const disk = memberDataSchema.parse(JSON.parse(await readFile(cache, 'utf8')));
    await writeFile(cache, JSON.stringify({ ...disk, refresh_day: '2000-01-01' }));
    routes.set(`${handbookUrl}individuals`, () => new Response(null, { status: 404 }));
    const fallback = await new MembersService(cache).snapshot(request());
    expect(fallback.history('B2')).toMatchObject({ name: 'Ben McKay', handbook_available: true });
    expect(fallback.notices).toEqual([expect.stringContaining('last verified snapshot')]);
    expect(JSON.parse(await readFile(cache, 'utf8'))).toMatchObject({
      refresh_day: '2000-01-01',
      fetched_at: disk.fetched_at,
    });
  }, 10_000);

  it('serves a verified stale snapshot until the failed-refresh backoff expires', async () => {
    const monotonic = vi.spyOn(performance, 'now').mockReturnValue(10);
    const fetch = stubFetch();
    const service = new MembersService(cache);
    vi.setSystemTime(new Date('2026-12-01T04:00:00Z'));
    const fresh = await service.snapshot(request());
    expect(fresh.history('B2')?.name).toBe('Ben McKay');
    const individuals = routes.get(`${handbookUrl}individuals`);
    if (!individuals) throw new Error('Missing fixture route for individuals');
    vi.setSystemTime(new Date('2026-12-02T04:00:00Z'));
    routes.set(`${handbookUrl}individuals`, () => new Response(null, { status: 404 }));
    const stale = await service.snapshot(request());
    expect(stale.notices).toEqual([expect.stringContaining('last verified snapshot')]);
    expect(stale.fetched_at).toBe(fresh.fetched_at);
    fetch.mockClear();
    await expect(service.snapshot(request())).resolves.toBe(stale);
    expect(fetch).not.toHaveBeenCalled();
    await expect(service.snapshot(AbortSignal.abort())).rejects.toMatchObject({
      name: 'AbortError',
    });
    routes.set(`${handbookUrl}individuals`, individuals);
    vi.setSystemTime(new Date('2026-12-02T04:01:00Z'));
    monotonic.mockReturnValue(60_010);
    const recovered = await service.snapshot(request());
    expect(recovered.notices).toEqual([]);
    expect(recovered.fetched_at).toBe('2026-12-02T04:01:00.000Z');
    expect(recovered.history('B2')?.name).toBe('Ben McKay');
  });

  it('refreshes a same-day legacy revision and uses it only as a stale fallback', async () => {
    const fetch = stubFetch();
    vi.setSystemTime(new Date('2026-12-02T04:00:00Z'));
    const monotonic = vi.spyOn(performance, 'now').mockReturnValue(10);
    await new MembersService(cache).snapshot(request());
    const legacy = memberDataSchema.parse(JSON.parse(await readFile(cache, 'utf8')));
    const ben = legacy.members.find((member) => member.phid === 'B2');
    if (!ben) throw new Error('Missing Ben fixture');
    ben.name = 'Legacy Ben';
    const { normalization_revision: _revision, ...payload } = legacy;
    await writeFile(cache, JSON.stringify(payload));
    const url = `${handbookUrl}individuals`;
    const individuals = routes.get(url);
    if (!individuals) throw new Error('Missing individuals fixture');
    routes.set(url, () => new Response(null, { status: 404 }));
    const service = new MembersService(cache);
    const stale = await service.snapshot(request());
    expect(stale.notices).toEqual([expect.stringContaining('last verified snapshot')]);
    expect(stale.history('B2')?.name).toBe('Legacy Ben');
    fetch.mockClear();
    expect(await service.snapshot(request())).toBe(stale);
    expect(fetch).not.toHaveBeenCalled();
    routes.set(url, individuals);
    vi.setSystemTime(new Date('2026-12-02T04:01:00Z'));
    monotonic.mockReturnValue(60_010);
    const rebuilt = await service.snapshot(request());
    expect(rebuilt.notices).toEqual([]);
    expect(rebuilt.history('B2')?.name).toBe('Ben McKay');
    expect(fetch).toHaveBeenCalled();
    fetch.mockClear();
    expect((await new MembersService(cache).snapshot(request())).history('B2')?.name).toBe(
      'Ben McKay',
    );
    expect(fetch).not.toHaveBeenCalled();
  });

  it('rejects an off-origin OData continuation and recovers a corrupt cache on successful retry', async () => {
    await writeFile(cache, '{');
    const individuals = routes.get(`${handbookUrl}individuals`);
    if (!individuals) throw new Error('Missing fixture route for individuals');
    routes.set(`${handbookUrl}individuals`, () =>
      Response.json({ value: [], '@odata.nextLink': 'https://example.invalid/api/individuals' }),
    );
    const fetch = stubFetch();
    const service = new MembersService(cache);
    await expect(service.snapshot(request())).rejects.toMatchObject({
      data: { reason: 'upstream_format', retryable: false },
    });
    expect(fetch.mock.calls.map(([url]) => String(url))).not.toContain(
      'https://example.invalid/api/individuals',
    );
    expect(await readFile(cache, 'utf8')).toBe('{');
    routes.set(`${handbookUrl}individuals`, individuals);
    const recovered = await service.snapshot(request());
    expect(recovered.history('B2')?.name).toBe('Ben McKay');
    expect(recovered.notices).toEqual([]);
    expect(JSON.parse(await readFile(cache, 'utf8'))).toMatchObject({ version: 1 });
  }, 10_000);

  it('retries a transient 200 HTML Handbook response and completes refresh without error logs', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    vi.spyOn(Date, 'now').mockImplementation(() => networkNow);
    const errorLog = vi.spyOn(logger, 'error').mockImplementation(() => {});
    const original = routes.get(`${handbookUrl}individuals`);
    if (!original) throw new Error('Missing fixture route for individuals');
    const started = Promise.withResolvers<void>();
    let attempts = 0;
    routes.set(`${handbookUrl}individuals`, () => {
      attempts++;
      started.resolve();
      if (attempts === 1) {
        return new Response('<!DOCTYPE html><html><body>Starting up</body></html>', {
          status: 200,
          headers: { 'content-type': 'text/html; charset=utf-8' },
        });
      }
      const response = original();
      return new Response(response.body, {
        status: 200,
        headers: { 'content-type': 'application/json; odata.metadata=minimal' },
      });
    });
    stubFetch();

    const settled = new MembersService(cache).snapshot(request()).then(
      (value) => ({ ok: true as const, value }),
      (error: unknown) => ({ ok: false as const, error }),
    );
    await started.promise;
    await vi.advanceTimersByTimeAsync(15_000);
    const outcome = await settled;
    if (!outcome.ok) throw outcome.error;
    const snapshot = outcome.value;

    expect(attempts).toBe(2);
    expect(snapshot.history('A1')?.name).toBe('Ada McKay');
    expect(snapshot.notices).toEqual([]);
    expect(errorLog).not.toHaveBeenCalled();
  });

  it('fails retryable upstream_unavailable and logs once on persistent non-JSON Handbook responses (cold and stale fallback)', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    vi.spyOn(Date, 'now').mockImplementation(() => networkNow);
    const errorLog = vi.spyOn(logger, 'error').mockImplementation(() => {});
    const coldStarted = Promise.withResolvers<void>();
    let attempts = 0;
    routes.set(`${handbookUrl}individuals`, () => {
      attempts++;
      coldStarted.resolve();
      return new Response('<!DOCTYPE html><html><body>Maintenance</body></html>', {
        status: 200,
        headers: { 'content-type': 'text/html; charset=utf-8' },
      });
    });
    stubFetch();

    const coldPending = new MembersService(cache).snapshot(request());
    const coldResult = coldPending.then(
      () => {
        throw new Error('Expected persistent HTML Handbook response to fail');
      },
      (error: unknown) => error,
    );
    await coldStarted.promise;
    await vi.advanceTimersByTimeAsync(15_000);
    expect(await coldResult).toMatchObject({
      data: { reason: 'upstream_unavailable', retryable: true },
    });
    expect(attempts).toBe(3);
    expect(errorLog).toHaveBeenCalledOnce();
    expect(errorLog.mock.calls[0]?.[1]).toMatchObject({
      data: { reason: 'upstream_unavailable', retryable: true },
    });
    expect(errorLog.mock.calls[0]?.[2]).toMatchObject({ operation: 'members-refresh' });

    // Seed a stale disk cache with real timers, then verify stale fallback logs the failure once.
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.spyOn(Date, 'now').mockImplementation(() => networkNow);
    routes = createParliamentSources();
    stubFetch();
    vi.setSystemTime(new Date('2026-12-01T04:00:00Z'));
    await new MembersService(cache).snapshot(request());
    errorLog.mockClear();

    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    vi.spyOn(Date, 'now').mockImplementation(() => networkNow);
    vi.setSystemTime(new Date('2026-12-02T04:00:00Z'));
    const staleStarted = Promise.withResolvers<void>();
    let staleAttempts = 0;
    routes.set(`${handbookUrl}individuals`, () => {
      staleAttempts++;
      staleStarted.resolve();
      return new Response('temporarily unavailable', {
        status: 200,
        headers: { 'content-type': 'text/plain' },
      });
    });
    stubFetch();

    const stalePending = new MembersService(cache).snapshot(request());
    await staleStarted.promise;
    await vi.advanceTimersByTimeAsync(15_000);
    const stale = await stalePending;

    expect(staleAttempts).toBe(3);
    expect(stale.notices).toEqual([expect.stringContaining('last verified snapshot')]);
    expect(errorLog).toHaveBeenCalledOnce();
    expect(errorLog.mock.calls[0]?.[1]).toMatchObject({
      data: { reason: 'upstream_unavailable', retryable: true },
    });
    expect(errorLog.mock.calls[0]?.[2]).toMatchObject({ operation: 'members-refresh' });
  });

  it('keeps invalid JSON and schema failures on 200 application/json as non-retryable upstream_format and skips logging caller aborts', async () => {
    const errorLog = vi.spyOn(logger, 'error').mockImplementation(() => {});
    for (const [label, body] of [
      ['invalid JSON', '{broken'],
      ['schema mismatch', JSON.stringify({ value: [{ PHID: 123 }] })],
    ] as const) {
      errorLog.mockClear();
      let calls = 0;
      routes.set(`${handbookUrl}individuals`, () => {
        calls++;
        return new Response(body, {
          status: 200,
          headers: { 'content-type': 'application/json; odata.metadata=minimal' },
        });
      });
      stubFetch();
      await expect(new MembersService(cache).snapshot(request()), label).rejects.toMatchObject({
        data: { reason: 'upstream_format', retryable: false },
      });
      expect(calls, label).toBe(1);
      expect(errorLog, label).toHaveBeenCalledOnce();
      expect(errorLog.mock.calls[0]?.[1]).toMatchObject({
        data: { reason: 'upstream_format', retryable: false },
      });
    }

    // Caller cancellation must not log a refresh failure.
    errorLog.mockClear();
    const started = Promise.withResolvers<void>();
    vi.stubGlobal('fetch', (_url: URL, init?: RequestInit) => {
      started.resolve();
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true });
      });
    });
    const controller = new AbortController();
    const aborted = new MembersService(cache).snapshot(controller.signal);
    await started.promise;
    controller.abort();
    await expect(aborted).rejects.toMatchObject({ name: 'AbortError' });
    // Flush microtasks so the detached #load catch completes.
    await Promise.resolve();
    await Promise.resolve();
    expect(errorLog).not.toHaveBeenCalled();
  });
});
