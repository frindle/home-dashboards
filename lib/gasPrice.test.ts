// Run: TZ=America/Los_Angeles node --experimental-strip-types --test lib/gasPrice.test.ts
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { fetchGasPriceUsdPerGallon } from './gasPrice.ts';

test('a refused refresh keeps the saved price and is not asked again for an hour', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'gas-'));
  process.env.KEYS_DIR = dir;
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-12-28T12:00:00Z') });
  t.mock.method(console, 'error', () => {});
  const ask = t.mock.method(globalThis, 'fetch', async () => new Response('Access Denied', { status: 403 }));
  try {
    writeFileSync(join(dir, 'config.json'), JSON.stringify({ eia: { apiKey: 'test' } }));
    writeFileSync(join(dir, 'gas-price.json'), JSON.stringify({ usdPerGallon: 3.5, period: '2026-12-14', fetchedAt: 0 }));
    const saved = { usdPerGallon: 3.5, period: '2026-12-14' };
    assert.deepEqual(await fetchGasPriceUsdPerGallon(), saved);
    assert.deepEqual(await fetchGasPriceUsdPerGallon(), saved);
    assert.equal(ask.mock.callCount(), 1);
    t.mock.timers.tick(60 * 60 * 1000);
    await fetchGasPriceUsdPerGallon();
    assert.equal(ask.mock.callCount(), 2);
  } finally {
    delete process.env.KEYS_DIR;
    rmSync(dir, { recursive: true, maxRetries: 3 });
  }
});
