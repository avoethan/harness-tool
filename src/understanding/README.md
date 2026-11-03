# understanding

Area understanding (D13): the driving agent reads one folder of a repository
and answers with what the folder is for, its conventions and its traps, each
point citing files; the harness checks every citation, stores the note and
loads it around those files for every agent. The agent proposes, the harness
validates and applies: the agent never writes a note or a rule file itself.

- `tree.ts`: the folder's files as git sees the working tree (`writeTree`,
  then `git ls-tree -r -z` with modes): regular files only, no symlinks, no
  secret-named file, nothing whose real path leaves the checkout or lies in
  the harness state, the inbox or an agent's configuration. That one list
  builds the bundle, the note's tree record and the citation checks.
  `treeChange` counts added and removed files, and modified ones whose cited
  lines no longer hold; a change is due at max(3, 20%) of the files.
- `bundle.ts`: `harness understand area <repo> <folder>` writes the judgment
  bundle (kind `area`, `ua<yyyymmdd>-<6hex>`): file heads redacted (a head
  that still shows a secret is left out), the other names, the ledger's
  standards in scope, commit subjects (never an author), the tree record.
  `<repo>` resolves through `src/lib/repos.ts`: only a repository of the
  installed workspace, never the harness home or another protected folder;
  a task worktree is read in place under its main checkout's id. The folder
  is not the root, not agent configuration, without glob characters or an
  `@` markdown could start an import with (after a space or markup, or a
  second one in a segment; `packages/@acme/ui` and `a@b` are fine). The
  import checks the bundle's folder again.
- `import.ts`: `harness understand import <id>` validates the answer (one
  line per point, no injection or autonomy phrasing, no URL, no `@` path, no
  secret-shaped value; citations by membership in what the bundle offered,
  still in the tree, the line within the file), counts and reports every
  drop, refuses a purpose without a citation, an empty answer, or an area
  that moved too far, then stores `~/.harness/understanding/<repoId>/<area>.json`.
- `render.ts`: notes onto disk through the agent applier
  (`src/lifecycle/agent-apply.ts`, role `understanding`; the always-on
  pointer sentence through a second plan when notes appear or all go). The
  stored state changes only after the apply went through; files of notes
  that are no longer current are removed through each note's `rendered`
  list. A note file the user edited is kept and recorded for the digest.
- `refresh.ts`: notes due by date (expired, expiring within 14 days),
  `expireUnderstanding` (the end-of-ticket cycle renders afterwards),
  `revertUnderstanding` and `renewUnderstanding` (they render themselves).
- `store.ts`: the note files, `currentNotes` (not expired, not reverted),
  `appliedNotes` (what the files on disk show), `noteFor` (the deepest
  folder holding a path).

The rule files (`src/render/understanding.ts`): team
`~/.devin/rules/<repo>--area--<area>.md` and `~/.claude/rules/<repo>--area--<area>.md`,
personal `.devin/rules/area--<area>.md` and `.claude/rules/area--<area>.md`,
at most 40 lines, dated, marked as agent-written data. Codex, and every agent
in a task worktree, gets the note from the edit hook (`src/hooks/PostToolUse.ts`,
12 lines, once per session and area). Notes expire 90 days after import;
`harness understand list --due` names the due ones and
`harness understand show <repo> <folder>` prints one in full.
