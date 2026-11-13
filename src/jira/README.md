# Jira (`src/jira/`, `harness jira`)

Reading one ticket is `harness intake --jira <KEY>` or `--jira-next` (see `src/intake/README.md`).
`harness jira` has two halves:

- **The agent's** (read-only or local, allowed without a prompt): `fetch`, `practice`, `map`,
  `show`, `epic` copy one project into a local cache under the harness home and answer from it;
  `digest` and `import-understanding` hand the epics to the agent as judgment bundles and keep
  its checked answer; `draft` and `draft --check` write and check a ticket draft in the inbox. They read Jira (GET
  only) or the cache, and write nothing but the cache and the draft.
- **The writes** (the only places the harness writes to Jira): `comment`, `create` and `update`.
  An agent may run them: the preview forms (`--dry-run`, or `create`/`update` without `--yes`)
  are allowed, and the form that sends is answered `ask` by the guard (`jira.agentWrites prompt`,
  the default), so the agent's own permission prompt puts that one call to the user (the rendered
  rules of all three agents carry an ask/prompt prefix for each; `jira.agentWrites user` denies
  them to agents as 0.13 did). The ask is on the verb wherever it stands after `harness jira`.
- **The user's**: `token`, which stores or prints the credential; denied to every agent, in
  every spelling.

## Commands

```
harness jira fetch (--from <KEY> | --scope mine | --scope epic <KEY> | --jql "<jql>") [--project <KEY>] [--all] [--max <n>] [--since [<yyyy-mm-dd>]] [--full] [--json]
harness jira practice [--project <KEY>] [--json]
harness jira map [--project <KEY>] [--json]
harness jira digest [--project <KEY>] [--epic <KEY>] [--all] [--json]
harness jira import-understanding <id> [--json]
harness jira show <KEY|PROJECT> [--json]
harness jira epic <KEY> [--json]
harness jira draft [--for <KEY>] [--task <id>] [--repo <path>] [--name <slug>] [--project <KEY>] [--type <name>] [--summary "<text>"] [--epic <KEY>] [--relates <KEY>] [--json]
harness jira draft --check <file> [--json]
harness jira create --draft <file> [--project <KEY>] [--type <name>] [--key <KEY>] [--yes] [--dry-run] [--json]
harness jira comment [--task <id>] [--repo <path>] [--key <KEY>] [--pr <url>] [--dry-run] [--json]
harness jira comment --key <KEY> --body-file <file> [--dry-run] [--json]
harness jira create  [--task <id>] [--repo <path>] [--key <KEY>] [--from blocked|feedback|"<text>"] [--one]
                     [--project <KEY>] [--type <name>] [--pr <url>] [--yes] [--dry-run] [--json]
```

## The project cache (`fetch`, `practice`, `map`, `show`, `epic`)

```
~/.harness/jira/<PROJECT>/samples.json    the tickets, merged by key over every scope fetched
~/.harness/jira/<PROJECT>/fields.json     the field catalogue and createmeta
~/.harness/jira/<PROJECT>/practice.json   how the project fills its fields (+ practice.txt)
~/.harness/jira/<PROJECT>/map.json        epics -> tickets; the rest by component (+ map.txt)
```

`fetch` pages `GET /rest/api/2/search` (100 per page, up to `--max`, default 1000; Jira Cloud's
`/search/jql` when `/search` answers 410) for one scope: the project a key belongs to (`--from`),
the user's own tickets (`--scope mine`: assignee or reporter is `currentUser()`), one epic
(`--scope epic <KEY>`: the epic, its children by `parent` and by the Epic Link clause), or the
user's JQL inside the project (`--jql`, one line, balanced, its `ORDER BY` dropped; issues of
other projects are skipped and counted). A scope with a watermark is fetched incrementally
(`updated >= watermark - 60 minutes`, oldest first); a run stopped at `--max` keeps its place and
prints the command that continues it; a first run takes the newest tickets, and when it stops at
`--max` it prints the `--full --max <n>` command (up to 5000) that reads the older ones too, since a
later run without `--full` copies only what changed. The ticket a key
names is read by key when the window missed it. `--all` reads every ticket of the scope, oldest first, in one run with no cap (`--max` caps a run and the
printed command continues it): the cache and the scope's place are written every 10 pages, so a run that died
continues where it stopped; a complete walk sets the watermark, and later `--since` runs are incremental. The
brief's `run:` line names `--all` when there is no cache and `--since` when the cache is old.

Per ticket: key, type, status and its category, resolution, summary, description (cut at 20000
characters), the acceptance field (8000), labels, components, fix versions, priority, assignee
and reporter (display name and the deployment's id), dates, the epic (`parent` at the epic level
on Cloud and team-managed projects, else the Epic Link field), the parent, the last sprint, story
points, team, links, and a content hash of what an analysis would show (never `updated`, which
moves on every comment). Every string goes through `clean()` (hidden Unicode removed, secrets
redacted) before it is stored; keys must look like `SHOP-102` before they name a file or reach JQL.

`fields.json`: the catalogue (`GET /rest/api/2/field`, ids checked, at most 2000 fields), the
deployment (`GET /rest/api/2/serverInfo`, else the host), the fields found by name (Epic Link or
`parent`, the JQL clause of the epic, Sprint, Story Points, Team, the acceptance field:
`jira.acceptanceField` or a field named "Acceptance Criteria"), and createmeta per issue type
(required fields, whether Jira has a default, allowed values, at most 200 per field; Jira Cloud's
per-type form when the classic one answers 404). Read again when absent, partial (written by
`intake --jira` from the catalogue alone), older than 14 days, from another host, or with `--full`.
A cache from another Jira is replaced only with `--full`, which first moves the whole project
folder aside as `<PROJECT>.old-<time>`.

`practice` and `map` read the cache only and write the same bytes on the same cache (their time
is the cache's). `fetch` refreshes `map.json` itself, so the brief's Epic block is never older
than the tickets. `show <KEY>` prints a cached ticket with its epic and the epic's state;
`epic <KEY>` an epic (or a `no-epic:<group>`) with its tickets and understanding;
`show <PROJECT>` the project understanding with the user's notes, and records that it was shown.
None of them calls Jira; agent-written text is printed with the label "agent-written from the
Jira cache, unverified". A cache older than 14 days is called stale wherever it is shown.

The project of `practice`, `map` (and the later verbs) when no key names it: `--project`, else
`jira.project`, else the current task's Jira key, else the newest brief read from Jira, else the
only cached project; otherwise exit 2 asking for `--project <KEY>`. Events: `jira.fetch`
(`ids.scope` the bare scope word; counts of pages, issues, added, changed, skipped, epics,
fields, issue types), `jira.practice`, `jira.map` (counts); never a key, a name or ticket text.

| Exit | Meaning |
|---|---|
| 0 | done, or a draft/dry run that sent nothing |
| 1 | refused or failed: no write-up, no gate evidence, the gate is not BLOCKED (`--from blocked`), Jira answered an error, a redirect was refused |
| 2 | usage: no subcommand, no task, no ticket key (pass `--key`), no `--from`, no project, a bad key or `--pr`, Jira or its token not set up |

Task and repository are found as for `harness pr open` (`--task`, else `task/<id>` checked out, else the
current task). The run folder is `~/.harness/runs/<repo>/<task>/`.

### `comment`

Builds the comment from the task's `writeup.md`: a heading, the write-up's `Gate:` line (the verdict),
the Verification table as a Jira wiki table (`||Criterion||Check||Result||`; the Artifact column and
local paths are left out), `Pull request: <url>` when known (`--pr`, else `pr.json` from
`harness pr open`), and the last line "Posted by the harness from the write-up; details in the pull
request". Pipes become `/`, brackets and braces are escaped, secret-shaped text is redacted and hidden
characters removed. `POST /rest/api/2/issue/<KEY>/comment`.

The key is the one stored in the brief when the ticket was read with `--jira`/`--jira-next`
(`jiraKey`); otherwise `--key` is required (exit 2). No write-up: exit 1. `--dry-run` prints the
comment and sends nothing; it needs neither the token nor a reachable Jira.

**A free-text comment**: `harness jira comment --key <KEY> --body-file <file> [--dry-run]` sends
the file's text as the comment, as written (Jira markup). `--key` is required, no task or
write-up is used, and `--task`, `--repo` and `--pr` do not combine with it (exit 2). The file is
read with the rules of the other field files: a plain file, no link, at most 64 KiB, not a secret
by its name, not under the harness home (exit 2, and the file is never printed). Hidden characters
are removed and nothing else is rewritten. An empty body, a body over 30000 characters, or a line
that looks like a credential is refused before anything is sent (exit 1); a secret-like name with
a value only warns. `--dry-run` prints the body and sends nothing. The guard treats it as every
other `comment`: the send asks the user, the `--dry-run` is allowed, and a `--body-file` that is
a secret by its name or lies under the harness home or an agent's configuration is denied in both
forms. `harness investigate finish` prints this command for its report.

### `create`

Drafts a follow-up ticket and prints it. It sends only with `--yes` (and never with `--dry-run`);
without `--yes` it says "Nothing was sent. Add --yes ..." and exits 0.

- `--from blocked`: the gate's BLOCKED reason from `evidence.json` (exit 1 when the verdict is not BLOCKED).
- `--from feedback`: the write-up's "Feedback wanted" items, one ticket per item (more than 10: use `--one`), or one ticket listing them with `--one`.
- `--from "<text>"`: your text.

Summary: `<KEY> follow-up: ` plus the first sentence cut at 120 characters (`Follow-up: ` when the source
key is unknown). Description: the full text plus "Opened from <KEY> by the harness; see <PR link when known>".
`POST /rest/api/2/issue` with `fields.project`, `summary`, `description`, `issuetype`; then, when the
source key is known, `POST /rest/api/2/issueLink` with type "Relates" (a failed link is reported, not fatal).

### `update`, and `create` from fields

`update <KEY>` reads the ticket, prints each changed field before and after, and with `--yes`
sends only the fields that differ (`PUT /rest/api/2/issue/<KEY>`). `create --title "<text>"`
writes a new ticket from its fields (type Story unless `--type`). Both take `--description` or
`--description-file`, `--acceptance "<criterion>"` (repeatable) and `--acceptance-file`, and
`--from-brief` (the brief's title, description and clarified criteria; flags win).

An `--acceptance-file` is read as a list of criteria (`acceptanceItems` in `compose.ts`), so a
sentence wrapped over several lines stays one criterion:

- some lines start with a marker (`# `, `1. `, `1) `, `- `, `* `): each marker starts a
  criterion and an unmarked line joins the one before it;
- no marker, and blank lines between the lines: each block of lines is one criterion;
- no marker and no blank line between the lines: each line is one criterion.

Where the criteria are written (`acceptanceTarget` in `cache.ts`; `update`, `create` from fields
and the draft check all use it), in this order:

1. `jira.acceptanceField`, when set ("from your config");
2. else the field the cache found by its name, "Acceptance Criteria" (`fields.json`
   `named.acceptance`), for the ticket's project ("found by name in <PROJECT>"). The field
   catalogue lists every field of the Jira site, so that field is left alone where the cache
   shows the project does not use it: `practice.json` says its tickets keep the criteria in the
   description; or the field is not on the create screen of the type being created; or, for an
   update (no type), it is on no create screen of the project and no cached ticket fills it. A
   cache fetched from another Jira host is not used, and only a `customfield_<n>` id is written;
3. else the description's "Acceptance Criteria" section (replaced in place, or added at the end).

The preview prints one line with the count, the place and the reason, for example
`Acceptance criteria: 3 items, to the field customfield_10042 (found by name in SHOP)` or
`Acceptance criteria: 3 items, in the description under "Acceptance Criteria" (no acceptance
field is set in your config or found by name in SHOP)`, so a file read differently from what its
writer meant, or criteria headed for the wrong place, show before anything is sent. `update`
reads the same field for its before and after. To settle it for good, set
`jira.acceptanceField` to the id `harness jira practice` prints.

## The understanding (`digest`, `import-understanding`)

```
~/.harness/jira/<PROJECT>/understanding/epics/<SHOP-40 | no-epic-web>.json (+ .prev.json)
~/.harness/jira/<PROJECT>/understanding/project.json (+ .prev.json), project.txt
~/.harness/jira/<PROJECT>/understanding/notes.txt      the user's; created once, never rewritten
~/.harness/jira/<PROJECT>/understanding/pending.json   the bundle each epic waits on
~/.harness/jira/<PROJECT>/understanding/journal.jsonl  one line per import
```

Map, then reduce, through the judgment protocol (`src/judgment/`). `digest` writes one
`jira-epic` bundle (`je<yyyymmdd>-<hex>`) per epic or group without an epic that is due: never
understood, its tickets' content hash changed (per ticket key, status, resolution and the hash
of summary, description, acceptance, labels, components, fix versions, assignee, points and
epic; never `updated`), past its 90-day review, or `--all`. A bundle holds the epic and its
tickets (at most 40 per bundle: an epic or group with more is read in parts of 40, oldest first, each imported as a part, then one combining bundle built from the part answers whose import is the epic understanding, so every ticket is read) (descriptions cut at 1500 characters, the epic's at 3000, acceptance at 600,
the bundle under 300 KB; the older ones are counted, not included), the user's notes, the
previous understanding, and `allowedKeys`: the keys of exactly those tickets. Its `prompt.md`
asks for purpose, state, done, open and decisions, each citing keys. Once every epic and group
is understood, and none was asked again in that run, `digest` writes the `jira-project` bundle
(`jp...`) from the epic understandings; its allowed keys are the epic ids and the keys those
understandings cite. A waiting bundle is printed again with its hand-over lines; one whose
folder is gone or that is older than 14 days is dropped and its epic asked again; `--all`
writes a new bundle over a waiting one and the old id is refused at import. Answered bundle
folders older than 30 days are removed.

`import-understanding <id>` reads the result through `readResult` (id, kind, size, hidden
Unicode anywhere, JSON, version, the `bundleId` it names, no unknown key; any of these refuses
it whole), then keeps a point only when it is one line of plain text within its length (300;
the paragraphs 10-600, the project's 10-800), cites 1-10 keys all from the bundle's
`allowedKeys` (D5: never a live Jira read), and carries no instruction phrasing (`scanText`), no
link, no harness admin command and no secret; dropped points are counted by reason and printed.
The purpose (summary) and state paragraphs must survive. A bundle another one replaced, or one
older than the understanding that now stands, is refused. The stored understanding carries the
bundle id, the submitting session (from the PreToolUse hook's record, else unknown), the date
and the content hash; the version it replaces is kept as `.prev.json`; `journal.jsonl` gets a
line. A project import creates `notes.txt` from a template the first time, writes
`project.txt` with the epics and the notes, keeps `shownAt`, and names the notes path. The
understanding is state the brief, `show` and `epic` read, labelled "agent-written from the Jira
cache, unverified" wherever it is printed; it is not an applied agent file, so `harness changes`
does not list it as one, and it is replaced by the next digest (`--all` for all of it).

Events: `jira.digest` (counts of bundles, waiting, epics, superseded, removed),
`jira.import-understanding` (`ids.kind`; counts accepted, dropped, noCitation, unknownKey,
badText). The reopened signal: an incremental `fetch` that sees a ticket the harness worked (a
brief read from Jira) go from done back to not done, resolved within the last 30 days, records
one `correction` event of class `reopened` (`ids.source` jira, `ids.ticket` the sha256 of the
brief id; no text, no top-level task) once per key, in `signals.json`.

## Drafts (`draft`, `draft --check`, `create --draft`)

The agent drafts, the user creates. `harness jira draft` writes
`~/.harness-inbox/drafts/<name>.ticket.txt` (the inbox, where the agent's file tools may write):

```
// hints: never sent, recognised in the header only
Project: SHOP
Type: Story
Summary: Cache the stock list
Epic: SHOP-40
Components: Web
Assignee: (unassigned)
Sprint: (backlog)
Links: relates SHOP-102

h2. Description
...
h2. Acceptance Criteria
# ...
```

The header runs to the first blank line; names are case-insensitive (space, `_` and `-` equal;
`Title` = Summary, `Epic link`/`Parent` = Epic, `Points` = Story points); `(unset)`,
`(unassigned)`, `(backlog)`, `(none)` or an absent line leave a field empty; a duplicate is an
error. Fields: Project, Type, Summary, Epic, Labels, Components, Fix versions, Assignee, Reporter,
Team, Sprint (its id), Story points, Priority, Links (`relates <KEY>` only), and raw
`customfield_<id>` lines. The body is Jira wiki markup, sent verbatim but for a leading
`h2. Description` line (the field names itself) and, when the project has an acceptance field
(`jira.acceptanceField`, else the one found by name; see "`update`, and `create` from fields"),
the Acceptance Criteria section, lifted into that field. "Ticket as Jira will receive it" says
where the section goes and why: `Acceptance criteria -> customfield_10042 (found by name in
SHOP; 2 items) = ...`, or `Acceptance criteria -> in the description (<why>; 2 items)`.

Defaults, in order (flags win over all): `Default <Field>: <value>` lines of the user's
`~/jira/<PROJECT>/understanding/notes.txt`; the current ticket's brief (`jira`: epic, team,
components; its fix version only as a hint); `jira.project` and `jira.followupType`; the field
practice (the most used type; the most used priority when most tickets set one); Story. The
ticket is `--for <KEY>`, `--task <id>`, the current task of the repository (which ends the search
even without a Jira key), and only then the newest brief read from Jira, which is a guess: it is
said so and written as a hint, never as `Links:`. Hints carry the allowed values (createmeta),
the values in use, the epics, the people seen, the project understanding (labelled) and the
cache's age; every value and hint is flattened to one line, so nothing can forge a header line.
Required fields of the type outside these names get a `customfield_<id>: (unset)` line with what
they allow. The name is `<key>-followup-<n>`, a slug of `--summary`, or `ticket-<n>`; a file the
harness wrote and nobody edited since (a hash in its last hint line says so) is replaced, an
edited one never, and an uncreated draft for the same ticket is named.

`draft --check <file>` and `create --draft <file>` read the file the same way (a regular file,
not a link, not secret-named, `.ticket.txt`, at most 256 KiB) and make one list of problems: what
`create` refuses, the check reports as an error too (unknown or duplicate fields, a Markdown
residue after the conversion, skeleton placeholders, a key, token or credentials in a URL, text
that reads like an instruction to an agent, hidden Unicode, a description over 32767 characters,
a value outside the allowed ones with the refresh to run, a required field missing with what it
allows, a field not on the type's create screen, a person the cache does not know, "me", a team
not in its list, a field id the catalogue lacks). Warnings do not refuse: an epic not among the
cached ones, points off the scale in use, a Reporter other than you (listed first), name=value
text that looks like a credential ("password=wrong" in a criterion, a JSON example with a
"token" key: sent as written; every other credential pattern refuses). The
check converts Markdown (fences, `##` headings, bold, inline code, links, one-level `-` and `1.`
lists) and rewrites the file only when it is inside `~/.harness-inbox/drafts/`; elsewhere it
prints the body as it would be sent and writes nothing.

`create --draft` prints "Ticket as Jira will receive it": each field as resolved and the `fields`
object, with and without `--yes`; with `--yes` it posts it, links each `relates` key ("Relates"),
and writes `<name>.ticket.created.json` beside the draft (the key, the address, the sha256 of the
file as sent, the field names; never the values) and the sha and key in
`~/jira/<PROJECT>/created.json`. Either record refuses a second `--yes` of the same draft; a 201
without a key is recorded as unconfirmed. `--project`, `--type` and `--key` win over the header.
No call in a dry run, no token before `--yes`. Events: `jira.draft` (`ids.outcome` written,
replaced, checked-ok, checked-errors; `ids.source`; counts of defaults, hints, errors, warnings,
converted lines, instruction-like hits) and `jira.create` with `counts.draft`.

## Settings (machine config only, set by you in a terminal)

`jira.baseUrl`, `jira.emailEnv`, `jira.tokenEnv` and `jira.acceptanceField` as for reading (the
field the criteria are written to; unset, the field found by name is used where the project uses
it), plus `jira.filter` (the queue, for
`--jira-next`), `jira.project` (default project key for `create`, and the default project of the
cache commands) and `jira.followupType` (default issue type, "Task"). The token comes from
`harness jira token set` (kept in `~/secrets/jira.json`, which only the harness reads) or, as
before, from the environment (a one-line warning then names the variable, which every agent
command inherits); it is never printed or logged.

## Safety

- Only the configured Jira host is called (https only; a request to any other host is refused in code,
  and a redirect is never followed). The same HTTP layer as the read path, with a POST beside the GET
  (`setHttpPost` in `src/commands/reviews.ts`), is what the tests replace.
- Every error message goes through `redactText`; a Jira error body is summarised (its error messages)
  and redacted, never echoed raw.
- No file the harness writes holds the token.
