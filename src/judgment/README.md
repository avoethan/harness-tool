# judgment

The shared protocol between the harness and the driving agent for anything
that needs a judgment (D4): naming conventions, choosing enforcers,
reviewing a proposed rule, understanding a Jira epic or a folder of code. A
pass writes a bundle, the agent answers, the harness validates and imports.
The agent never writes the harness state itself: the self-protection rail
denies its file tools under `~/.harness`, so the answer travels through
`harness judgment submit <id> --from <file>`.

```
~/.harness/judgment/<id>/bundle.json   the stamp { version: 1, kind, id, createdAt, note } over escaped data
~/.harness/judgment/<id>/prompt.md     what to decide and the result shape
~/.harness/judgment/<id>/status.json   { version: 1, kind, createdAt, submittedAt?, importedAt?, accepted?, rejected?, error? }
~/.harness/judgment/<id>/result.json   the agent's answer, saved by `harness judgment submit`
~/.harness/state/submits/<id>.json     who submitted it (written by the PreToolUse hook)
```

| File | What it holds |
|---|---|
| `kinds.ts` | `KINDS`: per kind the id shape, the id prefix, the result key that binds an answer to its bundle, whether an imported result may be replaced, and the import command printed after a submit. Kinds: `discover`, `assess`, `learn` (the three passes that predate this module), `review` (a second agent reviews proposed prose), `retro`, `jira-epic`, `jira-project`, `area`. |
| `index.ts` | `mintId`, `bundleDir`, `writeBundle` (escapes every string: hidden Unicode removed, secrets redacted, capped at 4000 characters, one line unless `keepLines`), `readResult` (the file-level checks every new import makes: id shape, bundle and kind, result present, 1 MiB, hidden Unicode, JSON object, `version: 1`, binding key, unknown top-level keys), `scanText` (the discovery injection patterns, the assess patterns for agent files and the autonomy phrases, as names), `escapeData`, `allowedOnly` (keep only what the bundle offered, report the rest), `listBundles` (kind and `pending` / `submitted` / `imported`), `markImported`, `markSubmitted`. |
| `submits.ts` | `recordSubmit` / `submitRecord`: session id, agent, tool, and when the hook input has them the transcript path and the subagent id. The first submit is the record; later ones are kept in `also`. An import uses them to label a review (cold, by a subagent, in the same session, unknown); the label never blocks anything. |

Bundles written before 0.14 carry no `kind`; `bundleKind` recognises them
the old way (an assess bundle has `reportSha256`, anything else is a
discovery bundle). The discover, assess and learn imports keep their own
checks this round. A new kind's import calls `readResult`, validates its
items, cites only what `allowedOnly` keeps, and ends with `markImported`
(also when it refuses the whole result, with `error`), so `listBundles`
shows what still waits. A submit that replaces a result resets the bundle
to `submitted`; a discovery result that was imported is never replaced.
A learn bundle without `status.json` was written by 0.13 (every 0.14 writer
stamps one), whose import left no record: its answer lists as `imported`,
so the first learn cycle after the upgrade does not import it again.
`listBundles` marks such a row `legacy`; the cycle hands a legacy answer
only to the lessons that still wait for that bundle (an answer saved but
not imported when the user upgraded), then stamps it.
