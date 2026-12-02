/** @fileoverview Bounded and cancellable subprocess runner for blocking mirror searches. */
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { internalError, serviceUnavailable, timeout } from '@cyanheads/mcp-ts-core/errors';
import { type MirrorPageQuery, mirrorPageReply } from './mirror-page.js';

const readSlots = 2;
const readDeadlineMs = 30_000;
const source = import.meta.url.endsWith('.ts');
const entry = fileURLToPath(
  new URL(source ? './mirror-page-worker.ts' : './mirror-page-worker.js', import.meta.url),
);

function run(path: string, query: MirrorPageQuery | null, signal: AbortSignal): Promise<string> {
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

/** Admit only a bounded number of reads across both search tools. */
export function createMirrorReadProcess(path: string) {
  const closing = new AbortController();
  const active = new Set<Promise<string>>();
  return {
    async read(query: MirrorPageQuery | null, caller?: AbortSignal) {
      caller?.throwIfAborted();
      closing.signal.throwIfAborted();
      if (active.size >= readSlots) throw busy();

      const deadline = new AbortController();
      const timer = setTimeout(
        () =>
          deadline.abort(
            timeout('The Hansard search timed out.', {
              reason: 'mirror_timeout',
              retryable: true,
            }),
          ),
        readDeadlineMs,
      );
      const signal = AbortSignal.any(
        caller ? [caller, closing.signal, deadline.signal] : [closing.signal, deadline.signal],
      );
      const request = run(path, query, signal);
      active.add(request);
      try {
        const result = mirrorPageReply.parse(JSON.parse(await request));
        signal.throwIfAborted();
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
      }
    },
    async close() {
      closing.abort();
      await Promise.allSettled(active);
    },
  };
}

export type MirrorReadProcess = ReturnType<typeof createMirrorReadProcess>;
