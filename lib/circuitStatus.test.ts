import { test } from 'node:test';
import assert from 'node:assert/strict';
import { circuitStatus } from './circuitStatus.ts';

test('a car drawing current that reports charging reads as charging', () => {
  assert.deepEqual(circuitStatus(14, 0, true, true, true, false),
    { label: 'ONE CONNECTOR CHARGING — WITHIN CIRCUIT LIMIT', charging: true });
  assert.deepEqual(circuitStatus(14, 16, true, true, true, true),
    { label: 'BOTH CHARGING — WITHIN CIRCUIT LIMIT', charging: true });
});

test('phantom draw without the car charging, or a charging flag with no current, is not charging', () => {
  assert.equal(circuitStatus(1, 0, true, true, false, false).label, 'BOTH PLUGGED IN — NOT CHARGING');
  assert.equal(circuitStatus(0, 0, true, false, true, false).label, 'PLUGGED IN — NOT CHARGING');
  assert.equal(circuitStatus(0, 0, false, false, false, false).label, 'IDLE — NOTHING CHARGING');
});
