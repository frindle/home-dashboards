// Run: TZ=America/Los_Angeles node --experimental-strip-types --test lib/calendarInbox.test.ts
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import PostalMime from 'postal-mime';
import { calendarInboxTick, fromAnswer, handlePing, mailText, newState, onPing, trustedSender, type State } from './calendarInbox.ts';

const NOW = new Date(2026, 11, 29, 9, 0).getTime();
const ME = 'me@example.com';
const AUTH = 'mx.cloudflare.net; dkim=pass header.d=example.com header.s=s1 header.b=ab; spf=pass (mx.cloudflare.net: domain designates 192.0.2.1) smtp.mailfrom=me@example.com; dmarc=pass header.from=example.com policy.dmarc=quarantine';
const mime = (body: string, o: { from?: string; auth?: string; top?: string; type?: string } = {}) => [
  o.top ?? 'Received: from mail.example.com (192.0.2.1)\r\n by cloudflare-email.net (cloudflare) id abc; Tue, 29 Dec 2026 17:00:00 +0000',
  `Authentication-Results: ${o.auth ?? AUTH}`,
  `From: Me <${o.from ?? ME}>`, 'Subject: Fwd: Dentist', 'Message-ID: <1@example.com>', 'MIME-Version: 1.0',
  `Content-Type: ${o.type ?? 'text/plain; charset=utf-8'}`, '', body].join('\r\n');
const parse = (raw: string) => PostalMime.parse(raw);
const TEXT = 'Your visit with Dr. Lee is on\nTuesday, January 5 at 3:00 PM.\n12 Main St, Suite 4';
const ANSWER = { events: [{ title: 'Dentist; Dr. Lee', start: '2027-01-05T15:00', end: null, tz: null, location: '12 Main St, Suite 4', quote: 'Tuesday, January 5 at 3:00 PM' }] };

const ENV = {
  CAL_INBOX_URL: 'https://inbox.example.com', CAL_INBOX_TOKEN: 't', CAL_INBOX_SENDERS: `other@example.org, ${ME}`,
  ESCALATION_QUEUE_URL: 'http://queue.example.com', QUEUE_PROMPT_TOKEN: 'q',
  PERSONAL_CAL_URL: 'https://nc.example.com/dav/personal/?export', PERSONAL_CAL_USER: 'u', PERSONAL_CAL_PASSWORD: 'p',
};

function world(raw: string, o: { job?: { status: string; result?: unknown }; put?: number; queue?: number } = {}) {
  const w = { box: new Map([['m:1', raw]]), puts: [] as { url: string; body: string }[], pushes: [] as string[], lists: 0, asked: [] as string[], now: NOW, put: o.put ?? 201, queue: o.queue ?? 202 };
  const s: State = newState();
  let rev = 1;
  const f = async (input: unknown, init: RequestInit = {}) => {
    const u = new URL(String(input)), path = decodeURIComponent(u.pathname);
    if (u.host === 'inbox.example.com') {
      if (path === '/messages') {
        if (u.searchParams.get('rev') === String(rev)) return Response.json({ unchanged: true, rev: String(rev) });
        w.lists++;
        return Response.json({ messages: [...w.box.keys()].map((id) => ({ id })), rev: String(rev) });
      }
      const id = path.slice('/messages/'.length);
      if (init.method === 'DELETE') { w.box.delete(id); rev++; return new Response(null, { status: 204 }); }
      return w.box.has(id) ? new Response(w.box.get(id)) : new Response(null, { status: 404 });
    }
    if (u.host === 'queue.example.com') {
      if (w.queue >= 400) return new Response(null, { status: w.queue });
      if (init.method === 'POST') { w.asked.push(String(init.body)); return Response.json({ id: 'j1', status: 'pending' }, { status: 202 }); }
      return Response.json(o.job ?? { status: 'done', result: ANSWER });
    }
    w.puts.push({ url: u.href, body: String(init.body) });
    return new Response(null, { status: w.put });
  };
  const tick = () => calendarInboxTick({ env: ENV, fetch: f as typeof fetch, now: () => w.now, push: async (t, m) => { w.pushes.push(`${t}|${m}`); }, log: () => {} }, s);
  return { w, s, tick };
}

test('a forwarded email becomes one event, and the notice carries no title', async () => {
  const { w, tick } = world(mime(TEXT));
  await tick();
  assert.equal(w.puts.length, 0);
  assert.match(w.asked[0], /Today is Tuesday, December 29, 2026/);
  await tick(); await tick();
  assert.equal(w.puts.length, 1);
  assert.match(w.puts[0].url, /^https:\/\/nc\.example\.com\/dav\/personal\/mail-[0-9a-f]{32}\.ics$/);
  assert.ok(w.puts[0].body.includes(String.raw`SUMMARY:Dentist\; Dr. Lee`) && w.puts[0].body.includes(String.raw`LOCATION:12 Main St\, Suite 4`));
  assert.match(w.puts[0].body, /DTSTART:20270105T230000Z\r\nDTEND:20270106T000000Z\r\n/);
  assert.deepEqual(w.pushes, ['Added to your calendar|Tue, Jan 5, 3:00 PM']);
  assert.equal(w.box.size, 0);
});

test('an invite file is read without the model', async () => {
  const ics = 'BEGIN:VCALENDAR\r\nBEGIN:VEVENT\r\nUID:a1\r\nDTSTART;VALUE=DATE:20270110\r\nDTEND;VALUE=DATE:20270112\r\nSUMMARY:Trip\\, north\r\nEND:VEVENT\r\nEND:VCALENDAR';
  const { w, tick } = world(mime(ics, { type: 'text/calendar; method=REQUEST; charset=utf-8' }));
  await tick();
  assert.equal(w.asked.length, 0);
  assert.match(w.puts[0].body, /DTSTART;VALUE=DATE:20270110\r\nDTEND;VALUE=DATE:20270112\r\nSUMMARY:Trip\\, north/);
});

test('only the listed senders, proven by our own mail server, may add events', async () => {
  const ok = async (raw: string) => trustedSender(await parse(raw), [ME]);
  assert.equal(await ok(mime(TEXT)), true);
  assert.equal(await ok(mime(TEXT, { from: 'you@example.com' })), false);
  assert.equal(await ok(mime(TEXT, { auth: AUTH.replace('dmarc=pass', 'dmarc=fail') })), false);
  assert.equal(await ok(mime(TEXT, { auth: AUTH.replace('header.from=example.com', 'header.from=evil.example') })), false);
  assert.equal(await ok(mime(TEXT, { auth: 'evil.example; dmarc=pass header.from=example.com' })), false);
  assert.equal(await ok(mime(TEXT, { auth: 'mx.cloudflare.net; dmarc=fail (x" ; dmarc=pass header.from=example.com' })), false);
  assert.equal(await ok(mime(TEXT, { top: 'X-First: 1' })), false);
  assert.equal(await ok(mime(TEXT, { top: 'Received: by cloudflare-email.net; x\r\nAuthentication-Results: mx.cloudflare.net; dmarc=fail header.from=example.com' })), false);
  const { w, tick } = world(mime(TEXT, { from: 'x@evil.example' }));
  await tick();
  assert.equal(w.asked.length + w.puts.length, 0);
  assert.equal(w.box.size, 0);
});

test('an outage or a calendar refusal keeps the email; a bad answer gives up after three tries', async () => {
  const q = world(mime(TEXT), { queue: 503 });
  for (let i = 0; i < 9; i++) await q.tick();
  assert.equal(q.w.box.size, 1);
  assert.equal(q.w.lists, 1);                       // unchanged inbox: no second list
  q.w.queue = 202;
  await q.tick(); await q.tick();
  assert.equal(q.w.puts.length, 1);

  const c = world(mime(TEXT), { put: 403 });
  await c.tick(); await c.tick(); await c.tick();
  assert.equal(c.w.puts.length, 1);                 // held for 15 minutes after the refusal
  assert.equal(c.w.box.size, 1);
  assert.match(c.w.pushes[0], /error 403/);
  c.w.put = 201; c.w.now += 16 * 60_000;
  await c.tick(); await c.tick();
  assert.equal(c.w.box.size, 0);
  assert.match(c.w.pushes[1], /^Added to your calendar/);

  const b = world(mime(TEXT), { job: { status: 'done', result: 'not json' } });
  for (let i = 0; i < 8; i++) await b.tick();
  assert.equal(b.w.asked.length, 3);
  assert.equal(b.w.box.size, 0);
  assert.match(b.w.pushes[0], /could not be read/);
});

test('answers not backed by the email, malformed or out of range are left out', () => {
  const one = (o: object) => fromAnswer({ events: [{ ...ANSWER.events[0], ...o }] }, TEXT, 'id', NOW);
  assert.equal(one({}).events.length, 1);
  assert.equal(one({ quote: 'on Tuesday January 5, at 3:00 pm' }).events.length, 1);   // spacing, case and punctuation may differ
  for (const bad of [{ quote: 'Friday, March 3' }, { quote: '' }, { title: '' }, { start: '2027-02-30' }, { start: 'Jan 5' }, { start: '2026-11-05T15:00' }, { start: '2031-01-05' }, { tz: 'Mars/Base' }]) {
    assert.deepEqual(one(bad), { events: [], skipped: 1 }, JSON.stringify(bad));
  }
  assert.deepEqual([one({ start: '2027-01-05', end: '2027-01-07' }).events[0]].map((e) => [e.start, e.end]), [['2027-01-05', '2027-01-08']]);
  assert.equal(one({ tz: 'America/New_York' }).events[0].start, Date.UTC(2027, 0, 5, 20, 0));
  assert.equal(one({ quote: 'Tuesday, January 5', start: '2027-01-06T15:00', end: null }).events.length, 0);   // the 6th is a Wednesday
  const bold = (quote: string) => fromAnswer({ events: [{ ...ANSWER.events[0], quote }] }, '>> See you >> Tuesday, January 5>> th>>  @ 3 PM.', 'id', NOW).events.length;
  assert.equal(bold('Tuesday, January 5th @ 3 PM'), 1);   // bold text in a quoted email splits the 5 from its "th"
  assert.equal(bold('Tuesday, January 15th @ 3 PM'), 0);
  assert.throws(() => fromAnswer({}, TEXT, 'id', NOW));
});

test('an HTML-only email is read as words', async () => {
  const raw = mime('<html><head><style>p{color:red}</style></head><body><p>Table for 2&nbsp;at <b>7:30&#32;PM</b></p><script>var a="<p>no</p>"</script><div>Jan 9</div></body></html>', { type: 'text/html; charset=utf-8' });
  assert.equal(mailText(await parse(raw)), 'Table for 2 at 7:30 PM\nJan 9');
});

test('a ping lists again at once, and only with the hash of the pull token', async () => {
  const { w, s, tick } = world(mime(TEXT), { queue: 503 });
  await tick(); await tick();
  assert.equal(w.lists, 1);
  const post = (bearer: string) => new Request('http://x/ping', { method: 'POST', headers: { authorization: `Bearer ${bearer}` } });
  const good = createHash('sha256').update('t').digest('hex');
  let runs = 0;
  assert.equal(handlePing(post(good), 't').status, 404);   // the job has not started
  onPing(s, () => { runs++; });
  assert.equal(handlePing(post(good), '').status, 404);    // not set up
  for (const bad of ['', 't', `${good}0`]) assert.equal(handlePing(post(bad), 't').status, 401);
  assert.deepEqual([runs, s.rev !== ''], [0, true]);
  assert.equal(handlePing(post(good), 't').status, 204);
  assert.equal(runs, 1);
  await tick(); await tick();
  assert.equal(w.lists, 3);                         // in full while the list can still be the old one
  w.now = s.relistUntil;
  await tick(); await tick();
  assert.equal(w.lists, 4);                         // then the marker is trusted again
});
