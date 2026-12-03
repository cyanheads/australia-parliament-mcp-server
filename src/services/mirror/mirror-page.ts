/** @fileoverview Query plan and wire responses shared with the SQLite read process. */
import { z } from 'zod';
import { DateSchema } from '../hansard/types.js';
import type { SpeechTextSearch } from './speech-search-plan.js';

export type Filter = [sql: string, ...params: (string | number)[]];

/** A paged search, an aggregate over a bounded member batch, or a readiness check. */
export type MirrorReadQuery = MirrorPageQuery | { allRows: Filter } | null;

export type MirrorPageQuery = {
  offset: number;
  parties?: PartyPeriod[];
  unknownVenue?: Filter;
} & ({ count: Filter; page: Filter } | { textSearch: SpeechTextSearch });

export type PartyPeriod = [
  termId: string,
  starts: string,
  endExclusive: string | null,
  party: string,
];

const loadedSittings = z.object({
  representatives: DateSchema.nullable(),
  senate: DateSchema.nullable(),
});
export type LoadedSittings = z.infer<typeof loadedSittings>;

export const mirrorPageReply = z.discriminatedUnion('state', [
  z.object({
    state: z.literal('ready'),
    rows: z.array(z.unknown()),
    total: z.number(),
    unknown: z.number(),
    latestLoaded: loadedSittings.optional(),
  }),
  z.object({ state: z.enum(['initializing', 'busy', 'failed']) }),
]);

export type MirrorPageReply = z.infer<typeof mirrorPageReply>;

/** Bind the browse plan to sitting order so SQLite sorts only within a date and house. */
export function browseSource(kind: 'speeches' | 'divisions', defaultSpeechTypes: boolean) {
  const index = defaultSpeechTypes ? ' INDEXED BY speeches_browse' : '';
  return `sittings AS s CROSS JOIN ${kind} AS p${index} ON s.id = p.sitting_id`;
}
