/** @fileoverview Bounded and cancellable subprocess runner for blocking mirror searches. */
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { internalError, serviceUnavailable, timeout } from '@cyanheads/mcp-ts-core/errors';
import { type MirrorReadQuery, mirrorPageReply } from './mirror-page.js';

const readSlots = 2;
const waitSlots = 8;
const waitLimitMs = 10_000;
const readDeadlineMs = 30_000;
const source = import.meta.url.endsWith('.ts');
const entry = fileURLToPath(
  new URL(source ? './mirror-page-worker.ts' : './mirror-page-worker.js', import.meta.url),
);

function run(path: string, query: MirrorReadQuery, signal: AbortSignal): Promise<string> {
  const input = JSON.stringify(query);
  return new Promise((resolve, reject) => {
    const child = spawn(source && !process.versions.bun ? 'bun' : process.execPath, [entry, path], {
      stdio: ['pipe', 'pipe', 'ignore'],
    });
    // A signal handler in the child cannot run while the SQLite driver is executing native code.
    const stop = () => child.kill('SIGKILL');
    signal.addEventListener('abort', stop, { once: true });
    let failure: Error | undefined;
    child.on('error', (error) => {
      failure ??= error;
    });
    child.stdin.on('error', (error) => {
      failure ??= error;
    });
    child.stdout.on('error', (error) => {
      failure ??= error;
    });
    child.stdout.setEncoding('utf8');
    let output = '';
    child.stdout.on('data', (chunk: string) => {
      output += chunk;
    });
    child.once('close', (code) => {
      signal.removeEventListener('abort', stop);
      if (signal.aborted) reject(signal.reason);
      else if (failure || code !== 0)
        reject(internalError('The Hansard read process failed.', undefined, { cause: failure }));
      else resolve(output);
    });
    child.stdin.end(input);
  });
}

function busy() {
  return serviceUnavailable('The Hansard mirror is busy.', {
    reason: 'mirror_busy',
    retryable: true,
  });
}

function timedOut() {
  return timeout('The Hansard search timed out.', {
    reason: 'mirror_timeout',
    retryable: true,
  });
}

/** Share the read limit across mirror searches and member activity batches. */
export function createMirrorReadProcess(path: string) {
  const closing = new AbortController();
  const active = new Set<Promise<string>>();
  const waiting = new Set<{ expiresAt: number; wake: () => void }>();

  // A child may close before an overdue timer fires. Check elapsed time before handing off.
  function drain() {
    for (const waiter of waiting) {
      if (active.size >= readSlots && performance.now() < waiter.expiresAt) break;
      waiter.wake();
    }
  }

  async function execute(query: MirrorReadQuery, signal: AbortSignal, deadlineAt: number) {
    const deadline = new AbortController();
    const timer = setTimeout(() => deadline.abort(timedOut()), deadlineAt - performance.now());
    const running = AbortSignal.any([signal, deadline.signal]);
    const request = run(path, query, running);
    active.add(request);
    try {
      const result = mirrorPageReply.parse(JSON.parse(await request));
      running.throwIfAborted();
      if (performance.now() >= deadlineAt) throw timedOut();
      switch (result.state) {
        case 'ready':
          return result;
        case 'initializing':
          throw serviceUnavailable('The Hansard mirror is still initializing.', {
            reason: 'mirror_initializing',
          });
        case 'busy':
          throw busy();
        case 'failed':
          throw internalError('The Hansard mirror could not read the requested page.');
      }
    } finally {
      clearTimeout(timer);
      active.delete(request);
      drain();
    }
  }

  return {
    async read(query: MirrorReadQuery, caller?: AbortSignal) {
      caller?.throwIfAborted();
      closing.signal.throwIfAborted();
      const now = performance.now();
      const deadlineAt = now + readDeadlineMs;
      const signal = caller ? AbortSignal.any([caller, closing.signal]) : closing.signal;
      if (active.size < readSlots) return execute(query, signal, deadlineAt);
      drain();
      if (waiting.size >= waitSlots) throw busy();

      const pending = Promise.withResolvers<Awaited<ReturnType<typeof execute>>>();
      const waiter = { expiresAt: now + waitLimitMs, wake };
      const timer = setTimeout(() => finish(true), waitLimitMs);
      function wake() {
        finish(performance.now() >= waiter.expiresAt);
      }
      function finish(expired: boolean) {
        waiting.delete(waiter);
        clearTimeout(timer);
        signal.removeEventListener('abort', wake);
        if (signal.aborted) pending.reject(signal.reason);
        else if (expired) pending.reject(busy());
        else pending.resolve(execute(query, signal, deadlineAt));
      }
      signal.addEventListener('abort', wake, { once: true });
      waiting.add(waiter);
      return await pending.promise;
    },
    async close() {
      closing.abort();
      await Promise.allSettled(active);
    },
  };
}

export type MirrorReadProcess = ReturnType<typeof createMirrorReadProcess>;
