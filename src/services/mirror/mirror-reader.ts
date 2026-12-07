/** Transactional searches over indexed Hansard speeches and divisions. */
import { randomUUID } from 'node:crypto';
import { validationError } from '@cyanheads/mcp-ts-core/errors';
import type { SqliteHandle } from '@cyanheads/mcp-ts-core/mirror';
import { z } from 'zod';
import {
  COVERAGE_START,
  DivisionSchema,
  type House,
  houseLabels,
  SittingDaySchema,
  SpeechSchema,
  type Venue,
} from '../hansard/types.js';
import type { MemberSnapshot } from '../members/member-snapshot.js';
import type { PersonIdentity } from '../members/member-types.js';
import {
  divisionSummary,
  divisionSummarySchema,
  speechSummary,
  speechSummarySchema,
} from '../proceedings.js';
import {
  browseSource,
  type Filter,
  type LoadedSittings,
  type MirrorPageQuery,
  type PartyPeriod,
} from './mirror-page.js';
import type { MirrorReadProcess } from './mirror-read-process.js';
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
  vote?: ('aye' | 'no' | 'paired')[] | undefined;
}

/** Speech search adds FTS, venue, speaker, and dated party. */
export interface SearchSpeechesInput extends Omit<SearchDivisionsInput, 'member' | 'vote'> {
  include_full_text?: boolean | undefined;
  order?: 'newest' | 'relevance' | undefined;
  party?: string | undefined;
  query?: string | undefined;
  speaker?: string | undefined;
  talk_type?: string | undefined;
  venue?: NonNullable<Venue> | undefined;
}

const baseRow = SittingDaySchema.pick({ house: true, date: true, url: true, proof: true });
const storedSpeech = SpeechSchema.omit({ text: true });
const scalarCount = z.object({ total: z.number() });
const selectDay = 's.house, s.date, s.url, s.proof';
const fold = (value: string) => value.trim().toLowerCase();

function where(filters: Filter[]) {
  return {
    sql: filters.length ? `WHERE ${filters.map(([predicate]) => predicate).join(' AND ')}` : '',
    params: filters.flatMap(([, ...params]) => params),
  };
}

const tokenCharEnd = /[\p{L}\p{N}\p{M}]$/u;
const tokenPartPattern = /[\p{L}\p{N}\p{M}]+/gu;
const alphaNumericPattern = /[\p{L}\p{N}]/u;

function compileTokenFilter(input: string): string | null {
  const trimmed = input.trim();
  if (!trimmed) return null;
  const terms: string[] = [];
  for (const word of trimmed.split(/\s+/u)) {
    const star = word.indexOf('*');
    const prefix = star !== -1;
    if (prefix && (star !== word.length - 1 || star === 0)) return null;
    const body = prefix ? word.slice(0, -1) : word;
    if (prefix && !tokenCharEnd.test(body)) return null;
    const rawParts = body.match(tokenPartPattern) ?? [];
    if (prefix) {
      const tail = rawParts.at(-1);
      if (!tail || !alphaNumericPattern.test(tail)) return null;
    }
    const parts = rawParts.filter((part) => alphaNumericPattern.test(part));
    if (!parts.length) {
      if (prefix) return null;
      continue;
    }
    terms.push(`"${parts.join(' ')}"${prefix ? '*' : ''}`);
  }
  return terms.length ? terms.join(' AND ') : null;
}

function headingFilter(
  index: 'speeches_heading_fts' | 'divisions_heading_fts',
  input: string,
): Filter {
  const match = compileTokenFilter(input);
  if (match === null) return ['0'];
  return [`p.rowid IN (SELECT rowid FROM ${index} WHERE ${index} MATCH ?)`, match];
}

function dayFilters(input: Pick<SearchDivisionsInput, 'house' | 'from' | 'until'>): Filter[] {
  return [
    ...(input.house ? [['s.house = ?', input.house] satisfies Filter] : []),
    ...(input.from ? [['s.date >= ?', input.from] satisfies Filter] : []),
    ...(input.until ? [['s.date <= ?', input.until] satisfies Filter] : []),
  ];
}

function proceedingFilters(
  input: SearchDivisionsInput,
  headingIndex: 'speeches_heading_fts' | 'divisions_heading_fts',
): Filter[] {
  const filters = dayFilters(input);
  if (input.heading) filters.push(headingFilter(headingIndex, input.heading));
  if (input.bill) {
    if (isBillId(input.bill)) {
      filters.push([
        'EXISTS (SELECT 1 FROM bills AS b WHERE b.parent_id = p.id AND b.id = ?)',
        fold(input.bill),
      ]);
    } else {
      const match = compileTokenFilter(input.bill);
      filters.push(
        match === null
          ? ['0']
          : [
              'p.id IN (SELECT b.parent_id FROM bills_title_fts JOIN bills AS b ON b.rowid = bills_title_fts.rowid WHERE bills_title_fts MATCH ?)',
              match,
            ],
      );
    }
  }
  return filters;
}

function isBillId(text: string) {
  return /^[rs]\d+$/iu.test(text.trim());
}

function identities(identity: PersonIdentity, snapshot: MemberSnapshot): string[] {
  if (identity.term_id) return [identity.term_id];
  const id = identity.phid ?? identity.person_id;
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

function coverageNotices(
  input: SearchSpeechesInput | SearchDivisionsInput,
  latest?: LoadedSittings,
) {
  const notices: string[] = [];
  if (
    (input.from && input.from < COVERAGE_START) ||
    (input.until && input.until < COVERAGE_START)
  ) {
    notices.push(`The Hansard archive starts on ${COVERAGE_START}.`);
  }
  const through = input.until ?? input.from;
  if (through && latest) {
    const house = 'venue' in input && input.venue ? 'representatives' : input.house;
    const houses: House[] = house ? [house] : ['representatives', 'senate'];
    for (const selected of houses) {
      const date = latest[selected];
      if (date === null && through >= COVERAGE_START) {
        notices.push(
          `No ${houseLabels[selected]} sittings are indexed. Check coverage and failed days with auparl_list_reference.`,
        );
      } else if (date && through > date) {
        notices.push(
          `Latest indexed Hansard for ${houseLabels[selected]}: ${date}. Later sittings may not be indexed yet.`,
        );
      }
    }
  }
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

function pageQuery(
  source: string,
  filters: Filter[],
  fields: string,
  input: SearchDivisionsInput,
): MirrorPageQuery {
  const { sql, params } = where(filters);
  const relation = `FROM ${source} ${sql}`;
  return {
    count: [`SELECT count(*) AS total ${relation}`, ...params],
    page: [
      `
      SELECT ${fields} ${relation}
      ORDER BY s.date DESC, s.house, p.ordinal, p.id LIMIT ? OFFSET ?
    `,
      ...params,
      input.limit,
      input.offset,
    ],
    offset: input.offset,
  };
}

function advanceDay(date: string): string {
  const day = new Date(`${date}T00:00:00.000Z`);
  day.setUTCDate(day.getUTCDate() + 1);
  return day.toISOString().slice(0, 10);
}

const partyProjections = new WeakMap<MemberSnapshot, PartyPeriod[]>();

function projectParties(members: MemberSnapshot) {
  const cached = partyProjections.get(members);
  if (cached) return cached;
  const periods: PartyPeriod[] = [];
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
      if (party) periods.push([term.id, start, starts[index + 1] ?? null, fold(party)]);
    }
  }
  partyProjections.set(members, periods);
  return periods;
}

function unknownVenueQuery(from?: string, until?: string): Filter {
  const conditions: Filter[] = [
    ...dayFilters({ house: 'representatives', from, until }),
    ['s.url IS NOT NULL'],
    ['s.venue_known = 0'],
  ];
  const { sql, params } = where(conditions);
  return [`SELECT count(*) AS total FROM sittings AS s ${sql}`, ...params];
}

/** Count indexed House sittings without an established venue split. */
export function unknownVenueDays(db: SqliteHandle): number {
  const [sql, ...params] = unknownVenueQuery();
  return scalarCount.parse(db.prepare(sql).get(...params)).total;
}

const divisionRow = z
  .object({
    document: z.string(),
    proof: z.union([z.literal(0), z.literal(1)]).nullable(),
  })
  .extend(baseRow.omit({ proof: true }).shape);
const speechRow = divisionRow.extend({ text: z.string(), match_index: z.number().optional() });
const asDay = (row: z.infer<typeof divisionRow>) => ({
  house: row.house,
  date: row.date,
  url: row.url,
  proof: row.proof === null ? null : row.proof === 1,
});

/** Execute a filtered FTS or browse search against the committed mirror. */
export async function searchSpeeches(
  reader: MirrorReadProcess,
  input: SearchSpeechesInput,
  members: MemberSnapshot,
  signal?: AbortSignal,
) {
  if (input.order === 'relevance' && input.query === undefined) {
    throw validationError('Relevance ordering requires a text query.', { reason: 'invalid_query' });
  }
  const match = input.query === undefined ? undefined : compileSpeechQuery(input.query);
  const filters = proceedingFilters(input, 'speeches_heading_fts');
  if (input.venue) {
    filters.push(['p.venue = ?', input.venue]);
  }
  if (input.talk_type) filters.push(['lower(p.talk_type) = ?', fold(input.talk_type)]);
  else filters.push(["lower(p.talk_type) IS NOT 'interjection'"]);
  if (input.party) {
    const party = members.partyFilter(input.party);
    if ('error' in party) {
      await reader.read(null, signal);
      throw party.error;
    }
    filters.push([
      `EXISTS (SELECT 1 FROM temp.term_parties AS t WHERE t.term_id = p.term_id
      AND s.date >= t.starts AND (t.end_exclusive IS NULL OR s.date < t.end_exclusive)
      AND t.party IN (SELECT value FROM json_each(?)))`,
      JSON.stringify(party.names),
    ]);
  }
  if (input.speaker !== undefined) {
    const member = members.resolveMember(input.speaker);
    if (!member) {
      const { latestLoaded } = await reader.read(null, signal);
      const notices = coverageNotices(input, latestLoaded);
      notices.push(
        'No member matched the speaker. Use auparl_search_members to find a name or ID.',
      );
      return emptyResult<z.infer<typeof speechSearchRowSchema>>(notices);
    }
    filters.push([
      'p.term_id IN (SELECT value FROM json_each(?))',
      JSON.stringify(identities(member, members)),
    ]);
  }
  const defaultSpeechTypes = input.talk_type === undefined;
  const dates = dayFilters(input);
  const query: MirrorPageQuery = match
    ? {
        offset: input.offset,
        textSearch: {
          match,
          dates,
          filters,
          defaultSpeechTypes,
          needsSitting: dates.length > 0 || input.party !== undefined,
          limit: input.limit,
          relevance: input.order === 'relevance',
          marker: input.include_full_text ? null : randomUUID(),
        },
      }
    : pageQuery(
        input.speaker
          ? 'speeches AS p JOIN sittings AS s ON s.id = p.sitting_id'
          : browseSource('speeches', defaultSpeechTypes),
        filters,
        `${selectDay}, p.document, p.text`,
        input,
      );
  if (input.venue) query.unknownVenue = unknownVenueQuery(input.from, input.until);
  if (input.party) query.parties = projectParties(members);
  const { rows, total, unknown, latestLoaded } = await reader.read(query, signal);
  const notices = coverageNotices(input, latestLoaded);
  if (unknown > 0)
    notices.push(
      `The venue filter omitted ${unknown} indexed House sitting days with an unknown venue split.`,
    );
  return finishPage(
    input,
    rows.map((raw) => {
      const row = speechRow.parse(raw);
      const speech = storedSpeech.parse(JSON.parse(row.document));
      const complete = { ...speech, text: row.text };
      return {
        ...speechSummary(asDay(row), complete, members),
        ...(input.include_full_text
          ? { text: speech.markdown, excerpt: null, cut_start: false, cut_end: false }
          : speechExcerpt(complete, row.match_index ?? -1)),
      };
    }),
    total,
    notices,
  );
}

/** Execute division search and classify a selected member's participation. */
export async function searchDivisions(
  reader: MirrorReadProcess,
  input: SearchDivisionsInput,
  members: MemberSnapshot,
  signal?: AbortSignal,
) {
  const member = input.member === undefined ? undefined : members.resolveMember(input.member);
  if (input.member !== undefined && !member) {
    const { latestLoaded } = await reader.read(null, signal);
    const notices = coverageNotices(input, latestLoaded);
    notices.push(
      'No member matched that name or ID. Use auparl_search_members to find the member.',
    );
    return emptyResult<z.infer<typeof divisionSearchRowSchema>>(notices);
  }
  const terms = new Set(member ? identities(member, members) : []);
  const listed = ({ term_id }: { term_id: string | null }) =>
    term_id !== null && terms.has(term_id.replace(/^uk\.org\.publicwhip\//u, ''));
  const filters = proceedingFilters(input, 'divisions_heading_fts');
  if (input.vote) {
    // The member annotation gives an aye precedence over a no, then a pairing.
    filters.push([
      `p.id IN (SELECT division_id FROM votes WHERE term_id IN (SELECT value FROM json_each(?))
        GROUP BY division_id HAVING (CASE WHEN max(side = 'aye') THEN 'aye'
          WHEN max(side = 'no') THEN 'no' ELSE 'paired' END) IN (SELECT value FROM json_each(?)))`,
      JSON.stringify([...terms]),
      JSON.stringify(input.vote),
    ]);
  }
  const query = pageQuery(
    browseSource('divisions', false),
    filters,
    `${selectDay}, p.document`,
    input,
  );
  const { rows, total, latestLoaded } = await reader.read(query, signal);
  const notices = coverageNotices(input, latestLoaded);
  let unknownService = false;
  const results = rows.map((raw) => {
    const row = divisionRow.parse(raw);
    const division = DivisionSchema.parse(JSON.parse(row.document));
    const summary = divisionSummary(asDay(row), division, members);
    if (!member) return summary;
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
