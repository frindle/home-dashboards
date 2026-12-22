// Run: TZ=America/Los_Angeles node --experimental-strip-types --test lib/configMode.test.ts
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, statSync, readFileSync, chmodSync, readdirSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { atomicWriteFileSync } from './config.ts';

test('atomicWriteFileSync with mode 0600: new file and pre-existing 0644 file end up 0600', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cfgmode-'));
  try {
    const p = join(dir, 'config.json');
    atomicWriteFileSync(p, '{"a":1}', 0o600);
    assert.equal(statSync(p).mode & 0o777, 0o600);
    writeFileSync(p, 'old');
    chmodSync(p, 0o644);
    atomicWriteFileSync(p, '{"a":2}', 0o600);
    assert.equal(statSync(p).mode & 0o777, 0o600);
    assert.equal(readFileSync(p, 'utf8'), '{"a":2}');
    assert.deepEqual(readdirSync(dir), ['config.json']);
  } finally {
    rmSync(dir, { recursive: true });
  }
});
