/** @fileoverview Batch activity counts across the seat terms of each requested member. */
import { McpError } from '@cyanheads/mcp-ts-core/errors';
import { z } from 'zod';
import { COVERAGE_START, type House } from '../hansard/types.js';
import type { MemberHistory } from '../members/member-types.js';
import type { LoadedSittings } from './mirror-page.js';
import type { MirrorReadProcess } from './mirror-read-process.js';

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

const totals = memberStatsSchema.extend({ position: z.number().int() });

/** Indexed activity counts per member, or the transient mirror state preventing reads. */
export type MemberStats = z.infer<typeof memberStatsSchema>;
export type MemberActivityResult =
  | { status: 'ready'; stats: Map<MemberHistory, MemberStats>; missingSeatLink: boolean }
  | { status: 'initializing' | 'busy' | 'timeout' };

/** Optional query bounds to intersect with loaded Hansard coverage. */
export interface CoverageBounds {
  from?: string | undefined;
  house?: House | undefined;
  until?: string | undefined;
}

/** Whether a member with no linked seat terms has service overlapping the queried loaded coverage. */
export function overlapsLoadedCoverage(
  member: MemberHistory,
  latestLoaded: LoadedSittings | undefined,
  bounds?: CoverageBounds,
): boolean {
  if (member.seat_terms.length > 0 || !latestLoaded) return false;
  const startBound = bounds?.from && bounds.from > COVERAGE_START ? bounds.from : COVERAGE_START;
  const periodOverlaps = (
    from: string | null,
    until: string | null,
    houseLatest: string | null,
  ) => {
    if (!houseLatest) return false;
    const endBound = bounds?.until && bounds.until < houseLatest ? bounds.until : houseLatest;
    if (startBound > endBound) return false;
    if (from === null && until === null && !member.sitting_now) return false;
    if (from !== null && from > endBound) return false;
    if (until !== null && until < startBound) return false;
    return true;
  };
  if (member.service.length > 0) {
    return member.service.some((entry) => {
      if (bounds?.house && entry.house !== bounds.house) return false;
      const until = entry.until ?? (!member.sitting_now ? member.until : null);
      return periodOverlaps(entry.from ?? member.from, until, latestLoaded[entry.house]);
    });
  }
  if (bounds?.house) {
    if (member.houses.length > 0 && !member.houses.includes(bounds.house)) return false;
    return periodOverlaps(member.from, member.until, latestLoaded[bounds.house]);
  }
  const houses: readonly House[] =
    member.houses.length > 0 ? member.houses : ['representatives', 'senate'];
  return houses.some((house) => periodOverlaps(member.from, member.until, latestLoaded[house]));
}

/** Return one snapshot of counts, or a transient unavailability status when the mirror cannot serve. */
export async function memberActivity(
  reader: MirrorReadProcess,
  members: MemberHistory[],
  signal?: AbortSignal,
): Promise<MemberActivityResult> {
  const terms = members.map((member) => member.seat_terms.map((term) => term.id));
  try {
    const { rows, latestLoaded } = await reader.read(
      {
        allRows: [
          `
      WITH people AS MATERIALIZED (SELECT key AS position, value AS terms FROM json_each(?)),
      terms AS MATERIALIZED (
        SELECT people.position, term.value AS id FROM people, json_each(people.terms) AS term
      ),
      speeches_by_member AS (
        SELECT t.position, count(*) AS speech_count, min(s.date) AS first_speech, max(s.date) AS last_speech
        FROM terms t CROSS JOIN speeches p ON p.term_id = t.id JOIN sittings s ON s.id = p.sitting_id
        GROUP BY t.position
      ),
      votes_by_member AS (
        SELECT t.position, count(DISTINCT v.division_id) AS division_count,
          min(s.date) AS first_division, max(s.date) AS last_division
        FROM terms t CROSS JOIN votes v ON v.term_id = t.id AND v.side IN ('aye','no')
        JOIN sittings s ON s.id = v.sitting_id GROUP BY t.position
      )
      SELECT p.position, coalesce(s.speech_count, 0) AS speech_count, s.first_speech, s.last_speech,
        coalesce(v.division_count, 0) AS division_count, v.first_division, v.last_division
      FROM people p LEFT JOIN speeches_by_member s USING (position)
      LEFT JOIN votes_by_member v USING (position)
    `,
          JSON.stringify(terms),
        ],
      },
      signal,
    );
    const stats = new Map<MemberHistory, MemberStats>();
    let missingSeatLink = false;
    for (const row of rows) {
      const { position, ...counts } = totals.parse(row);
      const member = members[position];
      if (!member) throw new Error(`Activity query returned out-of-range position ${position}.`);
      if (overlapsLoadedCoverage(member, latestLoaded)) {
        missingSeatLink = true;
        continue;
      }
      stats.set(member, counts);
    }
    return { status: 'ready', stats, missingSeatLink };
  } catch (error) {
    signal?.throwIfAborted();
    if (error instanceof McpError) {
      switch (error.data?.reason) {
        case 'mirror_initializing':
          return { status: 'initializing' };
        case 'mirror_busy':
          return { status: 'busy' };
        case 'mirror_timeout':
          return { status: 'timeout' };
      }
    }
    throw error;
  }
}
