/** @fileoverview Run one consistent mirror read in a process the serving loop can terminate. */
import { internalError } from '@cyanheads/mcp-ts-core/errors';
import { z } from 'zod';
import type { MirrorPageQuery, MirrorPageReply } from './mirror-page.js';
import { createSittingStore } from './sitting-store.js';

const totalRow = z.object({ total: z.number() });

async function readPage(path: string, query: MirrorPageQuery | null): Promise<MirrorPageReply> {
  const store = createSittingStore(path);
  try {
    if (!(await store.readState()).completedAt) return { state: 'initializing' };
    if (!query) return { state: 'ready', rows: [], total: 0, unknown: 0 };

    const db = await store.raw();
    return db.transaction(() => {
      if (query.parties) {
        db.exec(`CREATE TEMP TABLE term_parties (
          term_id TEXT NOT NULL, starts TEXT NOT NULL, end_exclusive TEXT, party TEXT NOT NULL,
          PRIMARY KEY (term_id, starts)
        )`);
        db.prepare(`INSERT INTO temp.term_parties
          SELECT value->>0, value->>1, value->>2, value->>3 FROM json_each(?)`).run(
          JSON.stringify(query.parties),
        );
      }
      const [countSql, ...countParams] = query.count;
      const { total } = totalRow.parse(db.prepare(countSql).get(...countParams));
      const [pageSql, ...pageParams] = query.page;
      const rows = total <= query.offset ? [] : db.prepare(pageSql).all(...pageParams);
      const unknown = query.unknownVenue
        ? totalRow.parse(db.prepare(query.unknownVenue[0]).get(...query.unknownVenue.slice(1)))
            .total
        : 0;
      return { state: 'ready', rows, total, unknown };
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
  const query: MirrorPageQuery | null = JSON.parse(body);
  process.stdout.write(JSON.stringify(await readPage(path, query)));
} catch {
  process.stdout.write(JSON.stringify({ state: 'failed' } satisfies MirrorPageReply));
}
