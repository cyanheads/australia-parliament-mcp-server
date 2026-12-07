/** @fileoverview Daily Handbook and OpenAustralia cache shared by serving and sync. */
import { Buffer } from 'node:buffer';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { McpError, serviceUnavailable } from '@cyanheads/mcp-ts-core/errors';
import { logger, requestContextService } from '@cyanheads/mcp-ts-core/utils';
import { z } from 'zod';
import { readSource } from '../source-http.js';
import { endpointServiceSchema, handbookEntities, normalizeHandbook } from './handbook.js';
import { MemberSnapshot } from './member-snapshot.js';
import { type MemberData, memberDataSchema, memberNormalizationRevision } from './member-types.js';
import { parseOpenAustralia } from './open-australia.js';

const handbook = 'https://handbookapi.aph.gov.au/api/';
const oa = 'https://data.openaustralia.org.au/members/';
const crosswalk =
  'https://raw.githubusercontent.com/openaustralia/openaustralia-parser/master/data/people.csv';

const refreshTimeoutMs = 120_000;
const failedRefreshBackoffMs = 60_000;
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

function refreshDay(now: Date): string {
  // Start the refresh day at 03:00 UTC, after the observed Handbook refresh.
  return new Date(now.getTime() - 3 * 60 * 60 * 1_000).toISOString().slice(0, 10);
}

function isFresh(data: MemberData, day: string): boolean {
  return data.normalization_revision === memberNormalizationRevision && data.refresh_day >= day;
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

type Cached = { data: MemberData; snapshot: MemberSnapshot; retryAfterMs?: number };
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
    const startedAt = performance.now();
    const deadline = new AbortController();
    const deadlineError = serviceUnavailable('The member source refresh exceeded its deadline.', {
      reason: 'upstream_unavailable',
      retryable: true,
    });
    const timer = setTimeout(() => deadline.abort(deadlineError), refreshTimeoutMs);
    const signal = AbortSignal.any([controller.signal, deadline.signal]);
    try {
      await this.#readCache(signal);
      signal.throwIfAborted();
      if (this.#cached && isFresh(this.#cached.data, day)) return this.#cached.snapshot;
      let data: MemberData;
      let snapshot: MemberSnapshot;
      try {
        data = await loadSources(day, signal);
        snapshot = new MemberSnapshot(data);
        // Synchronous parsing can finish before the overdue timer callback runs.
        if (performance.now() - startedAt >= refreshTimeoutMs) deadline.abort(deadlineError);
        signal.throwIfAborted();
      } catch (error) {
        signal.throwIfAborted();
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
    } catch (error) {
      controller.signal.throwIfAborted();
      controller.abort(error);
      logger.error(
        'Member source refresh failed.',
        error instanceof Error ? error : new Error(String(error)),
        requestContextService.createRequestContext({ operation: 'members-refresh' }),
      );
      if (error instanceof McpError && this.#cached) {
        const { data } = this.#cached;
        const snapshot = new MemberSnapshot(data, [
          'Member sources could not be refreshed. The last verified snapshot is in use.',
        ]);
        this.#cached = {
          data,
          snapshot,
          retryAfterMs: performance.now() + failedRefreshBackoffMs,
        };
        return snapshot;
      }
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }

  /** Reuse the day's snapshot and coalesce refreshes without coupling caller cancellation. */
  async snapshot(signal: AbortSignal): Promise<MemberSnapshot> {
    signal.throwIfAborted();
    const day = refreshDay(new Date());
    const cached = this.#cached;
    if (cached && isFresh(cached.data, day)) return cached.snapshot;
    if (cached?.retryAfterMs !== undefined && performance.now() < cached.retryAfterMs)
      return cached.snapshot;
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
