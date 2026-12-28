/**
 * @fileoverview Coalesced daily reads with independent stale copies for each source.
 * @module services/members/daily-snapshot
 */
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { McpError, serviceUnavailable } from '@cyanheads/mcp-ts-core/errors';
import { logger, requestContextService } from '@cyanheads/mcp-ts-core/utils';
import { z } from 'zod';
import { canberraDate } from '../canberra-date.js';

const failedRefreshBackoffMs = 60_000;

const sourceMessages = {
  members: {
    deadline: 'The member source refresh exceeded its deadline.',
    format: 'A parliamentary member source returned data in an unexpected format.',
    write: 'The member snapshot was refreshed but could not be written to the cache directory.',
    failure: 'Member source refresh failed.',
    stale: 'Member sources could not be refreshed.',
  },
  postcodes: {
    deadline: 'The postcode refresh exceeded its deadline.',
    format: 'The postcode map returned data in an unexpected format.',
    write: 'The postcode map was refreshed but could not be written to the cache directory.',
    failure: 'Postcode refresh failed.',
    stale: 'The postcode map could not be refreshed.',
  },
};

type Dated = { fetched_at: string; refresh_day: string };
type Source<Data, Snapshot> = {
  name: keyof typeof sourceMessages;
  path: string;
  timeoutMs: number;
  schema: z.ZodType<Data>;
  current: (data: Data) => boolean;
  load: (day: string, signal: AbortSignal) => Promise<Data>;
  project: (data: Data, notices: string[]) => Snapshot;
};

type Cached<Data, Snapshot> = { data: Data; snapshot: Snapshot; retryAfterMs?: number };
type Refresh<Snapshot> = {
  controller: AbortController;
  promise: Promise<Snapshot>;
  callers: number;
};

/** Share one active refresh per source, aborting it only when all callers leave. */
export class DailySnapshot<Data extends Dated, Snapshot> {
  readonly #source: Source<Data, Snapshot>;
  #cached: Cached<Data, Snapshot> | undefined;
  #refresh: Refresh<Snapshot> | undefined;

  constructor(source: Source<Data, Snapshot>) {
    this.#source = source;
  }

  #isFresh(data: Data, day: string) {
    return data.refresh_day >= day && this.#source.current(data);
  }

  async #readCache(signal: AbortSignal): Promise<void> {
    const { schema, path, project } = this.#source;
    try {
      const data = schema.parse(JSON.parse(await readFile(path, { encoding: 'utf8', signal })));
      if (!this.#cached || data.fetched_at > this.#cached.data.fetched_at) {
        this.#cached = { data, snapshot: project(data, []) };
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

  async #replaceCache(data: Data, signal: AbortSignal): Promise<void> {
    const { path } = this.#source;
    await mkdir(dirname(path), { recursive: true });
    const temporary = `${path}.${randomUUID()}.tmp`;
    try {
      await writeFile(temporary, JSON.stringify(data), { encoding: 'utf8', flag: 'wx', signal });
      signal.throwIfAborted();
      await rename(temporary, path);
    } catch (error) {
      try {
        await unlink(temporary);
      } catch (cleanup) {
        if (!(cleanup instanceof Error && 'code' in cleanup && cleanup.code === 'ENOENT')) {
          throw new AggregateError(
            [error, cleanup],
            'Snapshot cache replacement and cleanup failed',
          );
        }
      }
      throw error;
    }
  }

  async #load(day: string, controller: AbortController): Promise<Snapshot> {
    const { name, load, project, timeoutMs } = this.#source;
    const startedAt = performance.now();
    const deadline = new AbortController();
    const messages = sourceMessages[name];
    const deadlineError = serviceUnavailable(messages.deadline, {
      reason: 'upstream_unavailable',
      retryable: true,
    });
    const timer = setTimeout(() => deadline.abort(deadlineError), timeoutMs);
    const signal = AbortSignal.any([controller.signal, deadline.signal]);
    try {
      await this.#readCache(signal);
      signal.throwIfAborted();
      if (this.#cached && this.#isFresh(this.#cached.data, day)) return this.#cached.snapshot;
      let data: Data;
      let snapshot: Snapshot;
      try {
        data = await load(day, signal);
        snapshot = project(data, []);
      } catch (error) {
        signal.throwIfAborted();
        if (error instanceof McpError) throw error;
        throw serviceUnavailable(
          messages.format,
          { reason: 'upstream_format', retryable: false },
          { cause: error },
        );
      }
      // Synchronous parsing can finish before the overdue timer callback runs.
      if (performance.now() - startedAt >= timeoutMs) deadline.abort(deadlineError);
      signal.throwIfAborted();
      try {
        await this.#replaceCache(data, signal);
      } catch (error) {
        signal.throwIfAborted();
        if (!(error instanceof Error && 'code' in error)) throw error;
        snapshot = project(data, [messages.write]);
      }
      this.#cached = { data, snapshot };
      return snapshot;
    } catch (error) {
      controller.signal.throwIfAborted();
      controller.abort(error);
      if (!(error instanceof McpError)) throw error;
      logger.error(
        messages.failure,
        error,
        requestContextService.createRequestContext({ operation: `${name}-refresh` }),
      );
      if (!this.#cached) throw error;
      const { data } = this.#cached;
      const fetchedOn = canberraDate.format(Date.parse(data.fetched_at));
      const snapshot = project(data, [
        `${messages.stale} This result uses the copy fetched on ${fetchedOn}.`,
      ]);
      this.#cached = {
        data,
        snapshot,
        retryAfterMs: performance.now() + failedRefreshBackoffMs,
      };
      return snapshot;
    } finally {
      clearTimeout(timer);
    }
  }

  /** Read the current snapshot or the last usable copy with a dated notice. */
  async snapshot(signal: AbortSignal): Promise<Snapshot> {
    signal.throwIfAborted();
    // Refresh after the observed 03:00 UTC Handbook rollover.
    const shifted = new Date();
    shifted.setUTCHours(shifted.getUTCHours() - 3);
    const day = shifted.toISOString().slice(0, 10);
    const cached = this.#cached;
    if (cached && this.#isFresh(cached.data, day)) return cached.snapshot;
    if (cached?.retryAfterMs !== undefined && performance.now() < cached.retryAfterMs)
      return cached.snapshot;
    if (!this.#refresh || this.#refresh.controller.signal.aborted) {
      const controller = new AbortController();
      const refresh: Refresh<Snapshot> = {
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
