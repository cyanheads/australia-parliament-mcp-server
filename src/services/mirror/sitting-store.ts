/** SQLite schema for the Hansard mirror and its derived search indexes. */
import { sqliteMirrorStore } from '@cyanheads/mcp-ts-core/mirror';
import type { SittingDay } from '../hansard/types.js';

/** Store Unicode-normalized filter keys alongside the unaltered day. */
export function serializeSitting(day: SittingDay): string {
  const filterKeys = (
    proceeding: SittingDay['speeches'][number] | SittingDay['divisions'][number],
  ) => ({
    ...proceeding,
    heading_key:
      `${proceeding.major_heading ?? ''} ${proceeding.minor_heading ?? ''}`.toLowerCase(),
    bills: proceeding.bills.map((bill) => ({ ...bill, title_key: bill.title.toLowerCase() })),
  });
  return JSON.stringify({
    ...day,
    speeches: day.speeches.map(filterKeys),
    divisions: day.divisions.map(filterKeys),
  });
}

const deleteChildren = `
  DELETE FROM headings WHERE sitting_id = OLD.id;
  DELETE FROM speeches WHERE sitting_id = OLD.id;
  DELETE FROM divisions WHERE sitting_id = OLD.id;
  DELETE FROM bills WHERE sitting_id = OLD.id;
  DELETE FROM votes WHERE sitting_id = OLD.id;
`;

const term = (expression: string) => `replace(${expression}, 'uk.org.publicwhip/', '')`;
const insertChildren = `
  INSERT INTO headings(sitting_id, id, ordinal)
    SELECT NEW.id, value->>'id', value->>'ordinal' FROM json_each(NEW.document, '$.headings');
  INSERT INTO speeches(sitting_id, id, ordinal, venue, term_id, talk_type, text, heading, heading_key, speaker, document)
    SELECT NEW.id, value->>'id', value->>'ordinal', value->>'venue', ${term("value->>'term_id'")},
      value->>'talk_type', value->>'text',
      trim(coalesce(value->>'major_heading', '') || ' ' || coalesce(value->>'minor_heading', '')),
      value->>'heading_key', coalesce(value->>'speaker_name', ''), json_remove(value, '$.text')
    FROM json_each(NEW.document, '$.speeches');
  INSERT INTO divisions(sitting_id, id, ordinal, heading_key, document)
    SELECT NEW.id, value->>'id', value->>'ordinal', value->>'heading_key', value
    FROM json_each(NEW.document, '$.divisions');
  INSERT INTO bills(sitting_id, parent_id, id, title)
    SELECT NEW.id, proceeding.value->>'id', lower(bill.value->>'id'), bill.value->>'title_key'
    FROM json_each(NEW.document, '$.speeches') AS proceeding, json_each(proceeding.value, '$.bills') AS bill
    UNION ALL
    SELECT NEW.id, proceeding.value->>'id', lower(bill.value->>'id'), bill.value->>'title_key'
    FROM json_each(NEW.document, '$.divisions') AS proceeding, json_each(proceeding.value, '$.bills') AS bill;
  INSERT INTO votes(sitting_id, division_id, term_id, side)
    SELECT NEW.id, division.value->>'id', ${term("voter.value->>'term_id'")}, 'aye'
    FROM json_each(NEW.document, '$.divisions') AS division, json_each(division.value, '$.ayes') AS voter
    UNION ALL
    SELECT NEW.id, division.value->>'id', ${term("voter.value->>'term_id'")}, 'no'
    FROM json_each(NEW.document, '$.divisions') AS division, json_each(division.value, '$.noes') AS voter
    UNION ALL
    SELECT NEW.id, division.value->>'id', ${term("voter.value->>'term_id'")}, 'paired'
    FROM json_each(NEW.document, '$.divisions') AS division, json_each(division.value, '$.pairs') AS pair,
      json_each(pair.value) AS voter;
`;

const sittingTriggers = `
  CREATE TRIGGER sittings_insert AFTER INSERT ON sittings WHEN NEW.document IS NOT NULL BEGIN
    ${insertChildren}
  END;
  CREATE TRIGGER sittings_update AFTER UPDATE OF document ON sittings WHEN OLD.document IS NOT NEW.document BEGIN
    ${deleteChildren}
    ${insertChildren}
  END;
  CREATE TRIGGER sittings_delete AFTER DELETE ON sittings BEGIN
    ${deleteChildren}
  END;
`;

/** Open the framework's leased store with day-level atomic search projections. */
export function createSittingStore(path: string) {
  return sqliteMirrorStore({
    path,
    table: 'sittings',
    primaryKey: 'id',
    version: 5,
    columns: {
      id: 'TEXT',
      house: 'TEXT NOT NULL',
      date: 'TEXT NOT NULL',
      url: 'TEXT',
      proof: 'INTEGER',
      parsed_modified: 'TEXT',
      parsed_etag: 'TEXT',
      parsed_last_modified: 'TEXT',
      original_modified: 'TEXT',
      venue_known: 'INTEGER',
      failure: 'TEXT',
      document: 'TEXT',
      parser_version: 'INTEGER',
    },
    indexes: [{ columns: ['house', 'date'] }],
    migrations: [
      {
        version: 1,
        up(db) {
          db.exec(`
          CREATE TABLE headings (sitting_id TEXT NOT NULL, id TEXT NOT NULL, ordinal INTEGER NOT NULL);
          CREATE INDEX headings_sitting ON headings(sitting_id);
          CREATE TABLE speeches (
            rowid INTEGER PRIMARY KEY, sitting_id TEXT NOT NULL, id TEXT NOT NULL, ordinal INTEGER NOT NULL,
            venue TEXT, term_id TEXT, talk_type TEXT, text TEXT NOT NULL, heading TEXT NOT NULL,
            heading_key TEXT NOT NULL, speaker TEXT NOT NULL, document TEXT NOT NULL
          );
          CREATE INDEX speeches_sitting ON speeches(sitting_id, ordinal);
          CREATE INDEX speeches_term ON speeches(term_id, sitting_id);
          CREATE TABLE divisions (
            sitting_id TEXT NOT NULL, id TEXT NOT NULL, ordinal INTEGER NOT NULL, heading_key TEXT NOT NULL,
            document TEXT NOT NULL
          );
          CREATE INDEX divisions_sitting ON divisions(sitting_id, ordinal);
          CREATE UNIQUE INDEX divisions_id ON divisions(id);
          CREATE TABLE bills (sitting_id TEXT NOT NULL, parent_id TEXT NOT NULL, id TEXT NOT NULL, title TEXT NOT NULL);
          CREATE INDEX bills_sitting ON bills(sitting_id);
          CREATE INDEX bills_parent ON bills(parent_id, id);
          CREATE TABLE votes (sitting_id TEXT NOT NULL, division_id TEXT NOT NULL, term_id TEXT, side TEXT NOT NULL);
          CREATE INDEX votes_sitting ON votes(sitting_id);
          CREATE INDEX votes_term ON votes(term_id, side, division_id);
          CREATE VIRTUAL TABLE speeches_fts USING fts5(
            text, heading, speaker, content='speeches', content_rowid='rowid', tokenize='porter unicode61 remove_diacritics 2'
          );
          CREATE TRIGGER speeches_insert AFTER INSERT ON speeches BEGIN
            INSERT INTO speeches_fts(rowid, text, heading, speaker) VALUES (NEW.rowid, NEW.text, NEW.heading, NEW.speaker);
          END;
          CREATE TRIGGER speeches_delete AFTER DELETE ON speeches BEGIN
            INSERT INTO speeches_fts(speeches_fts, rowid, text, heading, speaker)
              VALUES ('delete', OLD.rowid, OLD.text, OLD.heading, OLD.speaker);
          END;
          ${sittingTriggers}
        `);
        },
      },
      {
        version: 2,
        up(db) {
          db.exec(`
            CREATE INDEX sittings_newest ON sittings(date DESC, house, id);
            CREATE INDEX speeches_browse ON speeches(sitting_id, ordinal, id)
              WHERE lower(talk_type) IS NOT 'interjection';
          `);
        },
      },
      {
        version: 3,
        up(db) {
          // Keep the bill projection but allow NULL IDs for titles carried without metadata.
          db.exec(`
            DROP TRIGGER sittings_insert;
            DROP TRIGGER sittings_update;
            DROP TRIGGER sittings_delete;
            CREATE TABLE bills_nullable (sitting_id TEXT NOT NULL, parent_id TEXT NOT NULL, id TEXT, title TEXT NOT NULL);
            INSERT INTO bills_nullable(sitting_id, parent_id, id, title)
              SELECT sitting_id, parent_id, id, title FROM bills;
            DROP TABLE bills;
            ALTER TABLE bills_nullable RENAME TO bills;
            CREATE INDEX bills_sitting ON bills(sitting_id);
            CREATE INDEX bills_parent ON bills(parent_id, id);
            ${sittingTriggers}
          `);
        },
      },
      {
        version: 4,
        up(db) {
          db.exec(`
            CREATE VIRTUAL TABLE speeches_heading_fts USING fts5(
              heading, content='speeches', content_rowid='rowid',
              tokenize='unicode61 remove_diacritics 2 separators ''_'''
            );
            CREATE TRIGGER speeches_heading_insert AFTER INSERT ON speeches BEGIN
              INSERT INTO speeches_heading_fts(rowid, heading) VALUES (NEW.rowid, NEW.heading);
            END;
            CREATE TRIGGER speeches_heading_delete AFTER DELETE ON speeches BEGIN
              INSERT INTO speeches_heading_fts(speeches_heading_fts, rowid, heading)
                VALUES ('delete', OLD.rowid, OLD.heading);
            END;
            CREATE VIRTUAL TABLE divisions_heading_fts USING fts5(
              heading_key, content='divisions', content_rowid='rowid',
              tokenize='unicode61 remove_diacritics 2 separators ''_'''
            );
            CREATE TRIGGER divisions_heading_insert AFTER INSERT ON divisions BEGIN
              INSERT INTO divisions_heading_fts(rowid, heading_key) VALUES (NEW.rowid, NEW.heading_key);
            END;
            CREATE TRIGGER divisions_heading_delete AFTER DELETE ON divisions BEGIN
              INSERT INTO divisions_heading_fts(divisions_heading_fts, rowid, heading_key)
                VALUES ('delete', OLD.rowid, OLD.heading_key);
            END;
            CREATE VIRTUAL TABLE bills_title_fts USING fts5(
              title, content='bills', content_rowid='rowid',
              tokenize='unicode61 remove_diacritics 2 separators ''_'''
            );
            CREATE TRIGGER bills_title_insert AFTER INSERT ON bills BEGIN
              INSERT INTO bills_title_fts(rowid, title) VALUES (NEW.rowid, NEW.title);
            END;
            CREATE TRIGGER bills_title_delete AFTER DELETE ON bills BEGIN
              INSERT INTO bills_title_fts(bills_title_fts, rowid, title)
                VALUES ('delete', OLD.rowid, OLD.title);
            END;
            INSERT INTO speeches_heading_fts(speeches_heading_fts) VALUES ('rebuild');
            INSERT INTO divisions_heading_fts(divisions_heading_fts) VALUES ('rebuild');
            INSERT INTO bills_title_fts(bills_title_fts) VALUES ('rebuild');
          `);
        },
      },
      {
        version: 5,
        up(db) {
          const hasColumn = db
            .prepare("SELECT 1 FROM pragma_table_info('sittings') WHERE name = 'parser_version'")
            .get();
          if (!hasColumn) {
            db.exec('ALTER TABLE sittings ADD COLUMN parser_version INTEGER;');
          }
        },
      },
    ],
  });
}
