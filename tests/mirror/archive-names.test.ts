/**
 * @fileoverview Archive-era identity resolution through both indexed tools.
 * @module tests/mirror/archive-names.test
 */
import { runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { searchDivisionsTool } from '@/mcp-server/tools/definitions/search-divisions.tool.js';
import { searchSpeechesTool } from '@/mcp-server/tools/definitions/search-speeches.tool.js';
import { handbookUrl } from '../fixtures/parliament-sources.js';
import { setupArchive } from './archive-setup.js';

function check(result: Awaited<ReturnType<typeof runToolContract>>, expected: object) {
  expect(result.isError).not.toBe(true);
  expect(result.structuredContent).toMatchObject(expected);
  const first = result.content[0];
  const json = first?.type === 'text' && /^```json\n([\s\S]+?)\n```/u.exec(first.text)?.[1];
  if (!json) throw new Error('Expected a JSON result');
  expect(JSON.parse(json)).toStrictEqual(result.structuredContent);
}

let archive: Awaited<ReturnType<typeof setupArchive>>;

beforeAll(async () => {
  archive = await setupArchive();
  archive.routes.set(`${handbookUrl}individuals?page=2`, () =>
    Response.json({
      value: [
        {
          PHID: 'B2',
          GivenName: 'Ben',
          FamilyName: 'McKay',
          DisplayName: 'Ben McKay',
          InCurrentParliament: 'True',
        },
        {
          PHID: 'H1',
          GivenName: 'Pat',
          FamilyName: 'McKay',
          DisplayName: 'Dr Pat McKay',
          InCurrentParliament: 'False',
          ServiceHistory_End: '1999-01-01',
        },
        {
          PHID: 'H2',
          GivenName: 'Ada',
          FamilyName: 'McKay',
          DisplayName: 'Dame Ada McKay',
          InCurrentParliament: 'False',
          ServiceHistory_End: '1951-03-19',
        },
      ],
    }),
  );
  await archive.mirror.runSync({ mode: 'init' });
});

afterAll(async () => {
  await archive.close();
});

it.each([
  [searchSpeechesTool, { speaker: 'Pat McKay' }],
  [searchDivisionsTool, { member: 'Pat McKay' }],
  [searchDivisionsTool, { member: 'Pat McKay', vote: ['aye'] }],
] as const)('reports prior service and coverage for $0.name $1', async (tool, input) => {
  const earlier = { from: '1998-01-01' };
  const result = await runToolContract(tool, { ...input, ...earlier });
  check(result, {
    rows: [],
    total: 0,
    next_offset: null,
    notices: expect.arrayContaining([
      expect.stringContaining('archive starts on 2006-02-07'),
      expect.stringContaining('service ended before'),
    ]),
  });
});

it('offers only archive-era candidates when removing a title', async () => {
  for (const result of [
    await runToolContract(searchSpeechesTool, { speaker: 'Dr McKay' }),
    await runToolContract(searchDivisionsTool, { member: 'Dr McKay' }),
  ]) {
    expect(result.structuredContent).toMatchObject({
      error: {
        data: {
          reason: 'ambiguous_member',
          candidates: [{ phid: 'A1' }, { phid: 'B2' }],
          recovery: { hint: 'Select one candidate PHID or prefixed OpenAustralia person ID.' },
        },
      },
    });
    const text = result.content
      .flatMap((block) => (block.type === 'text' ? [block.text] : []))
      .join(' ');
    expect(text).toContain('Ada McKay');
    expect(text).toContain('Ben McKay');
    expect(text).not.toContain('Pat McKay');
    expect(text).toContain('Select one candidate PHID');
  }
});

it('uses titled names for speeches and recorded votes', async () => {
  check(await runToolContract(searchSpeechesTool, { speaker: 'Ms Ada McKay MP', limit: 1 }), {
    total: 2,
  });
  check(await runToolContract(searchDivisionsTool, { member: 'Ms Ada McKay MP', vote: ['aye'] }), {
    total: 1,
    rows: [{ member_vote: 'aye' }],
  });
});

it('keeps historical PHIDs exact', async () => {
  check(await runToolContract(searchDivisionsTool, { member: 'H1', limit: 1 }), { total: 4 });
});

it('requires an ID when a historical name gives way to a different archive match', async () => {
  for (const result of [
    await runToolContract(searchSpeechesTool, { speaker: 'Dame Ada McKay' }),
    await runToolContract(searchDivisionsTool, { member: 'Dame Ada McKay', vote: ['aye'] }),
    await runToolContract(searchDivisionsTool, { member: 'McKay, Dame Ada' }),
  ]) {
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({
      error: {
        message: expect.stringContaining('auparl_search_members'),
        data: {
          reason: 'ambiguous_member',
          candidates: [{ phid: 'A1' }],
          recovery: { hint: expect.stringContaining('Verify the intended person') },
        },
      },
    });
    const text = result.content.map((block) => block.type === 'text' && block.text).join(' ');
    expect(text).toContain('auparl_search_members');
    expect(text).toContain('Ada McKay (A1');
    expect(text).toContain('Verify the intended person');
    expect(text).toContain('ambiguous_member');
  }
  check(await runToolContract(searchDivisionsTool, { member: 'H2', limit: 1 }), {
    notices: [expect.stringContaining('service history')],
  });
});
