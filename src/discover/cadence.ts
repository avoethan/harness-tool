/**
 * The re-discovery cadence (D12): after `standards.rediscoverEvery` tickets
 * (default 1: after every ticket) passed the gate since the last discovery, the end-of-ticket
 * cycle (and `harness status`) asks for `harness discover --judgment`, the
 * agent answers its bundle and imports it; the ledger keeps the provenance.
 *
 * Counted from the instrumentation log (names, ids and counts only): the
 * last discovery is the newest `discover.run` that carried no judgment
 * bundle and wrote the ledger (a plain run, the install's, an import), else
 * the ledger's own date; a ticket is a distinct `<repo>/<task>` with a
 * `gate.verdict` PASS after it. A `--judgment` run newer than that is a
 * bundle waiting for its answer: the line names it instead of asking again,
 * until it is imported (or 14 days old). The ledger is workspace-wide, so
 * the cadence is too.
 */
import * as path from 'node:path';
import type { HarnessConfig, InstrumentationEvent } from '../types';
import { DEFAULT_STANDARDS } from '../types';
import { loadConfig } from '../lib/config';
import { readJsonOr } from '../lib/fsx';
import { ledgerPath } from '../lib/paths';
import { foreignLedgerRoot, personalRepoOf } from '../lib/repos';
import { readEvents } from '../report/collect';
import { bundleDir, isImported, KINDS } from '../judgment';

/** A discovery bundle older than this no longer holds the cadence back. */
const WAITING_DAYS = 14;

export interface RediscoveryStatus {
  due: boolean;
  reason: 'no-ledger' | 'count' | 'not-due';
  /** Distinct tickets that passed the gate after the last discovery. */
  ticketsSince: number;
  /** config.standards.rediscoverEvery, else the default. */
  every: number;
  /** When the last discovery ran, if known. */
  lastDiscoverAt: string | null;
  workspaceRoot: string | null;
  /** True when `every` is the default (the setting is not in the config). */
  defaultEvery?: boolean;
  /** A `--judgment` bundle newer than the last discovery that waits for its answer. */
  waiting?: string;
}

/** `standards.rediscoverEvery` when it is a whole number of at least 1, else the default. */
function everyOf(cfg: HarnessConfig | null): { every: number; isDefault: boolean } {
  const v = cfg?.standards?.rediscoverEvery;
  return Number.isInteger(v) && (v as number) >= 1 ? { every: v as number, isDefault: false } : { every: DEFAULT_STANDARDS.rediscoverEvery, isDefault: true };
}

/** The discovery runs the counter restarts from: they wrote the ledger and left no bundle waiting. */
function restarts(e: InstrumentationEvent): boolean {
  return e.event === 'discover.run' && !e.ids?.judgment && e.ids?.write !== 'report-only';
}

/**
 * The root the next discovery runs at: the configured workspace, or the
 * personal repository the ledger is built for (a 0.13 personal install kept
 * an earlier config's root; `discover` accepts that repository's root).
 */
function ledgerRootFor(cfg: HarnessConfig | null, ledgerRoot: unknown): string | null {
  if (!cfg?.workspaceRoot) return null;
  if (typeof ledgerRoot !== 'string' || !foreignLedgerRoot(ledgerRoot, cfg)) return cfg.workspaceRoot;
  return foreignLedgerRoot(ledgerRoot, cfg, () => personalRepoOf(ledgerRoot)) ? cfg.workspaceRoot : ledgerRoot;
}

export function rediscoveryStatus(o: { now?: Date; config?: HarnessConfig | null; events?: InstrumentationEvent[] } = {}): RediscoveryStatus {
  const cfg = o.config === undefined ? loadConfig() : o.config;
  const { every, isDefault } = everyOf(cfg);
  const ledger = readJsonOr<{ generatedAt?: unknown; workspaceRoot?: unknown } | null>(ledgerPath(), null);
  const base = { every, defaultEvery: isDefault, workspaceRoot: ledgerRootFor(cfg, ledger?.workspaceRoot) };
  if (!cfg) return { ...base, due: false, reason: 'not-due', ticketsSince: 0, lastDiscoverAt: null };
  if (!ledger) return { ...base, due: true, reason: 'no-ledger', ticketsSince: 0, lastDiscoverAt: null };
  const events = o.events ?? readEvents().events;
  let last: string | null = null;
  for (const e of events) if (restarts(e) && (!last || e.ts > last)) last = e.ts;
  last ??= typeof ledger.generatedAt === 'string' ? ledger.generatedAt : null;
  const tickets = new Set<string>();
  for (const e of events) if (e.event === 'gate.verdict' && e.ids?.verdict === 'PASS' && (!last || e.ts > last) && e.repo && e.task) tickets.add(`${e.repo}/${e.task}`);
  const status: RediscoveryStatus = { ...base, due: tickets.size >= every, reason: tickets.size >= every ? 'count' : 'not-due', ticketsSince: tickets.size, lastDiscoverAt: last };
  const now = (o.now ?? new Date()).getTime();
  const pending = events.filter((e) => e.event === 'discover.run' && typeof e.ids?.judgment === 'string' && (!last || e.ts > last) && now - Date.parse(e.ts) <= WAITING_DAYS * 86_400_000).sort((a, b) => (a.ts < b.ts ? 1 : -1));
  for (const e of pending) {
    const id = e.ids!.judgment;
    if (!KINDS.discover.idRe.test(id) || isImported(id)) continue;
    status.waiting = id;
    break;
  }
  return status;
}

/** The line `harness status` and the cycle print, or null when nothing is due. */
export function rediscoveryLine(s: RediscoveryStatus): string | null {
  const ws = s.workspaceRoot ? JSON.stringify(s.workspaceRoot) : '"<workspace>"';
  if (s.waiting) {
    return `discovery bundle ${s.waiting} waits for its answer: follow ${path.join(bundleDir(s.waiting), 'prompt.md')}, then harness judgment submit ${s.waiting} --from <file> and harness discover --import-judgment ${s.waiting} --root ${ws}`;
  }
  if (!s.due) return null;
  const run = `Run: harness discover --judgment --root ${ws}, answer its prompt.md, harness judgment submit <id> --from <file>, then harness discover --import-judgment <id> --root ${ws}`;
  if (s.reason === 'no-ledger') return `rediscovery due: no standards ledger yet. ${run}`;
  const since = s.lastDiscoverAt ? s.lastDiscoverAt.slice(0, 10) : 'never';
  return `rediscovery due: ${s.ticketsSince} ticket(s) passed the gate since the last discovery (${since}; every ${s.every}${s.defaultEvery ? ', default' : ''}). ${run}`;
}
