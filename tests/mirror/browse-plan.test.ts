/** @fileoverview Verify the mirror's newest-first page follows sitting and speech indexes. */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { SqliteHandle, SqlValue } from '@cyanheads/mcp-ts-core/mirror';
import { expect, it } from 'vitest';
import type { SittingDay } from '@/services/hansard/types.js';
import { advanceLiteralIndex } from '@/services/mirror/literal-index.js';
import { browseSource } from '@/services/mirror/mirror-page.js';
import { initMirrorService } from '@/services/mirror/mirror-service.js';
import { createSittingStore, serializeSitting } from '@/services/mirror/sitting-store.js';
import { compileSpeechQuery } from '@/services/mirror/speech-query.js';
import { readSpeechSearch, type SpeechTextSearch } from '@/services/mirror/speech-search-plan.js';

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
      DROP TRIGGER IF EXISTS speeches_heading_insert;
      DROP TRIGGER IF EXISTS speeches_heading_delete;
      DROP TRIGGER IF EXISTS divisions_heading_insert;
      DROP TRIGGER IF EXISTS divisions_heading_delete;
      DROP TRIGGER IF EXISTS bills_title_insert;
      DROP TRIGGER IF EXISTS bills_title_delete;
      DROP TABLE IF EXISTS speeches_heading_fts;
      DROP TABLE IF EXISTS divisions_heading_fts;
      DROP TABLE IF EXISTS bills_title_fts;
      UPDATE schema_version SET version = 1;
    `);
    await store.close();
    const db = await reopened.raw();
    expect(db.prepare('SELECT version FROM schema_version').get()).toEqual({ version: 4 });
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

it('pins rowid FTS only for a selective window, retaining corpus relevance and the rare-term path', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'auparl-speech-plan-'));
  const store = createSittingStore(join(directory, 'hansard.sqlite'));
  try {
    const db = await store.raw();
    db.exec(`
      INSERT INTO sittings (id, house, date) VALUES
        ('old', 'representatives', '2010-01-01'),
        ('recent', 'senate', '2026-11-26');
      INSERT INTO speeches (sitting_id, id, ordinal, text, heading, heading_key, speaker, document)
      SELECT 'old', 'old-' || value, value, 'government', '', '', '', '{}'
      FROM json_each('[1,2,3,4,5,6,7,8,9,10,11,12]');
      INSERT INTO speeches (sitting_id, id, ordinal, text, heading, heading_key, speaker, document)
      VALUES ('recent', 'recent-1', 1, 'government unicorn', '', '', '', '{}'),
        ('recent', 'recent-2', 2, 'government government', '', '', '', '{}');
    `);
    const counts: string[][] = [];
    const pages: string[][] = [];
    const explain = (sql: string, params: SqlValue[]) =>
      db
        .prepare<{ detail: string }>(`EXPLAIN QUERY PLAN ${sql}`)
        .all(...params)
        .map(({ detail }) => detail);
    const observed: SqliteHandle = {
      ...db,
      prepare<TRow>(sql: string) {
        const statement = db.prepare<TRow>(sql);
        return {
          ...statement,
          get(...params: SqlValue[]) {
            if (
              /^SELECT count\(\*\) AS total FROM (sittings|speeches_fts)/u.test(sql.trimStart())
            ) {
              counts.push(explain(sql, params));
            }
            return statement.get(...params);
          },
          all(...params: SqlValue[]) {
            pages.push(explain(sql, params));
            return statement.all(...params);
          },
        };
      },
    };
    const search: SpeechTextSearch = {
      match: compileSpeechQuery('government'),
      filters: [
        ['s.house = ?', 'senate'],
        ['s.date >= ?', '2026-11-26'],
        ["lower(p.talk_type) IS NOT 'interjection'"],
      ],
      dates: [
        ['s.house = ?', 'senate'],
        ['s.date >= ?', '2026-11-26'],
      ],
      defaultSpeechTypes: true,
      needsSitting: true,
      relevance: false,
      limit: 5,
      marker: null,
    };
    const dateOnly = { ...search, dates: search.dates.slice(1), filters: search.filters.slice(1) };
    expect(readSpeechSearch(observed, dateOnly, 0).total).toBe(2);
    expect(counts[0]).toEqual(
      expect.arrayContaining([
        expect.stringMatching(/SEARCH s USING (?:COVERING )?INDEX .*date>\?/u),
        expect.stringContaining('speeches_browse (sitting_id=?)'),
        expect.stringMatching(/SCAN speeches_fts VIRTUAL TABLE INDEX \d+:=M/u),
      ]),
    );
    expect(pages[0]).toEqual(
      expect.arrayContaining([
        expect.stringMatching(/SCAN speeches_fts VIRTUAL TABLE INDEX \d+:=M/u),
      ]),
    );
    const ranked = readSpeechSearch(observed, { ...search, relevance: true }, 0);
    expect(counts[1]).toEqual(
      expect.arrayContaining([
        expect.stringMatching(/SEARCH s USING (?:COVERING )?INDEX .*house=\? AND date>\?/u),
      ]),
    );
    expect(ranked.rows).toEqual(
      readSpeechSearch(db, { ...search, dates: [], relevance: true }, 0).rows,
    );
    expect(pages[1]).toEqual(
      expect.arrayContaining([
        expect.stringContaining('MATERIALIZE speech_window'),
        expect.stringMatching(/SCAN speeches_fts VIRTUAL TABLE INDEX \d+:M/u),
        expect.stringMatching(/SEARCH w USING .*\(rowid=\?\)/u),
      ]),
    );
    expect(
      readSpeechSearch(observed, { ...search, match: compileSpeechQuery('unicorn') }, 0).total,
    ).toBe(1);
    expect(counts[2]?.[0]).toMatch(/SCAN speeches_fts VIRTUAL TABLE INDEX \d+:M/u);
    while (!advanceLiteralIndex(db)) {
      /* index all fixture speeches */
    }
    const mixed = readSpeechSearch(
      observed,
      {
        ...search,
        dates: [],
        filters: [["lower(p.talk_type) IS NOT 'interjection'"]],
        match: compileSpeechQuery('"unicorn" govern* OR "absent"'),
      },
      0,
    );
    expect(mixed.total).toBe(1);
    const mixedPlan = counts.at(-1) ?? [];
    expect(mixedPlan.filter((step) => step.startsWith('LIST SUBQUERY'))).toHaveLength(3);
    expect(mixedPlan).not.toEqual(expect.arrayContaining([expect.stringContaining('CORRELATED')]));
  } finally {
    await store.close();
    await rm(directory, { recursive: true, force: true });
  }
});

it('upgrades a v3 mirror to v4, rebuilds heading and bill FTS5 indexes, maintains triggers and passes verify()', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'auparl-v4-migration-'));
  const path = join(directory, 'hansard.sqlite');
  const seed = createSittingStore(path);
  const upgraded = createSittingStore(path);
  const sitting = (majorHeading: string, billTitle: string): SittingDay => ({
    house: 'representatives',
    date: '2025-08-01',
    url: 'https://www.aph.gov.au/hansard/example',
    proof: false,
    venue_known: true,
    headings: [],
    bills: [{ id: 'r100', title: billTitle, url: null }],
    speeches: [
      {
        id: 'representatives/2025-08-01.1.1',
        ordinal: 1,
        venue: 'chamber',
        major_heading: majorHeading,
        minor_heading: 'Second Reading',
        time: '10:00',
        speaker_name: 'Ms McKay',
        speaker_kind: 'member',
        term_id: 'uk.org.publicwhip/member/20001',
        talk_type: 'speech',
        word_count: 5,
        bills: [{ id: 'r100', title: billTitle, url: null }],
        markdown: 'Speech body.',
        text: 'Speech body.',
        spans: [{ text_start: 0, text_end: 12, markdown_start: 0, markdown_end: 12 }],
        final_paragraph: 'Speech body.',
      },
    ],
    divisions: [
      {
        id: 'representatives/2025-08-01.1.2',
        ordinal: 2,
        venue: 'chamber',
        number: 1,
        time: '10:05',
        major_heading: majorHeading,
        minor_heading: 'Question put',
        bills: [{ id: 'r100', title: billTitle, url: null }],
        aye_count: 1,
        no_count: 0,
        teller_aye_count: 0,
        teller_no_count: 0,
        pair_count: 0,
        ayes: [],
        noes: [],
        pairs: [],
        preceding_speech_id: null,
        preceding_question: null,
      },
    ],
  });
  let mirror: ReturnType<typeof initMirrorService> | undefined;
  try {
    const pre = await seed.raw();
    pre.exec(`
      DROP TRIGGER IF EXISTS speeches_heading_insert;
      DROP TRIGGER IF EXISTS speeches_heading_delete;
      DROP TRIGGER IF EXISTS divisions_heading_insert;
      DROP TRIGGER IF EXISTS divisions_heading_delete;
      DROP TRIGGER IF EXISTS bills_title_insert;
      DROP TRIGGER IF EXISTS bills_title_delete;
      DROP TABLE IF EXISTS speeches_heading_fts;
      DROP TABLE IF EXISTS divisions_heading_fts;
      DROP TABLE IF EXISTS bills_title_fts;
      UPDATE schema_version SET version = 3;
    `);
    pre
      .prepare(
        `INSERT INTO sittings (id, house, date, url, proof, venue_known, document)
         VALUES ('representatives/2025-08-01', 'representatives', '2025-08-01', 'https://www.aph.gov.au/hansard/example', 0, 1, ?)`,
      )
      .run(serializeSitting(sitting('Port of Darwin; Report', 'Port Access Bill 2025')));
    await seed.close();

    const ftsRows = (conn: SqliteHandle, table: string, term: string) =>
      conn.prepare(`SELECT rowid FROM ${table} WHERE ${table} MATCH ?`).all(term);

    const db = await upgraded.raw();
    expect(db.prepare('SELECT version FROM schema_version').get()).toEqual({ version: 4 });
    expect(ftsRows(db, 'speeches_heading_fts', '"port"')).toHaveLength(1);
    expect(ftsRows(db, 'divisions_heading_fts', '"port"')).toHaveLength(1);
    expect(ftsRows(db, 'bills_title_fts', '"port"')).toHaveLength(2);

    // Trigger maintenance on sitting update: old tokens vanish, new tokens appear.
    db.prepare("UPDATE sittings SET document = ? WHERE id = 'representatives/2025-08-01'").run(
      serializeSitting(sitting('Child Support Committee', 'Opening the Doors of Opportunity Bill')),
    );
    expect(ftsRows(db, 'speeches_heading_fts', '"port"')).toHaveLength(0);
    expect(ftsRows(db, 'divisions_heading_fts', '"support"')).toHaveLength(1);
    expect(ftsRows(db, 'bills_title_fts', '"port"')).toHaveLength(0);
    expect(ftsRows(db, 'bills_title_fts', '"opportunity"')).toHaveLength(2);
    await upgraded.close();

    mirror = initMirrorService(path);
    const verified = await mirror.verify();
    expect(verified.integrity.ok).toBe(true);
    expect(verified.fts).toBe(true);

    // Trigger maintenance on sitting delete: all three FTS5 indexes clear and stay consistent.
    const cleanup = createSittingStore(path);
    try {
      const cleanupDb = await cleanup.raw();
      cleanupDb.exec("DELETE FROM sittings WHERE id = 'representatives/2025-08-01'");
      expect(ftsRows(cleanupDb, 'speeches_heading_fts', '"support"')).toHaveLength(0);
      expect(ftsRows(cleanupDb, 'divisions_heading_fts', '"support"')).toHaveLength(0);
      expect(ftsRows(cleanupDb, 'bills_title_fts', '"opportunity"')).toHaveLength(0);
    } finally {
      await cleanup.close();
    }
    expect((await mirror.verify()).integrity.ok).toBe(true);
  } finally {
    await mirror?.close();
    await upgraded.close();
    await seed.close();
    await rm(directory, { recursive: true, force: true });
  }
});
