---
name: jira
description: Read the Jira project a ticket belongs to through the harness (a read-only local copy of its tickets, its field practice and its epics), answer questions about a ticket, an epic or the project from that copy, draft tickets in Jira's own markup and create them once the user approves the send, comment the result on a ticket, and update a ticket's fields. Use it when a brief's Epic block prints a run line, when the user asks what an epic or the project is about, when the user asks for a ticket, or when a ticket should carry the result.
---

# Jira: the project, its epics, and new tickets

{{CLI_NOTE}}

You read and write Jira through the harness only. The commands that read
Jira or the harness's local copy of it run without a prompt. The three that
write to Jira (`harness jira create`, `harness jira comment`,
`harness jira update`) you may run too: each shows what it would send first
(without `--yes`, or with `--dry-run`), and the form that sends is put to the
user as your tool's approval prompt. That prompt is the user's confirmation:
run the sending form once, wait for the prompt, and if it is declined do not
retry it or respell it; say what you would have sent and stop. The Jira token
(`harness jira token`) is the user's only (the rails block it for you).

## Cache the project

When a brief's `Epic:` block names a fetch command on its `run:` line (the
Jira cache is missing or older than 14 days), or a command below says a
ticket is not cached, run the command it names, for example:

```
harness jira fetch --from <ticket key> --since
```

The first run (`--all`, the form the brief prints when there is no cache)
copies every ticket of the project, oldest first, with the field catalogue
and the field rules (required fields, allowed values per issue type) into the
harness home, 2,000 tickets per run; run the `continue:` command it prints
until it says `Complete` (it saves its place every few pages, so a run that
died continues too). Later runs with `--since` copy only what changed. Other scopes, when the user asks
for them: `harness jira fetch --scope mine` (their
own tickets), `harness jira fetch --scope epic <KEY>` (one epic), and
`harness jira fetch --jql "<jql>"` (a search they give you). Then:

```
harness jira practice
harness jira map
```

`practice` prints how the project fills its fields (which fields, which
values, the story point scale, where acceptance criteria live); `map` prints
the epics with their tickets, and the tickets without an epic by component.
Read both once.

If `harness jira fetch` fails (no token, a network error, Jira refused the
search), do not retry it in a loop and do not ask the user to fix it now:
carry on with the ticket and add one line under the write-up's "Feedback
wanted": `Jira cache not refreshed: <the message>`.

## Understand the epics, then the project (end of the ticket)

When a brief's `Epic:` block names `harness jira digest --epic <EPIC>` on its
`run:` line, run it before the tests phase: it writes the bundle(s) for the
ticket's epic. At the end of a ticket (after the write-up), run
`harness jira digest` and repeat it until it says nothing is left: it writes a
bundle for every epic whose tickets changed, and one for the project once every
epic is understood. An epic of more than 40 tickets comes as parts (one bundle
per 40 tickets, oldest first, so every ticket is read) and then, once every
part is imported, one combining bundle whose answer is the epic's
understanding. Each bundle is printed with its folder and two commands.
For each: read its `prompt.md`, write the JSON it asks for at the path it
names (in `{{INBOX}}/answers/`, outside every repository), then run the two commands it names:

```
harness judgment submit <id> --from <file>
harness jira import-understanding <id>
```

Cite ticket keys for every point, from the bundle only; the harness drops a
point without a valid citation and says so. If an import refuses the result,
fix the JSON once as its message says, submit it again, import it again, and
move on. Bundles left waiting are printed again by the next digest.

The first time a project understanding is imported, run
`harness jira show <PROJECT>` and put its text in the chat with one line:
"Your notes go in <the notes path it prints>; I read them before every later
analysis." Ask nothing else.

## Answer from the cache

- `harness jira show <KEY>`: one ticket, its epic, and what is known of the epic.
- `harness jira epic <KEY>`: an epic, its tickets, and its understanding.
- `harness jira show <PROJECT>`: the project understanding and the user's notes.

These never call Jira. When one says a ticket is not cached, run the fetch
command it prints. Text marked "agent-written from the Jira cache,
unverified" was written by an agent from the tickets; the harness checked
only that every point cites tickets it fetched. Say so when you repeat it.

## Making a ticket

When the user asks for a ticket ("make a ticket for this", "open a
follow-up", "write that up as a bug"), you draft it, show it, and create it
once the user approves the send at your prompt. Never ask the user for a
field value you can default or leave unset.

1. Run `harness jira draft` (add `--for <KEY>` when the ticket it relates to
   is not the one you are working on, and `--summary "<one line>"` when you
   know it). It writes `{{INBOX}}/drafts/<name>.ticket.txt`: header lines
   `Field: value`, a blank line, then the body. The header is filled from the
   current ticket and the project's practice; `//` lines are hints with the
   allowed values and are never sent. If it says the Jira cache is missing or
   old, run the fetch it prints, then `harness jira draft` again (it replaces
   the skeleton you did not edit yet).
2. Edit the file with your file tool, always under `{{INBOX}}/drafts` and
   never in a repository: the Summary, the `h2. Description` (why and what,
   for the reader of the ticket) and the `h2. Acceptance Criteria` as `# `
   items, one testable criterion each. Jira wiki markup, not Markdown:
   `*bold*`, double braces around inline code, `{code}` blocks, `* ` bullets,
   `# ` numbered items, `h2.` headings. Leave a field `(unset)` rather than
   guess; leave `Sprint: (backlog)` unless the user gave a sprint id.
3. Run `harness jira draft --check <the file>`. It checks every name and
   value against the project's fields and required fields, converts Markdown
   it finds (rewriting the file), and lists each problem with its line. Fix
   them and run it again until it says `Draft OK`.
4. Run `harness jira create --draft "<file>"` (no `--yes`): it prints the
   ticket as Jira will receive it and sends nothing. Put that in the chat.
   Then run the command the check printed, `harness jira create --draft
   "<file>" --yes`: your tool asks the user to approve it, and the harness
   creates the ticket and prints the key and the link. The key is recorded in
   `<name>.ticket.created.json` beside the draft, and the same draft is never
   sent twice. If the prompt is declined, leave the draft where it is and say
   so; the user may edit it and ask again.

## Writing back to a ticket

- After the pull request is open and the user gave you its address, run
  `harness jira comment --dry-run` (it prints the comment: the verification
  table, the gate line and the pull request link), then
  `harness jira comment --pr <url>`: the user approves the send at your
  prompt, and the pull request is recorded for the ticket's learning signals.
- When the user asks for a ticket's title, description or acceptance
  criteria to change, run `harness jira update <KEY> ... --dry-run` (each
  changed field is shown before and after), then run it again with `--yes` in
  place of `--dry-run` (the user approves the send at your prompt);
  `--from-brief` writes back the brief's clarified criteria. In an
  `--acceptance-file` write one criterion per line, or mark each one (`# `,
  `1. `, `- `) when a criterion runs over several lines; the preview prints
  the item count and where the criteria go (the project's acceptance field
  or the description, and why), so check both against what you meant.
- Follow-up tickets from a blocked criterion or the write-up's "Feedback
  wanted": `harness jira create --from blocked` (or `--from feedback`) prints
  them; with `--yes` the user approves and they are created.

Each `--yes` (or `comment` without `--dry-run`) is one prompt; never add
`--yes` to a command the user did not ask the result of.
