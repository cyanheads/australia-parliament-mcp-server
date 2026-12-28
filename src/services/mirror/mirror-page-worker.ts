/** @fileoverview Run one consistent mirror read in a process the serving loop can terminate. */
import { internalError } from '@cyanheads/mcp-ts-core/errors';
import { z } from 'zod';
import { DateSchema } from '../hansard/types.js';
import type { MirrorPageReply, MirrorReadQuery } from './mirror-page.js';
import { createSittingStore } from './sitting-store.js';
import { readSpeechSearch } from './speech-search-plan.js';

const totalRow = z.object({ total: z.number() });
const dateRow = z.object({ date: DateSchema }).optional();

async function readPage(path: string, query: MirrorReadQuery): Promise<MirrorPageReply> {
  const store = createSittingStore(path);
  try {
    if (!(await store.readState()).completedAt) return { state: 'initializing' };
    const db = await store.raw();
    return db.transaction(() => {
      // Failed imports have no URL. A failed refresh with a retained transcript still counts.
      const newest = db.prepare(
        'SELECT date FROM sittings WHERE house = ? AND url IS NOT NULL ORDER BY date DESC LIMIT 1',
      );
      const latestLoaded = {
        representatives: dateRow.parse(newest.get('representatives'))?.date ?? null,
        senate: dateRow.parse(newest.get('senate'))?.date ?? null,
      };
      if (query && 'allRows' in query) {
        const [sql, ...params] = query.allRows;
        const rows = db.prepare(sql).all(...params);
        return { state: 'ready', rows, total: rows.length, unknown: 0, latestLoaded };
      }
      if (!query) return { state: 'ready', rows: [], total: 0, unknown: 0, latestLoaded };

      if (query.parties) {
        db.exec(`CREATE TEMP TABLE term_parties (
          term_id TEXT NOT NULL, starts TEXT NOT NULL, end_exclusive TEXT, party TEXT,
          person TEXT NOT NULL, PRIMARY KEY (term_id, starts)
        )`);
        db.prepare(`INSERT INTO temp.term_parties
          SELECT value->>0, value->>1, value->>2, value->>3, value->>4 FROM json_each(?)`).run(
          JSON.stringify(query.parties),
        );
      }
      if (query.comparedDivisions) {
        // Reuse the same per-person comparisons for the count and the ordered page.
        const [sql, ...params] = query.comparedDivisions;
        db.prepare(`CREATE TEMP TABLE compared_divisions AS ${sql}`).run(...params);
      }
      const unknown = query.unknownVenue
        ? totalRow.parse(db.prepare(query.unknownVenue[0]).get(...query.unknownVenue.slice(1)))
            .total
        : 0;
      if ('textSearch' in query) {
        return {
          state: 'ready',
          ...readSpeechSearch(db, query.textSearch, query.offset),
          unknown,
          latestLoaded,
        };
      }
      const [countSql, ...countParams] = query.count;
      const { total } = totalRow.parse(db.prepare(countSql).get(...countParams));
      const [pageSql, ...pageParams] = query.page;
      const rows = total <= query.offset ? [] : db.prepare(pageSql).all(...pageParams);
      return { state: 'ready', rows, total, unknown, latestLoaded };
    });
  } catch (error) {
    const cause = error instanceof Error && error.cause ? error.cause : error;
    if (
      typeof cause === 'object' &&
      cause &&
      'code' in cause &&
      typeof cause.code === 'string' &&
      /^(?:SQLITE_BUSY|SQLITE_LOCKED)/u.test(cause.code)
    )
      return { state: 'busy' };
    throw error;
  } finally {
    await store.close();
  }
}

const path = process.argv[2];
if (!path) throw internalError('The Hansard read process requires a mirror path.');
process.stdin.setEncoding('utf8');
let body = '';
for await (const chunk of process.stdin) body += chunk;
try {
  // The serving process supplies the whole request over the private stdin pipe.
  const query: MirrorReadQuery = JSON.parse(body);
  process.stdout.write(JSON.stringify(await readPage(path, query)));
} catch {
  process.stdout.write(JSON.stringify({ state: 'failed' } satisfies MirrorPageReply));
}
