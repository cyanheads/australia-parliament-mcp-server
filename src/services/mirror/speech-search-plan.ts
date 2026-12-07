/** @fileoverview Plan and execute text search inside the cancellable SQLite read process. */
import type { SqliteHandle } from '@cyanheads/mcp-ts-core/mirror';
import { z } from 'zod';
import { literalIndexReady } from './literal-index.js';
import { browseSource, type Filter } from './mirror-page.js';
import { type CompiledSpeechQuery, excludeMatch, type SpeechClause } from './speech-query.js';

export interface SpeechTextSearch {
  dates: Filter[];
  defaultSpeechTypes: boolean;
  filters: Filter[];
  limit: number;
  marker: string | null;
  match: CompiledSpeechQuery;
  needsSitting: boolean;
  relevance: boolean;
}

const maxWindowSpeeches = 20_000;
const postingRatio = 4;
const countRow = z.object({ total: z.number() });
const pageRow = z.looseObject({ rowid: z.number(), marked: z.string().nullable() });
const markRow = z.object({ marked: z.string() }).optional();
type SpeechIndex = 'speeches_fts' | 'speeches_literal_fts' | 'literal_fts';
const sittingJoin = 'CROSS JOIN sittings AS s ON s.id = p.sitting_id';
const windowJoin = `CROSS JOIN speech_window AS w ON w.rowid = speeches_fts.rowid CROSS JOIN speeches AS p ON p.rowid = w.rowid ${sittingJoin}`;
const positionOrder = 's.date DESC, s.house, p.ordinal, p.id';

function indexedSpeeches(index: SpeechIndex) {
  return `${index} CROSS JOIN speeches AS p ON p.rowid = ${index}.rowid`;
}

function speechWindow(select: string, filter: Filter): Filter {
  const [where, ...params] = filter;
  return [`WITH speech_window AS MATERIALIZED (${select} WHERE ${where})`, ...params];
}

function conditions(filters: Filter[]): Filter {
  return [
    filters.map(([predicate]) => predicate).join(' AND '),
    ...filters.flatMap(([, ...params]) => params),
  ];
}

function count(db: SqliteHandle, sql: string, params: (string | number)[]) {
  return countRow.parse(db.prepare(sql).get(...params)).total;
}

function selectiveWindow(
  db: SqliteHandle,
  search: SpeechTextSearch,
  windowSource: string,
  index: SpeechIndex,
  term: string,
) {
  if (!search.dates.length) return false;
  const [dates, ...params] = conditions(search.dates);
  const speechTypes = search.defaultSpeechTypes
    ? " AND lower(p.talk_type) IS NOT 'interjection'"
    : '';
  const windowSize = count(
    db,
    `SELECT count(*) AS total FROM (SELECT 1 FROM ${windowSource} WHERE ${dates}${speechTypes} LIMIT ?)`,
    [...params, maxWindowSpeeches + 1],
  );
  if (!windowSize) return true;
  if (windowSize > maxWindowSpeeches) return false;

  // A short posting-list probe avoids forcing a rowwise FTS seek for a rare term.
  const threshold = windowSize * postingRatio;
  return (
    count(
      db,
      `SELECT count(*) AS total FROM (SELECT rowid FROM ${index} WHERE ${index} MATCH ? LIMIT ?)`,
      [term, threshold + 1],
    ) > threshold
  );
}

function tokenConditions(clause: SpeechClause, rowid: string, literalIndex: SpeechIndex): Filter {
  const filters: Filter[] = [];
  const add = (index: SpeechIndex, positive: string, excluded: string, preferList: boolean) => {
    const query = positive ? excludeMatch(positive, excluded) : excluded;
    if (!query) return;
    const negate = positive ? '' : 'NOT ';
    // Build a reusable posting set instead of doing a prefix MATCH for every candidate.
    const useList = rowid === 'p.rowid' && (preferList || query.includes('*'));
    filters.push([
      useList
        ? `${rowid} ${negate}IN (SELECT rowid FROM ${index} WHERE ${index} MATCH ?)`
        : `${negate}EXISTS (SELECT 1 FROM ${index} WHERE rowid = ${rowid} AND ${index} MATCH ?)`,
      query,
    ]);
  };
  add('speeches_fts', clause.bare, clause.bareExcluded, false);
  add(literalIndex, clause.literal, clause.literalExcluded, true);
  return conditions(filters);
}

function literalCondition(match: CompiledSpeechQuery, literalIndex: SpeechIndex): Filter {
  const clauses = match.clauses.map((clause) => tokenConditions(clause, 'p.rowid', literalIndex));
  return [
    `(${clauses.map(([sql]) => `(${sql})`).join(' OR ')})`,
    ...clauses.flatMap(([, ...params]) => params),
  ];
}

function buildLiteralCandidates(
  db: SqliteHandle,
  from: string,
  [where, ...params]: Filter,
  [withWindow, ...windowParams]: Filter,
) {
  // The TEMP FTS stores postings only and resolves highlights from the committed speech rows.
  db.exec(`
    CREATE TEMP VIEW literal_source AS SELECT rowid, text, heading, speaker FROM main.speeches;
    CREATE VIRTUAL TABLE temp.literal_fts USING fts5(
      text, heading, speaker, content='literal_source', content_rowid='rowid',
      tokenize='unicode61 remove_diacritics 2'
    );
  `);
  db.prepare(`
    ${withWindow}
    INSERT INTO temp.literal_fts(rowid, text, heading, speaker)
    SELECT p.rowid, p.text, p.heading, p.speaker FROM ${from} WHERE ${where}
  `).run(...windowParams, ...params);
}

function literalExcerpt(
  db: SqliteHandle,
  match: CompiledSpeechQuery,
  marker: string,
  literalIndex: SpeechIndex,
) {
  const clauses = match.clauses.map((clause) => {
    const [eligible, ...params] = tokenConditions(clause, '?', literalIndex);
    const applies = db.prepare(`SELECT 1 WHERE ${eligible}`);
    const highlights = (
      [
        ['speeches_fts', clause.bare],
        [literalIndex, clause.literal],
      ] as const
    ).flatMap(([index, query]) =>
      query
        ? [
            {
              query,
              statement: db.prepare(
                `SELECT highlight(${index}, 0, ?, '') AS marked FROM ${index} WHERE rowid = ? AND ${index} MATCH ?`,
              ),
            },
          ]
        : [],
    );
    return (rowid: number) => {
      if (!applies.get(...params.flatMap((value) => [rowid, value]))) return [];
      return highlights.map(
        ({ query, statement }) =>
          markRow.parse(statement.get(marker, rowid, query))?.marked.indexOf(marker) ?? -1,
      );
    };
  });
  return (rowid: number) => {
    const starts = clauses.flatMap((clause) => clause(rowid)).filter((start) => start >= 0);
    return starts.length ? Math.min(...starts) : -1;
  };
}

/** Count and page in the worker's current transaction, using the mirror's existing schema. */
export function readSpeechSearch(db: SqliteHandle, search: SpeechTextSearch, offset: number) {
  const [first] = search.match.clauses;
  const singleLiteral =
    search.match.clauses.length === 1 && first?.literal
      ? excludeMatch(first.literal, first.literalExcluded)
      : undefined;
  const exact = search.match.clauses.some(
    ({ literal, literalExcluded }) => literal.length > 0 || literalExcluded.length > 0,
  );
  const persisted = exact && literalIndexReady(db);
  const literalIndex: SpeechIndex = persisted ? 'speeches_literal_fts' : 'literal_fts';
  const primaryLiteral =
    persisted && singleLiteral && !first?.bare && !first?.bareExcluded ? singleLiteral : undefined;
  const index: SpeechIndex = primaryLiteral ? literalIndex : 'speeches_fts';
  const term = primaryLiteral ?? search.match.stem;
  const windowSource = browseSource('speeches', search.defaultSpeechTypes);
  const bounded = selectiveWindow(db, search, windowSource, index, term);
  // Reopening a rowid-pinned FTS cursor for every row is expensive for a prefix or OR.
  const complexMatch = search.match.clauses.length > 1 || search.match.stem.includes('*');
  const materialized = bounded && complexMatch;
  const dateWindow = speechWindow(
    `SELECT p.rowid FROM ${windowSource}`,
    conditions(search.filters),
  );
  const withCandidates: Filter = materialized ? dateWindow : [''];
  const boundedSource = `${windowSource} CROSS JOIN ${index} ON ${index}.rowid = p.rowid`;
  const candidateSource = materialized
    ? `speeches_fts ${windowJoin}`
    : bounded
      ? boundedSource
      : `${indexedSpeeches(index)} ${sittingJoin}`;
  const primary: Filter = [`${index} MATCH ?`, term];
  const filtered = materialized ? [primary] : [...search.filters, primary];
  const countSource = bounded || search.needsSitting ? candidateSource : indexedSpeeches(index);
  if (exact && !persisted) {
    buildLiteralCandidates(db, countSource, conditions(filtered), withCandidates);
  }
  const staged: Filter | undefined =
    !persisted && singleLiteral ? [`${literalIndex} MATCH ?`, singleLiteral] : undefined;
  const literal =
    exact && !primaryLiteral && !staged ? [literalCondition(search.match, literalIndex)] : [];
  const eligibility = conditions([...filtered, ...literal]);
  const [match, ...matchParams] = eligibility;
  const [countWindow, ...countParams] = withCandidates;
  const total = staged
    ? count(db, `SELECT count(*) AS total FROM ${literalIndex} WHERE ${staged[0]}`, staged.slice(1))
    : count(db, `${countWindow} SELECT count(*) AS total FROM ${countSource} WHERE ${match}`, [
        ...countParams,
        ...matchParams,
      ]);
  if (total <= offset) return { rows: [], total };

  let pageWindow = withCandidates;
  let pageSource = candidateSource;
  let pageFilter = eligibility;
  // Keep one Porter cursor for BM25, with a separate ID set for date or literal eligibility.
  if (search.relevance && (bounded || staged || primaryLiteral)) {
    pageWindow = staged
      ? speechWindow(`SELECT rowid FROM ${literalIndex}`, staged)
      : primaryLiteral
        ? speechWindow(`SELECT p.rowid FROM ${candidateSource}`, eligibility)
        : dateWindow;
    pageSource = `speeches_fts ${windowJoin}`;
    pageFilter = conditions([['speeches_fts MATCH ?', search.match.stem], ...literal]);
  } else if (staged) {
    pageWindow = [''];
    pageSource = `${indexedSpeeches(literalIndex)} ${sittingJoin}`;
    pageFilter = staged;
  }
  const [pageWith, ...pageWindowParams] = pageWindow;
  const [pageWhere, ...pageParams] = pageFilter;
  const order = search.relevance ? `bm25(speeches_fts), ${positionOrder}` : positionOrder;
  const porterMarker = exact ? null : search.marker;
  const marked = porterMarker === null ? 'NULL' : "highlight(speeches_fts, 0, ?, '')";
  const rows = db
    .prepare(`
    ${pageWith}
    SELECT p.rowid, s.house, s.date, s.url, s.proof, p.document, p.text, ${marked} AS marked
    FROM ${pageSource} WHERE ${pageWhere}
    ORDER BY ${order} LIMIT ? OFFSET ?
  `)
    .all(
      ...pageWindowParams,
      ...(porterMarker === null ? [] : [porterMarker]),
      ...pageParams,
      search.limit,
      offset,
    );
  const marker = search.marker;
  if (marker === null) return { rows, total };
  const literalStart = exact ? literalExcerpt(db, search.match, marker, literalIndex) : undefined;
  return {
    total,
    rows: rows.map((row) => {
      const { rowid, marked: text, ...fields } = pageRow.parse(row);
      return {
        ...fields,
        match_index: literalStart ? literalStart(rowid) : (text?.indexOf(marker) ?? -1),
      };
    }),
  };
}
