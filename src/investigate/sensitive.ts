/**
 * Changed files a person should look at themselves in a peer review: the
 * classes where a wrong change is costly and a second pair of eyes is cheap.
 * `harness investigate start --pr` lists them, and the report check requires
 * a line for each under "## Needs your eyes".
 *
 * A file is in a class by its path, or by a small set of words in the lines
 * the pull request adds. The list is short on purpose and errs toward
 * listing: a file named here costs the reviewer one line, a file missed
 * costs a review that looked safe. (The write-up's own "Sensitive files
 * changed" line, src/intake/writeup.ts, is one path pattern without classes;
 * this list covers its migration, schema, auth, security and permission
 * words and adds the content words.)
 *
 *   security              path: security, secret, crypto, cert, tls, ssl, cors, csrf, sanitiz, firewall, .github/workflows
 *                         added lines: eval(, exec(, child_process, innerHTML, dangerouslySetInnerHTML, rejectUnauthorized, verify=False
 *   privacy               path: privacy, gdpr, consent, pii, personal-data
 *                         added lines: email, phone, birth date, ssn, passport, address (as a field or column name)
 *   authentication        path: auth, login, logout, session, password, passwd, token, oauth, saml, sso, jwt, permission, role, acl, rbac
 *                         added lines: password, jwt, bearer, setCookie / set-cookie, isAdmin, hasRole, authorize
 *   billing               path: billing, payment, invoice, pricing, checkout, subscription, refund, charge, tax
 *                         added lines: amount, price, currency, refund, invoice (as a field or column name)
 *   data and migrations   path: migration(s), migrate, schema, .sql, seed, backfill, flyway, liquibase, alembic, prisma
 *                         added lines: ALTER TABLE, DROP TABLE|COLUMN, CREATE TABLE|INDEX, TRUNCATE, DELETE FROM, UPDATE ... SET
 *   concurrency           path: lock, mutex, queue, worker, concurren, thread, scheduler, cron
 *                         added lines: mutex, semaphore, Promise.all, setInterval, new Worker, synchronized, FOR UPDATE, transaction, race
 *
 * Only paths and class names leave this module: the added lines are matched
 * and dropped, never kept, printed or logged.
 */
export const SENSITIVE_CLASSES = ['security', 'privacy', 'authentication', 'billing', 'data and migrations', 'concurrency'] as const;
export type SensitiveClass = (typeof SENSITIVE_CLASSES)[number];

interface Rule {
  klass: SensitiveClass;
  path: RegExp;
  content: RegExp;
}

const RULES: Rule[] = [
  {
    klass: 'security',
    path: /secur|secret|crypt|(^|[/._-])(certs?|tls|ssl|cors|csrf|xss)([/._-]|$)|sanitiz|firewall|(^|\/)\.github\/workflows\//i,
    content: /\beval\s*\(|\bexec(?:Sync)?\s*\(|child_process|innerHTML|dangerouslySetInnerHTML|rejectUnauthorized|verify\s*=\s*False|createHash\s*\(\s*['"](?:md5|sha1)['"]/,
  },
  {
    klass: 'privacy',
    path: /privacy|gdpr|consent|(^|[/._-])pii([/._-]|$)|personal[-_]?data/i,
    content: /\b(?:e[-_]?mail|phone(?:[-_]?number)?|birth[-_]?(?:date|day)|date[-_]?of[-_]?birth|ssn|passport|home[-_]?address|postal[-_]?code)\b/i,
  },
  {
    klass: 'authentication',
    path: /auth|log[-_]?(?:in|out)|sign[-_]?(?:in|up)|session|passw(?:or)?d|token|oauth|saml|(^|[/._-])(sso|jwt|acl|rbac)([/._-]|$)|permission|(^|[/._-])roles?([/._-]|$)/i,
    content: /\bpassw(?:or)?d\b|\bjwt\b|\bbearer\b|set-?cookie|\bisAdmin\b|\bhasRole\b|\bauthori[sz]e/i,
  },
  {
    klass: 'billing',
    path: /billing|payment|invoic|pricing|checkout|subscription|refund|(^|[/._-])(charges?|tax(?:es)?)([/._-]|$)/i,
    content: /\b(?:amount|price|currency|refund|invoice)(?:[A-Z_]\w*)?\b\s*[:=(]/,
  },
  {
    klass: 'data and migrations',
    path: /migrat|schema|\.sql$|(^|[/._-])seeds?([/._-]|$)|backfill|flyway|liquibase|alembic|(^|\/)prisma\//i,
    content: /\b(?:ALTER\s+TABLE|DROP\s+(?:TABLE|COLUMN|INDEX)|CREATE\s+(?:UNIQUE\s+)?(?:TABLE|INDEX)|TRUNCATE\s+TABLE|DELETE\s+FROM|UPDATE\s+\w+\s+SET)\b/i,
  },
  {
    klass: 'concurrency',
    path: /(^|[/._-])(locks?|locking|mutex|queues?|workers?|threads?|scheduler|cron)([/._-]|$)|concurren/i,
    content: /\bmutex\b|\bsemaphore\b|Promise\.all(?:Settled)?\s*\(|\bsetInterval\s*\(|new\s+Worker\s*\(|\bsynchronized\b|\bFOR\s+UPDATE\b|\b(?:begin|start)[-_ ]?transaction\b|\brace\s+condition/i,
  },
];

/** The classes one changed file falls in, by its path and by the lines the pull request adds to it. */
export function sensitiveClassesOf(filePath: string, addedLines: string[] = []): SensitiveClass[] {
  const out: SensitiveClass[] = [];
  const text = addedLines.join('\n');
  for (const r of RULES) if (r.path.test(filePath) || (text && r.content.test(text))) out.push(r.klass);
  return out;
}

/** Files whose change decides what an install runs: a lockfile, or a manifest whose added lines hold an install script. */
const LOCKFILE_RE = /(^|\/)(package-lock\.json|npm-shrinkwrap\.json|pnpm-lock\.yaml|yarn\.lock|bun\.lockb?|Pipfile\.lock|poetry\.lock|uv\.lock|Gemfile\.lock|composer\.lock|Cargo\.lock|go\.sum|packages\.lock\.json)$/;
const INSTALL_SCRIPT_RE = /"(?:pre|post)?install"\s*:|"prepare"\s*:|"preinstall"\s*:/;
const INSTALL_HOOK_FILE_RE = /(^|\/)(\.npmrc|\.yarnrc(\.yml)?|\.pnpmfile\.cjs|setup\.py|setup\.cfg|pyproject\.toml|binding\.gyp)$/;

export function installRiskOf(filePath: string, addedLines: string[] = []): boolean {
  if (LOCKFILE_RE.test(filePath) || INSTALL_HOOK_FILE_RE.test(filePath)) return true;
  return /(^|\/)package\.json$/.test(filePath) && INSTALL_SCRIPT_RE.test(addedLines.join('\n'));
}
