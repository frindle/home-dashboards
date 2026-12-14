import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const { parseSyncResponse } = createRequire(import.meta.url)('../server/telemetry-watchdog.js');

test('a 200 reply gives the synced and limit flags', () => {
  assert.deepEqual(parseSyncResponse(200, '{"response":{"synced":true,"limit_reached":false}}'), { synced: true, limitReached: false });
  assert.deepEqual(parseSyncResponse(200, '{"response":{"synced":false,"limit_reached":true}}'), { synced: false, limitReached: true });
});

test('a failed check is unknown, not "down"', () => {
  assert.equal(parseSyncResponse(500, '{"response":{"synced":false}}'), null);
  assert.equal(parseSyncResponse(408, '{"error":"vehicle unavailable"}'), null);
  assert.equal(parseSyncResponse(200, '{"error":"timeout"}'), null);
  assert.equal(parseSyncResponse(200, '<html>bad gateway</html>'), null);
});
