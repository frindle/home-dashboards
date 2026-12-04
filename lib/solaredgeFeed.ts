// Parses the SolarEdge monitoring playbackData body (a JS object literal, not strict JSON). Split out of
// lib/solaredge-web.ts so it runs on its own in tests. A shape the code does not expect is reported
// (keys and types only, never a value) and the error is rethrown unchanged.
import { shapeJson, shapeText } from './escalate.ts';
import { codeErrorName, reportFailure } from './escalationReport.ts';

const FEED_WORDS = new Set(['timeunit', 'fielddata', 'fielddataarray', 'reportersdata', 'key', 'value']);

export function parseEnergyBody(body: string): { acPowerW: number; dailyKwh: number } {
  let parsed: unknown = null;
  try {
    // Response body is a JS object literal, not strict JSON — same quoting
    // fixup the upstream python client uses.
    const text = body
      .replace(/'/g, '"')
      .replace(/timeUnit:/g, '"timeUnit":')
      .replace(/fieldData:/g, '"fieldData":')
      .replace(/fieldDataArray:/g, '"fieldDataArray":')
      .replace(/reportersData:/g, '"reportersData":')
      .replace(/key:/g, '"key":')
      .replace(/value:/g, '"value":');
    const data = JSON.parse(text) as {
      reportersData: Record<string, Record<string, Array<{ key: number; value: string }>>>;
    };
    parsed = data;

    // Keys are chronologically ordered 15-min bucket timestamps; each value is
    // a per-module Wh reading for that bucket. Sum modules per bucket, sum
    // buckets for the day, use the last bucket as the current-power estimate.
    const bucketsWh = Object.values(data.reportersData).map(
      d => Object.values(d).flat().reduce((sum, e) => sum + Number(e.value), 0),
    );
    const dailyWh = bucketsWh.reduce((sum, wh) => sum + wh, 0);
    const lastWh = bucketsWh[bucketsWh.length - 1] ?? 0;
    return { acPowerW: Math.round(lastWh * 4), dailyKwh: dailyWh / 1000 }; // Wh in a 15-min bucket → avg W
  } catch (e) {
    const name = codeErrorName(e);
    if (name) {
      reportFailure('solaredge-feed', parsed === null ? 'parse' : 'schema', parsed === null ? 'playback-not-json' : 'playback-unexpected-shape',
        parsed === null ? shapeText(body, FEED_WORDS) : shapeJson(parsed), { error: name });
    }
    throw e;
  }
}
