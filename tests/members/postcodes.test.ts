/**
 * @fileoverview Postcode selection against the real member loader and a separate daily map.
 * @module tests/members/postcodes
 */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { searchMembersTool } from '@/mcp-server/tools/definitions/search-members.tool.js';
import { initMembersService } from '@/services/members/members-service.js';
import {
  createParliamentSources,
  handbookUrl,
  parliamentFetch,
} from '../fixtures/parliament-sources.js';

const url =
  'https://raw.githubusercontent.com/openaustralia/openaustralia-parser/main/data/postcodes.csv';
const csv =
  'postcode,electorate\r\n0800,Bay\r\n2620,Bay\r\n2620,Hill\r\n2620,Hill\r\n2222,Old\r\n2222,Other\r\n4444,Shore\r\n';
let dir: string;
let routes: ReturnType<typeof createParliamentSources>;
let networkNow = Date.now();

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'auparl-postcodes-'));
  initMembersService(join(dir, 'members.json'));
  routes = createParliamentSources();
  routes.set(url, () => new Response(csv));
  routes.set(`${handbookUrl}electorates`, () =>
    Response.json({
      value: [
        { Electorate: 'Bay', State: 'New South Wales' },
        { Electorate: 'Hill', State: 'Queensland' },
        { Electorate: 'Old', State: 'Victoria', Ceased: '1998-01-01' },
        { Electorate: 'Shore', State: 'Queensland' },
      ],
    }),
  );
  routes.set(`${handbookUrl}individuals?page=2`, () =>
    Response.json({
      value: [
        {
          PHID: 'C9',
          GivenName: 'Ian',
          FamilyName: 'Smith',
          DisplayName: 'Ian Smith',
          InCurrentParliament: 'True',
          ElectorateService: [
            {
              Electorate: 'Hill',
              State: 'Queensland',
              ServiceStart: '2022-05-21',
              ServiceEnd: '9999-12-31',
            },
          ],
        },
      ],
    }),
  );
  vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-12-01T15:30:00Z') });
  vi.spyOn(Date, 'now').mockImplementation(() => networkNow);
  const dispatch = parliamentFetch(routes);
  vi.stubGlobal(
    'fetch',
    vi.fn(async (...args: Parameters<typeof dispatch>) => {
      networkNow += 1000;
      return dispatch(...args);
    }),
  );
});

afterEach(async () => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  await rm(dir, { recursive: true, force: true });
});

async function search(input: Record<string, unknown>) {
  const result = await runToolContract(searchMembersTool, input);
  expect(result.isError, JSON.stringify(result.structuredContent)).not.toBe(true);
  const first = result.content[0];
  const json = first?.type === 'text' && /^`{3}json\n([\s\S]*?)\n`{3}/.exec(first.text)?.[1];
  if (!json) throw new Error('Missing JSON records');
  expect(JSON.parse(json)).toEqual(result.structuredContent);
  return searchMembersTool.output.parse(result.structuredContent);
}

it('keeps the current House selector independent of the postcode map', async () => {
  const result = await search({ house: 'representatives', sitting_now: true });
  expect(result.rows.map((row) => row.phid)).toEqual(['A1', 'C9']);
  expect(result.notices).toEqual([]);
  expect(vi.mocked(fetch).mock.calls.some(([value]) => String(value) === url)).toBe(false);
});

it('resolves leading zeros and split seats before paging and intersects current filters', async () => {
  const [one, first] = await Promise.all([
    search({ postcode: ' 0800 ' }),
    search({ postcode: '2620', limit: 1 }),
  ]);
  expect(one).toMatchObject({ total: 1, rows: [{ phid: 'A1', electorate: 'Bay' }], notices: [] });
  expect(one.attribution).toContain('Australian Electoral Commission');
  expect(first).toMatchObject({
    total: 2,
    rows: [{ phid: 'A1' }],
    next_offset: 1,
    notices: ['Postcode 2620 covers parts of Bay and Hill. The street address decides which.'],
  });
  expect(await search({ postcode: '2620', limit: 1, offset: 1 })).toMatchObject({
    total: 2,
    rows: [{ phid: 'C9' }],
    next_offset: null,
  });
  expect(await search({ postcode: '2620', limit: 101, offset: 2 })).toMatchObject({
    total: 2,
    rows: [],
    notices: expect.arrayContaining([
      expect.stringContaining('100 records'),
      expect.stringContaining('past the last'),
    ]),
  });
  const narrow = await search({
    postcode: '2620',
    house: 'representatives',
    sitting_now: true,
    electorate: 'bay',
    party: 'IND',
    state: 'NSW',
    name: 'McKay',
    office: 'Minister for Education',
    office_date: '2022-09-01',
  });
  expect(narrow).toMatchObject({
    total: 1,
    rows: [{ phid: 'A1' }],
    notices: [
      'Postcode 2620 covers parts of Bay and Hill. The street address decides which.',
      'The following appointments cover 2022-09-01, but their ministry on that day is unconfirmed. A recorded association is shown for Ada McKay (Minister for Education).',
    ],
  });
  expect(await search({ postcode: '0800', state: 'Qld' })).toMatchObject({
    total: 0,
    notices: [expect.stringContaining('No parliamentarians matched')],
  });
  expect(await search({ postcode: '   ' })).toEqual(await search({}));
  expect(vi.mocked(fetch).mock.calls.filter(([value]) => String(value) === url)).toHaveLength(1);
});

it('distinguishes unlisted postcodes, obsolete seats and missing incumbents', async () => {
  expect(await search({ postcode: '0000' })).toMatchObject({
    total: 0,
    notices: [expect.stringContaining('post office box')],
  });
  expect(await search({ postcode: '2222' })).toMatchObject({
    total: 0,
    notices: expect.arrayContaining([
      expect.stringContaining('Old is not'),
      expect.stringContaining('Other is not'),
    ]),
  });
  expect(await search({ postcode: '4444' })).toMatchObject({
    total: 0,
    notices: [expect.stringContaining('No sitting House member is recorded for Shore')],
  });
});

it('rejects invalid or incompatible postcode selectors before loading either source', async () => {
  for (const input of [
    { postcode: '800' },
    { postcode: '08 00' },
    { postcode: '0800x' },
    { postcode: '０８００' },
    { postcode: '0800', service_date: '2024-01-01' },
    { postcode: '0800', parliament: 47 },
    { postcode: '0800', house: 'senate' },
    { postcode: '0800', sitting_now: false },
  ]) {
    const result = await runToolContract(searchMembersTool, input);
    const reason = Object.keys(input).length === 1 ? 'invalid_postcode' : 'postcode_conflict';
    expect(result.structuredContent).toMatchObject({
      error: {
        data: {
          reason,
          recovery: {
            hint: expect.stringContaining(reason === 'invalid_postcode' ? '0800' : 'postcode'),
          },
        },
      },
    });
    expect(result.content[0]).toMatchObject({ text: expect.stringContaining(reason) });
  }
  expect(fetch).not.toHaveBeenCalled();
});

it('keeps a dated copy across restarts and source failures without changing member results', async () => {
  await search({ postcode: '0800' });
  vi.setSystemTime(new Date('2026-12-04T05:00:00Z'));
  routes.set(url, () => new Response('postcode,electorate\n0800,Hill\ninvalid,Bay'));
  initMembersService(join(dir, 'members.json'));
  expect(await search({ postcode: '0800' })).toMatchObject({
    rows: [{ phid: 'A1' }],
    notices: [expect.stringContaining('2026-12-02')],
  });
  expect((await search({})).notices).toEqual([]);
  routes.set(url, () => new Response(null, { status: 403 }));
  initMembersService(join(dir, 'members.json'));
  expect(await search({ postcode: '0800' })).toMatchObject({
    rows: [{ phid: 'A1' }],
    notices: [expect.stringContaining('2026-12-02')],
  });
});

it.each([
  ['not csv', 200, 'upstream_format'],
  ['postcode,electorate\n', 200, 'upstream_format'],
  ['', 404, 'upstream_unavailable'],
] as const)(
  'fails only postcode calls without a usable map (%s, %s)',
  async (text, status, reason) => {
    routes.set(url, () => new Response(text, { status }));
    const result = await runToolContract(searchMembersTool, { postcode: '0800' });
    expect(result.structuredContent).toMatchObject({ error: { data: { reason } } });
    expect(result.content[0]).toMatchObject({ text: expect.stringContaining(reason) });
    expect((await search({})).notices).toEqual([]);
  },
);
