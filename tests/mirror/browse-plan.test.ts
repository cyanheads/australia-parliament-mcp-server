/** @fileoverview Verify the mirror's newest-first page follows sitting and speech indexes. */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { SqliteHandle, SqlValue } from '@cyanheads/mcp-ts-core/mirror';
import { expect, it } from 'vitest';
import { advanceLiteralIndex } from '@/services/mirror/literal-index.js';
import { browseSource } from '@/services/mirror/mirror-page.js';
import { createSittingStore } from '@/services/mirror/sitting-store.js';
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
