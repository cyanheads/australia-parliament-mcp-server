/**
 * @fileoverview Verify the packaged MCPB archive after running the bundle script.
 * @module tests/packaging/verify-mcpb
 * @example node tests/packaging/verify-mcpb.ts
 */
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { z } from 'zod';

assert.equal(process.versions.bun, undefined, 'Run this check with Node');

const bundle = resolve(process.argv[2] ?? 'dist/australia-parliament-mcp-server.mcpb');
const entries = execFileSync('unzip', ['-Z1', bundle], {
  encoding: 'utf8',
  maxBuffer: 16 * 1024 * 1024,
})
  .trimEnd()
  .split('\n');

const forbidden = entries.filter((entry) =>
  /(?:^|\/)node_modules\/(?:@biomejs\/|@rolldown\/|@typescript\/|@vitest\/|better-sqlite3\/|fast-check\/|rolldown\/|typescript\/|vite\/|vitest\/)|\.node$/.test(
    entry,
  ),
);
assert.deepEqual(
  forbidden.slice(0, 10),
  [],
  `Found ${forbidden.length} development or native entries`,
);
const rootEntries = [...new Set(entries.map((entry) => entry.replace(/\/.*/, '')))];
assert.deepEqual(
  rootEntries.filter(
    (entry) =>
      ![
        '.mcpbignore',
        'LICENSE',
        'README.md',
        'dist',
        'manifest.json',
        'node_modules',
        'package.json',
        'server.json',
        'skills',
      ].includes(entry),
  ),
  [],
);

const extracted = await mkdtemp(resolve(tmpdir(), 'auparl-mcpb-test-'));
try {
  execFileSync('unzip', ['-q', bundle, '-d', extracted]);
  const manifestSchema = z.object({
    server: z.object({
      mcp_config: z.object({
        command: z.literal('node'),
        args: z.array(z.string()).nonempty(),
        env: z.record(z.string(), z.string()),
      }),
    }),
  });
  const {
    server: { mcp_config: config },
  } = manifestSchema.parse(JSON.parse(await readFile(resolve(extracted, 'manifest.json'), 'utf8')));
  assert.equal(config.env.AUPARL_MIRROR_ENABLED, 'false');
  const child = spawn(
    process.execPath,
    config.args.map((arg) => arg.replace(`\${__dirname}`, extracted)),
    {
      cwd: extracted,
      env: { PATH: process.env.PATH, ...config.env },
      signal: AbortSignal.timeout(10_000),
    },
  );
  const exited = new Promise<void>((done) => child.once('close', () => done()));
  let failure: Error | undefined;
  child.on('error', (error) => {
    failure = error;
  });
  child.stderr.pipe(process.stderr);
  const lines = createInterface({ input: child.stdout });
  const messages = lines[Symbol.asyncIterator]();
  const send = (method: string, params?: unknown, id?: number) =>
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method, params, id })}\n`);
  const resultFor = async (id: number) => {
    const message = await messages.next();
    if (failure) throw failure;
    assert.ok(!message.done, `MCPB exited before replying to request ${id}`);
    const response = JSON.parse(message.value);
    assert.equal(response.id, id);
    return response.result;
  };
  try {
    send(
      'initialize',
      {
        protocolVersion: '2025-11-25',
        capabilities: {},
        clientInfo: { name: 'verify-mcpb', version: '1.0.0' },
      },
      1,
    );
    const initialized = await resultFor(1);
    assert.equal(initialized.serverInfo.name, 'australia-parliament-mcp-server');
    send('notifications/initialized');
    send('tools/call', { name: 'auparl_list_reference', arguments: { topic: 'houses' } }, 2);
    const result = await resultFor(2);
    assert.ok(!result.isError);
    assert.deepEqual(
      result.structuredContent.data.entries.map(({ value }: { value: string }) => value),
      ['representatives', 'senate'],
    );
    assert.match(result.content[0].text, /representatives/);
    assert.match(result.content[0].text, /senate/);
  } finally {
    lines.close();
    child.kill();
    await exited;
  }
} finally {
  await rm(extracted, { recursive: true });
}

console.log(`Verified live-only MCPB under Node (${(await stat(bundle)).size} bytes).`);
