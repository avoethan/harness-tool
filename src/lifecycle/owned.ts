/**
 * Harness-owned entries in merged settings files, and replacing stale ones.
 *
 * A settings file (Claude `settings.json`, Devin `config.json`, Codex
 * `hooks.json`) gets the harness's hook entries and allow rules by a union
 * merge. The hook command and the `node "<cli.js>"` rules carry the absolute
 * path of the harness copy that rendered them. Installing again from another
 * copy (a second clone, a moved folder) would add a second set next to the
 * first, and the first set points at a folder that may be gone.
 *
 * The manifest records each union as a settings edit (`before` / `after`).
 * An array element present in `after` but not in `before` is one the harness
 * added. Before the next union, such an element is dropped when it names a
 * harness entry point (`dist/src/hook.js` or `dist/src/cli.js`) and the new
 * fragment does not carry it unchanged. Elements the manifest does not record
 * as harness-added (the user's own entries) are never touched.
 *
 * Retired rules: a rule an earlier version rendered and this one no longer
 * does (0.13 denied all of `harness jira`; 0.14 denies only its write
 * subcommands and allows the rest, and a deny beats an allow). Only the exact
 * spellings that version wrote are dropped, and only when the manifest records
 * them as harness-added. They stay whenever the user's own deny or ask rule
 * names the same command, in this file (checked here) or anywhere the
 * assessment found one (`userBacksRetired`, checked by the planner, which says
 * so on the plan target): dropping them could take away a rule the user wants.
 */
import type { Manifest, SafetyRule, SettingsEdit } from '../types';
import { samePath } from './manifest';

/** Same key spelling as apply's diffUnion (a segment with a dot is bracketed); kept here to avoid an import cycle. */
function joinKey(prefix: string, k: string): string {
  const seg = k.includes('.') || k.includes('[') ? `[${k}]` : k;
  return prefix ? `${prefix}.${seg}` : seg;
}

/** A harness entry point inside a hook command or an allow rule. */
export const HARNESS_ENTRY_RE = /dist[\\/]+src[\\/]+(?:hook|cli)\.js(?![\w.])/;

const J = (v: unknown): string => JSON.stringify(v);

/** The commands of the retired rules: 0.13 denied all of `harness jira`. */
const RETIRED_COMMANDS = new Set(['harness jira']);

/** The retired rules exactly as the earlier version wrote them (Claude, Devin), as JSON. */
export const RETIRED_HARNESS_RULES: ReadonlySet<string> = new Set(['Bash(harness jira)', 'Bash(harness jira *)', 'Exec(harness jira)'].map(J));

/**
 * The command a deny or ask rule names, in any spelling the user may write or
 * the assessment reports: `Bash(harness jira *)`, `Bash(harness jira:*)`,
 * `Exec(harness jira)`, Codex `harness jira (forbidden)`; null for another shape.
 */
export function ruleCommand(rule: string): string | null {
  const s = rule.replace(/\s+/g, ' ').trim();
  const m = /^(?:Bash|Exec) ?\((.*)\)$/.exec(s) ?? /^(.*) \((?:forbidden|prompt)\)$/.exec(s);
  if (!m) return null;
  return m[1].replace(/(?::\*| ?\*)$/, '').trim();
}

/** A rule (the user's or the harness's) that names a retired command. */
export function namesRetiredCommand(rule: string): boolean {
  const c = ruleCommand(rule);
  return c !== null && RETIRED_COMMANDS.has(c);
}

function isObj(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}

/** Collect, per dotted array key, the JSON of the elements `after` holds and `before` does not. */
function collectAdded(before: unknown, after: unknown, key: string, out: Map<string, Set<string>>): void {
  if (Array.isArray(after)) {
    const had = new Set(Array.isArray(before) ? before.map(J) : []);
    const set = out.get(key) ?? new Set<string>();
    for (const x of after) if (!had.has(J(x))) set.add(J(x));
    if (set.size) out.set(key, set);
    return;
  }
  if (isObj(after)) {
    for (const [k, v] of Object.entries(after)) collectAdded(isObj(before) ? before[k] : undefined, v, joinKey(key, k), out);
  }
}

/** The harness-added array elements of one settings file, keyed by dotted array path. */
export function ownedArrayElements(edits: SettingsEdit[], file: string): Map<string, Set<string>> {
  const out = new Map<string, Set<string>>();
  for (const e of edits) {
    if (!samePath(e.path, file)) continue;
    // the edit's key is the dotted path of the value it recorded
    collectAdded(e.before, e.after, e.key, out);
  }
  return out;
}

export interface PruneResult {
  base: Record<string, unknown>;
  /** Dotted array keys and how many stale harness elements were dropped there. */
  replaced: Array<{ key: string; count: number }>;
}

/** A rule in this file that names a retired command and that the manifest does not record as harness-added: the user's. */
function userRetiredRule(v: unknown, owned: Map<string, Set<string>>, key: string): boolean {
  if (Array.isArray(v)) return v.some((x) => typeof x === 'string' && namesRetiredCommand(x) && !owned.get(key)?.has(J(x)));
  if (isObj(v)) return Object.entries(v).some(([k, x]) => userRetiredRule(x, owned, joinKey(key, k)));
  return false;
}

function prune(base: Record<string, unknown>, fragment: Record<string, unknown>, owned: Map<string, Set<string>>, dropRetired: boolean, prefix: string): PruneResult {
  const out: Record<string, unknown> = { ...base };
  const replaced: PruneResult['replaced'] = [];
  for (const [k, fv] of Object.entries(fragment)) {
    const key = joinKey(prefix, k);
    const bv = out[k];
    if (Array.isArray(bv) && Array.isArray(fv)) {
      const mine = owned.get(key);
      if (!mine) continue;
      const incoming = new Set(fv.map(J));
      const kept = bv.filter((x) => {
        const s = J(x);
        return !(mine.has(s) && !incoming.has(s) && (HARNESS_ENTRY_RE.test(s) || (dropRetired && RETIRED_HARNESS_RULES.has(s))));
      });
      if (kept.length !== bv.length) {
        out[k] = kept;
        replaced.push({ key, count: bv.length - kept.length });
      }
    } else if (isObj(bv) && isObj(fv)) {
      const r = prune(bv, fv, owned, dropRetired, key);
      if (r.replaced.length) {
        out[k] = r.base;
        replaced.push(...r.replaced);
      }
    }
  }
  return { base: out, replaced };
}

/**
 * Drop stale harness-owned elements from the arrays the fragment is about to
 * union into. Returns a new object; `base` is not changed. `keepRetired`: the
 * planner found a rule of the user's that names a retired command, so the
 * retired rules stay (a rule of the user's in this file keeps them too).
 */
export function pruneStaleOwned(base: Record<string, unknown>, fragment: Record<string, unknown>, owned: Map<string, Set<string>>, keepRetired = false): PruneResult {
  return prune(base, fragment, owned, !keepRetired && !userRetiredRule(base, owned, ''), '');
}

/** The rule (a deny or ask rule the assessment found) is one the harness wrote: recorded as harness-added in its settings file, or in a rules file the harness writes whole. */
export function harnessWroteRule(r: SafetyRule, manifests: Array<Manifest | null | undefined>): boolean {
  const src = r.source.replace(/#.*$/, '');
  const json = J(r.text);
  for (const m of manifests) {
    if (!m) continue;
    for (const set of ownedArrayElements(m.settingsEdits, src).values()) if (set.has(json)) return true;
    if (!/\.jsonc?$/i.test(src) && m.files.some((f) => f.owner === 'generated' && f.afterSha !== '' && samePath(f.path, src))) return true;
  }
  return false;
}

/** A deny or ask rule of the user's (not one the harness wrote) names a retired command: the retired harness rules stay everywhere. */
export function userBacksRetired(rules: SafetyRule[], manifests: Array<Manifest | null | undefined>): boolean {
  return rules.some((r) => (r.kind === 'deny-rule' || r.kind === 'ask-rule') && namesRetiredCommand(r.text) && !harnessWroteRule(r, manifests));
}
