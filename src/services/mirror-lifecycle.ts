/** Mirror configuration, standalone commands and HTTP refresh worker lifecycle. */
import { spawn } from 'node:child_process';
import { mkdir } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { config } from '@cyanheads/mcp-ts-core/config';
import { configurationError, McpError } from '@cyanheads/mcp-ts-core/errors';
import { logger, requestContextService } from '@cyanheads/mcp-ts-core/utils';
import { createTask } from 'node-cron';
import { z } from 'zod';
import type { MirrorService } from './mirror/mirror-service.js';

/** Return the configured database path, or undefined for a live-only installation. */
export function mirrorPath() {
  const enabled = z.stringbool().safeParse(process.env.AUPARL_MIRROR_ENABLED ?? 'false');
  if (!enabled.success) throw configurationError('AUPARL_MIRROR_ENABLED must be a boolean.');
  if (!enabled.data) return;
  const path = process.env.AUPARL_MIRROR_PATH?.trim();
  if (!path)
    throw configurationError(
      'Set AUPARL_MIRROR_PATH to a writable SQLite file when enabling the mirror.',
    );
  return resolve(path);
}

/** Build missing exact-word postings in a child process and reap it at shutdown. */
export function startLiteralIndex(path: string) {
  const source = import.meta.url.endsWith('.ts');
  const entry = fileURLToPath(
    new URL(
      source ? './mirror/literal-index-worker.ts' : './mirror/literal-index-worker.js',
      import.meta.url,
    ),
  );
  const child = spawn(source && !process.versions.bun ? 'bun' : process.execPath, [entry, path], {
    stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
    timeout: 2 * 60 * 60 * 1000,
  });
  let stopping = false;
  const completion = new Promise<void>((resolve) => {
    let failure: Error | undefined;
    child.once('error', (error) => {
      failure = error;
    });
    child.once('close', (code, signal) => {
      if (!stopping && (failure || code !== 0)) {
        logger.error(
          'Exact-word index preparation stopped. Quoted and prefix searches use the local fallback until the next startup resumes indexing.',
          failure ?? new Error(`Index worker exited with ${code ?? signal}`),
          requestContextService.createRequestContext({ operation: 'literal-index' }),
        );
      }
      resolve();
    });
  });
  return () => {
    stopping = true;
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
    return completion;
  };
}

/** Run a resumable import, refresh, or integrity check in a separate process. */
export async function runMirrorCommand(mirror: MirrorService | undefined, args: string[]) {
  const [operation] = args;
  if (
    args.length !== 1 ||
    (operation !== 'init' && operation !== 'refresh' && operation !== 'verify')
  )
    throw configurationError('Use mirror init, mirror refresh, or mirror verify.');
  if (!mirror)
    throw configurationError(
      'Set AUPARL_MIRROR_ENABLED=true and AUPARL_MIRROR_PATH before running a mirror command.',
    );
  const controller = new AbortController();
  const stop = () => controller.abort();
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  try {
    await logger.initialize(config.logLevel, 'stdio');
    const path = mirrorPath();
    if (path) await mkdir(dirname(path), { recursive: true });
    const result =
      operation === 'verify'
        ? await mirror.verify()
        : await mirror.runSync({
            mode: operation,
            signal: controller.signal,
            onProgress: (progress) =>
              logger.info(
                'Imported parliamentary sittings',
                requestContextService.createRequestContext({
                  operation: 'mirror-import',
                  additionalContext: progress,
                }),
              ),
          });
    process.stdout.write(`${JSON.stringify(result)}\n`);
    if (operation === 'verify' && 'integrity' in result && (!result.integrity.ok || !result.ready))
      process.exitCode = 1;
  } catch (error) {
    if (!(error instanceof McpError) || error.data?.reason !== 'sync_locked') throw error;
    process.stderr.write('A mirror synchronization is already running.\n');
    process.exitCode = 75;
  } finally {
    process.off('SIGINT', stop);
    process.off('SIGTERM', stop);
    await mirror.close();
  }
}

/** Schedule one daily refresh after initialization and await worker termination on shutdown. */
export async function scheduleMirror(mirror: MirrorService) {
  const entry = fileURLToPath(new URL('../index.js', import.meta.url));
  let active: ReturnType<typeof spawn> | undefined;
  let completion: Promise<void> | undefined;
  let stopping = false;

  async function refresh() {
    if (!(await mirror.ready()) || stopping) return;
    const child = spawn(process.execPath, [entry, 'mirror', 'refresh'], {
      stdio: ['ignore', 'ignore', 'inherit'],
    });
    active = child;
    await new Promise<void>((done, reject) => {
      let failure: Error | undefined;
      child.on('error', (error) => {
        failure ??= error;
      });
      child.once('close', (code, signal) => {
        if (failure) reject(failure);
        else if (stopping || code === 0 || code === 75) done();
        else reject(new Error(`Hansard refresh exited with ${code ?? signal}.`));
      });
    });
  }

  const task = createTask(
    '15 3 * * *',
    () => {
      if (stopping || completion) return;
      completion = refresh()
        .catch((error: unknown) => {
          logger.error(
            'Hansard refresh failed.',
            error instanceof Error ? error : new Error(String(error)),
            requestContextService.createRequestContext({ operation: 'hansard-daily-refresh' }),
          );
        })
        .finally(() => {
          active = undefined;
          completion = undefined;
        });
      return completion;
    },
    { name: 'hansard-daily-refresh', timezone: 'UTC', noOverlap: true },
  );
  await task.start();

  let shutdown: Promise<void> | undefined;
  return () => {
    shutdown ??= (async () => {
      stopping = true;
      await task.destroy();
      const child = active;
      child?.kill('SIGTERM');
      const timer = child && setTimeout(() => child.kill('SIGKILL'), 5_000);
      try {
        await completion;
      } finally {
        clearTimeout(timer);
      }
    })();
    return shutdown;
  };
}
