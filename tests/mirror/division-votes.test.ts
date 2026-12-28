/**
 * @fileoverview Member comparisons and recovery on indexed division records.
 * @module tests/mirror/division-votes.test
 */
import { runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { searchDivisionsTool } from '@/mcp-server/tools/definitions/search-divisions.tool.js';
import { handbookUrl, membersUrl } from '../fixtures/parliament-sources.js';
import { sittingXml } from '../hansard/fixtures.js';
import { earlyHouse, lateHouse, parsedHouse, setupArchive } from './archive-setup.js';

let archive: Awaited<ReturnType<typeof setupArchive>>;

beforeEach(async () => {
  archive = await setupArchive();
});

afterEach(async () => {
  await archive.close();
});

async function search(input: Record<string, unknown>) {
  const result = await runToolContract(searchDivisionsTool, input);
  expect(result.isError).not.toBe(true);
  const text = result.content
    .flatMap((block) => (block.type === 'text' ? block.text : []))
    .join('');
  const json = /^```json\n([\s\S]+?)\n```/u.exec(text)?.[1];
  expect(JSON.parse(json ?? '')).toEqual(result.structuredContent);
  return searchDivisionsTool.output.parse(result.structuredContent);
}

it('adds the member status without narrowing the division set', async () => {
  await archive.mirror.runSync({ mode: 'init' });
  const page = await search({ member: 'A1', house: 'representatives' });
  expect(page.total).toBe(3);
  expect(page.rows.map((row) => row.member_vote)).toEqual(['paired', 'did_not_vote', 'aye']);
  expect((await search({ house: 'representatives' })).total).toBe(3);
});

it('keeps a resolved member in zero-hit recovery advice', async () => {
  await archive.mirror.runSync({ mode: 'init' });
  const input = { member: 'A1', heading: 'missing' };
  const heading = 'No divisions matched these filters. Use fewer or broader words in heading.';
  expect((await search(input)).notices).toEqual([heading]);
  expect((await search({ ...input, house: 'senate' })).notices).toEqual([
    `${heading} Try dropping house.`,
  ]);
});

it('compares against the other voters on the sitting date and preserves published tallies', async () => {
  await archive.mirror.runSync({ mode: 'init' });
  const page = await search({ member: 'A1', party_vote: 'against' });
  expect(page).toMatchObject({
    total: 1,
    rows: [
      {
        date: earlyHouse,
        member_vote: 'aye',
        party_tallies: [{ party: 'Liberal Party of Australia', ayes: 1, noes: 1 }],
      },
    ],
    notices: [expect.stringContaining('free votes')],
  });
  expect(await search({ member: 'A1', party_vote: 'with' })).toMatchObject({ total: 0, rows: [] });
  const paired = await search({
    member: 'A1',
    party_vote: 'against',
    majority_party: 'Liberal',
    vote: ['paired'],
  });
  expect(paired.total).toBe(0);
  expect(paired.notices[0]).toContain('Drop party_vote and majority_party together.');
  expect((await search({ member: 'A1', party_vote: ' ', majority_party: '' })).total).toBe(4);
});

async function comparisonFixture() {
  const xml = sittingXml(lateHouse);
  archive.routes.set(`${parsedHouse}${lateHouse}.xml`, () => new Response(xml));
  await archive.mirror.runSync({ mode: 'init' });
  return {
    member: 'Ada McKay',
    party_vote: 'against',
    majority_party: 'lib',
    house: 'representatives',
    from: earlyHouse,
    until: lateHouse,
    vote: ['aye', 'paired'],
    heading: 'Quest*',
    bill: 'R1234',
    limit: 1,
  };
}

it('pages only comparable votes in source order', async () => {
  const input = await comparisonFixture();
  expect(await search(input)).toMatchObject({
    total: 2,
    rows: [{ date: lateHouse }],
    next_offset: 1,
  });
  expect(await search({ ...input, offset: 1 })).toMatchObject({
    total: 2,
    rows: [{ date: earlyHouse }],
    next_offset: null,
  });
  expect(await search({ ...input, offset: 2 })).toMatchObject({
    total: 2,
    rows: [],
    next_offset: null,
  });
});

it('matches a stale source ID only inside the selected effective term and never pools Independents', async () => {
  const input = await comparisonFixture();
  expect(
    await search({ ...input, member: 'member/20002', bill: 'Division Bill', limit: 101 }),
  ).toMatchObject({
    total: 1,
    rows: [{ date: lateHouse }],
    notices: expect.arrayContaining([expect.stringContaining('100 records')]),
  });
  expect(await search({ ...input, member: 'member/20001' })).toMatchObject({
    total: 1,
    rows: [{ date: earlyHouse }],
  });
  for (const majority_party of [undefined, 'IND']) {
    expect((await search({ ...input, from: lateHouse, majority_party })).total).toBe(0);
  }
});

it('applies side, house, heading and bill filters to the comparison', async () => {
  const input = await comparisonFixture();
  for (const change of [
    { vote: ['no'] },
    { house: 'senate' },
    { heading: 'absent' },
    { bill: 'r999' },
  ]) {
    expect((await search({ ...input, ...change })).total).toBe(0);
  }
});

it('compares an Independent with a named party but never uses an Independent as a majority', async () => {
  const xml = sittingXml(lateHouse)
    .replace('<memberlist vote="no">', '<memberlist vote="aye">')
    .replace('</memberlist>\n      <memberlist vote="aye">', '');
  archive.routes.set(`${parsedHouse}${lateHouse}.xml`, () => new Response(xml));
  await archive.mirror.runSync({ mode: 'init' });
  const input = { from: lateHouse, house: 'representatives', party_vote: 'with' };
  expect(await search({ ...input, member: 'A1', majority_party: 'Liberal' })).toMatchObject({
    total: 1,
    rows: [{ date: lateHouse, member_vote: 'aye' }],
  });
  expect((await search({ ...input, member: 'B2', majority_party: 'Independent' })).total).toBe(0);
});

it('excludes ties after removing the member and matches the majority for a different voter', async () => {
  const url = `${membersUrl}representatives.xml`;
  const terms = await archive.routes.get(url)?.().text();
  if (!terms) throw new Error('Missing House fixture');
  archive.routes.set(
    url,
    () => new Response(terms.replace('todate="2022-05-20"', 'todate="2023-12-31"')),
  );
  const xml = sittingXml(earlyHouse).replace(
    'Ms McKay</member>',
    'Ms McKay</member><member id="uk.org.publicwhip/member/20003">Cara</member>',
  );
  archive.routes.set(`${parsedHouse}${earlyHouse}.xml`, () => new Response(xml));
  await archive.mirror.runSync({ mode: 'init' });
  for (const party_vote of ['with', 'against']) {
    expect((await search({ member: 'A1', party_vote })).total).toBe(0);
  }
  expect(await search({ member: 'B2', party_vote: 'against' })).toMatchObject({
    total: 1,
    rows: [{ date: earlyHouse }],
  });
});

it('counts a person once across conflicting lists and sibling terms without rewriting the source tallies', async () => {
  const xml = sittingXml(earlyHouse).replace(
    'Senator McKay</member></memberlist>',
    'Senator McKay</member><member id="uk.org.publicwhip/member/20002">Ada McKay</member></memberlist>',
  );
  archive.routes.set(`${parsedHouse}${earlyHouse}.xml`, () => new Response(xml));
  await archive.mirror.runSync({ mode: 'init' });
  for (const [member, side] of [
    ['B2', 'no'],
    ['member/20001', 'aye'],
  ] as const) {
    expect(
      await search({ member, party_vote: 'against', majority_party: 'Liberal', vote: [side] }),
    ).toMatchObject({
      total: 1,
      rows: [{ member_vote: side, party_tallies: [{ ayes: 1, noes: 2 }] }],
    });
  }
});

it('preserves specific notices for unknown and unlinked selectors', async () => {
  archive.routes.set(`${handbookUrl}individuals?page=2`, () =>
    Response.json({
      value: [
        {
          PHID: 'U1',
          GivenName: 'Unlinked',
          FamilyName: 'Current',
          DisplayName: 'Unlinked Current',
          InCurrentParliament: 'True',
          MPorSenator: ['Senator'],
          SenateState: 'Tasmania',
          ServiceHistory_Start: earlyHouse,
          RepresentedParliaments: [47],
        },
      ],
    }),
  );
  await archive.mirror.runSync({ mode: 'init' });
  for (const [member, notice] of [
    ['U1', 'no linked OpenAustralia'],
    ['Missing Person', 'No member matched'],
  ] as const) {
    const page = await search({ member, party_vote: 'against' });
    expect(page.total).toBe(0);
    expect(page.notices).toEqual([
      expect.stringContaining(notice),
      expect.stringContaining('free votes'),
    ]);
  }
});

it('returns dependency and party selector recovery on both surfaces', async () => {
  await archive.mirror.runSync({ mode: 'init' });
  const base = { member: 'A1', party_vote: 'with' };
  for (const [input, reason, advice] of [
    [{ party_vote: 'against' }, 'party_vote_requires_member', 'Add a member'],
    [
      { member: 'A1', majority_party: 'LIB' },
      'majority_party_requires_party_vote',
      'set party_vote',
    ],
    [{ ...base, majority_party: 'CLP' }, 'ambiguous_party', 'auparl_list_reference'],
    [{ ...base, majority_party: 'Unlisted' }, 'unknown_party', 'auparl_list_reference'],
  ] as const) {
    const result = await runToolContract(searchDivisionsTool, input);
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({
      error: { data: { reason, recovery: { hint: expect.stringContaining(advice) } } },
    });
    expect(result.content).toContainEqual(
      expect.objectContaining({ text: expect.stringContaining(advice) }),
    );
  }
  expect(
    (await runToolContract(searchDivisionsTool, { ...base, party_vote: 'either' })).isError,
  ).toBe(true);
});
