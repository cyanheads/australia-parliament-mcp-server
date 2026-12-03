/** @fileoverview Maintain unstemmed FTS postings from the locally stored Hansard speeches. */
import type { SqliteHandle } from '@cyanheads/mcp-ts-core/mirror';
import { z } from 'zod';

const progress = z.object({ through_rowid: z.number().int().nullable() });
const lastRow = z.object({ last: z.number().int().nullable() });
const batchSize = 2048;

function hasProgress(db: SqliteHandle) {
  return (
    db
      .prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='speech_literal_progress'")
      .get() !== undefined
  );
}

/** A null cursor means every committed speech has postings in the unstemmed index. */
export function literalIndexReady(db: SqliteHandle) {
  return (
    hasProgress(db) &&
    db.prepare('SELECT 1 FROM speech_literal_progress WHERE through_rowid IS NULL').get() !==
      undefined
  );
}

/** Commit one row-ID range while allowing other connections to refresh or resume between ranges. */
export function advanceLiteralIndex(db: SqliteHandle): boolean {
  if (literalIndexReady(db)) return true;
  return db.transaction(() => {
    if (!hasProgress(db)) {
      db.exec(`CREATE VIRTUAL TABLE speeches_literal_fts USING fts5(text, heading, speaker,
        content='speeches', content_rowid='rowid', tokenize='unicode61 remove_diacritics 2');
        CREATE TABLE speech_literal_progress(through_rowid INTEGER);
        INSERT INTO speech_literal_progress VALUES (0);
        CREATE TRIGGER speeches_literal_insert AFTER INSERT ON speeches
          WHEN (SELECT through_rowid IS NULL OR NEW.rowid <= through_rowid FROM speech_literal_progress)
          BEGIN INSERT INTO speeches_literal_fts(rowid,text,heading,speaker)
            VALUES (NEW.rowid,NEW.text,NEW.heading,NEW.speaker); END;
        CREATE TRIGGER speeches_literal_delete AFTER DELETE ON speeches
          WHEN (SELECT through_rowid IS NULL OR OLD.rowid <= through_rowid FROM speech_literal_progress)
          BEGIN INSERT INTO speeches_literal_fts(speeches_literal_fts,rowid,text,heading,speaker)
            VALUES ('delete',OLD.rowid,OLD.text,OLD.heading,OLD.speaker); END;`);
    }
    const { through_rowid: cursor } = progress.parse(
      db.prepare('SELECT through_rowid FROM speech_literal_progress').get(),
    );
    if (cursor === null) return true;
    const { last } = lastRow.parse(
      db
        .prepare(`
      SELECT max(rowid) AS last FROM
        (SELECT rowid FROM speeches WHERE rowid > ? ORDER BY rowid LIMIT ?)
    `)
        .get(cursor, batchSize),
    );
    if (last !== null) {
      db.prepare(`INSERT INTO speeches_literal_fts(rowid,text,heading,speaker)
        SELECT rowid,text,heading,speaker FROM speeches WHERE rowid > ? AND rowid <= ?`).run(
        cursor,
        last,
      );
    }
    db.prepare('UPDATE speech_literal_progress SET through_rowid = ?').run(last);
    return last === null;
  }, 'immediate');
}
