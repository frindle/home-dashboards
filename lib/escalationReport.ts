// Wires the shared escalation reporter into ev-dashboard. lib/escalate.ts is a byte-identical copy of
// escalation-sdk/escalate.ts v1 (the owner's ~/bin/escalation-sdk); do not edit it here.
// Off unless ESCALATION_QUEUE_URL, ESCALATION_QUEUE_TOKEN and ESCALATION_REPO are all set. Sends the
// shape of a failure only (tag names, key names and types, digits as 0), never a value. Never throws.
import { reporterFromEnv, type Reporter } from './escalate.ts';

const reporters = new Map<string, Reporter | null>();

/** Fire and forget: count one code-shaped failure for `component`. Behaviour is unchanged when the env is unset. */
export function reportFailure(component: string, errorClass: 'selector' | 'parse' | 'schema' | 'logic', signal: string, shape: string, fields?: Record<string, string>): void {
  try {
    let r = reporters.get(component);
    if (r === undefined) { r = reporterFromEnv(component); reporters.set(component, r); }
    if (r) void r.note(errorClass, signal, shape, null, fields);
  } catch { /* never the caller's problem */ }
}

/** Timeouts, aborts and connection failures are the network, not the code: do not report those. */
export function isNetworkError(e: unknown): boolean {
  if (!(e instanceof Error)) return false;
  if (e.name === 'TimeoutError' || e.name === 'AbortError') return true;
  const code = String((e as { code?: unknown }).code ?? (e.cause as { code?: unknown } | undefined)?.code ?? '');
  return /^(ECONN|ENOTFOUND|EAI_|ETIMEDOUT|EHOSTUNREACH|ENETUNREACH|UND_ERR)/.test(code) || /fetch failed|network|socket/i.test(e.message);
}

/** The error's class name, for a code-shaped failure worth a report (a bug, not the network), else null. */
export function codeErrorName(e: unknown): string | null {
  if (!(e instanceof Error) || isNetworkError(e)) return null;
  return ['TypeError', 'SyntaxError', 'RangeError', 'ReferenceError'].includes(e.name) ? e.name : null;
}

/** For tests: forget the cached reporters so a changed environment is read again. */
export function resetReporters(): void { reporters.clear(); }
