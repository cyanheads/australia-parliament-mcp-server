/** @fileoverview Date cutoffs for the live archive and committed search snapshot. */
import { runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { expect, it } from 'vitest';
import { listReferenceTool } from '@/mcp-server/tools/definitions/list-reference.tool.js';
import { searchDivisionsTool } from '@/mcp-server/tools/definitions/search-divisions.tool.js';
import { searchSpeechesTool } from '@/mcp-server/tools/definitions/search-speeches.tool.js';
import {
  earlyHouse,
  lateHouse,
  listing,
  modified,
  parsedHouse,
  parsedSenate,
  senateDay,
  setupArchive,
} from './archive-setup.js';

function read(result: Awaited<ReturnType<typeof runToolContract>>) {
  expect(result.isError).not.toBe(true);
  const first = result.content[0];
  expect(first?.type).toBe('text');
  const block =
    first?.type === 'text' ? /^```json\n([\s\S]+?)\n```/u.exec(first.text)?.[1] : undefined;
  expect(JSON.parse(block ?? '')).toEqual(result.structuredContent);
  return result.structuredContent;
}

it('keeps existing results and notices when the date bounds are covered', async () => {
  const archive = await setupArchive();
  try {
    await archive.mirror.runSync({ mode: 'init' });
    for (const tool of [searchSpeechesTool, searchDivisionsTool]) {
      const result = read(await runToolContract(tool, { from: lateHouse, limit: 1 }));
      expect(result).toMatchObject({
        total: expect.any(Number),
        next_offset: 1,
        notices: [],
        indexed_through: { representatives: lateHouse, senate: senateDay },
      });
    }
    const dates = await runToolContract(listReferenceTool, {
      topic: 'sitting_days',
      house: 'representatives',
      year: 2023,
    });
    expect(read(dates)).toMatchObject({ data: { dates: [earlyHouse] }, notices: [] });
  } finally {
    await archive.close();
  }
});

it.each([searchSpeechesTool, searchDivisionsTool])(
  '$name reports separate committed cutoffs and ignores a later failed import',
  async (tool) => {
    const archive = await setupArchive();
    const failedDay = '2024-06-06';
    try {
      archive.routes.set(parsedHouse, () =>
        listing({ [earlyHouse]: modified, [lateHouse]: modified, [failedDay]: modified }),
      );
      archive.routes.set(
        `${parsedHouse}${failedDay}.xml`,
        () => new Response(null, { status: 404 }),
      );
      await archive.mirror.runSync({ mode: 'init' });
      expect(await archive.mirror.status()).toMatchObject({
        latest_loaded: { representatives: lateHouse, senate: senateDay },
        failed_days: expect.arrayContaining([
          expect.objectContaining({ date: failedDay, loaded: false }),
        ]),
      });
      const requested = archive.requests.length;
      const houseCutoff = expect.stringContaining(`House of Representatives: ${lateHouse}`);
      const senateCutoff = expect.stringContaining(`Senate: ${senateDay}`);
      const covered = tool.output.parse(
        read(await runToolContract(tool, { from: lateHouse, limit: 1 })),
      );
      const straddles = await runToolContract(tool, {
        from: lateHouse,
        until: failedDay,
        limit: 1,
      });
      expect(read(straddles)).toEqual({ ...covered, notices: [houseCutoff, senateCutoff] });
      const future = read(await runToolContract(tool, { from: failedDay, limit: 1 }));
      expect(future).toMatchObject({
        total: 0,
        indexed_through: { representatives: lateHouse, senate: senateDay },
        rows: [],
        next_offset: null,
        notices: [houseCutoff, senateCutoff],
      });
      const senate = read(
        await runToolContract(tool, { house: 'senate', until: failedDay, limit: 1 }),
      );
      expect(senate).toMatchObject({
        notices: [senateCutoff],
        indexed_through: { representatives: lateHouse, senate: senateDay },
      });
      const unequal = read(await runToolContract(tool, { until: senateDay, limit: 1 }));
      expect(unequal).toMatchObject({ notices: [houseCutoff] });
      if (tool === searchSpeechesTool) {
        const venue = await runToolContract(searchSpeechesTool, {
          venue: 'federation_chamber',
          from: failedDay,
        });
        expect(read(venue)).toMatchObject({ total: 0, notices: [houseCutoff] });
      }
      expect(archive.requests.slice(requested).filter(({ url }) => url === parsedHouse)).toEqual(
        [],
      );
    } finally {
      await archive.close();
    }
  },
);

it('reports an eligible house with no loaded sittings after an import completes', async () => {
  const archive = await setupArchive();
  try {
    archive.routes.set(
      `${parsedSenate}${senateDay}.xml`,
      () => new Response(null, { status: 404 }),
    );
    await archive.mirror.runSync({ mode: 'init' });
    for (const tool of [searchDivisionsTool, searchSpeechesTool]) {
      const result = read(await runToolContract(tool, { house: 'senate', from: senateDay }));
      expect(result).toMatchObject({
        total: 0,
        indexed_through: { representatives: lateHouse, senate: null },
        notices: [expect.stringContaining('No Senate sittings')],
      });
      expect(
        read(await runToolContract(tool, { house: 'senate', until: '2005-12-31' })),
      ).toMatchObject({
        notices: ['The Hansard archive starts on 2006-02-07.'],
      });
    }
  } finally {
    await archive.close();
  }
});

it('reports both cutoffs on unknown selectors and past-end pages', async () => {
  const archive = await setupArchive();
  try {
    await archive.mirror.runSync({ mode: 'init' });
    for (const tool of [searchSpeechesTool, searchDivisionsTool]) {
      const selector =
        tool === searchSpeechesTool ? { speaker: 'NoSuchPerson' } : { member: 'NoSuchPerson' };
      for (const input of [selector, { offset: 9999 }]) {
        const result = read(await runToolContract(tool, input));
        expect(result).toMatchObject({
          rows: [],
          indexed_through: { representatives: lateHouse, senate: senateDay },
          next_offset: null,
        });
      }
    }
  } finally {
    await archive.close();
  }
});

it('reports the latest listed date for both a partial year and a future year', async () => {
  const archive = await setupArchive();
  try {
    for (const [year, dates] of [
      [2024, [lateHouse]],
      [2025, []],
    ] as const) {
      const result = await runToolContract(listReferenceTool, {
        topic: 'sitting_days',
        house: 'representatives',
        year,
      });
      expect(read(result)).toMatchObject({
        data: { dates },
        notices: [expect.stringContaining(`House of Representatives: ${lateHouse}`)],
      });
    }
  } finally {
    await archive.close();
  }
});
