/** @fileoverview Public search and member-activity contracts on the real indexed corpus. */
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { getMemberTool } from '@/mcp-server/tools/definitions/get-member.tool.js';
import { searchDivisionsTool } from '@/mcp-server/tools/definitions/search-divisions.tool.js';
import { searchSpeechesTool } from '@/mcp-server/tools/definitions/search-speeches.tool.js';
import { handbookUrl } from '../fixtures/parliament-sources.js';
import { dayUrl } from '../hansard/fixtures.js';
import { earlyHouse, lateHouse, senateDay, setupArchive } from './archive-setup.js';

type ContractResult = Awaited<ReturnType<typeof runToolContract>>;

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
      notices: [expect.stringContaining('limited to 100')],
    });
    expect(firstPage.rows.at(-1)?.id).toBe(`representatives/${lateHouse}.3.96`);

    const next = await runToolContract(searchSpeechesTool, { ...filter, offset: 100 });
    roundTrip(next);
    const nextPage = searchSpeechesTool.output.parse(next.structuredContent);
    expect(nextPage.rows.map(({ id }) => id)).toEqual(
      Array.from({ length: 8 }, (_, index) => `representatives/${lateHouse}.3.${index + 97}`),
    );
    expect(nextPage).toMatchObject({ total: 108, next_offset: null });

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
    ['upstream_format', () => new Response('bad JSON')],
    ['upstream_unavailable', () => new Response(null, { status: 404 })],
  ])('reports a cold member source failure as %s', async (reason, reply) => {
    archive.routes.set(`${handbookUrl}individuals`, reply);
    for (const tool of [searchSpeechesTool, searchDivisionsTool] as const) {
      assertError(await runToolContract(tool, {}), JsonRpcErrorCode.ServiceUnavailable, reason);
    }
  });
});
