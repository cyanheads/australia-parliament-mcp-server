/** Lifecycle and query entry points for the persistent Hansard mirror. */
import { statfs } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { configurationError, serviceUnavailable } from '@cyanheads/mcp-ts-core/errors';
import { defineMirror, type MirrorRunOptions } from '@cyanheads/mcp-ts-core/mirror';
import { z } from 'zod';
import { DateSchema, HouseSchema, SittingDaySchema, type SittingKey } from '../hansard/types.js';
import type { MemberSnapshot } from '../members/member-snapshot.js';
import type { MemberHistory } from '../members/member-types.js';
import { literalIndexReady } from './literal-index.js';
import { memberActivity } from './member-activity.js';
import { createMirrorReadProcess } from './mirror-read-process.js';
import {
  type SearchDivisionsInput,
  type SearchSpeechesInput,
  searchDivisions,
  searchSpeeches,
  unknownVenueDays,
} from './mirror-reader.js';
import { createSittingStore } from './sitting-store.js';
import { syncSittings } from './sync-sittings.js';

const minimumInitialFreeGiB = 12;
const syncDeadlineMs = 2 * 60 * 60 * 1000;
const sqliteBoolean = z.union([z.literal(0), z.literal(1)]).transform((value) => value === 1);
const failureRows = z.array(
  z.object({
    house: HouseSchema,
    date: DateSchema,
    reason: z.string(),
    loaded: sqliteBoolean,
    venue_known: sqliteBoolean.nullable(),
  }),
);
const latestRows = z.array(
  z.object({ house: HouseSchema, attempted: DateSchema, loaded: DateSchema.nullable() }),
);
const documentRow = z.object({ document: z.string().nullable() }).optional();

function createMirrorService(path: string) {
  const store = createSittingStore(path);
  const reader = createMirrorReadProcess(path);
  const mirror = defineMirror({
    name: 'hansard',
    store,
    sync: (context) => syncSittings(store, context),
  });

  async function status() {
    const db = await mirror.raw();
    const lifecycle = await mirror.status();
    return db.transaction(() => {
      const latest_loaded = {
        representatives: null as string | null,
        senate: null as string | null,
      };
      const latest_attempted = { ...latest_loaded };
      const dates = latestRows.parse(
        db
          .prepare(`
        SELECT house, max(date) AS attempted, max(CASE WHEN url IS NOT NULL THEN date END) AS loaded
        FROM sittings GROUP BY house
      `)
          .all(),
      );
      for (const { house, loaded, attempted } of dates) {
        latest_loaded[house] = loaded;
        latest_attempted[house] = attempted;
      }
      const failed_days = failureRows.parse(
        db
          .prepare(`
        SELECT house, date, failure AS reason, document IS NOT NULL AS loaded,
          CASE WHEN house = 'representatives' AND document IS NOT NULL THEN venue_known END AS venue_known
        FROM sittings WHERE failure IS NOT NULL ORDER BY house, date
      `)
          .all(),
      );
      return {
        ...lifecycle,
        latest_loaded,
        latest_attempted,
        unknown_venue_days: unknownVenueDays(db),
        failed_days,
      };
    });
  }

  return {
    status,
    /** Run a paced harvest under the framework's cross-process lease. */
    async runSync(options: MirrorRunOptions) {
      options.signal?.throwIfAborted();
      const syncState = await store.readState();
      if (options.mode === 'refresh' && !syncState.completedAt) {
        throw serviceUnavailable('Complete the first mirror init before running refresh.', {
          reason: 'mirror_initializing',
        });
      }
      if (options.mode === 'init' && syncState.status === 'pending') {
        const disk = await statfs(dirname(resolve(path)));
        if (disk.bavail * disk.bsize < minimumInitialFreeGiB * 1024 ** 3) {
          throw configurationError(
            `The initial Hansard import requires ${minimumInitialFreeGiB} GiB of free disk space for the corpus, search index and WAL.`,
            {
              reason: 'mirror_insufficient_disk',
            },
          );
        }
      }
      const deadline = AbortSignal.timeout(syncDeadlineMs);
      const signal = options.signal ? AbortSignal.any([options.signal, deadline]) : deadline;
      return mirror.runSync({ ...options, signal });
    },
    /** Report corpus coverage and verify SQLite and its external-content FTS index. */
    async verify() {
      const integrity = await store.integrityCheck();
      const db = await mirror.raw();
      const lifecycle = await status();
      if (!integrity.ok) return { ...lifecycle, integrity, fts: false };
      const tables = [
        'speeches_fts',
        'speeches_heading_fts',
        'divisions_heading_fts',
        'bills_title_fts',
        ...(literalIndexReady(db) ? ['speeches_literal_fts'] : []),
      ];
      const results = [...integrity.results];
      let fts = true;
      // FTS5 checks both its own structure and its agreement with the content tables.
      for (const table of tables) {
        try {
          db.prepare(`INSERT INTO ${table}(${table}, rank) VALUES ('integrity-check', 1)`).run();
        } catch (err) {
          if (err instanceof Error && 'code' in err && err.code === 'SQLITE_CORRUPT_VTAB') {
            fts = false;
            results.push(
              `${table} integrity-check: ${err.message} (repair with: INSERT INTO ${table}(${table}) VALUES ('rebuild'))`,
            );
            continue;
          }
          throw err;
        }
      }
      return { ...lifecycle, integrity: fts ? integrity : { ok: false, results }, fts };
    },
    /** Read any committed day, including days already imported during init. */
    async lookup({ house, date }: SittingKey) {
      const db = await mirror.raw();
      const row = documentRow.parse(
        db.prepare('SELECT document FROM sittings WHERE id = ?').get(`${house}/${date}`),
      );
      return row?.document ? SittingDaySchema.parse(JSON.parse(row.document)) : undefined;
    },
    searchSpeeches: (input: SearchSpeechesInput, members: MemberSnapshot, signal?: AbortSignal) =>
      searchSpeeches(reader, input, members, signal),
    searchDivisions: (input: SearchDivisionsInput, members: MemberSnapshot, signal?: AbortSignal) =>
      searchDivisions(reader, input, members, signal),
    memberActivity: (members: MemberHistory[], signal?: AbortSignal) =>
      memberActivity(reader, members, signal),
    ready: () => mirror.ready(),
    async close() {
      await reader.close();
      await mirror.close();
    },
  };
}

/** Local Hansard corpus access for server requests and lifecycle commands. */
export type MirrorService = ReturnType<typeof createMirrorService>;
let service: MirrorService | undefined;

/** Configure the lazy SQLite mirror in this process. */
export function initMirrorService(path: string): MirrorService {
  service = createMirrorService(path);
  return service;
}

/** The mirror is absent when disabled for the current installation. */
export function getMirrorService(): MirrorService | undefined {
  return service;
}
