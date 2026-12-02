/** @fileoverview Daily Handbook and OpenAustralia cache shared by serving and sync. */
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { McpError, serviceUnavailable } from '@cyanheads/mcp-ts-core/errors';
import { z } from 'zod';
import { readSource } from '../source-http.js';
import { endpointServiceSchema, handbookEntities, normalizeHandbook } from './handbook.js';
import { MemberSnapshot } from './member-snapshot.js';
import { type MemberData, memberDataSchema } from './member-types.js';
import { parseOpenAustralia } from './open-australia.js';

export type { MemberSnapshot } from './member-snapshot.js';

const handbook = 'https://handbookapi.aph.gov.au/api/';
const oa = 'https://data.openaustralia.org.au/members/';
const crosswalk =
  'https://raw.githubusercontent.com/openaustralia/openaustralia-parser/master/data/people.csv';

function refreshDay(now: Date): string {
  // Start the refresh day at 03:00 UTC, after the observed Handbook refresh.
  return new Date(now.getTime() - 3 * 60 * 60 * 1_000).toISOString().slice(0, 10);
}

async function body(url: string, signal: AbortSignal): Promise<string> {
  const result = await readSource(url, signal);
  if (result.status !== 200)
    throw serviceUnavailable('An expected member source is unavailable.', {
      reason: 'upstream_unavailable',
    });
  return result.text;
}

async function collection<T extends z.ZodType>(
  entity: keyof typeof handbookEntities,
  schema: T,
  signal: AbortSignal,
): Promise<z.output<T>[]> {
  const first = new URL(entity, handbook);
  const envelope = z.object({
    value: z.array(schema),
    '@odata.nextLink': z.string().min(1).optional(),
  });
  const rows: z.output<T>[] = [];
  const visited = new Set<string>();
  let url: URL | undefined = first;
  while (url) {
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
    const page = envelope.parse(JSON.parse(await body(url.href, signal)));
    rows.push(...page.value);
    const next: string | undefined = page['@odata.nextLink'];
    url = next === undefined ? undefined : new URL(next, url);
  }
  if (!rows.length) throw new Error(`Empty Handbook collection: ${entity}`);
  return rows;
}

async function loadSources(day: string, signal: AbortSignal): Promise<MemberData> {
  const e = handbookEntities;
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
    collection('individuals', e.individuals, signal),
    collection('ministryrecords', e.ministryrecords, signal),
    collection('shadowministryrecords', e.shadowministryrecords, signal),
    collection('parties', e.parties, signal),
    collection('electorates', e.electorates, signal),
    collection('states', e.states, signal),
    collection('parliaments', e.parliaments, signal),
    body(`${handbook}endpointservice`, signal),
    body(`${oa}people.xml`, signal),
    body(`${oa}representatives.xml`, signal),
    body(`${oa}senators.xml`, signal),
    body(crosswalk, signal),
  ]);
  const openAustralia = parseOpenAustralia({ people, representatives, senators, csv });
  const upstream = endpointServiceSchema.parse(JSON.parse(endpoint));
  return memberDataSchema.parse({
    version: 1,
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

type Cached = { data: MemberData; snapshot: MemberSnapshot };
type Refresh = { controller: AbortController; promise: Promise<MemberSnapshot>; callers: number };

/** A process-local snapshot loader backed by an atomically replaced cache file. */
export class MembersService {
  readonly #path: string;
  #cached: Cached | undefined;
  #refresh: Refresh | undefined;

  constructor(
    cachePath = join(
      process.env.XDG_CACHE_HOME || join(homedir(), '.cache'),
      'australia-parliament-mcp-server',
      'members.json',
    ),
  ) {
    this.#path = cachePath;
  }

  async #readCache(signal: AbortSignal): Promise<void> {
    try {
      const data = memberDataSchema.parse(
        JSON.parse(await readFile(this.#path, { encoding: 'utf8', signal })),
      );
      if (!this.#cached || data.fetched_at > this.#cached.data.fetched_at) {
        this.#cached = { data, snapshot: new MemberSnapshot(data) };
      }
    } catch (error) {
      signal.throwIfAborted();
      if (
        !(
          error instanceof SyntaxError ||
          error instanceof z.ZodError ||
          (error instanceof Error &&
            'code' in error &&
            (error.code === 'ENOENT' || error.code === 'EACCES'))
        )
      )
        throw error;
    }
  }

  async #replaceCache(data: MemberData, signal: AbortSignal): Promise<void> {
    await mkdir(dirname(this.#path), { recursive: true });
    const temporary = `${this.#path}.${randomUUID()}.tmp`;
    try {
      await writeFile(temporary, JSON.stringify(data), { encoding: 'utf8', flag: 'wx', signal });
      signal.throwIfAborted();
      await rename(temporary, this.#path);
    } catch (error) {
      try {
        await unlink(temporary);
      } catch (cleanup) {
        if (!(cleanup instanceof Error && 'code' in cleanup && cleanup.code === 'ENOENT')) {
          throw new AggregateError([error, cleanup], 'Member cache replacement and cleanup failed');
        }
      }
      throw error;
    }
  }

  async #load(day: string, controller: AbortController): Promise<MemberSnapshot> {
    const signal = controller.signal;
    await this.#readCache(signal);
    if (this.#cached && this.#cached.data.refresh_day >= day) return this.#cached.snapshot;
    let data: MemberData;
    let snapshot: MemberSnapshot;
    try {
      data = await loadSources(day, signal);
      snapshot = new MemberSnapshot(data);
    } catch (error) {
      signal.throwIfAborted();
      controller.abort(error);
      if (this.#cached) {
        return new MemberSnapshot(this.#cached.data, [
          'Member sources could not be refreshed. The last verified snapshot is in use.',
        ]);
      }
      if (error instanceof McpError) throw error;
      throw serviceUnavailable(
        'A parliamentary member source returned data in an unexpected format.',
        { reason: 'upstream_format', retryable: false },
        { cause: error },
      );
    }
    try {
      await this.#replaceCache(data, signal);
    } catch (error) {
      signal.throwIfAborted();
      if (!(error instanceof Error && 'code' in error)) throw error;
      snapshot = new MemberSnapshot(data, [
        'The member snapshot was refreshed but could not be written to the cache directory.',
      ]);
    }
    this.#cached = { data, snapshot };
    return snapshot;
  }

  /** Reuse the day's snapshot and coalesce refreshes without coupling caller cancellation. */
  async snapshot(signal: AbortSignal): Promise<MemberSnapshot> {
    signal.throwIfAborted();
    const day = refreshDay(new Date());
    if (this.#cached && this.#cached.data.refresh_day >= day) return this.#cached.snapshot;
    if (!this.#refresh || this.#refresh.controller.signal.aborted) {
      const controller = new AbortController();
      const refresh: Refresh = {
        controller,
        callers: 0,
        promise: this.#load(day, controller).finally(() => {
          if (this.#refresh === refresh) this.#refresh = undefined;
        }),
      };
      this.#refresh = refresh;
    }
    const refresh = this.#refresh;
    refresh.callers++;
    let abort: () => void = () => {};
    try {
      return await Promise.race([
        refresh.promise,
        new Promise<never>((_, reject) => {
          abort = () => reject(signal.reason);
          signal.addEventListener('abort', abort, { once: true });
        }),
      ]);
    } finally {
      signal.removeEventListener('abort', abort);
      refresh.callers--;
      if (refresh.callers === 0 && signal.aborted) refresh.controller.abort(signal.reason);
    }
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
