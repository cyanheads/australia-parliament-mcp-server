/** Reconcile the archive listings with committed sitting records under the sync lease. */
import { McpError } from '@cyanheads/mcp-ts-core/errors';
import type { MirrorStore, SyncContext, SyncPage } from '@cyanheads/mcp-ts-core/mirror';
import { z } from 'zod';
import { fetchSittingFile, listSittings } from '../hansard/hansard-service.js';
import { PARSER_VERSION, parseSitting } from '../hansard/parse-sitting.js';
import {
  COVERAGE_START,
  type SittingDay,
  SittingDaySchema,
  type SittingKey,
} from '../hansard/types.js';
import { applyHouseVenue, matchesParsedSitting } from '../hansard/venue.js';
import { getMembersService } from '../members/members-service.js';
import { serializeSitting } from './sitting-store.js';

const storedSittingSchema = z.object({
  id: z.string(),
  document: z.string().nullable(),
  url: z.string().nullable(),
  proof: z.number().nullable(),
  parsed_modified: z.string().nullable(),
  parsed_etag: z.string().nullable(),
  parsed_last_modified: z.string().nullable(),
  original_modified: z.string().nullable(),
  venue_known: z.number().nullable(),
  failure: z.string().nullable(),
  parser_version: z.number().int().nullable(),
});

const cursorSchema = z.discriminatedUnion('phase', [
  z.object({ phase: z.literal('scan'), id: z.string() }),
  z.object({ phase: z.literal('reconcile') }),
]);
type StoredSitting = z.infer<typeof storedSittingSchema>;

interface Candidate {
  id: string;
  key: SittingKey;
  modified: string;
  original: string | null;
}

type OriginalFailure = `original_${ReturnType<typeof failedRead>}`;

function failedRead(
  error: unknown,
  signal: AbortSignal,
): 'upstream_format' | 'upstream_unavailable' {
  signal.throwIfAborted();
  if (!(error instanceof McpError)) throw error;
  return error.data?.reason === 'upstream_format' ? 'upstream_format' : 'upstream_unavailable';
}

function emptyRecord(id: string): StoredSitting {
  return {
    id,
    document: null,
    url: null,
    proof: null,
    parsed_modified: null,
    parsed_etag: null,
    parsed_last_modified: null,
    original_modified: null,
    venue_known: null,
    failure: null,
    parser_version: null,
  };
}

async function refreshSitting(
  candidate: Candidate,
  prior: StoredSitting,
  signal: AbortSignal,
  originalListingFailure: OriginalFailure | undefined,
): Promise<StoredSitting> {
  const { key, modified, original } = candidate;
  const parserStale = (prior.parser_version ?? 0) < PARSER_VERSION;
  let day: SittingDay | undefined;
  const updated = { ...prior };
  if (
    prior.document === null ||
    prior.parsed_modified !== modified ||
    prior.failure?.startsWith('parsed_') ||
    parserStale
  ) {
    try {
      const etag = parserStale ? null : prior.parsed_etag;
      const result = await fetchSittingFile(
        key,
        signal,
        etag ? { 'If-None-Match': etag } : undefined,
      );
      if (result.status === 200) {
        day = parseSitting(key, result.text);
        updated.parsed_etag = result.headers.get('etag');
        updated.parsed_last_modified = result.headers.get('last-modified');
      } else if (result.status === 304 && prior.document !== null && etag) {
        updated.parsed_etag = result.headers.get('etag') ?? etag;
        updated.parsed_last_modified =
          result.headers.get('last-modified') ?? prior.parsed_last_modified;
      } else {
        return { ...prior, failure: 'parsed_upstream_unavailable' };
      }
      updated.parsed_modified = modified;
      updated.failure = null;
    } catch (error) {
      return { ...prior, failure: `parsed_${failedRead(error, signal)}` };
    }
  }

  if (
    key.house === 'representatives' &&
    (day ||
      originalListingFailure !== undefined ||
      original !== prior.original_modified ||
      prior.venue_known !== 1 ||
      prior.failure?.startsWith('original_'))
  ) {
    try {
      if (originalListingFailure) {
        updated.failure = originalListingFailure;
      } else if (original === null) {
        updated.failure = 'original_missing';
      } else {
        const result = await fetchSittingFile(key, signal, undefined, 'original');
        if (result.status === 200) {
          const base =
            day ??
            (prior.document === null
              ? undefined
              : SittingDaySchema.parse(JSON.parse(prior.document)));
          if (!base) throw new Error('Original transcript has no parsed sitting');
          const resolved = applyHouseVenue(base, result.text);
          if (resolved.venue_known) {
            day = resolved;
            updated.original_modified = original;
            updated.failure = null;
          } else {
            updated.failure = 'original_unresolved_venue';
          }
        } else {
          updated.failure = 'original_upstream_unavailable';
        }
      }
    } catch (error) {
      updated.failure = `original_${failedRead(error, signal)}`;
    }
    /**
     * A new HTTP response can carry the same parsed proceedings under a new listing marker.
     * On a stale-parser House day, let original_unresolved_venue demote a stale venue_known = 1.
     */
    if (
      updated.failure &&
      day &&
      prior.venue_known === 1 &&
      prior.document !== null &&
      (!parserStale || updated.failure !== 'original_unresolved_venue')
    ) {
      const previous = SittingDaySchema.parse(JSON.parse(prior.document));
      if (matchesParsedSitting(day, previous)) day = undefined;
    }
  }

  if (day) {
    updated.document = serializeSitting(day);
    updated.url = day.url;
    updated.proof = day.proof === null ? null : Number(day.proof);
    updated.venue_known = Number(day.venue_known);
    updated.parser_version = PARSER_VERSION;
  }
  return updated;
}

/** Each attempted sitting, including failures, is committed with its resume cursor. */
export async function* syncSittings(
  store: MirrorStore,
  { cursor, signal }: SyncContext,
): AsyncGenerator<SyncPage> {
  await getMembersService().snapshot(signal);
  const representatives = await listSittings('representatives', signal);
  const senate = await listSittings('senate', signal);
  let originalListingFailure: OriginalFailure | undefined;
  const originalDays = await listSittings('representatives', signal, 'original').catch((error) => {
    originalListingFailure = `original_${failedRead(error, signal)}`;
    return [];
  });
  const original = new Map(originalDays.map(({ date, modified }) => [date, modified]));
  const candidates: Candidate[] = [
    ...representatives.map(({ date, modified }) => ({
      key: { house: 'representatives' as const, date },
      id: `representatives/${date}`,
      modified,
      original: original.get(date) ?? null,
    })),
    ...senate.map(({ date, modified }) => ({
      key: { house: 'senate' as const, date },
      id: `senate/${date}`,
      modified,
      original: null,
    })),
  ]
    .filter(({ key }) => key.date >= COVERAGE_START)
    .sort((a, b) => a.id.localeCompare(b.id));

  const db = await store.raw();
  const metadata = db
    .prepare(
      'SELECT id, parsed_modified, original_modified, venue_known, failure, parser_version, url IS NOT NULL AS loaded FROM sittings',
    )
    .all();
  const rows = z
    .array(
      storedSittingSchema
        .omit({
          document: true,
          url: true,
          proof: true,
          parsed_etag: true,
          parsed_last_modified: true,
        })
        .extend({ loaded: z.number() }),
    )
    .parse(metadata);
  const byId = new Map(rows.map((row) => [row.id, row]));
  const changed = candidates.filter(({ id, key, modified, original }) => {
    const row = byId.get(id);
    return (
      !row?.loaded ||
      row.failure !== null ||
      row.parsed_modified !== modified ||
      (row.parser_version ?? 0) < PARSER_VERSION ||
      (key.house === 'representatives' &&
        (row.venue_known !== 1 ||
          row.original_modified !== original ||
          originalListingFailure !== undefined))
    );
  });
  const position = cursor ? cursorSchema.parse(JSON.parse(cursor)) : undefined;
  const after = position?.phase === 'scan' ? position.id : undefined;
  const read = db.prepare('SELECT * FROM sittings WHERE id = ?');
  const load = async (candidate: Candidate, nextCursor: string): Promise<SyncPage> => {
    signal.throwIfAborted();
    const row = read.get(candidate.id);
    const current = row ? storedSittingSchema.parse(row) : emptyRecord(candidate.id);
    const record = await refreshSitting(candidate, current, signal, originalListingFailure);
    return { records: [{ ...record, ...candidate.key }], cursor: nextCursor };
  };

  if (position?.phase !== 'reconcile') {
    for (const candidate of changed) {
      if (after && candidate.id <= after) continue;
      yield await load(candidate, JSON.stringify({ phase: 'scan', id: candidate.id }));
    }
  }
  if (position) {
    for (const candidate of changed) {
      if (after && candidate.id > after) continue;
      yield await load(candidate, JSON.stringify({ phase: 'reconcile' }));
    }
  }
}
