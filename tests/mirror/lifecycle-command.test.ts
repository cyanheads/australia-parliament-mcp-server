/** @fileoverview Tests for Hansard refresh scheduling and standalone mirror commands. */
import { ChildProcess, execFile, spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { logger } from '@cyanheads/mcp-ts-core/utils';
import { afterEach, expect, it, vi } from 'vitest';
import { initMirrorService } from '@/services/mirror/mirror-service.js';
import { scheduleMirror } from '@/services/mirror-lifecycle.js';

vi.mock('node:child_process', { spy: true });

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

it.each(['America/Los_Angeles', 'Asia/Tokyo'])('refreshes at 03:15 UTC under %s', async (zone) => {
  vi.stubEnv('TZ', zone);
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-06-17T03:14:58Z'));
  expect(Intl.DateTimeFormat().resolvedOptions().timeZone).toBe(zone);
  const mirror = initMirrorService(':memory:');
  vi.spyOn(mirror, 'ready').mockResolvedValue(true);
  const spawnWorker = vi.mocked(spawn).mockImplementationOnce(() => {
    throw new Error('test worker could not start');
  });
  const errorLog = vi.spyOn(logger, 'error');
  const stop = await scheduleMirror(mirror);
  try {
    await vi.advanceTimersByTimeAsync(1999);
    expect(spawnWorker).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(2);
    expect(spawnWorker).toHaveBeenCalledTimes(1);
    expect(errorLog).toHaveBeenCalledWith(
      expect.stringContaining('failed'),
      expect.objectContaining({ message: 'test worker could not start' }),
      expect.anything(),
    );
  } finally {
    await stop();
  }
});

it('serializes refreshes and waits for the worker to close after shutdown', async () => {
  vi.stubEnv('TZ', 'UTC');
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-06-17T03:14:59Z'));
  const mirror = initMirrorService(':memory:');
  vi.spyOn(mirror, 'ready').mockResolvedValue(true);
  const child = new ChildProcess();
  const kill = vi.spyOn(child, 'kill').mockReturnValue(true);
  // Fake only the child-process boundary. The scheduler and shutdown timers are real code.
  const spawnWorker = vi.mocked(spawn).mockReturnValue(child);
  const stop = await scheduleMirror(mirror);
  try {
    await vi.advanceTimersByTimeAsync(1001);
    expect(spawnWorker).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(24 * 60 * 60 * 1000);
    expect(spawnWorker).toHaveBeenCalledTimes(1);

    const closed = vi.fn();
    const shutdown = stop().then(closed);
    await vi.advanceTimersByTimeAsync(0);
    expect(kill).toHaveBeenNthCalledWith(1, 'SIGTERM');
    await vi.advanceTimersByTimeAsync(5000);
    expect(kill).toHaveBeenNthCalledWith(2, 'SIGKILL');
    child.emit('exit', null, 'SIGKILL');
    await vi.advanceTimersByTimeAsync(0);
    expect(closed).not.toHaveBeenCalled();
    child.emit('close', null, 'SIGKILL');
    await shutdown;
    expect(closed).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(24 * 60 * 60 * 1000);
    expect(spawnWorker).toHaveBeenCalledTimes(1);
  } finally {
    child.emit('exit', 0, null);
    child.emit('close', 0, null);
    await stop();
  }
});

it('reports CLI usage, disabled state and an uninitialized mirror', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'auparl-command-'));
  const path = join(directory, 'nested', 'hansard.sqlite');
  const run = promisify(execFile);
  const command = (enabled: boolean, ...args: string[]) =>
    run('bun', ['--no-env-file', 'src/index.ts', 'mirror', ...args], {
      env: { ...process.env, AUPARL_MIRROR_ENABLED: String(enabled), AUPARL_MIRROR_PATH: path },
      timeout: 5000,
    });
  try {
    await expect(command(false, 'invalid')).rejects.toMatchObject({
      code: 1,
      stderr: expect.stringContaining('Use mirror init, mirror refresh, or mirror verify.'),
    });
    await expect(command(false, 'verify')).rejects.toMatchObject({
      code: 1,
      stderr: expect.stringContaining('Set AUPARL_MIRROR_ENABLED=true and AUPARL_MIRROR_PATH'),
    });
    await expect(command(true, 'verify')).rejects.toMatchObject({
      code: 1,
      stdout: expect.stringMatching(/"ready":false.*"integrity":\{"ok":true.*"fts":true/u),
    });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
