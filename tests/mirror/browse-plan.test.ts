/** @fileoverview Verify the mirror's newest-first page follows sitting and speech indexes. */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { browseSource } from '@/services/mirror/mirror-page.js';
import { createSittingStore } from '@/services/mirror/sitting-store.js';

it('upgrades an existing v1 mirror and browses speeches one sitting at a time', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'auparl-browse-plan-'));
  const path = join(directory, 'hansard.sqlite');
  const store = createSittingStore(path);
  const reopened = createSittingStore(path);
  try {
    const previous = await store.raw();
    previous.exec(`
      DROP INDEX sittings_newest;
      DROP INDEX speeches_browse;
      UPDATE schema_version SET version = 1;
    `);
    await store.close();
    const db = await reopened.raw();
    expect(db.prepare('SELECT version FROM schema_version').get()).toEqual({ version: 3 });
    const plan = db
      .prepare(`
      EXPLAIN QUERY PLAN SELECT s.house, s.date, p.document
      FROM ${browseSource('speeches', true)}
      WHERE lower(p.talk_type) IS NOT 'interjection'
      ORDER BY s.date DESC, s.house, p.ordinal, p.id LIMIT 100
    `)
      .all();
    expect(plan).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ detail: expect.stringContaining('sittings_newest') }),
        expect.objectContaining({ detail: expect.stringContaining('speeches_browse') }),
      ]),
    );
    expect(plan).not.toEqual(
      expect.arrayContaining([expect.objectContaining({ detail: 'USE TEMP B-TREE FOR ORDER BY' })]),
    );
  } finally {
    await reopened.close();
    await store.close();
    await rm(directory, { recursive: true, force: true });
  }
});
