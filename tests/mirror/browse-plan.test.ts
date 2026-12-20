/** @fileoverview Verify the mirror's newest-first page follows sitting and speech indexes. */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { SqliteHandle, SqlValue } from '@cyanheads/mcp-ts-core/mirror';
import { afterEach, expect, it, vi } from 'vitest';
import type { SittingDay } from '@/services/hansard/types.js';
import { advanceLiteralIndex } from '@/services/mirror/literal-index.js';
import { browseSource } from '@/services/mirror/mirror-page.js';
import { initMirrorService } from '@/services/mirror/mirror-service.js';
import * as sittingStore from '@/services/mirror/sitting-store.js';
import { compileSpeechQuery } from '@/services/mirror/speech-query.js';
import { readSpeechSearch, type SpeechTextSearch } from '@/services/mirror/speech-search-plan.js';

const { createSittingStore, serializeSitting } = sittingStore;

afterEach(() => {
  vi.restoreAllMocks();
});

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
    expect(db.prepare('SELECT version FROM schema_version').get()).toEqual({ version: 5 });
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
              /^(?:WITH candidate_ids[\s\S]+?)?SELECT count\(\*\) AS total FROM (sittings|speeches_fts|speeches_literal_fts|candidate_ids)/u.test(
                sql.trimStart(),
              )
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
        match: compileSpeechQuery('"unicorn" govern OR "absent"'),
      },
      0,
    );
    expect(mixed.total).toBe(1);
    const mixedPlan = counts.at(-1) ?? [];
    expect(mixedPlan.filter((step) => step.startsWith('LIST SUBQUERY'))).toHaveLength(2);
    expect(mixedPlan).toEqual(
      expect.arrayContaining([
        expect.stringMatching(/SCAN speeches_fts VIRTUAL TABLE INDEX \d+:M/u),
      ]),
    );

    // Pure-literal prefix OR runs directly on speeches_literal_fts without Porter pre-filtering.
    const purePrefix = readSpeechSearch(
      observed,
      {
        ...search,
        dates: [],
        filters: [["lower(p.talk_type) IS NOT 'interjection'"]],
        match: compileSpeechQuery('"unicorn" governm* OR "absent"'),
      },
      0,
    );
    expect(purePrefix.total).toBe(1);
    const purePrefixPlan = counts.at(-1) ?? [];
    expect(purePrefixPlan[0]).toMatch(/SCAN speeches_literal_fts VIRTUAL TABLE INDEX \d+:M/u);
    expect(purePrefixPlan.filter((step) => step.startsWith('LIST SUBQUERY'))).toHaveLength(0);

    // Mixed Porter + prefix-only OR drives from an index UNION instead of scanning speeches.
    const unionOr = readSpeechSearch(
      observed,
      {
        ...search,
        dates: [],
        filters: [["lower(p.talk_type) IS NOT 'interjection'"]],
        match: compileSpeechQuery('governm* OR unicorn'),
      },
      0,
    );
    expect(unionOr.total).toBe(14);
    const unionPlan = counts.at(-1) ?? [];
    expect(unionPlan).toEqual(
      expect.arrayContaining([
        expect.stringContaining('MATERIALIZE candidate_ids'),
        expect.stringMatching(/SCAN speeches_fts VIRTUAL TABLE INDEX/u),
        expect.stringMatching(/SCAN speeches_literal_fts VIRTUAL TABLE INDEX/u),
      ]),
    );
    expect(unionPlan).not.toEqual(expect.arrayContaining([expect.stringMatching(/^SCAN p$/u)]));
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
    expect(db.prepare('SELECT version FROM schema_version').get()).toEqual({ version: 5 });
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

it('reports per-index FTS5 drift with rebuild guidance, skips partial literal index and propagates non-corrupt errors', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'auparl-verify-fts-'));
  const path = join(directory, 'hansard.sqlite');
  const seed = createSittingStore(path);
  let mirror: ReturnType<typeof initMirrorService> | undefined;
  const sampleSitting: SittingDay = {
    house: 'representatives',
    date: '2025-08-01',
    url: 'https://www.aph.gov.au/hansard/example',
    proof: false,
    venue_known: true,
    headings: [],
    bills: [{ id: 'r100', title: 'Housing Bill', url: null }],
    speeches: [
      {
        id: 'representatives/2025-08-01.1.1',
        ordinal: 1,
        venue: 'chamber',
        major_heading: 'Housing Debate',
        minor_heading: null,
        time: '10:00',
        speaker_name: 'Ms McKay',
        speaker_kind: 'member',
        term_id: 'uk.org.publicwhip/member/20001',
        talk_type: 'speech',
        word_count: 3,
        bills: [{ id: 'r100', title: 'Housing Bill', url: null }],
        markdown: 'Housing debate.',
        text: 'Housing debate.',
        spans: [{ text_start: 0, text_end: 15, markdown_start: 0, markdown_end: 15 }],
        final_paragraph: 'Housing debate.',
      },
      {
        id: 'representatives/2025-08-01.1.3',
        ordinal: 3,
        venue: 'chamber',
        major_heading: 'Housing Debate',
        minor_heading: null,
        time: '10:10',
        speaker_name: 'Ms McKay',
        speaker_kind: 'member',
        term_id: 'uk.org.publicwhip/member/20001',
        talk_type: 'speech',
        word_count: 3,
        bills: [{ id: 'r100', title: 'Housing Bill', url: null }],
        markdown: 'Second speech.',
        text: 'Second speech.',
        spans: [{ text_start: 0, text_end: 14, markdown_start: 0, markdown_end: 14 }],
        final_paragraph: 'Second speech.',
      },
    ],
    divisions: [
      {
        id: 'representatives/2025-08-01.1.2',
        ordinal: 2,
        venue: 'chamber',
        number: 1,
        time: '10:05',
        major_heading: 'Housing Debate',
        minor_heading: null,
        bills: [{ id: 'r100', title: 'Housing Bill', url: null }],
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
  };
  try {
    const db = await seed.raw();
    db.prepare(
      `INSERT INTO sittings (id, house, date, url, proof, venue_known, document)
       VALUES ('representatives/2025-08-01', 'representatives', '2025-08-01', 'https://www.aph.gov.au/hansard/example', 0, 1, ?)`,
    ).run(serializeSitting(sampleSitting));

    // Partial speeches_literal_fts backfill (through_rowid = 1) must not be flagged as corrupt.
    db.exec(`
      CREATE VIRTUAL TABLE speeches_literal_fts USING fts5(text, heading, speaker,
        content='speeches', content_rowid='rowid', tokenize='unicode61 remove_diacritics 2');
      CREATE TABLE speech_literal_progress(through_rowid INTEGER);
      INSERT INTO speech_literal_progress VALUES (1);
      INSERT INTO speeches_literal_fts(rowid, text, heading, speaker)
        SELECT rowid, text, heading, speaker FROM speeches WHERE rowid <= 1;
    `);
    mirror = initMirrorService(path);
    const partial = await mirror.verify();
    expect(partial.fts).toBe(true);
    expect(partial.integrity).toEqual({ ok: true, results: ['integrity_check: ok'] });

    // Finish literal index backfill and verify healthy parity.
    while (!advanceLiteralIndex(db)) {
      /* complete backfill */
    }
    const healthy = await mirror.verify();
    expect(healthy.fts).toBe(true);
    expect(healthy.integrity).toEqual({ ok: true, results: ['integrity_check: ok'] });

    // Desync all five FTS5 tables at once and confirm every failing index is reported.
    db.exec(`
      DROP TRIGGER speeches_insert;
      DROP TRIGGER speeches_delete;
      DROP TRIGGER speeches_heading_insert;
      DROP TRIGGER speeches_heading_delete;
      DROP TRIGGER divisions_heading_insert;
      DROP TRIGGER divisions_heading_delete;
      DROP TRIGGER bills_title_insert;
      DROP TRIGGER bills_title_delete;
      DROP TRIGGER IF EXISTS speeches_literal_insert;
      DROP TRIGGER IF EXISTS speeches_literal_delete;
      UPDATE speeches SET rowid = rowid + 100;
      UPDATE divisions SET rowid = rowid + 100;
      UPDATE bills SET rowid = rowid + 100;
    `);
    const drifted = await mirror.verify();
    expect(drifted.fts).toBe(false);
    expect(drifted.integrity.ok).toBe(false);
    const allFive = [
      'speeches_fts',
      'speeches_heading_fts',
      'divisions_heading_fts',
      'bills_title_fts',
      'speeches_literal_fts',
    ] as const;
    for (const table of allFive) {
      expect(drifted.integrity.results).toEqual(
        expect.arrayContaining([
          expect.stringMatching(
            new RegExp(
              `^${table} integrity-check: .+INSERT INTO ${table}\\(${table}\\) VALUES \\('rebuild'\\)`,
              'u',
            ),
          ),
        ]),
      );
    }

    // Rebuild all five FTS5 tables and confirm verify() returns clean parity again.
    for (const table of allFive) {
      db.exec(`INSERT INTO ${table}(${table}) VALUES ('rebuild');`);
    }
    const repaired = await mirror.verify();
    expect(repaired.fts).toBe(true);
    expect(repaired.integrity).toEqual({ ok: true, results: ['integrity_check: ok'] });

    // Non-SQLITE_CORRUPT_VTAB errors (such as SQLITE_BUSY under an external write lock) must propagate.
    const realCreate = sittingStore.createSittingStore;
    vi.spyOn(sittingStore, 'createSittingStore').mockImplementation((dbPath) => {
      const wrapped = realCreate(dbPath);
      return {
        ...wrapped,
        async raw() {
          const handle = await wrapped.raw();
          handle.exec('PRAGMA busy_timeout = 10');
          return handle;
        },
      };
    });
    const busyMirror = initMirrorService(path);
    db.exec('BEGIN IMMEDIATE');
    try {
      await expect(busyMirror.verify()).rejects.toMatchObject({ code: 'SQLITE_BUSY' });
    } finally {
      db.exec('ROLLBACK');
      await busyMirror.close();
      vi.restoreAllMocks();
    }

    // When store.integrityCheck() already returned ok: false, verify() skips FTS5 checks and sets fts: false.
    db.exec(`
      UPDATE speeches SET rowid = rowid + 100;
    `);
    vi.spyOn(sittingStore, 'createSittingStore').mockImplementation((dbPath) => {
      const wrapped = realCreate(dbPath);
      return {
        ...wrapped,
        async integrityCheck() {
          return { ok: false, results: ['integrity_check: simulated page corruption'] };
        },
      };
    });
    const corruptMirror = initMirrorService(path);
    try {
      const skipped = await corruptMirror.verify();
      expect(skipped.fts).toBe(false);
      expect(skipped.integrity).toEqual({
        ok: false,
        results: ['integrity_check: simulated page corruption'],
      });
    } finally {
      await corruptMirror.close();
      vi.restoreAllMocks();
    }
  } finally {
    await mirror?.close();
    await seed.close();
    await rm(directory, { recursive: true, force: true });
  }
});

it('upgrades a v4 mirror to v5 by adding nullable parser_version and succeeds on a fresh v5 mirror', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'auparl-v5-migration-'));
  const path = join(directory, 'hansard.sqlite');
  const freshPath = join(directory, 'fresh.sqlite');
  const seed = createSittingStore(path);
  const upgraded = createSittingStore(path);
  const fresh = createSittingStore(freshPath);
  let mirror: ReturnType<typeof initMirrorService> | undefined;
  try {
    const pre = await seed.raw();
    const cols = pre
      .prepare<{ name: string }>("SELECT name FROM pragma_table_info('sittings') ORDER BY cid")
      .all();
    if (cols.some(({ name }) => name === 'parser_version')) {
      pre.exec('ALTER TABLE sittings DROP COLUMN parser_version;');
    }
    pre.exec('UPDATE schema_version SET version = 4;');
    pre
      .prepare(
        `INSERT INTO sittings (id, house, date, url, proof, venue_known, document)
         VALUES ('representatives/2025-08-01', 'representatives', '2025-08-01', 'https://www.aph.gov.au/hansard/example', 0, 1, NULL)`,
      )
      .run();
    await seed.close();

    const db = await upgraded.raw();
    expect(db.prepare('SELECT version FROM schema_version').get()).toEqual({ version: 5 });
    const upgradedCols = db
      .prepare<{ name: string; type: string }>(
        "SELECT name, type FROM pragma_table_info('sittings') ORDER BY cid",
      )
      .all();
    expect(upgradedCols.at(-1)).toEqual({ name: 'parser_version', type: 'INTEGER' });
    expect(
      db
        .prepare("SELECT parser_version FROM sittings WHERE id = 'representatives/2025-08-01'")
        .get(),
    ).toEqual({ parser_version: null });
    await upgraded.close();

    // Fresh v5 mirror must not fail with duplicate column name.
    const freshDb = await fresh.raw();
    expect(freshDb.prepare('SELECT version FROM schema_version').get()).toEqual({ version: 5 });
    const freshCols = freshDb
      .prepare<{ name: string; type: string }>(
        "SELECT name, type FROM pragma_table_info('sittings') ORDER BY cid",
      )
      .all();
    expect(freshCols.at(-1)).toEqual({ name: 'parser_version', type: 'INTEGER' });
    await fresh.close();

    mirror = initMirrorService(path);
    const verified = await mirror.verify();
    expect(verified.integrity.ok).toBe(true);
    expect(verified.fts).toBe(true);
  } finally {
    await mirror?.close();
    await fresh.close();
    await upgraded.close();
    await seed.close();
    await rm(directory, { recursive: true, force: true });
  }
});
