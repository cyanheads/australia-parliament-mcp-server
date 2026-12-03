/** @fileoverview Speech query semantics and access paths through a real mirror reader. */
import { runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { searchSpeechesTool } from '@/mcp-server/tools/definitions/search-speeches.tool.js';
import { getMembersService } from '@/services/members/members-service.js';
import { advanceLiteralIndex } from '@/services/mirror/literal-index.js';
import type { MirrorPageQuery } from '@/services/mirror/mirror-page.js';
import { searchSpeeches } from '@/services/mirror/mirror-reader.js';
import { createSittingStore } from '@/services/mirror/sitting-store.js';
import { sittingXml } from '../hansard/fixtures.js';
import { earlyHouse, lateHouse, parsedHouse, setupArchive } from './archive-setup.js';

let archive: Awaited<ReturnType<typeof setupArchive>>;

beforeAll(async () => {
  archive = await setupArchive(105);
  archive.routes.set(
    `${parsedHouse}${earlyHouse}.xml`,
    () =>
      new Response(
        sittingXml(earlyHouse)
          .replace('Opening paragraph.', 'The House debated the Treasury budget.')
          .replace('That the bill be now read.', 'Housing investment has opened.')
          .replace('Companion Business', 'Café Policy')
          .replace('Final statement.', 'Final café national policy.'),
      ),
  );
  archive.routes.set(
    `${parsedHouse}${lateHouse}.xml`,
    () =>
      new Response(
        sittingXml(lateHouse, 'representatives', 105)
          .replace('Opening paragraph.', 'The House funded investment.')
          .replace('That the bill be now read.', 'That was the final item.')
          .replaceAll('Additional speech', 'Housing initiative'),
      ),
  );
  await archive.mirror.runSync({ mode: 'init' });
});

afterAll(async () => {
  await archive.close();
});

async function search(input: Parameters<typeof runToolContract>[1]) {
  const result = await runToolContract(searchSpeechesTool, input);
  expect(result.isError).not.toBe(true);
  const text = result.content
    .flatMap((part) => (part.type === 'text' ? [part.text] : []))
    .join('\n');
  const json = /^```json\n([\s\S]+?)\n```/u.exec(text)?.[1];
  expect(JSON.parse(json ?? '')).toStrictEqual(result.structuredContent);
  return searchSpeechesTool.output.parse(result.structuredContent);
}

it('preserves unquoted stemming, prefix operators, and relevance ties across date plans', async () => {
  const broad = await search({ query: 'housing invest* OR Treasury missing', order: 'relevance' });
  const bounded = await search({
    query: 'housing invest* OR Treasury missing',
    from: earlyHouse,
    until: lateHouse,
    house: 'representatives',
    order: 'relevance',
  });
  expect(broad.total).toBe(2);
  expect(bounded.rows).toEqual(broad.rows);
  expect(broad.rows.map(({ id }) => id).sort()).toEqual([
    `representatives/${earlyHouse}.1.3`,
    `representatives/${lateHouse}.1.3`,
  ]);
  expect(
    broad.rows.every(({ excerpt, text }) => excerpt === 'match' && text.startsWith('The House')),
  ).toBe(true);
});

it('lets the SQLite reader choose a plan using the actual sitting window and term', async () => {
  const members = await getMembersService().snapshot(AbortSignal.timeout(5_000));
  let plan: MirrorPageQuery | null = null;
  await searchSpeeches(
    {
      async read(query) {
        if (query && !('allRows' in query)) plan = query;
        return { state: 'ready', total: 0, rows: [], unknown: 0 };
      },
      async close() {},
    },
    {
      query: 'housing',
      from: lateHouse,
      until: lateHouse,
      limit: 5,
      offset: 0,
    },
    members,
  );
  expect(plan).toMatchObject({
    textSearch: {
      dates: [
        ['s.date >= ?', lateHouse],
        ['s.date <= ?', lateHouse],
      ],
      match: { stem: '"housing"' },
    },
  });
});

it('matches literal tokens before counting, uses the literal body occurrence and pages exact results', async () => {
  const bounded = { from: earlyHouse, until: lateHouse, house: 'representatives' };
  const first = await search({ ...bounded, query: '"HOUSING"', limit: 110 });
  expect(first).toMatchObject({
    total: 106,
    next_offset: 100,
    notices: [expect.stringContaining('limited to 100')],
  });
  expect(first.rows).toHaveLength(100);
  expect(first.rows[0]?.id).toBe(`representatives/${lateHouse}.3.0`);
  const next = await search({ ...bounded, query: '"housing"', limit: 110, offset: 100 });
  expect(next).toMatchObject({ total: 106, next_offset: null });
  expect(next.rows.map(({ id }) => id)).toEqual([
    ...Array.from({ length: 5 }, (_, i) => `representatives/${lateHouse}.3.${100 + i}`),
    `representatives/${earlyHouse}.1.3`,
  ]);
  expect(next.rows.at(-1)).toMatchObject({
    text: 'Housing investment has opened.',
    excerpt: 'match',
  });
  expect(await search({ ...bounded, query: '"housing"', offset: 110 })).toMatchObject({
    total: 106,
    next_offset: null,
    rows: [],
    notices: [expect.stringContaining('Offset 110')],
  });
  expect(await search({ query: '"housings"' })).toMatchObject({ total: 0, rows: [] });
});

it('evaluates mixed OR branches, matches folded adjacent heading tokens, and keeps phrase boundaries', async () => {
  const query = '"housing" invest* OR "cafe policy" final OR house "missing"';
  const expected = [
    {
      id: `representatives/${earlyHouse}.1.3`,
      excerpt: 'match',
      text: 'Housing investment has opened.',
    },
    {
      id: `representatives/${earlyHouse}.2.1`,
      excerpt: 'match',
      text: 'Final café national policy.',
    },
  ];
  for (const order of ['newest', 'relevance']) {
    const broad = await search({ query, order });
    const bounded = await search({ query, order, from: earlyHouse, until: earlyHouse });
    expect(broad.total).toBe(2);
    expect(broad.rows).toEqual(bounded.rows);
    expect(broad.rows).toEqual(
      expect.arrayContaining(expected.map((row) => expect.objectContaining(row))),
    );
  }
  expect(await search({ query: '"cafe policy"' })).toMatchObject({
    rows: [{ id: `representatives/${earlyHouse}.2.1`, excerpt: 'opening' }],
    total: 1,
  });
  expect(await search({ query: '"question honourable"' })).toMatchObject({ total: 0, rows: [] });
});

it('keeps exact matches, ranking, excerpts and totals stable across index activation', async () => {
  const inputs = [
    { query: '"housing"', limit: 2 },
    { query: '"housing"', order: 'relevance', limit: 2 },
    {
      query: '"housing" invest* OR "cafe policy" final OR house "missing"',
      from: earlyHouse,
      until: earlyHouse,
      order: 'relevance',
    },
    { query: '"cafe policy"', until: earlyHouse },
    { query: '"housing" invest*', include_full_text: true },
  ];
  const before = [];
  for (const input of inputs) before.push(await search(input));
  const store = createSittingStore(archive.path);
  try {
    const db = await store.raw();
    while (!advanceLiteralIndex(db)) {
      /* commit each range */
    }
  } finally {
    await store.close();
  }
  for (const [index, input] of inputs.entries()) expect(await search(input)).toEqual(before[index]);
});
