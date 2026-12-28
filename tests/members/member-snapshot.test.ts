/** @fileoverview Integration coverage for the daily member snapshot and its persistent cache. */
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { logger } from '@cyanheads/mcp-ts-core/utils';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fold } from '@/services/members/handbook.js';
import { MemberSnapshot } from '@/services/members/member-snapshot.js';
import {
  type MemberData,
  type MemberHistory,
  memberDataSchema,
} from '@/services/members/member-types.js';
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
    expect(fallback.notices).toEqual([
      expect.stringContaining(
        'Member sources could not be refreshed. This result uses the copy fetched on',
      ),
    ]);
    expect(JSON.parse(await readFile(cache, 'utf8'))).toMatchObject({
      refresh_day: '2000-01-01',
      fetched_at: disk.fetched_at,
    });
  }, 10_000);

  it('serves a verified stale snapshot until the failed-refresh backoff expires', async () => {
    const monotonic = vi.spyOn(performance, 'now').mockReturnValue(10);
    const fetch = stubFetch();
    const service = new MembersService(cache);
    vi.setSystemTime(new Date('2026-12-01T14:00:00Z'));
    const fresh = await service.snapshot(request());
    expect(fresh.history('B2')?.name).toBe('Ben McKay');
    const individuals = routes.get(`${handbookUrl}individuals`);
    if (!individuals) throw new Error('Missing fixture route for individuals');
    vi.setSystemTime(new Date('2026-12-03T04:00:00Z'));
    routes.set(`${handbookUrl}individuals`, () => new Response(null, { status: 404 }));
    const stale = await service.snapshot(request());
    expect(stale.notices).toEqual([
      'Member sources could not be refreshed. This result uses the copy fetched on 2026-12-02.',
    ]);
    expect(stale.fetched_at).toBe(fresh.fetched_at);
    fetch.mockClear();
    await expect(service.snapshot(request())).resolves.toBe(stale);
    expect(fetch).not.toHaveBeenCalled();
    await expect(service.snapshot(AbortSignal.abort())).rejects.toMatchObject({
      name: 'AbortError',
    });
    routes.set(`${handbookUrl}individuals`, individuals);
    vi.setSystemTime(new Date('2026-12-03T04:01:00Z'));
    monotonic.mockReturnValue(60_010);
    const recovered = await service.snapshot(request());
    expect(recovered.notices).toEqual([]);
    expect(recovered.fetched_at).toBe('2026-12-03T04:01:00.000Z');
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
    expect(stale.notices).toEqual([
      'Member sources could not be refreshed. This result uses the copy fetched on 2026-12-02.',
    ]);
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
    expect(stale.notices).toEqual([
      'Member sources could not be refreshed. This result uses the copy fetched on 2026-12-01.',
    ]);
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

  it('loads and refreshes endpointservice from both the OData envelope and a bare array', async () => {
    const odataEnvelope = {
      '@odata.context': 'https://handbookapi.aph.gov.au/api/$metadata#EndpointService',
      value: [
        {
          Name: 'Individuals',
          RecordCount: 1882,
          DateStart: '2026-12-01T01:00:48+11:00',
          DateEnd: '2026-12-01T01:05:11+11:00',
        },
        {
          Name: 'Ministries',
          RecordCount: 4658,
          DateStart: '2026-12-01T01:00:18+11:00',
          DateEnd: '2026-12-01T01:00:48+11:00',
        },
      ],
    };
    const fetch = stubFetch();
    vi.setSystemTime(new Date('2026-12-01T04:00:00Z'));
    routes.set(
      `${handbookUrl}endpointservice`,
      () =>
        new Response(JSON.stringify(odataEnvelope), {
          status: 200,
          headers: {
            'content-type':
              'application/json; odata.metadata=minimal; odata.streaming=true; charset=utf-8',
          },
        }),
    );

    const cold = await new MembersService(cache).snapshot(request());
    expect(cold.notices).toEqual([]);
    expect(cold.upstream_refresh).toEqual([
      { entity: 'Individuals', refreshed_at: '2026-12-01T01:05:11+11:00' },
      { entity: 'Ministries', refreshed_at: '2026-12-01T01:00:48+11:00' },
    ]);
    expect(JSON.parse(await readFile(cache, 'utf8'))).toMatchObject({
      refresh_day: '2026-12-01',
      upstream_refresh: [
        { entity: 'Individuals', refreshed_at: '2026-12-01T01:05:11+11:00' },
        { entity: 'Ministries', refreshed_at: '2026-12-01T01:00:48+11:00' },
      ],
    });

    // Advance past 03:00 UTC the next day so the cached snapshot is stale, and refresh via OData envelope.
    vi.setSystemTime(new Date('2026-12-02T04:00:00Z'));
    routes.set(`${handbookUrl}endpointservice`, () =>
      Response.json({
        '@odata.context': 'https://handbookapi.aph.gov.au/api/$metadata#EndpointService',
        value: [{ Name: 'Individuals', DateEnd: '2026-12-02T01:05:11+11:00' }],
      }),
    );
    const refreshed = await new MembersService(cache).snapshot(request());
    expect(refreshed.notices).toEqual([]);
    expect(refreshed.fetched_at).toBe('2026-12-02T04:00:00.000Z');
    expect(refreshed.upstream_refresh).toEqual([
      { entity: 'Individuals', refreshed_at: '2026-12-02T01:05:11+11:00' },
    ]);
    expect(JSON.parse(await readFile(cache, 'utf8'))).toMatchObject({
      refresh_day: '2026-12-02',
      upstream_refresh: [{ entity: 'Individuals', refreshed_at: '2026-12-02T01:05:11+11:00' }],
    });

    // Bare-array compatibility remains supported on refresh.
    vi.setSystemTime(new Date('2026-12-03T04:00:00Z'));
    routes.set(`${handbookUrl}endpointservice`, () =>
      Response.json([{ Name: 'individuals', DateEnd: '2026-12-03T02:06:00Z' }]),
    );
    const bare = await new MembersService(cache).snapshot(request());
    expect(bare.notices).toEqual([]);
    expect(bare.upstream_refresh).toEqual([
      { entity: 'individuals', refreshed_at: '2026-12-03T02:06:00Z' },
    ]);
    expect(fetch).toHaveBeenCalledTimes(routes.size * 3);
  });

  it('rejects empty, non-object/non-array, invalid JSON and malformed endpointservice payloads as non-retryable upstream_format', async () => {
    const errorLog = vi.spyOn(logger, 'error').mockImplementation(() => {});
    for (const [label, body] of [
      ['invalid JSON', '{broken'],
      ['empty bare array', '[]'],
      ['empty OData value array', JSON.stringify({ '@odata.context': 'ctx', value: [] })],
      ['empty object', '{}'],
      ['null payload', 'null'],
      ['string payload', JSON.stringify('individuals')],
      ['non-array OData value', JSON.stringify({ value: 'individuals' })],
      ['bare row missing Name', JSON.stringify([{ DateEnd: '2026-12-01T01:05:11+11:00' }])],
      ['bare row missing DateEnd', JSON.stringify([{ Name: 'Individuals' }])],
      [
        'OData row missing Name',
        JSON.stringify({ value: [{ DateEnd: '2026-12-01T01:05:11+11:00' }] }),
      ],
      ['OData row missing DateEnd', JSON.stringify({ value: [{ Name: 'Individuals' }] })],
      [
        'OData row non-string Name',
        JSON.stringify({ value: [{ Name: 123, DateEnd: '2026-12-01T01:05:11+11:00' }] }),
      ],
    ] as const) {
      errorLog.mockClear();
      let calls = 0;
      routes.set(`${handbookUrl}endpointservice`, () => {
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
    }
  });

  it('partitions adjacent same-house transition days, closes stale open terms, and isolates cross-house boundaries in serviceAtDate', () => {
    const data: MemberData = {
      version: 1,
      fetched_at: '2026-12-13T00:00:00.000Z',
      refresh_day: '2026-12-13',
      upstream_refresh: [],
      references: { parties: [], electorates: [], states: [], parliaments: [] },
      members: [
        {
          phid: '300707',
          person_id: 'person/11007',
          name: 'Fatima Payman',
          party: 'Australia’s Voice',
          abbreviation: null,
          houses: ['senate'],
          electorate: null,
          state: 'Western Australia',
          from: '2022-07-01',
          until: null,
          sitting_now: true,
          handbook_available: true,
          given_name: 'Fatima',
          family_name: 'Payman',
          preferred_name: null,
          middle_names: null,
          birth: null,
          death: null,
          parliaments: [47, 48],
          service: [
            {
              house: 'senate',
              electorate: null,
              state: 'Western Australia',
              from: '2022-07-01',
              until: null,
              parliaments: [47, 48],
            },
          ],
          party_service: [],
          positions: [],
          ministries: [],
          shadow_ministries: [],
          occupations: [],
          qualifications: [],
          // Deliberately newest-first to verify chronological sorting is order-independent.
          seat_terms: [
            {
              id: 'lord/100958',
              person_id: 'person/11007',
              house: 'senate',
              electorate: null,
              state: 'Western Australia',
              from: '2024-10-09',
              until: null,
              party: 'Australia’s Voice',
              office_code: null,
              start_reason: 'changed_party',
              end_reason: 'still_in_office',
            },
            {
              id: 'lord/100953',
              person_id: 'person/11007',
              house: 'senate',
              electorate: null,
              state: 'Western Australia',
              from: '2024-07-04',
              until: '2024-10-09',
              party: 'Independent',
              office_code: null,
              start_reason: 'changed_party',
              end_reason: 'changed_party',
            },
            {
              id: 'lord/100936',
              person_id: 'person/11007',
              house: 'senate',
              electorate: null,
              state: 'Western Australia',
              from: '2022-07-01',
              until: '2024-07-04',
              party: 'Australian Labor Party',
              office_code: null,
              start_reason: 'general_election',
              end_reason: 'changed_party',
            },
          ],
        },
        {
          phid: '100851P',
          person_id: 'person/10851',
          name: 'Stale Open Senator',
          party: 'Liberal Party of Australia',
          abbreviation: 'LIB',
          houses: ['senate'],
          electorate: null,
          state: 'Tasmania',
          from: '2016-07-02',
          until: '2026-11-25',
          sitting_now: false,
          handbook_available: true,
          given_name: 'Stale',
          family_name: 'Senator',
          preferred_name: null,
          middle_names: null,
          birth: null,
          death: null,
          parliaments: [45, 46, 47],
          service: [
            {
              house: 'senate',
              electorate: null,
              state: 'Tasmania',
              from: '2016-07-02',
              until: '2026-11-25',
              parliaments: [45, 46, 47],
            },
          ],
          party_service: [],
          positions: [],
          ministries: [],
          shadow_ministries: [],
          occupations: [],
          qualifications: [],
          seat_terms: [
            {
              id: 'lord/100851',
              person_id: 'person/10851',
              house: 'senate',
              electorate: null,
              state: 'Tasmania',
              from: '2016-07-02',
              until: null,
              party: 'Liberal Party of Australia',
              office_code: null,
              start_reason: 'general_election',
              end_reason: 'still_in_office',
            },
          ],
        },
        {
          phid: '10983P',
          person_id: 'person/10983',
          name: 'Cross House Member',
          party: 'Australian Labor Party',
          abbreviation: 'ALP',
          houses: ['representatives', 'senate'],
          electorate: 'Higgins',
          state: 'Victoria',
          from: '2022-05-21',
          until: null,
          sitting_now: true,
          handbook_available: true,
          given_name: 'Cross',
          family_name: 'Member',
          preferred_name: null,
          middle_names: null,
          birth: null,
          death: null,
          parliaments: [47, 48],
          service: [
            {
              house: 'representatives',
              electorate: 'Higgins',
              state: 'Victoria',
              from: '2022-05-21',
              until: '2025-05-03',
              parliaments: [47],
            },
            {
              house: 'senate',
              electorate: null,
              state: 'Victoria',
              from: '2025-05-03',
              until: null,
              parliaments: [48],
            },
          ],
          party_service: [],
          positions: [],
          ministries: [],
          shadow_ministries: [],
          occupations: [],
          qualifications: [],
          seat_terms: [
            {
              id: 'member/795',
              person_id: 'person/10983',
              house: 'representatives',
              electorate: 'Higgins',
              state: 'Victoria',
              from: '2022-05-21',
              until: '2025-05-03',
              party: 'Australian Labor Party',
              office_code: null,
              start_reason: 'general_election',
              end_reason: 'general_election',
            },
            {
              id: 'lord/100961',
              person_id: 'person/10983',
              house: 'senate',
              electorate: null,
              state: 'Victoria',
              from: '2025-05-03',
              until: null,
              party: 'Australian Labor Party',
              office_code: null,
              start_reason: 'general_election',
              end_reason: 'still_in_office',
            },
          ],
        },
      ],
    };
    const snapshot = new MemberSnapshot(data);
    const term1 = snapshot.resolveMember('lord/100936');
    const term2 = snapshot.resolveMember('lord/100953');
    const term3 = snapshot.resolveMember('lord/100958');
    const person = snapshot.resolveMember('300707');
    if (!term1 || !term2 || !term3 || !person) throw new Error('Missing resolved Payman terms');

    // Same-house transition day belongs exclusively to the later-starting term.
    expect(snapshot.serviceAtDate(term1, 'senate', '2024-07-03')).toBe(true);
    expect(snapshot.serviceAtDate(term1, 'senate', '2024-07-04')).toBe(false);
    expect(snapshot.serviceAtDate(term2, 'senate', '2024-07-03')).toBe(false);
    expect(snapshot.serviceAtDate(term2, 'senate', '2024-07-04')).toBe(true);
    expect(snapshot.serviceAtDate(term2, 'senate', '2024-08-13')).toBe(true);
    expect(snapshot.serviceAtDate(term2, 'senate', '2024-10-08')).toBe(true);
    expect(snapshot.serviceAtDate(term2, 'senate', '2024-10-09')).toBe(false);
    expect(snapshot.serviceAtDate(term3, 'senate', '2024-10-08')).toBe(false);
    expect(snapshot.serviceAtDate(term3, 'senate', '2024-10-09')).toBe(true);
    // Person-level selector still serves on both transition days.
    expect(snapshot.serviceAtDate(person, 'senate', '2024-07-04')).toBe(true);
    expect(snapshot.serviceAtDate(person, 'senate', '2024-10-09')).toBe(true);

    // Stale open term closes at member.until when !sitting_now.
    const stale = snapshot.resolveMember('lord/100851');
    if (!stale) throw new Error('Missing stale open senator');
    expect(snapshot.serviceAtDate(stale, 'senate', '2026-11-25')).toBe(true);
    expect(snapshot.serviceAtDate(stale, 'senate', '2026-11-26')).toBe(false);

    // Cross-house same-day transition does NOT clip the prior house term.
    const rep = snapshot.resolveMember('member/795');
    const sen = snapshot.resolveMember('lord/100961');
    if (!rep || !sen) throw new Error('Missing cross-house terms');
    expect(snapshot.serviceAtDate(rep, 'representatives', '2025-05-03')).toBe(true);
    expect(snapshot.serviceAtDate(rep, 'senate', '2025-05-03')).toBe(false);
    expect(snapshot.serviceAtDate(sen, 'senate', '2025-05-03')).toBe(true);
    expect(snapshot.serviceAtDate(sen, 'representatives', '2025-05-03')).toBe(false);

    // seatTermScope exposes the exact partitioned windows and same-house sibling IDs.
    expect(snapshot.seatTermScope('lord/100953')).toEqual({
      id: 'lord/100953',
      house: 'senate',
      window: { from: '2024-07-04', until: '2024-10-09', exclusive: true },
      otherSameHouseTermIds: ['lord/100958', 'lord/100936'],
    });
    expect(snapshot.seatTermScope('lord/100851')).toEqual({
      id: 'lord/100851',
      house: 'senate',
      window: { from: '2016-07-02', until: '2026-11-25', exclusive: false },
      otherSameHouseTermIds: [],
    });
    expect(snapshot.seatTermScope('member/795')?.otherSameHouseTermIds).toEqual([]);
  });

  function createMember(
    overrides: Partial<MemberHistory> & Pick<MemberHistory, 'name'>,
  ): MemberHistory {
    const [given = overrides.name, ...rest] = overrides.name.split(' ');
    return {
      phid: null,
      person_id: null,
      party: null,
      abbreviation: null,
      houses: ['representatives'],
      electorate: null,
      state: null,
      from: null,
      until: null,
      sitting_now: false,
      handbook_available: true,
      given_name: given,
      family_name: rest.join(' ') || given,
      preferred_name: null,
      middle_names: null,
      birth: null,
      death: null,
      parliaments: [],
      service: [],
      party_service: [],
      positions: [],
      ministries: [],
      shadow_ministries: [],
      occupations: [],
      qualifications: [],
      seat_terms: [],
      ...overrides,
    };
  }

  function createSnapshot(
    members: MemberHistory[],
    references: Partial<MemberData['references']> = {},
  ): MemberSnapshot {
    return new MemberSnapshot({
      version: 1,
      fetched_at: '2026-12-13T00:00:00.000Z',
      refresh_day: '2026-12-13',
      upstream_refresh: [],
      references: {
        parties: [],
        electorates: [],
        states: [],
        parliaments: [],
        ...references,
      },
      members,
    });
  }

  it('gives exact IDs and complete literal words precedence and retains undated associations', () => {
    const role = {
      role: 'Minister',
      portfolio: 'Youth',
      preposition: 'for',
      from: '2022-01-01',
      until: null,
      ministry_id: null,
      ministry_from: '2022-01-01',
      ministry_until: '2023-05-01',
      ministry: 'First',
    };
    const ministries = [
      role,
      { ...role, ministry: 'Second', ministry_from: '2023-05-01', ministry_until: null },
    ];
    const snapshot = createSnapshot([
      createMember({ name: 'Dr Helen Haines', phid: 'H1', ministries }),
      createMember({ name: 'Janine Haines', phid: 'DR' }),
    ]);
    expect(snapshot.resolveMember('dr')?.phid).toBe('DR');
    expect(snapshot.search({ name: 'Dr' })).toMatchObject([{ phid: 'H1' }]);
    expect(snapshot.search({ name: 'Haines Dr' })).toMatchObject([{ phid: 'H1' }]);
    expect(snapshot.search({ name: 'Hai' })).toEqual([]);
    expect(snapshot.search({ name: 'Mr MP' })).toEqual([]);
    expect(snapshot.search({ office: 'Minister for Youth' })).toMatchObject([{ ministries }]);
    expect(snapshot.history('H1')?.ministries).toEqual(ministries);
  });

  it('tries joined name components and courtesy titles only after literal words miss', () => {
    const snapshot = createSnapshot([
      createMember({ name: 'Julie-Ann Di Natale', preferred_name: 'Jo May', phid: 'J1' }),
      createMember({ name: 'Kate Dinatale', phid: 'K2' }),
      createMember({ name: 'Clare O’Neil', phid: 'C3' }),
      createMember({ name: "Lloyd O'Neil", phid: 'L4' }),
      createMember({ name: 'Sarah Hanson-Young', phid: 'S5' }),
    ]);
    for (const title of [
      'Senator',
      'Mr',
      'Mrs',
      'Ms',
      'Miss',
      'Dr',
      'Prof',
      'Professor',
      'Rev',
      'Reverend',
      'Sir',
      'Dame',
      'the',
      'Rt',
      'Right',
      'Hon',
      'Honourable',
      'MP',
      'MHR',
    ]) {
      expect(snapshot.search({ name: `${title}. Sarah` }), title).toMatchObject([{ phid: 'S5' }]);
    }
    expect(snapshot.search({ name: 'DiNatale' })).toMatchObject([{ phid: 'K2' }]);
    expect(snapshot.search({ name: 'Mr DiNatale' })).toMatchObject([{ phid: 'K2' }]);
    expect(snapshot.search({ name: 'Senator JoMay JulieAnn DiNatale MP' })).toMatchObject([
      { phid: 'J1' },
    ]);
    expect(snapshot.resolveMember('The Rt Hon. HansonYoung MP')?.phid).toBe('S5');
    expect(snapshot.search({ name: 'ONeil' })).toMatchObject([{ phid: 'C3' }, { phid: 'L4' }]);
    for (const name of [
      'ClareONeil',
      'NeilClare',
      'SarahHanson',
      'Minister Sarah',
      'Dr MHR',
      'Dr Sara',
    ]) {
      expect(snapshot.search({ name }), name).toEqual([]);
    }
  });

  it('scopes both archive name passes by known end dates, keeping IDs and uncertain service', () => {
    const snapshot = createSnapshot([
      createMember({
        name: 'Dr Barry Jones',
        phid: 'B1',
        until: '1998-08-31',
        person_id: 'person/10347',
      }),
      createMember({ name: 'Ewen Jones', phid: 'E2', until: '2006-02-07' }),
      createMember({ name: 'Stephen Jones', phid: 'S3' }),
      createMember({ name: 'Lionel Bowen', phid: 'L4', until: '2006-02-06' }),
      createMember({ name: 'Chris Bowen', phid: 'C5', sitting_now: true }),
    ]);
    expect(snapshot.search({ name: 'Bowen' })).toHaveLength(2);
    expect(snapshot.search({ name: 'Dr Jones' })).toMatchObject([{ phid: 'B1' }]);
    expect(snapshot.resolveMember('B1')?.name).toBe('Dr Barry Jones');
    expect(snapshot.resolveMember('person/10347')?.phid).toBe('B1');
    expect(snapshot.resolveMember('Bowen')?.phid).toBe('C5');
    expect(snapshot.resolveMember('Mr Lionel Bowen')).toBeNull();
    expect(snapshot.resolveMember('Nobody')).toBeUndefined();
    expect(() => snapshot.resolveMember('Dr Jones')).toThrow(
      expect.objectContaining({
        data: expect.objectContaining({
          reason: 'ambiguous_member',
          candidates: [
            expect.objectContaining({ phid: 'E2' }),
            expect.objectContaining({ phid: 'S3' }),
          ],
        }),
      }),
    );
  });

  it('selects each appointment’s covering associations, preserving overlaps and conservative gap fallbacks', () => {
    const role = {
      role: 'Minister',
      preposition: 'for',
      portfolio: 'Youth',
      from: '2010',
      until: null,
      ministry_id: null,
      ministry_from: '2012',
      ministry_until: '2015-05',
      ministry: 'First',
    };
    const second = {
      ...role,
      ministry_from: '2015-05-01',
      ministry_until: '2018',
      ministry: 'Second',
    };
    const third = { ...role, ministry_from: '2019-02', ministry_until: null, ministry: 'Third' };
    const separate = { ...role, preposition: 'of' };
    const snapshot = createSnapshot([
      createMember({
        name: 'Alex Smith',
        ministries: [second, third, role, separate],
        shadow_ministries: [third, role],
      }),
    ]);
    const select = (office_date: string) => snapshot.search({ office: 'Youth', office_date })[0];
    expect(select('2015-05-01')).toMatchObject({
      ministries: [second, role, separate],
      shadow_ministries: [role],
    });
    expect(select('2015-05-02')).toMatchObject({
      ministries: [second, separate],
      shadow_ministries: [role],
    });
    expect(select('2019-02-27')?.ministries).toEqual([second, separate]);
    expect(select('2019-02-28')?.ministries).toEqual([third, separate]);
    expect(select('2011-06-01')?.ministries).toEqual([role, separate]);
  });

  it('characterizes pre-change ASCII folding, connector-free office matching, and undated party filtering', () => {
    expect(fold("Australia's Voice")).toBe("australia's voice");
    expect(fold('Anti-Socialist Party')).toBe('anti-socialist party');
    expect(fold('ALP (A-C)')).not.toBe(fold('ALP (N-C)'));
    expect(fold('Ádie McKay')).toBe('adie mckay');
    expect(fold('  New South Wales  ')).toBe('new south wales');

    const snapshot = createSnapshot(
      [
        createMember({
          phid: 'OB1',
          person_id: 'person/9001',
          name: "Pat O'Brien",
          party: "Australia's Voice",
          abbreviation: 'AV',
          electorate: "O'Connor",
          state: 'Western Australia',
          from: '2019-05-18',
          sitting_now: true,
          parliaments: [46, 47],
          service: [
            {
              house: 'representatives',
              electorate: "O'Connor",
              state: 'Western Australia',
              from: '2019-05-18',
              until: null,
              parliaments: [46, 47],
            },
          ],
          party_service: [
            { party: "Australia's Voice", abbreviation: 'AV', from: '2024-10-09', until: null },
            {
              party: 'Liberal Party of Australia',
              abbreviation: 'LIB',
              from: '2019-05-18',
              until: '2024-10-09',
            },
          ],
          ministries: [
            {
              role: 'Minister',
              preposition: 'for',
              portfolio: 'Health and Aged Care',
              ministry: 'Test Ministry',
              ministry_id: 1,
              from: '2022-06-01',
              until: '2025-05-13',
              ministry_from: '2022-06-01',
              ministry_until: '2025-05-13',
            },
          ],
        }),
      ],
      {
        parties: [
          {
            id: 4,
            name: 'Liberal Party of Australia',
            abbreviation: 'LIB',
            aliases: ['Liberal Party', 'Country Liberal Party'],
          },
          {
            id: 14,
            name: 'Australian Labor Party (Anti-Communist)',
            abbreviation: 'ALP (A-C)',
            aliases: [],
          },
          {
            id: 15,
            name: 'Australian Labor Party (Non-Communist)',
            abbreviation: 'ALP (N-C)',
            aliases: [],
          },
          { id: 17, name: 'Anti-Socialist Party', abbreviation: 'ANTI-SOC', aliases: [] },
          { id: 19, name: 'Independent', abbreviation: 'IND', aliases: [] },
          { id: 80, name: "Australia's Voice", abbreviation: 'AV', aliases: [] },
        ],
        electorates: [
          { name: 'Eden-Monaro', state: 'New South Wales', established: '1901', ceased: null },
          { name: "O'Connor", state: 'Western Australia', established: '1980', ceased: null },
        ],
        states: [
          { name: 'New South Wales', abbreviation: 'NSW' },
          { name: 'Western Australia', abbreviation: 'WA' },
        ],
        parliaments: [
          { number: 46, election: '2019-05-18', opening: '2019-07-02', dissolution: '2022-04-11' },
          { number: 47, election: '2022-05-21', opening: '2022-07-26', dissolution: '2025-03-28' },
        ],
      },
    );
    expect(snapshot.partyFilter("Australia's Voice")).toEqual({ names: ["australia's voice"] });
    expect(snapshot.partyFilter('Anti-Socialist Party')).toEqual({
      names: ['anti-socialist party'],
    });
    expect(snapshot.partyFilter('ALP (A-C)')).toEqual({
      names: ['australian labor party (anti-communist)'],
    });
    expect(snapshot.partyFilter('ALP (N-C)')).toEqual({
      names: ['australian labor party (non-communist)'],
    });
    expect(snapshot.partyFilter('CLP')).toMatchObject({
      error: { data: { reason: 'ambiguous_party' } },
    });
    expect(snapshot.resolveMember("O'Brien")?.phid).toBe('OB1');
    expect(snapshot.search({ electorate: "O'Connor", state: 'Western Australia' })).toHaveLength(1);
    expect(snapshot.search({ office: 'Minister Health', office_date: '2023-06-19' })).toHaveLength(
      1,
    );
    expect(
      snapshot.search({ office: 'Minister for Health and Aged Care', office_date: '2023-06-19' }),
    ).toHaveLength(1);
    expect(snapshot.search({ office: 'for', office_date: '2023-06-19' })).toHaveLength(0);
    expect(snapshot.search({ office: 'Minister for', office_date: '2023-06-19' })).toHaveLength(0);
    expect(snapshot.search({ office: 'for Health', office_date: '2023-06-19' })).toHaveLength(0);
    // Without service_date, party alone matches the latest party only.
    expect(snapshot.search({ party: "Australia's Voice" })).toHaveLength(1);
    expect(snapshot.search({ party: 'Liberal' })).toHaveLength(0);
  });

  it('normalizes typographic apostrophes, quotes, Unicode dashes, and repeated whitespace across fold, parties, states, electorates, and names', () => {
    expect(fold('Australia’s Voice')).toBe("australia's voice");
    expect(fold('Australia‘s Voice')).toBe("australia's voice");
    expect(fold('Australiaʼs Voice')).toBe("australia's voice");
    expect(fold('Anti–Socialist Party')).toBe('anti-socialist party');
    expect(fold('Anti—Socialist Party')).toBe('anti-socialist party');
    expect(fold('Anti‑Socialist Party')).toBe('anti-socialist party');
    expect(fold('Anti‐Socialist Party')).toBe('anti-socialist party');
    expect(fold('Anti‒Socialist―Party')).toBe('anti-socialist-party');
    expect(fold('New  South\t\nWales')).toBe('new south wales');
    expect(fold('New\u00A0South\u00A0Wales')).toBe('new south wales');
    expect(fold('“Quoted”')).toBe('"quoted"');

    const snapshot = createSnapshot(
      [
        createMember({
          phid: 'OB1',
          person_id: 'person/9001',
          name: "Pat O'Brien",
          party: 'Australia’s Voice',
          abbreviation: 'AV',
          electorate: "O'Connor",
          state: 'Western Australia',
          from: '2022-05-21',
          sitting_now: true,
          service: [
            {
              house: 'representatives',
              electorate: "O'Connor",
              state: 'Western Australia',
              from: '2022-05-21',
              until: null,
              parliaments: [],
            },
          ],
          party_service: [
            { party: 'Australia’s Voice', abbreviation: 'AV', from: '2022-05-21', until: null },
          ],
        }),
        createMember({
          phid: 'EM1',
          person_id: 'person/9002',
          name: 'Sam Reid',
          party: 'Anti-Socialist Party',
          abbreviation: 'ANTI-SOC',
          electorate: 'Eden-Monaro',
          state: 'New South Wales',
          from: '1906-12-12',
          until: '1909-05-26',
          service: [
            {
              house: 'representatives',
              electorate: 'Eden-Monaro',
              state: 'New South Wales',
              from: '1906-12-12',
              until: '1909-05-26',
              parliaments: [],
            },
          ],
          party_service: [
            {
              party: 'Anti-Socialist Party',
              abbreviation: 'ANTI-SOC',
              from: '1906-12-12',
              until: '1909-05-26',
            },
          ],
        }),
      ],
      {
        parties: [
          {
            id: 4,
            name: 'Liberal Party of Australia',
            abbreviation: 'LIB',
            aliases: ['Liberal Party', 'Country Liberal Party'],
          },
          {
            id: 14,
            name: 'Australian Labor Party (Anti-Communist)',
            abbreviation: 'ALP (A-C)',
            aliases: [],
          },
          {
            id: 15,
            name: 'Australian Labor Party (Non-Communist)',
            abbreviation: 'ALP (N-C)',
            aliases: [],
          },
          { id: 17, name: 'Anti-Socialist Party', abbreviation: 'ANTI-SOC', aliases: [] },
          { id: 80, name: "Australia's Voice", abbreviation: 'AV', aliases: [] },
        ],
        electorates: [
          { name: 'Bay', state: 'New South Wales', established: '2019', ceased: null },
          { name: 'B-ay', state: 'Queensland', established: '2019', ceased: null },
          { name: 'Eden-Monaro', state: 'New South Wales', established: '1901', ceased: null },
          { name: "O'Connor", state: 'Western Australia', established: '1980', ceased: null },
        ],
        states: [
          { name: 'New South Wales', abbreviation: 'NSW' },
          { name: 'Queensland', abbreviation: 'Qld' },
          { name: 'Western Australia', abbreviation: 'WA' },
        ],
      },
    );

    // Typographic apostrophes (U+2019, U+2018, U+02BC) and dashes (\p{Pd}) resolve to canonical parties.
    for (const party of [
      "Australia's Voice",
      'Australia’s Voice',
      'Australia‘s Voice',
      'Australiaʼs Voice',
      "Australia's  Voice",
    ]) {
      expect(snapshot.partyFilter(party), party).toEqual({ names: ["australia's voice"] });
      expect(
        snapshot.search({ party }).map((r) => r.phid),
        party,
      ).toEqual(['OB1']);
    }
    for (const party of [
      'Anti-Socialist Party',
      'Anti–Socialist Party',
      'Anti—Socialist Party',
      'Anti‑Socialist Party',
      'Anti‐Socialist  Party',
    ]) {
      expect(snapshot.partyFilter(party), party).toEqual({ names: ['anti-socialist party'] });
      expect(
        snapshot.search({ party }).map((r) => r.phid),
        party,
      ).toEqual(['EM1']);
    }
    // Hyphens stay mapped, never stripped, so ALP (A-C) and ALP (N-C) remain distinct.
    expect(snapshot.partyFilter('ALP (A–C)')).toEqual({
      names: ['australian labor party (anti-communist)'],
    });
    expect(snapshot.partyFilter('ALP (N–C)')).toEqual({
      names: ['australian labor party (non-communist)'],
    });
    // Ambiguous party stays rejected even with repeated spaces.
    for (const ambiguous of ['Country Liberal Party', 'Country  Liberal  Party', 'CLP']) {
      expect(snapshot.partyFilter(ambiguous), ambiguous).toMatchObject({
        error: { data: { reason: 'ambiguous_party' } },
      });
    }
    // State with repeated spaces matches canonical state.
    expect(snapshot.search({ state: 'New  South  Wales' }).map((r) => r.phid)).toEqual(['EM1']);
    expect(snapshot.search({ state: 'Western\t\nAustralia' }).map((r) => r.phid)).toEqual(['OB1']);
    // Electorates with typographic apostrophes/dashes and whitespace resolve cleanly, preserving collision distinctness.
    for (const electorate of ['O’Connor', 'O‘Connor', 'OʼConnor', 'OConnor']) {
      expect(
        snapshot.search({ electorate }).map((r) => r.phid),
        electorate,
      ).toEqual(['OB1']);
    }
    for (const electorate of ['Eden–Monaro', 'Eden—Monaro', 'Eden‑Monaro', 'Eden  Monaro']) {
      expect(
        snapshot.search({ electorate }).map((r) => r.phid),
        electorate,
      ).toEqual(['EM1']);
    }
    expect(snapshot.search({ electorate: 'B–ay' })).toEqual([]);
    expect(() => snapshot.search({ electorate: 'B  ay' })).toThrow(
      expect.objectContaining({ data: { reason: 'unknown_electorate' } }),
    );
    // U+02BC splits like ASCII apostrophe in member name tokens.
    for (const selector of ["O'Brien", 'O’Brien', 'O‘Brien', 'OʼBrien', 'Pat  OʼBrien']) {
      expect(snapshot.resolveMember(selector)?.phid, selector).toBe('OB1');
    }
  });

  it('matches partial office titles around every Handbook preposition and repeated-preposition portfolio while preserving #21 exclusion and non-empty sides', () => {
    const mkAppointment = (
      role: string,
      preposition: string | null,
      portfolio: string | null,
      from = '2022-06-01',
      until: string | null = '2025-05-13',
    ) => ({
      role,
      preposition,
      portfolio,
      ministry: 'Test Ministry',
      ministry_id: 1,
      from,
      until,
      ministry_from: from,
      ministry_until: until,
    });
    const mkMember = (
      phid: string,
      name: string,
      ministries: ReturnType<typeof mkAppointment>[],
      shadow_ministries: ReturnType<typeof mkAppointment>[] = [],
    ): MemberHistory =>
      createMember({
        phid,
        name,
        party: 'Australian Labor Party',
        abbreviation: 'ALP',
        state: 'New South Wales',
        from: '1990-01-01',
        sitting_now: true,
        ministries,
        shadow_ministries,
      });

    // All 21 non-empty Handbook prepositions plus role-only and repeated-preposition portfolios.
    const prepositionCases: [string, string, string, string, string][] = [
      ['P01', 'Minister', 'for', 'Health and Aged Care', 'Minister for Health'],
      [
        'P02',
        'Minister',
        'Assisting the',
        'Minister for Trade and Customs',
        'Minister Assisting the Trade',
      ],
      ['P03', 'Leader of the Opposition', 'in the', 'Senate', 'Leader in the Senate'],
      ['P04', 'Assistant Minister', 'to the', 'Postmaster-General', 'Assistant to the Postmaster'],
      ['P05', 'Vice-President', 'of the', 'Executive Council', 'Vice-President of the Council'],
      ['P06', 'Minister', 'for the', 'Royal Australian Navy', 'Minister for the Navy'],
      [
        'P07',
        'Opposition Spokesperson',
        'on',
        'Postal and Telecommunications Commissions and on Tourism',
        'Opposition Spokesperson on Tourism',
      ],
      [
        'P08',
        'Parliamentary Secretary',
        'to the Minister for',
        'Defence',
        'Parliamentary Secretary to the Minister for Defence',
      ],
      ['P09', 'Minister', 'of', 'Home and Territories', 'Minister of Territories'],
      [
        'P10',
        'Parliamentary Secretary',
        'to the Minister for the',
        'Environment and Heritage',
        'Parliamentary Secretary to the Minister for the Environment',
      ],
      [
        'P11',
        'Shadow Parliamentary Secretary',
        'representing the',
        'Shadow Minister for Health in the Senate',
        'Shadow Parliamentary Secretary representing the Health',
      ],
      ['P12', 'Shadow Minister', 'without', 'Portfolio', 'Shadow Minister without Portfolio'],
      [
        'P13',
        'Parliamentary Secretary',
        'to',
        'Cabinet and Executive',
        'Parliamentary Secretary to Cabinet',
      ],
      [
        'P14',
        'Minister',
        'Assisting on',
        'Deregulation and Public Sector Superannuation',
        'Minister Assisting on Deregulation',
      ],
      [
        'P15',
        'Minister without Portfolio',
        'Directing Negotiations for',
        'Trade Treaties',
        'Minister Directing Negotiations for Treaties',
      ],
      [
        'P16',
        'Minister',
        'Representing the Postmaster-General in the',
        'House of Representatives',
        'Minister Representing the Postmaster-General in the House',
      ],
      [
        'P17',
        'Minister',
        'Assisting for the',
        'Digital Economy and Innovation',
        'Minister Assisting for the Digital',
      ],
      [
        'P18',
        'Minister Assisting',
        'the',
        'Prime Minister and Cabinet',
        'Minister Assisting the Cabinet',
      ],
      [
        'P19',
        'Minister Assisting',
        'the Minister for the',
        'National Disability Insurance Scheme',
        'Minister Assisting the Minister for the Disability',
      ],
      [
        'P20',
        'Assistant Minister',
        'for a',
        'Future Made in Australia',
        'Assistant Minister for a Future',
      ],
      [
        'P21',
        'Shadow Minister',
        'Assisting for',
        'Fisheries and Forestry',
        'Shadow Minister Assisting for Forestry',
      ],
    ];

    const members: MemberHistory[] = [
      ...prepositionCases.map(([phid, role, prep, portfolio]) =>
        mkMember(phid, `Member ${phid}`, [mkAppointment(role, prep, portfolio)]),
      ),
      // Repeated preposition in portfolio (real Handbook rows).
      mkMember(
        'R1',
        'Andrew Leigh',
        [],
        [mkAppointment('Shadow Minister', 'for', 'Charities and Not-for-Profits')],
      ),
      mkMember(
        'R2',
        'Mabo Shadow',
        [],
        [mkAppointment('Shadow Minister', 'for', 'Defence with Responsibility for Mabo')],
      ),
      mkMember('R3', 'Trade Tourist', [
        mkAppointment(
          'Minister',
          'for',
          'Tourist Activities Assisting the Minister for Trade and Industry',
        ),
      ]),
      // #21 exclusion test on 1992-10-01.
      mkMember('D1', 'Robert Ray', [
        mkAppointment('Minister', 'for', 'Defence', '1990-04-04', '1996-03-11'),
      ]),
      mkMember('D2', 'Gordon Bilney', [
        mkAppointment(
          'Minister',
          'for',
          'Defence Science and Personnel',
          '1990-04-04',
          '1993-03-24',
        ),
      ]),
      mkMember('D3', 'Roger Price', [
        mkAppointment(
          'Parliamentary Secretary',
          'to the Minister for',
          'Defence',
          '1991-12-27',
          '1993-03-24',
        ),
      ]),
      // Assistant & Shadow sharing preposition 'for' with P01.
      mkMember('H2', 'Ged Kearney', [
        mkAppointment('Assistant Minister', 'for', 'Health and Aged Care'),
      ]),
      mkMember(
        'H3',
        'Anne Ruston',
        [],
        [mkAppointment('Shadow Minister', 'for', 'Health and Aged Care')],
      ),
      // Role-only appointment and synthetic prep-with-null-portfolio edge case.
      mkMember('PM', 'Prime Leader', [mkAppointment('Prime Minister', null, null)]),
      mkMember('NULLP', 'Null Portfolio', [mkAppointment('Minister', 'for', null)]),
    ];

    const snapshot = createSnapshot(members);

    // Every one of the 21 Handbook prepositions matches its partial connector query.
    for (const [phid, _role, _prep, _portfolio, query] of prepositionCases) {
      expect(
        snapshot.search({ office: query, office_date: '2023-06-19' }).map((r) => r.phid),
        `${phid}: ${query}`,
      ).toContain(phid);
    }

    // Partial connector query matches Minister, Assistant Minister, Shadow Minister sharing 'for',
    // plus P11 whose portfolio text literally contains "Shadow Minister for Health in the Senate" (matching connector-free form).
    const healthWithFor = snapshot
      .search({ office: 'Minister for Health', office_date: '2023-06-19' })
      .map((r) => r.phid)
      .sort();
    const healthWithoutFor = snapshot
      .search({ office: 'Minister Health', office_date: '2023-06-19' })
      .map((r) => r.phid)
      .sort();
    expect(healthWithFor).toEqual(['H2', 'H3', 'P01', 'P11']);
    expect(healthWithFor).toEqual(healthWithoutFor);

    // Repeated-preposition portfolios match both partial and full titles.
    expect(
      snapshot.search({ office: 'Shadow Minister for Not-for-Profits' }).map((r) => r.phid),
    ).toEqual(['R1']);
    expect(
      snapshot
        .search({ office: 'Shadow Minister for Charities and Not-for-Profits' })
        .map((r) => r.phid),
    ).toEqual(['R1']);
    expect(snapshot.search({ office: 'Shadow Minister for Mabo' }).map((r) => r.phid)).toEqual([
      'R2',
    ]);
    expect(
      snapshot
        .search({ office: 'Minister for Trade' })
        .map((r) => r.phid)
        .sort(),
    ).toEqual(['P02', 'R3']);
    expect(snapshot.search({ office: 'Minister for Tourist Trade' }).map((r) => r.phid)).toEqual([
      'R3',
    ]);

    // #21 exclusion: both connector-free and connector queries exclude Parliamentary Secretary (to the Minister for).
    for (const office of ['Minister Defence', 'Minister for Defence']) {
      expect(
        snapshot
          .search({ office, office_date: '1992-10-01' })
          .map((r) => r.phid)
          .sort(),
        office,
      ).toEqual(['D1', 'D2']);
    }
    expect(
      snapshot
        .search({
          office: 'Parliamentary Secretary to the Minister for Defence',
          office_date: '1992-10-01',
        })
        .map((r) => r.phid),
    ).toEqual(['D3']);

    // Non-empty sides guard: connector-only and dangling queries must not wildcard-match.
    // On 1992-10-01 only D1, D2, D3 are active (none carry 'for' in role/portfolio).
    for (const dangling of [
      'for',
      'Minister for',
      'for Defence',
      'to the Minister for',
      'Parliamentary Secretary to the Minister for',
    ]) {
      expect(snapshot.search({ office: dangling, office_date: '1992-10-01' }), dangling).toEqual(
        [],
      );
    }
    // Reversed order around a connector does not match, while connector-free reversed order still does.
    expect(snapshot.search({ office: 'Defence for Minister', office_date: '1992-10-01' })).toEqual(
      [],
    );
    expect(
      snapshot
        .search({ office: 'Defence Minister', office_date: '1992-10-01' })
        .map((r) => r.phid)
        .sort(),
    ).toEqual(['D1', 'D2']);
    // Role-only matches without connector (alongside P18 whose portfolio contains "Prime Minister");
    // synthetic null-portfolio with prep never matches.
    expect(
      snapshot
        .search({ office: 'Prime Minister' })
        .map((r) => r.phid)
        .sort(),
    ).toEqual(['P18', 'PM']);
    expect(snapshot.search({ office: 'Prime for Minister' })).toEqual([]);
    expect(
      snapshot
        .search({ office: 'Minister for Health', office_date: '2023-06-19' })
        .map((r) => r.phid),
    ).not.toContain('NULLP');
    // Multi-word connector matching with repeated tokens still matches valid splits and rejects mismatches.
    expect(
      snapshot
        .search({
          office: `${'Minister '.repeat(50)}for ${'Health '.repeat(50)}`,
          office_date: '2023-06-19',
        })
        .map((r) => r.phid)
        .sort(),
    ).toEqual(['H2', 'H3', 'P01', 'P11']);
    expect(
      snapshot.search({
        office: `${'Minister '.repeat(50)}${'for '.repeat(50)}Unmatched`,
        office_date: '2023-06-19',
      }),
    ).toEqual([]);
  });

  it('filters historical seat and party membership on service_date across transition days, party changes, multi-parliament senators, party_service gaps, and OpenAustralia-only records', () => {
    const snapshot = createSnapshot(
      [
        // Outgoing election-day MP (Kooyong, Parliament 46, until 2022-05-21 === Parliament 46 bounds.endExclusive).
        createMember({
          phid: 'FKL',
          person_id: 'person/10734',
          name: 'Josh Frydenberg',
          party: 'Liberal Party of Australia',
          abbreviation: 'LIB',
          electorate: 'Kooyong',
          state: 'Victoria',
          from: '2010-08-21',
          until: '2022-05-21',
          parliaments: [46],
          service: [
            {
              house: 'representatives',
              electorate: 'Kooyong',
              state: 'Victoria',
              from: '2019-05-18',
              until: '2022-05-21',
              parliaments: [46],
            },
          ],
          party_service: [
            {
              party: 'Liberal Party of Australia',
              abbreviation: 'LIB',
              from: '2010-08-21',
              until: '2022-05-21',
            },
          ],
        }),
        // Incoming election-day MP (Kooyong, Parliament 47+, from 2022-05-21, open term).
        createMember({
          phid: '297660',
          person_id: 'person/10975',
          name: 'Monique Ryan',
          party: 'Independent',
          abbreviation: 'IND',
          electorate: 'Kooyong',
          state: 'Victoria',
          from: '2022-05-21',
          sitting_now: true,
          parliaments: [47, 48],
          service: [
            {
              house: 'representatives',
              electorate: 'Kooyong',
              state: 'Victoria',
              from: '2025-05-03',
              until: null,
              parliaments: [48],
            },
            {
              house: 'representatives',
              electorate: 'Kooyong',
              state: 'Victoria',
              from: '2022-05-21',
              until: '2025-05-03',
              parliaments: [47],
            },
          ],
          party_service: [
            { party: 'Independent', abbreviation: 'IND', from: '2022-05-21', until: null },
          ],
        }),
        // Mid-term party changer: Liberal -> Independent on 2023-11-14 (card retains latest Independent).
        createMember({
          phid: 'MT4',
          person_id: 'person/10099',
          name: 'Russell Broadbent',
          party: 'Independent',
          abbreviation: 'IND',
          electorate: 'Monash',
          state: 'Victoria',
          from: '2004-10-09',
          until: '2025-05-03',
          parliaments: [46, 47],
          service: [
            {
              house: 'representatives',
              electorate: 'Monash',
              state: 'Victoria',
              from: '2022-05-21',
              until: '2025-05-03',
              parliaments: [47],
            },
          ],
          party_service: [
            { party: 'Independent', abbreviation: 'IND', from: '2023-11-14', until: '2025-05-03' },
            {
              party: 'Liberal Party of Australia',
              abbreviation: 'LIB',
              from: '2004-10-09',
              until: '2023-11-14',
            },
          ],
        }),
        // Resigned before 2023-05-31.
        createMember({
          phid: 'M2Y',
          name: 'Alan Tudge',
          party: 'Liberal Party of Australia',
          abbreviation: 'LIB',
          electorate: 'Aston',
          state: 'Victoria',
          from: '2010-08-21',
          until: '2023-02-17',
          parliaments: [47],
          service: [
            {
              house: 'representatives',
              electorate: 'Aston',
              state: 'Victoria',
              from: '2022-05-21',
              until: '2023-02-17',
              parliaments: [47],
            },
          ],
          party_service: [
            {
              party: 'Liberal Party of Australia',
              abbreviation: 'LIB',
              from: '2010-08-21',
              until: '2023-02-17',
            },
          ],
        }),
        // Won by-election after 2023-05-31.
        createMember({
          phid: '306489',
          name: 'Cameron Caldwell',
          party: 'Liberal Party of Australia',
          abbreviation: 'LIB',
          electorate: 'Fadden',
          state: 'Queensland',
          from: '2023-07-15',
          sitting_now: true,
          parliaments: [47, 48],
          service: [
            {
              house: 'representatives',
              electorate: 'Fadden',
              state: 'Queensland',
              from: '2023-07-15',
              until: null,
              parliaments: [47, 48],
            },
          ],
          party_service: [
            {
              party: 'Liberal Party of Australia',
              abbreviation: 'LIB',
              from: '2023-07-15',
              until: null,
            },
          ],
        }),
        // Multi-parliament Senator spanning Parliaments 46 & 47 in one continuous service row.
        createMember({
          phid: 'SEN46',
          name: 'Jane Senator',
          party: 'Liberal Party of Australia',
          abbreviation: 'LIB',
          houses: ['senate'],
          state: 'Queensland',
          from: '2019-07-01',
          until: '2025-06-30',
          parliaments: [46, 47],
          service: [
            {
              house: 'senate',
              electorate: null,
              state: 'Queensland',
              from: '2019-07-01',
              until: '2025-06-30',
              parliaments: [46, 47],
            },
          ],
          party_service: [
            {
              party: 'Liberal Party of Australia',
              abbreviation: 'LIB',
              from: '2019-07-01',
              until: '2025-06-30',
            },
          ],
        }),
        // Currently sitting cross-house member (was Liberal Senator in 2020, now House Independent).
        createMember({
          phid: 'A1',
          person_id: 'person/10001',
          name: 'Ada McKay',
          party: 'Independent',
          abbreviation: 'IND',
          houses: ['representatives', 'senate'],
          electorate: 'Bay',
          state: 'New South Wales',
          from: '2019-05-18',
          sitting_now: true,
          parliaments: [46, 47, 48],
          service: [
            {
              house: 'representatives',
              electorate: 'Bay',
              state: 'New South Wales',
              from: '2022-05-21',
              until: null,
              parliaments: [47, 48],
            },
            {
              house: 'senate',
              electorate: null,
              state: 'Queensland',
              from: '2019-05-18',
              until: '2022-05-20',
              parliaments: [46],
            },
          ],
          party_service: [
            { party: 'Independent', abbreviation: 'IND', from: '2024-01-01', until: null },
            {
              party: 'Liberal Party of Australia',
              abbreviation: 'LIB',
              from: '2019-05-18',
              until: '2023-12-31',
            },
          ],
        }),
        // party_service gap: service starts 2026-08-20, party_service starts 2026-08-23.
        createMember({
          phid: '25813',
          name: 'Vanessa Bleyer',
          party: 'Australian Greens',
          abbreviation: 'GRN',
          houses: ['senate'],
          state: 'Tasmania',
          from: '2026-08-20',
          sitting_now: true,
          parliaments: [48],
          service: [
            {
              house: 'senate',
              electorate: null,
              state: 'Tasmania',
              from: '2026-08-20',
              until: null,
              parliaments: [48],
            },
          ],
          party_service: [
            { party: 'Australian Greens', abbreviation: 'GRN', from: '2026-08-23', until: null },
          ],
        }),
        // OpenAustralia-only member with dated seat_terms (Liberal then Speaker with null party).
        createMember({
          person_id: 'person/10003',
          name: 'Cara Archive',
          electorate: 'Bay',
          state: 'New South Wales',
          from: '2019-05-18',
          until: '2022-05-20',
          handbook_available: false,
          parliaments: [46],
          service: [
            {
              house: 'representatives',
              electorate: 'Bay',
              state: 'New South Wales',
              from: '2021-01-01',
              until: '2022-05-20',
              parliaments: [46],
            },
            {
              house: 'representatives',
              electorate: 'Bay',
              state: 'New South Wales',
              from: '2019-05-18',
              until: '2020-12-31',
              parliaments: [46],
            },
          ],
          seat_terms: [
            {
              id: 'member/20004',
              person_id: 'person/10003',
              house: 'representatives',
              electorate: 'Bay',
              state: 'New South Wales',
              from: '2021-01-01',
              until: '2022-05-20',
              party: null,
              office_code: 'SPK',
              start_reason: 'changed_party',
              end_reason: 'general_election',
            },
            {
              id: 'member/20003',
              person_id: 'person/10003',
              house: 'representatives',
              electorate: 'Bay',
              state: 'New South Wales',
              from: '2019-05-18',
              until: '2020-12-31',
              party: 'Liberal Party',
              office_code: null,
              start_reason: 'general_election',
              end_reason: 'changed_party',
            },
          ],
        }),
      ],
      {
        parties: [
          {
            id: 4,
            name: 'Liberal Party of Australia',
            abbreviation: 'LIB',
            aliases: ['Liberal Party'],
          },
          { id: 7, name: 'Australian Greens', abbreviation: 'GRN', aliases: [] },
          { id: 19, name: 'Independent', abbreviation: 'IND', aliases: [] },
        ],
        electorates: [
          { name: 'Kooyong', state: 'Victoria', established: '1901', ceased: null },
          { name: 'Monash', state: 'Victoria', established: '2019', ceased: null },
          { name: 'Fadden', state: 'Queensland', established: '1977', ceased: null },
          { name: 'Aston', state: 'Victoria', established: '1984', ceased: null },
          { name: 'Bay', state: 'New South Wales', established: '2019', ceased: null },
        ],
        states: [
          { name: 'New South Wales', abbreviation: 'NSW' },
          { name: 'Queensland', abbreviation: 'Qld' },
          { name: 'Tasmania', abbreviation: 'Tas' },
          { name: 'Victoria', abbreviation: 'Vic' },
        ],
        parliaments: [
          { number: 46, election: '2019-05-18', opening: '2019-07-02', dissolution: '2022-04-11' },
          { number: 47, election: '2022-05-21', opening: '2022-07-26', dissolution: '2025-03-28' },
          { number: 48, election: '2025-05-03', opening: '2025-07-22', dissolution: null },
        ],
      },
    );

    // 2023-05-31 House Liberals: excludes Tudge (resigned) & Caldwell (later by-election), includes Broadbent (latest party Independent) & Ada.
    const lib2023 = snapshot.search({
      house: 'representatives',
      party: 'Liberal',
      service_date: '2023-05-31',
    });
    expect(lib2023.map((r) => r.phid)).toEqual(['MT4', 'A1']);
    expect(lib2023.find((r) => r.phid === 'MT4')?.party).toBe('Independent');
    expect(snapshot.search({ name: 'Ryan', service_date: '2025-05-03' })[0]?.on_date?.from).toBe(
      '2025-05-03',
    );
    expect(
      snapshot.search({ name: 'Ryan', service_date: '2025-05-03', parliament: 47 })[0]?.on_date
        ?.from,
    ).toBe('2022-05-21');
    expect(
      snapshot.search({ name: 'Broadbent', service_date: '2023-11-14' })[0]?.on_date?.party,
    ).toBe('Independent');
    expect(
      snapshot.search({ name: 'Bleyer', service_date: '2026-08-21' })[0]?.on_date,
    ).toMatchObject({ party: null, abbreviation: null });
    expect(snapshot.search({ name: 'Cara', service_date: '2020-06-01' })[0]?.on_date).toMatchObject(
      { party: 'Liberal Party of Australia', abbreviation: 'LIB' },
    );
    expect(snapshot.search({ name: 'Cara', service_date: '2021-06-01' })[0]?.on_date).toMatchObject(
      { party: null, abbreviation: null },
    );

    // Same-day party change: later-starting affiliation wins on 2023-11-14.
    expect(
      snapshot.search({ name: 'Broadbent', party: 'Liberal', service_date: '2023-11-13' }),
    ).toHaveLength(1);
    expect(
      snapshot.search({ name: 'Broadbent', party: 'Independent', service_date: '2023-11-13' }),
    ).toHaveLength(0);
    expect(
      snapshot.search({ name: 'Broadbent', party: 'Independent', service_date: '2023-11-14' }),
    ).toHaveLength(1);
    expect(
      snapshot.search({ name: 'Broadbent', party: 'Liberal', service_date: '2023-11-14' }),
    ).toHaveLength(0);

    // Transition day (2022-05-21 Kooyong): both outgoing and incoming holders match.
    expect(
      snapshot.search({ electorate: 'Kooyong', service_date: '2022-05-21' }).map((r) => r.phid),
    ).toEqual(['FKL', '297660']);

    // service_date + parliament + party must NOT clip by parliament bounds.
    expect(
      snapshot
        .search({
          electorate: 'Kooyong',
          parliament: 46,
          service_date: '2022-05-21',
          party: 'Liberal',
        })
        .map((r) => r.phid),
    ).toEqual(['FKL']);
    expect(
      snapshot
        .search({ parliament: 46, service_date: '2023-05-31', party: 'Liberal' })
        .map((r) => r.phid),
    ).toEqual(['SEN46']);

    // party_service gap: matches without party, does not fabricate affiliation with party.
    expect(
      snapshot.search({ name: 'Bleyer', service_date: '2026-08-21' }).map((r) => r.phid),
    ).toEqual(['25813']);
    expect(
      snapshot.search({ name: 'Bleyer', service_date: '2026-08-21', party: 'Greens' }),
    ).toEqual([]);
    expect(
      snapshot
        .search({ name: 'Bleyer', service_date: '2026-08-23', party: 'Greens' })
        .map((r) => r.phid),
    ).toEqual(['25813']);

    // OpenAustralia-only member checks matching dated seat_terms.
    expect(
      snapshot
        .search({ name: 'Cara', service_date: '2020-06-01', party: 'Liberal' })
        .map((r) => r.person_id),
    ).toEqual(['person/10003']);
    expect(snapshot.search({ name: 'Cara', service_date: '2021-06-01', party: 'Liberal' })).toEqual(
      [],
    );
    expect(
      snapshot.search({ name: 'Cara', service_date: '2021-06-01' }).map((r) => r.person_id),
    ).toEqual(['person/10003']);

    // sitting_now + service_date tests current membership only (does not restrict service to open row or party to today).
    expect(
      snapshot
        .search({
          sitting_now: true,
          service_date: '2020-01-01',
          house: 'senate',
          party: 'Liberal',
        })
        .map((r) => r.phid),
    ).toEqual(['A1']);
    expect(
      snapshot
        .search({
          sitting_now: false,
          service_date: '2020-01-01',
          house: 'senate',
          party: 'Liberal',
        })
        .map((r) => r.phid),
    ).toEqual(['SEN46']);
    // Same service row requirement: Ada was in Senate (not Representatives) on 2020-01-01.
    expect(
      snapshot.search({ name: 'Ada', service_date: '2020-01-01', house: 'representatives' }),
    ).toEqual([]);
    // Open term covers future dates.
    expect(
      snapshot.search({ name: 'Ryan', service_date: '2030-01-01' }).map((r) => r.phid),
    ).toEqual(['297660']);
  });
});
