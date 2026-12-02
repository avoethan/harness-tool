# The learning loop (`src/learn/`, `harness learn`)

A lesson is done when something fails without it. The loop turns mistakes
that come back into enforcers, proves each enforcer on the original mistake,
has a second agent review what cannot be proven (prose), applies each item as
its own reversible plan, and leaves the user one weekly page to read. The
loop itself is a bet (DESIGN 2.9); the instrumentation measures it with
`repeat_corrections`.

## Commands

```
harness learn cycle [--task <id>] [--repo <path>] [--since <date>] [--json]
harness learn retro [--since <date|Nd>] [--json]
harness learn --scan [--since <date>] [--token-cap <n>] [--json]
harness learn --import-judgment <id> [--json]
harness learn prove <lesson> [--fixture <file>] [--repo <path>] [--json]
harness learn review [--approve <id>]... [--reject <id>]... [--expire <id>]... [--renew <id>]... [--revert <id>]... [--json]
harness learn digest [--since <7d|date>] [--mark-read] [--json]
harness learn gc [--json]
harness learn stats [--json]
harness learn list [--json]
harness learn show <lesson>
harness learn show [<in-id>] [--json]
harness learn forget <in-id> | --all [--json]
```

`scan` and `import-judgment` are also accepted as the first word
(`harness learn scan`). `cycle`, `retro`, `--scan`, `--import-judgment`,
`prove`, `gc`, `stats`, `digest`, `list` and `show` are allowed to agents; `review` is the user's: the
guard blocks `harness learn review` (and any `--approve`/`--reject`/
`--expire`/`--renew`/`--revert`), `digest --mark-read` and `forget` from agent
tool calls, and the `learn` skill hands the command over. `show` without an id, or with an `in-` id, lists what
intake remembered from your answers and corrections ("Remembered intake
answers" below); `forget` removes one of those, or all.

| Exit | Meaning |
|---|---|
| 0 | ok (prove: proven) |
| 1 | show, forget: no lesson or remembered answer with that id; prove: not proven; review: a decision was refused or held (budget, not proven, not pending, a branch); import: every item rejected or the file is unusable; cycle: an import error or a refused item |
| 2 | usage (cycle: an unknown `--task`; forget: neither an `in-` id nor `--all`, or both) |
| 4 | review: refused by a rail (a change in a team repository); cycle or review: the applier refused a plan by a rail (must not happen) |

## The cycle (`cycle.ts`)

`harness learn cycle` is the end-of-ticket loop the task skill runs (step 7),
at most twice per ticket:

1. import every submitted learn and review answer (`listBundles`); the import
   of a learn answer writes the review bundle for the prose it proposed, the
   import of a review applies what it accepted (C-5); every import is stamped
   with `markImported` (with the error when the whole result was refused);
2. scan (the final round writes no judgment bundle: `noBundle`);
3. prove every proposed code enforcer once per proposal; a proven tier-0
   check is installed;
4. apply reviewed tier-1 prose (`apply.ts`), then expire prose past its review
   date and area notes that expired (src/understanding);
5. write one review bundle for the prose that needs one (not in the final
   round: it is listed as deferred);
6. print what landed, expired or is held, the bundles waiting for an answer
   (every kind), what waits for the user, and what is due (rediscovery, area
   notes, the weekly digest).

Rounds are counted per ticket (`--task`, which must name a brief; else the
repository's current task; else the newest brief, Jira or pasted; else one
count per day) in `~/.harness/learn/cycle.json`; round 2 and later are final, and so is
any run after 6 cycles in the past hour, whatever ticket it names. A final
run still imports, proves, applies and expires.

## Signals (`signals.ts`)

The pull request a ticket became is recorded beside its run
(`~/.harness/runs/<repo>/<task>/pr.json`): by `harness pr open`, by
`harness task link --pr <url>` (the agent, when the user gives it the
address), or by `harness jira comment --pr <url>`. Each cycle fetches the
review comments of the GitHub repositories those addresses name (read-only,
`harness reviews fetch`'s reader; no token is one line), on github.com or,
with `github.baseUrl` set in the machine config, on that GitHub Enterprise
Server (a pull request on any other host is named in one line and never
asked; src/github/README.md), and records the
comments on a linked pull request as corrections, keyed by host, owner,
repository and number, each once (`~/.harness/learn/review-signals.json`
holds the comment hashes). Nothing of a comment's text reaches the log. The
report counts these under `signals`; `repeat_corrections` stays the hook's.

## Retro (`retro.ts`)

`harness learn retro [--since 14d]` writes a bundle (`kind: retro`,
`rt<date>-<hex>`) of the tickets that reached the gate in the window: gate
attempts and verdict, rail denials, landing, pull request, corrections by
class, signals by source, minutes (never a title), the period's learning
numbers, the lessons waiting for an enforcer with no proposal, every class
seen, and what landed. The agent names at most 10 lessons, each by a lesson
of the bundle or a class of it (a class becomes its lesson then, or reuses
the pending lesson of that class; a class whose lesson was decided is
refused), and the learn import's rules apply (`importItems`). One retro at a
time and at most one a week; the cycle says "Retro due" when 3 tickets
reached the gate in 14 days and none ran this week.

## The second-agent review (`review.ts`)

A proposed instruction line or skill text is read by another session or a
subagent in a review bundle (`kind: review`, `~/.harness/judgment/rv<date>-<hex>/`):
the proposal, the approved lines of the same destination (`neighbours`), the
budgets, and four questions (contradiction, specificity, enforceability,
scope) plus a verdict. The bundle records the hash of what it asks about
(`review.of`); the import records a verdict only while the lesson is still
proposed with that text, a replaced proposal clears the review, and a review
bundle is answered once (an item without a usable answer is asked again).
`accept` needs all four checks; it applies at once. `revise` sends the
lesson back to the author once (the proposal is cleared and the next learn
bundle carries `lastReview`, rungs limited to the same rung); a second
`revise`, or a `reject`, holds it for the user (`heldReason`). The label
compares the submit records of the author's and the reviewer's answers
(`~/.harness/state/submits/`): `reviewed cold` (another session),
`reviewed by a subagent` (same session, another transcript or agent id),
`reviewed in the same session`, `reviewer session unknown`. It never blocks.

## Applying (`apply.ts`)

Prose reaches the agents' files only through the agent applier
(src/lifecycle/agent-apply.ts): one `a-` plan per item, roles `always-on`
(instruction lines) or `skill-ref` (skill text), rendered with and without
the item, refused whole for any other file, and while the integrity check
fails. The write is the commit point: the cycle's apply, its expiry, and the
user's approve, renew, expire and revert render the intended state first and
change the lesson only once the applier wrote it; otherwise the lesson keeps
its status, carries `heldReason`, and the next cycle retries. Before the
cycle applies reviewed prose it checks again: tier 1, the import's text
rules, tombstones, duplicates (the same normalised words as prose in effect,
or both six words or more sharing 80% of their word sets; the import refuses
them too, and the learn bundle lists the prose in effect as `existing`), and
the budgets (60 harness-owned always-on lines, 10
learned lines, 8 skill-text notes and 4096 bytes of `references/lessons.md`).
`learn.autoApply false` holds every item for the user. Learned checks are
never rendered: they are live at the gate and the edit hook once installed.

Every change is journalled in `~/.harness/learn/applied/<id>.json` (`add`,
`expire`, `renew`, `revert`; what, the plan, the proof or review label, the
provenance: bundle, item, session, review bundle). `--revert <id>` (a lesson
id, a learned check's id or a journal id) takes the item out and records a
tombstone (`~/.harness/learn/tombstones.json`, the hash of the normalised
text or the rule, and for prose the normalised text); `--reject` and a
check's `--expire` record one too. A new proposal with a tombstoned text or
rule, or a line that repeats a tombstoned one by the duplicate rule, is
refused at import and held at apply, and `learn prove` neither proves a
lesson the user took back (reverted, rejected, expired) nor installs a check
whose rule is tombstoned (it waits for the user). Only the user's `--approve <id>` of the lesson taken back brings it
back and clears the tombstone (expired prose: `--renew`). A learned check id
belongs to one lesson: an answer naming an id another lesson holds (its
installed check, its proposal, or a promoted lesson's waiting code answer)
is refused, and so is the user's bring-back of a lesson whose id another
lesson took meanwhile. Of two older records naming one id only the earlier
claim lands; the later one waits with the reject or revert that frees it,
and a promotion whose code answer names a taken id keeps its prose and asks
the judgment pass again. `harness changes` lists the items in effect.

## The weekly digest (`digest.ts`)

`harness learn digest` prints and writes `~/.harness/learn/digest-<date>.txt`
(redacted): what was applied or taken out since the last read (or 7 days),
with the label, provenance and the revert command; prose expiring within 14
days with the renew command; learned checks that never fired in 182 days;
what waits for the user; bundles waiting for an agent. Only `--mark-read`,
typed by the user in their own terminal, marks it read
(`~/.harness/learn/digest-state.json`): the guard denies the flag to agents,
and the command refuses it without a terminal or in an agent's shell. Any
other run (an agent's, with or without a pseudo-terminal) prints the page
and leaves the clock, so `harness status` and the session start keep saying
it is ready until the user read it (ready = something to read and no read in
7 days).

## Capture (free, hook-only)

`harness learn` reads `~/.harness/logs/events.jsonl` and nothing else: no
prompt text, no transcripts (there are none in the log). Only whitelisted
fields of each line are copied (`ts`, `event`, `sessionId`, `repo`, `task`,
`agent`, `class`, `ids.{step,kind,rules,rail,mode,ci,outcome,ticket,verdict,pr,source}`),
so even a hand-edited line cannot bring text into a lesson.

| Event | Written by | Class key |
|---|---|---|
| `gate.fail` with `ids.rules` | `harness gate` (standards step) | `rule:<record id>`, one per rule |
| `gate.fail` without rules | `harness gate` (other steps) | `step:<kind>` (`acceptance:AC1` is `step:acceptance`) |
| `correction` | the UserPromptSubmit hook (`class`: style, test, scope, verify, safety, other) | the classes of a `gate.fail` in the same session within the previous 4 hours (the user is steering about what the gate said), else `correction:<class>` |
| `land.post_landing_red` | `harness land` | `land:post-landing-red` |
| `land.reverted` | `harness land` | a follow-up of an earlier red landing of the same task, else `land:reverted` |
| `guard.deny` | the PreToolUse guard | not a class; marks its session, so a class with an occurrence in it touched a rail |
| `correction` with `ids.source: review` | `harness learn cycle` (`signals.ts`): a review comment on a pull request a ticket's `pr.json` names (however long before the link it was written; the hash keeps each one once) that one of the hook's class rules matches (never `other`; approvals and short notes skipped), once each | `correction:<class>`; tied to the ticket by `ids.ticket` (no top-level `task`, so a late comment does not stretch the ticket's wall time) |
| `correction` with `ids.source: intake` | `harness intake answer` on a question the unattended intake answered, with another answer than the recommended one | `correction:assumption` (suggested rung: skill) |
| `correction` with `ids.source: jira` | `harness jira fetch` (a ticket the harness worked was reopened) | `correction:reopened` (suggested rung: test) |

Counting rules (chosen; the signal that would move them is the repeat rate
per class):

- One occurrence per class per task for gate failures: later failing attempts
  in the same task are follow-ups (the gate doing its job), not repeats.
- Every correction counts (each is a steering message).
- A class becomes a lesson at 2 occurrences, or at 1 when it touched a safety
  rail (a `safety` correction, the `tamper` or `secrets` step, a `safety.*`
  rule, or a session where the guard denied a command).
- A learned rule firing at the gate counts for the lesson that wrote it
  (`aliases` on the record).

## Lesson records

`~/.harness/lessons/<id>.json`, one per class; the id is derived from the
class key, so re-scans update the same record. A superset of `Lesson`
(src/types.ts): `key`, `kind`, `description` (built from the key only),
`occurrences`, `sources` (event ids `e-<12 hex>`, never text), `counts` by
event, `followUps`, `repos`, `touchedRail`, `proposal` (the enforcer plan),
`enforcer` (`rung`, `ref`, `provenOn`, `fires`), `proof`, `tier` and
`tierReason`, `needsJudgment`, `reason` (why it stays where it is),
`landedAt`, `reviewBy` (prose), `decided`, `plan`, `promote`, `aliases`, and
`history` (every status change, appended). Records are never summarised,
merged or deleted (R-32); gc only lists.

Status: `captured` -> `proposed` -> `proven` -> `approved`, or `rejected`,
`expired`, `reverted`. Held is not a status: `heldReason` on a proposed or
approved lesson. Also kept: `origin` (the judgment bundle, item and session
of the current proposal), `review` (the second-agent review bound to it),
`revisions`, `applied` (journal ids).

## The enforcer ladder (`ladder.ts`)

Highest rung that can express the mistake, from what the harness knows:

| Class | Proposal | Tier |
|---|---|---|
| touched a rail | `hook` (`rail`): rails are the guard and the permission rules | 2, never automatic |
| `rule:<id>`, the ledger check blocks already | `lint`, `ledger:<id>`, existing: recorded and proven, nothing written | 0 |
| `rule:<id>`, the ledger check only warns (ast-grep, regex, built-in, commit subjects) | `lint`, `learned/<id>.json`: the same check promoted to block mode | 0 |
| `rule:<id>`, the repository's ESLint rule blocks already | `lint`, `eslint:<rule>`, existing | 0 |
| `rule:<id>`, an ESLint warning, a config or judgment record, or a rule gone from the ledger | judgment: write an ast-grep or regex rule whose message names the fix | 0 once written and proven |
| `step:typecheck` / `step:lint` / other steps | `types` / `lint` / `ci` (`gate:<step>`), existing: the gate step is the enforcer | 0 |
| `correction:<class>` | judgment: name the convention and the rung (suggested: style lint, test and verify test, scope skill, other instruction) | by the rung |
| `land:*` | judgment: name the regression test committed with the fix, and the two commits | 0 (it is in the repository already) |
| a prose lesson gc marked for promotion | judgment with code rungs only (lint, test) | 0 |

Judgment results may propose `lint` (an ast-grep or regex rule with `valid`
and `invalid` samples; id `<family>.learned-<slug>`; never `safety`),
`test`, `skill` (<= 600 characters) or `instruction` (one line of 10-200
characters that starts with Never / Do not / Don't / Avoid / No). Rails,
hooks, types and CI never come from the judgment pass.

## The judgment pass (`judgment.ts`)

`--scan` writes `~/.harness/judgment/lj<date>-<hex>/bundle.json` and
`prompt.md` for the lessons that need code or a judgment (at most 20 per
bundle; one pending bundle per lesson). The bundle holds lesson ids, class
keys, rule ids, the ledger record's statement and fix text (escaped), step
names, file paths and lines from the failing task's gate evidence (when a
later run has not replaced it; `..` and odd characters dropped), and counts.
The prompt states the token cap per item (`--token-cap`, default 4000; over
it the agent answers `not-a-lesson` with `token cap`), the ladder, and the
result shape. The agent may not write in `~/.harness` (the self-protection rail denies its file tools there), so it writes its answer outside every repository and hands it over with `harness judgment submit <id> --from <file>` (or `--from -` on standard input; `src/commands/judgment.ts`), which checks the id names an existing bundle, the size (1 MiB), JSON with `version: 1` and no hidden Unicode, and saves it as `result.json`; the full validation stays with the import. `--import-judgment <id>`
refuses the whole file on hidden Unicode, and each item on: a lesson not in
the bundle or already decided, a rung outside the item's rungs, a rule that
does not compile or fails its own samples (ast-grep through `ast-grep test`),
a rule without at least one correct sample it must leave alone (a match-all
rule would block every change at the gate), a regular expression with a
nested quantifier (the gate runs it in process over whole files),
a statement or fix text outside 10-300 / 1-300 characters, injection phrasing
(`scanInjection`), a test whose commits are not in order or whose files are
not committed at the fix, an instruction line that is not a negative
constraint.

## Proof (`prove.ts`)

| Enforcer | Proof | Sample of the mistake |
|---|---|---|
| ast-grep rule | `ast-grep test`: each invalid sample must be reported by a rule (else "Missing"), no valid sample may be | `--fixture <file>`, else the judgment's samples, else the probe library's own invalid cases |
| regex rule | the violating pattern matches every invalid sample and no valid one | same |
| ESLint rule | the repository's own ESLint (`--format json --stdin --stdin-filename`) reports the rule on the invalid samples only | `--fixture` or the judgment's samples; `--repo <path>` names the repository |
| regression test | red on the commit before the fix (the test files from the fix laid over it in a temporary `git worktree`), green on the fix; the repository's `test` script at the fix commit, the test files as arguments; nothing installed, `node_modules` linked | the two commits |
| gate step, or a check without a runnable sample | the class's `gate.fail` events: the step or rule failed on the original mistake when it happened (cited by event id) | the log |
| skill text, instruction line | unprovable by the harness (it would need agent runs with and without the text); the cycle never proves it: a second agent reviews it instead, and the label travels with it | - |

The proof records `result`, `method`, `detail`, `fixtureSource` and counts.
A proof that fails keeps the lesson `proposed` with the reason.

## Approval tiers (`tiers.ts`)

- **Tier 0**, automatic and logged: a proven lesson whose enforcer is a check
  in the private harness folder, or an enforcer that already exists. The
  proof approves it at once: a learned check is written to
  `~/.harness/ledger/checks/learned/<id>.json` (+ `<id>.yml` for ast-grep,
  with the statement as the message and the fix as the note) and its record
  to `~/.harness/ledger/learned.json`, and the change is journalled. Nothing
  in any agent configuration changes.
- **Tier 1**: skill text and instruction lines land after a second-agent
  review, applied by the cycle (`reviewBy` 60 days for an always-loaded line,
  90 for skill text, set when it lands); the user may approve one in
  `harness learn review` (labelled `reviewed by the user`), which writes it at
  once. Test or CI changes in the personal repository are approved by the
  user and write nothing (the change is in the repository already).
- **Tier 2**, never automatic: rails, hooks and permissions, type changes.
  An explicit approval is recorded, and the harness writes nothing for it.
  Anything in a team repository is refused (exit 4) and routed to the team's
  own process (`harness propose --for-team <repo>`).

**Budgets.** An instruction line is held when the rendered always-on block
(every always-on file of the configured setting and agents) would be over 60
harness-owned lines, or when learned lines would exceed 10; skill text when
it would make more than 8 notes or 4096 bytes in `references/lessons.md`
(chosen, no evidence; R-22 found 0-50 rules stable). The hold names the
oldest lessons to expire first.

## How learned checks reach the gate (`learned.ts`)

Discovery rewrites `ledger.json` and the top level of `ledger/checks/` on
every run, so learned checks live beside them. `withLearned(ledger)` merges
`learned.json` into the ledger that the gate's standards step and the hooks
load: a record that promotes a discovered one (same id, `overrides`) replaces
it in block mode; any other learned record is added; a learned record never
replaces a `safety` record and never shadows a record it does not promote.
`loadSpec` in `src/discover/checks.ts` resolves `learned/<file>.json`
references inside the checks folder. The standards step's cache key includes
a stamp of the learned files.

## Rot control (`gc.ts`)

`harness learn gc` lists, it never deletes or rewrites: approved prose past
its review date (the next cycle takes it out; the user renews it with
`harness learn review --renew <id>`); approved prose whose class came back
2+ times after it landed (marked `promote`; the next scan asks the judgment
pass for a rule or a regression test; the answer waits beside the prose as
`replacement`, the prose staying in effect, until the cycle proved it, took
the prose out through the applier (journalled as an expiry) and landed the
code);
approved code checks that never fired in 182 days (the digest lists them as
candidates to retire); the learned-line count against the cap. It also
updates each enforcer's fire count (gate failures of its class since it
landed).

## Metrics (`stats.ts`)

`repeat_corrections` per class: an occurrence (a correction or gate failure
of the class) after the lesson was captured. Split at `landedAt` into before
and after the enforcer landed, with the number of distinct tasks seen in the
log in each window and the rate per task. Counts only; recomputed from the
log on every run, so a new event counts without a re-scan.

## Remembered intake answers (`answers.ts`)

Separate from the mistake classes above: what the user answered at intake,
and what `harness correct` set, kept as defaults for later intakes.

- **Record** (`src/intake/brief.ts`: `answerQuestion` -> `learnFromAnswer`,
  `correctCriterion` -> `learnFromCorrection`; only when the intake context
  carries `learn`, which `ctxFor` in `src/commands/intake.ts` sets unless
  `intake.learn` is `off`). One `IntakeLesson` per (scope, decision, signal,
  answer) in `~/.harness/learn/intake-lessons.json`: `decision`
  (`repo|kind|method|path|status`), `signal`, `answer`, `scope` (sorted ids
  of the configured repositories), `count`, `from` (answers, corrections),
  `contradicted`, `firstAt`, `lastAt`, `lastUsedAt`.
- **Signals** are built from routes, tables, kinds, classifier rule names
  and repository ids only: `route /api/shop/*` (repository),
  `ui-artifact criterion found in <id> and <id>` (a tie without a route),
  `classified api by route+response; route /api/shop/*` (kind: the rules that
  fired plus the route prefix, or `no route or table`; no kind signal at all
  when the ticket writes out a method with its route, a status, a table or a
  column, so such a criterion's kind is neither recorded nor replaced),
  `route /api/shop/orders/:id` (method), `GET /api/shop/orders/:id`
  (status), `route named /order-history` (the whole path of a route the
  ticket names by its last part). Each criterion's signals are kept in the
  brief (`criteriaMeta.<AC>.signals`) so a correction is filed under what
  the criterion looked like before it.
- **Apply** (`assemble` in `src/intake/brief.ts`): `usableLesson` returns a
  lesson only when it is the single answer for its signal in this scope and
  its count has reached `intake.learnAfter`. It replaces: the repository of
  a tie the code search could not settle, of a placement the search only
  assumed (why starts `assumed:`: the only server, a word of a name) or
  could not make, or of a criterion placed by default, by a name match or
  not at all (tried before the role and the ticket's own repository); the
  kind the classifier picked;
  a method or status the check says it `assumed`; the path of a route named
  by its last part when the code does not give the whole path. It never
  replaces a correction, an answer, `--repo`, a repository the criterion
  names, a repository the code says defines the route or table, or a method
  or status the ticket names. Each use adds a `why` part and an assumption,
  and sets `criteriaMeta.<AC>.learned`.
- **Working copies**: a lesson stores the id of the main repository folder
  (`mainRepoId`) and is mapped to the task's copy when applied
  (`taskRepoId`; a removed copy maps back to the main folder).
- **Who teaches**: an answer typed by a person (`typedByPerson()` in
  `src/commands/intake.ts`: a terminal on both ends and no agent-shell
  variable; it sets `ctx.learn.answersTeach`), and a correction the user made
  or approved. `harness intake answer` run by an agent records nothing and
  prints how the user can teach it; a correction an agent made on its own
  (`by: 'agent'`) and an unattended answer record nothing. Lessons are
  applied in every run.
- **Settings** (`intake.learn`, `intake.learnAfter`) and the scope's
  repositories come from the machine config (`loadConfig()`), never from a
  repository's `.harness/config.json`.
- **Contradiction** (`recordDecisions`): another answer for the same signal
  takes one off the lesson and adds one to `contradicted`; at zero, or at
  two contradictions in a row, the lesson is removed. The same answer again
  resets `contradicted`.
- **Commands**: `harness learn show [<in-id>] [--json]` (read-only),
  `harness learn forget <in-id> | --all` (the user's: `HARNESS_ADMIN_SECOND`
  in `src/guard/rails.ts` and a deny rule in each agent's rendered rules).
- **Not covered**: questions whose answer is about one ticket (`meaning`,
  `measure`, `route` = which of the ticket's endpoints, `criteria`, the
  scope, security, privacy and UX forks), `--existing-test`,
  `--keeps-passing`, and answers taken unattended.

## Files

```
~/.harness/logs/events.jsonl                     input (learn writes only its own learn.* events and, once each, the review-comment corrections)
~/.harness/lessons/<id>.json                     lesson records
~/.harness/learn/intake-lessons.json             remembered intake answers and corrections (answers.ts)
~/.harness/judgment/lj<date>-<hex>/              bundle.json, prompt.md, result.json (the agent's answer, saved by `harness judgment submit`), status.json
~/.harness/judgment/rv<date>-<hex>/              review bundles (answered.json once imported)
~/.harness/ledger/learned.json                   {version: 1, records: LearnedRecord[]}
~/.harness/ledger/checks/learned/<id>.json|.yml  learned check specs
~/.harness/learn/cycle.json                      the cycle's rounds per ticket and its last 50 runs (counts)
~/.harness/learn/review-signals.json             hashes of the review comments already recorded as corrections
~/.harness/judgment/rt<date>-<hex>/              retro bundles
~/.harness/learn/applied/<id>.json               the journal of applied changes
~/.harness/learn/tombstones.json                 what the user took back
~/.harness/learn/digest-<date>.txt               the weekly digest; digest-state.json: when it was last read
~/.harness/plans/a-<stamp>.json                  one agent plan per applied item (backups and records as harness apply)
~/.harness/state/submits/<bundle>.json           who submitted each answer (written by the PreToolUse hook)
```

Instrumentation (names, ids, counts): `learn.scan`, `learn.prove`,
`learn.approve`, `learn.reject`, `learn.expire`, `learn.import-judgment`,
`learn.cycle`, `learn.apply`, `learn.revert`, `learn.retro`, `learn.digest`, `learn.gc`,
`learn.stats`. These are never read back as mistakes.

## A recorded run

`test/acceptance/learn-protocol.test.ts` (2026-10-19): a
ledger with the probe library's `logging.logger-not-console` standard in
warn mode; one scripted `gate.fail` naming it and two scripted corrections in
the same session; `--scan` made one lesson with 3 occurrences, a `lint`
enforcer, tier 0; `prove --fixture` with the original mistake passed
`ast-grep test` and wrote the learned check; a fed `gate.fail` and a real
`harness gate --steps standards` run on the repository with the mistake
(exit 1, the learned rule at `src/orders.ts:4`, in block mode) gave
`learn stats`: 5 occurrences, 2 repeats, 0 before and 2 after the enforcer
landed. Wall time 1.2 s.

## Limits

- The log has no text, so a correction that no gate failure explains needs
  the judgment pass to name what it was about; the agent has to work from
  file paths and counts, or from the code it can read.
- The gate's evidence for a task is replaced by its next run, so the file
  paths in a bundle are often gone by the end-of-ticket cycle.
- Prose (skill text, instruction lines) is not proven; a second agent reviews
  it and the label says who, but the review is not a boundary (SAFETY.md).
- An agent-applied item waits while the files it would change have other
  pending changes (a new ledger or inventory): `harness self-update` (the
  user's) brings them in, then the next cycle applies the item.
- The PostToolUse hook loads the merged ledger, but whether its ledger
  checks run at edit time depends on the hook's runner interface (see the
  hooks README); the gate's standards step does run learned checks.
- The agent never writes `result.json` itself: the rail denies its file tools in
  `~/.harness`, so the answer arrives through `harness judgment submit` (an
  allow-listed task-time command), the same for all three judgment passes.
