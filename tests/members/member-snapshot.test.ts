/** @fileoverview Integration coverage for the daily member snapshot and its persistent cache. */
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { logger } from '@cyanheads/mcp-ts-core/utils';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MemberSnapshot } from '@/services/members/member-snapshot.js';
import { type MemberData, memberDataSchema } from '@/services/members/member-types.js';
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
});
