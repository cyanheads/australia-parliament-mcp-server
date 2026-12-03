/** @fileoverview Exact-word index recovery across a partially completed local upgrade. */
import { openSqliteHandle } from '@cyanheads/mcp-ts-core/mirror';
import { expect, it } from 'vitest';
import { advanceLiteralIndex, literalIndexReady } from '@/services/mirror/literal-index.js';

it('resumes a partial index and tracks replacements on both sides of its cursor', async () => {
  const db = await openSqliteHandle(':memory:');
  try {
    db.exec(`CREATE TABLE speeches(text TEXT, heading TEXT, speaker TEXT);
      WITH RECURSIVE ids(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM ids WHERE n < 4096)
      INSERT INTO speeches SELECT 'house', '', '' FROM ids;`);
    expect(literalIndexReady(db)).toBe(false);
    expect(advanceLiteralIndex(db)).toBe(false);
    expect(literalIndexReady(db)).toBe(false);
    db.exec(`DELETE FROM speeches WHERE rowid IN (1,4096);
      INSERT INTO speeches(rowid,text,heading,speaker) VALUES (1,'housing','',''),(4096,'housing','','');`);
    while (!advanceLiteralIndex(db)) {
      /* finish the existing cursor */
    }
    expect(literalIndexReady(db)).toBe(true);
    const ids = () =>
      db
        .prepare(
          "SELECT rowid FROM speeches_literal_fts WHERE speeches_literal_fts MATCH 'housing' ORDER BY rowid",
        )
        .all();
    expect(ids()).toEqual([{ rowid: 1 }, { rowid: 4096 }]);
    db.exec("DELETE FROM speeches WHERE rowid=1; INSERT INTO speeches VALUES ('housing','','');");
    expect(advanceLiteralIndex(db)).toBe(true);
    expect(ids()).toEqual([{ rowid: 4096 }, { rowid: 4097 }]);
    db.exec(
      "INSERT INTO speeches_literal_fts(speeches_literal_fts,rank) VALUES ('integrity-check',1);",
    );
  } finally {
    db.close();
  }
});
