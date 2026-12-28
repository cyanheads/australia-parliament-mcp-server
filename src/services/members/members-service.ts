/** @fileoverview Daily Handbook and OpenAustralia cache shared by serving and sync. */
import { Buffer } from 'node:buffer';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { serviceUnavailable } from '@cyanheads/mcp-ts-core/errors';
import { z } from 'zod';
import { readSource } from '../source-http.js';
import { DailySnapshot } from './daily-snapshot.js';
import { endpointServiceSchema, handbookEntities, normalizeHandbook } from './handbook.js';
import { MemberSnapshot } from './member-snapshot.js';
import { type MemberData, memberDataSchema, memberNormalizationRevision } from './member-types.js';
import { parseOpenAustralia } from './open-australia.js';
import { postcodeCache } from './postcodes.js';

const handbook = 'https://handbookapi.aph.gov.au/api/';
const oa = 'https://data.openaustralia.org.au/members/';
const crosswalk =
  'https://raw.githubusercontent.com/openaustralia/openaustralia-parser/master/data/people.csv';

// Observed individuals data is about 7 MB and 1,900 rows. Allow growth across all seven collections.
const collectionLimits = { pages: 128, bytes: 64 * 1024 * 1024, rows: 50_000 };
const collectionEnvelope = z.object({
  value: z.array(z.unknown()),
  '@odata.nextLink': z.string().min(1).optional(),
});
type CollectionIntake = typeof collectionLimits;
type HandbookEntity = keyof typeof handbookEntities;
type HandbookRow<K extends HandbookEntity> = z.output<(typeof handbookEntities)[K]>;

function collectionLimit(): never {
  throw serviceUnavailable('The Handbook collections exceeded the member refresh intake limit.', {
    reason: 'upstream_format',
    retryable: false,
  });
}

async function body(url: string, signal: AbortSignal): Promise<string> {
  const result = await readSource(url, signal);
  if (result.status !== 200)
    throw serviceUnavailable('An expected member source is unavailable.', {
      reason: 'upstream_unavailable',
    });
  return result.text;
}

async function collection<K extends HandbookEntity>(
  entity: K,
  signal: AbortSignal,
  intake: CollectionIntake,
): Promise<HandbookRow<K>[]> {
  const first = new URL(entity, handbook);
  const pageRows = z.array(handbookEntities[entity]);
  const rows: HandbookRow<K>[] = [];
  const visited = new Set<string>();
  let url: URL | undefined = first;
  while (url) {
    signal.throwIfAborted();
    if (
      url.origin !== first.origin ||
      url.pathname !== first.pathname ||
      url.username ||
      url.password ||
      url.hash ||
      visited.has(url.href)
    ) {
      throw new Error('Unexpected Handbook continuation URL');
    }
    visited.add(url.href);
    if (++intake.pages > collectionLimits.pages) collectionLimit();
    const text = await body(url.href, signal);
    signal.throwIfAborted();
    intake.bytes += Buffer.byteLength(text);
    if (intake.bytes > collectionLimits.bytes) collectionLimit();
    const page = collectionEnvelope.parse(JSON.parse(text));
    intake.rows += page.value.length;
    if (intake.rows > collectionLimits.rows) collectionLimit();
    for (const row of pageRows.parse(page.value)) rows.push(row);
    const next: string | undefined = page['@odata.nextLink'];
    url = next === undefined ? undefined : new URL(next, url);
  }
  if (!rows.length) throw new Error(`Empty Handbook collection: ${entity}`);
  return rows;
}

async function loadSources(day: string, signal: AbortSignal): Promise<MemberData> {
  const intake: CollectionIntake = { pages: 0, bytes: 0, rows: 0 };
  const [
    individuals,
    ministryrecords,
    shadowministryrecords,
    parties,
    electorates,
    states,
    parliaments,
    endpoint,
    people,
    representatives,
    senators,
    csv,
  ] = await Promise.all([
    collection('individuals', signal, intake),
    collection('ministryrecords', signal, intake),
    collection('shadowministryrecords', signal, intake),
    collection('parties', signal, intake),
    collection('electorates', signal, intake),
    collection('states', signal, intake),
    collection('parliaments', signal, intake),
    body(`${handbook}endpointservice`, signal),
    body(`${oa}people.xml`, signal),
    body(`${oa}representatives.xml`, signal),
    body(`${oa}senators.xml`, signal),
    body(crosswalk, signal),
  ]);
  signal.throwIfAborted();
  const openAustralia = parseOpenAustralia({ people, representatives, senators, csv });
  const upstream = endpointServiceSchema.parse(JSON.parse(endpoint));
  return memberDataSchema.parse({
    version: 1,
    normalization_revision: memberNormalizationRevision,
    fetched_at: new Date().toISOString(),
    refresh_day: day,
    upstream_refresh: upstream.map((record) => ({
      entity: record.Name,
      refreshed_at: record.DateEnd,
    })),
    ...normalizeHandbook(
      {
        individuals,
        ministryrecords,
        shadowministryrecords,
        parties,
        electorates,
        states,
        parliaments,
      },
      openAustralia,
    ),
  });
}

/** Postcode reads have their own cache so neither source can displace the other. */
export class MembersService {
  readonly #members: DailySnapshot<MemberData, MemberSnapshot>;
  readonly postcodes: ReturnType<typeof postcodeCache>;

  constructor(
    cachePath = join(
      process.env.XDG_CACHE_HOME || join(homedir(), '.cache'),
      'australia-parliament-mcp-server',
      'members.json',
    ),
  ) {
    this.#members = new DailySnapshot({
      name: 'members',
      path: cachePath,
      timeoutMs: 120_000,
      schema: memberDataSchema,
      current: (data) => data.normalization_revision === memberNormalizationRevision,
      load: loadSources,
      project: (data, notices) => new MemberSnapshot(data, notices),
    });
    this.postcodes = postcodeCache(`${cachePath}.postcodes.json`);
  }

  /** Resolve a consistent member snapshot without loading any postcode data. */
  snapshot(signal: AbortSignal) {
    return this.#members.snapshot(signal);
  }
}

let service: MembersService | undefined;

/** Configure the process with a user-writable member cache path. */
export function initMembersService(cachePath?: string): void {
  service = new MembersService(cachePath);
}

/** Get the initialized service for a tool handler or mirror worker. */
export function getMembersService(): MembersService {
  if (!service) throw new Error('Member service has not been initialized');
  return service;
}
