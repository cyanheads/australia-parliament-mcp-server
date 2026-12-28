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
import { fold } from '../members/handbook.js';
import {
  coversSeatTermWindow,
  type MemberSnapshot,
  type SeatTermScope,
  type SeatTermWindow,
} from '../members/member-snapshot.js';
import type { MemberHistory, PersonIdentity } from '../members/member-types.js';
import {
  divisionSummary,
  divisionSummarySchema,
  speechSummary,
  speechSummarySchema,
} from '../proceedings.js';
import { overlapsLoadedCoverage } from './member-activity.js';
import {
  browseSource,
  type Filter,
  type LoadedSittings,
  type MirrorPageQuery,
  type PartyPeriod,
} from './mirror-page.js';
import type { MirrorReadProcess } from './mirror-read-process.js';
import { compileSpeechQuery, type SpeechQueryScope, speechExcerpt } from './speech-query.js';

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
interface SearchInput {
  bill?: string | undefined;
  from?: string | undefined;
  heading?: string | undefined;
  house?: House | undefined;
  limit: number;
  offset: number;
  until?: string | undefined;
}

/** Optional division vote annotation and participation filters. */
export interface SearchDivisionsInput extends SearchInput {
  majority_party?: string | undefined;
  member?: string | undefined;
  party_vote?: 'with' | 'against' | undefined;
  vote?: ('aye' | 'no' | 'paired')[] | undefined;
}

/** Speech search adds FTS, venue, speaker, and dated party. */
export interface SearchSpeechesInput extends SearchInput {
  include_full_text?: boolean | undefined;
  order?: 'newest' | 'relevance' | undefined;
  party?: string | undefined;
  query?: string | undefined;
  query_scope?: SpeechQueryScope | undefined;
  speaker?: string | undefined;
  talk_type?: string | undefined;
  venue?: NonNullable<Venue> | undefined;
}

const baseRow = SittingDaySchema.pick({ house: true, date: true, url: true, proof: true });
const storedSpeech = SpeechSchema.omit({ text: true });
const scalarCount = z.object({ total: z.number() });
const selectDay = 's.house, s.date, s.url, s.proof';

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

const malformedHeadingNotice =
  'The heading filter has unsupported syntax and matched no rows. Use whole words with an optional trailing * prefix (e.g. Third Read*).';
const malformedBillNotice =
  'The bill filter has unsupported syntax and matched no rows. Use a ParlInfo bill ID (e.g. r7554) or whole words with an optional trailing * prefix (e.g. Third Read*).';
const missingLinkSpeechesNotice =
  'This member has no linked OpenAustralia seat terms yet (seat_terms is empty), so speeches in the indexed archive cannot be matched by speaker ID. Search by name in query or read the sitting with auparl_get_sitting.';
const missingLinkDivisionsNotice =
  'This member has no linked OpenAustralia seat terms yet (seat_terms is empty), so recorded votes in the indexed archive cannot be matched by member ID. Omit vote or read the division with auparl_get_division.';

function dayFilters(input: Pick<SearchInput, 'house' | 'from' | 'until'>): Filter[] {
  return [
    ...(input.house ? [['s.house = ?', input.house] satisfies Filter] : []),
    ...(input.from ? [['s.date >= ?', input.from] satisfies Filter] : []),
    ...(input.until ? [['s.date <= ?', input.until] satisfies Filter] : []),
  ];
}

function proceedingFilters(
  input: SearchInput,
  headingIndex: 'speeches_heading_fts' | 'divisions_heading_fts',
): { filters: Filter[]; notices: string[] } {
  const filters = dayFilters(input);
  const notices: string[] = [];
  if (input.heading?.trim()) {
    const match = compileTokenFilter(input.heading);
    if (match === null) {
      filters.push(['0']);
      notices.push(malformedHeadingNotice);
    } else {
      filters.push([
        `p.rowid IN (SELECT rowid FROM ${headingIndex} WHERE ${headingIndex} MATCH ?)`,
        match,
      ]);
    }
  }
  if (input.bill?.trim()) {
    if (isBillId(input.bill)) {
      filters.push([
        'EXISTS (SELECT 1 FROM bills AS b WHERE b.parent_id = p.id AND b.id = ?)',
        fold(input.bill),
      ]);
    } else {
      const match = compileTokenFilter(input.bill);
      if (match === null) {
        filters.push(['0']);
        notices.push(malformedBillNotice);
      } else {
        filters.push([
          'p.id IN (SELECT b.parent_id FROM bills_title_fts JOIN bills AS b ON b.rowid = bills_title_fts.rowid WHERE bills_title_fts MATCH ?)',
          match,
        ]);
      }
    }
  }
  return { filters, notices };
}

function isBillId(text: string) {
  return /^[rs]\d+$/iu.test(text.trim());
}

function termWindowFilters(window: SeatTermWindow): Filter[] {
  if (!window.from) return [['0']];
  return [
    ['s.date >= ?', window.from],
    ...(window.until
      ? [[window.exclusive ? 's.date < ?' : 's.date <= ?', window.until] satisfies Filter]
      : []),
  ];
}

function memberSelection(
  identity: PersonIdentity,
  snapshot: MemberSnapshot,
): {
  history: MemberHistory | undefined;
  termIds: string[];
  termScope?: SeatTermScope | undefined;
} {
  const key = identity.term_id ?? identity.person_id ?? identity.phid;
  const history = key ? snapshot.history(key) : undefined;
  if (identity.term_id) {
    const termScope = snapshot.seatTermScope(identity.term_id);
    return {
      history,
      termScope,
      termIds: termScope ? [termScope.id, ...termScope.otherSameHouseTermIds] : [identity.term_id],
    };
  }
  return { history, termIds: (history?.seat_terms ?? []).map(({ id }) => id) };
}

function matchingVotes(
  { termIds, termScope, history }: ReturnType<typeof memberSelection>,
  input: SearchDivisionsInput,
  parties: string[] | undefined,
): Filter {
  const conditions: Filter[] = [
    ['v.term_id IN (SELECT value FROM json_each(?))', JSON.stringify(termIds)],
  ];
  const siblings = termScope && termScope.otherSameHouseTermIds.length > 0;
  if (siblings) conditions.push(['(v.term_id = ? OR s.house = ?)', termScope.id, termScope.house]);
  if (input.party_vote) {
    conditions.push(...dayFilters(input));
    if (termScope) conditions.push(...termWindowFilters(termScope.window));
  }
  const { sql, params } = where(conditions);
  const join =
    siblings || input.party_vote ? 'CROSS JOIN sittings AS s ON s.id = v.sitting_id' : '';
  /**
   * Lexical order matches member_vote precedence: aye before no before paired.
   * With a single min(), SQLite takes the term from the row supplying that side.
   */
  const fields = input.party_vote ? ', v.term_id, v.sitting_id, s.date, min(v.side) AS side' : '';
  const selected = `SELECT v.division_id${fields} FROM votes AS v ${join} ${sql}
    GROUP BY v.division_id HAVING min(v.side) IN (SELECT value FROM json_each(?))`;
  params.push(JSON.stringify(input.vote ?? ['aye', 'no']));
  if (!input.party_vote) return [selected, ...params];

  // Compare signed votes once per person, leaving the published list tallies untouched.
  const excluded = history?.seat_terms.map((term) => term.id) ?? termIds;
  const affiliation = parties
    ? ''
    : `JOIN temp.term_parties AS own ON own.term_id = v.term_id
       AND v.date >= own.starts AND (own.end_exclusive IS NULL OR v.date < own.end_exclusive)`;
  const target = parties ? 't.party IN (SELECT value FROM json_each(?))' : 't.party = own.party';
  return [
    `SELECT v.division_id FROM (${selected}) AS v ${affiliation}
      WHERE v.side != 'paired' AND (CASE v.side WHEN 'aye' THEN 1 ELSE -1 END) * (
        SELECT sum(direction) FROM (
          SELECT t.party, CASE min(peer.side) WHEN 'aye' THEN 1 ELSE -1 END AS direction
          FROM votes AS peer JOIN temp.term_parties AS t ON t.term_id = peer.term_id
          WHERE peer.sitting_id = v.sitting_id AND peer.division_id = v.division_id
            AND peer.side != 'paired'
            AND peer.term_id NOT IN (SELECT value FROM json_each(?))
            AND v.date >= t.starts AND (t.end_exclusive IS NULL OR v.date < t.end_exclusive)
          GROUP BY t.person
        ) AS t WHERE t.party != 'independent' AND ${target}
      ) ${input.party_vote === 'with' ? '>' : '<'} 0`,
    ...params,
    JSON.stringify(excluded),
    ...(parties ? [JSON.stringify(parties)] : []),
  ];
}

function emptyResult<Row>(notices: string[], indexed_through: LoadedSittings) {
  const rows: Row[] = [];
  return { rows, total: 0, next_offset: null, notices, indexed_through };
}

const historicalNameNotice = `This name matches only members whose service ended before the Hansard archive began on ${COVERAGE_START}. Use auparl_search_members to find their service records.`;

function coverageNotices(
  input: SearchSpeechesInput | SearchDivisionsInput,
  latest: LoadedSittings,
) {
  const notices: string[] = [];
  if (
    (input.from && input.from < COVERAGE_START) ||
    (input.until && input.until < COVERAGE_START)
  ) {
    notices.push(`The Hansard archive starts on ${COVERAGE_START}.`);
  }
  const through = input.until ?? input.from;
  if (through) {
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

type SearchPageTarget =
  | { kind: 'speeches'; input: SearchSpeechesInput }
  | { kind: 'divisions'; input: SearchDivisionsInput };

function emptySearchNotice(target: SearchPageTarget): string | null {
  const fragments: string[] = [];
  if (target.kind === 'speeches' && target.input.query?.trim()) {
    fragments.push('Try fewer or broader words; see auparl_list_reference topic search_syntax.');
  }
  if (target.input.from?.trim() || target.input.until?.trim()) {
    fragments.push(
      'Widen the date range; see auparl_list_reference topic coverage for indexed sittings.',
    );
  }
  let droppable: string[];
  if (target.kind === 'speeches') {
    const { input } = target;
    if (!input.talk_type?.trim()) {
      fragments.push('Interjections are excluded unless talk_type is interjection.');
    }
    droppable = (
      ['speaker', 'party', 'house', 'venue', 'heading', 'bill', 'talk_type'] as const
    ).filter((key) => Boolean(input[key]?.trim()));
  } else {
    const { input } = target;
    if (input.vote?.length) {
      fragments.push(
        input.party_vote
          ? 'Drop vote or include aye and no.'
          : 'Drop vote or add another side (aye, no, paired).',
      );
    }
    if (input.party_vote) {
      fragments.push(
        input.majority_party
          ? 'Drop party_vote and majority_party together.'
          : 'Drop party_vote to remove the comparison.',
      );
    }
    const textFilters = (['heading', 'bill'] as const).filter((key) => Boolean(input[key]?.trim()));
    if (textFilters.length > 0) {
      fragments.push(`Use fewer or broader words in ${textFilters.join(' or ')}.`);
    }
    droppable = input.house ? ['house'] : [];
  }
  if (droppable.length === 1) {
    fragments.push(`Try dropping ${droppable[0]}.`);
  } else if (droppable.length > 1) {
    fragments.push(`Drop one filter at a time (${droppable.join(', ')}).`);
  }
  if (fragments.length === 0) return null;
  return `No ${target.kind} matched these filters. ${fragments.join(' ')}`;
}

function finishPage<Row>(
  target: SearchPageTarget,
  indexed_through: LoadedSittings,
  rows: Row[],
  total: number,
  notices: string[],
  explained: boolean,
) {
  const { input } = target;
  if (total === 0) {
    if (input.bill && isBillId(input.bill)) {
      notices.push(
        'No proceedings matched that bill ID with these filters. Try words from the bill title.',
      );
    } else if (!explained) {
      const notice = emptySearchNotice(target);
      if (notice) notices.push(notice);
    }
  }
  return {
    rows,
    total,
    next_offset: input.offset + rows.length < total ? input.offset + rows.length : null,
    notices,
    indexed_through,
  };
}

function pageQuery(
  source: string,
  filters: Filter[],
  fields: string,
  input: SearchInput,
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
      periods.push([
        term.id,
        start,
        starts[index + 1] ?? null,
        party ? fold(party) : null,
        term.person_id,
      ]);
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
  if (input.query_scope === 'text' && input.query === undefined) {
    throw validationError('Text-only query scope requires a text query.', {
      reason: 'invalid_query',
    });
  }
  const match = input.query === undefined ? undefined : compileSpeechQuery(input.query);
  const { filters, notices: filterNotices } = proceedingFilters(input, 'speeches_heading_fts');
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
  let termScopedSpeaker = false;
  if (input.speaker !== undefined) {
    const member = members.resolveMember(input.speaker);
    if (!member) {
      const { latestLoaded } = await reader.read(null, signal);
      const notices = [
        ...coverageNotices(input, latestLoaded),
        ...filterNotices,
        member === null
          ? historicalNameNotice
          : 'No member matched the speaker. Use auparl_search_members to find a name or ID.',
      ];
      return emptyResult<z.infer<typeof speechSearchRowSchema>>(notices, latestLoaded);
    }
    const selection = memberSelection(member, members);
    if (!selection.termScope && selection.termIds.length === 0) {
      const { latestLoaded } = await reader.read(null, signal);
      const coverage = coverageNotices(input, latestLoaded);
      const notices = [...coverage, ...filterNotices];
      const house = input.venue ? 'representatives' : input.house;
      const missingLink =
        selection.history !== undefined &&
        overlapsLoadedCoverage(selection.history, latestLoaded, {
          house,
          from: input.from,
          until: input.until,
        });
      if (missingLink) notices.push(missingLinkSpeechesNotice);
      return finishPage(
        { kind: 'speeches', input },
        latestLoaded,
        [] as z.infer<typeof speechSearchRowSchema>[],
        0,
        notices,
        coverage.length > 0 || filterNotices.length > 0 || missingLink,
      );
    }
    if (selection.termScope) {
      termScopedSpeaker = true;
      filters.push(...termWindowFilters(selection.termScope.window));
    }
    filters.push([
      'p.term_id IN (SELECT value FROM json_each(?))',
      JSON.stringify(selection.termIds),
    ]);
    if (selection.termScope && selection.termScope.otherSameHouseTermIds.length > 0) {
      filters.push([
        '(p.term_id = ? OR s.house = ?)',
        selection.termScope.id,
        selection.termScope.house,
      ]);
    }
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
          needsSitting: dates.length > 0 || input.party !== undefined || termScopedSpeaker,
          limit: input.limit,
          relevance: input.order === 'relevance',
          marker: input.include_full_text ? null : randomUUID(),
          queryScope: input.query_scope ?? 'all',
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
  const coverage = coverageNotices(input, latestLoaded);
  const notices = [...coverage, ...filterNotices];
  if (unknown > 0)
    notices.push(
      `The venue filter omitted ${unknown} indexed House sitting days with an unknown venue split.`,
    );
  return finishPage(
    { kind: 'speeches', input },
    latestLoaded,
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
    coverage.length > 0 || filterNotices.length > 0,
  );
}

/** Execute division search and classify a selected member's participation. */
export async function searchDivisions(
  reader: MirrorReadProcess,
  input: SearchDivisionsInput,
  members: MemberSnapshot,
  signal?: AbortSignal,
) {
  const { filters, notices: filterNotices } = proceedingFilters(input, 'divisions_heading_fts');
  const party = input.majority_party ? members.partyFilter(input.majority_party) : undefined;
  if (party && 'error' in party) {
    await reader.read(null, signal);
    throw party.error;
  }
  const member = input.member === undefined ? undefined : members.resolveMember(input.member);
  if (input.member !== undefined && !member) {
    const { latestLoaded } = await reader.read(null, signal);
    const notices = [
      ...coverageNotices(input, latestLoaded),
      ...filterNotices,
      member === null
        ? historicalNameNotice
        : 'No member matched that name or ID. Use auparl_search_members to find the member.',
    ];
    return emptyResult<z.infer<typeof divisionSearchRowSchema>>(notices, latestLoaded);
  }
  const selection = member ? memberSelection(member, members) : undefined;
  let comparedDivisions: Filter | undefined;
  if ((input.vote || input.party_vote) && selection) {
    if (!selection.termScope && selection.termIds.length === 0) {
      const { latestLoaded } = await reader.read(null, signal);
      const coverage = coverageNotices(input, latestLoaded);
      const notices = [...coverage, ...filterNotices];
      const missingLink =
        selection.history !== undefined &&
        overlapsLoadedCoverage(selection.history, latestLoaded, {
          house: input.house,
          from: input.from,
          until: input.until,
        });
      if (missingLink)
        notices.push(
          input.party_vote
            ? 'This member has no linked OpenAustralia seat terms yet (seat_terms is empty), so recorded votes cannot be compared. Read the lists with auparl_get_division.'
            : missingLinkDivisionsNotice,
        );
      return finishPage(
        { kind: 'divisions', input },
        latestLoaded,
        [] as z.infer<typeof divisionSearchRowSchema>[],
        0,
        notices,
        coverage.length > 0 || filterNotices.length > 0 || missingLink,
      );
    }
    if (selection.termScope) filters.push(...termWindowFilters(selection.termScope.window));
    const matches = matchingVotes(selection, input, party?.names);
    if (input.party_vote) {
      comparedDivisions = matches;
      filters.push(['p.id IN (SELECT division_id FROM temp.compared_divisions)']);
    } else {
      const [sql, ...params] = matches;
      filters.push([`p.id IN (${sql})`, ...params]);
    }
  }
  const termSet = new Set(selection?.termIds ?? []);
  const otherSameHouse = new Set(selection?.termScope?.otherSameHouseTermIds ?? []);
  const query = pageQuery(
    browseSource('divisions', false),
    filters,
    `${selectDay}, p.document`,
    input,
  );
  if (comparedDivisions) {
    query.parties = projectParties(members);
    query.comparedDivisions = comparedDivisions;
  }
  const { rows, total, latestLoaded } = await reader.read(query, signal);
  const coverage = coverageNotices(input, latestLoaded);
  const notices = [...coverage, ...filterNotices];
  let unknownService = false;
  const results = rows.map((raw) => {
    const row = divisionRow.parse(raw);
    const division = DivisionSchema.parse(JSON.parse(row.document));
    const summary = divisionSummary(asDay(row), division, members);
    if (!member) return summary;
    const scope = selection?.termScope;
    const inWindow = !scope || coversSeatTermWindow(scope.window, row.date);
    const listed = ({ term_id }: { term_id: string | null }) => {
      if (!inWindow || term_id === null) return false;
      const id = term_id.replace(/^uk\.org\.publicwhip\//u, '');
      if (scope) return id === scope.id || (row.house === scope.house && otherSameHouse.has(id));
      return termSet.has(id);
    };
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
  return finishPage(
    { kind: 'divisions', input },
    latestLoaded,
    results,
    total,
    notices,
    coverage.length > 0 || filterNotices.length > 0,
  );
}
