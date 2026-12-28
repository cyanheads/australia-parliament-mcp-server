/** @fileoverview Public search and member-activity contracts on the real indexed corpus. */
import { ChildProcess, spawn } from 'node:child_process';
import { PassThrough } from 'node:stream';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getMemberTool } from '@/mcp-server/tools/definitions/get-member.tool.js';
import { searchDivisionsTool } from '@/mcp-server/tools/definitions/search-divisions.tool.js';
import { searchSpeechesTool } from '@/mcp-server/tools/definitions/search-speeches.tool.js';
import type { MemberHistory } from '@/services/members/member-types.js';
import { getMembersService } from '@/services/members/members-service.js';
import { overlapsLoadedCoverage } from '@/services/mirror/member-activity.js';
import { searchDivisions, searchSpeeches } from '@/services/mirror/mirror-reader.js';
import { handbookUrl, membersUrl } from '../fixtures/parliament-sources.js';
import { dayUrl, sittingXml } from '../hansard/fixtures.js';
import {
  earlyHouse,
  lateHouse,
  parsedHouse,
  parsedSenate,
  senateDay,
  setupArchive,
} from './archive-setup.js';

type ContractResult = Awaited<ReturnType<typeof runToolContract>>;

vi.mock('node:child_process', { spy: true });

function stalledRead() {
  const child = Object.defineProperties(new ChildProcess(), {
    stdin: { value: new PassThrough() },
    stdout: { value: new PassThrough() },
  });
  const kill = vi.spyOn(child, 'kill').mockImplementation(() => {
    child.emit('close', null, 'SIGKILL');
    return true;
  });
  return { child, kill };
}

function contentText(result: ContractResult) {
  return result.content.flatMap((block) => (block.type === 'text' ? [block.text] : [])).join('\n');
}

function roundTrip(result: ContractResult) {
  expect(result.isError).not.toBe(true);
  const text = contentText(result);
  const block = /^```json\n([\s\S]+?)\n```/u.exec(text)?.[1];
  expect(block).toBeDefined();
  expect(JSON.parse(block ?? '')).toStrictEqual(result.structuredContent);
  if (text.includes(dayUrl)) expect(text.includes(`[${dayUrl}](<${dayUrl}>)`)).toBe(true);
}

function assertError(result: ContractResult, code: number, reason?: string) {
  expect(result.isError).toBe(true);
  expect(result.structuredContent).toMatchObject({ error: { code } });
  expect(contentText(result)).toMatch(/^Error: .+/u);
  if (reason) {
    expect(result.structuredContent).toMatchObject({
      error: { data: { reason, recovery: { hint: expect.any(String) } } },
    });
    expect(contentText(result)).toContain(reason);
    expect(contentText(result)).toMatch(/\bRecovery: .+/u);
  }
}

describe('parliament mirror tool contracts', () => {
  let archive: Awaited<ReturnType<typeof setupArchive>>;

  beforeEach(async () => {
    archive = await setupArchive(105);
  });

  afterEach(async () => {
    await archive.close();
  });

  it('distinguishes body, heading and conjunctive hits and returns the source excerpt', async () => {
    await archive.mirror.runSync({ mode: 'init' });
    const body = await runToolContract(searchSpeechesTool, {
      query: '"clean energy" invest* OR missing',
      order: 'relevance',
    });
    roundTrip(body);
    expect(body.structuredContent).toMatchObject({
      total: 1,
      rows: [
        {
          id: `representatives/${lateHouse}.1.3`,
          excerpt: 'match',
          text: 'Clean energy investment opened the debate.',
          cut_start: false,
          cut_end: true,
        },
      ],
    });

    const heading = await runToolContract(searchSpeechesTool, {
      query: 'Companion',
      venue: 'federation_chamber',
    });
    roundTrip(heading);
    expect(heading.structuredContent).toMatchObject({
      total: 1,
      rows: [
        {
          date: earlyHouse,
          excerpt: 'opening',
          text: 'Final statement.',
          venue: 'federation_chamber',
        },
      ],
      notices: [expect.stringContaining('omitted 1 indexed House sitting')],
    });

    const conjunction = await runToolContract(searchSpeechesTool, { query: 'clean missing' });
    roundTrip(conjunction);
    expect(conjunction.structuredContent).toMatchObject({ rows: [], total: 0, next_offset: null });
  });

  it('serves a burst of searches and member activity through the same two slots', async () => {
    await archive.mirror.runSync({ mode: 'init' });
    const results = await Promise.all([
      ...Array.from({ length: 6 }, () => runToolContract(searchSpeechesTool, { query: 'clean' })),
      runToolContract(searchDivisionsTool, {}),
      runToolContract(getMemberTool, { ids: ['A1'] }),
    ]);
    for (const result of results) roundTrip(result);
    expect(results.at(-1)?.structuredContent).toMatchObject({
      results: [{ id: 'A1', activity: { speech_count: 2, division_count: 1 } }],
    });
  });

  it('shares SQLite read slots across both tools and recovers after cancellation', async () => {
    await archive.mirror.runSync({ mode: 'init' });
    const cancel = new AbortController();
    const speechRead = stalledRead();
    const divisionRead = stalledRead();
    let twoStarted: () => void = () => {};
    const started = new Promise<void>((resolve) => {
      twoStarted = resolve;
    });
    const start = vi
      .mocked(spawn)
      .mockReturnValueOnce(speechRead.child)
      .mockImplementationOnce(() => {
        twoStarted();
        return divisionRead.child;
      });
    const first = runToolContract(searchSpeechesTool, {}, { context: { signal: cancel.signal } });
    const second = runToolContract(searchDivisionsTool, {}, { context: { signal: cancel.signal } });
    const waiting: Promise<ContractResult>[] = [];
    try {
      await Promise.race([
        started,
        first.then(() => {
          throw new Error('Search returned without a read process');
        }),
      ]);
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
      for (let i = 0; i < 7; i++) waiting.push(runToolContract(searchSpeechesTool, {}));
      const activity = runToolContract(getMemberTool, { ids: ['A1'] });
      waiting.push(activity);
      await vi.advanceTimersByTimeAsync(0);
      for (const tool of [searchSpeechesTool, searchDivisionsTool]) {
        const busy = await runToolContract(tool, {});
        assertError(busy, JsonRpcErrorCode.ServiceUnavailable, 'mirror_busy');
        expect(busy.structuredContent).toMatchObject({ error: { data: { retryable: true } } });
      }
      const saturated = await runToolContract(getMemberTool, { ids: ['A1'] });
      await vi.advanceTimersByTimeAsync(10_000);
      for (const member of [saturated, await activity]) {
        roundTrip(member);
        expect(member.structuredContent).toMatchObject({
          results: [{ id: 'A1', found: true, activity: null }],
          notices: [expect.stringContaining('mirror is busy')],
        });
      }
      for (const expired of await Promise.all(waiting.slice(0, 7)))
        assertError(expired, JsonRpcErrorCode.ServiceUnavailable, 'mirror_busy');
      expect(start).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
      cancel.abort();
      await Promise.allSettled([first, second, ...waiting]);
    }
    expect(speechRead.kill).toHaveBeenCalledWith('SIGKILL');
    expect(divisionRead.kill).toHaveBeenCalledWith('SIGKILL');
    for (const cancelled of await Promise.all([first, second]))
      assertError(cancelled, JsonRpcErrorCode.RequestCancelled);
    roundTrip(await runToolContract(searchDivisionsTool, {}));
  });

  it.each([searchSpeechesTool, searchDivisionsTool])(
    'times out stalled SQLite reads for $name',
    async (tool) => {
      await archive.mirror.runSync({ mode: 'init' });
      // Warm the request's real snapshot before the read deadline timer is faked.
      roundTrip(await runToolContract(searchSpeechesTool, {}));
      const stalled = stalledRead();
      let onSpawn: () => void = () => {};
      const spawned = new Promise<void>((resolve) => {
        onSpawn = resolve;
      });
      vi.mocked(spawn).mockImplementationOnce(() => {
        onSpawn();
        return stalled.child;
      });
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      try {
        const pending = runToolContract(tool, {});
        await spawned;
        await vi.runAllTimersAsync();
        const result = await pending;
        assertError(result, JsonRpcErrorCode.Timeout, 'mirror_timeout');
        expect(result.structuredContent).toMatchObject({ error: { data: { retryable: true } } });
        expect(stalled.kill).toHaveBeenCalledOnce();
      } finally {
        vi.useRealTimers();
      }
      roundTrip(await runToolContract(tool, {}));
    },
  );

  it('finds distinct title-only bill tags on speeches and divisions', async () => {
    const xml = sittingXml(earlyHouse)
      .replace(
        '</bill></bills>',
        '</bill><bill id="">Supply Bill</bill><bill>Second Supply Bill</bill></bills>',
      )
      .replace('>Division Bill</bill>', '>Division Bill</bill><bill>Emergency Supply Bill</bill>');
    archive.routes.set(`${parsedHouse}${earlyHouse}.xml`, () => new Response(xml));
    await archive.mirror.runSync({ mode: 'init' });
    for (const [bill, total, offset, limit] of [
      ['Second Supply', 1, 0, 1000],
      ['Second Supply', 1, 2, 1],
      ['Unrelated Title', 0, 0, 1],
    ] as const) {
      const result = await runToolContract(searchSpeechesTool, { bill, offset, limit });
      roundTrip(result);
      expect(result.structuredContent).toMatchObject({
        total,
        next_offset: null,
        rows: total && !offset ? [{ id: `representatives/${earlyHouse}.1.1` }] : [],
      });
      if (limit > 100)
        expect(contentText(result)).toContain('This page is limited to 100 records.');
      if (offset) expect(contentText(result)).toContain('Offset 2 is past the last record.');
    }
    const division = await runToolContract(searchDivisionsTool, { bill: 'Emergency Supply' });
    roundTrip(division);
    expect(division.structuredContent).toMatchObject({
      total: 1,
      rows: [{ date: earlyHouse, number: 9 }],
    });
    const invalid = await runToolContract(searchSpeechesTool, {
      bill: 'Second Supply',
      offset: -1,
    });
    assertError(invalid, JsonRpcErrorCode.InvalidParams);
  });

  it('applies historical party, speaker and bill filters before paging', async () => {
    await archive.mirror.runSync({ mode: 'init' });
    const liberal = await runToolContract(searchSpeechesTool, {
      speaker: 'person/10001',
      party: 'LIB',
      bill: 'R1234',
      house: 'representatives',
      include_full_text: true,
    });
    roundTrip(liberal);
    expect(liberal.structuredContent).toMatchObject({
      total: 1,
      rows: [
        {
          id: `representatives/${earlyHouse}.1.1`,
          date: earlyHouse,
          party: 'Liberal Party of Australia',
          term_id: 'member/20001',
          excerpt: null,
          cut_start: false,
          cut_end: false,
          text: expect.stringContaining('Next line.'),
        },
      ],
    });

    const independent = await runToolContract(searchSpeechesTool, {
      speaker: 'A1',
      party: 'IND',
      bill: 'First Bill',
      limit: 1,
      from: '2024-01-01',
    });
    roundTrip(independent);
    expect(independent.structuredContent).toMatchObject({
      total: 1,
      next_offset: null,
      rows: [
        { date: lateHouse, party: 'Independent', office_code: 'SPK', term_id: 'member/20002' },
      ],
    });

    const unknownBill = await runToolContract(searchSpeechesTool, { bill: 'r999999' });
    roundTrip(unknownBill);
    expect(unknownBill.structuredContent).toMatchObject({
      rows: [],
      total: 0,
      notices: [expect.stringContaining('Try words from the bill title')],
    });
  });

  it('resolves common party aliases and rejects unknown and ambiguous speech selectors', async () => {
    assertError(
      await runToolContract(searchSpeechesTool, { party: 'ZZZ-unlisted' }),
      JsonRpcErrorCode.ServiceUnavailable,
      'mirror_initializing',
    );
    await archive.mirror.runSync({ mode: 'init' });
    const result = await runToolContract(searchSpeechesTool, {
      party: 'Liberal',
      speaker: 'A1',
      until: '2023-12-31',
    });
    roundTrip(result);
    expect(result.structuredContent).toMatchObject({
      rows: [{ id: `representatives/${earlyHouse}.1.1`, party: 'Liberal Party of Australia' }],
      total: 1,
    });
    const empty = await runToolContract(searchSpeechesTool, {
      party: 'Liberal',
      speaker: 'A1',
      from: '2024-01-01',
    });
    roundTrip(empty);
    expect(empty.structuredContent).toMatchObject({ rows: [], total: 0 });
    for (const [party, reason] of [
      ['ZZZ-unlisted', 'unknown_party'],
      ['Country Liberal Party', 'ambiguous_party'],
    ]) {
      const error = await runToolContract(searchSpeechesTool, { party });
      assertError(error, JsonRpcErrorCode.ValidationError, reason);
      expect(contentText(error)).toMatch(/auparl_list_reference.*parties/u);
    }
  });

  it('reports the 100-row cap and stable continuation and empty offsets', async () => {
    await archive.mirror.runSync({ mode: 'init' });
    const filter = { from: lateHouse, until: lateHouse, house: 'representatives' } as const;
    const first = await runToolContract(searchSpeechesTool, { ...filter, limit: 110 });
    roundTrip(first);
    const firstPage = searchSpeechesTool.output.parse(first.structuredContent);
    expect(firstPage.rows).toHaveLength(100);
    expect(firstPage).toMatchObject({
      total: 108,
      next_offset: 100,
      notices: [
        'This page is limited to 100 records. Follow the continuation for additional records.',
      ],
    });
    expect(firstPage.rows.at(-1)?.id).toBe(`representatives/${lateHouse}.3.96`);

    const next = await runToolContract(searchSpeechesTool, { ...filter, offset: 100, limit: 110 });
    roundTrip(next);
    const nextPage = searchSpeechesTool.output.parse(next.structuredContent);
    expect(nextPage.rows.map(({ id }) => id)).toEqual(
      Array.from({ length: 8 }, (_, index) => `representatives/${lateHouse}.3.${index + 97}`),
    );
    expect(nextPage).toMatchObject({
      total: 108,
      next_offset: null,
      notices: ['This page is limited to 100 records.'],
    });

    const past = await runToolContract(searchSpeechesTool, { ...filter, offset: 200 });
    roundTrip(past);
    expect(past.structuredContent).toMatchObject({
      rows: [],
      total: 108,
      next_offset: null,
      notices: [expect.stringContaining('Offset 200')],
    });
  });

  it('distinguishes recorded votes, paired members, abstention and lack of service across pages', async () => {
    await archive.mirror.runSync({ mode: 'init' });
    const first = await runToolContract(searchDivisionsTool, {
      bill: 'r1234',
      heading: 'question motions',
      member: 'A1',
      limit: 2,
    });
    roundTrip(first);
    expect(first.structuredContent).toMatchObject({
      total: 4,
      next_offset: 2,
      rows: [
        { date: senateDay, member_vote: 'not_a_member' },
        {
          date: lateHouse,
          number: 9,
          member_vote: 'paired',
          party_tallies: [{ party: 'Liberal Party of Australia', ayes: 0, noes: 1 }],
        },
      ],
    });

    const second = await runToolContract(searchDivisionsTool, {
      bill: 'Division Bill',
      member: 'person/10001',
      offset: 2,
    });
    roundTrip(second);
    expect(second.structuredContent).toMatchObject({
      total: 4,
      next_offset: null,
      rows: [
        { date: lateHouse, number: 10, member_vote: 'did_not_vote' },
        {
          date: earlyHouse,
          member_vote: 'aye',
          party_tallies: [{ party: 'Liberal Party of Australia', ayes: 1, noes: 1 }],
        },
      ],
    });

    const unknown = await runToolContract(searchDivisionsTool, {
      member: 'Missing Person',
      limit: 101,
      offset: 8,
    });
    roundTrip(unknown);
    expect(unknown.structuredContent).toMatchObject({
      rows: [],
      total: 0,
      next_offset: null,
      notices: expect.arrayContaining([
        expect.stringContaining('No member matched'),
        expect.stringContaining('Offset 8'),
        expect.stringContaining('limited to 100'),
      ]),
    });
  });

  it('adds activity only when ready and counts recorded votes across a member’s seat terms', async () => {
    const cold = await runToolContract(getMemberTool, { ids: ['A1'] });
    roundTrip(cold);
    expect(cold.structuredContent).toMatchObject({
      results: [{ id: 'A1', found: true, activity: null }],
      notices: [expect.stringContaining('mirror initialization')],
    });
    await archive.mirror.runSync({ mode: 'init' });
    const ready = await runToolContract(getMemberTool, { ids: ['person/10001'] });
    roundTrip(ready);
    expect(ready.structuredContent).toMatchObject({
      results: [
        {
          found: true,
          activity: {
            speech_count: 2,
            first_speech: earlyHouse,
            last_speech: lateHouse,
            division_count: 1,
            first_division: earlyHouse,
            last_division: earlyHouse,
          },
        },
      ],
    });
  });

  it('uses one read slot for a member batch and preserves each requested position', async () => {
    await archive.mirror.runSync({ mode: 'init' });
    const reads = vi.mocked(spawn);
    reads.mockClear();
    const response = await runToolContract(getMemberTool, {
      ids: ['A1', 'ZZZZ', 'member/20002', 'A1'],
    });
    roundTrip(response);
    expect(response.structuredContent).toMatchObject({
      results: [
        { id: 'A1', activity: { speech_count: 2, division_count: 1 } },
        { id: 'ZZZZ', found: false },
        { id: 'member/20002', activity: { speech_count: 2, division_count: 1 } },
        { id: 'A1', activity: { speech_count: 2, division_count: 1 } },
      ],
    });
    expect(reads).toHaveBeenCalledTimes(1);
  });

  it('filters recorded votes before counting and paging', async () => {
    await archive.mirror.runSync({ mode: 'init' });
    const filter = {
      member: 'A1',
      vote: ['aye' as const, 'paired' as const],
      house: 'representatives',
      bill: 'r1234',
    };
    for (const [offset, day, side, next] of [
      [0, lateHouse, 'paired', 1],
      [1, earlyHouse, 'aye', null],
    ] as const) {
      const response = await runToolContract(searchDivisionsTool, { ...filter, offset, limit: 1 });
      roundTrip(response);
      expect(response.structuredContent).toMatchObject({
        total: 2,
        next_offset: next,
        rows: [{ date: day, member_vote: side }],
      });
    }
    const term = await runToolContract(searchDivisionsTool, { ...filter, member: 'member/20001' });
    roundTrip(term);
    expect(term.structuredContent).toMatchObject({ total: 1, rows: [{ member_vote: 'aye' }] });
    const past = await runToolContract(searchDivisionsTool, { ...filter, offset: 2, limit: 101 });
    roundTrip(past);
    expect(past.structuredContent).toMatchObject({ total: 2, rows: [], next_offset: null });
    expect(contentText(past)).toContain('Offset 2');
    const empty = await runToolContract(searchDivisionsTool, { ...filter, vote: ['no'] });
    roundTrip(empty);
    expect(empty.structuredContent).toMatchObject({ total: 0, rows: [], next_offset: null });
    // The fixture records the same senator as a no voter and a pair in this division.
    for (const vote of ['no', 'paired'] as const) {
      const conflict = await runToolContract(searchDivisionsTool, {
        member: 'lord/30001',
        vote: [vote],
        house: 'representatives',
        from: earlyHouse,
        until: earlyHouse,
      });
      roundTrip(conflict);
      expect(conflict.structuredContent).toMatchObject(
        vote === 'no' ? { total: 1, rows: [{ member_vote: 'no' }] } : { total: 0, rows: [] },
      );
    }
    assertError(
      await runToolContract(searchDivisionsTool, { vote: ['aye'] }),
      JsonRpcErrorCode.ValidationError,
      'vote_requires_member',
    );
    assertError(
      await runToolContract(searchDivisionsTool, { member: 'A1', vote: [] }),
      JsonRpcErrorCode.InvalidParams,
    );
    expect(
      searchDivisionsTool.input.safeParse({ member: 'A1', vote: ['did_not_vote'] }).success,
    ).toBe(false);
    for (const vote of ['', '   ']) {
      expect(searchDivisionsTool.input.safeParse({ member: 'A1', vote }).success).toBe(false);
    }
  });

  it.each(['cancel', 'timeout'] as const)(
    'releases the member read slot after %s',
    async (mode) => {
      await archive.mirror.runSync({ mode: 'init' });
      const input = { ids: ['A1'] };
      roundTrip(await runToolContract(getMemberTool, input));
      const stalled = stalledRead();
      const spawned = Promise.withResolvers<void>();
      vi.mocked(spawn).mockImplementationOnce(() => {
        spawned.resolve();
        return stalled.child;
      });
      const controller = new AbortController();
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      try {
        const pending = runToolContract(getMemberTool, input, {
          context: { signal: controller.signal },
        });
        await Promise.race([
          spawned.promise,
          pending.then(() => {
            throw new Error('Activity returned before a worker started');
          }),
        ]);
        if (mode === 'cancel') {
          controller.abort();
          assertError(await pending, JsonRpcErrorCode.RequestCancelled);
        } else {
          await vi.runAllTimersAsync();
          const result = await pending;
          roundTrip(result);
          expect(result.structuredContent).toMatchObject({
            results: [{ id: 'A1', found: true, activity: null }],
            notices: [expect.stringMatching(/timed out.*fewer IDs/iu)],
          });
        }
        expect(stalled.kill).toHaveBeenCalledWith('SIGKILL');
      } finally {
        vi.useRealTimers();
      }
      const recovered = await runToolContract(getMemberTool, input);
      roundTrip(recovered);
      expect(recovered.structuredContent).toMatchObject({
        results: [{ id: 'A1', found: true, activity: { speech_count: 2, division_count: 1 } }],
      });
    },
  );

  it('degrades SQLITE_BUSY to activity: null on get_member but propagates worker crashes', async () => {
    await archive.mirror.runSync({ mode: 'init' });
    const mockWorkerReply = (reply: object) => {
      const stdin = new PassThrough();
      const stdout = new PassThrough();
      const child = Object.defineProperties(new ChildProcess(), {
        stdin: { value: stdin },
        stdout: { value: stdout },
      });
      stdin.on('finish', () => {
        stdout.end(JSON.stringify(reply));
        child.emit('close', 0, null);
      });
      return child;
    };
    vi.mocked(spawn).mockReturnValueOnce(mockWorkerReply({ state: 'busy' }));
    const busy = await runToolContract(getMemberTool, { ids: ['A1'] });
    roundTrip(busy);
    expect(busy.structuredContent).toMatchObject({
      results: [{ id: 'A1', found: true, activity: null }],
      notices: [expect.stringContaining('mirror is busy')],
    });

    vi.mocked(spawn).mockReturnValueOnce(mockWorkerReply({ state: 'failed' }));
    const crashed = await runToolContract(getMemberTool, { ids: ['A1'] });
    assertError(crashed, JsonRpcErrorCode.InternalError);
  });

  it('matches heading and bill words as whole tokens and trailing-* prefixes without substring over-matching', async () => {
    const xml = sittingXml(earlyHouse)
      .replace(
        '<major-heading id="uk.org.publicwhip/debate/2023-06-01.1.0">Motions</major-heading>',
        '<major-heading id="uk.org.publicwhip/debate/2023-06-01.1.0">Selection of Bills Committee; Report</major-heading>',
      )
      .replace(
        '<minor-heading id="uk.org.publicwhip/debate/2023-06-01.1.2">Question put</minor-heading>',
        '<minor-heading id="uk.org.publicwhip/debate/2023-06-01.1.2">Child Support — O\'Brien &amp; Café</minor-heading>',
      )
      .replace(
        '>First Bill</bill>',
        '>Opening the Doors of Opportunity Bill</bill><bill>Child Support Act</bill>',
      )
      .replace('>Division Bill</bill>', '>Child Support (COVID-19 (No. 2)) Bill</bill>')
      .replace(
        '<major-heading id="uk.org.publicwhip/debate/2023-06-01.2.0">Statements; Companion Business</major-heading>',
        '<major-heading id="uk.org.publicwhip/debate/2023-06-01.2.0">Port of Darwin; Members\' Interests foo_bar</major-heading>',
      );
    archive.routes.set(`${parsedHouse}${earlyHouse}.xml`, () => new Response(xml));
    const lateXml = sittingXml(lateHouse)
      .replace(
        '<major-heading id="uk.org.publicwhip/debate/2024-06-04.1.0">Motions</major-heading>',
        '<major-heading id="uk.org.publicwhip/debate/2024-06-04.1.0">Portfolio Statements</major-heading>',
      )
      .replace('>First Bill</bill>', '>Port Access Bill</bill>')
      .replace('>Division Bill</bill>', '>Port Access Bills</bill>');
    archive.routes.set(`${parsedHouse}${lateHouse}.xml`, () => new Response(lateXml));
    await archive.mirror.runSync({ mode: 'init' });

    // Whole word "port" must not match Report, Support, or Opportunity
    const speechPort = await runToolContract(searchSpeechesTool, {
      heading: 'port',
      from: earlyHouse,
      until: lateHouse,
    });
    roundTrip(speechPort);
    expect(speechPort.structuredContent).toMatchObject({
      total: 1,
      rows: [{ id: `representatives/${earlyHouse}.2.1` }],
    });

    const divPort = await runToolContract(searchDivisionsTool, {
      heading: 'port',
      from: earlyHouse,
      until: lateHouse,
    });
    roundTrip(divPort);
    expect(divPort.structuredContent).toMatchObject({ total: 0, rows: [] });

    // Trailing * matches prefix "Portfolio" as well as "Port"
    const speechPortPrefix = await runToolContract(searchSpeechesTool, {
      heading: 'port*',
      from: earlyHouse,
      until: lateHouse,
    });
    roundTrip(speechPortPrefix);
    expect(speechPortPrefix.structuredContent).toMatchObject({ total: 3 });

    // Bill whole-word vs prefix vs same-bill multi-word
    const billPort = await runToolContract(searchDivisionsTool, {
      bill: 'port',
      from: earlyHouse,
      until: lateHouse,
    });
    roundTrip(billPort);
    expect(billPort.structuredContent).toMatchObject({
      total: 1,
      rows: [{ date: lateHouse }],
    });
    const billPlural = await runToolContract(searchDivisionsTool, {
      bill: 'bill*',
      from: earlyHouse,
      until: lateHouse,
    });
    roundTrip(billPlural);
    expect(billPlural.structuredContent).toMatchObject({ total: 2 });
    const billCrossRow = await runToolContract(searchSpeechesTool, {
      bill: 'Opportunity Support',
      from: earlyHouse,
      until: earlyHouse,
    });
    roundTrip(billCrossRow);
    expect(billCrossRow.structuredContent).toMatchObject({ total: 0, rows: [] });

    // Punctuation, diacritics, apostrophes, hyphens, underscores
    for (const heading of ['report', 'cafe', "O'Brien", 'Members', 'foo', 'bar', 'foo_bar']) {
      const res = await runToolContract(searchSpeechesTool, {
        heading,
        from: earlyHouse,
        until: earlyHouse,
      });
      roundTrip(res);
      expect(searchSpeechesTool.output.parse(res.structuredContent).total).toBeGreaterThan(0);
    }
    const covidBill = await runToolContract(searchDivisionsTool, {
      bill: 'COVID-19 (No. 2)',
      from: earlyHouse,
      until: earlyHouse,
    });
    roundTrip(covidBill);
    expect(covidBill.structuredContent).toMatchObject({ total: 1 });
  });

  it('returns zero rows with field-specific syntax notices for malformed heading and bill filters', async () => {
    // Malformed filters still honor mirror_initializing before returning an empty page.
    for (const [tool, filter] of [
      [searchSpeechesTool, { heading: 'bill**' }],
      [searchDivisionsTool, { heading: 'Third*Reading' }],
    ] as const) {
      assertError(
        await runToolContract(tool, filter),
        JsonRpcErrorCode.ServiceUnavailable,
        'mirror_initializing',
      );
    }

    await archive.mirror.runSync({ mode: 'init' });

    // End-to-end tool contract round-trips (real SQLite worker + content[]/structuredContent parity).
    for (const [tool, filter, fieldPattern, example] of [
      [
        searchDivisionsTool,
        { heading: 'Third*Reading', limit: 1 },
        /heading.*Third Read\*/iu,
        'Third Read*',
      ],
      [
        searchSpeechesTool,
        { heading: 'bill**', limit: 1 },
        /heading.*Third Read\*/iu,
        'Third Read*',
      ],
      [
        searchDivisionsTool,
        { bill: 'Third*Reading', limit: 1 },
        /bill.*r7554.*Third Read\*/iu,
        'r7554',
      ],
      [
        searchSpeechesTool,
        { bill: 'foo-\u0301*', limit: 1 },
        /bill.*r7554.*Third Read\*/iu,
        'r7554',
      ],
    ] as const) {
      const res = await runToolContract(tool, filter);
      roundTrip(res);
      expect(res.structuredContent).toMatchObject({
        total: 0,
        rows: [],
        next_offset: null,
        notices: [expect.stringMatching(fieldPattern)],
      });
      expect(contentText(res)).toContain(example);
    }

    // Exhaustive matrix of every shape rejected by compileTokenFilter across both fields and both searches.
    const members = await getMembersService().snapshot(AbortSignal.timeout(5_000));
    const latestLoaded = { representatives: lateHouse, senate: senateDay };
    const captureReader = {
      async read(query: unknown) {
        // Confirm malformed filters compile to WHERE 0 and never broaden into a browse.
        if (query && typeof query === 'object' && 'count' in query) {
          const sql = String((query as { count: [string] }).count[0]);
          expect(sql).toMatch(/\bWHERE\b.*\b0\b/u);
        }
        return { state: 'ready' as const, rows: [], total: 0, unknown: 0, latestLoaded };
      },
      async close() {},
    };
    const rejectedShapes = [
      '???',
      '---',
      '*',
      '*port',
      'a*b',
      'Third*Reading',
      'bill**',
      'no.*',
      'port *',
      'foo-\u0301*',
    ];
    for (const value of rejectedShapes) {
      for (const search of [searchSpeeches, searchDivisions] as const) {
        const headingRes = await search(
          captureReader,
          { heading: value, limit: 1, offset: 0 },
          members,
        );
        expect(headingRes, `heading=${value}`).toMatchObject({
          total: 0,
          rows: [],
          next_offset: null,
          notices: [expect.stringMatching(/heading.*Third Read\*/iu)],
        });
        const billRes = await search(captureReader, { bill: value, limit: 1, offset: 0 }, members);
        expect(billRes, `bill=${value}`).toMatchObject({
          total: 0,
          rows: [],
          next_offset: null,
          notices: [expect.stringMatching(/bill.*r7554.*Third Read\*/iu)],
        });
      }
    }
  });

  it('combines syntax notices with coverage and unresolved members', async () => {
    await archive.mirror.runSync({ mode: 'init' });
    for (const tool of [searchSpeechesTool, searchDivisionsTool] as const) {
      const both = await runToolContract(tool, {
        heading: 'Third*Reading',
        bill: 'bill**',
        from: '2005-01-01',
        limit: 1,
      });
      roundTrip(both);
      expect(both.structuredContent).toMatchObject({
        total: 0,
        rows: [],
        next_offset: null,
        notices: expect.arrayContaining([
          expect.stringContaining('2006-02-07'),
          expect.stringMatching(/heading.*Third Read\*/iu),
          expect.stringMatching(/bill.*r7554/iu),
        ]),
      });
    }

    // Unresolved speaker/member early returns still surface malformed heading/bill notices.
    const unresolvedSpeech = await runToolContract(searchSpeechesTool, {
      speaker: 'Missing Person',
      heading: 'bill**',
    });
    roundTrip(unresolvedSpeech);
    expect(unresolvedSpeech.structuredContent).toMatchObject({
      total: 0,
      rows: [],
      next_offset: null,
      notices: expect.arrayContaining([
        expect.stringContaining('No member matched'),
        expect.stringMatching(/heading.*Third Read\*/iu),
      ]),
    });
    const unresolvedDiv = await runToolContract(searchDivisionsTool, {
      member: 'Missing Person',
      bill: 'Third*Reading',
    });
    roundTrip(unresolvedDiv);
    expect(unresolvedDiv.structuredContent).toMatchObject({
      total: 0,
      rows: [],
      next_offset: null,
      notices: expect.arrayContaining([
        expect.stringContaining('No member matched'),
        expect.stringMatching(/bill.*r7554/iu),
      ]),
    });
  });

  it.each([searchSpeechesTool, searchDivisionsTool])(
    '$name distinguishes valid filters and blank omission from malformed syntax',
    async (tool) => {
      await archive.mirror.runSync({ mode: 'init' });
      const validZeroHeading = await runToolContract(tool, { heading: 'UnrelatedHeadingWord' });
      roundTrip(validZeroHeading);
      expect(validZeroHeading.structuredContent).toMatchObject({
        total: 0,
        rows: [],
        notices: [
          expect.stringMatching(
            tool === searchSpeechesTool
              ? /^No speeches matched these filters\..*heading\./u
              : /^No divisions matched these filters\. Use fewer or broader words in heading\.$/u,
          ),
        ],
      });
      expect(contentText(validZeroHeading)).not.toContain('unsupported syntax');
      expect(contentText(validZeroHeading)).not.toContain('UnrelatedHeadingWord');

      const validZeroBill = await runToolContract(tool, { bill: 'UnrelatedBillWord' });
      roundTrip(validZeroBill);
      expect(validZeroBill.structuredContent).toMatchObject({
        total: 0,
        rows: [],
        notices: [
          expect.stringMatching(
            tool === searchSpeechesTool
              ? /^No speeches matched these filters\..*bill\./u
              : /^No divisions matched these filters\. Use fewer or broader words in bill\.$/u,
          ),
        ],
      });
      expect(contentText(validZeroBill)).not.toContain('unsupported syntax');
      expect(contentText(validZeroBill)).not.toContain('UnrelatedBillWord');

      const validBillId = await runToolContract(tool, { bill: 'r999999' });
      roundTrip(validBillId);
      expect(validBillId.structuredContent).toMatchObject({
        total: 0,
        rows: [],
        notices: [
          'No proceedings matched that bill ID with these filters. Try words from the bill title.',
        ],
      });

      const strayPunctuation = await runToolContract(tool, { heading: 'Motions ???' });
      roundTrip(strayPunctuation);
      expect(
        (strayPunctuation.structuredContent as { total: number; notices: string[] }).total,
      ).toBeGreaterThan(0);
      expect(strayPunctuation.structuredContent).toMatchObject({ notices: [] });

      const blankInput = await runToolContract(tool, { heading: '   ', bill: '' });
      roundTrip(blankInput);
      expect(
        (blankInput.structuredContent as { total: number; notices: string[] }).total,
      ).toBeGreaterThan(0);
      expect(blankInput.structuredContent).toMatchObject({ notices: [] });
    },
  );

  it('matches same-person same-house rows tagged under another term within the selected term window', async () => {
    // Configure Ada McKay with a same-day House transition (member/20001 -> member/20002 on 2024-06-04),
    // and tag the 2024-06-04 speech & division with the stale prior term member/20001.
    const prefix = 'uk.org.publicwhip/';
    archive.routes.set(
      `${membersUrl}representatives.xml`,
      () =>
        new Response(`<members>
      <member id="${prefix}member/20001" house="representatives" division="Bay" firstname="Ada" lastname="McKay" fromdate="2022-05-21" todate="${lateHouse}" party="Liberal Party" fromwhy="general_election" towhy="changed_party"/>
      <member id="${prefix}member/20002" house="representatives" division="Bay" firstname="Ada" lastname="McKay" fromdate="${lateHouse}" todate="9999-12-31" party="SPK" fromwhy="changed_party" towhy="still_in_office"/>
      <member id="${prefix}member/20003" house="representatives" division="Bay" firstname="Cara" lastname="O’Neill" fromdate="2019-05-18" todate="2022-05-20" party="Liberal Party" fromwhy="general_election" towhy="general_election"/>
    </members>`),
    );
    const staleLateHouse = sittingXml(lateHouse, 'representatives')
      .replace('Opening paragraph.', 'Clean energy investment opened the debate.')
      .replace('Read <span', 'UniqueStaleTermSpeech <span');
    // Also tag a Senate speech & division on senateDay (2024-06-05, inside member/20002's dates)
    // with Ada's old Senate term lord/30002 to prove cross-house isolation.
    const crossHouseSenate = sittingXml(senateDay, 'senate')
      .replace('member/20001" speakername="Ms McKay"', 'lord/30002" speakername="Senator McKay"')
      .replace('member/20001">Ms McKay', 'lord/30002">Senator McKay');
    archive.routes.set(`${parsedHouse}${lateHouse}.xml`, () => new Response(staleLateHouse));
    archive.routes.set(`${parsedSenate}${senateDay}.xml`, () => new Response(crossHouseSenate));
    await archive.mirror.runSync({ mode: 'init' });

    // On transition day lateHouse (2024-06-04), later-starting member/20002 matches stale-tagged member/20001 rows,
    // while preserving the source term_id on returned rows.
    const divActive = await runToolContract(searchDivisionsTool, {
      member: 'member/20002',
      house: 'representatives',
      from: lateHouse,
      until: lateHouse,
    });
    roundTrip(divActive);
    expect(divActive.structuredContent).toMatchObject({
      total: 1,
      rows: [{ date: lateHouse, member_vote: 'aye' }],
    });

    const divVoteActive = await runToolContract(searchDivisionsTool, {
      member: 'member/20002',
      vote: ['aye'],
      house: 'representatives',
    });
    roundTrip(divVoteActive);
    expect(divVoteActive.structuredContent).toMatchObject({
      total: 1,
      rows: [{ date: lateHouse, member_vote: 'aye' }],
    });

    // Prior term member/20001 owns earlyHouse (2023-06-01), NOT the transition day lateHouse (2024-06-04).
    const divPriorOnTransition = await runToolContract(searchDivisionsTool, {
      member: 'member/20001',
      house: 'representatives',
      from: lateHouse,
      until: lateHouse,
    });
    roundTrip(divPriorOnTransition);
    expect(divPriorOnTransition.structuredContent).toMatchObject({
      total: 1,
      rows: [{ date: lateHouse, member_vote: 'not_a_member' }],
    });
    const divPriorVote = await runToolContract(searchDivisionsTool, {
      member: 'member/20001',
      vote: ['aye'],
      house: 'representatives',
    });
    roundTrip(divPriorVote);
    expect(divPriorVote.structuredContent).toMatchObject({
      total: 1,
      rows: [{ date: earlyHouse, member_vote: 'aye' }],
    });

    // Speech search browse AND FTS text query WITHOUT from/until/house/party (exercises needsSitting!).
    const speechBrowse = await runToolContract(searchSpeechesTool, { speaker: 'member/20002' });
    roundTrip(speechBrowse);
    expect(speechBrowse.structuredContent).toMatchObject({
      total: 1,
      rows: [{ id: `representatives/${lateHouse}.1.1`, term_id: 'member/20001' }],
    });
    const speechTextNoDates = await runToolContract(searchSpeechesTool, {
      speaker: 'member/20002',
      query: 'UniqueStaleTermSpeech',
    });
    roundTrip(speechTextNoDates);
    expect(speechTextNoDates.structuredContent).toMatchObject({
      total: 1,
      rows: [{ id: `representatives/${lateHouse}.1.1`, term_id: 'member/20001' }],
    });
    const speechPriorText = await runToolContract(searchSpeechesTool, {
      speaker: 'member/20001',
      query: 'UniqueStaleTermSpeech',
    });
    roundTrip(speechPriorText);
    expect(speechPriorText.structuredContent).toMatchObject({ total: 0, rows: [] });

    // Cross-house isolation: member/20002 must never match Senate rows tagged lord/30002 even though senateDay >= 2024-06-04.
    const crossDiv = await runToolContract(searchDivisionsTool, {
      member: 'member/20002',
      house: 'senate',
      from: senateDay,
      until: senateDay,
    });
    roundTrip(crossDiv);
    expect(crossDiv.structuredContent).toMatchObject({
      total: 1,
      rows: [{ date: senateDay, member_vote: 'not_a_member' }],
    });
    const crossVote = await runToolContract(searchDivisionsTool, {
      member: 'member/20002',
      vote: ['aye'],
      house: 'senate',
    });
    roundTrip(crossVote);
    expect(crossVote.structuredContent).toMatchObject({ total: 0, rows: [] });

    // Person/PHID selector still spans all terms across houses unchanged.
    const personSpeeches = await runToolContract(searchSpeechesTool, { speaker: 'A1' });
    roundTrip(personSpeeches);
    expect(personSpeeches.structuredContent).toMatchObject({ total: 3 });
  });

  it('reports null activity and missing-link notices for coverage-overlapping unlinked members without affecting linked, pre-2006, or post-coverage members', async () => {
    archive.routes.set(`${handbookUrl}individuals?page=2`, () =>
      Response.json({
        value: [
          {
            PHID: 'B2',
            GivenName: 'Ben',
            FamilyName: 'McKay',
            DisplayName: 'Ben McKay',
            InCurrentParliament: 'True',
            Party: 'Liberal Party of Australia',
            PartyAbbrev: 'LIB',
            MPorSenator: ['Senator'],
            SenateState: 'Queensland',
            ServiceHistory_Start: '2022-05-21',
            RepresentedParliaments: [47],
            PartyParliamentaryService: [
              {
                DateStart: '2022-05-21',
                SecondaryService: [{ ValueID: 4, DateStart: '2022-05-21' }],
              },
            ],
          },
          // Unlinked member whose Senate service starts on senateDay (2024-06-05), overlapping loaded coverage.
          {
            PHID: 'U1',
            GivenName: 'Unlinked',
            FamilyName: 'Current',
            DisplayName: 'Unlinked Current',
            InCurrentParliament: 'True',
            Party: 'Liberal Party of Australia',
            PartyAbbrev: 'LIB',
            MPorSenator: ['Senator'],
            SenateState: 'Tasmania',
            ServiceHistory_Start: senateDay,
            RepresentedParliaments: [47],
            PartyParliamentaryService: [
              {
                DateStart: senateDay,
                SecondaryService: [{ ValueID: 4, DateStart: senateDay }],
              },
            ],
          },
          // Unlinked member whose Senate service starts AFTER latestLoaded.senate (2024-06-05).
          {
            PHID: 'U2',
            GivenName: 'Unlinked',
            FamilyName: 'Future',
            DisplayName: 'Unlinked Future',
            InCurrentParliament: 'True',
            Party: 'Liberal Party of Australia',
            PartyAbbrev: 'LIB',
            MPorSenator: ['Senator'],
            SenateState: 'Tasmania',
            ServiceHistory_Start: '2024-06-10',
            RepresentedParliaments: [47],
            PartyParliamentaryService: [
              {
                DateStart: '2024-06-10',
                SecondaryService: [{ ValueID: 4, DateStart: '2024-06-10' }],
              },
            ],
          },
          // Pre-2006 historical unlinked member (ended before COVERAGE_START 2006-02-07).
          {
            PHID: 'H1',
            GivenName: 'Historical',
            FamilyName: 'Member',
            DisplayName: 'Historical Member',
            InCurrentParliament: 'False',
            Party: 'Liberal Party of Australia',
            PartyAbbrev: 'LIB',
            MPorSenator: ['Senator'],
            SenateState: 'Tasmania',
            ServiceHistory_Start: '1996-07-01',
            ServiceHistory_End: '2005-06-30',
            RepresentedParliaments: [40],
            PartyParliamentaryService: [
              {
                DateStart: '1996-07-01',
                DateEnd: '2005-06-30',
                SecondaryService: [{ ValueID: 4, DateStart: '1996-07-01', DateEnd: '2005-06-30' }],
              },
            ],
          },
        ],
      }),
    );

    // While mirror is initializing, get_member preserves the initializing notice and does NOT add a missing-link notice.
    const cold = await runToolContract(getMemberTool, { ids: ['U1'] });
    roundTrip(cold);
    expect(cold.structuredContent).toMatchObject({
      results: [{ id: 'U1', found: true, activity: null }],
      notices: ['Activity counts are unavailable during mirror initialization.'],
    });

    await archive.mirror.runSync({ mode: 'init' });

    // Batch with linked + duplicate overlapping unlinked + future unlinked + pre-2006 unlinked:
    // - A1 gets real counts
    // - U1 (both occurrences) gets activity: null with ONE deduplicated missing-link notice
    // - U2 (starts after latestLoaded.senate) and H1 (pre-2006) get genuine zero counts
    const batch = await runToolContract(getMemberTool, {
      ids: ['A1', 'U1', 'U1', 'U2', 'H1'],
    });
    roundTrip(batch);
    expect(batch.structuredContent).toMatchObject({
      results: [
        { id: 'A1', found: true, activity: { speech_count: 2, division_count: 1 } },
        { id: 'U1', found: true, activity: null },
        { id: 'U1', found: true, activity: null },
        { id: 'U2', found: true, activity: { speech_count: 0, division_count: 0 } },
        { id: 'H1', found: true, activity: { speech_count: 0, division_count: 0 } },
      ],
      notices: [expect.stringMatching(/seat_terms/iu)],
    });

    // Non-overlapping unlinked members alone emit no missing-link notice.
    const nonOverlapping = await runToolContract(getMemberTool, { ids: ['U2', 'H1'] });
    roundTrip(nonOverlapping);
    expect(nonOverlapping.structuredContent).toMatchObject({
      results: [
        { id: 'U2', found: true, activity: { speech_count: 0, division_count: 0 } },
        { id: 'H1', found: true, activity: { speech_count: 0, division_count: 0 } },
      ],
      notices: [],
    });

    // searchSpeeches: overlapping unlinked speaker emits missing-link notice; non-overlapping (date, house, future, pre-2006) does not.
    const speechUnlinked = await runToolContract(searchSpeechesTool, { speaker: 'U1' });
    roundTrip(speechUnlinked);
    expect(speechUnlinked.structuredContent).toMatchObject({
      indexed_through: { representatives: lateHouse, senate: senateDay },
      rows: [],
      total: 0,
      next_offset: null,
      notices: [expect.stringMatching(/seat_terms/iu)],
    });
    const speechOutsideDates = await runToolContract(searchSpeechesTool, {
      speaker: 'U1',
      until: lateHouse,
    });
    roundTrip(speechOutsideDates);
    expect(speechOutsideDates.structuredContent).toMatchObject({
      rows: [],
      total: 0,
      notices: [expect.stringMatching(/^No speeches matched these filters\./u)],
    });
    expect(contentText(speechOutsideDates)).not.toContain('seat_terms');
    const speechWrongHouse = await runToolContract(searchSpeechesTool, {
      speaker: 'U1',
      house: 'representatives',
    });
    roundTrip(speechWrongHouse);
    expect(speechWrongHouse.structuredContent).toMatchObject({
      rows: [],
      total: 0,
      notices: [expect.stringMatching(/^No speeches matched these filters\./u)],
    });
    expect(contentText(speechWrongHouse)).not.toContain('seat_terms');
    for (const speaker of ['U2', 'H1']) {
      const res = await runToolContract(searchSpeechesTool, { speaker });
      roundTrip(res);
      expect(res.structuredContent, speaker).toMatchObject({
        rows: [],
        total: 0,
        notices: [expect.stringMatching(/^No speeches matched these filters\./u)],
      });
      expect(contentText(res)).not.toContain('seat_terms');
    }

    // searchDivisions with vote: overlapping unlinked member emits missing-link notice; without vote keeps member_vote: null + unknown-membership notice.
    const divVoteUnlinked = await runToolContract(searchDivisionsTool, {
      member: 'U1',
      vote: ['aye', 'no'],
    });
    roundTrip(divVoteUnlinked);
    expect(divVoteUnlinked.structuredContent).toMatchObject({
      indexed_through: { representatives: lateHouse, senate: senateDay },
      rows: [],
      total: 0,
      next_offset: null,
      notices: [expect.stringMatching(/seat_terms/iu)],
    });
    const divVoteFuture = await runToolContract(searchDivisionsTool, {
      member: 'U2',
      vote: ['aye', 'no'],
    });
    roundTrip(divVoteFuture);
    expect(divVoteFuture.structuredContent).toMatchObject({
      rows: [],
      total: 0,
      notices: [expect.stringMatching(/^No divisions matched these filters\./u)],
    });
    expect(contentText(divVoteFuture)).not.toContain('seat_terms');

    const divPlainUnlinked = await runToolContract(searchDivisionsTool, {
      member: 'U1',
      house: 'senate',
      from: senateDay,
      until: senateDay,
    });
    roundTrip(divPlainUnlinked);
    expect(divPlainUnlinked.structuredContent).toMatchObject({
      total: 1,
      rows: [{ date: senateDay, member_vote: null }],
      notices: [
        'The available service history could not establish membership on some division dates.',
      ],
    });

    // When a house has no loaded sittings at all (failed import leaves latestLoaded.senate = null),
    // an unlinked member in that house gets zero counts and no missing-link notice.
    const noSenate = await setupArchive();
    try {
      const page2 = archive.routes.get(`${handbookUrl}individuals?page=2`);
      if (!page2) throw new Error('Missing individuals page 2 fixture');
      noSenate.routes.set(`${handbookUrl}individuals?page=2`, page2);
      noSenate.routes.set(
        `${parsedSenate}${senateDay}.xml`,
        () => new Response(null, { status: 404 }),
      );
      await noSenate.mirror.runSync({ mode: 'init' });
      expect((await noSenate.mirror.status()).latest_loaded.senate).toBeNull();
      const res = await runToolContract(getMemberTool, { ids: ['U1'] });
      roundTrip(res);
      expect(res.structuredContent).toMatchObject({
        results: [{ id: 'U1', found: true, activity: { speech_count: 0, division_count: 0 } }],
        notices: [],
      });
    } finally {
      await noSenate.close();
    }

    // Documented missing-link null case on get_member activity output description.
    const foundBranch = getMemberTool.output.shape.results.element.options[0];
    expect(foundBranch.shape.activity.description).toMatch(/unlinked|seat/iu);

    // Sparse unlinked member with service: [] falls back to [member.from, member.until] against max(latestLoaded).
    const sparseUnlinked: MemberHistory = {
      phid: 'SPARSE1',
      person_id: null,
      name: 'Sparse Member',
      party: null,
      abbreviation: null,
      houses: [],
      electorate: null,
      state: null,
      from: '2026-11-26',
      until: null,
      sitting_now: true,
      handbook_available: true,
      given_name: 'Sparse',
      family_name: 'Member',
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
    };
    expect(
      overlapsLoadedCoverage(sparseUnlinked, {
        representatives: '2026-11-24',
        senate: '2026-11-26',
      }),
    ).toBe(true);
    expect(
      overlapsLoadedCoverage(sparseUnlinked, {
        representatives: '2026-11-24',
        senate: '2026-11-24',
      }),
    ).toBe(false);
    expect(overlapsLoadedCoverage(sparseUnlinked, { representatives: null, senate: null })).toBe(
      false,
    );
  });

  it('documents live-valid date examples on auparl_search_divisions without changing schema constraints', () => {
    expect(searchDivisionsTool.input.shape.from.description).toContain('2023-06-19');
    expect(searchDivisionsTool.input.shape.from.description).toContain('auparl_list_reference');
    expect(searchDivisionsTool.input.shape.until.description).toContain('2023-06-19');
    expect(searchDivisionsTool.input.shape.until.description).toContain('auparl_list_reference');
    expect(
      searchDivisionsTool.input.safeParse({ from: '  2023-06-19  ', until: '   ' }).success,
    ).toBe(true);
  });

  it('renders cold, invalid, ambiguous and upstream errors with stable reasons and recovery', async () => {
    for (const [tool, input] of [
      [searchSpeechesTool, {}],
      [searchDivisionsTool, {}],
    ] as const) {
      assertError(
        await runToolContract(tool, input),
        JsonRpcErrorCode.ServiceUnavailable,
        'mirror_initializing',
      );
      assertError(await runToolContract(tool, { offset: -1 }), JsonRpcErrorCode.InvalidParams);
      assertError(
        await runToolContract(tool, { from: '2024-02-30' }),
        JsonRpcErrorCode.ValidationError,
        'invalid_date',
      );
    }
    assertError(
      await runToolContract(searchSpeechesTool, { venue: 'chamber', house: 'senate' }),
      JsonRpcErrorCode.ValidationError,
      'invalid_venue',
    );
    for (const query of ['clean OR', '"clean energy', 'cl*ean']) {
      assertError(
        await runToolContract(searchSpeechesTool, { query }),
        JsonRpcErrorCode.ValidationError,
        'invalid_query',
      );
    }
    await archive.mirror.runSync({ mode: 'init' });
    const candidates = [
      { phid: 'A1', person_id: 'person/10001', term_id: null, name: 'Ada McKay' },
      { phid: 'B2', person_id: 'person/10002', term_id: null, name: 'Ben McKay' },
    ];
    for (const result of [
      await runToolContract(searchSpeechesTool, { speaker: 'McKay' }),
      await runToolContract(searchDivisionsTool, { member: 'McKay' }),
    ]) {
      assertError(result, JsonRpcErrorCode.ValidationError, 'ambiguous_member');
      expect(result.structuredContent).toMatchObject({ error: { data: { candidates } } });
      for (const { name, phid, person_id } of candidates) {
        expect(contentText(result)).toContain(`${name} (${phid}, ${person_id})`);
      }
    }
  });

  it.each([
    [
      'upstream_format',
      () => new Response('bad JSON', { headers: { 'content-type': 'application/json' } }),
    ],
    ['upstream_unavailable', () => new Response(null, { status: 404 })],
  ])('reports a cold member source failure as %s', async (reason, reply) => {
    archive.routes.set(`${handbookUrl}individuals`, reply);
    for (const tool of [searchSpeechesTool, searchDivisionsTool] as const) {
      assertError(await runToolContract(tool, {}), JsonRpcErrorCode.ServiceUnavailable, reason);
    }
  });

  it('emits actionable empty-result notices in table order without echoing values and suppresses only on specific-cause notices (#63)', async () => {
    await archive.mirror.runSync({ mode: 'init' });

    // Speeches: all fragments active in exact table order, never echoing filter values.
    const speechAll = await runToolContract(searchSpeechesTool, {
      query: 'UnmatchedQueryToken',
      from: earlyHouse,
      until: lateHouse,
      speaker: 'A1',
      party: 'Liberal',
      house: 'representatives',
      venue: 'chamber',
      heading: 'UnmatchedHeadingToken',
      bill: 'UnmatchedBillToken',
    });
    roundTrip(speechAll);
    expect(speechAll.structuredContent).toMatchObject({
      total: 0,
      rows: [],
      next_offset: null,
      notices: [
        'The venue filter omitted 1 indexed House sitting days with an unknown venue split.',
        'No speeches matched these filters. Try fewer or broader words; see auparl_list_reference topic search_syntax. Widen the date range; see auparl_list_reference topic coverage for indexed sittings. Interjections are excluded unless talk_type is interjection. Drop one filter at a time (speaker, party, house, venue, heading, bill).',
      ],
    });
    for (const echoed of ['UnmatchedQueryToken', 'UnmatchedHeadingToken', 'UnmatchedBillToken']) {
      expect(contentText(speechAll)).not.toContain(echoed);
    }

    // Speeches with talk_type set: omits interjection-exclusion fragment and names talk_type.
    const speechTalkType = await runToolContract(searchSpeechesTool, {
      talk_type: 'interjection',
    });
    roundTrip(speechTalkType);
    expect(speechTalkType.structuredContent).toMatchObject({
      total: 0,
      rows: [],
      notices: ['No speeches matched these filters. Try dropping talk_type.'],
    });
    expect(contentText(speechTalkType)).not.toContain('Interjections are excluded');

    // Venue with unknown > 0 on total === 0 emits BOTH unknown-venue caveat and empty-result notice naming venue.
    const venueZero = await runToolContract(searchSpeechesTool, {
      venue: 'federation_chamber',
      query: 'AbsentVenueTerm',
    });
    roundTrip(venueZero);
    expect(venueZero.structuredContent).toMatchObject({
      total: 0,
      rows: [],
      notices: [
        'The venue filter omitted 1 indexed House sitting days with an unknown venue split.',
        'No speeches matched these filters. Try fewer or broader words; see auparl_list_reference topic search_syntax. Interjections are excluded unless talk_type is interjection. Try dropping venue.',
      ],
    });

    // Divisions: all fragments active in exact table order, never echoing filter values.
    const divAll = await runToolContract(searchDivisionsTool, {
      from: earlyHouse,
      until: lateHouse,
      vote: ['no'],
      heading: 'UnmatchedDivHeading',
      bill: 'UnmatchedDivBill',
      house: 'representatives',
      member: 'A1',
    });
    roundTrip(divAll);
    expect(divAll.structuredContent).toMatchObject({
      total: 0,
      rows: [],
      next_offset: null,
      notices: [
        'No divisions matched these filters. Widen the date range; see auparl_list_reference topic coverage for indexed sittings. Drop vote or add another side (aye, no, paired). Use fewer or broader words in heading or bill. Try dropping house.',
      ],
    });
    for (const echoed of ['UnmatchedDivHeading', 'UnmatchedDivBill']) {
      expect(contentText(divAll)).not.toContain(echoed);
    }

    // offset >= total with total > 0 emits only pageNotices (no empty-result notice).
    const pastOffset = await runToolContract(searchDivisionsTool, {
      house: 'representatives',
      offset: 50,
    });
    roundTrip(pastOffset);
    expect(pastOffset.structuredContent).toMatchObject({
      total: 3,
      rows: [],
      notices: ['Offset 50 is past the last record. The filtered total is 3.'],
    });

    // Empty mirror: divisions({}) has 0 active fragments (no notice); speeches({}) emits interjection notice.
    const members = await getMembersService().snapshot(AbortSignal.timeout(5_000));
    const emptyReader = {
      async read() {
        return {
          state: 'ready' as const,
          rows: [],
          total: 0,
          unknown: 0,
          latestLoaded: { representatives: lateHouse, senate: senateDay },
        };
      },
      async close() {},
    };
    const emptyDivs = await searchDivisions(emptyReader, { limit: 25, offset: 0 }, members);
    expect(emptyDivs).toMatchObject({ total: 0, rows: [], notices: [] });
    const emptySpeeches = await searchSpeeches(emptyReader, { limit: 25, offset: 0 }, members);
    expect(emptySpeeches).toMatchObject({
      total: 0,
      rows: [],
      notices: [
        'No speeches matched these filters. Interjections are excluded unless talk_type is interjection.',
      ],
    });
  });

  it('folds projected party names with handbook fold() so mirror party filtering matches partyFilter() (#61)', async () => {
    archive.routes.set(`${handbookUrl}parties`, () =>
      Response.json({
        value: [
          { pID: 4, Name: 'Café Liberal Party', Abbrev: 'LIB' },
          { pID: 5, Name: 'Independent', Abbrev: 'IND' },
          { pID: 60, Name: 'National Party of Australia', Abbrev: 'NP' },
        ],
      }),
    );
    await archive.mirror.runSync({ mode: 'init' });
    const res = await runToolContract(searchSpeechesTool, {
      party: 'Cafe Liberal Party',
      speaker: 'A1',
      until: '2023-12-31',
    });
    roundTrip(res);
    expect(res.structuredContent).toMatchObject({
      total: 1,
      rows: [{ id: `representatives/${earlyHouse}.1.1`, party: 'Café Liberal Party' }],
    });
  });
});
