/** @fileoverview Query plan and wire responses shared with the SQLite read process. */
import { z } from 'zod';

export type Filter = [sql: string, ...params: (string | number)[]];

export interface MirrorPageQuery {
  count: Filter;
  offset: number;
  page: Filter;
  parties?: PartyPeriod[];
  unknownVenue?: Filter;
}

export type PartyPeriod = [
  termId: string,
  starts: string,
  endExclusive: string | null,
  party: string,
];

export const mirrorPageReply = z.discriminatedUnion('state', [
  z.object({
    state: z.literal('ready'),
    rows: z.array(z.unknown()),
    total: z.number(),
    unknown: z.number(),
  }),
  z.object({ state: z.enum(['initializing', 'busy', 'failed']) }),
]);

export type MirrorPageReply = z.infer<typeof mirrorPageReply>;

/** Bind the browse plan to sitting order so SQLite sorts only within a date and house. */
export function browseSource(kind: 'speeches' | 'divisions', defaultSpeechTypes: boolean) {
  const index = defaultSpeechTypes ? ' INDEXED BY speeches_browse' : '';
  return `sittings AS s CROSS JOIN ${kind} AS p${index} ON s.id = p.sitting_id`;
}
