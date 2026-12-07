/** @fileoverview Batch activity counts across the seat terms of each requested member. */
import { McpError } from '@cyanheads/mcp-ts-core/errors';
import { z } from 'zod';
import type { MemberHistory } from '../members/member-types.js';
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
  | { status: 'ready'; stats: Map<MemberHistory, MemberStats> }
  | { status: 'initializing' | 'busy' | 'timeout' };

/** Return one snapshot of counts, or a transient unavailability status when the mirror cannot serve. */
export async function memberActivity(
  reader: MirrorReadProcess,
  members: MemberHistory[],
  signal?: AbortSignal,
): Promise<MemberActivityResult> {
  const terms = members.map((member) => member.seat_terms.map((term) => term.id));
  try {
    const { rows } = await reader.read(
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
    for (const row of rows) {
      const { position, ...counts } = totals.parse(row);
      const member = members[position];
      if (!member) throw new Error(`Activity query returned out-of-range position ${position}.`);
      stats.set(member, counts);
    }
    return { status: 'ready', stats };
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
