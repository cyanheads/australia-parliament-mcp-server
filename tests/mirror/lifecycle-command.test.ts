/** @fileoverview Tests for Hansard refresh scheduling and standalone mirror commands. */
import { ChildProcess, execFile, spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { logger } from '@cyanheads/mcp-ts-core/utils';
import { afterEach, expect, it, vi } from 'vitest';
import { initMirrorService } from '@/services/mirror/mirror-service.js';
import { createSittingStore, serializeSitting } from '@/services/mirror/sitting-store.js';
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

it('prints per-index FTS5 drift JSON on stdout and exits 1 in mirror verify, then passes after rebuild', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'auparl-verify-drift-'));
  const path = join(directory, 'hansard.sqlite');
  const run = promisify(execFile);
  const store = createSittingStore(path);
  try {
    const db = await store.raw();
    db.prepare(
      `INSERT INTO sittings (id, house, date, url, proof, venue_known, document)
       VALUES ('representatives/2025-08-01', 'representatives', '2025-08-01', 'https://www.aph.gov.au/hansard/example', 0, 1, ?)`,
    ).run(
      serializeSitting({
        house: 'representatives',
        date: '2025-08-01',
        url: 'https://www.aph.gov.au/hansard/example',
        proof: false,
        venue_known: true,
        headings: [],
        bills: [{ id: 'r100', title: 'Housing Bill', url: null }],
        speeches: [
          {
            id: 'representatives/2025-08-01.1.1',
            ordinal: 1,
            venue: 'chamber',
            major_heading: 'Housing Debate',
            minor_heading: null,
            time: '10:00',
            speaker_name: 'Ms McKay',
            speaker_kind: 'member',
            term_id: 'uk.org.publicwhip/member/20001',
            talk_type: 'speech',
            word_count: 3,
            bills: [{ id: 'r100', title: 'Housing Bill', url: null }],
            markdown: 'Housing debate.',
            text: 'Housing debate.',
            spans: [{ text_start: 0, text_end: 15, markdown_start: 0, markdown_end: 15 }],
            final_paragraph: 'Housing debate.',
          },
        ],
        divisions: [
          {
            id: 'representatives/2025-08-01.1.2',
            ordinal: 2,
            venue: 'chamber',
            number: 1,
            time: '10:05',
            major_heading: 'Housing Debate',
            minor_heading: null,
            bills: [{ id: 'r100', title: 'Housing Bill', url: null }],
            aye_count: 1,
            no_count: 0,
            teller_aye_count: 0,
            teller_no_count: 0,
            pair_count: 0,
            ayes: [],
            noes: [],
            pairs: [],
            preceding_speech_id: null,
            preceding_question: null,
          },
        ],
      }),
    );
    await store.writeState({ status: 'complete', completedAt: '2025-08-01T00:00:00Z' });
    // Desync divisions_heading_fts and bills_title_fts by shifting rowids without triggers.
    db.exec(`
      DROP TRIGGER divisions_heading_insert;
      DROP TRIGGER divisions_heading_delete;
      DROP TRIGGER bills_title_insert;
      DROP TRIGGER bills_title_delete;
      UPDATE divisions SET rowid = rowid + 100;
      UPDATE bills SET rowid = rowid + 100;
    `);
    await store.close();

    let caught: { code?: number; stdout?: string; stderr?: string } | undefined;
    try {
      await run('bun', ['--no-env-file', 'src/index.ts', 'mirror', 'verify'], {
        env: { ...process.env, AUPARL_MIRROR_ENABLED: 'true', AUPARL_MIRROR_PATH: path },
        timeout: 10_000,
      });
    } catch (error) {
      caught = error as { code?: number; stdout?: string; stderr?: string };
    }
    expect(caught?.code).toBe(1);
    const parsed = JSON.parse(caught?.stdout ?? '{}') as {
      fts?: boolean;
      integrity?: { ok?: boolean; results?: string[] };
    };
    expect(parsed.fts).toBe(false);
    expect(parsed.integrity?.ok).toBe(false);
    expect(parsed.integrity?.results).toEqual(
      expect.arrayContaining([
        expect.stringMatching(
          /divisions_heading_fts integrity-check: .*INSERT INTO divisions_heading_fts\(divisions_heading_fts\) VALUES \('rebuild'\)/u,
        ),
        expect.stringMatching(
          /bills_title_fts integrity-check: .*INSERT INTO bills_title_fts\(bills_title_fts\) VALUES \('rebuild'\)/u,
        ),
      ]),
    );
    expect(caught?.stderr ?? '').not.toContain('SQLITE_CORRUPT_VTAB');

    // Rebuild both drifted FTS5 tables and confirm CLI mirror verify exits 0.
    const repairStore = createSittingStore(path);
    try {
      const repairDb = await repairStore.raw();
      repairDb.exec(`
        INSERT INTO divisions_heading_fts(divisions_heading_fts) VALUES ('rebuild');
        INSERT INTO bills_title_fts(bills_title_fts) VALUES ('rebuild');
      `);
    } finally {
      await repairStore.close();
    }
    const ok = await run('bun', ['--no-env-file', 'src/index.ts', 'mirror', 'verify'], {
      env: { ...process.env, AUPARL_MIRROR_ENABLED: 'true', AUPARL_MIRROR_PATH: path },
      timeout: 10_000,
    });
    expect(JSON.parse(ok.stdout)).toMatchObject({
      ready: true,
      fts: true,
      integrity: { ok: true, results: ['integrity_check: ok'] },
    });
  } finally {
    await store.close();
    await rm(directory, { recursive: true, force: true });
  }
});
