import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
test('pinned UCP acceptance corpus matches', () => {
  const out = execFileSync(process.execPath, [fileURLToPath(new URL('../acceptance/run.mjs', import.meta.url))], { encoding: 'utf8' });
  assert.match(out, /(\d+)\/\1 match/);
});
