/**
 * @fileoverview Build a live-only Desktop bundle from a fresh production install.
 * @module scripts/pack-mcpb
 */
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { cp, mkdir, mkdtemp, readFile, rename, rm, symlink } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';

const root = fileURLToPath(new URL('../', import.meta.url));
const dist = join(root, 'dist');

await mkdir(dist, { recursive: true });
const scratch = await mkdtemp(join(dist, '.mcpb-'));
try {
  const build = join(scratch, 'build');
  const stage = join(scratch, 'stage');
  await mkdir(join(build, 'scripts'), { recursive: true });
  await mkdir(stage);
  for (const path of [
    'package.json',
    'scripts/build.ts',
    'src',
    'tsconfig.json',
    'tsconfig.build.json',
  ]) {
    await cp(join(root, path), join(build, path), { recursive: true });
  }
  await symlink(join(root, 'node_modules'), join(build, 'node_modules'), 'dir');
  execFileSync(process.execPath, ['run', 'scripts/build.ts'], { cwd: build, stdio: 'inherit' });

  // Stage only the files the bundle and its production install need.
  for (const path of [
    '.mcpbignore',
    'LICENSE',
    'README.md',
    'bun.lock',
    'bunfig.toml',
    'manifest.json',
    'package.json',
    'server.json',
  ]) {
    await cp(join(root, path), join(stage, path));
  }
  await rename(join(build, 'dist'), join(stage, 'dist'));
  if (existsSync(join(root, 'skills'))) {
    await cp(join(root, 'skills'), join(stage, 'skills'), { recursive: true });
  }

  // The live server declares its runtime dependencies. Auto-installed framework peers
  // include Vitest. SQLite needs no native build here because .mcpbignore excludes it.
  execFileSync(
    process.execPath,
    ['install', '--production', '--omit=peer', '--frozen-lockfile', '--ignore-scripts'],
    { cwd: stage, stdio: 'inherit' },
  );
  const { name } = z
    .object({ name: z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/) })
    .parse(JSON.parse(await readFile(join(stage, 'manifest.json'), 'utf8')));
  const bundleName = `${name}.mcpb`;
  const packed = join(scratch, bundleName);
  execFileSync('npx', ['-y', '@anthropic-ai/mcpb', 'pack', stage, packed], {
    cwd: root,
    stdio: 'inherit',
  });
  execFileSync(process.execPath, ['run', 'scripts/clean-mcpb.ts', packed], {
    cwd: root,
    stdio: 'inherit',
  });
  await rename(packed, join(dist, bundleName));
} finally {
  await rm(scratch, { recursive: true, force: true });
}
