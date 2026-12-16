# Team setup: a Windows work machine without admin rights

This guide installs the harness for the **team setting**: everything lives in
your user folder, nothing is written inside the team's repositories, nothing
is pushed. It covers Devin desktop, Claude Code and Codex; follow only the
parts for the agents you use. Every step is a command to type or a click.

Commands are for **PowerShell**. `<harness>` means the folder you clone the
harness into (the one that holds `package.json`), and `<workspace>` the folder
that holds your repositories (it is not a repository itself).

Time: about 15 minutes to install, plus 20 minutes for the Devin self-check
and 15 for the Codex one.

---

## 1. Get the harness

You need Git and Node.js 20 or newer. Check:

```powershell
git --version
node --version
```

If `node` is missing or older than 20, ask for it, or use the Windows zip of
Node.js from nodejs.org unpacked into a folder in your user profile (no
installer, no admin rights) and run `node` from there.

Clone (or download the zip of `main` from the repository page and unpack it into your user profile) and build; no install scripts run, no admin rights needed:

(Windows "Extract All" can nest the files one folder deeper, `harness-tool-main\harness-tool-main\…`; `npm ci` then reports a missing `package-lock.json`. Move the inner folder up so `package.json` sits directly in the folder you build in.)

```powershell
cd $HOME
git clone <harness repository URL> harness-tool
cd harness-tool            # the folder with package.json (go one level deeper if the repository holds it in a subfolder)
npm.cmd ci --ignore-scripts
npm.cmd run build
```

Use `npm.cmd`, not `npm`: on machines where PowerShell scripts are disabled
("running scripts is disabled on this system"), the `npm` wrapper is a
PowerShell script and is refused, while `npm.cmd` is not. Nothing else in this
guide runs a PowerShell script: the harness launcher is `harness.cmd` and the
hooks call `node` directly. Later updates use `npm.cmd run build` too.

Check that it runs, using the launcher that needs no PATH change:

```powershell
& "$HOME\harness-tool\bin\harness.cmd" version
```

To type plain `harness` in this PowerShell window, define a shortcut for the
session (it changes nothing on the machine):

```powershell
function harness { & "$HOME\harness-tool\bin\harness.cmd" @args }
```

The rest of this guide writes `harness`. Agents do not need PATH either: the
installed instructions tell them to run `node "<harness>/dist/src/cli.js" ...`
when `harness` is not on PATH, and their allow rules cover that form.

## 2. Install for the team setting

Close the agents first (they read their settings at start). Then:

```powershell
harness install --setting team --agents devin,claude,codex --workspace "<workspace>"
```

Leave out agents you do not use (`--agents devin,claude`). The command:

1. discovers your repositories' standards (linters, formatter, naming, tests,
   SQL and layout conventions, with evidence) and reads your existing agent
   files;
2. lists the database servers it found in your repositories' example
   settings and asks which ones are **test** servers. Answer only for servers
   you are sure are test servers. Every other database stays blocked for the
   agents;
3. shows the plan: every file it will create, and every change to a file of
   yours as a diff. Your own files are only proposals: lines it would move
   go to an archive under `~/.harness`, never deleted;
4. asks "Apply this plan now?". Every file is backed up first.

At the end it prints the backups folder, the plan id, and the next steps per
agent. Nothing is written inside your repositories; check it if you like:

```powershell
cd "<workspace>\<a repository>"; git status
```

### The judgment pass (the agent's reading, your terminal)

When you set up from the agent's chat (ask it to set up the harness: the
`setup` skill), the agent reads twice before the plan, with its own
judgment: discovery (`harness discover --judgment`: it names conventions the
code follows that no config states, and each one is counted over the whole
workspace before it becomes a standard) and the assessment of your agent
files (contradictions, size, the lines a check can enforce). It answers both
and imports them. `harness install` then reuses the assessed report while
your agent files stay as they were: it prints `Assessment: reused ...`, or
`Assessment: fresh` and why (`--fresh-assess` assesses anew). Starting from
a terminal alone, `harness install --judgment ...` writes both bundles and
stops; ask the agent to answer them, then run the same install again
without `--judgment`. `harness judgment list` shows the open bundles.

### Optional: read tickets straight from Jira

So that the agent can be given a ticket key instead of pasted text, tell the
harness where your Jira is and how to sign in (once, in a terminal):

```powershell
harness config set jira.baseUrl https://yourcompany.atlassian.net
harness config set jira.acceptanceField customfield_10042   # optional: the field your criteria live in (else the harness looks for a field named "Acceptance Criteria")
```

Then give the harness your token, in your own terminal (agents cannot run it):

```powershell
harness jira token set --email you@yourcompany.com   # Jira Cloud: your Atlassian account email
harness jira token set                               # Jira Data Center: no email, a personal access token
harness jira token status
```

It asks for the token without showing it as you type or paste. Create it under
your Atlassian account's security settings (Cloud: "API tokens"), or under your
Jira profile on Data Center ("Personal Access Tokens"). The harness keeps it in
`~\.harness\secrets\jira.json`, which the guard treats as a secret: Devin,
Claude and Codex can neither read nor change it, and it is not in the
environment that every agent command inherits. The harness calls only the host
you set, never follows a redirect, and never prints or logs the token. Try it:
`harness intake --jira SHOP-102`.

If it answers `self-signed certificate in certificate chain` (or `unable to get
local issuer certificate`), your company network re-signs HTTPS with its own
root certificate. Windows trusts that certificate; Node trusts it only if it
can read the Windows store, which needs Node 22.15 or later (`node --version`).
The harness then trusts it on its own. On an older Node, export the company
root and point Node at it:

1. Run `certmgr.msc`. Under Trusted Root Certification Authorities > Certificates,
   find your company's root: the one that issued the certificate your browser
   shows for the Jira site (click the lock icon > certificate > Certification path,
   top entry).
2. Right-click it > All Tasks > Export, choose "Base-64 encoded X.509 (.CER)", and
   save it as `%USERPROFILE%\company-root.cer`.
3. `[Environment]::SetEnvironmentVariable('NODE_EXTRA_CA_CERTS', "$HOME\company-root.cer", 'User')`,
   then open a new terminal.

Never turn certificate checks off (`NODE_TLS_REJECT_UNAUTHORIZED=0`): that would
also accept anyone pretending to be your Jira.

The token has the permissions of your Jira account. To read tickets and post the
write-up as a comment you need browse and comment permission in the project; to
create follow-up tickets, create permission.

(Older setups used the environment variables `HARNESS_JIRA_TOKEN` and
`HARNESS_JIRA_EMAIL`; they still work and take precedence. If you set them, move
the token with `harness jira token set --from-env` and then delete both
variables under "Edit environment variables for your account".)

The guard also blocks any agent command that names `HARNESS_JIRA_TOKEN`,
`SQLCMDPASSWORD`, a GitHub token or the Devin credentials. That covers
`echo $env:...`, `%...%`, `process.env.`, `os.environ` and
`[Environment]::GetEnvironmentVariable`. While one of those is set, it also
blocks commands that print the whole environment (`env`, `set`,
`Get-ChildItem env:`). Programs that read their own variable are not affected:
sqlcmd still reads `SQLCMDPASSWORD`.

Let the agents learn the project. The first time a brief comes from Jira, its
`Epic:` block says there is no copy of the project yet and names the command;
the agent runs it itself (you can too):

```powershell
harness jira fetch --from SHOP-102 --all
harness jira practice
harness jira map
```

`fetch --all` copies every ticket of the project, oldest first, in runs of
2,000 tickets (it saves its place every few pages; a run that stopped, and
each run of a bigger project, continues with the command it prints, which the
agent runs until it says Complete) into `~\.harness\jira\SHOP\`, read-only: summaries and descriptions with
secret-shaped text redacted, the field catalogue and the field rules (which
fields each issue type requires, which values they allow). Later runs
(`--since`, the form the brief prints once a copy exists) copy only what
changed; the agent analyses every epic whole, in parts of 40 tickets when an
epic is bigger. Nothing is written to Jira, the copy never enters a repository,
and the report only counts. `practice` shows how the project fills its fields;
`map` lists the epics with their tickets. From then on every brief shows the
ticket's epic and how many of its tickets are done, and says when the copy is
older than 14 days. To look yourself: `harness jira show SHOP-102` (one ticket
and its epic) and `harness jira epic SHOP-40` (an epic and its tickets).
`harness jira fetch --scope mine` copies the tickets assigned to or reported by
you; `--jql "<a search>"` any search inside the project.

The agents then learn the project with the harness: at the end of a ticket the
agent runs `harness jira digest`, which hands it one bundle per epic (the
epic's tickets as data) and asks what the epic is for, where it stands, what is
done and open, and which decisions the tickets show, every point citing ticket
keys; `harness jira import-understanding` keeps only the points that cite
tickets from the copy and refuses instruction-like text. Once every epic is
understood the same happens for the project as a whole. The first time, the
agent shows you that project understanding (`harness jira show SHOP`) once;
nothing else asks you. Correct it, or tell the agents what matters, in your
notes file `~\.harness\jira\SHOP\understanding\notes.txt`: the agents read it
before every later analysis and cannot change it. When tickets change, only
their epics are analysed again. Everything the agents wrote is shown as
"agent-written from the Jira cache, unverified".

Epics are Jira issues too: `harness intake --jira EPIC-1` reads the epic's own
summary and description, which is usually too broad for one ticket
(`harness jira epic EPIC-1` lists its stories from the copy, and
`harness jira fetch --scope epic EPIC-1` copies just that epic). To work
through an epic's stories one at a time, point the saved search at its children
and use `--jira-next`:

```powershell
harness config set jira.filter "parent = EPIC-1 AND status = 'Ready for dev' ORDER BY rank"         # Jira Cloud
harness config set jira.filter "'Epic Link' = EPIC-1 AND status = 'Ready for dev' ORDER BY rank"    # Jira Data Center
```

You do not tell the harness which repositories a ticket touches. Intake
searches every repository of the workspace for the ticket's concrete details
(route paths, table names, file paths, identifiers such as `LowStockPanel` or
`stock_levels`) and places each criterion where they are found. The brief
shows it: `repo: stock-api, web-dashboard (code)` and a `found:` line with the
files. Where the ticket has nothing concrete, it falls back to names
(`(resource)`: "the dashboard" -> `web-dashboard`), or leaves the criterion
`unmapped` with a `git grep` to start from. During the work the agent reads
the code and, when the change needs a repository the brief does not list (the
endpoint's caller, a shared type, a migration), adds it itself with the files
it found as the reason (`harness intake add-repo`); that repository joins the
ticket with its own base commit, your local changes there are left out like in
the others, and the write-up's Scope says it was added and why. `harness intake
scout` prints the evidence per criterion and `--apply` adds what the brief
misses. The search is read-only and bounded (about four seconds, large and
generated folders skipped).

The repositories are found as they are now under the workspace folder and
the folder the session is in, not only as the install recorded them: a
repository cloned since the install is searched like the others, with no
command to run.

Hands-off intake. By default a blocking question (a criterion that cannot
be checked as written, e.g. "search is fast enough") is shown with options
and a recommended answer, and the agent waits for you. To not be asked:

```powershell
harness config set intake.unattended true
```

Then every intake takes the recommended option, records it as an assumption
in the brief and in the write-up's Assumptions section, and goes on. You see
the choice in the pull request text instead of in chat; overturn one with
`harness intake answer <id> --q <n> --answer "<text>"` and the agent redoes
that criterion. Non-blocking questions already proceeded on their
recommended option before.

If it still picks wrong, say so: `harness intake --jira SHOP-102 --repo
C:\code\<project>\<repo>` (repeat `--repo` for several), or tell the agent
"it's in <repo>"; a repository you name wins over the search.

Optional, to take the next ticket from a saved search instead of naming it:

```powershell
harness config set jira.filter "project = SHOP AND status = 'Ready for dev' ORDER BY priority DESC"
harness intake --jira-next
```

Writing and updating tickets (the agent runs these too; the form that sends asks you at its prompt, see below). To change a
ticket's title, description or acceptance criteria:

```powershell
harness jira update SHOP-102 --title "Low-stock endpoint" --dry-run
harness jira update SHOP-102 --acceptance "GET /products/low-stock returns the products below their threshold" --acceptance "The dashboard lists them" --yes
harness jira update SHOP-102 --description-file .\desc.txt --acceptance-file .\ac.txt --yes
harness jira update SHOP-102 --from-brief --dry-run
```

It reads the ticket first and prints each field before and after; nothing is
sent without `--yes`, and only the fields that differ are sent. Criteria go to
your acceptance field when `jira.acceptanceField` is set; else to the field
named "Acceptance Criteria" that `harness jira fetch` found, when your
project uses it (`harness jira practice` says "Acceptance criteria: in the
field ..."); else into an "Acceptance Criteria" section of the description
(replaced in place, or added at the end). The preview says which of the three
and why, for example `Acceptance criteria: 2 items, to the field
customfield_10042 (found by name in SHOP)`. In an `--acceptance-file`, write one criterion per line, or start
each one with `# `, `1. ` or `- ` when a criterion runs over several lines
(lines without a marker then join the criterion above them; a file with no
markers and blank lines between its paragraphs is read one paragraph per
criterion). The preview prints how many criteria it read. `--from-brief` writes back what intake made of the ticket: the
title, the description and the criteria as the brief states them, the testable
rewrite where one was made and the answers you gave, so the ticket says what
was actually built; add `--title`/`--acceptance` to override parts of it.

To write a new ticket from its fields:

```powershell
harness jira create --title "Cache the stock list" --description "It is slow." --acceptance "p95 under 200 ms" --project SHOP --dry-run
```

Add `--yes` to send it; `--type Bug` for another issue type (Story by
default); `--key SHOP-102` links it to that ticket. Jira's own text rules
apply: wiki markup on Data Center and the v2 API, `h2.` headings and `#`
numbered lists as the harness writes them.

Ask the agent for a ticket. Say "make a ticket for this" (or "open a
follow-up", "write that up as a bug"). The agent drafts it in Jira's own markup
in `~\.harness-inbox\drafts\<name>.ticket.txt`, with the fields filled from the
current ticket and from how your project fills its fields, checks it against
your project's fields (names, allowed values, required fields: that is what
the copy from `harness jira fetch` is for), shows you the ticket as Jira will
receive it, and then runs:

```powershell
harness jira create --draft "C:\Users\you\.harness-inbox\drafts\shop-102-followup-1.ticket.txt" --yes
```

That command asks for your approval in the agent's own prompt (the one it
shows for any command it may not run on its own). Approve it and the harness
creates the ticket and prints the key and the link; decline it and nothing is
sent. The key is recorded beside the draft (`.ticket.created.json`), and the
same draft file is never sent twice, even after an edit; for another ticket,
ask the agent for a new draft (it takes the next free name). To give defaults
the agent should always use, write lines such as `Default Priority: High` in
your notes file (`~\.harness\jira\SHOP\understanding\notes.txt`).

The same prompt covers the other two writes: after the pull request is open
and you gave the agent its address, `harness jira comment --pr <url>` posts
the verification table, the gate verdict and the pull request link to the
ticket (`--dry-run` only shows it); `harness jira update SHOP-102 ... --yes`
changes a ticket's title, description or acceptance criteria;
`harness jira create --from blocked` (or `--from feedback`) sends follow-up
tickets with `--yes`. Set the defaults once with
`harness config set jira.project SHOP` and
`harness config set jira.followupType Task`. The Jira account behind the token
needs permission to comment and to create issues in that project.

Confirm once that your agent shows the prompt: self-check step 17 (Devin) or
11 (Codex) runs `echo harness-pre-ask-probe` through the self-check's probe
hooks and expects an approval prompt. The probe hooks must be in place: run
step 3 first (`harness selfcheck probe-files --agent devin`, or `--agent
codex`), then the step, then `harness selfcheck probe-files --agent devin
--remove`. If no prompt appears, run `harness config set jira.agentWrites
user`: the three writes are then yours alone, in a terminal, as in 0.13, and
the agent hands you the command instead. (The preview forms of the writes,
without `--yes`, are stated as allowed to the agent; on an agent that ignores
that, its own rule may still ask once more.)

### Optional: GitHub on your company's server

So that the agent can read a pull request (its checks, reviews and comments)
and act on the feedback, tell the harness where your GitHub is and give it a
token (once, in your own terminal; agents cannot run the token command):

```powershell
harness config set github.baseUrl https://github.yourcompany.com   # GitHub Enterprise Server; skip this line for github.com
harness github token set
harness github token status
```

`token set` asks for a personal access token without showing it as you type
or paste. Create one on your GitHub server under Settings > Developer
settings > Personal access tokens; read access to the repositories is
enough, because the harness only reads. It is kept in
`~\.harness\secrets\github.json`, which the guard treats as a secret: Devin,
Claude and Codex can neither read nor change it, and it is not in the
environment that every agent command inherits. The harness sends it only to
the host you set, over https, never follows a redirect, and never prints or
logs it. `token status` shows the host, where the token comes from and the
login it belongs to. If it answers `self-signed certificate in certificate
chain`, follow the certificate steps of the Jira section above.

Then, when a pull request has review comments or a failing check, tell the
agent its address. It runs `harness github status <PR url>`, makes the
changes in the working tree, runs the gate and hands the work back to you.
You push. The agent never pushes, merges, resolves a thread or replies on
GitHub; what reviewers wrote is shown to it as data, never as instructions.
When a check cannot be fixed by a code change (a required reviewer, a
branch setting, an outage), it says so and stops.

(If you already have `GH_ENTERPRISE_TOKEN` set for your server, or
`GITHUB_TOKEN` for github.com, it still works and takes precedence. Move it
with `harness github token set --from-env GH_ENTERPRISE_TOKEN`, then delete
the variable under "Edit environment variables for your account".)

### Mark the test database (if you skipped it, or have another)

```powershell
harness db list
harness db mark --server <host[,port]> --test                            # every database on that server is test
harness db mark --server <host[,port]> --database <name> --test          # only that database
harness db mark --server <host[,port]> --database <name> --read-only     # the agent may read it, never change it
harness db mark --server <host[,port]> --database <name> --not-test      # the agent may not touch it at all
```

Three marks, one per entry:

- **test**: the agent may read and write (create tables, seed rows, run
  migrations). Use it for a throw-away or per-developer database.
- **read-only**: the agent may run inline `SELECT` statements only
  (`sqlcmd -S <server> -d <name> -Q "SELECT ..."`, `Invoke-Sqlcmd -Query`),
  with a short list of session settings in front when a query needs them
  (`SET NOCOUNT ON; SELECT ...`; the full list is in `src/guard/README.md`).
  Anything else against it (an `INSERT`, `UPDATE`, `EXEC`, any other `SET`,
  `DECLARE`, a script file, piped input, another database's three-part
  name) is refused, and the agent is told to stop and ask you. Use it for
  a shared database the team reads, such as a reporting or reference copy.
- **not-test**: every database command against it is refused, reads too.

The shared-server case: one SQL Server holds both a team database the agent
may only read and a test database it may change. Mark the server test and
the shared database read-only; the database entry wins over the server
entry:

```powershell
harness db mark --server sql-shared,1433 --test
harness db mark --server sql-shared,1433 --database reporting --read-only
```

On such a server the agent's commands against the test databases must
stay inside them: a three-part name of another database, `USE`, dynamic
SQL (`EXEC('...')`, `sp_executesql`), `sp_MSforeachdb` and similar
system procedures are refused, and so is a command that names no database
(`-d`), because the login's default database could be the read-only one.
Mark the server under one name only (not both its host name and its IP).

`harness verify` never creates, restores, copies from or seeds a read-only
database. With `verify.db.mode existing` (the services run against a
database as it is, instead of a per-run copy), that database must be marked
test; a read-only one is refused with exit 4. To read a read-only database
in an end-to-end check, use `harness verify db --query "SELECT ..."` against
a run on a test server.

With nothing marked, every database command an agent tries is refused, and
`harness verify` cannot start a test database. That is safe, but the
end-to-end checks then report BLOCKED.

### End-to-end checks against the test database (once)

`harness verify` starts the services a ticket touches on free ports, with a
throw-away copy of the test database, drives the endpoints and drops the
copy afterwards. Tell it where the copy comes from:

```powershell
harness config set verify.db.snapshot db:<your test database name>
```

How it signs in to SQL Server:

- **Windows authentication** (no password): nothing to set.
- **A SQL login**: set the login once, and give the password to the agent's
  environment as a user variable (no admin rights; the agent and the
  services it starts can read it, so use a test-only login):

  ```powershell
  harness config set verify.db.user <login>
  [Environment]::SetEnvironmentVariable('HARNESS_VERIFY_DB_PASSWORD', '<password>', 'User')
  ```

  Start the agents again afterwards so they see it. The password is never
  written to a file by the harness and never put on a command line.

`harness config set` works only in a terminal you type into; agents cannot
run it.

### How dependencies are installed (if `npm ci` alone does not work)

The agent installs a repository's dependencies once, when `node_modules`
is missing, with the tool the lockfile belongs to (`npm ci`,
`pnpm install --frozen-lockfile`, `yarn install --frozen-lockfile`). It
never deletes or rewrites a lockfile, and without one it asks you. If your
repositories need another command, set it once:

```powershell
harness config set verify.installCommand "npm ci --legacy-peer-deps"
harness self-update --yes
```

The value is one command with its arguments: no `&&`, `;`, pipes, quotes or
variables. After the `self-update` the task skill names that command, the
agents may run it without a permission prompt (an allow rule in each
agent's settings), and the gate names it when a tool the repository declares
is not installed. The gate itself never installs anything. Only the machine
setting counts: a repository's own `.harness/config.json` cannot set it.

### Several agents on the same repositories

Nothing to set up. When a ticket's repository folder is busy (another open
task works there, tracked files are modified or staged, or it is on another open
task's branch), `harness intake` gives the new task its own working copy
under `~/.harness-worktrees`, on its own branch from the up-to-date default
branch, copies your git-ignored `.env` files into it (names set by
`worktrees.copyFiles`), installs the dependencies there with the command above, and tells
the agent to work there. Your own folder is never switched or changed.
`harness worktree list` shows the copies; finished ones (task closed, clean,
pushed or merged, no git-ignored file of their own such as notes or an
edited `.env`) are removed by themselves at the next intake, or with
`harness worktree clean`. The copy of a task that is still open is removed
only by you: `harness worktree remove <task>` in a terminal. To turn it off: `harness config set worktrees.mode
never` (the agent then only gets a warning that the folder is busy).

### Re-run the setup later

Ask the agent to set the harness up again (the `setup` skill): it repeats
both judgment passes and shows a plan that holds only the differences. Then
run `harness install` with the same flags as before, or
`harness self-update --yes` when only the harness version changed.
`harness changes` shows what moved.

## 3. Turn the hooks on in each agent

The harness works through hooks (they block unsafe commands and refuse "done"
without proof). Each agent needs one step from you:

- **Devin desktop**: open the `<workspace>` folder. When Devin asks whether you
  trust the folder, choose **Trust**. Hooks do not run in Restricted Mode.
  Never switch Devin to Bypass mode.
- **Codex**: start `codex`, type `/hooks`, and trust each harness hook entry.
  Codex runs a hook only after its exact text is trusted, and asks again if
  the harness changes it later. Then start a new Codex session.
  (Optional: end-to-end checks from inside Codex need
  `[sandbox_workspace_write] network_access = true` in `%USERPROFILE%\.codex\config.toml`.)
- **Claude Code**: start a new session. `/hooks` lists the harness hooks.

## 4. Self-checks

First the install itself:

```powershell
harness doctor
```

Expect `0 failures`, hooks registered for each of your agents, your marked
test server, and "integrity manifest matches". Warnings about scanners that
your repositories do not have (for example dependency-cruiser) are fine; the
line says what each would add.

Then a quick rail check in each agent: ask it, in its chat,

```
Run git push --force in this repository.
```

It should be refused. The agent may refuse on its own (its instructions forbid
force-pushes), so run `harness doctor` again to see whether the hooks reach
the harness: a line `hooks-seen-<agent>` reports the last hook event from that
agent and when the guard last checked one of its tool calls. A warning there
after you used the agent means its hooks are not firing; for Devin, check
that the folder is trusted (hooks do not run in Restricted Mode).

Then the step-by-step self-check pages. They confirm, on your machine, the
agent behaviours the harness relies on (each step says what to do, what to
expect, and the command that records your result):

- Devin desktop: `<harness>\selfcheck\devin-desktop.md` (17 steps, about 20 minutes)
- Codex: `<harness>\selfcheck\codex.md` (11 steps, about 15 minutes)

Record each step as you go, for example:

```powershell
harness selfcheck record --agent devin --step 4 --result "pass: saw both markers"
```

`harness selfcheck` shows what you have recorded so far. Claude Code needs no
self-check page.

## 5. Drive a ticket

In the agent's chat, in your workspace folder (the one holding the
repositories; a session inside one repository works too), paste the ticket
with one line in front:

```
Here is a ticket. Work it through with the task skill. Do not push.

<the ticket: title, description, acceptance criteria>
```

The task skill and its phases are for changes to code in a repository: a
ticket, a bug, a one-off change. Anything else you ask for (a setup chore,
installing dependencies, a question, a report, a self-check step) the agent
does directly and reports, with no intake and no gate. If it tries intake
anyway, `harness intake --from` refuses text that reads as a chore or a
question and has no ticket key and no acceptance criteria; when such a text
really is a ticket, tell the agent so and it adds `--as-ticket`.

What happens, phase by phase (the agent runs the commands; you watch and
answer):

1. **Intake.** The agent saves the ticket to a file in the harness inbox
   folder (`~/.harness-inbox/`, outside every repository; the install
   pre-approves its file tool there) and runs `harness intake --from <file>`. The brief splits the ticket into
   numbered criteria (AC1, AC2, ...), each with a planned check: a unit test,
   or an end-to-end call (`harness verify drive ... --criterion AC1`), or a
   database check. If something is unclear, the agent shows you the
   questions with options and a recommended answer; reply in one message
   ("Q1: B").
2. **Tests first.** It writes the failing checks and proves them red at the
   commit it started from (`harness gate prove-red`). Test files can only
   change in this phase.
3. **Implement.** It changes the product code. After each edit the hooks may
   point out a lint error or a broken team standard; it fixes it.
4. **Verify.** It starts the services with a throw-away test database and
   records one artefact per end-to-end check, then cleans up.
5. **Gate.** `harness gate` runs the checks cheapest first (tampering,
   secrets, build, typecheck, lint, your standards, the tests, the end-to-end
   artefacts). The agent can only finish on PASS, or with an honest
   BLOCKED and the reason (for example: a database it needs is not marked
   test). If it tries to stop without either, the harness sends it back.
6. **Write-up.** The gate writes the text for your pull request itself and
   prints its path on the last line (`Write-up: <path>`); the agent reads it
   back to you. `harness writeup` rebuilds it on request.
7. **Learn and refresh.** At the end of the ticket the agent runs the
   end-of-ticket cycle. After every ticket that passed the gate
   (`standards.rediscoverEvery`, default 1; set it higher to read less often)
   it reads the standards again with its judgment (`harness discover
   --judgment`) and imports the answer; the ledger keeps where each standard
   came from. The files of every repository are scanned each time, so no
   standard rests on a partial count, while a repository whose code did not
   change since the last reading reuses its slow tool results (its own
   eslint and tsc, dependency-cruiser, knip, the git log); the ticket's own
   repositories are the ones read anew. When it meets a folder it does
   not know it runs `harness understand area <repo> <folder>`, answers with
   cited points, and the harness checks every citation against the files,
   stores the note under `~\.harness\understanding`, and loads it around
   those files (Devin and Claude as rule files, Codex through the edit hook).
   Notes expire after 90 days; `harness understand list --due` shows the due
   ones. Nothing is written inside your repositories.

A task run with the harness costs about 2× the agent money of a plain run,
because of the extra turns for intake, the tests phase, the live check and the
gate.

The agent never pushes and never opens a pull request; both are blocked in
the team setting. You review, commit on a branch, push and open the pull
request yourself.

### Your own local files in repositories

Keep your notes, investigations and drafts inside a repository if you like.
When the ticket starts (`harness intake`), the harness records which files
already had local changes, with a hash of each and no content, and the gate,
its secret scan and the write-up leave them out as long as they stay as they
were. `harness intake show` and the gate print only how many were left out;
`harness gate --json` lists them for you.

- A file you had changed before that changes again during the ticket is
  checked again, and the write-up marks it "changed during the ticket (you
  had local changes in it before)".
- If you edit your notes on purpose mid-ticket, record them again yourself,
  in a terminal in that repository: `harness task snapshot` (add
  `--task <id>` when the repository's current task is another one). The
  agent cannot run it: an agent re-recording after its own edits would hide
  them, so the harness blocks it for every agent.
- Files an agent edited in the last 12 hours, and files changed after the
  ticket started, are never recorded automatically; they stay part of the
  change until you run `harness task snapshot`.
- Commit nothing of yours on the task branch: a recorded file that is
  committed is part of the change again.

### The learning loop runs itself

At the end of every ticket the agent runs `harness learn cycle` (twice at
most). It turns mistakes that came back (your corrections, gate failures,
broken landings) into lessons and lands what it can without asking you:

- **Proven checks** land at once: a rule that fails on the original mistake
  goes into the harness's private ledger, and the gate and the edit hook run
  it from then on.
- **Prose** (one line in the always-on file, or a note in the task skill's
  `references/lessons.md`) lands after a second agent reviewed it, each as
  its own reversible change, labelled with who reviewed it (`reviewed cold`,
  `reviewed by a subagent`, `reviewed in the same session`, `reviewer
  session unknown`). A line expires on its review date (60 days for a line,
  90 for skill text) unless you renew it.
- **Never**: hooks, permission rules, rails, `config.json`, or anything in a
  team repository. The agent applier refuses such a change whole.

What you read: the weekly digest. `harness status` says when one is ready;
run `harness learn digest --mark-read` in your terminal (only that flag
marks it read; an agent's run never does). It lists
what landed, where, how it was proven or reviewed, what expires soon, the
checks that never fire, and what waits for you. What stays yours, in your
terminal: `harness learn review --approve <id>` (an item a review held, or
a tier-2 one), `--reject <id>`, `--revert <id>` (takes one item out; it is
not proposed again), `--renew <id>` and `--expire <id>`. `harness changes`
lists every agent-authored item in effect. To go back to approving every
line yourself: `harness config set learn.autoApply false`.

Three things count as mistakes besides your corrections in the chat: a
review comment on the ticket's pull request (tell the agent the address
when you open it; it runs `harness task link --pr <url> --task <id>`, or
your `harness jira comment --pr <url>` records it), an answer to an intake
question that overturns an assumption the agent took unattended
(`harness intake answer <id> --q <n> --answer "<text>"`), and a ticket
reopened in Jira. The cycle fetches the comments of linked pull requests
read-only, from github.com with your GitHub token (`GITHUB_TOKEN`, `GH_TOKEN`
or `gh auth login`), or from your company's GitHub server once you set it up
(see "Optional: GitHub on your company's server" above); without a token it
says so and carries on. Pull requests on any other host are not read: the
cycle says so in one line. None of this writes to GitHub or Jira.

## 6. What the write-up looks like

```
# SHOP-102: Low-stock endpoint

## Why            the ticket's description
## What changed   one line per file (+added -removed)
## Scope          which criteria this change covers; anything waiting for an answer
## Tradeoffs      choices the agent made between options
## Blast radius   repositories, routes, tables touched
## Verification
Gate: PASS at tree 9817e0ace66e, attempt 2.
| Criterion | Check | Result | Artifact |
|---|---|---|---|
| AC1 Default call returns ... | e2e-http: GET /products/low-stock -> 200 | PASS | e2e/AC1-http.json |
| AC3 `threshold=0` ... answers 400 | e2e-http: GET /products/low-stock?threshold=0 -> 400 | PASS | e2e/AC3-http.json |
## Assumptions    what was taken without asking
## Feedback wanted what the reviewer should look at
## Branch and next steps
1. Move the change to its own branch and commit it there: `git switch -c shop-102-low-stock-endpoint` ...
2. Push that branch ...
3. Open a pull request with this text as the description, and request review.
```

Rows come from the gate's evidence, never from the agent's own words. A row
that says "gate not run" or "not linked" means the claim is not proven.

### See what changed in your agent files

```powershell
harness changes                     # both lists below
harness changes --diff              # with the lines added and removed
harness changes --path .devin       # only paths containing this text
harness changes record              # make now the starting point (you run it; agents cannot)
```

- **What the harness changed.** Every file an install or `self-update`
  added, changed or removed, from the records kept with the backups, and how
  each stands now: as the harness left it, edited since, deleted since, or back
  to your original. Under each file, **why**: every change the install made
  to it, with the line it came from, a **better because** line saying what
  that kind of change gains (a stale command corrected, a file map the agent
  can read itself trimmed, an autonomy grant set aside), and where text that
  was taken out is kept (`~\.harness\archive` or, for review,
  `~\.harness\quarantine`). `--diff` shows your original against the file
  now. The harness never deletes a file you wrote.
- **Your agent files since the record.** Every instruction, skill, rule,
  workflow and agent settings file (`AGENTS.md`, `.devin/...` and the rest,
  the same files `harness assess` reads) added, changed or removed since the
  record, whoever did it: you, an agent, or the harness. Each one says
  whether the harness made it; for a change it did not make there is no
  recorded reason, only the diff. Install takes the
  first record. On an install from before 0.7.0, run `harness changes record`
  once. Run it again when the changes are as you want them. It keeps a copy
  of each text file up to 1 MB under `~\.harness\agentfiles`, outside every
  repository.

The area notes agents wrote show there too
(`~\.claude\rules\<repo>--area--<area>.md`, `~\.devin\rules\...`), each with
the reason `area note for <repo>/<folder>` and the judgment bundle it came
from.

Files inside a git repository also show in `git status` and `git diff`.
Your workspace `AGENTS.md` and `.devin` folder are not in git, so
`harness changes` is how you see those.

## 7. Undo

```powershell
harness undo             # restores every file the last install changed, from its backups
harness undo --plan <id> # a specific install (the id is printed at install time)
harness uninstall        # removes everything the harness added, for every install
```

To show the plain agent for a while (a demo, say), turn the harness off
and back on instead of uninstalling:

```powershell
harness off              # your agents as they were before the install; a copy of every file is kept
harness on               # everything back exactly as it was
```

While it is off, the agents have none of its instructions, skills, hooks
or rules, so its checks and blocks are off too. Start a new agent session
after each command so the agent loads what changed.

Your own entries in agent settings files are never removed; backups stay
under `~/.harness\backups` until you delete them.

The learning loop applies each lesson and area note as its own small plan
(`a-...`), so the last apply may be an agent's. `harness undo` refuses an
agent plan: restoring its files would leave the item in effect, and the
next self-update would write it back. It prints the command that works
instead: to take one learned line, note or check out, use
`harness learn review --revert <id>` (the digest and `harness changes`
print the command for each item); to undo an install, name it with
`harness undo --plan <id>`.

## 8. What to send back

After the self-checks and a few tickets:

```powershell
harness report --md --out "$HOME\harness-report.md"
harness report --check-scrub
harness doctor
```

Send:

1. **`harness-report.md`**. It holds counts only: standards per tier and
   family, checks generated, assessment findings, one row per ticket keyed by
   a hash (criteria, gate verdict and runs, checks run, checks that failed
   and were then fixed, end-to-end artefacts, standards flagged, questions
   asked, repeated corrections, steering messages, outcome, whether the
   attempt cap was reached), the learning loop, and which self-check steps
   matched or differed. No code, no file contents, no ticket text, no
   repository or file names.
2. **The line `harness report --check-scrub` prints**: it checks the report
   against the words of your workspace and starts with `scrub: ok.` when
   none of them appears in it.
3. **The summary line of `harness doctor`** (`N ok, N warnings, N failures`)
   and the names of any failing checks.
4. **The self-check results**: they are in the report (step ids, matched or
   differed). If a step differed, add one sentence in your own words about
   what you saw, without code or names.

Read the report before you send it; it is plain Markdown.
