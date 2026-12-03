/** @fileoverview Backfill the exact-word index without blocking the serving process. */
import { setImmediate } from 'node:timers/promises';
import { advanceLiteralIndex } from './literal-index.js';
import { createSittingStore } from './sitting-store.js';

const path = process.argv[2];
if (!path) throw new Error('The literal index worker requires the Hansard mirror path.');
const store = createSittingStore(path);
let disconnected = false;
process.once('disconnect', () => {
  disconnected = true;
});
try {
  const db = await store.raw();
  while (!disconnected && !advanceLiteralIndex(db)) await setImmediate();
} finally {
  await store.close();
  if (process.connected) process.disconnect?.();
}
