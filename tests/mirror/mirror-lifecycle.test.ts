/** @fileoverview Lease, restart, conditional refresh and archive reconciliation against SQLite. */
import { statfs } from 'node:fs/promises';
import { dirname } from 'node:path';
import { runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { describe, expect, it, vi } from 'vitest';
import { getSittingTool } from '@/mcp-server/tools/definitions/get-sitting.tool.js';
import { listReferenceTool } from '@/mcp-server/tools/definitions/list-reference.tool.js';
import { getMembersService } from '@/services/members/members-service.js';
import { initMirrorService } from '@/services/mirror/mirror-service.js';
import { createSittingStore } from '@/services/mirror/sitting-store.js';
import { originalXml, sittingXml } from '../hansard/fixtures.js';
import {
  earlyHouse,
  lateHouse,
  listing,
  modified,
  originalHouse,
  parsedHouse,
  parsedSenate,
  senateDay,
  setupArchive,
} from './archive-setup.js';

vi.mock('node:fs/promises', { spy: true });

const earlyKey = { house: 'representatives', date: earlyHouse } as const;
const lateKey = { house: 'representatives', date: lateHouse } as const;
const earlyFile = `${parsedHouse}${earlyHouse}.xml`;
const lateFile = `${parsedHouse}${lateHouse}.xml`;
const senateFile = `${parsedSenate}${senateDay}.xml`;
const changed = '2024-06-07 11:20';

describe('Hansard mirror lifecycle', () => {
  it('explains a sitting-days request wholly before archive coverage', async () => {
    const archive = await setupArchive();
    try {
      const result = await runToolContract(listReferenceTool, {
        topic: 'sitting_days',
        house: 'representatives',
        year: 2005,
      });
      expect(result.structuredContent).toMatchObject({
        data: { house: 'representatives', year: 2005, dates: [] },
        notices: ['Hansard coverage begins on 2006-02-07.'],
      });
      expect(result.content[0]).toMatchObject({
        text: expect.stringContaining('Hansard coverage begins on 2006-02-07.'),
      });
      expect(archive.requests).toEqual([]);
    } finally {
      await archive.close();
    }
  });

  it('requires 12 GiB free before requesting the archive for an empty import', async () => {
    const archive = await setupArchive();
    try {
      const disk = await statfs(dirname(archive.path));
      const blockSizeBytes = 4096;
      const blocksPerGiB = 1024 ** 3 / blockSizeBytes;
      vi.mocked(statfs).mockResolvedValueOnce({
        ...disk,
        bsize: blockSizeBytes,
        bavail: 6 * blocksPerGiB,
      });

      await expect(archive.mirror.runSync({ mode: 'init' })).rejects.toMatchObject({
        message: expect.stringContaining('12 GiB'),
        data: { reason: 'mirror_insufficient_disk' },
      });
      expect(archive.requests).toEqual([]);

      vi.mocked(statfs).mockResolvedValueOnce({
        ...disk,
        bsize: blockSizeBytes,
        bavail: 12 * blocksPerGiB,
      });
      await expect(archive.mirror.runSync({ mode: 'init' })).resolves.toMatchObject({ total: 3 });
    } finally {
      await archive.close();
    }
  });

  it.each([
    [404, '', 'original_upstream_unavailable'],
    [200, '<body>Archive unavailable</body>', 'original_upstream_format'],
  ])(
    'continues indexing parsed sittings when the original listing returns %s',
    async (status, body, reason) => {
      const archive = await setupArchive();
      try {
        const { mirror, routes } = archive;
        const originalListing = routes.get(originalHouse);
        if (!originalListing) throw new Error('Missing original listing fixture');
        routes.set(originalHouse, () => new Response(status === 404 ? null : body, { status }));
        await mirror.runSync({ mode: 'init' });
        expect(await mirror.lookup(earlyKey)).toMatchObject({ venue_known: false });
        expect(await mirror.lookup({ house: 'senate', date: senateDay })).toMatchObject({
          date: senateDay,
        });
        const coverage = await runToolContract(listReferenceTool, { topic: 'coverage' });
        expect(coverage.structuredContent).toMatchObject({
          data: {
            mirror_ready: true,
            latest_loaded: { representatives: lateHouse, senate: senateDay },
            unknown_venue_days: 2,
            failed_days: [
              {
                house: 'representatives',
                date: earlyHouse,
                reason,
                loaded: true,
                venue_known: false,
              },
              {
                house: 'representatives',
                date: lateHouse,
                reason,
                loaded: true,
                venue_known: false,
              },
            ],
          },
        });
        const first = coverage.content[0];
        const json =
          first?.type === 'text' &&
          /^(`{3,})json\r?\n([\s\S]*?)\r?\n\1(?:\r?\n|$)/u.exec(first.text)?.[2];
        expect(JSON.parse(json || '')).toEqual(coverage.structuredContent);

        routes.set(originalHouse, originalListing);
        await mirror.runSync({ mode: 'refresh' });
        expect((await mirror.lookup(earlyKey))?.speeches[2]?.venue).toBe('federation_chamber');

        routes.set(originalHouse, () => new Response(null, { status: 404 }));
        routes.set(parsedHouse, () => listing({ [earlyHouse]: changed, [lateHouse]: modified }));
        await mirror.runSync({ mode: 'refresh' });
        expect((await mirror.lookup(earlyKey))?.speeches[2]?.venue).toBe('federation_chamber');
        expect(await mirror.status()).toMatchObject({
          unknown_venue_days: 1,
          failed_days: [
            {
              date: earlyHouse,
              reason: 'original_upstream_unavailable',
              loaded: true,
              venue_known: true,
            },
            {
              date: lateHouse,
              reason: 'original_upstream_unavailable',
              loaded: true,
              venue_known: false,
            },
          ],
        });

        routes.set(parsedHouse, () => listing({ [earlyHouse]: modified, [lateHouse]: modified }));
        routes.set(
          earlyFile,
          () =>
            new Response(sittingXml(earlyHouse).replace('Opening paragraph.', 'New parsed text.')),
        );
        await mirror.runSync({ mode: 'refresh' });
        expect(await mirror.lookup(earlyKey)).toMatchObject({ venue_known: false });
        expect((await mirror.lookup(earlyKey))?.speeches[1]?.text).toContain('New parsed text.');
      } finally {
        await archive.close();
      }
    },
  );

  it('fences a second writer, resumes init and reconciles changes behind its cursor', async () => {
    const archive = await setupArchive();
    const reader = initMirrorService(archive.path);
    const abort = new AbortController();
    try {
      await expect(reader.runSync({ mode: 'refresh' })).rejects.toMatchObject({
        data: { reason: 'mirror_initializing' },
      });
      const originalLate = archive.routes.get(lateFile);
      archive.routes.set(lateFile, () => {
        abort.abort(new Error('Stop after first committed sitting'));
        return new Response(null, { status: 404 });
      });
      const firstListing = () => listing({ [earlyHouse]: modified, [lateHouse]: modified });
      let competingOutcome: Promise<unknown> | undefined;
      archive.routes.set(parsedHouse, () => {
        archive.routes.set(parsedHouse, firstListing);
        competingOutcome = reader.runSync({ mode: 'init' }).catch((error: unknown) => error);
        return firstListing();
      });
      await expect(archive.mirror.runSync({ mode: 'init', signal: abort.signal })).rejects.toThrow(
        'Stop after first committed sitting',
      );
      expect(await competingOutcome).toMatchObject({ data: { reason: 'sync_locked' } });
      expect(await reader.ready()).toBe(false);
      expect(await reader.lookup(earlyKey)).toMatchObject({ date: earlyHouse, venue_known: true });
      expect(await reader.lookup(lateKey)).toBeUndefined();

      archive.routes.set(parsedHouse, () =>
        listing({ [earlyHouse]: changed, [lateHouse]: modified }),
      );
      if (!originalLate) throw new Error('Missing late fixture');
      archive.routes.set(lateFile, originalLate);
      archive.routes.set(
        earlyFile,
        () =>
          new Response(
            sittingXml(earlyHouse).replace('Opening paragraph.', 'Reconciled archive wording.'),
          ),
      );
      archive.requests.length = 0;
      await reader.runSync({ mode: 'init' });
      expect(archive.requests.filter(({ url }) => [earlyFile, lateFile].includes(url))).toEqual([
        { url: lateFile, etag: null, modifiedSince: null },
        { url: earlyFile, etag: '"early"', modifiedSince: null },
      ]);
      expect(await reader.ready()).toBe(true);
      expect((await reader.lookup(earlyKey))?.speeches[1]?.text).toContain(
        'Reconciled archive wording.',
      );
      expect(await reader.verify()).toMatchObject({
        fts: true,
        latest_loaded: { representatives: lateHouse, senate: senateDay },
      });
    } finally {
      await reader.close();
      await archive.close();
    }
  });

  it('reuses a 304, changes venue independently, and preserves then replaces the searchable document', async () => {
    const archive = await setupArchive();
    try {
      const { mirror, requests, routes } = archive;
      await mirror.runSync({ mode: 'init' });
      expect(await mirror.status()).toMatchObject({
        unknown_venue_days: 1,
        failed_days: [
          { house: 'representatives', date: lateHouse, reason: 'original_upstream_unavailable' },
        ],
      });
      routes.set(parsedHouse, () => listing({ [earlyHouse]: changed, [lateHouse]: modified }));
      routes.set(originalHouse, () => listing({ [earlyHouse]: changed, [lateHouse]: modified }));
      routes.set(earlyFile, () => new Response(null, { status: 304 }));
      routes.set(
        `${originalHouse}${earlyHouse}.xml`,
        () =>
          new Response(
            originalXml(earlyHouse).replace(
              /<maincomm\.xscript>[\s\S]*?<\/maincomm\.xscript>/u,
              '',
            ),
          ),
      );
      routes.set(`${originalHouse}${lateHouse}.xml`, () => new Response(originalXml(lateHouse)));
      requests.length = 0;
      await mirror.runSync({ mode: 'refresh' });
      expect(requests.filter(({ url }) => url === earlyFile)).toEqual([
        { url: earlyFile, etag: '"early"', modifiedSince: null },
      ]);
      expect((await mirror.lookup(earlyKey))?.speeches[2]?.venue).toBe('chamber');
      expect((await mirror.lookup(lateKey))?.speeches[2]?.venue).toBe('federation_chamber');
      expect(await mirror.status()).toMatchObject({ unknown_venue_days: 0, failed_days: [] });

      requests.length = 0;
      await mirror.runSync({ mode: 'refresh' });
      expect(requests.filter(({ url }) => url.endsWith('.xml'))).toEqual([]);

      routes.set(originalHouse, () => listing({ [earlyHouse]: modified, [lateHouse]: modified }));
      routes.set(
        `${originalHouse}${earlyHouse}.xml`,
        () => new Response(originalXml(earlyHouse).replace('statements', 'Unrelated business')),
      );
      await mirror.runSync({ mode: 'refresh' });
      expect(await mirror.status()).toMatchObject({
        unknown_venue_days: 0,
        failed_days: [
          {
            date: earlyHouse,
            reason: 'original_unresolved_venue',
            loaded: true,
            venue_known: true,
          },
        ],
      });
      expect((await mirror.lookup(earlyKey))?.speeches[2]?.venue).toBe('chamber');
      routes.set(originalHouse, () => listing({ [earlyHouse]: changed, [lateHouse]: modified }));
      routes.set(`${originalHouse}${earlyHouse}.xml`, () => new Response(originalXml(earlyHouse)));

      // A listing marker can move backward. Failure retains the old *successful* marker and its ETag.
      routes.set(parsedHouse, () => listing({ [earlyHouse]: modified, [lateHouse]: modified }));
      routes.set(earlyFile, () => new Response('<broken>'));
      await mirror.runSync({ mode: 'refresh' });
      expect(await mirror.status()).toMatchObject({
        ready: true,
        failed_days: [
          { date: earlyHouse, reason: 'parsed_upstream_format', loaded: true, venue_known: true },
        ],
      });
      const members = await getMembersService().snapshot(new AbortController().signal);
      const query = { from: earlyHouse, until: earlyHouse, query: 'Opening', limit: 10, offset: 0 };
      expect(await mirror.searchSpeeches(query, members)).toMatchObject({ total: 1 });
      expect((await mirror.lookup(earlyKey))?.speeches[2]?.venue).toBe('chamber');

      requests.length = 0;
      routes.set(
        earlyFile,
        () =>
          new Response(
            sittingXml(earlyHouse).replace('Opening paragraph.', 'Replacement passage.'),
            { headers: { etag: '"replacement"' } },
          ),
      );
      await mirror.runSync({ mode: 'refresh' });
      expect(requests.filter(({ url }) => url === earlyFile)).toEqual([
        { url: earlyFile, etag: '"early"', modifiedSince: null },
      ]);
      expect(await mirror.searchSpeeches(query, members)).toMatchObject({ total: 0 });
      expect(
        await mirror.searchSpeeches({ ...query, query: 'Replacement' }, members),
      ).toMatchObject({ total: 1 });
      expect(await mirror.verify()).toMatchObject({ fts: true, failed_days: [] });
    } finally {
      await archive.close();
    }
  });

  it('records an initial failed attempt, retries it and keeps a day absent from a later listing', async () => {
    const archive = await setupArchive();
    const key = { house: 'senate', date: senateDay } as const;
    try {
      const { mirror, routes, requests } = archive;
      routes.set(senateFile, () => new Response(null, { status: 404 }));
      await mirror.runSync({ mode: 'init' });
      expect(await mirror.lookup(key)).toBeUndefined();
      expect(await mirror.status()).toMatchObject({
        ready: true,
        latest_loaded: { senate: null },
        latest_attempted: { senate: senateDay },
        failed_days: expect.arrayContaining([
          {
            house: 'senate',
            date: senateDay,
            reason: 'parsed_upstream_unavailable',
            loaded: false,
            venue_known: null,
          },
        ]),
      });
      routes.set(
        senateFile,
        () =>
          new Response(sittingXml(senateDay, 'senate'), {
            headers: { 'last-modified': 'Wed, 05 Jun 2024 04:20:00 GMT' },
          }),
      );
      await mirror.runSync({ mode: 'refresh' });
      expect(await mirror.lookup(key)).toMatchObject({ date: senateDay });

      requests.length = 0;
      routes.set(parsedSenate, () => listing({ [senateDay]: changed }));
      await mirror.runSync({ mode: 'refresh' });
      expect(requests.filter(({ url }) => url === senateFile)).toEqual([
        { url: senateFile, etag: null, modifiedSince: null },
      ]);

      requests.length = 0;
      routes.set(parsedSenate, () => listing({ '2000-01-01': modified }));
      await mirror.runSync({ mode: 'refresh' });
      expect(requests.some(({ url }) => url.startsWith(parsedSenate) && url.endsWith('.xml'))).toBe(
        false,
      );
      expect(await mirror.lookup(key)).toMatchObject({ date: senateDay });
      expect(await mirror.status()).toMatchObject({ latest_loaded: { senate: senateDay } });
    } finally {
      await archive.close();
    }
  });

  it('replaces generation 1 emphasis in stored speeches and both sitting outputs', async () => {
    const archive = await setupArchive();
    const store = createSittingStore(archive.path);
    try {
      const xml = sittingXml(earlyHouse).replace('Opening paragraph.', 'Blackadder<i>, </i>when');
      archive.routes.set(earlyFile, () => new Response(xml));
      await archive.mirror.runSync({ mode: 'init' });
      const db = await store.raw();
      const corrected = 'Blackadder<em>,</em> when';
      const original = 'Blackadder*,* when';
      db.prepare(
        'UPDATE sittings SET document = replace(document, ?, ?), parser_version = 1 WHERE id = ?',
      ).run(corrected, original, `representatives/${earlyHouse}`);
      expect((await archive.mirror.lookup(earlyKey))?.speeches[1]?.markdown).toContain(original);
      await archive.mirror.runSync({ mode: 'refresh' });
      const result = await runToolContract(getSittingTool, {
        speech_id: `representatives/${earlyHouse}.1.3`,
        outline: 'none',
        include_text: true,
        limit: 1,
      });
      expect(result.structuredContent).toMatchObject({
        texts: [{ markdown: expect.stringContaining(corrected) }],
      });
      expect(result.content[0]).toMatchObject({ text: expect.stringContaining(corrected) });
    } finally {
      await store.close();
      await archive.close();
    }
  });

  it('re-parses stale parser_version rows without If-None-Match on refresh and init, then makes zero XML requests', async () => {
    const archive = await setupArchive();
    const store = createSittingStore(archive.path);
    try {
      const { mirror, requests, routes } = archive;
      routes.set(`${originalHouse}${lateHouse}.xml`, () => new Response(originalXml(lateHouse)));
      routes.set(
        earlyFile,
        () =>
          new Response(
            sittingXml(earlyHouse).replace(
              '>First Bill</bill>',
              '>\nAppropriation Bill (No\n. 3) 2006-2007\n</bill>',
            ),
            { headers: { etag: '"early"' } },
          ),
      );
      await mirror.runSync({ mode: 'init' });

      // Simulate an upgraded pre-v5 mirror: parser_version = NULL and dirty pre-#44 bill title in document.
      const db = await store.raw();
      const storedEarly = db
        .prepare<{ document: string; parser_version: number | null }>(
          'SELECT document, parser_version FROM sittings WHERE id = ?',
        )
        .get(`representatives/${earlyHouse}`);
      if (!storedEarly) throw new Error('Missing stored early sitting');
      expect(storedEarly.parser_version).toBe(2);
      const dirtyDoc = storedEarly.document.replace(
        'Appropriation Bill (No. 3) 2006-2007',
        'Appropriation Bill (No\\n. 3) 2006-2007',
      );
      db.prepare('UPDATE sittings SET document = ?, parser_version = NULL WHERE id = ?').run(
        dirtyDoc,
        `representatives/${earlyHouse}`,
      );
      db.prepare('UPDATE sittings SET parser_version = NULL WHERE id = ?').run(
        `senate/${senateDay}`,
      );

      requests.length = 0;
      await mirror.runSync({ mode: 'refresh' });

      // Stale rows omit If-None-Match and House days re-evaluate origxml even when venue_known = 1.
      expect(requests.filter(({ url }) => url.endsWith('.xml'))).toEqual([
        { url: earlyFile, etag: null, modifiedSince: null },
        { url: `${originalHouse}${earlyHouse}.xml`, etag: null, modifiedSince: null },
        { url: senateFile, etag: null, modifiedSince: null },
      ]);
      const refreshedEarly = await mirror.lookup(earlyKey);
      expect(refreshedEarly?.bills[0]?.title).toBe('Appropriation Bill (No. 3) 2006-2007');
      expect(refreshedEarly?.venue_known).toBe(true);
      expect(db.prepare('SELECT id, parser_version FROM sittings ORDER BY id').all()).toEqual([
        { id: `representatives/${earlyHouse}`, parser_version: 2 },
        { id: `representatives/${lateHouse}`, parser_version: 2 },
        { id: `senate/${senateDay}`, parser_version: 2 },
      ]);

      // Follow-up refresh makes zero .xml requests once every row reaches PARSER_VERSION.
      requests.length = 0;
      await mirror.runSync({ mode: 'refresh' });
      expect(requests.filter(({ url }) => url.endsWith('.xml'))).toEqual([]);

      // Mode init also re-parses stale rows (parser_version = 0).
      db.prepare('UPDATE sittings SET parser_version = 0 WHERE id = ?').run(`senate/${senateDay}`);
      requests.length = 0;
      await mirror.runSync({ mode: 'init' });
      expect(requests.filter(({ url }) => url.endsWith('.xml'))).toEqual([
        { url: senateFile, etag: null, modifiedSince: null },
      ]);
      expect(
        db.prepare('SELECT parser_version FROM sittings WHERE id = ?').get(`senate/${senateDay}`),
      ).toEqual({ parser_version: 2 });
    } finally {
      await store.close();
      await archive.close();
    }
  });

  it('preserves stale parser_version on scrapedxml/transient origxml failures and demotes venue_known on stale unresolved origxml', async () => {
    const archive = await setupArchive();
    const store = createSittingStore(archive.path);
    try {
      const { mirror, requests, routes } = archive;
      routes.set(`${originalHouse}${lateHouse}.xml`, () => new Response(originalXml(lateHouse)));
      await mirror.runSync({ mode: 'init' });

      const db = await store.raw();
      const earlyId = `representatives/${earlyHouse}`;
      const rowState = db.prepare(
        'SELECT venue_known, failure, parser_version FROM sittings WHERE id = ?',
      );

      // 1) Failed scrapedxml preserves prior.document and stale parser_version for retry.
      db.prepare('UPDATE sittings SET parser_version = NULL WHERE id = ?').run(earlyId);
      const originalEarly = routes.get(earlyFile);
      if (!originalEarly) throw new Error('Missing early fixture');
      routes.set(earlyFile, () => new Response(null, { status: 404 }));
      await mirror.runSync({ mode: 'refresh' });
      expect(rowState.get(earlyId)).toEqual({
        venue_known: 1,
        failure: 'parsed_upstream_unavailable',
        parser_version: null,
      });
      expect((await mirror.lookup(earlyKey))?.speeches[2]?.venue).toBe('federation_chamber');

      // 2) Transient origxml failure when matchesParsedSitting retains prior.document preserves venue_known=1 and stale parser_version.
      routes.set(earlyFile, originalEarly);
      routes.set(`${originalHouse}${earlyHouse}.xml`, () => new Response(null, { status: 404 }));
      requests.length = 0;
      await mirror.runSync({ mode: 'refresh' });
      expect(requests.filter(({ url }) => url === earlyFile)).toEqual([
        { url: earlyFile, etag: null, modifiedSince: null },
      ]);
      expect(rowState.get(earlyId)).toEqual({
        venue_known: 1,
        failure: 'original_upstream_unavailable',
        parser_version: null,
      });
      expect((await mirror.lookup(earlyKey))?.speeches[2]?.venue).toBe('federation_chamber');

      // 3) Unresolved origxml on a stale-parser House day demotes venue_known 1 -> 0 and stamps the current generation.
      routes.set(
        `${originalHouse}${earlyHouse}.xml`,
        () => new Response(originalXml(earlyHouse).replace('statements', 'Unrelated business')),
      );
      await mirror.runSync({ mode: 'refresh' });
      expect(rowState.get(earlyId)).toEqual({
        venue_known: 0,
        failure: 'original_unresolved_venue',
        parser_version: 2,
      });
      expect(await mirror.lookup(earlyKey)).toMatchObject({ venue_known: false });

      // 4) Once origxml resolves again, venue_known returns to 1 and follow-up refresh makes zero .xml requests.
      routes.set(`${originalHouse}${earlyHouse}.xml`, () => new Response(originalXml(earlyHouse)));
      await mirror.runSync({ mode: 'refresh' });
      expect(rowState.get(earlyId)).toEqual({
        venue_known: 1,
        failure: null,
        parser_version: 2,
      });
      requests.length = 0;
      await mirror.runSync({ mode: 'refresh' });
      expect(requests.filter(({ url }) => url.endsWith('.xml'))).toEqual([]);
    } finally {
      await store.close();
      await archive.close();
    }
  });
});
