/** Transactional Hansard searches and member activity totals. */
import { randomUUID } from 'node:crypto';
import { serviceUnavailable, validationError } from '@cyanheads/mcp-ts-core/errors';
import type { Mirror, SqliteHandle, SqlValue } from '@cyanheads/mcp-ts-core/mirror';
import { z } from 'zod';
import {
  COVERAGE_START,
  DivisionSchema,
  type House,
  SittingDaySchema,
  SpeechSchema,
  type Venue,
} from '../hansard/types.js';
import type { PersonIdentity } from '../members/member-types.js';
import type { MemberSnapshot } from '../members/members-service.js';
import {
  divisionSummary,
  divisionSummarySchema,
  speechSummary,
  speechSummarySchema,
} from '../proceedings.js';
import { compileSpeechQuery, speechExcerpt } from './speech-query.js';

/** Search result speech summary with full text or marked excerpt. */
export const speechSearchRowSchema = speechSummarySchema
  .extend({
    text: z.string().describe('Complete speech or a contiguous verbatim excerpt in Markdown.'),
    excerpt: z
      .enum(['match', 'opening'])
      .nullable()
      .describe(
        'Match for context around a text hit, opening for leading context, or null for full text.',
      ),
    cut_start: z.boolean().describe('Whether speech text was omitted before the excerpt.'),
    cut_end: z.boolean().describe('Whether speech text was omitted after the excerpt.'),
  })
  .describe('One Hansard speech with excerpt or complete text.');

const voteSchema = z.enum(['aye', 'no', 'paired', 'did_not_vote', 'not_a_member']).nullable();

/** Search result division summary with an optional selected member's vote. */
export const divisionSearchRowSchema = divisionSummarySchema
  .extend({
    member_vote: voteSchema
      .optional()
      .describe(
        'Vote status for the selected member. Omitted without a member filter and null when service or vote status is uncertain.',
      ),
  })
  .describe('One recorded division and any requested member vote status.');

/** Counts and boundaries of indexed parliamentary activity. */
export const memberStatsSchema = z
  .object({
    speech_count: z
      .number()
      .int()
      .describe('Number of indexed speeches attributed to this person.'),
    first_speech: z
      .string()
      .nullable()
      .describe('Earliest indexed speech date, or null with no speeches.'),
    last_speech: z
      .string()
      .nullable()
      .describe('Latest indexed speech date, or null with no speeches.'),
    division_count: z
      .number()
      .int()
      .describe('Number of indexed divisions with this person named as an aye or no voter.'),
    first_division: z
      .string()
      .nullable()
      .describe('Earliest indexed date this person voted aye or no, or null with none.'),
    last_division: z
      .string()
      .nullable()
      .describe('Latest indexed date this person voted aye or no, or null with none.'),
  })
  .describe('Activity within the loaded Hansard coverage.');

/** Filter and pagination inputs common to the two searches. */
export interface SearchDivisionsInput {
  bill?: string | undefined;
  from?: string | undefined;
  heading?: string | undefined;
  house?: House | undefined;
  limit: number;
  member?: string | undefined;
  offset: number;
  until?: string | undefined;
}

/** Speech search adds FTS, venue, speaker, and dated party. */
export interface SearchSpeechesInput extends Omit<SearchDivisionsInput, 'member'> {
  include_full_text?: boolean | undefined;
  order?: 'newest' | 'relevance' | undefined;
  party?: string | undefined;
  query?: string | undefined;
  speaker?: string | undefined;
  talk_type?: string | undefined;
  venue?: NonNullable<Venue> | undefined;
}

type Filter = [sql: string, ...params: SqlValue[]];
const baseRow = SittingDaySchema.pick({ house: true, date: true, url: true, proof: true });
const scalarCount = z.object({ total: z.number() });
const activityRow = scalarCount.extend({
  first: z.string().nullable(),
  last: z.string().nullable(),
});
const selectDay = 's.house, s.date, s.url, s.proof';
const fold = (value: string) => value.trim().toLowerCase();

function where(filters: Filter[]) {
  return {
    sql: filters.length ? `WHERE ${filters.map(([predicate]) => predicate).join(' AND ')}` : '',
    params: filters.flatMap(([, ...params]) => params),
  };
}

function wordFragments(field: string, input: string): Filter {
  return [
    `NOT EXISTS (SELECT 1 FROM json_each(?) AS word WHERE instr(${field}, word.value) = 0)`,
    JSON.stringify(fold(input).split(/\s+/u).filter(Boolean)),
  ];
}

function dayFilters(input: SearchDivisionsInput): Filter[] {
  return [
    ...(input.house ? [['s.house = ?', input.house] satisfies Filter] : []),
    ...(input.from ? [['s.date >= ?', input.from] satisfies Filter] : []),
    ...(input.until ? [['s.date <= ?', input.until] satisfies Filter] : []),
  ];
}

function proceedingFilters(input: SearchDivisionsInput): Filter[] {
  const filters = dayFilters(input);
  if (input.heading) filters.push(wordFragments('p.heading_key', input.heading));
  if (input.bill) {
    const bill: Filter[] = [['b.parent_id = p.id']];
    if (isBillId(input.bill)) bill.push(['b.id = ?', fold(input.bill)]);
    else bill.push(wordFragments('b.title', input.bill));
    const { sql, params } = where(bill);
    filters.push([`EXISTS (SELECT 1 FROM bills AS b ${sql})`, ...params]);
  }
  return filters;
}

function isBillId(text: string) {
  return /^[rs]\d+$/iu.test(text.trim());
}

function identities(
  identity: PersonIdentity,
  snapshot: MemberSnapshot,
  oneTerm: boolean,
): string[] {
  if (identity.term_id && oneTerm) return [identity.term_id];
  const id = identity.phid ?? identity.person_id ?? identity.term_id;
  return id === null ? [] : (snapshot.history(id)?.seat_terms ?? []).map(({ id }) => id);
}

function emptyResult<Row>(notices: string[]): {
  rows: Row[];
  total: number;
  next_offset: null;
  notices: string[];
} {
  return { rows: [], total: 0, next_offset: null, notices };
}

function pageNotices(input: SearchDivisionsInput) {
  const notices: string[] = [];
  if (
    (input.from && input.from < COVERAGE_START) ||
    (input.until && input.until < COVERAGE_START)
  ) {
    notices.push(`The Hansard archive starts on ${COVERAGE_START}.`);
  }
  if (input.limit > 100) notices.push('The requested limit was reduced to 100.');
  return notices;
}

function finishPage<Row>(
  input: SearchDivisionsInput,
  rows: Row[],
  total: number,
  notices: string[],
) {
  if (total === 0 && input.bill && isBillId(input.bill)) {
    notices.push(
      'No proceedings matched that bill ID with these filters. Try words from the bill title.',
    );
  }
  return {
    rows,
    total,
    next_offset: input.offset + rows.length < total ? input.offset + rows.length : null,
    notices,
  };
}

function pageRows(
  db: SqliteHandle,
  source: string,
  filters: Filter[],
  fields: string,
  order: string,
  input: SearchDivisionsInput,
  fieldParams: SqlValue[] = [],
) {
  const { sql, params } = where(filters);
  const relation = `FROM ${source} ${sql}`;
  return db.transaction(() => {
    const { total } = scalarCount.parse(
      db.prepare(`SELECT count(*) AS total ${relation}`).get(...params),
    );
    const rows =
      total <= input.offset
        ? []
        : db
            .prepare(`
      SELECT ${fields} ${relation}
      ORDER BY ${order} s.date DESC, s.house, p.ordinal, p.id LIMIT ? OFFSET ?
    `)
            .all(...fieldParams, ...params, Math.min(input.limit, 100), input.offset);
    return { rows, total };
  });
}

function advanceDay(date: string): string {
  const day = new Date(`${date}T00:00:00.000Z`);
  day.setUTCDate(day.getUTCDate() + 1);
  return day.toISOString().slice(0, 10);
}

const partyProjections = new WeakMap<SqliteHandle, MemberSnapshot>();

function projectParties(db: SqliteHandle, members: MemberSnapshot) {
  if (partyProjections.get(db) === members) return;
  db.transaction(() => {
    db.exec(`CREATE TEMP TABLE IF NOT EXISTS term_parties (
      term_id TEXT NOT NULL, starts TEXT NOT NULL, end_exclusive TEXT, party TEXT NOT NULL,
      PRIMARY KEY (term_id, starts)
    ); DELETE FROM temp.term_parties;`);
    const write = db.prepare('INSERT INTO temp.term_parties VALUES (?, ?, ?, ?)');
    for (const term of members.terms) {
      const identity = members.identityForTerm(term.id);
      const dates = new Set([COVERAGE_START]);
      for (const period of [term, ...(members.history(term.id)?.party_service ?? [])]) {
        if (period.from && period.from > COVERAGE_START) dates.add(period.from);
        if (period.until && period.until >= COVERAGE_START && period.until < '9999-12-31') {
          dates.add(advanceDay(period.until));
        }
      }
      const starts = [...dates].sort();
      for (const [index, start] of starts.entries()) {
        const { party } = members.partyAtDate(identity, start);
        if (party) write.run(term.id, start, starts[index + 1] ?? null, fold(party));
      }
    }
  });
  partyProjections.set(db, members);
}

/** Count indexed House sittings without an established venue split. */
export function unknownVenueDays(db: SqliteHandle, from?: string, until?: string): number {
  const conditions: Filter[] = [
    ...dayFilters({ house: 'representatives', from, until, offset: 0, limit: 1 }),
    ['s.url IS NOT NULL'],
    ['s.venue_known = 0'],
  ];
  const { sql, params } = where(conditions);
  return scalarCount.parse(
    db.prepare(`SELECT count(*) AS total FROM sittings AS s ${sql}`).get(...params),
  ).total;
}

async function readyHandle(mirror: Mirror): Promise<SqliteHandle> {
  if (!(await mirror.ready())) {
    throw serviceUnavailable('The Hansard mirror is still initializing.', {
      reason: 'mirror_initializing',
    });
  }
  return mirror.raw();
}

const divisionRow = z
  .object({
    document: z.string(),
    proof: z.union([z.literal(0), z.literal(1)]).nullable(),
  })
  .extend(baseRow.omit({ proof: true }).shape);
const speechRow = divisionRow.extend({ text: z.string(), marked: z.string().nullable() });
const asDay = (row: z.infer<typeof divisionRow>) => ({
  house: row.house,
  date: row.date,
  url: row.url,
  proof: row.proof === null ? null : row.proof === 1,
});

/** Execute a filtered FTS or browse search against the committed mirror. */
export async function searchSpeeches(
  mirror: Mirror,
  input: SearchSpeechesInput,
  members: MemberSnapshot,
) {
  if (input.venue && input.house === 'senate') {
    throw validationError('A House venue cannot be combined with the Senate.', {
      reason: 'invalid_venue',
    });
  }
  if (input.order === 'relevance' && input.query === undefined) {
    throw validationError('Relevance ordering requires a text query.', { reason: 'invalid_query' });
  }
  const match = input.query === undefined ? undefined : compileSpeechQuery(input.query);
  const db = await readyHandle(mirror);
  const notices = pageNotices(input);
  const filters = proceedingFilters(input);
  if (input.venue) {
    filters.push(['p.venue = ?', input.venue]);
  }
  if (input.talk_type) filters.push(['lower(p.talk_type) = ?', fold(input.talk_type)]);
  else filters.push(["lower(p.talk_type) IS NOT 'interjection'"]);
  if (input.speaker !== undefined) {
    const member = members.resolveMember(input.speaker);
    if (!member) {
      notices.push(
        'No member matched the speaker. Use auparl_search_members to find a name or ID.',
      );
      return emptyResult<z.infer<typeof speechSearchRowSchema>>(notices);
    }
    filters.push([
      'p.term_id IN (SELECT value FROM json_each(?))',
      JSON.stringify(identities(member, members, true)),
    ]);
  }
  if (input.party) {
    projectParties(db, members);
    const names = members.canonicalParty(input.party).map(fold);
    filters.push([
      `EXISTS (SELECT 1 FROM temp.term_parties AS t WHERE t.term_id = p.term_id
      AND s.date >= t.starts AND (t.end_exclusive IS NULL OR s.date < t.end_exclusive)
      AND t.party IN (SELECT value FROM json_each(?)))`,
      JSON.stringify(names.length ? names : [fold(input.party)]),
    ]);
  }
  if (match) filters.push(['speeches_fts MATCH ?', match]);
  const marker = randomUUID();
  const highlight = match && !input.include_full_text;
  const source = match
    ? 'speeches_fts JOIN speeches AS p ON p.rowid = speeches_fts.rowid JOIN sittings AS s ON s.id = p.sitting_id'
    : 'speeches AS p JOIN sittings AS s ON s.id = p.sitting_id';
  const fields = `${selectDay}, p.document, p.text, ${highlight ? 'highlight(speeches_fts, 0, ?, ?)' : 'NULL'} AS marked`;
  const { rows, total, unknown } = db.transaction(() => ({
    ...pageRows(
      db,
      source,
      filters,
      fields,
      input.order === 'relevance' ? 'bm25(speeches_fts), ' : '',
      input,
      highlight ? [marker, ''] : [],
    ),
    unknown: input.venue ? unknownVenueDays(db, input.from, input.until) : 0,
  }));
  if (unknown > 0)
    notices.push(
      `The venue filter omitted ${unknown} indexed House sitting days with an unknown venue split.`,
    );
  return finishPage(
    input,
    rows.map((raw) => {
      const row = speechRow.parse(raw);
      const speech = SpeechSchema.omit({ text: true }).parse(JSON.parse(row.document));
      const complete = { ...speech, text: row.text };
      return {
        ...speechSummary(asDay(row), complete, members),
        ...(input.include_full_text
          ? { text: speech.markdown, excerpt: null, cut_start: false, cut_end: false }
          : speechExcerpt(complete, row.marked?.indexOf(marker) ?? -1)),
      };
    }),
    total,
    notices,
  );
}

/** Execute division search and classify a selected member's participation. */
export async function searchDivisions(
  mirror: Mirror,
  input: SearchDivisionsInput,
  members: MemberSnapshot,
) {
  const db = await readyHandle(mirror);
  const notices = pageNotices(input);
  const member = input.member === undefined ? undefined : members.resolveMember(input.member);
  if (input.member !== undefined && !member) {
    notices.push(
      'No member matched that name or ID. Use auparl_search_members to find the member.',
    );
    return emptyResult<z.infer<typeof divisionSearchRowSchema>>(notices);
  }
  const terms = new Set(member ? identities(member, members, true) : []);
  const filters = proceedingFilters(input);
  const { rows, total } = pageRows(
    db,
    'divisions AS p JOIN sittings AS s ON s.id = p.sitting_id',
    filters,
    `${selectDay}, p.document`,
    '',
    input,
  );
  let unknownService = false;
  const results = rows.map((raw) => {
    const row = divisionRow.parse(raw);
    const division = DivisionSchema.parse(JSON.parse(row.document));
    const summary = divisionSummary(asDay(row), division, members);
    if (!member) return summary;
    const listed = ({ term_id }: { term_id: string | null }) =>
      term_id !== null && terms.has(term_id.replace(/^uk\.org\.publicwhip\//u, ''));
    let vote: z.infer<typeof voteSchema>;
    if (division.ayes.some(listed)) vote = 'aye';
    else if (division.noes.some(listed)) vote = 'no';
    else if (division.pairs.some((pair) => pair.some(listed))) vote = 'paired';
    else {
      const serving = members.serviceAtDate(member, row.house, row.date);
      vote = serving === null ? null : serving ? 'did_not_vote' : 'not_a_member';
      unknownService ||= serving === null;
    }
    return { ...summary, member_vote: vote };
  });
  if (unknownService)
    notices.push(
      'The available service history could not establish membership on some division dates.',
    );
  return finishPage(input, results, total, notices);
}

/** Count speeches and distinct recorded aye/no divisions across a member's seat terms. */
export async function memberStats(
  mirror: Mirror,
  identity: PersonIdentity,
  members: MemberSnapshot,
) {
  if (!(await mirror.ready())) return null;
  const db = await mirror.raw();
  const terms = JSON.stringify(identities(identity, members, false));
  return db.transaction(() => {
    const speeches = activityRow.parse(
      db
        .prepare(`
      SELECT count(*) AS total, min(s.date) AS first, max(s.date) AS last
      FROM speeches AS p JOIN sittings AS s ON s.id = p.sitting_id
      WHERE p.term_id IN (SELECT value FROM json_each(?))
    `)
        .get(terms),
    );
    const divisions = activityRow.parse(
      db
        .prepare(`
      SELECT count(DISTINCT v.division_id) AS total, min(s.date) AS first, max(s.date) AS last
      FROM votes AS v JOIN sittings AS s ON s.id = v.sitting_id
      WHERE v.term_id IN (SELECT value FROM json_each(?)) AND v.side IN ('aye', 'no')
    `)
        .get(terms),
    );
    return {
      speech_count: speeches.total,
      first_speech: speeches.first,
      last_speech: speeches.last,
      division_count: divisions.total,
      first_division: divisions.first,
      last_division: divisions.last,
    };
  });
}
