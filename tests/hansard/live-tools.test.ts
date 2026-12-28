/** Tool contracts against real archive parsing, selectors and member resolution. */

import assert from 'node:assert/strict';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getDivisionTool } from '@/mcp-server/tools/definitions/get-division.tool.js';
import { getSittingTool } from '@/mcp-server/tools/definitions/get-sitting.tool.js';
import { lookupSitting } from '@/services/hansard/hansard-service.js';
import { initMembersService } from '@/services/members/members-service.js';
import {
  createParliamentSources,
  membersUrl,
  parliamentFetch,
} from '../fixtures/parliament-sources.js';
import { billUrl, dayUrl, originalXml, sittingXml } from './fixtures.js';

vi.mock('node:fs/promises', { spy: true });

const archive = 'https://data.openaustralia.org.au';
const date = '2023-09-04';
const house = 'representatives';
const houseFile = `${archive}/scrapedxml/representatives_debates/${date}.xml`;
const originalFile = `${archive}/origxml/representatives_debates/${date}.xml`;
const senateFile = `${archive}/scrapedxml/senate_debates/${date}.xml`;
const liberal = 'Liberal Party of Australia';
type ToolResult = Awaited<ReturnType<typeof runToolContract>>;
let routes: ReturnType<typeof createParliamentSources>;
let fetchMock: ReturnType<typeof vi.fn<typeof fetch>>;
let now = Date.parse('2026-12-02T08:00:00Z');

beforeEach(() => {
  // Move past the longest live archive TTL between tests with shared module state.
  now += 2 * 24 * 60 * 60 * 1000;
  vi.useFakeTimers({ now });
  vi.mocked(readFile).mockRejectedValue(Object.assign(new Error('No cache'), { code: 'ENOENT' }));
  vi.mocked(mkdir).mockResolvedValue(undefined);
  vi.mocked(writeFile).mockResolvedValue(undefined);
  vi.mocked(rename).mockResolvedValue(undefined);
  initMembersService('/fixture/members.json');
  routes = createParliamentSources();
  fetchMock = vi.fn(parliamentFetch(routes));
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
  now = Math.max(now, Date.now());
  vi.unstubAllGlobals();
  vi.useRealTimers();
  vi.clearAllMocks();
});

async function finish(pending: Promise<ToolResult>) {
  // Let the real source pacer dispatch all fixture reads without a wall-clock wait.
  await vi.advanceTimersByTimeAsync(20_000);
  return await pending;
}

function contents(result: ToolResult) {
  return result.content.map((block) => (block.type === 'text' ? block.text : '')).join('\n');
}

function success(result: ToolResult) {
  expect(result.isError).not.toBe(true);
  const content = contents(result);
  const json = /^(`{3,})json\r?\n([\s\S]*?)\r?\n\1(?:\r?\n|$)/u.exec(content)?.[2];
  expect(json).toBeDefined();
  expect(JSON.parse(json ?? '')).toEqual(result.structuredContent);
  return result.structuredContent;
}

function failure(result: ToolResult, code: number, reason: string, hint: string) {
  expect(result.isError).toBe(true);
  expect(result.structuredContent).toMatchObject({
    error: { code, data: { reason, recovery: { hint } } },
  });
  expect(contents(result)).toContain(hint);
  expect(contents(result)).toContain(reason);
}

describe('auparl_get_sitting', () => {
  it('returns distinct title-only bills without generic ParlInfo links', async () => {
    const generic =
      'http://parlinfo.aph.gov.au/parlInfo/search/display/display.w3p;query=Id:legislation/billhome/';
    const xml = sittingXml(date).replace(
      '</bill></bills>',
      `</bill><bill id="" url="${generic}">Appropriation Bill (No. 1)</bill><bill>Supply Bill</bill><bill id="">SUPPLY BILL</bill></bills>`,
    );
    routes.set(houseFile, () => new Response(xml));
    routes.set(originalFile, () => new Response(null, { status: 404 }));
    const reply = await finish(runToolContract(getSittingTool, { house, date, outline: 'full' }));
    expect(success(reply)).toMatchObject({
      found: true,
      outline: {
        bills: [
          { id: 'r1234', title: 'First Bill', url: billUrl },
          { id: null, title: 'Appropriation Bill (No. 1)', url: null },
          { id: null, title: 'Supply Bill', url: null },
        ],
      },
    });
    expect(contents(reply)).not.toContain(generic);
    const full = getSittingTool.output.parse(success(reply));
    expect(full.outline?.speeches[0]).toMatchObject({
      id: `representatives/${date}.1.1`,
      major_heading: 'Motions',
      minor_heading: null,
      bills: [
        { id: 'r1234', title: 'First Bill', url: billUrl },
        { id: null, title: 'Appropriation Bill (No. 1)', url: null },
        { id: null, title: 'Supply Bill', url: null },
      ],
    });
    expect(full.outline?.speeches[1]).toMatchObject({
      id: `representatives/${date}.1.3`,
      major_heading: 'Motions',
      minor_heading: 'Question put',
      bills: [],
    });
  });

  it('keeps archived website addresses and their punctuation in speech text', async () => {
    const xml = sittingXml(date, 'senate').replace(
      'Opening paragraph.',
      'See <www.accesstojustice.gov.au>,</www.accesstojustice.gov.au> or <annotation><b>the handbook</b></annotation>.',
    );
    routes.set(senateFile, () => new Response(xml));
    const reply = await finish(
      runToolContract(getSittingTool, {
        speech_id: `senate/${date}.1.3`,
        include_text: true,
        limit: 1,
      }),
    );
    expect(success(reply)).toMatchObject({
      found: true,
      texts: [
        {
          markdown:
            'See www.accesstojustice.gov.au, or **the handbook**.\n\nThat the bill be now read.',
        },
      ],
    });
  });

  it('keeps removal notices in source order among nested list items', async () => {
    const xml = sittingXml(date).replace(
      '<ul><li>First<ol><li>Nested</li></ol></li><li>Last</li></ul>',
      '<ol><li>First<ul><li>Before</li><i>removal notice</i><li>After</li></ul></li><li>Last</li></ol><ul/>',
    );
    routes.set(houseFile, () => new Response(xml));
    routes.set(originalFile, () => new Response(null, { status: 404 }));
    const result = success(
      await finish(runToolContract(getSittingTool, { house, date, include_text: true, limit: 1 })),
    );
    expect(result).toMatchObject({
      texts: [
        {
          id: `representatives/${date}.1.1`,
          markdown: expect.stringContaining(
            '1. First\n   \n   - Before\n   \n   *removal notice*\n   \n   - After\n2. Last',
          ),
        },
      ],
    });
  });

  it('returns a venue-grouped outline and a capped, independently paginated text page', async () => {
    routes.set(houseFile, () => new Response(sittingXml(date, house, 100)));
    routes.set(originalFile, () => new Response(originalXml(date, 'fedchamb.xscript')));
    const started = await finish(
      runToolContract(getSittingTool, {
        speech_id: `uk.org.publicwhip/debate/${date}.1.3`,
        house: '',
        date: '',
        outline: 'full',
        include_text: true,
        limit: 200,
      }),
    );
    const data = getSittingTool.output.parse(success(started));
    expect(data).toMatchObject({
      found: true,
      house,
      date,
      next_start: 101,
      before: null,
      after: null,
      outline: {
        url: dayUrl,
        proof: false,
        bills: [{ id: 'r1234', title: 'First Bill', url: billUrl }],
        headings: [{ venue: 'chamber' }, { venue: 'federation_chamber' }],
        divisions: [{ number: 9, venue: 'chamber' }],
      },
    });
    expect(data.outline?.speeches).toHaveLength(103);
    expect(data.outline?.speeches.slice(0, 4)).toMatchObject([
      {
        speaker_name: 'Ms McKay',
        speaker_kind: 'member',
        phid: 'A1',
        person_id: 'person/10001',
        term_id: 'member/20001',
        party: liberal,
        time: '13:05',
        talk_type: 'speech',
        word_count: 12,
      },
      { speaker_kind: 'collective', phid: null, party: null, time: null },
      { speaker_kind: 'none', phid: null, party: null },
      {
        speaker_name: 'Unlisted Speaker',
        speaker_kind: 'member',
        term_id: 'member/99999',
        phid: null,
        person_id: null,
        party: null,
      },
    ]);
    expect(data.texts).toHaveLength(100);
    expect(data.texts[0]).toEqual({
      id: `representatives/${date}.1.3`,
      speaker_name: 'Honourable members',
      speaker_kind: 'collective',
      talk_type: null,
      time: null,
      major_heading: 'Motions',
      minor_heading: 'Question put',
      markdown: 'Opening paragraph.\n\nThat the bill be now read.',
    });
    expect(data.notices).toContain(
      'Text pages are limited to 100 complete speeches. Continue at next_start.',
    );
    expect(data.attribution).toContain('OpenAustralia Foundation');
    expect(contents(started)).toContain(`[${dayUrl}](<${dayUrl}>)`);
    expect(contents(started)).toContain(`[${billUrl}](<${billUrl}>)`);

    const lastPage = getSittingTool.output.parse(
      success(
        await finish(
          runToolContract(getSittingTool, {
            house,
            date,
            outline: 'full',
            include_text: true,
            start: 101,
          }),
        ),
      ),
    );
    expect(lastPage.outline).toEqual(data.outline);
    expect(lastPage.texts).toEqual([
      {
        id: `representatives/${date}.3.98`,
        speaker_name: 'Unlisted Speaker',
        speaker_kind: 'member',
        talk_type: null,
        time: null,
        major_heading: 'Statements; Companion Business',
        minor_heading: null,
        markdown: 'Additional speech 98.',
      },
      {
        id: `representatives/${date}.3.99`,
        speaker_name: 'Unlisted Speaker',
        speaker_kind: 'member',
        talk_type: null,
        time: null,
        major_heading: 'Statements; Companion Business',
        minor_heading: null,
        markdown: 'Additional speech 99.',
      },
    ]);
    expect(lastPage.next_start).toBeNull();
    expect(lastPage.totalCount).toBe(103);

    for (const start of [103, 104]) {
      const exhausted = success(
        await finish(
          runToolContract(getSittingTool, {
            house,
            date,
            outline: 'full',
            include_text: true,
            start,
          }),
        ),
      );
      expect(exhausted).toMatchObject({
        found: true,
        outline: data.outline,
        texts: [],
        next_start: null,
      });
    }
  });

  it('returns the current outline for a stale primary speech ID and a stale text cursor', async () => {
    routes.set(houseFile, () => new Response(sittingXml(date)));
    routes.set(originalFile, () => new Response(null, { status: 404 }));
    const stale = `representatives/${date}.9.99`;
    for (const selector of [{ speech_id: stale }, { house, date, start: stale }]) {
      const result = success(
        await finish(
          runToolContract(getSittingTool, { ...selector, outline: 'full', include_text: true }),
        ),
      );
      expect(result).toMatchObject({
        found: false,
        texts: [],
        next_start: null,
        totalCount: 3,
        outline: {
          headings: [{ venue: null }],
          speeches: ['1.1', '1.3', '2.1'].map((position) => ({
            id: `representatives/${date}.${position}`,
          })),
        },
        notices: [
          'The speech ID is absent from the current file. Select a speech from the returned outline.',
        ],
      });
    }
  });

  it('uses the same outline metadata for compact, full and independent summary pages', async () => {
    routes.set(houseFile, () => new Response(sittingXml(date, house, 100)));
    routes.set(originalFile, () => new Response(originalXml(date)));
    const call = async (input: Record<string, unknown>) => {
      const reply = await finish(runToolContract(getSittingTool, input));
      return { reply, data: getSittingTool.output.parse(success(reply)) };
    };
    const { data: full } = await call({ house, date, outline: 'full' });
    const speechId = `representatives/${date}.1.3`;
    const { reply, data: compact } = await call({
      speech_id: speechId,
      include_text: true,
      limit: 1,
    });
    expect(compact.outline).toEqual({ ...full.outline, speeches: [] });
    expect(compact).not.toHaveProperty('url');
    expect(compact).not.toHaveProperty('proof');
    expect(compact).toMatchObject({
      found: true,
      totalCount: 103,
      next_outline_offset: null,
      next_start: 2,
      texts: [{ id: speechId }],
    });
    expect(contents(reply)).toMatch(/^`{3,}json\n\{"found":true,/u);
    expect(contents(reply)).toContain(`[${dayUrl}](<${dayUrl}>)`);

    const { data: first } = await call({
      house,
      date,
      outline: 'page',
      outline_limit: 101,
      include_text: true,
      start: 2,
      limit: 1,
    });
    expect(first.outline?.speeches).toEqual(full.outline?.speeches.slice(0, 100));
    expect(first).toMatchObject({
      next_outline_offset: 100,
      next_start: 3,
      notices: [
        'Outline pages are limited to 100 speech summaries. Continue at next_outline_offset.',
      ],
      texts: [{ id: `representatives/${date}.2.1` }],
    });
    const { data: last } = await call({
      house,
      date,
      outline: 'page',
      outline_offset: first.next_outline_offset,
      outline_limit: 101,
      include_text: true,
      start: 102,
      limit: 101,
    });
    expect(last.outline?.speeches).toEqual(full.outline?.speeches.slice(100));
    expect(last).toMatchObject({
      next_outline_offset: null,
      next_start: null,
      totalCount: 103,
      texts: [{ id: full.outline?.speeches[102]?.id }],
      notices: [
        'Outline pages are limited to 100 speech summaries.',
        'Text pages are limited to 100 complete speeches.',
      ],
    });
    const { data: exhausted } = await call({ house, date, outline: 'page', outline_offset: 104 });
    expect(exhausted).toMatchObject({
      found: true,
      outline: { speeches: [] },
      next_outline_offset: null,
      notices: ['Outline offset 104 is at or past the end of the sitting (103 speeches).'],
    });
  });

  it('gives a compact stale-ID recovery path and preserves a requested summary page', async () => {
    routes.set(houseFile, () => new Response(sittingXml(date)));
    routes.set(originalFile, () => new Response(null, { status: 404 }));
    const stale = `representatives/${date}.9.99`;
    const compact = success(await finish(runToolContract(getSittingTool, { speech_id: stale })));
    expect(compact).toMatchObject({
      found: false,
      totalCount: 3,
      outline: { speeches: [] },
      next_outline_offset: null,
      notices: [expect.stringContaining('Use house and date with outline set to page')],
    });
    const page = success(
      await finish(
        runToolContract(getSittingTool, {
          speech_id: stale,
          include_text: true,
          outline: 'page',
          outline_offset: 1,
          outline_limit: 1,
        }),
      ),
    );
    expect(page).toMatchObject({
      found: false,
      outline: { speeches: [{ id: `representatives/${date}.1.3` }] },
      next_outline_offset: 2,
      texts: [],
      next_start: null,
    });
  });

  it('returns only requested text and sitting provenance without an outline', async () => {
    routes.set(
      houseFile,
      () => new Response(sittingXml(date, house, 100).replace('proof="0"', 'proof="1"')),
    );
    routes.set(originalFile, () => new Response(originalXml(date)));
    const speechId = `${house}/${date}.1.3`;
    const selector = { speech_id: speechId, include_text: true, limit: 1 };
    const reply = await finish(runToolContract(getSittingTool, { ...selector, outline: 'none' }));
    const textOnly = getSittingTool.output.parse(success(reply));
    expect(textOnly).toMatchObject({
      found: true,
      outline: null,
      url: dayUrl,
      proof: true,
      attribution: expect.stringContaining('Parliament of Australia Hansard'),
      totalCount: 103,
      next_outline_offset: null,
      next_start: 2,
      texts: [{ id: speechId }],
    });
    expect(contents(reply)).toContain(`[${dayUrl}](<${dayUrl}>)`);
    expect(contents(reply)).not.toContain(billUrl);
    expect(fetchMock.mock.calls.map(([input]) => String(input))).toEqual([houseFile, originalFile]);

    const defaultOutline = getSittingTool.output.parse(
      success(await finish(runToolContract(getSittingTool, selector))),
    );
    expect(textOnly.texts).toEqual(defaultOutline.texts);
    const request = { house, date, outline: 'none', include_text: true } as const;
    assert(textOnly.next_start !== null);
    const first = getSittingTool.output.parse(
      success(
        await finish(
          runToolContract(getSittingTool, { ...request, start: textOnly.next_start, limit: 101 }),
        ),
      ),
    );
    expect(first.texts).toHaveLength(100);
    expect(first).toMatchObject({
      outline: null,
      next_start: 102,
      notices: ['Text pages are limited to 100 complete speeches. Continue at next_start.'],
    });
    assert(first.next_start !== null);
    const tail = success(
      await finish(
        runToolContract(getSittingTool, { ...request, start: first.next_start, limit: 100 }),
      ),
    );
    expect(tail).toMatchObject({ texts: [expect.any(Object)], next_start: null, outline: null });
    const past = success(await finish(runToolContract(getSittingTool, { ...request, start: 104 })));
    expect(past).toMatchObject({ found: true, texts: [], next_start: null, outline: null });
  });

  it('includes speaker and heading metadata on texts in outline none mode without loading members', async () => {
    const prefix = `uk.org.publicwhip/lords/${date}`;
    const xml = `<debates date="${date}" proof="0" url="${dayUrl}">
      <major-heading id="${prefix}.1.0">STATEMENTS BY SENATORS</major-heading>
      <minor-heading id="${prefix}.1.1">Housing</minor-heading>
      <speech id="${prefix}.1.2" time="13:30:00" speakerid="uk.org.publicwhip/lord/30001" speakername="Senator McKay" talktype="speech"><p>Opening remarks.</p></speech>
      <speech id="${prefix}.1.3" time="13:31:00" speakerid="uk.org.publicwhip/lord/30002" speakername="Sue Lines" talktype="interjection"><p>Order!</p></speech>
      <speech id="${prefix}.1.4" time="00:00:00" speakerid="unknown" speakername="Honourable senators"><p>Hear, hear!</p></speech>
      <major-heading id="${prefix}.2.0">QUESTIONS WITHOUT NOTICE</major-heading>
      <speech id="${prefix}.2.1" time="unknown" nospeaker="true"><p>Question time began.</p></speech>
    </debates>`;
    routes.set(senateFile, () => new Response(xml));
    const reply = await finish(
      runToolContract(getSittingTool, {
        speech_id: `senate/${date}.1.2`,
        outline: 'none',
        include_text: true,
        limit: 10,
      }),
    );
    const data = getSittingTool.output.parse(success(reply));
    expect(data).toMatchObject({
      found: true,
      outline: null,
      url: dayUrl,
      proof: false,
      totalCount: 4,
      next_start: null,
    });
    expect(data.texts).toEqual([
      {
        id: `senate/${date}.1.2`,
        speaker_name: 'Senator McKay',
        speaker_kind: 'member',
        talk_type: 'speech',
        time: '13:30:00',
        major_heading: 'STATEMENTS BY SENATORS',
        minor_heading: 'Housing',
        markdown: 'Opening remarks.',
      },
      {
        id: `senate/${date}.1.3`,
        speaker_name: 'Sue Lines',
        speaker_kind: 'member',
        talk_type: 'interjection',
        time: '13:31:00',
        major_heading: 'STATEMENTS BY SENATORS',
        minor_heading: 'Housing',
        markdown: 'Order!',
      },
      {
        id: `senate/${date}.1.4`,
        speaker_name: 'Honourable senators',
        speaker_kind: 'collective',
        talk_type: null,
        time: null,
        major_heading: 'STATEMENTS BY SENATORS',
        minor_heading: 'Housing',
        markdown: 'Hear, hear!',
      },
      {
        id: `senate/${date}.2.1`,
        speaker_name: null,
        speaker_kind: 'none',
        talk_type: null,
        time: null,
        major_heading: 'QUESTIONS WITHOUT NOTICE',
        minor_heading: null,
        markdown: 'Question time began.',
      },
    ]);
    // outline: "none" must not load Handbook or OpenAustralia member sources.
    expect(fetchMock.mock.calls.map(([input]) => String(input))).toEqual([senateFile]);
    // Verify texts[] parity across headings, page, and full outline modes.
    for (const outline of ['headings', 'page', 'full'] as const) {
      const other = getSittingTool.output.parse(
        success(
          await finish(
            runToolContract(getSittingTool, {
              speech_id: `senate/${date}.1.2`,
              outline,
              include_text: true,
              limit: 10,
            }),
          ),
        ),
      );
      expect(other.texts).toEqual(data.texts);
    }
  });

  it('keeps stale text-only positions distinguishable from absent sittings', async () => {
    routes.set(houseFile, () => new Response(sittingXml(date).replace('proof="0"', 'proof="1"')));
    routes.set(originalFile, () => new Response(originalXml(date)));
    const stale = `${house}/${date}.9.99`;
    for (const selector of [{ speech_id: stale }, { house, date, start: stale }]) {
      const result = success(
        await finish(
          runToolContract(getSittingTool, { ...selector, outline: 'none', include_text: true }),
        ),
      );
      expect(result).toMatchObject({
        found: false,
        outline: null,
        url: dayUrl,
        proof: true,
        totalCount: 3,
        texts: [],
        next_start: null,
        next_outline_offset: null,
        notices: [expect.stringContaining('Use house and date with outline set to page')],
      });
    }
    const missing = success(
      await runToolContract(getSittingTool, {
        house,
        date: '2005-01-01',
        outline: 'none',
        include_text: true,
      }),
    );
    expect(missing).toMatchObject({
      found: false,
      outline: null,
      totalCount: null,
      notices: ['Hansard coverage begins on 2006-02-07.'],
    });
    expect(missing).not.toHaveProperty('url');
    expect(missing).not.toHaveProperty('proof');
  });

  it.each([
    [
      { speech_id: '2023-09-04.1.1' },
      'invalid_id',
      'See auparl_list_reference topic id_formats and provide one selector.',
    ],
    [{ house, date: '2023-02-29' }, 'invalid_date', 'Use a real date in YYYY-MM-DD form.'],
    [
      { house, date, start: 'senate/2023-09-04.1.1', include_text: true },
      'invalid_start',
      'Enable include_text to use start or limit, and use a speech ID from this sitting or a zero-based position.',
    ],
    [
      { house, date, limit: 10 },
      'invalid_start',
      'Enable include_text to use start or limit, and use a speech ID from this sitting or a zero-based position.',
    ],
    [
      { house, date, outline: 'full' as const, outline_limit: 25 },
      'invalid_outline_paging',
      'Set outline to page to use outline_offset or outline_limit.',
    ],
    [
      { house, date, outline: 'none' as const, outline_limit: 25 },
      'invalid_outline_paging',
      'Set outline to page to use outline_offset or outline_limit.',
    ],
    [
      { house, date, outline: 'none' as const, start: 'senate/2023-09-04.1.1', include_text: true },
      'invalid_start',
      'Enable include_text to use start or limit, and use a speech ID from this sitting or a zero-based position.',
    ],
    [
      { house, date, outline_offset: 0 },
      'invalid_outline_paging',
      'Set outline to page to use outline_offset or outline_limit.',
    ],
  ])('rejects the invalid selector %j', async (input, reason, hint) => {
    failure(
      await runToolContract(getSittingTool, input),
      JsonRpcErrorCode.ValidationError,
      reason,
      hint,
    );
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each([
    ['start', -1],
    ['outline_offset', -1],
    ['outline_limit', 0],
    ['outline', 'summaries'],
  ])('returns a schema error for invalid %s', async (field, value) => {
    const result = await runToolContract(getSittingTool, {
      house,
      date,
      include_text: true,
      [field]: value,
    });
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({
      error: { code: JsonRpcErrorCode.InvalidParams, data: { issues: [{ path: [field] }] } },
    });
    expect(contents(result)).toContain(field);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('auparl_get_division', () => {
  it('uses the later House seat on a shared boundary while preserving source identifiers', async () => {
    const url = `${membersUrl}representatives.xml`;
    const xml = await routes.get(url)?.().text();
    assert(xml);
    routes.set(
      url,
      () =>
        new Response(
          xml
            .replace('division="Bay"', 'division="Old Bay"')
            .replace('todate="2023-12-31"', `todate="${date}"`)
            .replace('fromdate="2024-01-01"', `fromdate="${date}"`),
        ),
    );
    routes.set(
      houseFile,
      () =>
        new Response(
          sittingXml(date)
            .replace('<member>Absent One', '<member id="uk.org.publicwhip/member/20002">Absent One')
            .replace('lord/98765', 'member/20003'),
        ),
    );
    routes.set(originalFile, () => new Response(originalXml(date)));
    const result = success(
      await finish(runToolContract(getDivisionTool, { house, date, number: 9 })),
    );
    const seat = { electorate: 'Bay', state: 'New South Wales' };
    const unknown = { electorate: null, state: null };
    expect(result).toMatchObject({
      division: {
        ayes: [{ ...seat, term_id: 'member/20001', office_code: null, party: liberal }],
        noes: [{ ...unknown, term_id: 'lord/30001' }],
        pairs: [
          [
            { ...unknown, term_id: 'lord/30001' },
            { ...seat, term_id: 'member/20002', office_code: 'SPK' },
          ],
          [
            { ...unknown, term_id: 'member/20003' },
            { ...unknown, term_id: null },
          ],
        ],
      },
    });
  });

  it('resolves Senate pairs in source order and excludes them from dated party tallies', async () => {
    routes.set(
      senateFile,
      () => new Response(sittingXml(date, 'senate').replaceAll('member/20001', 'lord/99888')),
    );
    const result = getDivisionTool.output.parse(
      success(
        await finish(
          runToolContract(getDivisionTool, {
            division_id: `uk.org.publicwhip/lords/${date}.1.4`,
          }),
        ),
      ),
    );
    const senator = {
      name: 'Senator McKay',
      phid: 'B2',
      person_id: 'person/10002',
      term_id: 'lord/30001',
      party: liberal,
      office_code: null,
      electorate: null,
      state: 'Queensland',
    };
    expect(result).toMatchObject({
      found: true,
      house: 'senate',
      date,
      division_numbers: [],
      division: {
        id: `senate/${date}.1.4`,
        number: 9,
        venue: null,
        proof: false,
        url: dayUrl,
        aye_count: 1,
        no_count: 1,
        teller_aye_count: 0,
        teller_no_count: 0,
        pair_count: 2,
        ayes: [{ term_id: 'lord/99888', phid: null, party: null, electorate: null, state: null }],
        noes: [senator],
        pairs: [
          [senator, { name: 'Absent One', phid: null, term_id: null, party: null }],
          [{ name: 'Unknown Senator', phid: null, term_id: 'lord/98765' }, { name: 'Absent Two' }],
        ],
        party_tallies: [
          { party: null, ayes: 1, noes: 0 },
          { party: liberal, ayes: 0, noes: 1 },
        ],
        preceding_speech_id: `senate/${date}.1.3`,
        preceding_question: 'That the bill be now read.',
        preceding_question_is_excerpt: true,
        bills: [{ id: 'R1234', title: 'Division Bill', url: billUrl }],
      },
    });
    expect(
      fetchMock.mock.calls.map(([input]) => String(input)).some((url) => url.includes('/origxml/')),
    ).toBe(false);

    const byNumber = success(
      await finish(runToolContract(getDivisionTool, { house: 'senate', date, number: 9 })),
    );
    expect(byNumber).toEqual(result);
    const missing = success(
      await finish(
        runToolContract(getDivisionTool, {
          division_id: `senate/${date}.1.99`,
        }),
      ),
    );
    expect(missing).toMatchObject({
      found: false,
      division: null,
      division_numbers: [9],
      notices: ['No division matched. Select one of the available division numbers for this day.'],
    });
  });

  it('preserves an absent preceding excerpt when the vote comes first', async () => {
    const date = '2023-09-08';
    const url = `${archive}/scrapedxml/senate_debates/${date}.xml`;
    routes.set(
      url,
      () =>
        new Response(`<debates date="${date}" url="${dayUrl}">
          <division id="uk.org.publicwhip/lords/${date}.1.1" divdate="${date}" divnumber="1">
            <divisioncount ayes="0" noes="0"/>
          </division>
        </debates>`),
    );
    const result = success(
      await finish(runToolContract(getDivisionTool, { house: 'senate', date, number: 1 })),
    );
    expect(result).toMatchObject({
      found: true,
      division: {
        preceding_question: null,
        preceding_speech_id: null,
        preceding_question_is_excerpt: false,
        ayes: [],
        noes: [],
        pairs: [],
        pair_count: null,
      },
    });
    expect(result).not.toHaveProperty('division.voters_included');
    const compactEmpty = getDivisionTool.output.parse(
      success(
        await finish(
          runToolContract(getDivisionTool, {
            house: 'senate',
            date,
            number: 1,
            include_voters: false,
          }),
        ),
      ),
    );
    expect(compactEmpty).toMatchObject({
      found: true,
      notices: [expect.stringContaining('include_voters')],
      division: {
        voters_included: false,
        ayes: [],
        noes: [],
        pairs: [],
        party_tallies: [],
        preceding_question: null,
        preceding_speech_id: null,
        preceding_question_is_excerpt: false,
      },
    });
  });

  it('supports compact division view with include_voters false while keeping default responses byte-identical', async () => {
    routes.set(
      senateFile,
      () => new Response(sittingXml(date, 'senate').replaceAll('member/20001', 'lord/99888')),
    );
    const defaultReply = await finish(
      runToolContract(getDivisionTool, { division_id: `senate/${date}.1.4` }),
    );
    const defaultData = getDivisionTool.output.parse(success(defaultReply));
    const explicitTrueReply = await finish(
      runToolContract(getDivisionTool, {
        division_id: `senate/${date}.1.4`,
        include_voters: true,
      }),
    );
    const explicitTrueData = getDivisionTool.output.parse(success(explicitTrueReply));

    expect(defaultData.division).not.toBeNull();
    expect(Object.hasOwn(defaultData.division ?? {}, 'voters_included')).toBe(false);
    expect(JSON.stringify(explicitTrueData)).toBe(JSON.stringify(defaultData));
    expect(contents(explicitTrueReply)).toBe(contents(defaultReply));

    const compactReply = await finish(
      runToolContract(getDivisionTool, {
        division_id: `senate/${date}.1.4`,
        include_voters: false,
      }),
    );
    const compactData = getDivisionTool.output.parse(success(compactReply));
    expect(compactData).toMatchObject({
      found: true,
      house: 'senate',
      date,
      division_numbers: [],
      notices: [expect.stringContaining('include_voters')],
      division: {
        id: defaultData.division?.id,
        number: defaultData.division?.number,
        venue: defaultData.division?.venue,
        proof: defaultData.division?.proof,
        url: defaultData.division?.url,
        major_heading: defaultData.division?.major_heading,
        minor_heading: defaultData.division?.minor_heading,
        time: defaultData.division?.time,
        bills: defaultData.division?.bills,
        aye_count: defaultData.division?.aye_count,
        no_count: defaultData.division?.no_count,
        teller_aye_count: defaultData.division?.teller_aye_count,
        teller_no_count: defaultData.division?.teller_no_count,
        pair_count: defaultData.division?.pair_count,
        party_tallies: defaultData.division?.party_tallies,
        preceding_speech_id: defaultData.division?.preceding_speech_id,
        preceding_question: defaultData.division?.preceding_question,
        preceding_question_is_excerpt: defaultData.division?.preceding_question_is_excerpt,
        voters_included: false,
        ayes: [],
        noes: [],
        pairs: [],
      },
    });
    expect(contents(compactReply)).toContain('"voters_included": false');
    expect(contents(compactReply)).toContain(`[${dayUrl}](<${dayUrl}>)`);
    expect(contents(compactReply)).toContain(`[${billUrl}](<${billUrl}>)`);

    // Missing division on an existing sitting with include_voters: false emits no voter-omission notice.
    const missingDivision = getDivisionTool.output.parse(
      success(
        await finish(
          runToolContract(getDivisionTool, {
            division_id: `senate/${date}.1.99`,
            include_voters: false,
          }),
        ),
      ),
    );
    expect(missingDivision).toMatchObject({
      found: false,
      division: null,
      division_numbers: [9],
      notices: ['No division matched. Select one of the available division numbers for this day.'],
    });

    // Non-sitting date with include_voters: false emits no voter-omission notice.
    const outOfCoverage = getDivisionTool.output.parse(
      success(
        await runToolContract(getDivisionTool, {
          house: 'senate',
          date: '2005-01-01',
          number: 1,
          include_voters: false,
        }),
      ),
    );
    expect(outOfCoverage).toMatchObject({
      found: false,
      division: null,
      division_numbers: [],
      notices: ['Hansard coverage begins on 2006-02-07.'],
    });

    // Invalid boolean input fails schema validation before touching network.
    fetchMock.mockClear();
    const invalidInput: Record<string, unknown> = {
      division_id: `senate/${date}.1.4`,
      include_voters: 'maybe',
    };
    const invalidFlag = await runToolContract(getDivisionTool, invalidInput);
    expect(invalidFlag.isError).toBe(true);
    expect(invalidFlag.structuredContent).toMatchObject({
      error: {
        code: JsonRpcErrorCode.InvalidParams,
        data: { issues: [{ path: ['include_voters'] }] },
      },
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('documents concrete live-valid examples in date and position-ID descriptions without adding schema patterns', () => {
    const sittingDateDesc = getSittingTool.input.shape.date.description ?? '';
    const sittingSpeechDesc = getSittingTool.input.shape.speech_id.description ?? '';
    const sittingStartOptions = getSittingTool.input.shape.start.unwrap().options;
    const sittingStartStringDesc = sittingStartOptions[1]?.description ?? '';
    const divisionDateDesc = getDivisionTool.input.shape.date.description ?? '';
    const divisionIdDesc = getDivisionTool.input.shape.division_id.description ?? '';

    expect(sittingDateDesc).toContain('2023-06-19');
    expect(sittingDateDesc).toContain('Canberra');
    expect(sittingSpeechDesc).toContain('representatives/2026-11-26.3.3');
    expect(sittingSpeechDesc).toContain('uk.org.publicwhip/');
    expect(sittingSpeechDesc).toContain('auparl_search_speeches');
    expect(sittingSpeechDesc).toContain('auparl_get_sitting');
    expect(sittingSpeechDesc).toContain('Omit house and date.');
    expect(sittingStartStringDesc).toContain('representatives/2026-11-26.3.3');
    expect(sittingStartStringDesc).toContain('uk.org.publicwhip/');
    expect(sittingStartStringDesc).toContain('auparl_get_sitting');
    expect(sittingStartStringDesc).toContain('auparl_search_speeches');

    expect(divisionDateDesc).toContain('2023-06-19');
    expect(divisionIdDesc).toContain('representatives/2026-11-26.13.1');
    expect(divisionIdDesc).not.toContain('2026-11-26.3.3');
    expect(divisionIdDesc).toContain('uk.org.publicwhip/');
    expect(divisionIdDesc).toContain('auparl_get_sitting');
    expect(divisionIdDesc).toContain('auparl_search_divisions');
    expect(divisionIdDesc).toContain('Omit house, date and number.');

    // Step 1 must not tighten input schemas with regex constraints.
    expect(getSittingTool.input.safeParse({ house, date: 'not-a-date' }).success).toBe(true);
    expect(getSittingTool.input.safeParse({ speech_id: '2023-09-04.1.1' }).success).toBe(true);
    expect(
      getSittingTool.input.safeParse({ house, date, include_text: true, start: '2023-09-04.1.1' })
        .success,
    ).toBe(true);
    expect(getDivisionTool.input.safeParse({ house, date: 'not-a-date', number: 1 }).success).toBe(
      true,
    );
    expect(getDivisionTool.input.safeParse({ division_id: '2023-09-04.1.1' }).success).toBe(true);
  });

  it.each([
    [
      { house, date },
      'invalid_id',
      'Use house, date and number together, or send only a division_id from the auparl_get_sitting outline.',
    ],
    [
      { house, date: '2023-02-29', number: 9 },
      'invalid_date',
      'Use a real date in YYYY-MM-DD form.',
    ],
  ])('rejects the invalid division selector %j', async (input, reason, hint) => {
    failure(
      await runToolContract(getDivisionTool, input),
      JsonRpcErrorCode.ValidationError,
      reason,
      hint,
    );
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('shared live sitting lookup', () => {
  const listingUrl = `${archive}/scrapedxml/representatives_debates/`;
  const missingDate = '2023-09-05';
  const listedDate = '2023-09-06';
  const listing = `
    <tr><td><a href="${listedDate}.xml">${listedDate}.xml</a></td><td>2023-09-07 09:05</td></tr>
    <tr><td><a href="${date}.xml">${date}.xml</a></td><td>05-Sep-2023 09:06</td></tr>
  `;

  it('distinguishes coverage misses from confirmed non-sitting days', async () => {
    const early = success(
      await runToolContract(getSittingTool, { house, date: '2006-02-06', outline: 'page' }),
    );
    expect(early).toMatchObject({
      found: false,
      outline: null,
      texts: [],
      next_start: null,
      next_outline_offset: null,
      before: null,
      after: null,
      notices: ['Hansard coverage begins on 2006-02-07.'],
    });
    expect(fetchMock).not.toHaveBeenCalled();
    routes.set(listingUrl, () => new Response(listing));
    routes.set(`${listingUrl}${missingDate}.xml`, () => new Response(null, { status: 404 }));
    routes.set(`${listingUrl}2023-09-07.xml`, () => new Response(null, { status: 404 }));
    const missingSitting = success(
      await finish(runToolContract(getSittingTool, { house, date: missingDate })),
    );
    expect(missingSitting).toMatchObject({
      found: false,
      totalCount: null,
      outline: null,
      before: date,
      after: listedDate,
      notices: [
        'The archive has no sitting in this house on that date. Use the adjacent sitting dates or auparl_list_reference.',
      ],
    });
    const missingDivision = success(
      await finish(runToolContract(getDivisionTool, { house, date: missingDate, number: 9 })),
    );
    expect(missingDivision).toMatchObject({
      found: false,
      division: null,
      division_numbers: [],
      before: date,
      after: listedDate,
    });
    const afterLast = success(
      await finish(runToolContract(getSittingTool, { house, date: '2023-09-07' })),
    );
    expect(afterLast).toMatchObject({ found: false, before: listedDate, after: null });
    expect(fetchMock.mock.calls.filter(([input]) => String(input) === listingUrl)).toHaveLength(1);
  });

  it('distinguishes dates beyond the live listing from in-range non-sitting days', async () => {
    const future = '2023-09-07';
    routes.set(listingUrl, () => new Response(listing));
    routes.set(`${listingUrl}${future}.xml`, () => new Response(null, { status: 404 }));
    const results = [
      await finish(runToolContract(getSittingTool, { house, date: future })),
      await finish(runToolContract(getDivisionTool, { house, date: future, number: 9 })),
    ];
    for (const result of results) {
      expect(success(result)).toMatchObject({
        found: false,
        before: listedDate,
        after: null,
        notices: [expect.stringContaining(`House of Representatives: ${listedDate}`)],
      });
      expect(result.content[0]).toMatchObject({
        text: expect.stringContaining('may not be published yet'),
      });
    }
  });

  it('preserves both tools’ recovery hints for listed missing files and malformed transcripts', async () => {
    routes.set(listingUrl, () => new Response(listing));
    routes.set(`${listingUrl}${listedDate}.xml`, () => new Response(null, { status: 404 }));
    routes.set(`${listingUrl}${missingDate}.xml`, () => new Response('<other/>'));
    for (const [date, reason, hint] of [
      [
        listedDate,
        'upstream_unavailable',
        'Retry later or inspect coverage with auparl_list_reference.',
      ],
      [missingDate, 'upstream_format', 'Report the changed source format to the server operator.'],
    ] as const) {
      const sitting = await finish(runToolContract(getSittingTool, { house, date }));
      failure(sitting, JsonRpcErrorCode.ServiceUnavailable, reason, hint);
      const division = await finish(runToolContract(getDivisionTool, { house, date, number: 9 }));
      failure(division, JsonRpcErrorCode.ServiceUnavailable, reason, hint);
    }
  });

  it('reuses a cached day within its lifetime and reports a stale snapshot after a failed refresh', async () => {
    vi.setSystemTime(new Date('2030-12-01T14:00:00Z'));
    routes.set(houseFile, () => new Response(sittingXml(date)));
    routes.set(originalFile, () => new Response(originalXml(date)));
    const request = () => finish(runToolContract(getSittingTool, { house, date }));
    const initial = getSittingTool.output.parse(success(await request()));
    expect(initial).toMatchObject({ found: true, texts: [], next_start: null, notices: [] });
    routes.set(houseFile, () => new Response(null, { status: 403 }));
    expect(success(await request())).toEqual(initial);
    expect(fetchMock.mock.calls.filter(([input]) => String(input) === houseFile)).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(25 * 60 * 60 * 1000);
    const stale = success(await request());
    expect(stale).toMatchObject({
      found: true,
      outline: initial.outline,
      notices: [
        'The source could not refresh this sitting. This result uses the copy fetched on 2030-12-02.',
      ],
    });
    expect(fetchMock.mock.calls.filter(([input]) => String(input) === houseFile)).toHaveLength(2);
  });

  it.each([
    [404, '2031-07-01T14:30:00Z', '2031-07-02'],
    [403, '2031-07-05T14:30:00Z', '2031-07-06'],
    [200, '2031-07-09T14:30:00Z', '2031-07-10'],
  ] as const)(
    'keeps verified venues for unchanged parsed text when the original returns %s',
    async (status, instant, fetchedOn) => {
      vi.setSystemTime(new Date(instant));
      routes.set(houseFile, () => new Response(sittingXml(date)));
      routes.set(originalFile, () => new Response(originalXml(date)));
      const request = () =>
        finish(runToolContract(getSittingTool, { house, date, include_text: true }));
      const initial = getSittingTool.output.parse(success(await request()));
      expect(initial.outline?.headings.map(({ venue }) => venue)).toEqual([
        'chamber',
        'federation_chamber',
      ]);

      routes.set(
        originalFile,
        () =>
          new Response(
            status === 200 ? originalXml(date).replace('statements', 'Unrelated business') : null,
            { status },
          ),
      );
      await vi.advanceTimersByTimeAsync(25 * 60 * 60 * 1000);
      expect(success(await request())).toMatchObject({
        outline: initial.outline,
        texts: initial.texts,
        notices: [
          `The source could not refresh this sitting. This result uses the copy fetched on ${fetchedOn}.`,
        ],
      });

      routes.set(
        houseFile,
        () => new Response(sittingXml(date).replace('Opening paragraph.', 'Current parsed text.')),
      );
      await vi.advanceTimersByTimeAsync(25 * 60 * 60 * 1000);
      const current = getSittingTool.output.parse(success(await request()));
      expect(current.outline?.headings.map(({ venue }) => venue)).toEqual([null]);
      expect(current.texts.map(({ markdown }) => markdown).join(' ')).toContain(
        'Current parsed text.',
      );
      expect(current.notices).toEqual([]);
    },
  );

  it('coalesces two day readers without cancelling the surviving caller', async () => {
    routes.set(houseFile, () => new Response(sittingXml(date)));
    routes.set(originalFile, () => new Response(originalXml(date)));
    const first = new AbortController();
    const second = new AbortController();
    const cancelled = lookupSitting({ house, date }, first.signal);
    const completed = lookupSitting({ house, date }, second.signal);
    const reason = new Error('First client cancelled');
    first.abort(reason);
    await expect(cancelled).rejects.toBe(reason);
    await vi.advanceTimersByTimeAsync(5_000);
    await expect(completed).resolves.toMatchObject({
      day: { house, date, venue_known: true },
      staleFetchedOn: null,
    });
    expect(fetchMock.mock.calls.map(([input]) => String(input))).toEqual([houseFile, originalFile]);
  });
});
