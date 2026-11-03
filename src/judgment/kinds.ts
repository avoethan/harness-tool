/**
 * The judgment kinds (D4): which pass wrote a bundle, the shape of its id,
 * the result key that binds an answer to its bundle, whether a result that
 * was already imported may be replaced, and the import command that follows
 * `harness judgment submit <id>`. A new kind is added here and nowhere else;
 * `harness judgment submit` and `list` read this table.
 */

export type JudgmentKind = 'discover' | 'assess' | 'learn' | 'review' | 'retro' | 'jira-epic' | 'jira-project' | 'area';

export interface KindSpec {
  /** The ids this kind mints (and the only ids its import accepts). */
  idRe: RegExp;
  /** Id prefix for `mintId`; null when the kind mints a bare hex id (assess). */
  prefix: string | null;
  /** The top-level key of a result that names its bundle id, if the kind has one. */
  bindingKey: 'bundleId' | 'bundle' | null;
  /** The result must carry the binding key (otherwise it is checked only when present). */
  bindingRequired: boolean;
  /** A result may be replaced after it was imported (discovery re-counts imported results, so it may not). */
  replaceable: boolean;
  /** The command the agent runs after the submit. */
  importCommand(id: string, workspace?: string): string;
}

export const KINDS: Record<JudgmentKind, KindSpec> = {
  discover: { idRe: /^[\w-]{1,64}$/, prefix: 'j', bindingKey: null, bindingRequired: false, replaceable: false, importCommand: (id, ws) => `harness discover --import-judgment ${id} --root ${ws ? JSON.stringify(ws) : '<workspace>'}` },
  assess: { idRe: /^[a-f0-9]{12}$/, prefix: null, bindingKey: 'bundleId', bindingRequired: true, replaceable: true, importCommand: (id) => `harness assess --import-judgment ${id}` },
  learn: { idRe: /^lj\d{8}-[0-9a-f]{6}$/, prefix: 'lj', bindingKey: 'bundle', bindingRequired: false, replaceable: true, importCommand: (id) => `harness learn --import-judgment ${id}` },
  review: { idRe: /^rv\d{8}-[0-9a-f]{6}$/, prefix: 'rv', bindingKey: 'bundle', bindingRequired: true, replaceable: true, importCommand: (id) => `harness learn --import-judgment ${id}` },
  retro: { idRe: /^rt\d{8}-[0-9a-f]{6}$/, prefix: 'rt', bindingKey: 'bundle', bindingRequired: true, replaceable: true, importCommand: (id) => `harness learn --import-judgment ${id}` },
  'jira-epic': { idRe: /^je\d{8}-[0-9a-f]{6}$/, prefix: 'je', bindingKey: 'bundleId', bindingRequired: true, replaceable: true, importCommand: (id) => `harness jira import-understanding ${id}` },
  'jira-project': { idRe: /^jp\d{8}-[0-9a-f]{6}$/, prefix: 'jp', bindingKey: 'bundleId', bindingRequired: true, replaceable: true, importCommand: (id) => `harness jira import-understanding ${id}` },
  area: { idRe: /^ua\d{8}-[0-9a-f]{6}$/, prefix: 'ua', bindingKey: 'bundleId', bindingRequired: true, replaceable: true, importCommand: (id) => `harness understand import ${id}` },
};

export const JUDGMENT_KINDS = Object.keys(KINDS) as JudgmentKind[];

export function isJudgmentKind(v: unknown): v is JudgmentKind {
  return typeof v === 'string' && Object.prototype.hasOwnProperty.call(KINDS, v);
}
