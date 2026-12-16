# harness

`harness` sets up a working environment (a "harness") around coding agents:
Devin desktop, Claude Code and Codex. It reads your code and the agent setup
you already have, works out the standards your code really follows (with
evidence), and then configures the agents so that they:

- follow those standards without being reminded;
- prove their work before they call it done: tests, types, lint, build, and
  end-to-end checks against a running service and a test database;
- need you only rarely;
- turn each repeated mistake into a check, so they get more reliable over time.

Everything it changes is backed up first and can be undone in one step.

**Contents:** [The two settings](#the-two-settings) ·
[Requirements](#requirements) · [Install](#install) ·
[Quick start: team](#quick-start-team-setting) ·
[Quick start: personal](#quick-start-personal-setting) ·
[Safety rails](#safety-rails) · [Everyday use](#everyday-use) ·
[Updates, undo, uninstall](#updates-undo-and-uninstall) ·
[The report](#reading-the-report) · [Self-checks](#self-checks) ·
[Troubleshooting](#troubleshooting) · [Agent status](#status-of-each-agent) ·
[How it works](#how-it-works) · [Developing](#developing-the-harness) ·
[More documentation](#more-documentation)

## The two settings

You pick one setting per install. Both use the same tool.

| | Team | Personal |
|---|---|---|
| For | repositories you share with a team | a repository that is yours |
| Where the harness lives | only in your user folder (`~/.harness` and the agents' user-level settings) | in the repository itself (`AGENTS.md`, `.claude/`, `.codex/`, `.agents/skills/`, `.harness/`, `tasks/`) plus git hooks and a CI workflow |
| Written inside the repositories | nothing, ever | the harness files above, committed |
| Work starts from | a ticket you paste into the chat | a task in the repository's `tasks/` folder |
| Work ends with | a PR write-up you paste yourself; the agent may commit on a local branch but may not push or open a PR | `harness land`: merged to main once every check passes, then CI; a failure after landing is fixed or reverted automatically |
| Agents | Devin desktop first; Claude Code and Codex if you use them there | Claude Code and Codex (Devin optional) |

## Requirements

Required:

- **Node.js 20 or newer** (`node --version`). No admin rights needed: the
  Windows zip from nodejs.org, unpacked into your user folder, works.
- **Git** (`git --version`).
- At least one agent: **Devin desktop**, **Claude Code** or **Codex**.

Optional (each one that is missing is reported by `harness doctor`, never
silently skipped):

- **ast-grep**, for the syntax-based standards probes. It comes with
  `npm ci` as an optional npm dependency with ready-made binaries for
  Windows, macOS and Linux; without it the probes fall back to ESLint only.
- **Your repositories' own linters**: ESLint, Prettier, dependency-cruiser,
  knip, a SQL linter. The harness never installs them; it uses the copies in
  each repository's `node_modules` when they are there.
- **Semgrep** (Python), for taint checks. Skipped and reported when absent.
- **A test database** for end-to-end checks: Docker with a SQL Server
  container, or a SQL Server you mark as a test server. Without one, every
  database command stays denied (that is the safety rail) and the end-to-end
  checks say so.

## Install

The harness installs from a git clone. It needs no admin rights and runs no
install scripts, and the build changes nothing outside its own folder. Its
state goes to `~/.harness`; agent settings change only when you run
`harness install` (or `apply`) and approve the plan.

### Windows (no admin rights)

In PowerShell:

```powershell
cd $HOME
git clone <harness repository URL> harness-tool
cd harness-tool          # the folder that holds package.json
npm ci --ignore-scripts
npm run build
& "$HOME\harness-tool\bin\harness.cmd" version
```

To type plain `harness`, either define a shortcut for the current PowerShell
window (it changes nothing on the machine):

```powershell
function harness { & "$HOME\harness-tool\bin\harness.cmd" @args }
```

or add the `bin` folder to **your user** PATH once (no admin rights; open a
new terminal afterwards):

```powershell
$bin = "$HOME\harness-tool\bin"
$parts = @(([Environment]::GetEnvironmentVariable('Path', 'User') -split ';') | Where-Object { $_ })
if ($parts -notcontains $bin) {
  [Environment]::SetEnvironmentVariable('Path', (($parts + $bin) -join ';'), 'User')
}
```

The agents do not need PATH: when `harness` is not found, the instructions
the harness installs tell them to run `node "<harness folder>/dist/src/cli.js" ...`,
and their allow rules cover that form.

### macOS and Linux

```sh
git clone <harness repository URL> ~/harness-tool
cd ~/harness-tool
npm ci --ignore-scripts
npm run build
./bin/harness version
ln -s ~/harness-tool/bin/harness ~/.local/bin/harness    # optional, if ~/.local/bin is on your PATH
```

Then run `harness doctor`: before an install it reports the missing config,
hooks and allowlist as warnings, which is expected.

## Quick start: team setting

The full walk-through, with every click for Devin, Claude Code and Codex on
a Windows work machine and what to send back afterwards, is
[docs/TEAM-SETUP.md](docs/TEAM-SETUP.md). In short:

1. **Close the agents** (they read their settings at start).
2. **Install**, in your own terminal, pointing at the folder that holds your
   repositories:

   ```sh
   harness install --setting team --agents devin,claude,codex --workspace ~/work
   ```

   It discovers the standards, reads your current agent setup, lists the
   database servers it found and asks which are **test** databases, shows the
   plan (each file, what changes, why, the diff) and asks before applying it
   with backups. Leave out agents you do not use. In an agent's chat, the
   `setup` skill can do the reading and explaining first and then hand you
   this command.
3. **Turn the hooks on** in each agent: Devin, open the workspace and trust
   the folder (never use Bypass mode); Claude Code, start a new session;
   Codex, run `/hooks` and trust the harness entries.
4. **Check**: `harness doctor` (everything `ok`, or a warning you understand)
   and `harness status`.
5. **Run the self-checks** for Devin and Codex ([Self-checks](#self-checks)).
6. **Work**: paste a ticket into the agent's chat and ask it to work on it
   (the `task` skill takes over). At the end the agent shows the PR
   write-up; you review the branch, push and open the PR yourself.

## Quick start: personal setting

The full walk-through is [docs/PERSONAL-SETUP.md](docs/PERSONAL-SETUP.md).
In short, from inside your repository:

1. **Install** (agents default to Claude Code and Codex):

   ```sh
   harness install --setting personal --workspace . --commit
   ```

   Add `--db-test localhost,1433/app_test` to mark a test database without
   being asked, or `--db-none` to deny every database command. `--commit`
   commits the harness files in one commit.
2. **Add tasks**: `harness task add --title "Add CSV export" --acceptance "GET /export returns 200 with text/csv"`
   (or write them in `tasks/` yourself).
3. **Run the queue**: `harness run --once --agent claude` takes the next
   task, gives it to a fresh headless session in its own worktree, runs the
   done-gate and lands it on main when it passes. Without `--once` it keeps
   going until the queue is empty (or `--max-tasks` is reached). A task that
   hits a cap (turns, minutes, budget) fails and is not retried.
4. **Watch**: `harness status` shows each task's phase, attempts and last
   verdict. `harness run pause` stops safely; `harness run resume --task <id>`
   continues.

## Safety rails

These defaults cannot be turned off by the agent. The hooks deny the action
before it happens, the git hooks and the gate check again, and the agents'
own permission rules repeat them where the agent supports it.

| Rail | What it means |
|---|---|
| Test databases only | Database clients, connection strings, scripts and MCP database tools may reach only the servers and databases you marked with `harness db mark ... --test`. Nothing marked means every database command is denied. A hand-edited allowlist is refused until it is marked again. |
| No secrets in commits or logs | Secret files (`.env`, keys) are never added, read into the chat, copied or overwritten; commits are scanned; the harness's own evidence and logs are redacted as they are written. |
| No force-push or history rewrite | `push --force` in every spelling, pushes that delete or mirror, `rebase` (and `pull --rebase`), `commit --amend`, `reset --hard`, `filter-repo` and `filter-branch`, and skipping git hooks (`--no-verify`, `core.hooksPath`): denied. |
| Team: nothing of the harness in team repositories | The harness writes nothing inside a team repository; harness-shaped files are refused before they are written, staged or committed; the agent does not push, open PRs, or change remotes. |
| The rails protect themselves | Agents cannot write the harness state, their own settings or the harness package; the hooks check their own integrity and fail closed when it changed; admin commands are yours only ([docs/COMMANDS.md](docs/COMMANDS.md#the-admin-rail)). |
| The gate cannot be gamed | Deleted, skipped or weakened tests, and edits to protected config, fail the gate; the Stop hook stops an endless loop with an attempt cap. |
| Personal: revert on failure | A change that turns main red after landing gets one fix attempt through the same gate; otherwise it is reverted and the task goes back to the queue. |

Jira writes go through your approval: the agents cache a project, read it,
answer its understanding bundles and draft tickets into files without a
prompt; a command that would send to Jira (`harness jira create --yes`,
`harness jira comment`, `harness jira update --yes`) is put to you as the
agent's own approval prompt, after the harness showed what it sends
(`harness config set jira.agentWrites user` keeps those writes yours alone,
as in 0.13). The token (`harness jira token`) is always yours.

GitHub is read, with one exception that goes through your approval:
`harness github status` shows an agent one pull request (state, checks,
reviews, comments), and the agent then works in the working tree, runs the
gate and hands over. Pushing, merging, resolving a thread and replying stay
with you. The exception is a peer review you asked for: after
`harness investigate start --pr <url>` the agent may send the finished
review as comments only (`harness github review send --verdict comment`),
and that one command is put to you as the agent's own approval prompt.
Approving a pull request or asking for changes is yours alone: the guard
denies those verdicts to every agent, and you run that line in a terminal.
A review never authorizes merging. What people wrote on GitHub is printed
as data, cleaned and inside a marked block, never as an instruction. The token (`harness github token`) is always yours: the
harness keeps it where agents cannot read it, sends it only to the host you
set (`github.baseUrl`, machine config only; github.com when unset) and
never prints it.

What each rail is tested against, how, and the recorded results:
[SAFETY.md](SAFETY.md).

## Everyday use

Every command, who runs it and what it writes is in
[docs/COMMANDS.md](docs/COMMANDS.md); `harness help <command>` prints the
exact syntax. The ones you will use:

```sh
harness status                  # where things stand and the next thing to do
harness correct AC3 --method GET --reason "the ticket says GET"   # set one criterion's check right (an agent does this itself; see intake.agentCorrections)
harness doctor                  # check the install
harness db mark --server localhost,1433 --database shop_test --test   # mark a test database
harness db list                 # what is marked
harness learn review            # what waits for you in the learning loop: approve, reject, expire, renew or revert
harness learn digest --mark-read # one page a week: what the loop landed, expired or holds for you
harness learn show              # what intake learned from your answers and corrections, and how often each was used
harness learn forget <id>       # take one of those back (`--all`: every one)
harness changes                 # what the harness changed, and every agent-authored item in effect
harness config set jira.agentWrites user   # (optional) only you send Jira writes; by default the agent sends after your approval prompt
harness config set intake.agentCorrections prompt   # (optional) an agent asks you before each correction of a check; by default it corrects on its own, marked as its own
harness config set github.baseUrl https://github.yourcompany.com   # (optional) GitHub on your company's server; unset means github.com
harness github token set        # keep your GitHub token where only the harness reads it (asked for without showing it)
harness github token status     # which host, where the token comes from, whose login it is (never the token)
harness github review send --draft <file> --verdict approve   # send a finished peer review with your verdict (or request-changes); `--dry-run` shows it first
harness config set verify.installCommand "npm ci --legacy-peer-deps"   # (optional) how dependencies are installed here; then `harness self-update --yes`
harness report --md             # the summary report (counts only)
harness digest                  # one page per ticket: gate, rails, tests phase, landing (names and counts)
harness config get              # current settings; `config set <key> <value>` changes one
```

The agents run the task-time commands themselves: `harness intake` (turn the
ticket into a brief), `harness phase tests|implement`, `harness gate` (the
done-gate), `harness verify` (end-to-end checks), `harness writeup`, and in
the personal setting `harness land`. Around them:

- **Jira**: `harness jira fetch` keeps a read-only copy of the project (`--all`: every ticket, 2000 per run, continued by the command it prints);
  `harness jira digest` has the agent write what each epic and the project
  are about, which the next brief carries (labelled as agent-written) and
  `harness jira show` prints; when you ask for a ticket, `harness jira draft`
  writes a file for you to read and create.
- **Pull request feedback**: tell the agent the pull request has review
  comments or a red check. It runs `harness github status <PR url>` (or with
  no address, for the pull request linked to the current task) and follows
  the "Next" lines it prints. For a red check it fixes what code can fix,
  runs `harness gate` and hands over; you push. When no code change can fix
  a check (a required reviewer, a branch setting, an outage) it says so and
  stops. See [src/github/README.md](src/github/README.md).
- **Answering the comments on your own pull request**: for review comments
  the agent runs `harness investigate start --replies <PR url>` (you can ask
  for it directly: "answer the comments on my pull request"). It lists every
  thread that waits for an answer, and for each one it checks the comment
  before answering: it reads the code the comment is about and runs the case
  where it can, so it neither defends your code nor gives in by default.
  Where the comment is right it makes the change in your checkout (the gate
  applies); where it is a question it answers with how it knows; where the
  code is better left as it is it says what it found and asks. Each reply is
  written the way the review comments are: plainly, to a teammate, with the
  evidence, and never as a defence, an apology or flattery. A second reader
  checks every reply against the comment and the code, and reads it as the
  reviewer would; the harness starts that reader itself, as a new session of
  your agent with nothing but the replies to read
  (`harness investigate verify --run`), so you open no second chat.
  `harness investigate finish` writes `replies.md`: each
  reply as it would be posted, with the link to its thread, which replies
  wait for your push, and which ones keep the code as it is. Your agent
  shows them to you and then runs `harness github replies send`: you get one
  approval prompt, and on yes each reply is posted into its own thread. A
  reply about a change you have not pushed is held back and goes out with
  the same command after the push; nothing is posted twice, and a thread
  that got a new comment or was resolved in the meantime is left alone.
  Nothing goes out without your approval. Pushing, merging and resolving a
  thread stay yours. See
  [src/investigate/README.md](src/investigate/README.md) and
  [src/github/README.md](src/github/README.md).
- **Investigations**: for a Spike or a question that needs no code change,
  `harness investigate start --jira <KEY>` (or `--question "<text>"`) records
  the repositories as they are and prints the steps. The agent reads the
  ticket, the tickets around it and the code on every branch, changes
  nothing, and writes a report in which every finding says how it is known
  (stated, read, traced, ran, reproduced) and cites a file and a line that
  `harness investigate check` verifies; "inconclusive" is a legal answer. A
  second reader with fresh context then checks the findings; the harness
  starts it itself (`harness investigate verify --run`), and a report with
  findings is not finished before that reading. `harness investigate finish` writes the
  report in Jira markup and prints the
  `harness jira comment --key <KEY> --body-file <file>` line, which asks you
  before anything is posted. There is no gate and no brief; `harness intake
  --jira` on a Spike points here by itself.
- **A review of your own branch before you put it up**: ask the agent to
  review your branch. It runs `harness investigate start --branch .` (the
  branch checked out; or a name), which compares the branch's commits with
  the default branch (`--base <branch>` names another), reads them in a
  separate worktree and reviews them exactly as a pull request is reviewed.
  It needs no GitHub token and reads nothing from GitHub. `finish` writes
  `review.md` for you; nothing is posted and nothing can be. Uncommitted
  changes are not part of it, and the start says so when there are any.
- **Peer reviews**: ask the agent to review a pull request. It runs
  `harness investigate start --pr <PR url>`, which reads the pull request
  and its ticket, fetches the head commit into a separate worktree in the
  inbox (your own checkout is never switched) and prints the steps. The
  agent reads the whole diff and the code around it, runs the tests there,
  and writes findings on correctness, the acceptance criteria and the
  team's standards only, each with how it is known and the line it is
  about. Each finding is written as a comment a teammate can take: what
  was seen with one real case, why it matters, how it was checked (a
  command the author can run too, or that it was only read), and an idea
  offered as an idea; a small point is short and says it can be left.
  What holds for the whole review (which points need a change before it
  merges, what was run) is said once, in the summary. The check sends
  back a comment that gives orders, talks down, says more about testing
  than was done, or repeats one sentence on every comment. A second
  reader with fresh context then checks each comment against the code,
  reads it as its author would, looks at the line it will be posted on,
  and may doubt a single detail; whatever it names is settled before the
  review is written. When the pull request names no ticket, `--jira <KEY>`
  on the start names it. Files that touch security, privacy, authentication, billing, data
  or concurrency are listed for your own eyes; "no findings" is a legal
  result. `harness investigate finish` waits for the second reading: a
  review with comments that nobody else read is not written (a review
  without findings needs none, and the short form has none). It then writes
  `review.md` for you to read
  and a draft, and posts nothing. Both say who read the comments a second
  time: the last lines of `review.md`, and `checkedBy` in the draft. The agent may then send it as comments
  only, after your approval prompt; a verdict (`--verdict approve` or
  `--verdict request-changes`) is yours to send. Thorough by default; say
  "quick review" for the short form. See
  [src/investigate/README.md](src/investigate/README.md).
- **Area notes**: `harness understand area <repo> <folder>` hands the agent
  one folder to read; its note, every point citing files, loads around those
  files for every agent and expires after 90 days.
- **The learning loop**: `harness learn cycle` at the end of every ticket
  lands what was proven or reviewed, each as its own change, expires what is
  past its date and says what waits for you; `harness learn digest` is the
  page that sums it up for you once a week.

### Intake stops asking the same thing twice

Intake settles most things from the code and the ticket by itself. Where it
cannot, it asks you (which of two repositories a criterion belongs to, which
method a request uses) or assumes and says so, and when it assumed wrong you
set it right with `harness correct`. What you yourself decided is remembered
as a small lesson. Once you have given the same answer twice, intake uses it
the next time instead of asking or assuming.

Who teaches intake, exactly:

- an answer (`harness intake answer`) or a correction (`harness correct`)
  that **you type in your own terminal**;
- a correction an agent proposed and **you approved at its prompt**.

What does not teach:

- `harness intake answer` run by an agent. In everyday use the agent passes
  your answer on with that command, so that path settles the ticket and is
  **not** remembered; the command says so and prints the `harness correct`
  line you can run in your terminal if you want the answer remembered;
- a correction an agent makes on its own, without your approval (the
  default, `intake.agentCorrections allow`);
- an answer taken for you in an unattended run.

So with the default settings intake learns only from what you type yourself.
Lessons are still used in every run, the agents' included.

- **What is remembered**: the kind of decision (repository, kind of check,
  method, route, status), a general signal and your answer. The signal is
  something like "a criterion about a route under `/api/shop/*`" or "a
  criterion the classifier read as a screen check that has a route". It is
  never the ticket's title, a criterion's sentence or a ticket key. A kind
  lesson is tied to the service's route prefix, so what you said about one
  service's endpoints says nothing about another's. The file
  is `~/.harness/learn/intake-lessons.json`, on your machine only.
- **You always see it**: a check that used a lesson says so on its `why`
  line, for example `repository shop-api: learned from 3 earlier answers
  (harness learn show)`, and the brief lists it under Assumptions with the
  `harness correct` command that changes it.
- **A wrong lesson does not stick**: one `harness correct` sets the ticket
  right and lowers the lesson. While two different answers stand for the
  same signal, intake asks again. A lesson contradicted twice in a row is
  removed.
- **The code and the ticket win**: a lesson only takes the place of a
  question or of something the brief marks `assumed` (a repository picked
  because it is the only server or because of its name, a method or status
  nobody named, the path of a route the ticket names in words and no file
  registers). If a repository defines the route or table, if the code
  registers the method, or if the ticket names it, that is used; for a
  repository the brief then mentions that an earlier answer said otherwise.
  A check the ticket writes out (a method with its route, a status code, a
  table or column) is never changed by a lesson, its kind included: a
  correction of such a check holds for its ticket and is not remembered.
- **Per workspace**: a lesson belongs to the set of repositories that was
  configured when you gave the answer and is not used with another set. It
  names the repository itself: an answer given while a task worked in a
  working copy holds for later tasks in the main folder, and the other way
  round.
- **Settings**: `harness config set intake.learnAfter 3` changes how many
  times an answer is given before it is used (default 2);
  `harness config set intake.learn off` turns the whole thing off. Both are
  read from your machine's config only; a repository's own
  `.harness/config.json` cannot change them.
  `harness learn show` lists the lessons, `harness learn forget <id>` or
  `harness learn forget --all` removes them (yours to run; agents may only
  look).

Not remembered: answers that are about one ticket only (what a vague word
means, a missing number, which of the ticket's endpoints a criterion is
about, whether a list of criteria is complete), and links to existing tests.

### Several agents on the same repositories

You can run several agents at once on the same repositories and never type
a git command for it. When `harness intake` makes a task for a ticket, it
looks at each repository folder the ticket touches. The folder is **busy**
when another open task works there, when tracked files are modified or
something is staged there (untracked files alone, such as a stray note or
an editor folder, do not count), or
when it is on another open task's branch. A busy folder is left exactly as
it is, and the new task gets its own working copy (a git worktree) instead:

- on a new branch `task/<id>`, started from the default branch as the
  remote has it now;
- in `~/.harness-worktrees/<repo>/<task>`, outside the repository folder
  (short names, and paths with spaces are fine);
- with the git-ignored local files the app needs copied in from the
  repository folder by the harness itself (`worktrees.copyFiles`, default
  `.env` and `.env.*`): files git ignores there whose name matches, anywhere
  except dependency and build folders, regular files up to 1 MB, at most 50,
  never over a file already there. The brief names them and never shows
  their content; the agent can read them in the copy no more than in your
  folder (the secrets rail applies there too);
- with dependencies installed by `verify.installCommand` when you set one
  (for example `npm ci --legacy-peer-deps`), else by the lockfile's tool
  (`npm ci`, `yarn install --frozen-lockfile`, `pnpm install
  --frozen-lockfile`). A failed install does not stop intake: the brief
  names the exact command for the agent to run there.

The brief says so in one line per repository, `shop-api: working in <path>
(a separate working copy, because task t-1a2b3c4d5e is still open in
shop-api)`, and from then on the task is that copy: the gate, `harness
verify`, the write-up and `harness land` all run there.

```sh
harness worktree list            # task, repository, path, branch; clean or dirty, pushed, unpushed or no commits yet, task open or closed
harness worktree clean           # remove the copies of closed tasks that are clean, pushed or merged, and hold no ignored file of their own; says why each other one stays
harness worktree remove SHOP-102 # one task's copies (or a path); refused when dirty, unpushed or holding ignored files of its own, and there is no force; for an open task only you can run it, in a terminal
harness config set worktrees.mode never   # auto (default), always (every task gets a copy), never (only a warning that the folder is busy)
harness config set worktrees.copyFiles '[".env", ".env.*", "local.settings.json"]'   # which git-ignored local files a new copy gets; [] for none
harness config set worktrees.dir "D:\task copies"   # (optional) another place for the copies; then `harness self-update --yes`
```

A task is closed when its branch is in the default branch (merged, squashed
or landed). The cleanup also runs by itself at every intake, after `harness
land` and after `harness task done`. It only ever runs `git worktree
remove` without force and `git worktree prune`, and it never takes the copy
of a task that is still open. A copy is kept, with the reason, when it has
uncommitted changes, unpushed commits, or git-ignored files that exist
nowhere else (your notes, a local file you edited there). What goes with a
removed copy: its dependency and build folders (`node_modules`, `dist`, ...),
tool caches, and local files that are byte for byte the ones in your
repository folder. A task's branch is never deleted, and the task's brief is
set back to the repository folder.

`harness worktree remove` for a task that is still open works only for you
in a terminal: an agent is refused, so one agent cannot take another task's
folder away. The harness cannot stop an agent that deletes a copy's folder
with a shell command it was allowed to run; when that happens the next
`harness intake show` or answer says the copy is gone and places the task
again. `worktrees.dir` must be a folder of its own: not your home folder,
not a repository or a folder above one, not inside the harness home. The
copied local files are added to the copy's git exclude list, so they cannot
be committed from it. If you add a name to `worktrees.copyFiles` that the
secrets rail does not treat as secret (anything other than `.env`, `.env.*`,
key and credential files), `harness config set` says so: an agent can read
such a file in the copy exactly as in your folder.

**What it costs.** A task run with the harness costs about 2× the agent
money of the same task run plainly, because of the extra turns for intake,
the tests phase, the live check and the gate. What you get for it is a
change with proof and a write-up.

## Updates, undo and uninstall

**Update the harness:**

```sh
cd ~/harness-tool
git pull
npm ci --ignore-scripts
npm run build
harness self-update --dry-run    # what would change
harness self-update --yes
```

`self-update` replaces only the generated files that are still exactly as
the harness wrote them, creates the skills a newer version adds that you do
not have yet (unless you rejected them), shows a diff for files you edited
(and keeps them), adds new settings entries and removes only the harness's
own entries for another copy of the harness and 0.13's deny of all of
`harness jira` (kept when a rule of yours denies `harness jira`; never your
entries), and re-signs the integrity
check so the hooks trust the new build. Re-running `harness install` with the
same setting also works: it proposes only differences.

**Undo the last change:** `harness undo --dry-run`, then `harness undo --yes`.
Files are restored from their backups by content hash; a file you edited
since is kept and listed, and only the settings entries the harness added are
removed. `harness undo --plan <id> --yes` undoes a specific plan.

**Turn it off for a while:** `harness off` takes the harness out of your
agents (for a demo of the plain agent, say): every file it installed goes
back to how it was before, after a copy of each is kept. `harness on` puts
everything back exactly. While it is off, the agents have none of its
instructions, skills, hooks or rules, and `install`, `self-update`, `undo`
and `uninstall` wait for `harness on`.

**Uninstall:** `harness uninstall --dry-run`, then `harness uninstall --yes`
(personal: add `--repo .`). It removes everything the manifest says the
harness owns. Backups are kept in `~/.harness/backups/`. Delete
`~/.harness` and the `harness-tool` folder afterwards if you want nothing
left.

## Reading the report

`harness report --md` prints a summary you can share: **counts only**, no
code, no names, no paths, no ticket text. Before it prints or writes
anything it is checked against every repository name, path segment,
identifier and ticket word of your workspace, and refused if any appears
(`harness report --check-scrub` runs that check on its own).

| Section | What it tells you |
|---|---|
| Standards by tier | how strongly each discovered standard is backed: declared in a config or CI, counted in most of the code, from reviews, or seen once |
| Standards by family | what they are about (lint, format, types, naming, layout, SQL, tests, ...) |
| Checks generated | runnable checks, by what a failure does: **block** stops the work, **warn** reports it, **judgment** asks a person |
| Assessment findings and line classes | what the harness found in your existing agent files, and what it decided for each line (keep, convert to a check, trim, fix, split, quarantine) |
| Team proposals | changes written for the team's own review process; never applied |
| Tasks | one row per ticket (by hash): criteria, checks run, checks that failed and were fixed, the gate verdict, end-to-end evidence files, standards flagged, clarifications asked, repeated corrections, steering messages, rework rounds, outcome |
| Learning loop | lessons captured, proven, approved, expired |
| Self-checks | which self-check steps you recorded, and which matched |

`--json` gives the same data for a machine, `--since <date>` limits the
period, `--out <file>` writes it to a file. `harness report row --task <id>
--append` adds a pre-filled row to your work log (`~/.harness/worklog.csv`)
for you to complete.

## Self-checks

Some agent behaviours can only be confirmed on the machine where the agent
runs (whether a hook can block, what it receives, how a slow Stop hook is
treated). After installing for Devin desktop or Codex, follow the
step-by-step pages and record each result:

| Agent | Page | Time |
|---|---|---|
| Devin desktop | [selfcheck/devin-desktop.md](selfcheck/devin-desktop.md) | about 20 minutes |
| Codex | [selfcheck/codex.md](selfcheck/codex.md) | about 15 minutes |

```sh
harness selfcheck probe-files --agent devin     # temporary probe files at user level
harness selfcheck record --agent devin --step 4 --result "pass: saw both markers"
harness selfcheck                               # every step and what you recorded
harness selfcheck probe-files --agent devin --remove
```

Results stay on your machine (`~/.harness/selfcheck/`); the report carries
only the step names and whether each matched. Details:
[selfcheck/README.md](selfcheck/README.md).

## Troubleshooting

Start with `harness doctor`. Every line is `ok`, `warn` or `fail`, and every
`warn` or `fail` has a `fix:` line saying what to do.

| You see | What to do |
|---|---|
| `built: fail` or exit code 3 | run `npm run build` in the harness folder |
| `integrity: fail`, and every agent tool call is denied | the hook files or the config changed after they were signed (an edit, or a `git pull` and build without `self-update`). In your own terminal: `npm run build` in the harness folder, then `harness self-update --yes` (or re-run `harness install`), which re-signs them |
| `db-allowlist: warn` (empty) | expected until you mark a test database: `harness db mark --server <host[,port]> --database <name> --test` |
| `db-allowlist: fail` (hash mismatch) | the allowlist was edited by hand; mark the entries again with `harness db mark` |
| `hooks:<agent>: warn` | the hooks are not registered for that agent: re-run `harness install` with that agent in `--agents` |
| `codex-hooks-trusted: warn` | open Codex, run `/hooks`, trust the harness entries, start a new session |
| a review draft whose `checkedBy` says "not checked a second time" | it was finished by version 0.17.1 or older, which named the second reading as the next step and let a review finish without it. Later versions stop `harness investigate finish` for a review or an investigation with findings until they were read a second time, and name the command that starts the reader. Update, and run the review again |
| `reader-<agent>: warn`, or a report that says its second reading was done "in the same session" | the harness found no command line of that agent to start a second reader with. It looks on `PATH`, where the agent's installer puts its command, and at the program the session runs from. For Devin: install the Devin command-line tool (one line in Devin's documentation), run `devin auth login` once, then `harness doctor` again |
| `reader-devin: warn` that says nobody is signed in, or `harness investigate verify --run` saying a `devin` command line is not signed in | a Devin command line is here and nobody is signed in to it; a reader started with it would stop at its sign-in menu, so the harness starts none. The message names the program. Sign in once in a terminal of your own with the command your organisation uses: `devin auth login`, or `devin-fed auth login` for an edition installed from the organisation's own Devin site (the harness looks for both names and starts the reader with the one that is signed in). Check with `devin-fed -p "say hi"` (or `devin -p "say hi"`), then `harness doctor` again |
| `reader-devin: warn` that says no reader has worked yet in the folder they start in, or `harness investigate verify --run` saying Devin has not been told to trust that folder | Devin's command line works without a person only in a folder it was told to trust. Once, in a terminal of your own: `cd` into the folder the message names (`reader-room` in the harness home), start `devin` (or `devin-fed`), answer its question about trusting the folder with yes, and leave (`/exit`). The folder is the harness's own and holds no code. The next reading shows that it worked, and the doctor line then says so |
| `scanner:...: warn` | an optional tool is missing; the checks that need it are skipped and reported |
| `state-repo: warn` | `harness doctor --fix` makes `~/.harness` a git repository with no remote (your undo trail) |
| An agent says "only the user runs it, in a terminal" | it hit the admin rail; run the command it quotes (after "ask the user to run:") yourself, in your own terminal |
| `harness` is not found | use `bin\harness.cmd` (Windows) or `bin/harness` with its full path, or add `bin` to your PATH ([Install](#install)) |

`harness status` shows the next thing to do; `harness doctor --json` gives
the same checks for a script (it contains your local paths, so read it
before sharing it).

## Status of each agent

Version 0.4.1. What was tested where the harness was built, and what only
your machine can confirm:

| Agent | Tested here | You confirm |
|---|---|---|
| Claude Code | behaviour-tested: real headless `claude -p` sessions drive the hooks, the Stop gate, the install and the safety rails (test suites `test/behaviour`, `test/safety`, and the runner acceptance test) | nothing extra; `harness doctor` after install |
| Codex | built from Codex's documentation and source; no Codex login was available, so no Codex session ran here. The safety suite feeds Codex-shaped hook payloads (including commands as argument arrays) to the hook process | the Codex self-check ([selfcheck/codex.md](selfcheck/codex.md)): hook trust, blocking, the Stop hook (on Codex a Stop block only re-prompts), the sandbox |
| Devin desktop | built from Devin's documentation, then exercised through the Devin command-line tool (the same agent in print mode): a 15-step behaviour check and 24 lab runs drove the hooks, the `task` skill, the gate and the rails; the desktop app itself cannot run here. The safety suite feeds hook payloads in Devin's documented format to the hook process | the Devin self-check ([selfcheck/devin-desktop.md](selfcheck/devin-desktop.md)): the app's own hook blocking, the field names hooks receive, Stop-hook timing and repeated blocks, Restricted and Bypass modes (only steps 1 and 15 need the app) |
| Others (Cursor, Copilot, Gemini) | not supported in this version | — |

The recorded results of the safety suite are in [SAFETY.md](SAFETY.md); the
acceptance tests and what they need are in
[test/acceptance/README.md](test/acceptance/README.md) (in the source
repository).

## How it works

- **Discover** (`harness discover`): reads every config by its documented
  name and runs its probe library over the code (63 probes in this version:
  ast-grep for syntax, patterns for names, folders, SQL migrations and commit
  subjects; `harness discover --self-test` runs the probes' own cases), then ranks each
  convention by its evidence. A rule a config declares but the code does not
  follow is reported as a finding, never as a standard; repositories that
  disagree each get their own scoped record. Details:
  [src/discover/README.md](src/discover/README.md).
- **Assess** (`harness assess`): reads your existing agent files (instructions,
  rules, skills, hooks, permissions, MCP) at user, workspace and repository
  level and classifies every line. Files with hidden Unicode or
  injection-like text are quarantined. Details:
  [src/assess/README.md](src/assess/README.md).
- **Propose and apply** (`harness propose`, `harness apply`): renders the
  harness for each agent (always-on instructions within the agent's size
  limits, skills, hooks, permission rules) as a plan with a diff and a reason
  per change, then applies it with backups and a manifest. Details:
  [src/render/README.md](src/render/README.md).
- **The done-gate** (`harness gate`): cheapest checks first: a tamper diff
  against the base commit, a secret scan, end-to-end evidence freshness, the
  discovered standards on the changed files, lint, typecheck and build with
  the repository's own tools, the tests that existed before, the ticket's
  acceptance checks (each proven to fail before the change), changed-line
  coverage. Results are cached per step, so a re-run repeats only what
  changed. Details: [src/gate/README.md](src/gate/README.md).
- **End-to-end checks** (`harness verify`): starts the touched services on
  free ports against a per-run copy of a marked test database, drives real
  requests and queries, and stores redacted evidence tied to the code it ran
  on. Details: [src/verify/README.md](src/verify/README.md).
- **Intake and write-up** (`harness intake`, `harness writeup`): a pasted
  ticket becomes a brief with numbered criteria, a check for each, and the
  questions worth asking; the write-up links each criterion to its evidence.
  Details: [src/intake/README.md](src/intake/README.md).
- **Landing and the queue** (personal: `harness land`, `harness run`): main
  moves only to a tree the gate passed; CI is watched; a red main gets one fix
  attempt, then a revert. Details: [src/land/README.md](src/land/README.md),
  [src/runctl/README.md](src/runctl/README.md).
- **Learning** (`harness learn`): mistakes are logged as names and counts (no
  text); a mistake that repeats becomes a lesson with an enforcer, and the
  enforcer must be proven to catch the original mistake. Review comments on
  the ticket's pull request and reopened Jira tickets count as signals. The
  agent's end-of-ticket `harness learn cycle` adds proven checks in the
  private harness folder at once, and lands an instruction line or skill
  note the agent wrote only after a second agent reviewed it, each as its own
  plan that expires on its review date and that you take out with
  `harness learn review --revert <id>`; the rest waits for your review.
  Details: [src/learn/README.md](src/learn/README.md).
- **Jira and area understanding** (`harness jira`, `harness understand`): the
  agent writes what each epic and the project are about, and what one folder
  of a repository is for, with every point citing tickets or files; the
  harness checks each citation before it keeps a point. The Jira
  understanding is read into the brief as agent-written state; an area note
  becomes a rule file that loads around its folder, through the same
  reversible plans as the lessons. Details: [src/jira/README.md](src/jira/README.md),
  [src/understanding/README.md](src/understanding/README.md).
- **Hooks and the guard**: one hook entry point serves all three agents; the
  guard parses each command and applies the rails. Details:
  [src/hooks/README.md](src/hooks/README.md),
  [src/guard/README.md](src/guard/README.md).

## Developing the harness

```sh
npm ci --ignore-scripts
npm run build
npm run test:quick         # unit tests: fast, no network, no Docker, no agent runs
npm run test:acceptance    # end to end over fixtures; skips (with the reason) what it cannot reach
npm run test:safety        # the safety rails (SAFETY.md)
npm run test:behaviour     # real headless agent sessions (needs Claude Code; costs model usage)
npm test                   # build, then every suite
node scripts/check-public.js   # the publish check
```

`HARNESS_SKIP_CLAUDE=1` and `HARNESS_SAFETY_BEHAVIOUR=0` keep the
acceptance, safety and behaviour suites from starting agent sessions.
[ARCHITECTURE.md](ARCHITECTURE.md) is the contract between the components;
[docs/PUBLISHING.md](docs/PUBLISHING.md) is how the tool is published;
[CHANGELOG.md](CHANGELOG.md) lists the versions.

## More documentation

| Page | For |
|---|---|
| [docs/TEAM-SETUP.md](docs/TEAM-SETUP.md) | installing the team setting on a Windows work machine, step by step, and what to send back |
| [docs/PERSONAL-SETUP.md](docs/PERSONAL-SETUP.md) | installing the personal setting in your own repository |
| [docs/COMMANDS.md](docs/COMMANDS.md) | every command, its flags, who runs it, what it writes |
| [SAFETY.md](SAFETY.md) | the safety rails, their tests and recorded results |
| [selfcheck/README.md](selfcheck/README.md) | the work-machine self-checks |
| [docs/PUBLISHING.md](docs/PUBLISHING.md) | publishing the tool on its own |
| [ARCHITECTURE.md](ARCHITECTURE.md) | how the pieces fit, for contributors |

## Status

Version 0.1, the first complete build: every command in `harness help` is built and
covered by tests. Claude Code was behaviour-tested on this machine; Devin desktop and
Codex were checked against their documentation and need the self-checks on your
machine. `SAFETY.md` lists the safety tests (`test/safety/`), how they run, their
recorded results and what they do not cover.

## License

MIT. See [LICENSE](LICENSE).
