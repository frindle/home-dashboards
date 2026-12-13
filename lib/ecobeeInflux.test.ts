import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ecobeeLine } from './ecobeeInflux.ts';

test('ecobee line: numbers, cooling flag, mode and equipment strings', () => {
  const body = { state: 'cool', attributes: { current_temperature: 78.5, temperature: 77, current_humidity: 31, hvac_action: 'cooling', equipment_running: 'compCool1,fan' } };
  assert.equal(ecobeeLine('climate.upstairs', body, 1000),
    'ecobee,entity=upstairs temp=78.5,setpoint=77,humidity=31,cooling=1,heating=0,mode="cool",equipment="compCool1,fan" 1000');
});

test('ecobee line: heat_cool range, idle, escaping; nothing when unavailable', () => {
  const body = { state: 'heat_cool', attributes: { current_temperature: 70, temperature: null, target_temp_low: 68, target_temp_high: 76, hvac_action: 'idle' } };
  assert.equal(ecobeeLine('climate.my room', body, 5),
    'ecobee,entity=my_room temp=70,setpoint_low=68,setpoint_high=76,cooling=0,heating=0,mode="heat_cool" 5');
  assert.equal(ecobeeLine('climate.upstairs', { state: 'unavailable', attributes: {} }, 5), null);
  assert.match(ecobeeLine('climate.x', { state: 'a"b', attributes: { current_temperature: 1 } }, 5)!, /mode="a\\"b"/);
});
