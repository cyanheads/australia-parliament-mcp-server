/**
 * @fileoverview Mirror admission, cancellation and deadlines with controlled subprocesses.
 * @module tests/mirror/mirror-read-process.test
 */
import { ChildProcess, spawn } from 'node:child_process';
import { PassThrough } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createMirrorReadProcess } from '@/services/mirror/mirror-read-process.js';

vi.mock('node:child_process', { spy: true });

function worker() {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const child = Object.defineProperties(new ChildProcess(), {
    stdin: { value: stdin },
    stdout: { value: stdout },
  });
  const kill = vi.spyOn(child, 'kill').mockImplementation(() => {
    child.emit('close', null, 'SIGKILL');
    return true;
  });
  function complete() {
    stdout.end(
      '{"state":"ready","rows":[],"total":0,"unknown":0,"latestLoaded":{"representatives":null,"senate":null}}',
    );
    child.emit('close', 0, null);
  }
  return { child, stdin, complete, kill };
}

const busy = { data: { reason: 'mirror_busy', retryable: true } };
const timeout = { data: { reason: 'mirror_timeout', retryable: true } };

describe('shared mirror reader', () => {
  const workers: ReturnType<typeof worker>[] = [];
  let reader: ReturnType<typeof createMirrorReadProcess>;
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    reader = createMirrorReadProcess('unused');
    workers.length = 0;
    vi.mocked(spawn).mockImplementation(() => {
      const next = worker();
      workers.push(next);
      return next.child;
    });
  });
  afterEach(async () => {
    await reader.close();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it('replaces a cancelled waiter immediately and admits mixed queries in FIFO order', async () => {
    const cancel = new AbortController();
    const first = reader.read(null);
    const second = reader.read(null);
    const activity = reader.read({ allRows: ['activity'] });
    const cancelled = reader.read(null, cancel.signal);
    const searches = Array.from({ length: 6 }, (_, offset) =>
      reader.read({ offset, count: ['count'], page: ['page'] }),
    );
    await expect(reader.read(null)).rejects.toMatchObject(busy);
    cancel.abort();
    const last = reader.read({ allRows: ['replacement'] });
    await expect(cancelled).rejects.toBe(cancel.signal.reason);
    await expect(reader.read(null, cancel.signal)).rejects.toBe(cancel.signal.reason);
    expect(workers).toHaveLength(2);
    for (const [i, pending] of [second, activity, ...searches, last].entries()) {
      expect(workers).toHaveLength(i + 2);
      const next = workers[i + 1];
      if (!next) throw new Error('Missing admitted worker');
      const query = JSON.parse(next.stdin.read().toString());
      if (i === 0) expect(query).toBeNull();
      else if (i === 1) expect(query).toEqual({ allRows: ['activity'] });
      else if (i === 8) expect(query).toEqual({ allRows: ['replacement'] });
      else expect(query.offset).toBe(i - 2);
      next.complete();
      await pending;
    }
    workers[0]?.complete();
    await first;
    expect(workers).toHaveLength(10);
  });

  it('charges queue time to the running deadline and releases timed-out slots', async () => {
    const first = reader.read(null);
    const second = reader.read(null);
    const queued = reader.read(null);
    vi.advanceTimersByTime(9000);
    workers[0]?.complete();
    await first;
    workers[1]?.complete();
    await second;
    vi.advanceTimersByTime(20_999);
    expect(workers[2]?.kill).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    await expect(queued).rejects.toMatchObject(timeout);
    expect(workers[2]?.kill).toHaveBeenCalledWith('SIGKILL');
    const recovered = [reader.read(null), reader.read(null)];
    expect(workers).toHaveLength(5);
    workers[3]?.complete();
    workers[4]?.complete();
    await Promise.all(recovered);
  });

  it('checks elapsed time even when child close beats an overdue timer', async () => {
    const first = reader.read(null);
    const second = reader.read(null);
    const expired = reader.read(null);
    const clock = vi.spyOn(performance, 'now').mockReturnValue(10_001);
    workers[0]?.complete();
    await first;
    await expect(expired).rejects.toMatchObject(busy);
    expect(workers).toHaveLength(2);
    clock.mockReturnValue(30_001);
    workers[1]?.complete();
    await expect(second).rejects.toMatchObject(timeout);
  });

  it('closes both readers and every waiter without admitting more work', async () => {
    const work = Array.from({ length: 10 }, () => reader.read(null));
    const results = Promise.allSettled(work);
    await reader.close();
    expect(workers).toHaveLength(2);
    for (const { kill } of workers) expect(kill).toHaveBeenCalledWith('SIGKILL');
    for (const result of await results)
      expect(result).toMatchObject({ status: 'rejected', reason: { name: 'AbortError' } });
    await expect(reader.read(null)).rejects.toMatchObject({ name: 'AbortError' });
    expect(vi.getTimerCount()).toBe(0);
  });
});
