/** @fileoverview Speech query semantics and access paths through a real mirror reader. */
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { listReferenceTool } from '@/mcp-server/tools/definitions/list-reference.tool.js';
import { searchSpeechesTool } from '@/mcp-server/tools/definitions/search-speeches.tool.js';
import { getMembersService } from '@/services/members/members-service.js';
import { advanceLiteralIndex } from '@/services/mirror/literal-index.js';
import type { MirrorPageQuery } from '@/services/mirror/mirror-page.js';
import { searchSpeeches } from '@/services/mirror/mirror-reader.js';
import { createSittingStore } from '@/services/mirror/sitting-store.js';
import { compileSpeechQuery } from '@/services/mirror/speech-query.js';
import { readSpeechSearch } from '@/services/mirror/speech-search-plan.js';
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
          .replace(
            '<p>Additional speech 0.</p>',
            '<p>Housing for people who rented a home and near transport.</p>',
          )
          .replace(
            '<p>Additional speech 1.</p>',
            '<p>Housing rent relief and tax policy not ignored.</p>',
          )
          .replace(
            '<p>Additional speech 2.</p>',
            '<p>Housing policy and tax reform with zero loan.</p>',
          )
          .replace(
            '<p>Additional speech 3.</p>',
            '<p>Rent control debate before the tax vote.</p><p>Tax reform passed today.</p>',
          )
          .replace(
            '<p>Additional speech 4.</p>',
            '<p>Housing rental support without literal rent, plus NOT AND NEAR words.</p>',
          )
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
    total: 105,
    next_offset: 100,
    notices: [expect.stringContaining('limited to 100')],
  });
  expect(first.rows).toHaveLength(100);
  expect(first.rows[0]?.id).toBe(`representatives/${lateHouse}.3.0`);
  const next = await search({ ...bounded, query: '"housing"', limit: 110, offset: 100 });
  expect(next).toMatchObject({ total: 105, next_offset: null });
  expect(next.rows.map(({ id }) => id)).toEqual([
    ...Array.from({ length: 4 }, (_, i) => `representatives/${lateHouse}.3.${101 + i}`),
    `representatives/${earlyHouse}.1.3`,
  ]);
  expect(next.rows.at(-1)).toMatchObject({
    text: 'Housing investment has opened.',
    excerpt: 'match',
  });
  expect(await search({ ...bounded, query: '"housing"', offset: 110 })).toMatchObject({
    total: 105,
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

const id = (n: number) => `representatives/${lateHouse}.3.${n}`;

async function assertFullBooleanMatrixInProcess() {
  const store = createSittingStore(archive.path);
  try {
    const db = await store.raw();
    const cases: [string, string[]][] = [
      ['housing tax NOT rent', [id(2)]],
      ['housing AND NOT rent AND tax', [id(2)]],
      ['housing NOT rent tax', [id(2)]],
      ['housing AND tax', [id(1), id(2)]],
      ['housing NOT rent* tax', [id(2)]],
      ['housing NOT "rent" home', [id(0)]],
      ['housing NOT "rent" relief', []],
      ['"housing" NOT rent home', []],
      ['"housing" NOT rent tax', [id(2)]],
      ['"housing" NOT "rent" home', [id(0)]],
      ['"housing" NOT "rent" relief', []],
      ['housing tax NOT rent NOT loan', []],
      ['housing tax NOT rent OR "tax reform passed"', [id(2), id(3)]],
      ['"tax reform passed" OR housing tax NOT rent', [id(2), id(3)]],
      ['housing not ignored', [id(1)]],
      ['housing and transport near', [id(0)]],
      ['"NOT" "AND" "NEAR"', [id(4)]],
    ];
    for (const order of ['newest', 'relevance'] as const) {
      for (const bounded of [false, true]) {
        const dates = bounded
          ? ([
              ['s.house = ?', 'representatives'],
              ['s.date >= ?', lateHouse],
              ['s.date <= ?', lateHouse],
            ] as [string, ...string[]][])
          : [];
        const filters = [...dates, ["lower(p.talk_type) IS NOT 'interjection'"] as [string]];
        for (const [query, expectedIds] of cases) {
          const result = db.transaction(() =>
            readSpeechSearch(
              db,
              {
                match: compileSpeechQuery(query),
                dates,
                filters,
                defaultSpeechTypes: true,
                needsSitting: bounded,
                relevance: order === 'relevance',
                limit: 25,
                marker: null,
              },
              0,
            ),
          );
          db.exec(
            'DROP TABLE IF EXISTS temp.literal_fts; DROP VIEW IF EXISTS temp.literal_source;',
          );
          const gotIds = (result.rows as { document: string }[])
            .map((row) => (JSON.parse(row.document) as { id: string }).id)
            .sort();
          expect(gotIds, `${query} (${order}, bounded=${bounded})`).toEqual(expectedIds.toSorted());
          expect(result.total, `${query} total`).toBe(expectedIds.length);
        }
      }
    }
  } finally {
    await store.close();
  }
}

async function assertBooleanEndToEnd() {
  // Representative tool-contract round-trips covering Porter NOT, literal NOT, mixed NOT, AND, OR, excerpts, and escapes
  expect(
    (await search({ query: 'housing NOT rent tax', order: 'relevance' })).rows.map((r) => r.id),
  ).toEqual([id(2)]);
  expect(
    (
      await search({ query: 'housing AND NOT rent AND tax', from: lateHouse, until: lateHouse })
    ).rows.map((r) => r.id),
  ).toEqual([id(2)]);
  expect((await search({ query: 'housing NOT "rent" home' })).rows.map((r) => r.id)).toEqual([
    id(0),
  ]);
  expect((await search({ query: '"housing" NOT rent home', order: 'relevance' })).rows).toEqual([]);
  expect(
    (
      await search({ query: '"housing" NOT "rent" home', from: lateHouse, until: lateHouse })
    ).rows.map((r) => r.id),
  ).toEqual([id(0)]);
  expect((await search({ query: '"NOT" "AND" "NEAR"' })).rows.map((r) => r.id)).toEqual([id(4)]);
  expect((await search({ query: 'Not And Near' })).rows.map((r) => r.id)).toEqual([id(4)]);

  // Excerpt never highlights excluded term even when another OR branch matches a speech containing it
  for (const query of [
    'housing NOT rent OR passed',
    '"housing" NOT "rent" OR "passed today"',
    'housing NOT "rent" OR "passed today"',
  ]) {
    const res = await search({ query, from: lateHouse, until: lateHouse });
    const row3 = res.rows.find((r) => r.id === id(3));
    expect(row3).toBeDefined();
    expect(row3?.excerpt).toBe('match');
    expect(row3?.text).toBe('Tax reform passed today.');
  }
}

it('supports AND, binary NOT, Porter vs literal exclusions, and positive-only excerpts before index activation', async () => {
  await assertFullBooleanMatrixInProcess();
  await assertBooleanEndToEnd();
});

it('rejects invalid AND/NOT/NEAR/-term queries with actionable invalid_query hints and documents syntax', async () => {
  const invalidCases = [
    'NOT rent',
    'NOT rent housing',
    'housing OR NOT rent',
    'housing NOT',
    'housing NOT NOT rent',
    'housing NOT OR rent',
    'housing NOT AND rent',
    'AND rent',
    'housing AND',
    'housing AND AND rent',
    'housing OR AND rent',
    'housing AND OR rent',
    'housing AND NOT',
    'housing NEAR rent',
    'NEAR',
  ];
  for (const query of invalidCases) {
    const result = await runToolContract(searchSpeechesTool, { query });
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({
      error: {
        code: JsonRpcErrorCode.ValidationError,
        data: { reason: 'invalid_query', recovery: { hint: expect.any(String) } },
      },
    });
  }

  for (const query of ['-rent', 'housing -rent', '-"rent"']) {
    const result = await runToolContract(searchSpeechesTool, { query });
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({
      error: {
        code: JsonRpcErrorCode.ValidationError,
        data: {
          reason: 'invalid_query',
          recovery: { hint: expect.stringContaining('NOT') },
        },
      },
    });
    const text = result.content.flatMap((b) => (b.type === 'text' ? [b.text] : [])).join('\n');
    expect(text).toContain('NOT');
  }

  // Reference topic search_syntax documents AND, NOT, precedence, -term, and NEAR
  const ref = await runToolContract(listReferenceTool, { topic: 'search_syntax' });
  expect(ref.isError).not.toBe(true);
  const refText = ref.content.flatMap((b) => (b.type === 'text' ? [b.text] : [])).join('\n');
  for (const needle of ['AND', 'NOT', 'OR', '-term', 'NEAR']) {
    expect(refText).toContain(needle);
  }
});

it('scans worst-case queries and heading/bill filters in linear time without regex backtracking', async () => {
  const members = await getMembersService().snapshot(AbortSignal.timeout(5_000));
  const noopReader = {
    async read() {
      return { state: 'ready' as const, total: 0, rows: [], unknown: 0 };
    },
    async close() {},
  };
  const measure = async (n: number) => {
    const queryCases = [`"${'a'.repeat(n)}`, `${'a-'.repeat(n / 2)}!`, `${'a '.repeat(n / 2)}`];
    const filterCases = [
      `${'a_'.repeat(n / 2)}*`,
      `${'a-'.repeat(n / 2)}!`,
      `${'a '.repeat(n / 2)}`,
    ];
    const start = process.threadCpuUsage();
    for (const input of queryCases) {
      try {
        compileSpeechQuery(input);
      } catch {
        /* expected for invalid cases */
      }
    }
    for (const heading of filterCases) {
      await searchSpeeches(noopReader, { heading, limit: 5, offset: 0 }, members);
    }
    const diff = process.threadCpuUsage(start);
    return diff.user + diff.system;
  };
  // Warm up JIT
  await measure(1_000);
  const tSmall = Math.max(await measure(5_000), 1);
  const tLarge = await measure(80_000);
  // 16x input growth must stay well below quadratic (256x); 64x budget absorbs noise cleanly.
  expect(tLarge / tSmall).toBeLessThan(64);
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

it('keeps AND, binary NOT, Porter vs literal exclusions, and excerpts accurate after index activation', async () => {
  await assertFullBooleanMatrixInProcess();
  await assertBooleanEndToEnd();
});
