/** @fileoverview Plan and execute text search inside the cancellable SQLite read process. */
import type { SqliteHandle } from '@cyanheads/mcp-ts-core/mirror';
import { z } from 'zod';
import { literalIndexReady } from './literal-index.js';
import { browseSource, type Filter } from './mirror-page.js';
import {
  type CompiledSpeechQuery,
  excludeMatch,
  joinClauses,
  type SpeechClause,
  type SpeechQueryScope,
  scopeMatch,
} from './speech-query.js';

export interface SpeechTextSearch {
  dates: Filter[];
  defaultSpeechTypes: boolean;
  filters: Filter[];
  limit: number;
  marker: string | null;
  match: CompiledSpeechQuery;
  needsSitting: boolean;
  queryScope?: SpeechQueryScope | undefined;
  relevance: boolean;
}

const maxWindowSpeeches = 20_000;
const postingRatio = 4;
const countRow = z.object({ total: z.number() });
const pageRow = z.looseObject({ rowid: z.number(), marked: z.string().nullable() });
const markRow = z.object({ marked: z.string() }).optional();
type SpeechIndex = 'speeches_fts' | 'speeches_literal_fts' | 'literal_fts';
const sittingJoin = 'CROSS JOIN sittings AS s ON s.id = p.sitting_id';
const positionOrder = 's.date DESC, s.house, p.ordinal, p.id';

function windowJoin(index: SpeechIndex) {
  return `CROSS JOIN speech_window AS w ON w.rowid = ${index}.rowid CROSS JOIN speeches AS p ON p.rowid = w.rowid ${sittingJoin}`;
}

function indexedSpeeches(index: SpeechIndex) {
  return `${index} CROSS JOIN speeches AS p ON p.rowid = ${index}.rowid`;
}

function speechWindowCte(select: string, filter: Filter): Filter {
  const [where, ...params] = filter;
  return [`speech_window AS MATERIALIZED (${select}${where ? ` WHERE ${where}` : ''})`, ...params];
}

function withClause(ctes: Filter[]): Filter {
  const active = ctes.filter(([sql]) => sql.length > 0);
  if (!active.length) return [''];
  return [
    `WITH ${active.map(([sql]) => sql).join(', ')}`,
    ...active.flatMap(([, ...params]) => params),
  ];
}

function conditions(filters: Filter[]): Filter {
  return [
    filters
      .map(([predicate]) => predicate)
      .filter((predicate) => predicate.length > 0)
      .join(' AND '),
    ...filters.flatMap(([, ...params]) => params),
  ];
}

function whereClause(sql: string) {
  return sql ? `WHERE ${sql}` : '';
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

function tokenConditions(
  clause: SpeechClause,
  rowid: string,
  literalIndex: SpeechIndex,
  scope: SpeechQueryScope,
): Filter {
  const filters: Filter[] = [];
  const add = (index: SpeechIndex, positive: string, excluded: string, preferList: boolean) => {
    const raw = positive ? excludeMatch(positive, excluded) : excluded;
    if (!raw) return;
    const query = scopeMatch(raw, scope);
    const negate = positive ? '' : 'NOT ';
    // Build a reusable posting set instead of doing a prefix MATCH for every candidate.
    const useList = rowid === 'p.rowid' && (preferList || raw.includes('*'));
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

function literalCondition(
  match: CompiledSpeechQuery,
  literalIndex: SpeechIndex,
  scope: SpeechQueryScope,
): Filter {
  const clauses = match.clauses.map((clause) =>
    tokenConditions(clause, 'p.rowid', literalIndex, scope),
  );
  return [
    `(${clauses.map(([sql]) => `(${sql})`).join(' OR ')})`,
    ...clauses.flatMap(([, ...params]) => params),
  ];
}

function buildLiteralCandidates(
  db: SqliteHandle,
  from: string,
  [where, ...params]: Filter,
  withCte: Filter,
) {
  // The TEMP FTS stores postings only and resolves highlights from the committed speech rows.
  db.exec(`
    CREATE TEMP VIEW literal_source AS SELECT rowid, text, heading, speaker FROM main.speeches;
    CREATE VIRTUAL TABLE temp.literal_fts USING fts5(
      text, heading, speaker, content='literal_source', content_rowid='rowid',
      tokenize='unicode61 remove_diacritics 2'
    );
  `);
  const [withSql, ...windowParams] = withCte;
  db.prepare(`
    ${withSql}
    INSERT INTO temp.literal_fts(rowid, text, heading, speaker)
    SELECT p.rowid, p.text, p.heading, p.speaker FROM ${from} ${whereClause(where)}
  `).run(...windowParams, ...params);
}

function literalExcerpt(
  db: SqliteHandle,
  match: CompiledSpeechQuery,
  marker: string,
  literalIndex: SpeechIndex,
  scope: SpeechQueryScope,
) {
  const clauses = match.clauses.map((clause) => {
    const [eligible, ...params] = tokenConditions(clause, '?', literalIndex, scope);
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
              query: scopeMatch(query, scope),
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

function readCombinedRankedPage(
  db: SqliteHandle,
  prefixCtes: Filter[],
  source: string,
  [where, ...whereParams]: Filter,
  porterTerm: string,
  literalIndex: SpeechIndex,
  literalTerm: string,
  limit: number,
  offset: number,
) {
  const [withSql, ...withParams] = withClause([
    ...prefixCtes,
    [
      `matched_ids AS MATERIALIZED (SELECT p.rowid FROM ${source} ${whereClause(where)})`,
      ...whereParams,
    ],
    [
      `porter_rank AS MATERIALIZED (
        SELECT m.rowid, bm25(speeches_fts) AS score
        FROM speeches_fts CROSS JOIN matched_ids AS m ON m.rowid = speeches_fts.rowid
        WHERE speeches_fts MATCH ?
      )`,
      porterTerm,
    ],
    [
      `literal_rank AS MATERIALIZED (
        SELECT m.rowid, bm25(${literalIndex}) AS score
        FROM ${literalIndex} CROSS JOIN matched_ids AS m ON m.rowid = ${literalIndex}.rowid
        WHERE ${literalIndex} MATCH ?
      )`,
      literalTerm,
    ],
  ]);
  return db
    .prepare(`
      ${withSql}
      SELECT p.rowid, s.house, s.date, s.url, s.proof, p.document, p.text, NULL AS marked
      FROM matched_ids AS m
      CROSS JOIN speeches AS p ON p.rowid = m.rowid
      ${sittingJoin}
      LEFT JOIN porter_rank AS pr ON pr.rowid = m.rowid
      LEFT JOIN literal_rank AS lr ON lr.rowid = m.rowid
      ORDER BY coalesce(pr.score, 0) + coalesce(lr.score, 0), ${positionOrder}
      LIMIT ? OFFSET ?
    `)
    .all(...withParams, limit, offset);
}

function attachExcerpts(
  db: SqliteHandle,
  rows: unknown[],
  total: number,
  search: SpeechTextSearch,
  exact: boolean,
  literalIndex: SpeechIndex,
  scope: SpeechQueryScope,
) {
  const { marker } = search;
  if (marker === null) return { rows, total };
  const literalStart = exact
    ? literalExcerpt(db, search.match, marker, literalIndex, scope)
    : undefined;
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

function joinLiteralClauses(clauses: readonly SpeechClause[]): string {
  return clauses.length
    ? joinClauses(
        clauses.map(({ literal, literalExcluded }) => excludeMatch(literal, literalExcluded)),
      )
    : '';
}

/** Count and page in the worker's current transaction, using the mirror's existing schema. */
export function readSpeechSearch(db: SqliteHandle, search: SpeechTextSearch, offset: number) {
  const scope: SpeechQueryScope = search.queryScope ?? 'all';
  const scoped = (expression: string) => scopeMatch(expression, scope);
  const exact = search.match.clauses.some(
    ({ literal, literalExcluded }) => literal.length > 0 || literalExcluded.length > 0,
  );
  const pureLiteral =
    exact && search.match.clauses.every(({ bare, bareExcluded }) => !bare && !bareExcluded)
      ? joinLiteralClauses(search.match.clauses)
      : undefined;
  const persisted = exact && literalIndexReady(db);
  const literalIndex: SpeechIndex = persisted ? 'speeches_literal_fts' : 'literal_fts';
  const windowSource = browseSource('speeches', search.defaultSpeechTypes);
  const dateWindow = speechWindowCte(
    `SELECT p.rowid FROM ${windowSource}`,
    conditions(search.filters),
  );

  // Build temp.literal_fts before persistent indexing completes.
  if (exact && !persisted) {
    if (search.match.stem !== null) {
      const stemTerm = scoped(search.match.stem);
      const bounded = selectiveWindow(db, search, windowSource, 'speeches_fts', stemTerm);
      const materialized = bounded && search.match.clauses.length > 1;
      const withCandidates = withClause(materialized ? [dateWindow] : []);
      const candidateSource = materialized
        ? `speeches_fts ${windowJoin('speeches_fts')}`
        : bounded
          ? `${windowSource} CROSS JOIN speeches_fts ON speeches_fts.rowid = p.rowid`
          : `${indexedSpeeches('speeches_fts')} ${sittingJoin}`;
      const countSource =
        bounded || search.needsSitting ? candidateSource : indexedSpeeches('speeches_fts');
      const primary: Filter = ['speeches_fts MATCH ?', stemTerm];
      buildLiteralCandidates(
        db,
        countSource,
        conditions(materialized ? [primary] : [...search.filters, primary]),
        withCandidates,
      );
    } else {
      const filterSource = search.needsSitting ? windowSource : 'speeches AS p';
      buildLiteralCandidates(db, filterSource, conditions(search.filters), ['']);
    }
  }

  // Mode 1: pure-literal startup queries already have filtered candidates inside temp.literal_fts.
  if (pureLiteral !== undefined && !persisted) {
    const stagedTerm = scoped(pureLiteral);
    const total = count(
      db,
      `SELECT count(*) AS total FROM ${literalIndex} WHERE ${literalIndex} MATCH ?`,
      [stagedTerm],
    );
    if (total <= offset) return { rows: [], total };
    const order = search.relevance ? `bm25(${literalIndex}), ${positionOrder}` : positionOrder;
    const rows = db
      .prepare(`
        SELECT p.rowid, s.house, s.date, s.url, s.proof, p.document, p.text, NULL AS marked
        FROM ${indexedSpeeches(literalIndex)} ${sittingJoin}
        WHERE ${literalIndex} MATCH ?
        ORDER BY ${order} LIMIT ? OFFSET ?
      `)
      .all(stagedTerm, search.limit, offset);
    return attachExcerpts(db, rows, total, search, true, literalIndex, scope);
  }

  const porterClauses = search.match.clauses.filter(({ bare }) => bare.length > 0);
  const literalOnlyClauses = search.match.clauses.filter(({ bare }) => !bare);
  const literalClauses = search.match.clauses.filter(({ literal }) => literal.length > 0);
  const porterRankRaw = porterClauses.length
    ? joinClauses(porterClauses.map(({ bare, bareExcluded }) => excludeMatch(bare, bareExcluded)))
    : '';
  const literalRankRaw = joinLiteralClauses(literalClauses);

  // Mode 3: mixed Porter + literal-only OR query with no Porter superset drives from an index UNION.
  if (exact && pureLiteral === undefined && search.match.stem === null && porterRankRaw) {
    const literalOnlyRaw = joinLiteralClauses(literalOnlyClauses);
    const candidateCte: Filter = [
      `candidate_ids AS MATERIALIZED (
        SELECT rowid FROM speeches_fts WHERE speeches_fts MATCH ?
        UNION
        SELECT rowid FROM ${literalIndex} WHERE ${literalIndex} MATCH ?
      )`,
      scoped(porterRankRaw),
      scoped(literalOnlyRaw),
    ];
    const [withCandidates, ...candidateParams] = withClause([candidateCte]);
    const candidateSource = `candidate_ids AS c CROSS JOIN speeches AS p ON p.rowid = c.rowid ${sittingJoin}`;
    const countSource = search.needsSitting
      ? candidateSource
      : 'candidate_ids AS c CROSS JOIN speeches AS p ON p.rowid = c.rowid';
    const eligibility = conditions([
      ...search.filters,
      literalCondition(search.match, literalIndex, scope),
    ]);
    const [eligWhere, ...eligParams] = eligibility;
    const total = count(
      db,
      `${withCandidates} SELECT count(*) AS total FROM ${countSource} ${whereClause(eligWhere)}`,
      [...candidateParams, ...eligParams],
    );
    if (total <= offset) return { rows: [], total };
    const rows = search.relevance
      ? readCombinedRankedPage(
          db,
          [candidateCte],
          candidateSource,
          eligibility,
          scoped(porterRankRaw),
          literalIndex,
          scoped(literalRankRaw),
          search.limit,
          offset,
        )
      : db
          .prepare(`
            ${withCandidates}
            SELECT p.rowid, s.house, s.date, s.url, s.proof, p.document, p.text, NULL AS marked
            FROM ${candidateSource} ${whereClause(eligWhere)}
            ORDER BY ${positionOrder} LIMIT ? OFFSET ?
          `)
          .all(...candidateParams, ...eligParams, search.limit, offset);
    return attachExcerpts(db, rows, total, search, true, literalIndex, scope);
  }

  // Mode 2: single primary FTS5 index (pure Porter, persistent pure-literal, stem-filtered mixed, or literal-driven mixed).
  const driveLiteral =
    pureLiteral !== undefined || (exact && search.match.stem === null && !porterRankRaw);
  const index: SpeechIndex = driveLiteral ? literalIndex : 'speeches_fts';
  const rawTerm =
    pureLiteral ??
    (driveLiteral ? joinLiteralClauses(literalOnlyClauses) : (search.match.stem ?? ''));
  const term = scoped(rawTerm);
  const stagedTemp = index === 'literal_fts';
  const bounded = !stagedTemp && selectiveWindow(db, search, windowSource, index, term);
  // Reopening a rowid-pinned FTS cursor for every row is expensive for a prefix or OR.
  const complexMatch = search.match.clauses.length > 1 || rawTerm.includes('*');
  const materialized = bounded && complexMatch;
  const prefixCtes = materialized ? [dateWindow] : [];
  const [countWindow, ...countParams] = withClause(prefixCtes);
  const boundedSource = `${windowSource} CROSS JOIN ${index} ON ${index}.rowid = p.rowid`;
  const candidateSource = materialized
    ? `${index} ${windowJoin(index)}`
    : bounded
      ? boundedSource
      : `${indexedSpeeches(index)} ${sittingJoin}`;
  const primary: Filter = [`${index} MATCH ?`, term];
  const filtered = materialized || stagedTemp ? [primary] : [...search.filters, primary];
  const countSource =
    bounded || (search.needsSitting && !stagedTemp) ? candidateSource : indexedSpeeches(index);
  const literal =
    exact && pureLiteral === undefined ? [literalCondition(search.match, literalIndex, scope)] : [];
  const eligibility = conditions([...filtered, ...literal]);
  const [matchSql, ...matchParams] = eligibility;
  const total = count(
    db,
    `${countWindow} SELECT count(*) AS total FROM ${countSource} ${whereClause(matchSql)}`,
    [...countParams, ...matchParams],
  );
  if (total <= offset) return { rows: [], total };

  // Mixed Porter + literal relevance sums corpus BM25 across both indexes without dropping literal-only hits.
  if (search.relevance && exact && pureLiteral === undefined && porterRankRaw && literalRankRaw) {
    const rows = readCombinedRankedPage(
      db,
      prefixCtes,
      candidateSource,
      eligibility,
      scoped(porterRankRaw),
      literalIndex,
      scoped(literalRankRaw),
      search.limit,
      offset,
    );
    return attachExcerpts(db, rows, total, search, true, literalIndex, scope);
  }

  let pageWindow = withClause(prefixCtes);
  let pageSource = candidateSource;
  let pageFilter = eligibility;
  // Keep one driving FTS cursor for BM25, with a separate ID set for date windows.
  if (search.relevance && bounded && !materialized) {
    pageWindow = withClause([dateWindow]);
    pageSource = `${index} ${windowJoin(index)}`;
    pageFilter = conditions([primary, ...literal]);
  }
  const [pageWith, ...pageWindowParams] = pageWindow;
  const [pageWhere, ...pageParams] = pageFilter;
  const order = search.relevance ? `bm25(${index}), ${positionOrder}` : positionOrder;
  const porterMarker = exact ? null : search.marker;
  const marked = porterMarker === null ? 'NULL' : "highlight(speeches_fts, 0, ?, '')";
  const rows = db
    .prepare(`
      ${pageWith}
      SELECT p.rowid, s.house, s.date, s.url, s.proof, p.document, p.text, ${marked} AS marked
      FROM ${pageSource} ${whereClause(pageWhere)}
      ORDER BY ${order} LIMIT ? OFFSET ?
    `)
    .all(
      ...pageWindowParams,
      ...(porterMarker === null ? [] : [porterMarker]),
      ...pageParams,
      search.limit,
      offset,
    );
  return attachExcerpts(db, rows, total, search, exact, literalIndex, scope);
}
