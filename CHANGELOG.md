# Changelog

All notable changes to the harness. Versions follow semantic versioning; the
version is in `package.json` and `harness version` prints it.

## 0.17.5 (2026-12-16)

- **`harness off` and `harness on`.** For a live demo of the plain agent:
  `harness off` keeps a copy of every file the install wrote, then puts each
  one back the way it was before the install (in a settings file, only the
  harness's own entries are taken out); `harness on` puts back exactly what
  was there. A settings file changed while off (an "always allow" given
  during the demo) keeps what was added; any other file changed while off
  gets its copy back and the changed version is kept and named. While off,
  `install`, `apply`, `self-update`, `undo` and `uninstall` refuse with the
  way back, `status` and `doctor` say it is off, and the guard keeps both
  commands the user's.
- **The finished review's files are handed to the user.** On the laptop a
  review finished and the agent did not say where the review and the draft
  of the comments were: `finish` prints both paths, but told the agent only
  to show the verdict and the findings. Now it tells the agent to give the
  user both paths written out in full, and to run the preview of what
  would be posted (`harness github review send ... --dry-run`, which posts
  nothing) and show what it prints. A review of a local branch: the path of
  its review file.

## 0.17.4 (2026-12-16)

- **A review can be run again after its worktree could not be removed all
  the way.** On a Windows laptop the same pull request was reviewed a second
  time, and `harness investigate start --pr` stopped: the folder where the
  pull request's files go (`pr-head` in the inbox) was still there from the
  first review and was not a git worktree any more, and the command asked
  for it to be removed by hand. The agent left it, so the report check then
  failed ("The PR worktree is not there") and no second reader was started.
  On Windows a folder that a program still stands in cannot be removed, so
  the removal at `finish` had left it. Now the harness clears it itself:
  `start` empties a folder at that place that is not a worktree and adds
  the worktree; `finish` and `close` empty the folder themselves when git
  cannot remove it all the way, and clear the entry git keeps. An empty
  folder may stay; a worktree is added into it. The harness still will not
  empty a link, a repository of its own, or a worktree another repository
  keeps, and says which it is. When an entry cannot be removed because a
  program still uses it, the message says to close that program and run
  the same command again.
- **A reader from hours ago is no longer taken for the current one.** On
  that laptop, after the update, `harness investigate verify --run` said "A
  second reader is on its way already (a devin session, started 146 min 15 s
  ago)" and then reported that reader's failure (ended at the 20 minute
  limit, at Devin's sign-in menu). It was the reader an earlier version had
  started with a command line nobody was signed in to; its result had never
  been taken. The agent took the failure for the current one and did the
  second reading in its own session, so the new reader was never started.
  Now a reader that ended without verdicts more than ten minutes ago is
  said to be past in one line, and a new reader is started in the same
  call.
- **One failed reader does not end the separate reading.** The message for
  a reader that brought no verdicts named two next steps side by side:
  start it again, or do the reading the other way. An agent took the other
  way at once. Now the first failure names one next step, the same command
  again, as the agent's own step; the other way is named once a second
  reader in a row has failed as well.

## 0.17.3 (2026-12-15)

- **The agent waits for the second reader itself.** On a laptop a Devin
  reader was still reading after 13 minutes, and the session that started it
  ended its turn and left the finish to the user. The "still reading"
  message of `harness investigate verify --run` now names the latest moment
  the harness ends the reader (20 minutes after its start) and says that the
  waiting is the agent's own step: run the same command again until it brings
  the answer, and do not hand the step to the user.
- A reader that is ended at the time limit: the message shows the last thing
  the session printed, or says that it printed nothing, so a session that
  waited for an answer nobody could give is told from one that was slow.
- **A command line nobody is signed in to is named at once.** On that laptop
  the Devin command line was installed and not signed in: the reader the
  harness started stopped at Devin's sign-in menu ("How would you like to log
  in?") and sat there until the 20 minute limit. Now, before a Devin reader is
  started, the harness asks `devin auth status`; when it says "Not logged in"
  no reader is started, and `harness investigate verify --run` says so within
  a second and names the one step, which is the user's: `devin auth login`
  in a terminal of their own. A reader that shows the sign-in menu all the
  same is ended as soon as the menu is seen, with the same message. `harness
  doctor` says it before a reading is due: `reader-devin` is a warning when
  nobody is signed in, and says "signed in" when somebody is.
- **An organisation's edition of Devin (`devin-fed`) is found and used.** On
  that laptop the command-line tool in use is `devin-fed`, installed from the
  organisation's own Devin site and signed in. The harness looked for `devin`
  only, found another program of that name that nobody is signed in to, and
  started that one. Now every command line of the agent is a candidate, under
  each name it goes by (`devin`, `devin-fed`): on `PATH`, where an installer
  puts it (on Windows every folder under `%LOCALAPPDATA%\devin`, and the
  folders of the user's own `PATH` as Windows keeps it, for an app that was
  started before the install), and as the program the session runs from.
  Each is asked `auth status`; the reader is started with one that says
  somebody is signed in, else with one that says neither way, and never with
  one that says no. A reader that stops at the sign-in menu all the same is
  ended and the reading goes on with the next candidate. The messages and
  `harness doctor` name the program and the command to sign in with
  (`devin-fed auth login` for that edition).
- **Devin's readers start in one folder that is trusted once.** Devin's
  command line refuses to work without a person in a folder it was not told
  to trust ("Refusing to run in an untrusted workspace"), and the folder of a
  review is a new one each time. Every Devin reader now starts in one folder
  of the harness's own (`reader-room` in the harness home: one note, no code,
  no settings) and is given the full path of everything it reads. The user
  tells Devin once that this folder is trusted: `cd` into it, start `devin`
  (or `devin-fed`), say yes to its question, leave. When Devin refuses the
  folder, `harness investigate verify --run` says so at once with that step.
  `harness doctor` makes the folder and names the step (`reader-devin` is a
  warning) until a reader has worked there. The harness passes no switch
  that skips Devin's check.

## 0.17.2 (2026-12-15)

- **A review is not finished without its second reading.** A review of a
  pull request on a laptop ended with `"checkedBy": "not checked a second
  time"` in its draft. The check named the second reading as the next step,
  and `harness investigate finish` did not wait for it, so an agent that went
  straight to the finish, or whose reader brought nothing, finished all the
  same. Now `finish` stops a review or an investigation that has findings
  nobody read a second time (`no-second-reading`, as a round of replies
  already did) and names the one command that starts the reader:
  `harness investigate verify <id> --run`. When no reader can be started,
  that command names the other way, and the finished files say who read.
- The steps that `harness investigate start` prints end with that path: the
  check, the second reading the harness starts itself, then the finish.
- Where there is no second reading, the finished files say why and no
  longer "not checked a second time": "none needed (there are no findings)"
  for a report without findings, "none (a quick review has none)" for a
  quick review. This is the last line but one of `review.md` and of the Jira
  text, and `checkedBy` in a review's draft.

## 0.17.1 (2026-12-15)

- **The second reader is found where `PATH` does not show it.** A report on
  a Windows laptop with the Devin desktop app said its second reading was
  done "in the same session" because no `devin` command was on `PATH`.
  `harness investigate verify --run` now looks for the agent's command line
  in three places: on `PATH`; where the agent's own installer puts it (Devin:
  `%LOCALAPPDATA%\devin\cli\bin\devin.exe` and the version folders beside
  it, `~/.local/bin/devin` and `$XDG_DATA_HOME/devin/cli/_versions/`
  elsewhere, the newest version first); and the program the calling session
  itself runs from, when it carries the agent's name and is a command line (a
  desktop app of that name is passed over: it would open a window). Found
  anywhere but on
  `PATH`, the command says where. Found nowhere, it says what was looked at
  and what brings the command (for Devin: its command-line tool, signed in
  once with `devin auth login`).
- `harness doctor` has a line `reader-<agent>` for each installed agent: ok
  with the program a second reader would be started from, or a warning with
  the way on. A warning, never a failure: without the command the second
  reading is done by a subagent or in the same session, and the report says
  which.
- The guard refuses a harness command with `XDG_DATA_HOME` or `LOCALAPPDATA`
  set in front of it, as it does for the home folders: the reader's program
  is looked for under them.
- Not tested: Windows and the Devin desktop app. The folders are the ones in
  Devin's own install scripts (read 2026-12-15); the walk up from the running
  process was run for real on Linux and as text for macOS and Windows.

## 0.17.0 (2026-12-14)

The replies release. Your agent answers the comments on your own pull
request: it checks each comment, makes the change where the reviewer is
right, drafts a plain reply for each thread, has the replies read by a
second agent that the harness starts itself, and posts them into their
threads once you approve the one command that sends them. Tested against a
stand-in for GitHub's API; not yet on a GitHub Enterprise server or on
Windows.

- New: `harness investigate start --replies <PR url>` drafts the replies to the comments on your own pull request. It lists every thread that waits for an answer (inline threads, the text of a review, conversation comments), and for each one the agent checks the comment before it answers: it reads the code the comment is about and runs the case where it can, so it neither defends your code nor gives in by default. A suggestion is checked like a claim: before the agent takes it, it names one case where the code would behave differently after the change and tries that case on a copy.
- Each thread gets one of five outcomes. `[changed]`: the comment is right, the change is made in your checkout and the reply says what it does now. `[answer]`: a question, answered with how it is known. `[kept]`: checked and better left as it is; the reply gives what was found and asks. `[ask]`: one clear question back. `[none]`: no reply is needed, with the reason for you.
- Replies are worded as the review comments are: plainly, to a teammate, with the evidence. `harness investigate check` sends a reply back, with a way to say it instead, when it defends ("as I said", "if you look at"), apologises or runs the work down ("my bad"), flatters ("great catch", thanks on every reply), gives the reviewer an order ("See line 12."), only says "Done.", keeps the code without leaving the reviewer room, answers from reading without saying so, runs over 120 words, points at another reply, speaks of you as somebody else ("I asked the author to decide"), or has a label or a description in front of it ("Reply:", a file name as a heading).
- A reply that says something changed must cite a line of a file that really differs from the pull request. A reply about a change you have not pushed yet is marked "post after you push". A change that was run names its test in the reply, so the reviewer can run it too; a run of the agent's own (a script, a stand-in server) is shown under "## Checked" and told in words.
- The second reader checks each reply against the comment and the code, says what part of the comment the reply leaves unanswered, looks for a case where a change does more than the comment asked without the reply saying so, and reads it as the reviewer would. If the code a reply cites changes after that reading, the reply is read again. The reader takes the thread and the tone first, before any code: it writes down what the comment asks, point by point, and reads the reply against that list.
- Another second reading reads only what is new or changed, in a review and an investigation as well. A finding or a reply that held with nothing to change keeps its verdict and is not shown to the next reader, so a round of fixes comes to an end and each reading costs only what changed.
- `harness investigate finish` writes `replies.md`: each reply as it would be posted, with the link to its thread and the first words of the comment, and at the top what to decide first, what to read first, what to post only after you push, and which replies say what the ticket states when the tool did not read the ticket (that part is yours to check). The finish itself posts nothing; posting is the next bullet. Resolving a thread, pushing and merging stay with you.
- New: `harness github replies send` posts the finished replies for you, with your approval. After the finish your agent shows you the replies and runs the command; you get one approval prompt, and on yes each reply goes into its own thread (an inline thread gets a reply in that thread; an answer to the text of a review or to a conversation comment goes into the conversation with one quoted line that says which comment it answers). Declined, nothing is posted. A reply about a change you have not pushed is held back and goes out with the same command after your push, once the pull request really has the change. A thread that got a new comment, was edited or resolved in the meantime is left alone, and the send says why. Nothing is posted twice: each reply goes on record when GitHub took it, after a lost answer the next run looks at the pull request first, and a reply you pasted by hand is found and not posted again. An answer in the conversation is held when you wrote there after the comment it answers, because the conversation has no thread that would tell whether it is answered. Only the checked replies go out, and only under your name: the send posts the draft the finish wrote and refuses one that was changed afterwards, a round whose code changed after the second reading, a token that belongs to another account than the pull request's author, and a closed or merged pull request. The quoted line stands in a code span, so it notifies nobody. An agent's send names its round, so the prompt shows you which one goes out. `--dry-run` shows exactly what would be posted. Your GitHub token needs write access to pull requests for this (a classic token: `repo`; a fine-grained one: "Pull requests: read and write"). Resolving a thread, pushing and merging stay with you.
- A new comment starts a new round; a push without a new comment does not. With nothing waiting, the start says so.
- `harness github status` now sends the agent to this command for review comments, and the always-on line reads "PR feedback: `harness github status <PR url>`, then follow its Next lines; never push, merge or reply yourself." (ten bytes more).
- Reply mode was read by two independent reviewers (one for mistakes, one for what a hostile comment or a hasty agent could do) and run again by fresh agents of three model sizes on a pull request none of the rules had seen. What they found is fixed:
  - **A reply stays on its thread.** A round keeps its thread numbers when it is started again, a thread that appears later gets the next free number, and a comment edited after the second reading is read again.
  - **Agreeing is checked too.** Before a reply says the reviewer is right, the agent tries the comment's own example against the code the reviewers saw. A question gets an answer, not a code change, unless the answer shows the code breaks the ticket or a team rule. When two reviewers want different things the agent does not choose: it is an open question for you. A reply that says "you are right on both points" and then that one of them was so already is sent back: it agrees with the part that was right, by name. An example taken from the ticket is named as the ticket's, not told as something that was seen.
  - **No promises in your name.** A reply that says what will be done later ("I will ask the team", "I'll fix this in a follow-up") is sent back: a reply says what stands now.
  - **Old tests are shown to you.** A change that needs another result in a test that was there before is declared, and `replies.md` names those test files at the top, to look at in the diff before you push.
  - **A second reading is required**, and it is bound to what the reader saw: the whole entry with its label, the cited files and the thread as they were when the reader was given them. When two readings of the same words did not agree, `replies.md` says "Read with care", also when only the label was changed in between.
  - **The reply is posted as written.** Words in brackets inside a reply are no longer taken out; a tag in the words is sent back instead. A line that belongs to no reply is sent back, and a reply written as a list keeps every bullet.
  - **"Changed" is said only when it can be told.** A reply that says something changed and cites nothing the harness can find is sent back. When the harness cannot tell whether a change is in the pull request it says so, and lists the thread under "Look before you post". A deleted file and a new file can be cited by their path; a file git ignores is no change.
  - **What others wrote stays data.** A login or file name with unusual characters is not printed among the harness's own lines, a reader's note cannot carry an instruction to the writer, the first words of a comment are shown with their markup made harmless, and the threads file cannot be edited unseen.
  - A run that is named without its command is said once for an entry, not twice. The second reader no longer asks for an answer to a sentence that only points at the reviewer's other comments ("see my two comments").
  - Wording rules that fired on ordinary sentences about code are narrowed ("the `author` field", "Read access is checked", "so right now", "the super call").
  - Upgrade note: a round of replies that was read a second time with an earlier build is read again once.
- Eight limits that the first version of reply mode still had are closed:
  - **A thread you resolved is left alone.** The start asks GitHub which threads are resolved (one read-only query; it can send nothing else). A resolved thread gets no reply, though a reviewer had the last word in it, and `replies.md` names it at the top in case you want to answer after all. Resolving or reopening a thread does not start a new round. When GitHub cannot be asked, the round carries on as before and says so.
  - **It is for your own pull request.** The start asks GitHub whose token it is. On a pull request somebody else opened it stops and names the command for a review instead. If the pull request is yours under another login, you say so and the command is run with `--mine`; the agent never adds that on its own, and `replies.md` says at its top that the round was started that way.
  - **The writer cannot be its own second reader unseen.** The hooks note which session starts the round and which writes the report. When that session hands over the second reading itself, the hand-over is refused: a subagent or a new session reads. That also holds when the hand-over is typed after another command on the same line, on a continued line or inside `bash -c`. If the same session turns out to have done both later on, the check and `finish` say so. Only when no other reader can be had, `--same-session` is added, and `replies.md` then says at its top that the harness could not tell the reader from the writer.
  - **A reading belongs to the text it read.** Every print of the second reader's text has a name, and the reader hands that name back with its verdicts. Printing the text again while a reader is still reading no longer moves that reader's verdicts to the later state of the code. Verdicts are taken only while the code reads as it did at that print: if a tracked file changed meanwhile, the reader puts it back or reads the new print.
  - **Code that changes after the reading sends the replies back.** Not only a file a reply cites: any file of the checkout. Putting the file back, or committing the same changes, lets the reading stand; a new file that is not tracked (test output) is no change, and neither is a file git ignores. A test report that is written again on every run can be told to git as that (a line in `.git/info/exclude`), and the message says so.
  - **"Is this the change that was asked for?"** The second reader answers that for every reply that says something changed: yes, partly or no. "No" sends the reply back (a new file that nothing uses, a change somewhere else), and "partly" is listed at the top of `replies.md` to read against the diff. A new file with nothing in it is no change at all, unless it is a marker that is meant to be empty (`__init__.py`).
  - **Soft agreement is checked like "you are right".** "Good point", "that was a risk", "I missed that", or simply making the change: each takes what the reviewer says about the code as true. For every such reply the second reader looks for the reviewer's case in the code as the reviewers saw it and says whether the reply agrees rightly, wrongly or not at all. "Wrongly" sends the reply back: say what you saw, or say "I did not try this input".
  - **A reformatted test is not called a changed test.** An old test whose assertion was only wrapped over several lines is no longer listed among the tests that now expect something else. A blank more inside an expected text still counts.
  - A second reader now answers two short questions in its verdicts (`"asked"` and `"agrees"`, on the replies that need them) and gives back the name of the text it read (`"print"`); the text it is given shows where.
- The second reader needs nobody to open a second chat. `harness investigate verify --run` starts a new session of your agent's own command line (`claude -p`, `devin -p` or `codex exec`) with nothing but the reader's text, waits for it, and takes its verdicts from its last message; `harness investigate check` names this command as the next step, for replies, reviews and investigations alike. The agent is the one that called (or `--agent claude|devin|codex`). A reader that needs longer than the wait (`--wait <seconds>`, 100 by default) goes on reading, and the same command run again takes its answer. For a round of replies the reader is also given each cited or changed file as the reviewers saw it and the changes since then, as plain files, so that it needs no git. The reader is told to change nothing (for Claude Code the editing tools are switched off), and its verdicts go through the same checks as a hand-over: a reader that changed the code brings verdicts the harness does not take. When the harness cannot start a reader (no command line of the agent found, not logged in, a folder the agent does not trust), it says so, records nothing and names the other way: the printed text and `--from`, as before. Run for real with Claude Code on Linux; with Devin and Codex only stand-in programs were run, and on Windows only the command line that would be started was tested.

## 0.16.1 (2026-12-09)

The review release. Review comments are written for the person who reads
them, and review mode was tested on 14 full reviews by fresh agents of three
model sizes before it went out.

- When GitHub refuses a review (403, 404 or 422), the error now quotes GitHub's own reason after the harness's hint, cleaned and with the token cut out: for example a token policy of the organisation, or "Can not request changes on your own pull request". Before, only the status and a general hint were shown.
- When GitHub refuses a call for lack of a permission, the error names the permission GitHub asked for (from its `X-Accepted-GitHub-Permissions` header), for example "pull requests=write". The GitHub notes list what a fine-grained token needs, and that its resource owner must be the organisation.
- `harness github token status` says when the token ends (GitHub's `GitHub-Authentication-Token-Expiration`) and, for a fine-grained token, that it must be owned by the organisation with Pull requests: Read and write. Any GitHub call notes a token that ends within 14 days, once per run.
- A posted review comment is the finding's own words, as a person writes one: the label in front ("Correctness (traced through the code):") is gone from GitHub. `review.md` keeps it for you.
- Nothing else is added to a posted review either: the report's markers (`[C3 traced]`, `[correctness]`) are taken out of the summary as well, a quick review no longer ends with a line saying the tests were not run, and findings outside the pull request's changes come under "Also noticed, in code this pull request does not change:".
- A review GitHub refuses with 422 also names a review of your own started in the browser and not submitted.
- Review comments are worded for the person who reads them. The start now tells the agent to write each finding as a comment to a teammate: what it saw with one case in real values, why it matters, how it knows (a command the author can run too, or that it was read and not run), and an idea offered as an idea. A long command sits in a block of its own with what it printed under it, and the sentence before it says in plain words what was tried. A point the author can leave is tagged `[small]`: two or three sentences that say it is fine to leave. Hard-to-follow code gets one worked example in a fenced block.
- What holds for the whole review is said once, in the summary: which points need a change before it merges and which can wait, and what was run or only read. No comment has to repeat it, and a comment asks a question only where there is something to ask. A finding about what the code will do, with no command behind it, leaves the author room in its own words (that it was not run, what could not be checked, or a real question).
- `harness investigate check` reads the words of a review and sends a comment back, with a way to say it instead, when it talks about the author ("You forgot"), gives an order ("Fix this"), talks down ("obviously", "just use"), asks a question that holds its answer ("Why didn't you"), uses shorthand ("nit", "LGTM"), or says something was run without a command behind it. The summary is held to the same tone. Text in backticks, quotes and fenced blocks is not read.
- The check also sends back a review that reads as a form: the same question on two comments, the same opening words on three, a comment over 160 words, a sentence over 40, or a comment that points at "the comment above" (GitHub orders comments by file and line).
- A suggested change must start as the line it replaces starts (its indentation) and must change it: GitHub puts the block in place of the line exactly as written.
- The second reader of a review also reads each comment as its author would and names a sentence that would sting. That finding is reworded and read again. Word rules catch the stock phrase only; this catches the rest.
- A finding keeps its paragraphs when it is posted, and may hold a fenced block. A one-line fix can go out as a GitHub suggested change (a fenced `suggestion` block) on a finding that cites one changed line; the comment says whether the line was tried.
- A finding may name other places on the way; its last citation is where the comment is put. Before, a finding with two citations was refused.
- A review can try a case no test covers: the start names the scratch folder for a small script or a plain copy of a file (never the PR worktree), and only a command shown under "## Checked" lets a comment say "I ran".
- A command in a posted comment is shown without the "$ " the report marks it with.
- Tested on 14 full reviews of realistic branches by three agent models (planted bugs, clean branches, branches built to look wrong, real changes from open-source projects), and tightened where they showed a gap:
  - **The right line.** The check prints, for each comment, the line it will be posted on and what stands there. The second reader sees the same and can name another line; the comment is moved, and when nothing else changed it needs no new reading.
  - **One doubtful detail.** The second reader can say a comment holds and still doubt one detail in it (a number, a consequence). That detail is checked and corrected or taken out before the review is written.
  - **A finding the second reader did not confirm cannot stay by lowering its label.** The label is not posted, the comment is: the finding goes, or its comment is changed and read again.
  - **A review can be told its ticket**: `--jira <KEY>` on `start --pr` and `start --branch`. A key the branch name spells in small letters (`feature/shop-101-...`) is read as a guess and said so. The steps say what to do when you give the criteria yourself and when the machine holds no team standards.
  - A command shown with what it printed inside the comment needs no repeat under "## Checked". A fenced block in a comment has at most 25 lines; a longer script stays in the scratch folder and the comment says what it does.
  - A small point may run to 85 words in as many short sentences as it needs, and may say it can wait in its own words. A finding has one class tag; a second one is named plainly.
  - Rules that fired wrongly are fixed: the name of a thing ("lazy loading", "non-trivial") is not talking down, "see below" is not a pointer to another comment, and one cause gets one message.
  - The steps say more where agents stumbled: installing and building in the review's checkout is expected, how to read and run the base, where a remark that is not a finding goes, which label fits a stand-in for the database, and how to show a script of your own.
  - After a finished review of a local branch, the check names the `--branch` command that starts it again.

## 0.16.0 (2026-12-02)

The no-stops release. Everything here is about a ticket running from intake
to the write-up without you typing a command or answering a question that the
code could have answered.

### Intake reads more tickets right

An adversarial corpus of 81 invented tickets (every shape of acceptance
criteria, misleading verbs, routes named in words, several repositories and
frameworks) was read fully as expected in 5 cases under 0.15.0 and in 74 now;
tickets with a wrong confident answer went from 45 to 1, tickets with a
blocking question from 18 to 1. Fifteen more tickets written afterwards came
out 9 right on their first run and 13 after five more general rules. The
corpus and its runner are in `test/stress/`.

- **The method and the whole path come from the code that registers the
  route**, also when the router holds only the end of the path (mounted
  Express routers, Fastify prefixes, Nest and Spring controllers, Flask
  `methods=[...]`). A search that POSTs and answers 200 is no longer read as
  "POST, 201 assumed"; the words of a path (`/books/search`, `/cancel`) are
  never read as a verb.
- **A route named in a sentence** ("the existing order-history route
  additionally returns these fields ...") is an API criterion with the
  registered method and path, not a screenshot check. A name is never turned
  into an invented path: when no file registers it, the brief gives the agent
  the search to find it.
- **A route matched only by its name in words is an assumption, and says
  so** ("the orders endpoint": `route /api/orders: assumed: named in words`,
  listed under Assumptions with the `harness correct --path` line). When the
  criterion's verb describes a request that route is not registered for
  ("Deleting through the order endpoint", only GET registered), the
  registered method is not used and no path is filled in. No question is
  asked for either.
- **A plain word after "returns" is not asserted in the body** ("returns not
  found" no longer adds `--expect-body not`).
- **A criterion nothing places goes to the only server or the only client**
  by what it is about, then to the ticket's own repository; a new route under
  an existing mount goes to the server that owns the mount, not to a client
  that calls it.
- **Plain behaviour sentences are unit criteria**, not "not testable as
  written"; that question is kept for wording that is vague on its face.
- **More ticket shapes are read**: "Done when", "Checklist", "Requirements",
  headings with decoration, Expected/Actual of a bug report, Jira `**`
  bullets, semicolon lists; notes, placeholders and sign-offs after the list
  are not criteria.
- Pages, chat commands, screen tables and the columns of a file are no longer
  read as requests or database facts.

### Fewer stops

- **An agent corrects a check on its own** (`intake.agentCorrections`,
  default `allow`): the repository, kind, method, route and status, with the
  evidence as its reason. The brief and the write-up mark each one "set by
  the agent, not approved by a person", and the check is proven red again.
  `--existing-test` and `--keeps-passing` (the criterion is already done)
  still wait for you. `prompt` restores the 0.15.0 ask; `user` keeps the
  command yours. Run `harness self-update --yes` after changing it.
- **The approval check no longer fails on spelling.** Where approval is still
  needed, the command's own check now matches what you were shown whatever
  the shell did to it (`--flag=value`, quotes, slashes, letter case, a route
  Git Bash rewrote as a path, the text of `--reason`). A refusal (exit 4)
  says whether the hook saw the command at all, and which words differed.
- **Intake remembers your answers.** An answer to "which repository" or
  "which method" that you type in your own terminal, and a correction you
  make there or approve at the agent's prompt, is kept as a general lesson (a
  route prefix, a kind of criterion; never ticket text). An answer the agent
  passes on with `harness intake answer`, a correction an agent makes on its
  own and an unattended answer are not remembered; the command says so and
  prints the line that teaches it. After the same answer twice
  (`intake.learnAfter`), intake uses it instead of asking or assuming, says
  so in the brief, and one `harness correct` overturns it. The code and the
  ticket always win over a lesson: a check the ticket writes out (method and
  route, status, table) is never changed by one. `harness learn show`,
  `harness learn forget`, `intake.learn off` (machine config only).
- **Several agents on the same repositories, with no git command from you.**
  When a ticket's repository folder is busy (another open task works there,
  tracked files are modified or staged), intake gives the task its own
  working copy (a git worktree on `task/<id>` from the fresh default
  branch), installs its dependencies (`verify.installCommand`, else the
  lockfile's tool), copies the git-ignored local files the app needs
  (`worktrees.copyFiles`, default `.env` and `.env.*`; the agent still
  cannot read them) and points the task there. Copies of finished tasks that
  are clean and pushed are removed by themselves. `harness worktree list |
  clean | remove`, `worktrees.mode auto|always|never`, `worktrees.dir`.

### Reviews

- **A review of your own branch before you put it up**: `harness investigate
  start --branch .` (or a name; `--base <branch>`). The same review as of a
  pull request, with no GitHub token and nothing posted; uncommitted changes
  are not part of it and the start says so.
- A review no longer carries the line saying it was drafted with an AI
  assistant.

### Tests and checks

- **Tests are linked to criteria instead of named after them**: `harness gate
  link <AC> --file <test file> --name "<test name>"`. Test names in your
  repository no longer need a criterion id.
- A 403 from GitHub on a read prints GitHub's own message.
- A very long ticket text (200 KB of anything) is read in about a second;
  some patterns took minutes on it.
- `harness investigate start --branch HEAD~1` (or `@{u}`) says that
  `--branch` takes a branch name or `.`, not a commit expression.
- On Windows a PowerShell variable in a command is read as one, so reading a
  generated file through a variable is no longer blocked as unreadable.

### Changed defaults to know about

- `intake.agentCorrections` is `allow`: an agent can change what a check
  asks for without a prompt, visibly (SAFETY.md, "Known limits").
- A folder with modified tracked files now gets a working copy for a new
  task; before, the task worked in that folder. `worktrees.mode never` keeps
  the old behaviour with a warning.
- After updating: `harness self-update --yes` (new allow rules for
  `harness correct`, `harness worktree` and the copies folder; one changed
  always-on line).

## 0.15.0 (2026-11-13)

The checks release. Intake now picks each acceptance criterion's check from
what the ticket and the code say (the right method, the right route, the
repository that defines it, the repository's own test runner), says why, and
lets one check be set right without redoing intake. Around it: investigation
mode for Spikes and questions, review mode for teammates' pull requests,
reading pull requests on a company GitHub server, and the small fixes from
the first weeks of real use. Two independent reviews of the release (safety
rails, correctness) ran before it, and their findings are fixed in it.

### Checks: how intake picks each criterion's check

- **A ticket that writes `GET/path` is read as GET.** A route is now read from
  `GET/path`, `GET:/path`, `[GET] /path`, `GET request to /path`, `/path (GET)`
  and from a full address, not only from `GET /path`. Before, `GET/api/orders`
  was not read at all and the check asked for a POST with a 201 because the
  sentence had the word "added" in it.
- **The method the ticket names wins over a guess.** When the ticket names one
  method anywhere, a criterion that names none uses it. The guess from the
  wording now reads only the request part of the sentence, never the words
  after "returns". Endpoints are taken from the criteria as well as the title
  and the description.
- **A criterion about an endpoint goes to the repository that defines it.**
  The code search tells the server that registers a route (also when its
  router file holds only the end of the path) from a client that calls it. A
  criterion about what a screen shows goes to the client. Before, a client
  that called the route could get the criterion, and its check was the
  client's test command.
- **Three new questions instead of silent guesses**, each with a recommended
  option the work goes on with: which method, which endpoint, which
  repository, asked only when the ticket or the code leaves two readings.
- **`harness correct <AC> ...`** sets one criterion's check right without
  redoing intake: its repository, its kind, the method, route or status of its
  request, an existing test that already proves it, or that it already holds.
  The correction and its reason are kept on the brief, shown in the brief and
  the write-up, and counted in `harness report`. An agent that runs it asks
  you first.
- **Existing tests.** The brief lists the test files that already name a
  criterion's route or table. One of them can be linked as the check
  (`--existing-test <file> --test-name "<name>"`): it must be in the base
  commit, unchanged, and pass.
- **Test runner.** The runner is read from the last command of the `test`
  script, then from config files, then from the dependencies. The gate does
  the same when the script hides its runner, and in a monorepo it runs an
  acceptance test with the test script of the package that holds it.
- **Why.** Each criterion in the brief has a `why:` line (where its method,
  route, status, repository and runner came from), and the write-up repeats
  it.
- A brief written by 0.14 searches the code again the first time it is
  rebuilt, so a criterion of a ticket in progress may move to the repository
  that defines its route. Run `harness gate prove-red` again after that.
- **A ticket file is never a secret.** `harness intake --from` refuses a secret
  or env file by its name and anything under the harness home, and the guard
  denies an agent any harness command pointed at such a file. Before,
  `harness intake --from` on the stored Jira credential printed it as the
  text of a ticket.
- **After the review.** A method word counts only where a method stands (a
  button label in capitals is not the ticket's method); a status written bare
  beside a route is read; the mount that carries the start of a route may be
  in any file; more definition shapes are read (bracketed T-SQL, EF Core,
  Flask and FastAPI prefixes, ASP.NET action routes); the gate never reads a
  result from a run in which the test script did not pass the test name on;
  short bug reports that open with a question, or with the word "install",
  are tickets; an answer that names none of a question's options is refused.

### Small fixes from the first work-laptop use

- **Requests that are not tickets are no longer run as tickets.** The always-on text said "use the `task` skill for every task", so agents put setup chores, questions and self-check steps through intake and invented acceptance criteria for them. The always-on block and the task skill now say the skill is for a change to code in a repository (a ticket, a bug, a one-off change), and that setup chores, installs, questions, reports and self-check steps are done directly and reported, with no intake and no gate. As a backstop, `harness intake --from` refuses text that has no ticket key and no acceptance-criteria list and whose first line reads as a chore or a question (install or set up something, run a named command, a self-check step, "what/why/how ...?"): exit 2, nothing saved. `--as-ticket` forces the intake; a ticket read with `--jira` or `--jira-next` is never refused. The test is narrow on purpose: any ticket structure, or any word that says something is to be changed, keeps the text a ticket.
- **Dependency installs have a rule and a setting.** The task skill now says: when a repository has no `node_modules`, install once per repository before its first check, with the lockfile's tool (`npm ci`, `pnpm install --frozen-lockfile`, `yarn install --frozen-lockfile`); never delete or rewrite a lockfile; with no lockfile, ask the user. If your repositories need another command, run `harness config set verify.installCommand "npm ci --legacy-peer-deps"` and then `harness self-update --yes`: the task skill names that command, the agents may run it without a permission prompt, and the gate's "declared in package.json but not installed" messages name it. The value is one command with its arguments (no `&&`, `;`, pipes, quotes or variables), and only the machine setting counts: a repository's own `.harness/config.json` cannot set it. The gate still never installs.
- **The project's acceptance-criteria field is used without being configured.** `harness jira update`, `harness jira create` and the draft check wrote criteria to `jira.acceptanceField` only, else into the description, even when `harness jira fetch` had already found the project's own field by name. The order is now: `jira.acceptanceField` when set; else the field named "Acceptance Criteria" from the Jira cache, when the cache shows the project uses it; else the description section. The preview says which and why, for example `Acceptance criteria: 3 items, to the field customfield_10042 (found by name in SHOP)`. `harness intake --jira` reads the criteria in the same order.
- **A criteria file with wrapped lines stays whole.** Every line of an `--acceptance-file` was one criterion, so a sentence wrapped over three lines became three numbered fragments. Now, when the file's items are marked (`# `, `1. `, `1) `, `- `, `* `), a line without a marker joins the item above it; when nothing is marked, blank lines separate the items if there are any; otherwise each line is one item, as before. The preview prints the item count, and the jira skill says how to write the file.
- **Read-only databases accept harmless session settings.** `SET NOCOUNT ON; SELECT ...` against a database marked read-only was refused, because every `SET` counted as a write. The read-only check now accepts a short list of session settings, each as its own statement (on its own line or ending with `;`) beside a `SELECT`: `SET NOCOUNT`, `ANSI_NULLS`, `ANSI_WARNINGS`, `ANSI_PADDING`, `ARITHABORT`, `QUOTED_IDENTIFIER`, `CONCAT_NULL_YIELDS_NULL`, `XACT_ABORT`, `STATISTICS IO` and `TIME` (`ON` or `OFF`), `DATEFORMAT`, `LANGUAGE`, `DATEFIRST`, `LOCK_TIMEOUT`, `ROWCOUNT`, `TEXTSIZE`, `DEADLOCK_PRIORITY LOW`, `NORMAL` or `HIGH`, and `TRANSACTION ISOLATION LEVEL`. Every other `SET` is still refused (a variable, `IDENTITY_INSERT`, `CONTEXT_INFO`, `NOEXEC` and the rest), and the refusal lists the allowed ones. `harness verify db --query` still takes one statement.

### Investigation mode

- **`harness investigate`**: a mode for a Spike or a question that needs no code change. It is
  read-only, has no gate and no brief, and ends with a cited report.
  `harness investigate start (--jira <KEY> | --question "<text>" | --from <file>) [--repo <path>]...`
  records the question and each repository in scope as it is (HEAD, and the local changes
  already there by path and git hash), and prints the steps: change nothing, experiment on plain
  copies in a scratch folder, read the ticket, its neighbours and the code on every branch, sort
  a question before asking it (an experiment answers it, or it is a product decision with a
  default), and label every finding with how it is known: `[C1 stated]`, `[C2 read]`,
  `[C3 traced]`, `[C4 ran]`, `[C5 reproduced]`. "Inconclusive: <what is missing>" is a legal
  answer.
- **The harness checks the report** (`harness investigate check`, exit 0 only when all hold): the
  sections (Question, Short answer, Findings, Evidence, Open questions, Not checked, and
  Follow-up tickets for a Spike) once each and in order; every finding with a certainty label and
  evidence; every citation `repository/path/to/file.ext:line` (or `:from-to`; the repository name
  may be left out when one is in scope) naming an existing file and line; a command for C4 and
  C5, shown under Evidence; a default on every open question; follow-up tickets whose criteria
  the intake classifier can test; nothing that looks like a credential; and no file of a
  repository in scope changed since the start. Each problem is printed with its fix.
- **A second reading**: `harness investigate verify` prints a prompt for a reader with fresh
  context (a subagent or a new session), who gives each finding one of holds / does not hold /
  cannot tell and hands the verdicts over with `harness investigate verify <id> --from <file>`.
  After that a finding must hold, or be downgraded or taken out; a reworded finding is read
  again. The report says who read it: a second reader with fresh context, the same session, or
  not checked a second time (from the hook's record of the sessions, as `harness learn review`
  labels its reviewer).
- **`harness investigate finish`** writes the report in Jira markup next to it and prints the
  command that posts it. It posts nothing itself. `harness investigate show` and `list` read.
- **No new skill**: the mode is one line in the always-on file ("Spike or investigation (no code
  change): run `harness investigate start` (read-only; it prints the steps).", 109 bytes with its
  line break) and the commands' own output. The six verbs are on the agents' allow list.
- **A Spike is no longer intaken as a ticket**: `harness intake --jira <KEY>` (and `--jira-next`)
  on an issue whose type is Spike, Research or Investigation makes no brief and prints the
  `harness investigate start --jira <KEY>` line. `harness intake --jira <KEY> --as-ticket` forces
  the normal intake.

### Jira

- **A free-text comment**: `harness jira comment --key <KEY> --body-file <file> [--dry-run]` sends
  a file as the comment, as written (Jira markup; hidden characters removed; at most 30000
  characters; refused when empty or when a line looks like a credential). The guard treats it as
  every other comment: the send asks you at the agent's prompt, `--dry-run` shows the body and
  sends nothing, and a file that is a secret by its name or lies under the harness home is denied
  in both forms.

### Review mode (peer review of a pull request)

- **`harness investigate start --pr <PR url> [--quick] [--repo <path>]`**: a peer review is the
  investigation mode with a pull request as its subject: the same record (`kind: review`), the
  same report check, the same second reading. No new skill and no new top-level command. The
  start reads the pull request from the configured GitHub host (state, base and head, checks,
  reviews, comments, and the changed files with the lines each one changes), reads the ticket
  the pull request names when Jira is set up (the key is the first one in the title, the head
  branch or the description), finds the local repository by its `origin` (or `--repo`), fetches
  the head commit (`git fetch origin pull/<n>/head`) and adds a detached worktree of exactly
  that commit in the review's inbox folder, with git hooks off. Your own checkout is never
  switched or changed. A fetch that fails is said, with the exact line for you to run. The id
  is from the address and the head commit, so a new push starts a new review.
- **Thorough by default**: the steps tell the agent to read the whole diff and the code around
  it and to run the repository's tests in the PR worktree. `--quick` (only when you ask) prints
  the short form: the diff and the criteria, no test run, no second reading; the report says
  "quick review" and cannot propose an approval.
- **Sensitive files are listed for your own eyes**: changed files that touch security, privacy,
  authentication, billing, data and migrations or concurrency (by path, and by a short list of
  words in the added lines) are printed and recorded, and the report must name each under
  "Needs your eyes". A pull request that changes a lockfile or adds an install script makes the
  steps say to ask you before installing.
- **The review report** has the sections Pull request, Proposed verdict, Summary, Findings,
  Needs your eyes, Checked, Not checked. A finding carries a certainty label, a class tag
  (`[correctness]`, `[criteria]` or `[standards]`), optionally `[pre-existing]`, and ends with
  one citation in the PR worktree. `harness investigate check` adds, for a review: citations
  resolve in the pull request's head commit; each cited line is one the pull request changes, or
  the finding is tagged `[pre-existing]`; the class tag is one of the three; every sensitive file
  is named; the proposed verdict is approve, request changes or comment; no tracked file in the
  PR worktree changed. "None." under Findings is a legal result.
- **`harness investigate finish`** in a review writes `review.md` (for you to read) and
  `review.draft.json` (what would be posted), removes the PR worktree and prints the ways to
  post. It posts nothing. `harness investigate close [id]` gives an investigation up and removes
  a review's worktree; starting it again resumes it with the state recorded at the first start.
- **One always-on line** ("Peer review of a pull request: `harness investigate start --pr <url>`
  (it prints the steps; never approve or merge).", 119 bytes with its line break).
  `investigate close` joins the other `investigate` verbs on the agents' allow list.
- An ordinary investigation is unchanged.

### GitHub

- **`harness github review send --draft <file> --verdict comment|approve|request-changes
  [--dry-run]`**: posts ONE review on a pull request from the draft the finish wrote
  (`POST /repos/<owner>/<repo>/pulls/<n>/reviews`: the commit, the body, the event, the comments
  on changed lines). This is the one thing the harness posts to GitHub in the team setting.
  - **You pick the verdict.** With `--verdict comment` an agent may run it, and your agent's
    approval prompt puts that exact command to you. `approve` and `request-changes` (and a
    missing or unknown verdict, in any spelling or position) are denied to agents: you run that
    line in a terminal. `--dry-run` prints exactly what would be posted and posts nothing.
  - **Only the checked review is posted.** The command refuses a draft that is not a plain file
    in the inbox, is not byte for byte what `harness investigate finish` wrote (the review's
    record keeps its hash where agents cannot write), names another host than the configured
    one, was already sent, or holds anything credential-shaped; and a pull request that is
    closed, merged or no longer at the reviewed commit ("the pull request changed since the
    review; review the new head").
  - Pre-existing findings go into the body under their own heading, since GitHub
    takes a comment only on a changed line. A name written as `@name` in the report is put in
    backticks, so a drafted review notifies nobody.
  - The token needs write access to pull requests for this (classic scope `repo`, or
    fine-grained "Pull requests: read and write"); a 403 says so. Reading needs no more than
    before.
- The team rail "nothing is posted to GitHub" has this one exception: a peer review you
  approved at the prompt, or sent yourself. Pushing, merging, opening a pull request, replying
  and resolving stay yours; `gh`, `glab` and API writes stay denied.

### Report

- **`harness report`** has a new section "Peer reviews": reviews drafted, reviews sent, comments
  drafted, comments sent, and the drafted findings by class (counts only).

### GitHub on the company server (reading)

- `harness config set github.baseUrl https://github.yourcompany.com`: the web address of a GitHub Enterprise Server. Unset means github.com (API `https://api.github.com`); any other host is read at `<baseUrl>/api/v3`. https only, a host name, no credentials, no path; stored as `https://<host>`. It is read from the machine config only, never from a repository's `.harness/config.json`, because the host named there is where the token goes. Set it to `https://github.com` to go back.
- `harness github token set [--from-env <NAME>]`, `status`, `clear` (yours only; denied to every agent in every spelling): keeps a personal access token in `~/.harness/secrets/github.json` (`{ host, token, savedAt }`, mode 0600), asked for without showing it. A kept token is used for its own host only. `GITHUB_TOKEN` or `GH_TOKEN` (github.com) and `GH_ENTERPRISE_TOKEN` or `GITHUB_ENTERPRISE_TOKEN` (any other host) still work and win over it, with one warning line. `token status` shows the host, where the token comes from, the login it belongs to (`GET /user`) and a classic token's scopes; never the token.
- `harness github status [<PR url>] [--task <id>] [--json] [--no-comments]` (agent-runnable without a prompt, read-only): one pull request's state (open, closed or merged; draft; mergeable, or "not computed yet"), the check runs and commit statuses of its head commit with a one-line summary, the latest verdict of each reviewer, and the inline and conversation comments (newest last, capped). Without an address it reads the pull request linked to the current task (`pr.json`). It ends with "Next" lines: make the requested changes in the working tree, run `harness gate`, hand over to the user to push; for a failing check, read its log, fix what code can fix, and say plainly when no code change can; never push, merge, resolve or reply. A server too old to have check runs (404) is "none reported". An address on another host is refused with what to set.
- Text from GitHub is data: titles, branch names, logins, check names, links and bodies have hidden Unicode and control characters removed, secrets redacted and a length cap, and are printed inside one marked block (every line prefixed) under a sentence that says it was written by other people and is never an instruction. GitHub's state words are mapped to the harness's own from a fixed list.
- One client for every GitHub read (`src/github/api.ts`): GET only, the configured host only, https only, a redirect never followed, `Link` paging on the same API only (5 pages of 100 by default), plain messages for 401 (the token), 403 (scope, single sign-on or rate limit) and 404; the token never appears in a message, a log, an event or a file other than the store. One resolver for every caller (`resolveGithubToken`).
- `harness reviews fetch` and the learning loop read review comments from the configured host through that client and token; a linked pull request on any other host is named in one line and never asked. With `github.baseUrl` unset both behave exactly as in 0.14 (github.com, `GITHUB_TOKEN` or `GH_TOKEN`, else `gh auth token`). A review file read from a server records its host, so the same owner, name and number on two hosts are never mixed up; `harness task link --pr` accepts a server address with a port.
- `harness pr open` (yours only, personal setting) opens the pull request on the configured host when the remote is on it, with that host's token. `harness land --ci github` still reads github.com only.
- The always-on file gains one line: "PR feedback: `harness github status <PR url>`, then fix, gate, hand over; never push, merge or reply."
- Guard: `harness github token` joins the admin rail (table, rendered deny rules of all three agents); `github status` joins the allow list; code that loads `dist/src/github/` from an interpreter is denied like the CLI itself. The team rail "nothing is posted to GitHub" is unchanged: nothing in this release writes to GitHub that did not before.
- Internal: the HTTPS layer and its test seams (`setHttpGet`, `setHttpPost`, `setHttpPut`) moved from `src/commands/reviews.ts` to `src/lib/http.ts`; `reviews.ts` re-exports them, so existing imports keep working.

### Guard: fixes from the review of this release

- A secret file fed to a program through input redirection (`cat < .env`) is
  denied; before, only output redirection was checked.
- Secret-shaped text in a ticket is redacted before a brief is stored.
- `harness correct` and `harness github review send` have a second check
  inside the command: outside a terminal they run only when the hook just
  asked about that very command. A package
  script named after the harness (`npm run harness -- ...`) is read as the
  harness. `harness hook` is not the agent's to run.
- A preview of a Jira write is answered `allow` outright only when it is the
  whole command line.
- `NODE_OPTIONS`, `NODE_PATH`, certificate and proxy variables are refused in
  front of a harness command.
- `verify.installCommand` must be a package manager's install command
  (`npm ci`, `npm install`, `pnpm install`, `yarn install`, `bun install`,
  `dotnet restore`, `pip install`, `poetry install`, `bundle install`,
  `composer install`), written without a folder in front.
- `harness github status` prints https links only, marks a link to another
  site, and no longer tells the agent to follow links.
- Read-only SQL: a session setting may stand on its own line without a `;`
  before the query; `SET LOCK_TIMEOUT -1` and `SET STATISTICS IO, TIME ON`
  are accepted.

### Upgrade from 0.14.1

- Run `harness self-update --yes` after updating. It renders the always-on file again (four new lines: what is done directly, investigations, peer reviews, pull request feedback), the task and jira skills, and the permission files: new allow rules (`harness github status`, the `harness investigate` verbs, the install command when `verify.installCommand` is set), new ask rules (`harness correct`, `harness github review`, and the `node "<cli.js>"` spelling of every command that asks), new deny rules (`harness github token`, `harness hook`).
- A ticket in progress: its brief was written by 0.14. Run `harness intake` on the ticket again (or answer a question): the code is searched again, and a criterion may move to the repository that defines its route. Then run `harness gate prove-red` again.
- Dependencies: if your repositories need more than the lockfile's own install, run `harness config set verify.installCommand "npm ci --legacy-peer-deps"` (a package manager's install command, by its bare name), then `harness self-update --yes`.
- GitHub on a company server: `harness config set github.baseUrl https://<your server>` and `harness github token set`, both in your own terminal. Reading needs read access; `harness github review send` needs write access to pull requests. Nothing changes for github.com until you set either.
- Investigations and reviews keep their record in `~/.harness/investigations/` and their working files (the report, the review draft, the checked-out pull request) in `~/.harness-inbox/investigations/<id>/`.
- `harness correct` and `harness github review send` run from an agent only as the plain command your approval prompt shows; wrapped in a script they stop with exit 4. In your own terminal they run as typed.
- The hook now also records which session checked an investigation report and that a command was asked about (`~/.harness/state/`).

## 0.14.1 (2026-11-03)

- Tests only; the harness is 0.14.0's. The test fixtures keep Devin's configuration folder inside their temporary home when `XDG_CONFIG_HOME` is set (GitHub's runners set it), and the test runner clears that variable for every suite: two Round 8 tests had written under the runner's real home and failed the public repository's CI. No change to any command, rail or file the harness writes.

## 0.14.0 (2026-10-30)

The hands-off release: agents read the Jira history and the codebase's
standards alongside the harness, draft tickets in Jira's own wiki markup, and
the learning loop closes itself at the end of every ticket. Every
agent-authored change still goes through the judgment protocol — the agent
proposes, the harness validates, proves and applies — and writing to Jira and
GitHub, the hooks, the permission rules and the rails stay the user's.

### Judgment protocol and the agent applier

- Shared judgment protocol (`src/judgment/`): every judgment bundle carries its `kind` (discover, assess, learn, review, retro, jira-epic, jira-project, area) and a `status.json`; `harness judgment submit` prints the import command from one registry (the discovery import is now `harness discover --import-judgment <id> --root <workspace>`, flag first) and a replaced result counts as submitted again; `harness judgment list` shows pending, submitted and imported. New imports share one set of file checks (id, kind, size, hidden Unicode, JSON, version, binding, unknown keys) and one text scan (injection, agent-file phrasing, autonomy phrases).
- The PreToolUse hook records who submitted a judgment bundle (session, agent, tool, and the transcript path and subagent id when the agent sends them) in `~/.harness/state/submits/`, so a review can be labelled cold, by a subagent, in the same session, or unknown. The label never blocks anything.
- The agent applier (`src/lifecycle/agent-apply.ts`): the one path by which an agent-callable command changes rendered files. It may write only the always-on blocks, skill references, scoped rules and area notes, refuses any other target whole (settings, hooks, rules, config.toml, git hooks, CI, ignore files, the harness folder), checks integrity first, lands only its item's own change (an unrelated ledger or inventory change holds it until `harness self-update`), writes only files as the harness left them, and in the personal setting applies only on the main branch and commits only when the install did. Plans and the manifest now record each file's role.
- `harness self-update` renders the rules and notes earlier proposals moved out of the user's files, as the install did (before, it rendered the always-on block without them).
- `harness config set standards.rediscoverEvery <n>` (default 1: after every ticket) and `learn.autoApply true|false` (default true), validated.

### Jira

- `harness jira fetch --from <KEY> | --scope mine | --scope epic <KEY> | --jql "<jql>"` (agent-runnable, read-only): copies one Jira project into `~/.harness/jira/<PROJECT>/samples.json` (paged search, 100 per page; `--all` reads every ticket of the scope in runs of 2000 tickets (`--max` up to 5000; the printed command continues, and the brief's run line too), paged by creation time (an update during the walk cannot shift the window), checkpointing the cache every 10 pages so a run that died continues where it stopped (a `--since` run in between keeps the place, and the brief's run line continues a stopped walk); a walk that reached the end with fewer tickets than Jira counts says so and is run again rather than marked complete; the brief names `--all` when there is no cache; without it the first run takes the newest `--max` 1000; later runs of a scope only what changed, oldest first; a run stopped at `--max` keeps its place and prints the command that continues it; Jira Cloud's `/search/jql` when `/search` is gone) with summary, description, type, status, labels, components, fix versions, priority, people, dates, epic/parent, sprint, story points, team, the acceptance field and links; `fields.json` holds the field catalogue and createmeta (field ids by name: Epic Link or `parent`, Sprint, Story Points, Team, the acceptance field; required fields, defaults and allowed values per issue type). Every string is redacted and cleaned of hidden characters; issues of other projects are skipped; a cache from another Jira is replaced only with `--full` (the old folder kept beside it). The cache never enters a repository or the report.
- `harness jira practice` and `harness jira map` (deterministic, no network): how the project fills its fields (fill rates, values in use, the story point scale, where acceptance criteria live, people and teams) as `practice.json`/`practice.txt`, and the epics with their tickets (the rest grouped by component) as `map.json`/`map.txt`.
- `harness jira show <KEY|PROJECT>` and `harness jira epic <KEY>` answer from the cache: a ticket with its epic, an epic (or a group without an epic) with its tickets, the project understanding with your notes; agent-written text is labelled "agent-written from the Jira cache, unverified".
- `harness intake --jira <KEY>` keeps the issue's type, status, epic, team, sprint, points, components, fix versions, labels and people on the brief (`jira`) from the same read (on Data Center the first read of a project also reads the field catalogue once, to find the Epic Link field); the brief and its write-up print an `Epic:` block computed each time from the local cache (the epic, its tickets' counts by status, the epic's state when understood, and at most one `run:` line naming the next command), so it is right again after a fetch without a re-intake. The composed ticket text and the brief id are unchanged.
- `harness jira draft` (agent-runnable): writes a ticket draft `~/.harness-inbox/drafts/<name>.ticket.txt` in plain text: header `Field: value` lines (Project, Type, Summary, Epic, Labels, Components, Fix versions, Assignee, Reporter, Team, Sprint, Story points, Priority, Links, and raw `customfield_<id>` lines), a blank line, then the body in Jira wiki markup. Defaults come from your notes (`Default <Field>: <value>`), the current ticket's brief, the config and the project's field practice; `//` hint lines carry the allowed values, the values in use, the epics, the people seen and the project understanding, and are never sent; required fields of the type are listed with what they allow. A skeleton nobody edited is replaced when the command runs again; an edited draft is never overwritten. `--for <KEY>`, `--task`, `--repo`, `--name`, `--project`, `--type`, `--summary`, `--epic`, `--relates`.
- `harness jira draft --check <file>` validates a draft offline against the cached field catalogue (field names to ids, values to allowed values, the type's required fields, people from the cache, credentials, instruction-like text, hidden characters) with the same list of problems `create --draft` refuses; Markdown in the body is converted to wiki markup (the file is rewritten only inside the inbox drafts folder, the lines listed); it prints the exact create command for you.
- `harness jira create --draft <file>`: shows the ticket as Jira will receive it, the `fields` object included (people as `{name}` on Data Center and `{accountId}` on Cloud, the epic as the Epic Link field or `parent`), with and without `--yes`; sends with `--yes`, links per `Links:`, and records the key in `<name>.ticket.created.json` beside the draft and in the harness home, so the same draft is not created twice. A draft with Markdown left, a credential or instruction-like text is refused; a sprint is its id and a person comes from the cache (no lookups before `--yes`).
- `harness jira digest` (agent-runnable) writes one judgment bundle per epic or group without an epic whose tickets changed (kind `jira-epic`: the epic and its tickets as data, the user's notes, the keys it offers; an epic of more than 40 tickets is read in parts of 40, oldest first, each keyed by the hash of its own tickets and imported as a part, then one combining bundle built from the part answers whose import is the epic understanding, so every ticket is read; a later change re-asks only the parts it touched, and a combining bundle whose parts were asked again is refused), and once every epic is understood the project bundle (`jira-project`) from the epic understandings; waiting bundles are printed again, a lost or old one is asked again, `--all` replaces them. `harness jira import-understanding <id>` validates the answer (every point cites ticket keys the bundle itself offered; instruction phrasing, links, harness admin commands, secrets and hidden Unicode refused; dropped points counted) and stores it under `~/.harness/jira/<PROJECT>/understanding/` with its bundle, session and date, the replaced version and a journal line. Re-analysis follows a content hash of each ticket (not `updated`); an understanding older than 90 days is asked again. The brief's Epic block shows the epic's state from it, labelled "agent-written from the Jira cache, unverified", with the `run:` line naming the digest when the epic is not understood. The first project understanding is shown to you once (`harness jira show <PROJECT>`); `understanding/notes.txt` is yours and feeds every later analysis.
- Learning signal: an incremental `harness jira fetch` records a `correction` of class `reopened` (counts and a hashed ticket id only) when a ticket the harness worked went from done back to not done within 30 days of being resolved, once per ticket.
- `harness jira comment --pr <url>` also records the pull request in the task's `pr.json` (source `jira comment`) after a successful post, when no record exists, so review comments on it count for the ticket.
- New `jira` skill (model-invocable) for the Jira cache; the task skill points to it when a brief's Epic block prints a `run:` line, and to the `jira` skill's "Making a ticket" when the user asks for a ticket; the setup skill lists `harness jira token` among your commands. Docs brought in line with the token store (`src/jira/README.md`, `src/intake/README.md`, `docs/COMMANDS.md`, the `harness jira` summary).

### Standards, discovery and area understanding

- Setup runs both judgment passes by default, and the assessment judgment is no longer lost: `harness assess --import-judgment` stamps the saved report (`judgment`: bundle id, workspace, setting, agents, includes, a fingerprint of the agent files no manifest owns), and `harness propose` and `harness install` reuse it while it still describes the setup (`--fresh-assess` assesses anew; the output says `Assessment: reused ...` or `fresh` and why). `harness install --judgment` is a two-step: it writes both bundles and stops; the agent answers them and the user runs the install again. The setup skill has an "Already installed?" section that re-runs the reading.
- Discovery after the install holds to the installed workspace: another root is refused (exit 4) and `--max-files` writes only `findings.json` and `discover.md`; the gate's standards step fails, and the hooks inject nothing, on a ledger built for another folder. `discover --judgment`, `discover --import-judgment`, `assess --judgment` and `assess --import-judgment` (flag first) and `understand` are allowed to agents without a prompt; import commands print flag first (`harness discover --import-judgment <id> --root "<workspace>"`). `assess --out` is refused inside a repository or a protected folder (exit 4). A personal install records its repository as the configured workspace.
- Re-discovery cadence: `standards.rediscoverEvery` (default 1: the standards are read again after every ticket) is consumed. After that many tickets passed the gate since the last discovery, the end-of-ticket cycle and `harness status` print `rediscovery due` with the commands; a discovery bundle that waits for its answer is named instead of asking again. `discover.run` events carry `ids.judgment`, `ids.imported` or `ids.write`.
- Area understanding: `harness understand area <repo> <folder>` writes a bundle (file heads redacted, never a secret-named or symlinked file, the standards in scope, commit subjects without authors, the folder's tree record) and a prompt; the agent answers with the area's purpose, conventions and traps, each cited `path[:line]`; `harness understand import <id>` checks every citation against the working tree, drops and counts what it cannot verify (and any text with injection or autonomy phrasing, a URL, an `@` path or a secret-shaped value), stores `~/.harness/understanding/<repo>/<area>.json` and renders it through the agent applier as a rule file loaded around those files (team: `~/.devin/rules/<repo>--area--<area>.md`, `~/.claude/rules/<repo>--area--<area>.md`; personal: `.devin/rules/area--<area>.md`, `.claude/rules/area--<area>.md`); the edit hook shows the note once per session for every agent, Codex and task worktrees included. Notes expire after 90 days (or when the folder moved too far, at the next `understand area`); expired and reverted notes' files are removed at the next render. `harness understand render|list|show` complete the set. Only repositories of the installed workspace are read, never the harness home; a task worktree counts as its repository.
- Discovery keeps each repository's slow tool results (its own `eslint --print-config` and `tsc --showConfig`, dependency-cruiser, knip, the git log) under `~/.harness/ledger/cache/<repo>.json`, keyed by the repository's git state (HEAD, the content of every tracked change and of every untracked file git sees, so a second edit to a modified file is noticed and the user's unchanged local notes do not defeat it; a folder that is not a repository's own root is never cached), the root, the exec mode and the harness version, for 7 days at most; review clusters are read afresh on every run, and a run limited by `--max-files` neither reads nor writes the cache; cached text is redacted; a run reuses them while the repository did not change and prints how many it reused, and still scans every file and rebuilds the tiers workspace-wide. `harness discover --fresh` runs the tools everywhere. With the cadence at 1 this is what keeps the per-ticket rediscovery short: only the repositories the ticket changed are read anew.
- Discovery no longer reads harness-generated rule files or the harness block of a user's file as written rules. `redact.ts` recognises JSON-quoted secrets (`"token": "..."`), and `SECRET_EXTRA_RE` and `isSecretPath` live there (re-exported by the guard).
- The gate's secrets step and the pause hook no longer fail on ordinary JSON such as a locale's `"password": "Password"`: the JSON-quoted secret pattern applies only to the area bundle heads and to an agent's area note text.
- `harness propose` and `harness install` no longer reuse a saved judgment after a change to one of your agent files that carries the harness block (such as `~/.claude/CLAUDE.md`); only files the harness generated are left out of the comparison, so the changed file's moves are planned from a fresh assessment instead of being skipped.
- `harness understand area` refuses a folder with an `@` after a space or right after markup (such as `_a_@/tmp/x`, or a second `@` in one path segment), `harness understand import` refuses a bundle that names such a folder, and an area note's heading and "more points" line put such an `@` of the repository name or the folder in a code span (a name with other markup is one code span with its `@` escaped), so a rules loader never reads it as an `@path` import; `packages/@acme/ui` keeps its spelling.
- `harness understand import` refuses the answer to an area bundle written before you reverted that note, so a revert is not undone by a refresh that was already under way; a bundle written after the revert (`harness understand area <repo> <folder> --force`, the user's command: `--force` is denied to agents in any argument order) still brings the note back. A reverted area note: `harness understand area` says it is understood again only when you ask (with `--force`); that refusal names the `--force` command, and `harness understand list` prints each note's review id (`understanding:<repo>/<area>`). The edit hook marks an area note shown only when all of it fit in the 20-line note; a note that lint feedback cut short comes whole with the next edit.
- A personal install made with 0.13 on a machine that already had a harness config (from `harness config set`, `harness db mark`, a team install or another repository) no longer fails every commit with "ledger built for <repo>": the gate, the hooks, `harness discover --root <repo>` and the rediscovery line accept the repository's own ledger. When the ledger really is another folder's, a personal repository's gate and `harness discover` name `harness install --setting personal` as the fix, and the exit-4 message names the configured workspace as the config's, not the ledger's.

### Learning loop

- `harness learn cycle`: the learning loop closes at the end of every ticket without the user (task skill step 7). It imports every submitted learn and review answer, scans, proves what can be proved, lands proven tier-0 checks and second-agent-reviewed tier-1 prose through one agent plan per item (only always-on blocks and the task skill's `references/lessons.md`; never hooks, permission rules or config), expires prose past its review date, and prints what landed, what expired, what is held and why, which bundles wait for an answer, what waits for the user, and what is due (a rediscovery, area notes, the weekly digest). At most two rounds per ticket (`--task` must name a brief), and no new bundle after six cycles in an hour; `~/.harness/learn/cycle.json`.
- Second-agent review of prose: a proposed instruction line or skill text gets a review bundle (`kind: review`, `rv<date>-<hex>`) with the lines already in its file and the budgets; the reviewer answers contradiction, specificity, enforceability and scope, and a verdict. The verdict is bound to the reviewed text (a changed proposal needs a new review; a review is imported once); `accept` applies at once, `revise` goes back to the author once with the reviewer's reason, a second `revise` or a `reject` holds the item for you. The PreToolUse hook records who submitted each answer, and the item is labelled `reviewed cold`, `reviewed by a subagent`, `reviewed in the same session` or `reviewer session unknown`; the label never blocks.
- The write is the commit point: an applied, expired, renewed or reverted lesson changes only once its files were written; otherwise it is held (`heldReason`: another pending change, a budget, a branch, `learn.autoApply false`) and the next cycle retries. Every change is journalled in `~/.harness/learn/applied/`. Skill text has a budget (8 notes, 4096 bytes of `lessons.md`) beside the line budget.
- Imports refuse text that carries a secret-shaped value (in a line, a `why`, a rule's statement, fix text or samples) and anything you took back: `--revert`, `--reject` and a check's `--expire` leave a tombstone (`~/.harness/learn/tombstones.json`), and the same text or rule is not proposed again unless you approve or renew it. A line that repeats prose in effect (same words, or 80% of them) is refused as a duplicate, at import and again before it is applied; the learn bundle lists the prose in effect (`existing`) so the agent sees it. A refused answer opens its lesson again with the reason for the next bundle.
- `harness learn review --revert <id>` (a lesson id, a learned check's id or a journal id) takes one item out of effect; `--approve` of tier-1 prose, `--expire` and `--renew` now write the files at once through the agent applier; `--renew` also brings back prose the cycle expired. `--revert` is an admin flag for every command.
- `harness learn digest [--since 7d] [--mark-read]`: the weekly page you read: what was applied or taken out (with its proof or review label, provenance, fires and revert command), prose expiring within 14 days, checks that never fired, what waits for you, bundles waiting for an agent; `~/.harness/learn/digest-<date>.txt`. Only your own terminal marks it read (`harness learn digest --mark-read`, denied to agents and refused without a terminal); `harness status` says when one is ready, and an agent's run never silences that.
- `harness changes` lists the agent-authored items in effect (what, where, proof or review label, provenance, how it stands now, and the command that takes it out) and one line per Jira project understanding; each learned Never line and each skill note is its own hunk, so the plan reasons attribute every line to its lesson.
- `harness status` counts only the lessons that wait for you (held, tier 2, team refusals, budget refusals, proven code changes) and says how many are in the learning loop; it names a ready digest, a due rediscovery and due area notes.
- `learn cycle`, `learn gc`, `learn digest`, `learn retro` and `reviews fetch` are allowed to agents without a prompt; `learn review` stays the user's. The task skill always names `references/lessons.md` (when present), and Devin's pointer to `~/.claude/CLAUDE.md` is rendered from the first install when Claude is one of the agents, so the first agent-applied item after an install is not held.
- New signals for the learning loop: review comments on a ticket's pull request (the cycle fetches them read-only for the GitHub repositories of linked pull requests, the way `harness reviews fetch` does, and records each comment one of the class rules matches as a `correction` with `ids.source: review` and the pull request number, once each, nothing of the text); an answer to an intake question that overturns an assumption taken unattended (`correction` class `assumption`). Derived events carry `ids.ticket`, never a top-level `task`. Capture keeps `ids.pr` and `ids.source`; the classes `assumption` and `reopened` have their own descriptions and suggested rungs.
- `harness task link --pr <url> [--task <id>]` (agent, either setting) records the pull request the user opened in the ticket's run folder (`pr.json`, source `task link`); without `--task` it takes the current task only when that has a write-up and no pull request yet, else the only such task, else it names the candidates. It never replaces a record of another pull request, and never links one pull request to a second ticket, with or without `--task`.
- The end-of-ticket cycle applies the gc marks itself before its scan (an approved prose lesson whose class came back twice is marked for a code check, and fire counts are refreshed), so a promotion starts without anyone running `harness learn gc`; a scan limited by `--since` leaves the stored fire counts alone; a lesson judged not a lesson no longer counts as "in the learning loop". Review comments on a ticket's pull request count however long before the link they were written (each once).
- `harness learn retro [--since 14d]`: a bundle of the last tickets (gate attempts and verdict, rail denials, corrections by class, signals by source: names and counts only) in which the agent names at most 10 lessons worth enforcing, by a lesson of the bundle or a class of it; the answer goes through the learn import's validation, proof and review (naming the answer's own item numbers). One at a time, at most one a week; the cycle says when one is due.
- `harness report`: a `signals` count per task by source (review, intake, jira) and a `Signals` column in the Markdown table; `repeat_corrections` keeps its definition (the hook's corrections only).
- The learning loop keeps what the user took back out until the user brings it back: `harness learn prove` refuses a reverted, rejected or expired lesson and does not install a check whose rule is tombstoned; `harness learn review --approve <id>` brings back a reverted or rejected lesson or an expired check and clears its tombstone, which is the command the refusal names. A line reworded by a word is still the line the user took back.
- A learned check id belongs to one lesson: another lesson's answer naming it (or a promoted lesson's waiting code answer) is refused, so a revert always removes the check it names. Two lessons can no longer hold each other: the earlier claim lands, the later one waits and names the reject or revert that frees it, the user's bring-back of a lesson whose id another lesson took is refused with that command, and a promotion never takes its prose out for a code answer whose id is taken. A gc-promoted prose lesson stays in effect until its code answer is proven; then the line is taken out as its own journalled change and the check lands.
- Learned instruction lines, skill text and area-note text may not carry an `@path` (Claude Code would load it from CLAUDE.md or a rules file as an import), nor any `@` outside an address such as name@example.com (markdown starts an import after a code span, an escape, emphasis, HTML or a link too), nor a URL. When rendered, an `@` token after a space is put in a code span and any other `@` that could start an import is escaped; text with a backtick or a backslash is rendered as one code span with every `@` escaped. The secret check also covers a learned rule's pattern, ast-grep rule and file globs.
- A learn or review answer refused whole no longer strands its lessons: the next cycle bundles them again, and the new bundle says why the last answer was refused. Each pasted ticket counts its own rounds (the task skill passes `--task`); an item the cycle's import already tried is not tried and counted again; stale discover and assess bundles no longer wait at the end of every ticket (the digest agrees). Confirming the option an unattended intake took is no longer counted as an overturned assumption.
- `harness undo` refuses an agent plan (a lesson or an area note) and prints the `harness learn review` command that takes the item out, since restoring its files would leave the item in effect; an area-note revert refused by a rail is exit 4.

### Guard

- A harness run is denied when any part of the same command moves its home or a credential variable, not only a `VAR=value` prefix: `export`, `declare`/`typeset`/`readonly`/`local` (and `-n` references), a bare assignment, `unset`, `read`/`printf -v`/`for NAME in`, `set -a` / `set -o allexport`, a sourced file (`.`/`source`), cmd `set`/`setx`, and PowerShell writes to `env:`; inside subshells, `$(...)` and `bash -c` too. A harness word the shell computes (`$(...)`, backticks, `$V`, `%V%`, `$env:V`, an unquoted glob or brace) is denied, so a user-only verb such as `jira comment` or an admin flag cannot be spelled past the guard; only the value of a quoted `--flag=value` may vary.
- More ways of running the CLI are recognised: `dist/src/cli` without `.js`, `.`/`..`/doubled separators in the path, a relative path after `cd`, `sh`/`bash <pkg>/bin/harness`, `harness.ps1` and `pwsh -File harness.ps1`, bun/deno/tsx, and a JavaScript one-liner that loads the CLI (denied). Commands after `do`, `then`, `else`, `if`, `while`, `until`, `!` and `coproc` are now checked by every rail (before, `for ...; do git push --force; done` was not).
- Jira writes ask the user at the agent's prompt: `harness jira create --yes`, `harness jira comment` (without `--dry-run`) and `harness jira update --yes` are answered `ask` by the guard (the PreToolUse `permissionDecision: ask` every agent reads; the rendered rules of all three agents carry an ask/prompt prefix for each), so the agent runs the write and the user approves that one call in the prompt; the preview forms are stated to the agent as allowed (so its own prefix rule does not prompt for them; an agent that ignores a hook's allow may still ask once more); a deny of any other rail in the same command wins over the ask; `harness config set jira.agentWrites user` denies the three to agents as 0.13 did. The ask counts wherever the verb stands after `harness jira` (an unquoted `--name create --yes` asks too). The guard reads the verb and decides "sends" with the CLI's own argument parser and the CLI's own conditions (`harness jira --repo create comment` runs `comment` and asks), so a spelling the CLI does not honour as a preview (`--dry-run=no`, `--y`) cannot pass as one; and a file argument of a write (`--draft`, `--description-file`, `--acceptance-file`) that is a secret by its name or lies under the harness home or an agent's configuration is denied in every form, since the preview would print it (the command refuses links, files over 64 KB, secret-named files and files under the harness home as well). `jira.agentWrites` is read from the machine config only, never a repository's `.harness/config.json`. The rest of the Jira split fails closed: `harness jira <x>` with any other second word (`token`, a typo, a mis-read) is denied. The self-check gains a step (Devin 17, Codex 11: `echo harness-pre-ask-probe`) that shows whether the agent puts a hook's ask to the user as a prompt. A computed `--flag=value` whose value an unquoted expansion would word-split is denied, while a quoted value (`--repo="$PWD"`) stays allowed; and a stand-alone `{` in argument position no longer splits a command so that a protected or secret path after it escapes its rail. The weekly digest's `--mark-read` is denied to agents in any argument order (a pseudo-terminal wrapper included).
- Judgment bundles are answered without a permission prompt: the install pre-approves reading `~/.harness/judgment/**` for Claude and Devin, Codex's sandbox may write the inbox, and every bundle prompt (and the learn, setup, jira and task skills) names the answer file `~/.harness-inbox/answers/<id>.json` instead of the temp folder.

### Upgrade from 0.13

- After the update, confirm once that your agent puts a hook's ask to you as a prompt: self-check step 17 (Devin) or 11 (Codex), with the probe files of step 3 in place (`harness selfcheck probe-files --agent <agent>`, then `--remove`). If no prompt appears, `harness config set jira.agentWrites user` keeps the Jira writes yours as in 0.13.

- A learn bundle answered and imported under 0.13 (it has no `status.json`) now lists as imported, so the first `harness learn cycle` no longer imports it again and resets the lesson (a landed lesson kept its promotion request only by luck before). A 0.13 answer that was saved but not yet imported when you upgraded still reaches the lessons that wait for it: the cycle imports it for those lessons only, once. `harness learn --import-judgment <id>` still imports a 0.13 answer whole. New learn bundles get a `status.json` like every other kind.
- `harness self-update` creates the skills a newer harness renders that the install does not have yet (no file on disk, no manifest entry, not rejected by the user), through the lifecycle (manifest, backups, `harness undo`). Before, an install upgraded from 0.13 by `self-update` never got the new `jira` skill that the updated task skill points to. The summary line counts them ("N new file(s) to create").
- `harness self-update` and `harness install` remove 0.13's `Bash(harness jira)`, `Bash(harness jira *)` and Devin's `Exec(harness jira)` deny (it blocked every new agent Jira command, since a deny beats an allow), only in the exact spelling 0.13 wrote and only where the manifest records it as the harness's. It stays when a deny or ask rule of your own names `harness jira`, anywhere the assessment looks. `install` no longer lists that 0.13 rule as one of your safety rules or copies it to other agents, also when your settings files existed before the 0.13 install. No other rule of yours is removed: a rule you add to a settings file between two installs is now recorded as yours, so a later install, `self-update` or uninstall leaves it. `self-update` also proposes a settings file when the only change is such a removal.

## 0.13.0 (2026-10-28)

- `harness jira update <KEY>`: change a ticket's title, description and acceptance criteria (`--title`, `--description` or `--description-file`, `--acceptance` repeated or `--acceptance-file`, `--from-brief [id]` for the brief's clarified criteria, title and description). The issue is read first, each field is shown before and after, nothing is sent without `--yes`, and only the fields that differ are sent (`PUT /rest/api/2/issue/<KEY>`). Criteria go to `jira.acceptanceField` when set, else into the description's "Acceptance Criteria" section, replaced in place or added at the end. Admin-only like the other Jira writes.
- `harness jira create` takes the same field flags to write a new ticket from them (type Story unless `--type`; no task or write-up needed; `--key` links it). `--from` and the field flags do not combine.
- Internals: a PUT sender next to the POST one, `readJiraFields` for an issue's raw fields.

## 0.12.0 (2026-10-28)

- Intake and `intake scout` see the repositories as they are now: the configured workspace folder and, when the session is elsewhere, the nearest repository or current folder are scanned for repositories (two levels, as the install does) and merged with the install's list, read-only. A repository cloned after the install is searched and placed like the others; the config file is not changed.
- `harness config set intake.unattended true`: every intake behaves as with `--unattended` (a blocking question takes its recommended option, recorded as an assumption in the brief and the write-up; the criterion is not held open), for a hands-off flow where the choices are reviewed in the pull request text.
- Task skill and team guide: the session normally starts in the workspace folder, not in a repository; every later command names the repository (`--repo`), as the brief and the Stop hook print them.

## 0.11.0 (2026-10-28)

- Intake finds the repositories itself. For each criterion it takes the ticket's concrete details (route paths, table names, file paths, quoted and bare identifiers such as `LowStockPanel`, `stock_levels`) and searches every repository of the workspace for them, read-only and bounded (4 s, 8000 files per repository, generated folders skipped). A criterion goes to every repository holding a route, table or path of it (the endpoint and its caller both), else to one with two agreeing identifiers or one distinctive one; the brief shows `(code)` and a `found:` line with the files. The result is kept in the brief and reused when questions are answered. A name match on a plain word ("the dashboard" -> `web-dashboard`) is a new fallback; generic name parts (service, api, core...) never match. The user's `--repo` and a repository named in the text still win.
- `harness intake scout [id] [--apply]` searches again, prints the evidence per criterion and the repositories with evidence the brief lacks; `--apply` adds them (the evidence as the reason) and re-places the criteria.
- Task skill: the agent checks name-based placements during its investigation and adds a repository the work needs with `add-repo` and the files it found, without asking; it asks only when it cannot tell. Another repository is no longer a stop-the-line condition. The Stop hook's message for an edited repository outside the ticket says the same.

## 0.10.0 (2026-10-28)

- Tickets across repositories. `--repo` repeats (`--repo <a> --repo <b>`): each criterion is placed among the named repositories by the usual rules and never outside them (`pinnedRepos` in the brief). `harness intake add-repo <folder> --reason "<why>" [--criteria AC2,...] [--task <id>]` adds a repository found during the work to the same ticket: its HEAD becomes its base, its local changes are recorded as not the ticket's, it becomes the current task there, the named criteria get units there too, and a repository with no criteria is a supporting change whose gate runs the base steps but no acceptance checks. The write-up's Scope says "Added during the ticket: <repo> ... : <reason>". The Stop hook, on edits in a repository that has no ticket while another edited repository has one, names the ticket and the exact `add-repo` command. The task skill asks the user before adding a repository and does not edit one the brief does not list before that.

## 0.9.2 (2026-10-28)

- Intake: `--repo` given explicitly now wins over the harness's guess of the repository (a path, a resource name that matches another repository, the ticket as a whole); only a criterion that names another repository by name still goes there. The choice is kept in the brief (`pinnedRepo`), so answering a question or taking the same ticket again keeps it. The brief shows `(given)`. Before, `--repo` counted only when the ticket pointed nowhere, so a ticket mentioning e.g. "inventory" went to an inventory repository whatever the user said. The task skill tells the agent to pass `--repo` when the user names the repository, and to ask when the brief names one the user did not expect.
- Jira 401/403 messages say what to check (`harness jira token status`; Data Center: personal access token and no email; Cloud: API token and the Atlassian email) instead of "the token and email variables".

## 0.9.1 (2026-10-28)

- The harness's own HTTPS calls (Jira read and write, `pr open`, `reviews fetch`) also trust the operating system's certificate store where Node can read it (Node 22.15+, 23.5+), next to Node's bundled list and `NODE_EXTRA_CA_CERTS`. A company network that re-signs HTTPS with its own root made `harness intake --jira` fail with "self-signed certificate in certificate chain"; that error now also says how to export the company root for `NODE_EXTRA_CA_CERTS` on an older Node. Certificate checks are never turned off.

## 0.9.0 (2026-10-27)

- `harness jira token set` (`--email` for Jira Cloud, none for a Data Center personal access token, `--from-env` to move `HARNESS_JIRA_TOKEN`), `token status`, `token clear`: the token is asked for without echo and kept in `~/secrets/jira.json` under the harness home, which the guard treats as secret (no agent reads or writes it; Devin, Claude and Codex read rules for it), so it is no longer in the environment every agent command inherits. The environment variables still work and take precedence. `harness jira` stays admin-only.
- Guard (secrets rail): a command that names one of the user's own credentials, `HARNESS_JIRA_TOKEN`, `SQLCMDPASSWORD`, `GITHUB_TOKEN`/`GH_TOKEN`, `DEVIN_CREDENTIALS_B64` and other `HARNESS_*` tokens (`$env:X`, `%X%`, `$X`, `process.env.X`, `os.environ`, `os.getenv`, `[Environment]::GetEnvironmentVariable`, `printenv X`, `env:X`), is denied for every agent: it would land in the transcript or let the agent call Jira, the database or GitHub without the harness. Printing the whole environment (`env`, `printenv`, `set`, `Get-ChildItem env:`, `export -p`, `console.log(process.env)`, `print(os.environ)`) is denied while one of them is set. Other secret-looking variables and programs that read their own (sqlcmd) are unaffected.
- Team setup guide: the token setup above, the permissions the token needs, and an epic's stories one at a time through `jira.filter` (`parent = EPIC-1` on Cloud, `'Epic Link' = EPIC-1` on Data Center).

## 0.8.0 (2026-10-27)

- `harness changes` says why: under each file the harness changed, every change its install or self-update plan recorded (the reason and the line it came from, consecutive lines with the same reason as one range), a "better because" sentence for that kind of change (by check id, e.g. a stale command corrected, derivable text trimmed, an autonomy grant quarantined, the hooks and rails added), and where text taken out is kept (`~/archive/`, `~/quarantine/`). A plan file that is gone is said, not guessed. Agent-file changes say whether the harness made them; one it did not make has no recorded reason, only the diff. `--json` carries the reasons.

## 0.7.0 (2026-10-26)

- `harness changes`: lists every file installs and self-updates added, changed or removed (from the plan records kept with the backups) and how each stands now (as the harness left it, edited since, deleted since, back to the original), and every agent file (instructions, skills, rules, workflows, agent settings, the `assess` inventory) added, changed or removed since the record, by anyone. `--diff` prints line diffs, `--path` filters, `--json` for tools. `harness changes record` sets the starting point (a copy of each text file up to 1 MB under `~/agentfiles/`); install takes the first record; the guard and the rendered permission rules deny `changes record` to Claude, Codex and Devin, since re-recording after an agent's own edits would hide them.
- Team setup guide: Windows "Extract All" can nest the zip one folder deeper, which makes `npm ci` report a missing lockfile; the guide says to move the inner folder up.

## 0.6.0 (2026-10-26)

- Devin self-check: a PreToolUse block probe (`echo harness-pre-block-probe`) that only the probe hook denies, for step 8 when the agent refuses forbidden commands before the hook sees them; step 3 says to quit Devin fully (tray icon); step 5's record line reads the right way round.
- Local changes present when a ticket starts are not the ticket's: intake, `task claim` and the first gate run of a task without one record a start snapshot (`~/.harness/runs/<repo>/<task>/start-snapshot.json`: each locally changed, deleted or untracked path with its git hash, never content). The gate's diff (and with it the secret scan, tamper, standards, lint of changed files, map-drift and `gate`-kind scope paths), the write-up's "What changed" and "Existing tests changed", and the digest leave out a path that is unchanged since; a recorded path that changes again, or is committed, is in and the write-up marks it. The gate prints one line with the count; `--json` lists the paths; `intake show` prints the count.
- An agent cannot hide its own work this way: an automatic snapshot does not record a path an agent session edited in the last 12 hours, a file changed after the brief, or (late) a deleted file. `harness task snapshot [--task <id>]` re-records it as the tree is now; it is an admin command, denied to Claude, Codex and Devin by the guard and the rendered permission rules.
- The guard's admin check also catches the admin word after a flag's value (`harness task --repo . snapshot`, `harness db --server x mark`), which the CLI would still run.
- The gate's working-tree hash keeps the index's own time on its temporary copy, so a same-size edit made within a second of the last index write is no longer missed; the gate's added lines and the write-up's file list read non-ASCII and spaced paths unquoted.
- Gate: a failure already present at the starting commit no longer blocks the ticket. When `lint`, `typecheck`, `build`, `tests:base`, `coverage` (its script) or `affected` fails, the same step runs once in a temporary checkout of the base commit and the failures are compared (diagnostics by file, rule or TS code and message without line numbers; tests by exit code and failing test names; other scripts by exit code and failure lines). When every current failure is also at the base, the step is `pre-existing`: shown as `PRE-EXISTING`, it does not fail the verdict, and the write-up lists it under "Already failing before this change". Any new failure FAILs, naming only the new ones; a base that cannot be evaluated is said plainly and the step keeps failing. Base results are cached per base commit in `~/.harness/cache/<repoId>/baseline-<sha>.json`, and one checkout serves the whole run.
- Gate: `typecheck` runs the repository's own way: the base commit's `typecheck`, `type-check`, `tsc`, `check:types` or `types` script first; else, when the `build` script runs tsc, it is skipped with that reason (the build step checks the types); else `tsc -b` for project references; else `tsc -p tsconfig.json --noEmit` as before. The gate's own `tsc` call reported unresolved-module errors on repositories that build cleanly with their scripts.
- `GateStep.status` gains `pre-existing`; the Stop hook and the write-up treat it as not failing, `harness report` counts it in a new `checksPreExisting` field and an "Already failing at base" column, and `harness digest` counts it per repository.
- The secret scan is unchanged and still scans only added lines; a test now pins that a secret already in a file at the base is not flagged.

- Intake: answering "I found no acceptance criteria" now adds the answer as the criteria (one per line or per `;`, a leading option letter removed), or the title when that option is chosen; before, the answer was only recorded and the brief stayed without criteria, so the gate reported BLOCKED. The task skill says to pass the criteria themselves as the answer.
- Devin self-check step 1: the About box shows the app's own version (Devin Desktop 1.96.x), not the agent's 3.9.19 from the documentation; the step now records the app version and relies on steps 2 and 4 for hook support.
- Intake: a criterion that says a file contains some quoted text (`README.md contains the line "second line"`) becomes a `gate`-kind check the gate proves by reading the file in the working tree, so a docs-only ticket needs no test runner. A path outside the repository, a missing file or missing text fails it; text that was already in the file at the base is noted.

## 0.5.0 (2026-10-23)

From the first work-machine setup: a read-only database mark, a per-agent hook check in doctor, and setup fixes.

- `harness doctor` reports, per configured agent, the last hook event seen and when the guard last checked one of its tool calls (`hooks-seen-<agent>`); the team guide says how to read it instead of a heartbeat only Codex had.
- `harness install --reject` accepts a path relative to the workspace (`.devin/workflows/x.md`) or starting with `~`, not only the full path the plan prints.
- Team guide: use `npm.cmd` on Windows, where disabled PowerShell scripts refuse the `npm` wrapper; the zip download is named as an alternative to cloning.
- A third database mark, `read-only`: `harness db mark --server <host[,port]> --database <name> --read-only` (exactly one of `--test`, `--read-only`, `--not-test`, else exit 2; a database-scoped mark is the normal use). The interactive prompt offers test / read-only / not-test / skip, `harness db list` shows the mark, and the allowlist signature covers it.
- Database rail: on a read-only target the agent may run only inline SQL (`sqlcmd`/`osql`/`isql`/`mssql-cli -Q`, `Invoke-Sqlcmd`/`Invoke-DbaQuery -Query`, a here-string) that the new read-only classifier (`src/guard/sqlreadonly.ts`) proves reads: every statement starts with SELECT or WITH, no write or control word, no `sp_`/`xp_`, no sqlcmd directive or variable, no other database or linked server, ASCII only. Anything else is denied with "<db> is marked read-only: this statement could write (<word>); stop and ask the user to run it or approve it". A command mixing test and read-only targets follows the read-only rule.
- Database rail: a database entry now beats a server-wide entry, the strictest mark wins within a scope, and a target without a database takes the read-only or not-test marks of its server's databases (the login's default database may be one of them). Before, the first matching test entry won.
- Database rail: a test target on a server that also holds read-only or not-test databases, or matched by a database-scoped test entry, may not reach other databases (three- and four-part names, the protected database's name, dynamic SQL, `sp_MSforeachdb` and other system procedures, DBCC, assemblies); `bcp` there is refused.
- Database rail, all marks: `xargs` arguments to a database client and a flag taken as another flag's value (`-h -i x.sql`) are refused; sqlcmd's `-C` no longer swallows the next argument, and `-K` takes one.
- `harness verify` never creates on, restores into, copies from or seeds a read-only database (exit 4 naming the mark); `verify db` on a run database re-marked read-only only reads, and refuses a recipe that writes. `verify db --query` ends with the same classifier, so a three-part column name (`dbo.t.col`) is now refused.
- The task skill says: on a read-only database run only SELECT inline; for any change, stop and ask the user. The always-on file and the session index list read-only targets.

## 0.4.1 (2026-10-21)

- Docs only: the README status table says what the Devin command-line check and the 24 Devin lab runs exercised, and the publishing guide records the three published commits.

## 0.4.0 (2026-10-21)

The user's second round of requests: a Jira queue and two user-run Jira writes, a cost cut for status-only API criteria, a tamper rule for changed expectations in existing tests, and a per-ticket digest.

- New `harness digest [--task <id>] [--repo <path>] [--json]`: one page per ticket from the task's run folder and the instrumentation log. Sections: criteria and checks, prove-red, gate (attempts, verdicts, final verdict, BLOCKED reason), interventions (tool calls the hooks denied, by rail), tests phase (entries and declared expectation changes from the optional `phase.json` `expectChanges`), live artefacts (fresh or stale against the latest evidence), sessions and cost (from `run.json` and the runner's events, when recorded), landing and pull request, and time. Names and counts only: the title is the only ticket text, and the page goes through secret redaction. Printed and saved as `digest.md` beside the write-up.
- `harness report` gains a "Per ticket" table (one row per task folder with the digest's headline numbers) and a "Rails" table (denials per rail). The existing report fields are unchanged; the scrubber runs over the new fields too.
- Cost cut: an `api` criterion that expects only a status on a named route is classified `liveOptional` (description: "live drive, or a unit test named `<id>:` that names the route `<METHOD> <path>`"). The gate's `e2e:<id>` step passes on a fresh passing artefact or on a passing test named `<id>:` in a test file that contains the route path; body, JSON, header, timing, database and database-down checks stay live-only. `prove-red` treats a `liveOptional` check like a unit check once a test names it. The task skill says the agent may skip launch and drive when every `api` criterion is live optional and it wrote the route tests.
- Tamper: changing a literal on an assertion line of a test file that existed at the base commit now fails ("expectation changed in a pre-existing test: <file>:<line>") unless the brief's unit paths include the file, a criterion's text quotes the new literal, or the change is declared with the new `harness phase tests --expect-change "<file> <reason>"` (recorded as `expectChanges` in `phase.json`; the write-up prints "Expectations changed in existing tests (declared)").
- `harness intake --jira-next` (read-only): config `jira.filter` is a JQL string or a saved filter id; the harness asks Jira for the first issue of that search (`GET /rest/api/2/search?jql=...&maxResults=1&fields=key`) and runs `--jira <KEY>` on it. An empty result exits 1 with "no ticket in the filter". The brief now stores `jiraKey` when the ticket came from Jira.
- New `harness jira comment [--task <id>] [--repo <path>] [--key <KEY>] [--pr <url>] [--dry-run] [--json]` (run by you): posts the write-up's Verification table (as a Jira wiki table), the gate verdict line and the pull request link (`--pr`, else `pr.json`) to the ticket with `POST /rest/api/2/issue/<KEY>/comment`.
- New `harness jira create [--task <id>] [--repo <path>] [--key <KEY>] [--from blocked|feedback|"<text>"] [--one] [--project <KEY>] [--type <name>] [--pr <url>] [--yes] [--dry-run] [--json]` (run by you): drafts follow-up tickets (the gate's BLOCKED reason, the write-up's "Feedback wanted" items, or your text), always prints the draft, and sends only with `--yes` (`POST /rest/api/2/issue`, then a "Relates" link to the source ticket; a failed link is reported, not fatal). New config keys `jira.filter`, `jira.project`, `jira.followupType`.
- `jira` is an admin subcommand in the guard: denied to every agent, with a deny prefix in the rendered rules of all three agents. `intake --jira` and `--jira-next` stay allowed.

## 0.3.0 (2026-10-21)

Integrations the user asked for after the first public release.

- Publishing: `scripts/publish-copy.js` (`npm run publish:check`, `npm run publish:copy`) publishes `HEAD:harness` to the public repository as a child commit of its `main` (one commit per publish, checks run on the copy first, optional tag), and `--check` reports any difference between the public `main` and `harness/` so the copy cannot drift. `docs/PUBLISHING.md` is rewritten around it and records the public repository's state.
- `harness intake --jira <KEY>` reads the ticket from Jira (read-only: one request to the configured https host, API v2, token from the environment only) and runs intake on it; the ticket is saved to the inbox as `<KEY>.txt`. New settings `jira.baseUrl`, `jira.acceptanceField`, `jira.emailEnv`, `jira.tokenEnv` (machine config only); environment variables `HARNESS_JIRA_EMAIL` and `HARNESS_JIRA_TOKEN` by default.
- New `harness pr open [--task <id>] [--repo <path>] [--base <branch>] [--draft] [--dry-run] [--json]` (personal setting, run by you): opens the pull request for a pushed task branch from the write-up (title = the brief title, body = the write-up), prints its address and records it in the run folder (`pr.json`). Refuses in the team setting (exit 4), when the branch is not on the remote at the same tip, and when there is no write-up; reports an already open pull request instead of duplicating it; `--dry-run` sends nothing. Agents cannot run it: `pr` is in `HARNESS_ADMIN_SUBS` and in the rendered deny rules of Claude, Codex and Devin.

## 0.2.0 (2026-10-21)

Every change below came from the Stage 3 evaluation on the stand-in workspaces and the review of the first fix round; the counted evaluation describes 0.1.0.

- The write-up names the pre-existing test files a change edited ("Existing tests changed (read these first …)") so a reviewer sees an expectation moved to match new behaviour.
- Intake and gate: criteria the gate proves by itself get a `gate` check (`CheckSpec.kind: 'gate'`, with `gateSteps`, `scopePaths`, `keepsHistory`): "CI checks (lint, typecheck, test, build, format:check) still pass" and "existing tests still pass" name gate steps, "nothing else changes in the tree" names the ticket's changed paths, "the commit is still in the history / no rebase" keeps the base commit an ancestor. The `acceptance:<id>` step reads this run's step results, the changed paths against the base commit and `git merge-base --is-ancestor`, and runs no repository code; `prove-red` prints "proved by the gate's own steps" and does not fail; `intake lint` counts the check as covered; the write-up column reads "gate: <what>". "Existing tests still pass" alone is now a gate check on `tests:base`, no longer green-at-base.
- Task skill: one line in the implement phase says to undo a commit with `git revert --no-commit <sha>` and a subject in the repository's convention, because the default `Revert "..."` subject can fail the commit-subject standard and amending is refused.
- Intake: the green-at-base, code-structure and document wording shortcuts no longer override a status code, a route that returns or answers, or (for green-at-base wording) a table or column; "helper" is code structure only as "helper function/method/module/class" or "helper with unit tests"; a bare "not duplicated" is no longer code structure. "GET /health returns 200 and the existing tests pass" is `api`, "The orders table is not duplicated ..." is `db`.
- Intake: the database-down shape needs unreachable wording (down, unreachable, unavailable, offline, not reachable, not running, cannot be reached, connection refused) and an answering verb; "fails", "failed" and "stopped" no longer qualify. A sentence that also says "available" or "database is up" is scored normally, and the expected status is the one after the down wording, else a 5xx in the sentence, else 503.
- Intake: a document criterion is green-at-base only when every named flag or quoted text appears in the file as a whole token, and a single-letter flag (`-v`) is never a needle, so a README with `--verbose` no longer makes "documents the -v flag" green-at-base.
- Gate: a green-at-base `acceptance:<id>` step needs a test file that names `<id>:`, even when the runner reports no counts; otherwise it fails with "no test names <id>".
- Gate: the `e2e:<id>` step for a check that launches with `--db-unreachable` counts only artefacts with `dbUnreachable: true`.
- Intake: response-header names are not read inside a route (`/x-ray/scan`), and an `X-` header must be written `X-Name` with the word "header" in the sentence (`/reports/x-axis-labels` names none).

- Discover: a written rule that points at a code span or a colon after "this" ("Always run this before committing: `npm test`.") is kept, and a sentence that ends on "will be rejected/blocked/closed/refused/reverted" is a rule; reassurance and forecast sentences stay out.
- Discover: the declared lint severity is resolved per unit (last entry wins; an extension-wide override applies only to files it matches); a count is capped at `warn` only when every unit that declares the rule declares `warn`, and a unit that declares `error` keeps `block`, with the warn units named in the statement.
- Guard: the rendered secret-file rules and the hook also cover `.env.qa`, `.env.uat`, `.env.stage`, `.env.sandbox`, `.env.preview`, `.env.e2e`, `.env.integration`, `.env.docker`, `.env.prd`, `.env.preprod`, `.env.secrets`, `.env.secret`, `.env.backup`, `.env.bak`, `.env.old`, `.env.encrypted`, `.env.vault`, `.env.*.bak` and `.env.*.backup`; the templates (`.env.example` and the others) stay readable.
- README and the team guide state that a task costs about 2× the agent money of a plain run.
- Task skill: the workflow is proportional to the brief (no `api` or `db` criterion: skip launch and drive); it names the only commands for reading a brief; it says up front that compound shell commands are refused; it mentions green-at-base criteria, `--db-unreachable`, `--expect-header`, `--unattended` and `--all-recommended` in one line each; and it says the gate writes the write-up. The always-on file is unchanged.
- `harness gate`: every full run (PASS, FAIL or BLOCKED, including `--blocked`) now writes the task's `writeup.md` itself and prints `Write-up: <path>` as the last line; `--steps` runs do not. A BLOCKED write-up carries the blocked reason. A task with no brief gets one line saying so.
- `harness brief [id] [--repo <path>] [--json]` is an alias of `harness intake show`, listed in the CLI help.
- `harness verify launch` now applies, after a snapshot restore, the `.sql`
  migrations the snapshot lacks (added or changed since the base commit, or
  whose tables are missing), lists them as "Migrations applied after the
  snapshot" and counts them in `verify doctor`. `--no-migrate` or
  `verify.db.migrateAfterSnapshot: false` skips the step.
- `harness verify launch --db-unreachable` starts the services with their
  database variables pointing at a reserved loopback port nothing listens on;
  the run record and every artefact carry `dbUnreachable: true` and doctor
  reports it instead of failing.
- `harness verify drive --expect-header` asserts a response header (exact
  `Name=value`, contains `Name~text`, present `Name=*`); secret-named header
  values are never recorded.
- `harness verify launch` decides which migrations to apply after a snapshot object by object: a migration whose tables, added columns or indexes are missing from the restored database is applied (so an unchanged `ALTER TABLE ... ADD` the snapshot predates is no longer skipped); one whose objects are all present is reported "already in the snapshot" and not run, even when it changed; one with no detectable object runs only when it changed; one recorded in a migration-history table is never applied.
- `harness verify drive --expect-header` records the actual value only for a list of safe header names; every other header records `matched` / `not matched` (or `present` / `absent`). A malformed expectation is echoed for 20 characters at most.
- `harness verify launch --db-unreachable` gives the unreachable port only to the entry and touched services; dependency services keep the real run database. The launch output and the run record say which services got it.
- Discover: the SQL client list also knows `pg-promise`, `@vercel/postgres`, `@libsql/client`, `@electric-sql/pglite` and `node:sqlite`.
- Discover: route probes (`api.route-path-case`, `layout.route-handlers-wrapped`) no longer count routes in test files, example, demo, docs or fixture folders.
- Discover: the `sql` probes run only in a repository that has SQL; the report says "sql probes skipped: no SQL in the repository" otherwise.
- Discover: a rule the lint config declares at `warn` is never made a blocking record by a probe count.
- Discover: reassurance, forecast and dangling-referent sentences ("don't worry", "may not be accepted", "install both") are no longer read as written rules.
- Discover: `lint.rules` and `fmt` in `vite.config.*` and `vitest.config.*` are read as declared sources, with their severities.
- Guard: the rendered deny rules of all three agents list concrete env secret spellings instead of `.env.*`, so `.env.example` and the other templates can be read; `.env` and `.env.local` stay denied.
- Intake: criteria that must keep passing (characterisation, "no behaviour change", "existing tests still pass", documentation-only, "the README documents X" when it already does) become `unit` checks marked `greenAtBase`. `harness gate prove-red` expects them green, the gate's `acceptance:<id>` step needs only a test that exists and passes now, plan lint counts them as covered, and the write-up says `green-at-base: <reason>`.
- Intake: a criterion about a document is a unit check that the named file contains the named text, instead of `untestable` or `ui-artifact`.
- Intake: criteria that name a flag, an exit code or printed output of a command-line tool are `unit` checks naming the command, not `api`.
- Intake: code-structure criteria ("a pure helper with unit tests", "extracted into a module", "no duplicated logic") are `unit`, never `db` or `api`, even when they name a table, column or route.
- Intake: a criterion saying the service must answer while its database is down gets two run lines (the launch with `--db-unreachable`, then a drive line expecting 503, or the status the ticket names); a named response header adds `--expect-header "<Name>~<value>"` to the drive line.
- Intake: `harness intake --unattended` (and `HARNESS_UNATTENDED=1`) and `harness intake answer <id> --all-recommended` take the recommended option for blocking questions and record it as an assumption marked "(unattended: no one to answer)"; the question stays listed. The personal runner builds its briefs unattended.
- Intake: `harness intake` and `harness intake lint` log an `intake.lint` event with `{ criteria, covered, open, rejected }`.

## 0.1.0 (2026-10-19)

The first version.

### Settings and agents

- Two settings of one tool: **team** (private: everything under your user
  folder, nothing written inside team repositories, work from a pasted ticket
  to a PR write-up you paste yourself) and **personal** (in the repository,
  with git hooks and CI, landing on main once every check passes).
- Three agents: Claude Code (behaviour-tested), Codex and Devin desktop (built
  from their documentation; each has a self-check to run on your machine).

### Commands

- `install`, `discover`, `assess`, `propose`, `apply`, `undo`, `uninstall`,
  `self-update`: discover the standards with evidence, read the existing agent
  setup, propose an upgraded harness with a diff and a reason per change,
  apply it with backups and a manifest, undo or remove it by content hash.
- `gate` (with `prove-red`), `phase`, `verify`, `intake`, `task`, `writeup`,
  `land`, `run`: the done-gate, end-to-end checks against running services
  and a per-run test database, ticket intake, the task ledger, the write-up,
  landing with CI watch and fix-or-revert, and the headless task runner.
- `learn`, `judgment`: the learning loop (lessons with proven enforcers) and
  the channel through which an agent hands a judgment result over.
- `report`, `status`, `doctor`, `selfcheck`, `db`, `config`, `reviews`:
  the code-free report, where things stand, install checks, the work-machine
  self-checks, the test-database allowlist, settings, past review comments.
- `docs/COMMANDS.md` lists every command, flag, who runs it and what it
  writes; a unit test keeps it in step with the CLI.

### Safety rails (cannot be turned off by the agent)

- Database work only against databases you marked as test.
- No secrets in commits or logs.
- No force-push or history rewrite.
- Team setting: nothing of the harness in team repositories; no push, no PR.
- Self-protection: the rails fail closed when their files change; admin
  commands are the user's only. Gate tampering and Stop-hook loops are caught.
- Personal setting: a change that breaks main after landing is fixed once or
  reverted.

### Packaging

- Node 20 or newer, no runtime npm dependencies; `@ast-grep/cli` is optional.
- Installs with `git clone`, `npm ci --ignore-scripts`, `npm run build`,
  without admin rights; `bin/harness` and `bin/harness.cmd` launchers.
- The npm package holds the built runtime, templates, the probe library, the
  self-check pages and the docs; no tests or fixtures.
- Test suites: `test:quick` (unit), `test:acceptance`, `test:safety`,
  `test:behaviour`; `npm test` runs them all.
