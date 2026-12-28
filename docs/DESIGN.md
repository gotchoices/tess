# Design Principles

## Core Philosophy

Tess is a thin orchestration layer. It imposes just enough structure (stages, priorities, a file format) to give AI agents a reliable pipeline, and nothing more. The ticket files themselves are the source of truth — no database, no API, no state beyond the filesystem.

### 1. Filesystem is the database

Tickets are markdown files in stage folders. Moving a ticket to the next stage means creating a new file in the next folder and deleting the old one. Git provides the audit trail. This makes the system inspectable with `ls`, debuggable with `cat`, and portable across any project.

### 2. Agents own transitions

The runner doesn't move tickets — agents do. An agent reads a ticket, does the work, creates the next-stage file(s), and deletes the source. The runner handles the git commit after the agent completes. This keeps commits out of interactive agent sessions while ensuring clean commit-per-ticket history when running the pipeline. Before that commit it checks one thing about the transition itself: that the ticket's slug is no further along than the stage the prompt named (`stageOverrunFor`, `scripts/lib/tickets.mjs`). The commit subject comes from the ticket as it was picked up, so an overrun — an implement agent writing `complete/` without `review: skip` — would otherwise land looking like an ordinary advance. The runner halts uncommitted instead, exits 1 so a supervisor does not restart into a salvage that commits it under no ticket's name, and skips the end-of-run triage sweep, whose whole-tree commit would do the same. Agents still have freedom to split tickets, adjust priorities, or redirect to `blocked/` when questions arise.

### 3. Selection is a pluggable policy

How much a single invocation does is a strategy choice, not a fixed law. The default `live` strategy re-discovers the board after every transition and works the current highest-priority ticket, so the follow-up work a stage generates (a review that files a fix, a plan that splits) is picked up and drained in the same run. The `batch` and `chase` strategies instead snapshot the ticket list at startup — tickets created during the run aren't picked up until the next invocation, which caps a run to one stage per ticket (batch) or one root chased to done (chase) and gives humans a clean review point between runs. Pick `batch`/`chase` when you want that frozen-per-run boundary; pick `live` (default) to clear the pipeline, including its own follow-ups, in one pass.

### 4. Human-in-the-loop between runs

Tess is non-interactive. Run it, review the commits, then run again. The human decides when to advance, can revert agent work, adjust priorities, or rewrite tickets between runs.

### 5. Minimal coupling to host project

Tess integrates into any project without imposing structure beyond a `tickets/` directory. It doesn't care about the host's language, framework, or build system.

### 6. Single source of truth

Tess lives in one repo. All consuming projects reference the same agent rules and runner script. Bug fixes and improvements propagate to every project.

---

## Integration Model

Tess integrates into a host project via git submodule (standard) or symlink (alternative). In both cases, `tess/` appears at the project root and an init script creates the `tickets/` scaffold. See [INSTALLATION.md](INSTALLATION.md) for the full design.

Tess provides three things to the host project:

1. **The `tickets/` directory scaffold** — stage subdirectories, `.gitignore` for logs
2. **Agent rules** — canonical rules in `tess/agent-rules/tickets.md`, surfaced to agents via stub files or symlinks in `tickets/`
3. **The runner script** — `node tess/scripts/run.mjs`, invoked from the project root

---

## Stage Definitions

The pipeline stages, adapted from the original optimystic system:

| Stage | Purpose | Output |
|---|---|---|
| `backlog` | Parked specs not ready to work yet | `plan/` (when promoted) |
| `fix` | Bug triage: reproduce, research, hypothesize | `implement/` ticket(s) |
| `plan` | Feature design: research, resolve questions | `implement/` ticket(s) |
| `implement` | Build, test, validate | `review/` ticket |
| `review` | Code quality, test coverage, docs | `complete/` ticket |
| `complete` | Archived summary | — |
| `blocked` | Parked — spec proposals and external dependencies | Returns to any stage |

`backlog` is excluded from the runner's default stage set. Include it explicitly via `--stages backlog:<max>` to promote tickets when ready to work them.

---

## The Clean-Tree Invariant

**Before any ticket agent starts, the working tree is clean.** This is the first step of every run, and it repeats before each ticket.

The runner commits with `git add -A`, so every commit it makes captures *whatever is in the tree*, not *what that ticket changed*. That is deliberate — ticket agents touch arbitrary paths and the runner has no way to enumerate them ahead of time — but it means any edit already sitting in the tree gets absorbed by whichever ticket finishes next, under that ticket's name. A killed agent leaves exactly that residue behind, and the sweep that mis-files it is silent. Nothing is lost; what breaks is attribution, which is what `git blame`, `git bisect`, and any "these files landed together" audit rely on.

Rather than scope each commit, the runner guarantees there is nothing foreign left to sweep. `reconcileWorkingTree` (`scripts/lib/git.mjs`) probes the tree and, by default, commits any residue under its own honest message *before* the next agent adds edits of its own:

| Situation | Commit message |
|---|---|
| An interrupted ticket is named by the `.in-progress` marker (startup) or was the last ticket this run actually ran (mid-run) | `ticket(<stage>): <slug> (partial — salvaged from interrupted run)` |
| No owner can be determined — human WIP, an earlier `--no-commit` run, a marker already cleared | `tess: salvage uncommitted working tree (no ticket in progress)` |

Every outcome except "tree was already clean" prints the dirty paths and what was done with them; a clean tree costs one `git status` and says nothing. `--dirty-tree` selects the behaviour:

- `salvage` (default) — commit the residue, then continue.
- `abort` — refuse to start, print the paths and the commands to sort it out, exit 1. Startup only; mid-run there is no useful place to stop, so mid-run always salvages.
- `ignore` — the pre-invariant behaviour (residue rolls into the next ticket's commit), still with the notice. An escape hatch, not a default.

`--no-commit` suppresses the salvage — nothing commits, so nothing can be mis-attributed — but it does **not** soften `abort`: a refusal to start is not a commit, and an operator who asked for one gets it either way. `--dry-run` outranks everything: it prints the notice, names the commit a real run would have made (or the refusal it would have raised), and changes neither the tree nor the exit status.

A mid-run salvage that cannot commit — the deletion guard tripped, or git failed — stops the run through the same `stopped` outcome a `.stop` file uses, but the runner exits **1** rather than concluding with a clean `Done.`: an unattended caller must not read a refusal as a drained board.

Two details are load-bearing. The reconcile runs **before** the format migration and the completed-ticket prune, both of which make their own commits and would otherwise absorb the residue first. And the probe uses `git status --porcelain --ignore-submodules=dirty`: a submodule's dirty *content* is not committable from the parent repo, so counting it as dirt would make every run attempt a salvage that stages nothing and fails. A submodule whose HEAD moved still counts, because that gitlink bump is committable — unless it moves the pin anywhere but forward, which the runner refuses (below).

`--ignore-submodules=dirty` has a cost the reconcile itself cannot pay off. An edit sitting uncommitted inside a submodule's working tree is invisible to every commit the runner makes, because no parent commit can carry it — and that is not a mis-attribution, it is a loss: the stage commit says the ticket is done while half of the change exists only in a working tree nobody will look at. It happened twice on one slug. `1-lamina-failed-commit-keeps-refcount-changes` and its child both reached `complete/` with detailed write-ups — line numbers, named functions, test counts — while the lamina-side fix sat uncommitted in the submodule (once as a stash), and the only thing that caught it was a human diffing the cited commits against lamina's own history by hand.

So `commitTicket` runs a **second probe**, `inspectSubmodules`, at the one moment it matters: a ticket's stage is finished and its commit is about to claim so. It reads submodule paths from `.gitmodules` rather than a list in tess — tess is a submodule of several host projects, each with its own set — and runs a plain `git status --porcelain` in each one that is checked out. A declared submodule with no `.git` is skipped, and not merely tolerated: `git -C` on an *empty* directory (what `git submodule init` without `update` leaves) walks up and reports the **parent's** status, which would read the parent's own dirt as stranded submodule work on every ticket. Each dirty submodule gets its paths printed, the `git -C <path> commit` line that would save them, and a `Stranded-submodule: <paths>` trailer on the commit itself. The trailer is the durable half — the console notice goes with the run's output, while the trailer is what a later "did this ticket really land its submodule half?" audit actually meets.

It warns and commits anyway. A refusal here cannot prevent the strand: by the time `commitTicket` runs, the agent has already moved the ticket file, so a refused commit only leaves the board move for the *next* ticket's reconcile to salvage under the wrong ticket's name — trading a visible warning for silent mis-attribution. And because nothing in the runner ever cleans submodule content, stale dirt from an earlier interrupted session would wedge every subsequent ticket with no way for the runner to clear it. Only `commitTicket` probes, not `commitAll`: the salvage, resume-note and migration commits claim nothing about a stage being finished, and an implement agent is allowed to leave a submodule mid-edit between them.

**A submodule pin only moves forward.** `git add -A` records whatever commit a submodule has checked out. When that checkout has fallen *behind* the gitlink in HEAD — a rebase or pull moved the gitlink and nothing ran `git submodule update` afterwards — the sweep records the older commit, and the commit rewinds the pin under whatever subject it happens to carry: a salvage, a stage commit, a resume note. In SiteCAD that rewound the `lamina` pin six times before CI's pin check caught one, and a pushed rewind ships a build without the submodule commits it dropped. The runner never has a reason to record a rewind, while forward moves are how submodule fixes land, so `commitAll` applies the rule the host's CI pin checks apply: a gitlink move is committed only when the new pin descends from HEAD's. `inspectWorkingTree` classifies each dirty declared submodule (paths from `.gitmodules`, as above) by asking the submodule's own repository `git merge-base --is-ancestor`. A pin that is behind, diverged, or whose ancestry cannot be shown — a commit missing from the submodule's object store, or a gitlink staged by hand for a submodule that is not checked out — is *refused*: `commitAll` stages with an exclude pathspec for it, puts any already-staged copy back to HEAD's pin in the index, and prints a warning naming the path, both pins, `git submodule update <path>`, and the by-hand route for a rewind that is intended. A submodule HEAD does not record yet (one this change adds) commits normally.

Diverged and unprovable moves are refused along with backward ones because CI's pin checks fail any pin that is not a descendant of its predecessor: committing one only moves the failure from the runner to CI, where it is harder to undo once pushed. A refusal costs one warning, and the operator can still commit the move by hand. If a refused move was real ticket work — an agent committed inside a submodule on top of a stale checkout — the unmoved pin is still caught at that ticket's review (in SiteCAD, `check:commit-citations` requires the pin to move for a ticket whose `files:` names a `lamina/<dir>/` path).

A refused gitlink stays modified in `git status`, so the probe drops it from `entries` and `dirty` and reports it in `refusedPins` instead, for the same reason as `--ignore-submodules=dirty` above: counted as dirt, it would make every reconcile attempt a salvage that stages nothing and stops the run. A tree whose only change is a refused pin therefore reconciles as clean, after printing the warning, and every later reconcile and commit prints it again until someone brings the checkout up to date. The reconcile and the commits never do that themselves, or touch anything else inside a submodule: the older checkout may be there on purpose. The one exception is the per-ticket sync (below), which moves a checkout that was clean and sitting exactly on the pin its rebase replaced, and only forward: that checkout was following the pin, and the rebase is what left it behind. Every other checkout is still left alone. The classification costs git calls only when a dirty probe lists a declared submodule path; a clean tree still costs one `git status`.

Every unscoped `git add -A` in the runner — the per-ticket commit, the migration commit, the resume-note commit, the pre-existing-failure triage commit — is safe as a consequence of this invariant. All four, and the salvage itself, go through the single `commitAll` in `scripts/lib/git.mjs`, so one probe, one mass-deletion guard and one pin guard cover the lot: if a commit cannot be made, the runner says so rather than proceeding on a tree it does not understand. The two commits that stage a *named path* instead (`prune-completed.mjs` for `tickets/complete`, `pre-existing-error.mjs` for the known-failure ledger) are safe by their own construction and deliberately stay outside `commitAll` — they pass the same pathspec to `git add` and to `git commit`, so neither can pick up anything foreign. The commit's pathspec is load-bearing: a bare `git commit` takes the whole index, so a stale submodule pin someone staged by hand — which `commitAll` refuses and the reconcile reports as clean — would ride in on the next prune commit.

`scripts/garden.mjs` is deliberately **outside** the *stage-transition* pipeline — it is not a `run.mjs` stage, and it commits at the repo root in one shot rather than per-ticket. It is not outside the clean-tree invariant: its end-of-run commit is a fifth unscoped `commitAll`, so the same reasoning applies to it, and it calls `reconcileWorkingTree` at the top of its `main()` — before the gardening agent runs and before that commit. Ordering against the commit alone would not be enough: a reconcile sitting between the agent and the commit would salvage the gardener's own output under the salvage message.

Two things differ from `run.mjs`. The mode is hard-coded to `salvage` — garden is human-invoked and single-shot, so the operator is at the keyboard and sees the notice either way, and a `--dirty-tree` flag of its own would be a knob nobody needs. Ownership still comes from the same `tickets/.in-progress` marker, read non-destructively: garden never writes one, but the runner may have left one behind, and salvaging that residue under "no ticket in progress" would state something untrue.

`scripts/release.mjs ship` (rules in `scripts/lib/ship.mjs`) commits through `commitAll` too, so it reconciles first — in `abort` mode. A ship is a deliberate human act with no interrupted ticket to attribute residue to: salvaging would commit someone's work in progress under a message nobody chose, and sweeping it into `tess: ship release <CODE>` would mis-attribute it outright, so a dirty tree is refused with its paths listed. `--no-commit` skips the check along with the commit. Its moves use `git mv` for tracked tickets because the deletion guard reads `git status`: a staged rename shows as `R`, while a plain rename shows as a deletion plus an untracked file, and a release folder of more than a hundred tickets would trip the guard.

---

## Per-Ticket Sync

**After each ticket's commit lands, the runner tries to land it on the checkout's upstream branch too** — fetch, rebase onto it, push — rather than let a checkout accumulate many tickets' worth of unpushed history before anyone looks at it. Design: a team message from the host project's VP of Engineering, approved by its CEO, 2026-10-30; the motivating incident was the opposite of silent — a multi-checkout board running unsynced for days produced a single hand-rebase of 511 drifted commits costing several hours and a large fraction of a week's AI spend, and every checkout running the same way was paying the same tax continuously, just never all at once where anyone could see the total.

`syncAfterTicket` (`scripts/lib/sync.mjs`) runs once per successful ticket, right after `commitTicket`, with the same per-run `ctx` every strategy already threads through `runOneStage`. It is a no-op — logged once, not every ticket — on a checkout whose `HEAD` has no upstream (`@{u}` unset): tess runs in more contexts than a shared multi-checkout board, and this mechanism exists for that one, not for every checkout tess has ever been pointed at. `--no-commit` and `--no-sync` both disable it outright, for the obvious reason in the first case and because an operator may want ticket commits without touching the remote in the second.

A clean rebase just pushes. A push that loses a race to another pusher — not a conflict, just someone else's fast-forward landing first — retries fetch-rebase-push a bounded number of times rather than force-pushing; nothing here ever force-pushes, under any circumstance. A push refused by a local `pre-push` hook (git's `failed to push some refs` with no ref status line) is different: the hook judged the commits themselves, and replaying them gets the same answer, so the runner prints git's output and writes `.sync-blocked` at once, skipping the failure budget, until a person fixes the refused commit. Any other push failure — network, authentication, a server-side `[remote rejected]` — prints git's output and counts as one sync failure.

**A ticket one side edited while the other side's stage moved it on** needs care whether or not git reports a conflict. A stage ends by deleting the ticket's file and writing a new one in the next folder, and what git makes of an edit pushed to the old file meanwhile depends on how alike the old and the new text are: a conflict (modify/delete), a clean merge into the moved file (git saw a rename), conflict markers inside it, or two copies under one slug. Each can lose the edit. (SiteCAD, 2026-12-24: a requirement was added to a ticket in `implement/` while another checkout built it; the resolve agent, told to stage the conflicted path and nothing else, removed the old copy, and said so in its last message, which nothing reads. Three times in November git merged such an edit into a ticket that had just reached `complete/`, with no notice, where nobody reads it.)

So the runner finds these edits before git starts (`unseenEdits`), by comparing the merge base with each side's tip: an unseen edit is a ticket that one side no longer has in the folder it had at the merge base, while the other side still has it there, with other text. A ticket's place is its folder and slug, so an edit that also renumbered the file (`x.md` → `1-x.md`) is found too, and both directions count. It is not one when the text did not change, or when the moving side already had that very text when it moved the file. A ticket both sides moved is the two-moves case below. In a conflict round, the files of a ticket with an unseen edit go to the side that moved it (`settleEditConflicts`); the edit is in hand, so this is not taking one side wholesale. When nothing else is in conflict no agent starts.

The first gate after the rebase (`gateUnseenEdits`) then places each edit by where the ticket is now:

- **Git merged it into a file in a working stage, with no conflict:** it stays there. Whoever works the ticket next reads it, and a changed header line such as `prereq:` stays applied.
- **Any other edit is the runner's to place.** The ticket's new files go back to exactly what their stage wrote, which undoes git's merge into a finished ticket, and a second copy is removed. If the ticket has one new file of its own slug and it is not in `complete/`, the edit is appended to it under the heading `## Added while this stage was running, may not be built`, as a diff rather than its added lines, since an edit can also take a requirement out, with the old path and the commits that made it. A commit of ours is named by its subject alone, because the rebase has given it another hash.
- **If the ticket was finished, split, or deleted with no successor,** placing the edit takes judgment, and one bounded agent turn decides about all such edits of the sync. Its prompt shows, for each, the commits that moved the ticket, the files they wrote and the edit as a ready section. Work or a check that the code does not already meet becomes a new ticket; a plain note is appended to the finished ticket under the same heading, never worked into its text, where it would read as done; an edit of a split ticket goes to the successor it fits; an edit of a dropped ticket puts the file back, unless the deleting commit says why it was dropped. The runner checks the board and not the agent's words (`droppedEdits`): for each edit, either a ticket file whose index entry the turn added or changed gives the old path, or the old file is back and the ticket has no other copy (beside a finished ticket, the duplicate-slug turn would delete it as stale). Otherwise the sync fails, with the path in the reason.

What the gate changed is committed as `sync: keep ticket edits made while a stage ended`. If the push then loses its race, the next attempt starts from a merge base that already holds the edit, so it is not asked about again. One gap remains, which the split-race and verify gates share: if the runner is killed after the rebase finished and before its gates did, the branch already holds the replayed commits, and the next sync finds nothing to check.

A rebase with any other conflict hands it to **one bounded agent turn per conflicting commit**, reusing the same `runAgent` (`lib/process.mjs`) every ticket stage already uses, at `difficulty: 'hard'` regardless of the ticket's own difficulty — reconciling two authors' real intent without destroying either side is not an easy-tier task. The agent is told which commits are "ours" (about to be replayed) and "theirs" (already on the upstream tip it hasn't seen), and the files currently conflicted. It is explicitly told **not** to run `rebase --continue`, `rebase --abort`, `commit`, or `push` — those stay the runner's own git-state transitions, verified mechanically, for the same reason `runOneStage` never trusts a ticket agent's own narration of whether it succeeded: the runner checks `git diff --diff-filter=U` for remaining conflict markers and the agent's own exit code, not what it said in its final message. Exit 0 with zero unmerged paths is the only shape that reads as resolved; anything else is `git rebase --abort`, which restores the tree to exactly what it was before the attempt — the ticket's local commit survives, unpushed, un-rewritten.

The design's hard rule against resolving a conflict by taking one side wholesale — carried into the resolve prompt itself — is the same incident-shaped caution as elsewhere in this document (§ above, the submodule-rewind history): a mechanically-plausible resolution that silently discards one side's real, intended change is worse than no resolution, because it ships quietly. For the same reason, a ticket-file conflict that is purely two stage-folder moves of the same slug is **not** special-cased into a mechanical resolution yet, even though it is probably the single most common conflict shape on a multi-checkout board — the rename/delete git presents for that case varies enough that a first cut of "just pick the more-advanced stage" risks being exactly the kind of wholesale-taking the rule above forbids. Every conflict except the edit-against-move above, ticket-file or otherwise, goes through the resolve agent for now; a mechanical fast path for the pure-stage-move case is a plausible follow-on, not a gap in this version.

A rebase that reports success with no conflict at all is still checked before it is trusted. After the gate for unseen edits above, which has to come first because the second copy an edit can leave would read as a stale duplicate here, `findDuplicateSlugs` (`lib/tickets.mjs`) re-reads the whole board for a ticket slug now sitting at more than one path — the shape a rebase produces when two independent histories each legitimately create a file for the same slug, which git never treats as a conflict because the two paths genuinely don't overlap. (SiteCAD's own `check-ticket-slug-uniqueness.mjs` catches the same invariant in CI; this is the client-side twin that catches it before the push that would make it CI's problem, reusing tess's own generic board-walk rather than reaching into a host project's script.) A finding here gets the same one-bounded-agent-turn treatment as a real conflict — the duplicate's paths, and the same most-advanced-copy convention `indexAllTickets` already applies silently for prereq lookups, so a human-legible resolve matches what the board would otherwise do invisibly: delete the stale copy, or rename one and fix any `prereq:` naming it, never guess. Because the rebase has already finished successfully by the time this gate runs, there is no in-progress rebase left to `--abort`: a resolve that succeeds is committed as its own commit (the agent never commits, same rule as above); a resolve that fails resets the branch to the commit recorded just before the rebase started — the `--abort` equivalent once a rebase has already landed.

A third gate catches the sibling shape: two checkouts that pick up the **same** ticket and each split it — deleting the parent, writing child tickets with different slugs — land as a clean rebase with no duplicate slug anywhere, since neither side's children share a name with the other's. (2026-11-13, SiteCAD: `sitecad-a`'s four-ticket split and `sitecad-b`'s three-ticket split of the same parent, 15 seconds apart, caught by a person comparing both checkouts before either pushed.) The board re-read cannot see it, because by then the parent is gone on both sides, so `findSplitRaces` reads history instead, before the rebase: one `git log --no-renames --name-status` per side (`--no-renames`, because with rename detection a stage move is one `R` line and its delete disappears) for a ticket path both sides deleted. For each, it collects each side's successors: the slugs added by the commit that deleted the parent, then by any later commit deleting a successor, so a child that was split again carries its grandchildren. It reports the parent only when **each** side has a successor the other lacks. Comparing successor sets, not the shared deletion alone, is what keeps out the shapes that are not a race: the same stage move made on both sides (equal sets; a content difference is an ordinary add/add conflict), a move where one side also filed a ticket (one set contains the other), both prune sweeps deleting the same `complete/` file (no successors), and one side declining the ticket while the other worked it (no successors on one side — a different problem, not handled here). The same stage move made on both sides where each side also filed a *different* ticket is reported: both checkouts worked the same ticket, which needs a person's attention anyway, and when both moved it to `review/` or `complete/` it counts as code on both sides (below), so the sync stops at once instead of sending the moved ticket to the conflict resolve agent.

The runner, not the agent, picks which split survives, so the outcome is predictable and checkable. A split with a successor added under `review/` or `complete/` has code committed for it (a ticket reaches `review/` only from an implement commit); it is kept over one without. When neither has code, the split already on the upstream is kept: other checkouts can already see it and may have started working it, while ours was never pushed. When **both** have code, removing either means reverting code, so no rebase is attempted and `.sync-blocked` is written at once, skipping the failure budget, with the parent and both sides' commits as the reason. Otherwise, after the duplicate-slug gate, one bounded agent turn is told which split to keep and asked to `git rm` the other's tickets, first carrying any requirement only the discarded split stated into the kept ticket it fits, and to re-point every `prereq:` that names a discarded slug. The runner then checks the board itself: every discarded ticket gone, every kept one still there, no `prereq:` naming a discarded slug, no duplicate slug. It commits the result as `sync: discard duplicate split of <parent>`, staging only the tickets folder, without the files that were untracked there before the turn (as the two gates before it do: a ticket a person is still writing would be deleted by a later gate's reset); any failed check resets to the pre-rebase commit, as the duplicate-slug gate does. Discarding is a new commit that removes ticket files, never a rewrite of either side's commits, so both splits stay in history. One gap is accepted: when ours is kept, the discarded split's children were already pushed and a third checkout may be working one; its later stage move of that child lands as "deleted on one side, advanced on the other", which this gate does not report (a `NOTE:` at `chooseSplit` says when to revisit).

Once the rebase and these three gates are through, `followSubmodulePins` (`scripts/lib/git.mjs`) catches the submodules up. `git rebase` moves a gitlink in HEAD and the index but never checks the submodule out, so when the other checkout has moved a pin, every later ticket in the run would otherwise build and test against the submodule commit it replaced — in SiteCAD, an old `lamina` whose type errors and edition mismatches read as real code bugs, and a refused-pin warning on every commit. For each declared submodule whose gitlink the rebase changed, it checks out the new pin (detached, as `git submodule update` leaves it) when the checkout's working tree is clean (no untracked files either), it sits exactly on the old pin, and the new pin is present (one `git fetch` in the submodule if not) and descends from the old one; any other checkout stays where it is, with one log line and the refused-pin warning above (§ *The Clean-Tree Invariant*). A followed submodule's own submodules then go through the same step against the pins it records, since a nested checkout left on the old commit would read as uncommitted content in it — a stranded-submodule notice on every later commit, and a refusal as dirty at the next follow. It runs only after the ticket gates, because a failed gate resets to the pre-rebase commit and so restores the old gitlinks; a git error inside it is logged and never fails the sync. Rebuilding whatever the host project builds from a submodule is left to the host: the runner checks a commit out and stops there, and a host that needs the rebuild before its own check does it inside `sync-verify-command:` (below).

The last gate is the host's own. A conflict-free rebase can still break the build: one side changes a shape (a type, a signature, a test helper) and the other side's new code still uses the old one. Neither git nor the board sees it, and before this gate the result was pushed as is. (2026-11-22, SiteCAD: two clean rebases in one day each replayed a test written against a shape the other checkout had just changed, and each broke `dev`'s build until a triage commit or a person fixed it.) A board that declares `sync-verify-command:` (`lib/project-rules.mjs`) has the runner run it, through the same runner as `gate-command:` and with a 20-minute cap, when the rebase replayed code onto new code: the upstream had commits this checkout lacked, and both `<upstream>..HEAD` and `<merge-base>..<upstream>` change something outside the tickets folder. Most syncs replay only ticket moves, or onto only ticket moves, and skip it, which is what keeps a whole-project check affordable on every ticket. The two ranges ride in the environment (`TESS_SYNC_OURS`, `TESS_SYNC_THEIRS`) so the host can narrow the check to what they touched; tess has no notion of what a host's build is. A failure gets one bounded turn, at `difficulty: 'hard'` like the others: the command's output tail, both ranges, and the instruction to keep both sides' intent, never revert either, and leave git-state transitions to the runner. The runner then reruns the command itself. A pass commits whatever the turn changed (compared against `git status` just before it) as `sync: fix the build the rebase onto <upstream> broke`; a turn that changed a submodule, a nonzero exit, or a second failure fails the sync: the branch resets to the pre-rebase commit, files the turn created are removed (the next ticket's commit would sweep them up under its own name), and each submodule checkout `followSubmodulePins` just moved goes back to the pin it left, since the reset restored the old gitlinks. The gate runs after the submodules follow because the check has to see the tree the push would publish.

A resolve failure — conflict, ticket edit, duplicate-slug, split race or verify — counts against `MAX_CONSECUTIVE_SYNC_FAILURES` (3 — "a few tickets", not one and not ten) tracked in-memory on `ctx` for the life of the process; a clean push resets it to zero. Spending the whole budget writes `tickets/.sync-blocked` — the attempt count, the reason, the commits and files involved — and the ticket outcome becomes `'stopped'`, the same outcome kind a `.stop` file or an unsalvageable dirty tree already produce, so every strategy's existing `if (outcome.kind === 'stopped') break` needed no change at all. The two failures no retry can clear, a pre-push hook refusal and a split race with code on both sides, skip the budget and write the file at once. `run.mjs` then exits **3**, not the `75` a supervisor wrapper reads as "restart me, my own code moved" — this is a real failure the supervisor must not spin on.

**Nobody deletes `.sync-blocked` by hand.** `run.mjs` sweeps it at startup, before touching the board at all (but after the clean-tree invariant above, which a rebase needs) — tries the same sync once more, clears the file on success, or updates it (preserving `firstBlockedAt`, bumping `attempts`) and exits the same way on a recurring failure. Restarting tess — a fresh process, a fresh `tmux` session, whatever a supervisor's crash-watch does on exit 3 — *is* the retry; there is no separate unblock command. A run whose own sync is disabled (`--no-commit`/`--no-sync`) skips the sweep rather than clear a block it never actually re-verified, which would otherwise erase information the next real sync attempt needs.

---

## Traversal Strategies

The runner is split into two layers: a fixed pipeline (reconcile → discover → topo-sort → agent invocation → commit) and a pluggable **strategy** that decides which ticket runs next. Strategies live in `tess/scripts/lib/strategies/` and share the same per-ticket runner (`lib/run-ticket.mjs`), so they cannot diverge on idle-timeout retries, in-progress state, or commit cadence — only on selection. `batch` and `chase` select from a snapshot frozen at startup; `live` re-runs discovery every iteration.

### `live` — continuously reassessed (default)

After every stage transition, live re-discovers the entire board from disk and re-applies the same priority policy `batch` uses — `--stages` order across stages, `prereq:` topo then sequence then arrival in the stage (Q14) within a stage — picking the current highest-priority runnable ticket. Because it reads disk each iteration, tickets created mid-run compete for "what's next" immediately: a `review` that files a `fix` sees that fix (highest priority) resolved next; a `plan` that splits into `implement` tickets sees them ranked in at once. A ticket whose prereq is *behind but still advancing* is skipped only for the current pass and becomes selectable the instant its prereq moves forward, so a whole prereq chain can drain in one run. Errored, timed-out and not-runnable slugs are excluded for the rest of the run (an interrupted one resumes next run via its note), and a same-stage dependent of any ticket skipped in a pass is skipped with it, since the stage-rank gate alone would let it through; a per-slug transition cap and a global run cap backstop regress/respawn loops. Best for unattended runs that should clear the pipeline — including its own generated follow-ups — always working the most important thing next.

### `batch` — stage-major

The original behavior: drain every selected stage in `--stages` order, advancing each ticket by exactly one stage. Best for steady throughput and a clean review boundary per run; each run produces a stage-of-progress diff. The snapshot is captured once at startup and topo-sorted by `prereq:` within each stage; lower sequences come first.

### `chase` — ticket-major

Pick one root ticket and follow it through `plan → implement → review → complete` (or `fix → implement → review → complete`) in a single run, then move to the next root. Best for focused work on a single feature, or for keeping the in-flight set small.

**Successor lookup is by slug, not by filesystem diff.** After each stage transition, chase looks for the same slug in any forward-ranked stage (so a ticket that skipped one — `fix/ → review/`, or an `implement/` ticket whose header says `review: skip` landing in `complete/`), then in `blocked/` and `backlog/`. The diff approach was rejected because tess is intentionally tolerant of other agents (humans, sibling pipelines, parallel runners) modifying `tickets/` concurrently; attributing every new file to the agent we just ran would be wrong.

**Block / backlog cascade.** When a chain ends because the agent landed the slug in `blocked/` or `backlog/`, that slug is added to a per-run `deferred` set. Subsequent root tickets that list a deferred slug as `prereq:` are skipped — and the skipped root is itself added to `deferred`, so the cascade is transitive. This is the chase-equivalent of "don't bother with the work whose prerequisite just bounced."

**Splits.** Agents may split one ticket into multiple next-stage tickets. Chase follows the same-slug branch and leaves the siblings in place; they become roots in a future run. Trying to follow all splits in one chase would conflate "follow this idea" with "drain this layer," reintroducing the stage-major behavior chase was designed to avoid.

**Safety cap.** A single chain is bounded to 6 stage transitions to guard against regressive loops (e.g. an agent moving `implement` → `plan`). The natural pipeline tops out at 4–5 transitions.

### Why explicit strategies, not a knob

A single parameterized loop (`depth` = 1 means batch, `depth` = ∞ means chase) was considered and rejected. The modes differ in *intent* — "reassess and always work the top priority" (live) vs "advance everything once" (batch) vs "finish this one thing" (chase) — and in error recovery (chase needs the deferred-cascade rule; live needs the exclude-and-reassess rule; batch needs neither). They also differ in whether selection reads a frozen snapshot (batch/chase) or live disk state (live). A shared loop with mode flags would entangle these and make the subtlest behavior the default of every read; explicit strategies keep each contract obvious at the call site.

---

## Backlog Gardening

### Why

Every processing stage except `complete/` is generative: `fix` emits implement tickets, `plan` emits implement + backlog tickets, `review` emits fix/plan/backlog tickets. `backlog/` has exactly one drain — the human — and it fills as a flat list with no severity signal, so triage cost grows linearly with agent throughput and the human ends up deciding from educated guesses. Ticket production is proportional to *work done* (each run audits each change's neighborhood), not to defect density, so the queue never converges on its own. Detection ability also rises with each model generation, so the fixed point is not "no findings" but "findings below an explicit interest threshold." Two rule-level counters already exist (triage metadata at file time, the *Architecture first* ladder); gardening is the queue-side counterpart.

### What

A **gardener** is a dedicated agent pass over `backlog/` (its own script, `scripts/garden.mjs` — deliberately not a `run.mjs` stage, since it traverses the whole queue at once rather than transitioning tickets one at a time) whose output is *fewer, better-ranked decisions* for the human, not code:

1. **Backfill** — verify every backlog ticket carries `severity:` / `likelihood:` / `tradeoffs:` headers and at least one specification anchor (see agent rules); derive missing ones from the ticket body and code, never inventing a code the specification doesn't have.
2. **Cluster** — group tickets that are instances of one class (same root mechanism, e.g. "text/numeric coercion inconsistencies," "schema-change propagation") into a single **theme ticket** whose deliverable is the invariant that retires the class (type change, property test, boundary assertion), with the instances folded in as evidence arms. Merge duplicates outright.
3. **Rank** — order the surviving queue by release first (the top level of `backlog/` is current; release folders follow in `releases.md` order), then severity × likelihood, then cost, surfacing the handful of genuine decisions.
4. **Propose declines** — list the top-level tickets that have waited past a threshold (default 60 days) for the human to decline, promote or defer. A ticket nobody has chosen to act on for that long is evidence it sits below the interest threshold, and asking about it periodically keeps the queue from only growing. Age counts from the ticket's arrival at the top level, not its filing: re-sequencing is the gardener's own bookkeeping and must not reset it, while a ship or a parking-back from another stage is a fresh choice to keep the ticket current and does.
5. **Execute human feedback** — when the human declines tickets (via feedback the gardener is invoked with, or by prior conversation), the gardener deletes them **and plants an accepted-tradeoff `NOTE:` comment at the code site** (see agent rules, *Accepted tradeoffs*) so future reviewers don't re-discover and re-file the finding. The code comment — not a ledger file — is the durable decline record, because it sits exactly where the next reviewer will look. Promotions, deferrals to a release folder and pull-forwards out of one are executed the same way: only when the human asks.

The gardener never promotes to `plan/` on its own, never moves a ticket between releases, and never declines without human direction — consolidation, ranking and proposals are autonomous; promotion, deferral and decline are the human's calls, made cheaper.

### Mechanics

`scripts/garden.mjs` hands the whole backlog to one agent invocation: the prompt is `agent-rules/garden.md` + the shared cross-stage conventions from `tickets.md` (stage blocks stripped) + the project rules addenda + a header-level inventory of every backlog ticket, sub-folders included, grouped by release (description, which triage headers and anchors are missing, and each top-level ticket's age) + the board check's errors and warnings, which garden reports rather than stopping on + the human feedback, when given (`--feedback <file>` and/or bare CLI arguments). Ages come from one `git log --name-status` walk over `tickets/backlog` (`lib/stage-arrivals.mjs`, the same walk that orders same-sequence tickets — Q14), not one query per ticket. The agent reads full ticket bodies only for what it acts on. Model selection runs through the shared resolver with stage `garden` and difficulty `hard` by default — gardening is judgment-dense. Output lands in `tickets/.garden-report.md` (tracked, overwritten per pass); the runner commits as `tess: garden backlog (<n> removed, <m> added, <k> updated)`, counting removals/additions by slug across `backlog/` and its sub-folders so neither re-sequencing nor a move between folders is miscounted as churn. The mass-deletion commit guard applies as everywhere else.

---

## Decisions

### Why

`blocked/` has the same single drain as `backlog/` — the human — and a worse reading cost: a blocked ticket is a proposal with its evidence, several kilobytes each, written under whatever headings its author chose. With fifty of them the human cannot see which are a one-word confirmation and which deserve an hour. A hand-made summary sheet fixes that for a few days and then misleads: it is a second copy of the tickets, it goes stale as they come and go, and the answers given against it travel through a conversation instead of the board.

### What

The summary lives in the ticket, in a fixed shape — the **brief**: `needs:`, `question:`, `options:`, `recommend:`, `if-nothing:`, `reversible:`, `confidence:`, `checked:` (`lib/brief.mjs`). The answer lives there too: `decision:`, `decision-note:`, `decided:`. One carrier for each, so nothing has to be kept in step:

- **Filing** — an agent parking a ticket in `blocked/` writes the brief with it (`agent-rules/tickets.md`).
- **Distilling** — `scripts/distill.mjs` runs one agent per ticket whose brief is missing, questioned (`ask:`) or older than the files it names. It re-checks the premise before it writes anything, because the commonest defect in an old blocked ticket is not a missing summary but a question the code has since answered.
- **Answering** — the dashboard's Decisions page renders briefs as cards in lanes, writes the answer into the header, and moves the ticket out of `blocked/` to the stage the answer names.
- **Applying** — the agent that next picks the ticket up, in that stage, applies the answer as the first part of its work.

Two grades decide how much of the human's attention a ticket takes: `reversible:` and `confidence:`. A decision that is cheap to undo and confidently recommended is listed as a compact row with its recommendation already chosen, accepted with one click; everything else gets a card of its own. Each row is accepted singly, not the lane at once: a row that appeared a moment ago, from a distill pass still running, must not be answered by a click aimed at the ones already read. The grades are the agent's, which is why the filing rules tell it what each misgrading costs.

What waits on a ticket and how long it has sat in `blocked/` are derived at read time (the prereq graph, `lib/stage-arrivals.mjs`), never written into the ticket, where they would be wrong by the next commit.

### Mechanics

**Why the dashboard commits.** Every runner commit stages the whole tree, and the clean-tree invariant salvages whatever it finds dirty under the name of the ticket that last ran. An answer left uncommitted would land under some unrelated ticket's subject. So each answer is its own path-scoped commit (`git commit --only -- <old path> <new path>`), which also works while the tree is dirty with an agent's work in progress.

**Why answering moves the ticket, and the runner has no `blocked` stage.** The first version left an answered ticket in `blocked/` and had the runner work `blocked` as a stage that yielded only tickets carrying `decision:`. That needed a discovery filter, a stage with no `nextStageFor`, exemptions from the prereq gate (`blocked` has no rank, so every prereq reads as behind) and from the anchor check, and a guard in `live` against re-picking a ticket whose agent left the answer in place. It also gave the runner work that nothing upstream of it had assigned: on a board where a coordinator hands each runner its tickets by `--only`, an answered ticket was either invisible to that coordinator or picked up by a runner started with default stages, behind its back. Moving the ticket when it is answered removes all of it. The ticket is an ordinary one in an ordinary stage; the gates, the shard split and the coordinator apply unchanged; `blocked/` means "waits on a human" without exception; and an agent that cannot apply an answer moves the ticket sideways into `blocked/`, which the runner already allowed.

**Why the destination is in the brief.** Moving at the moment of the answer means no agent is in between to choose where the ticket goes, so the choice is made earlier, by whoever wrote the brief: per option (`→ implement`, `→ complete`), or once for the ticket (`then:`). It differs by option because the options do — one resumes the work, another closes the question — and by ticket because a ticket blocked half-way through implementation goes back there, not to `plan/`. The default covers the brief that says nothing: `fix/` for a `bug-` slug, `plan/` otherwise, the two stages whose job is to turn a settled question into implement tickets. The human can override it on the card, and the receiving stage's rules say what to do when the stage does not fit what is left.

**Why distilling is its own script, and commits only `blocked/`.** It changes no stage and is wanted on demand, like gardening — and, unlike gardening, from a button on the dashboard, where the person pressing it has not thought about the state of their working tree. So it does not take the gardener's route of salvaging the tree and committing all of it: its agents may touch nothing but `tickets/blocked/`, and each ticket's commit is scoped to that folder. The one thing that scoping cannot protect is its own half-written brief from a runner's whole-tree commit in the same checkout, so it refuses to start while the runner is mid-ticket, and it keeps a stop request separate from the runner's `.stop`, which it would otherwise consume.

**Withdrawal.** An answer can be taken back while the ticket still carries `decision:`: the fields come off and the ticket returns to `blocked/`. In a working stage that window closes when an agent applies the answer and drops the field. `complete/` and `backlog/` are worked by nobody, so a ticket sent there carries its answer for good; the dashboard lists those for a week, long enough to undo a wrong click, and reads the date from `decided:` to do it.

---

## Open Questions

### Q1: Should any `tickets/` subfolders be renamed for agile/kanban compatibility?

**Context:** The current stage names (`fix`, `plan`, `implement`, `review`, `complete`, `blocked`) are verb/action-oriented and describe *what happens* at each stage. Standard agile/kanban boards typically use state-oriented names like `backlog`, `todo`, `in-progress`, `done`.

**Current names — pros:**
- Descriptive of the work being done, not just the state
- Distinguish between bug work (`fix`) and feature work (`plan`), which have different workflows
- `implement` is clearer than `in-progress` about what the agent should do
- Already battle-tested across multiple projects

**Agile-standard names — pros:**
- Familiar to anyone coming from Jira, Trello, Linear, etc.
- Easier to map to existing team workflows
- `backlog` is a well-understood concept

**Possible hybrid:**
- Keep `fix` and `plan` as entry points (they represent different intake workflows)
- Rename `implement` → `build` or keep as-is?
- Keep `review`, `complete`, `blocked` (these already align with common usage)

**Recommendation:** Keep the current names. They are *imperative* — they tell the agent what to do, not just where the ticket sits. Agile/kanban names (`backlog`, `in-progress`, `done`) are designed for human boards tracking state; tess stages are designed for agents performing work. `implement` is a better instruction than `in-progress`. The only candidate for renaming would be `complete` → `done` for brevity, but `complete` already aligns with common usage and reads well in git logs (`task(complete): ...`). No rename needed.

**Decision:** Resolved — keep current naming (`fix`, `plan`, `implement`, `review`, `complete`, `blocked`).

---

### Q2: What integration method should tess use?

Moved to [INSTALLATION.md](INSTALLATION.md) — the design supports two methods:

- **Git submodule (standard)** — tess is a submodule at `project_root/tess/`. The init script creates real stub files in `tickets/` that reference `tess/agent-rules/tickets.md`. No symlinks needed — fully cross-platform.
- **Symlink (alternative)** — tess is cloned externally, a symlink at `project_root/tess` points to it. The init script symlinks `tickets/AGENTS.md` and `tickets/CLAUDE.md` to the canonical rules file.

A single init script (`node tess/scripts/init.mjs`) auto-detects which method is in use and does the right thing. Git subtree was evaluated and rejected — it copies tess into the project repo, violating the requirement that tess not be bundled.

See [INSTALLATION.md](INSTALLATION.md) for the full design, detection logic, and comparison.

**Decision:** Resolved — adopt dual installation mode (git submodule standard, symlink alternative). See [INSTALLATION.md](INSTALLATION.md).

---

### Q3: Should `fix` and `plan` (feature) be combined into a single intake stage?

**Context:** Both `fix/` and `plan/` serve as entry points that output `implement/` tickets. The question is whether they should be a single stage (e.g., `triage/` or `backlog/`) with a tag or metadata field distinguishing bugs from features.

**Keep separate — pros:**
- Different workflows: `fix` starts with reproduction, `plan` starts with design
- Agent instructions can be tailored per entry type
- Clear at a glance what kind of work is in the pipeline
- Priority can mean different things (P5 bug vs P5 feature)

**Combine — pros:**
- Simpler folder structure
- One fewer stage to reason about
- Some tickets blur the line (is "improve error handling" a fix or a feature?)
- Metadata field (`type: fix | feature`) could handle the distinction

**Consideration:** The agent rules in `AGENTS.md` currently give different instructions for fix vs plan stages. If combined, those instructions would need to branch on a metadata field, adding complexity to the agent prompt.

**Test-first parallel:** Both stages share a test-first pattern. `fix` starts by writing a regression test that exposes the bug — a failing test that proves the problem exists. `plan` could mirror this: start by writing a test against the proposed feature API that expresses the desired behavior before designing the implementation. This is TDD-flavored intake — the test *is* the spec. This parallel strengthens both stages (plan tickets with a concrete test are more actionable) but also highlights that the *intent* differs: fix tests prove what's broken, plan tests express what's desired. The agent instructions would read differently even if the mechanical pattern (write a test first) is the same.

**Recommendation:** Keep separate. The test-first parallel makes the stages more alike in *pattern* but their intent, agent instructions, and output character remain distinct. Combining them would require the agent to branch on a metadata field mid-prompt, adding complexity without reducing folder count meaningfully (you'd still have `implement/`, `review/`, `complete/`, `blocked/`). The fix/plan split is also immediately legible in `ls` — you can see at a glance whether the pipeline is bug-heavy or feature-heavy. Consider formalizing the test-first expectation for `plan` as well: "where feasible, begin with a test expressing the desired API/behavior."

**Decision:** Resolved — keep `fix/` and `plan/` as separate intake stages.

---

### Q4: Should the runner script live inside `tickets/` or be invoked from tess directly?

**Context:** In the current optimystic system, `run-tasks.mjs` lives inside `tasks/` and resolves paths relative to itself. Options for tess:

- **A. Copy/symlink the runner into `tickets/`** — Host project runs `node tickets/run.mjs`. Self-contained, familiar.
- **B. Run from tess directly** — Host project runs `node tess/scripts/run.mjs` (or a wrapper). Avoids duplication, always up to date.
- **C. npm/npx approach** — Publish tess to npm, run via `npx tess` or add as a dev dependency. Most "standard" but adds registry overhead.

**Recommendation:** Option B. The runner is tess's code, not the project's. In both installation methods (submodule and symlink), tess appears at `project_root/tess/`, so `node tess/scripts/run.mjs` works uniformly. The runner resolves `tickets/` relative to cwd (the project root) and reads rules from its own `agent-rules/` directory via `import.meta.url`. No copies, no symlinks of the runner itself, always up to date.

**Decision:** Resolved — runner lives at `tess/scripts/run.mjs`. The user can create their own symlink or shell wrapper in the project root if they want a shorter invocation (e.g., `./run` → `node tess/scripts/run.mjs`), but tess doesn't manage that.

---

### Q5: Should `AGENTS.md` be the only agent-rules file, or should there be per-stage rules?

**Context:** Currently a single `AGENTS.md` covers all stages. As instructions grow, a single file could become unwieldy. Alternative: per-stage rule files (`fix.md`, `plan.md`, etc.) that the runner composes into the prompt.

**Single file — pros:**
- Simple, one place to look
- Agents see the full pipeline context
- Easier to maintain

**Per-stage files — pros:**
- Focused instructions per stage
- Smaller prompt size (only relevant rules)
- Easier to evolve stages independently

**Recommendation:** Single file. The current `AGENTS.md` is ~30 lines — compact enough that splitting it would create more files to manage than lines saved. The runner already injects stage-specific context into the prompt (stage name, next stage), so the agent knows which section applies. If instructions grow substantially in the future, splitting is a non-breaking change (the runner can concatenate a base file with a per-stage file). Premature splitting adds indirection now for a problem that doesn't exist yet.

**Decision:** Resolved — single `AGENTS.md` for now. Tess will house the source file(s) in an `agent-rules/` directory (e.g., `tess/agent-rules/tickets.md`), which is what gets symlinked into the project as `tickets/AGENTS.md`. This keeps the architecture open to multiple rule files later (the runner could concatenate `agent-rules/base.md` + `agent-rules/fix.md` for a fix-stage ticket) without changing the consuming project's interface.

---

### Q6: What should the `tickets/.gitignore` contain?

**Context:** Logs (`.logs/`) should be ignored. Should anything else be? Prompt temp files are already cleaned up by the runner. Should `complete/` tickets be ignored or committed?

**Likely answer:** Only `.logs/` — completed tickets serve as project history and should be committed.

**Recommendation:** `.logs/` only. Completed tickets are lightweight and serve as a useful project history in version control. The runner already cleans up temp prompt files. No other generated artifacts need ignoring.

**Decision:** Resolved — `.logs/` only, matching current optimystic convention (`tasks/.logs/` is the sole tickets-related entry in optimystic's `.gitignore`).

---

### Q7: Should tess support project-local overrides of agent rules?

**Context:** Different projects may want to customize agent behavior (e.g., "always run `pnpm test` not `npm test`", or project-specific review criteria). Options:

- **A. No overrides** — Keep it simple; projects edit their own `AGENTS.md` copy
- **B. Merge/overlay** — Tess rules + a project-local `tickets/LOCAL_RULES.md` that gets appended
- **C. Template variables** — Agent rules use placeholders that init fills in

**Current behavior:** The runner explicitly reads `AGENTS.md` and injects it into the prompt — it does *not* rely on the agent discovering `AGENTS.md` by convention. In `buildPrompt()`, the runner reads `tasks/AGENTS.md`, reads the ticket file, and concatenates them into a single instruction file that gets passed to the agent via `--append-system-prompt-file` (Claude) or written to a temp file (Cursor/Augment). So the agent always sees the rules regardless of what convention filenames it respects.

This means `LOCAL_RULES.md` support is straightforward: the runner can read `tickets/LOCAL_RULES.md` (if it exists) and append it after the base rules in the same prompt. No changes to AGENTS.md itself are needed — the runner handles composition. There's no need for an "include" directive inside AGENTS.md.

**Recommendation:** Option B. The runner can trivially check for a `tickets/LOCAL_RULES.md` and append its contents to the prompt after the base rules. This is zero-config (if the file doesn't exist, nothing changes), requires no template parsing, and lets projects add things like "use `pnpm` not `npm`" or project-specific review criteria without forking tess's rules. The base `AGENTS.md` stays a symlink to tess (always up to date); local customization lives in a file the project owns.

**Decision:** Resolved — no built-in override mechanism for now. Users who need project-specific customization can handle it themselves (e.g., edit their own root AGENTS.md, add project-level agent rules, or create a wrapper script). If this becomes a friction point across projects, we'll revisit and add `LOCAL_RULES.md` support to the runner.

---

### Q8: Should priority be encoded in the filename, or is there a better method?

**Context:** The current convention uses a numeric prefix: `3-my-feature.md`. The runner parses this with a simple regex (`/^(\d+)-/`) to sort and filter tickets. Alternatives include frontmatter metadata, a separate manifest, or directory-based priority.

**Filename prefix (current) — pros:**
- Visible in `ls` and file explorers without opening the file
- Sortable at the filesystem level (`ls` groups by priority naturally)
- Trivial to parse — no YAML/frontmatter parser needed
- Easy to change — just rename the file
- Works with any tool (grep, find, shell globs like `5-*.md`)

**Filename prefix — cons:**
- Mixes metadata with the name — renaming to change priority can be confusing in git diffs
- Limited to a single numeric dimension (can't express urgency vs importance)
- Non-standard — most ticketing systems use fields, not filenames

**Frontmatter metadata — pros:**
- Richer: could encode priority, type, tags, assignee, etc.
- Filename stays purely descriptive
- Standard pattern in static-site generators, widely understood

**Frontmatter metadata — cons:**
- Requires parsing file contents just to sort/filter — slower for discovery
- Not visible without opening the file
- Adds parsing complexity to the runner
- The current metadata header (`description:`, `dependencies:`, `files:`) isn't YAML frontmatter (no `---` delimiters), so this would be a format change

**Other options:**
- **Directory-based** (`tickets/plan/p3/my-feature.md`) — adds nesting depth for little benefit
- **Manifest file** (`tickets/manifest.json`) — single point of failure, sync issues, defeats "filesystem is the database"

**Recommendation:** Keep the filename prefix. It's the right trade-off for a filesystem-based system: zero-cost discovery (no file reads needed to sort), visible at a glance, trivial to parse, easy to change. The con of "metadata in filenames" is real in systems with many metadata dimensions, but tess has exactly one: execution order. One dimension fits cleanly in a prefix. If richer metadata is ever needed, the in-file header (`description:`, `prereq:`, `files:`) can be extended without touching the filename convention.

**Decision:** Resolved — keep the numeric-in-filename convention (`3-my-feature.md`). See Q12 for the *semantics* of that number (priority → sequence) and Q13 for cross-ticket references.

---

### Q9: Do we need a `CLAUDE.md` symlink in addition to `AGENTS.md`?

**Context:** Different AI agents discover project-level instructions via different convention files:
- **Cursor** reads `AGENTS.md` (also `.cursor/rules/`)
- **Augment** reads `AGENTS.md`
- **Claude Code** reads `CLAUDE.md` — it does *not* read `AGENTS.md`

This matters in two scenarios:
1. **Runner-driven execution** — The runner reads `AGENTS.md` itself and injects its content into the agent prompt via `--append-system-prompt-file` or an instruction file. In this case, the convention filename doesn't matter because the runner handles delivery explicitly.
2. **Ad-hoc agent usage** — A developer opens the project and runs Claude Code manually (not through the runner). Claude won't discover `tickets/AGENTS.md` on its own; it would only discover `tickets/CLAUDE.md` or `CLAUDE.md` at the project root.

**Options:**
- **A. Tess creates both symlinks** — `tickets/AGENTS.md` and `tickets/CLAUDE.md` both point to the same rules file. Covers both agents' discovery conventions automatically.
- **B. User creates CLAUDE.md themselves** — Keep tess simple; users who use Claude Code add their own `CLAUDE.md` referencing the ticket rules.
- **C. Single canonical file, runner handles it** — Don't rely on convention-based discovery at all. The runner always injects rules explicitly. For ad-hoc use, the user is expected to know the rules exist.

**Recommendation:** Option A. It's trivial — one extra symlink in the init script. There's no cost, and it removes a gotcha for Claude Code users. The init script already creates symlinks; adding `CLAUDE.md → same target` is one line. Both symlinks can be gitignored alongside the others. For the project root, init also creates/appends a tess section to both `AGENTS.md` and `CLAUDE.md` (see [INSTALLATION.md](INSTALLATION.md)).

**Decision:** Resolved — create both `AGENTS.md` and `CLAUDE.md` symlinks in `tickets/`. The init script should define the list of convention filenames at the top of the file (e.g., `AGENT_RULE_NAMES = ['AGENTS.md', 'CLAUDE.md']`) so that adding future variants (if another agent tool introduces its own convention) is a single-line change rather than scattered logic.

---

### Q10: Is Node.js the right language for the runner, or would bash be better?

**Context:** The runner (`run-tasks.mjs` / `run.mjs`) is currently ~550 lines of Node.js. It handles task discovery, CLI arg parsing, process spawning, JSON stream parsing, log file management, and idle timeout detection.

**Node.js — pros:**
- JSON stream parsing is native and robust (the Claude and Cursor adapters parse newline-delimited JSON)
- Async I/O, process management, and timeout handling are well-supported
- Cross-platform (Windows compatibility if ever needed)
- The complexity is already managed — the script exists and works
- No external dependencies (uses only `node:fs`, `node:path`, `node:child_process`)

**Node.js — cons:**
- Requires Node.js installed (though this is near-universal for developers)
- ~550 lines is substantial for a "script"

**Bash — pros:**
- No runtime dependency beyond the shell
- File operations (`ls`, `mv`, `rm`) are native
- Simpler for pure file-shuffling tasks

**Bash — cons:**
- JSON stream parsing in bash is fragile (requires `jq`, regex hacks, or ignoring structured output)
- Process management with timeouts, idle detection, and tee-to-logfile is painful and error-prone
- Error handling is weak (set -e has well-known gotchas)
- The agent adapters format structured JSON streams — this is fundamentally not a bash-shaped problem
- Would likely need to shell out to `node` or `python` anyway for the JSON parsing

**Recommendation:** Stay with Node.js. The runner's core complexity — parsing agent JSON streams, managing child processes with idle timeouts, structured logging — is exactly what Node was built for and exactly what bash struggles with. The zero-dependency approach (only `node:` built-ins) keeps it lean. Node is a safe assumption for any developer using AI coding agents (the agent CLIs themselves often depend on it). Bash would be appropriate if the runner were just "move files between folders," but it's an orchestrator with real I/O concerns.

**Decision:** Resolved — keep Node.js implementation. Also implies the init script should be Node.js (not bash) for Windows compatibility.

---

### Q11: Do we need a detach/uninstall script?

**Context:** Appeus-2 has a `detach-appeus.sh` script that removes all symlinks. Tess creates artifacts in the host project — what does removal look like?

**What tess creates in the host project:**
- `tickets/` scaffold (directories + `.gitignore`)
- `tickets/AGENTS.md` and `tickets/CLAUDE.md` (stubs or symlinks)
- A `<!-- tess -->` section appended to root `AGENTS.md` and `CLAUDE.md`
- In symlink mode: a `tess` symlink and `.gitignore` entries

**What removal involves per method:**
- **Submodule:** `git submodule deinit -f tess && git rm tess && rm -rf .git/modules/tess` removes the submodule. The `tickets/` directory, stub files, and root AGENTS.md section remain — harmless but orphaned.
- **Symlink:** Remove `tess` symlink, `tickets/AGENTS.md` and `tickets/CLAUDE.md` symlinks, and `.gitignore` entries.

**Both methods:** Optionally remove the `<!-- tess -->` section from root `AGENTS.md`/`CLAUDE.md`. Optionally remove `tickets/` entirely (but it may contain tickets the user wants to keep).

**Recommendation:** Yes, provide a `scripts/detach.mjs` but keep it minimal. It should:
1. Remove tess-created files in `tickets/` (`AGENTS.md`, `CLAUDE.md`) — but only after verifying they're tess-created (check for `<!-- Generated by tess init -->` marker in stubs, or confirm they're symlinks pointing into tess). Skip with a warning if the file appears user-modified.
2. Remove the `<!-- tess -->` section from root convention files (using the marker for precise extraction)
3. In symlink mode: remove the `tess` symlink and clean tess-related `.gitignore` entries
4. In submodule mode: print the `git submodule` removal commands (don't run them — let the user control destructive git operations)
5. Never delete `tickets/` or its contents — that's the user's data

**Decision:** Resolved — implement `scripts/detach.mjs`.

---

### Q12: What does the numeric prefix mean — priority or sequence?

**Context:** The filename prefix (`3-my-feature.md`) originally encoded *priority* — higher = sooner — sorted descending. Over time this revealed two problems. First, priority naturally trends toward creeping inflation: when everything is P5, a new P6 slot gets invented. Second, humans reason about execution order as a queue, not a heap; "what comes next?" is a more natural question than "what is most important?".

**Options:**
- **A. Priority (descending)** — original semantics; higher number wins
- **B. Sequence (ascending)** — lower number wins; number answers "when does this run?"
- **C. Drop the number** — use only topological edges (`prereq:`) for ordering

**Recommendation:** Option B. Sequence scales better (append-only numbering, no inflation), reads as a to-do queue, composes cleanly with `prereq:` topo edges (prereq must have sequence ≤ dependent), and allows an optional prefix for tickets that don't care about placement. Option C alone was considered but rejected: prereqs capture *relative* order only; humans still want an absolute slot to answer "what's next."

**Decision:** Resolved — sequence semantics. Lower number runs sooner. The prefix is optional (unnumbered tickets follow numbered ones within a stage). `--max-sequence <n>` bounds the batch from the earliest-slot end. `tickets/.version` stamps the format so legacy v1 projects can be auto-migrated by inverting the numbering (`new = max + min - old`, preserving execution order) and rewriting headers (`dependencies:` → `prereq:`).

---

### Q13: How should cross-ticket references work, and do we need a `backlog/` stage?

**Context:** Tickets frequently reference each other ("this depends on that landing first"). The v1 header was `dependencies:` and referenced tickets by full filename including the priority prefix (`3-some-ticket.md`). This conflated three concerns:
1. The *name* of the ticket (what is it?)
2. Its *scheduling slot* (the numeric prefix, which can change)
3. Its *type of reference* (prereq? inspiration? external link?)

Separately, the pipeline had no good place to park speculative specs. `blocked/` is for "this has an unresolved question" — not "we'll get to this eventually." Ad-hoc tickets piled up in `plan/` with `priority: 1` as a back-door backlog.

**Recommendation:**
- **`prereq:` header** — rename `dependencies:` to `prereq:` to make the semantic clear: these tickets must *land first*. External libraries and unrelated modules don't belong here.
- **Slug-only references** — drop the numeric prefix when referencing other tickets. The sequence can change; the slug is the stable identity. `prereq: collection-api` not `prereq: 6-collection-api.md`.
- **Topological ordering** — the runner builds a DAG from `prereq:` edges within each stage, topo-sorts, and errors on cycles or on explicit sequence numbers that contradict a prereq edge. Agents and humans can both trust that `prereq:` enforces order.
- **`backlog/` stage** — add a parking-lot stage for specs that aren't ready. Not in the runner's default stage set; promote with `--stages backlog:<max>` when ready to work them. Agents may create backlog tickets when splitting work, so the pipeline has a "later" bucket that isn't a workflow dead-end like `blocked/`.

**Decision:** Resolved — `prereq:` replaces `dependencies:`; references use slug only; `backlog/` is a new stage (parked by default). All three changes ship together as format v2 (see Q12 for the version-file mechanism).

**Amended 2026-12-24:** a sequence number that contradicts a `prereq:` edge is a warning at start, not an error. The edge is a fact and the number a preference, and the sort follows the edge either way. As an error it stopped a runner that restarts itself on a new version: on SiteCAD, a ticket numbered 2 whose prereq was numbered 3 kept one of three runners down for half an hour. A cycle is still an error, because no order satisfies it.

---

### Q14: Same-sequence tickets within a stage — what breaks the tie?

**Context:** `discoverTickets` sorts a stage ascending by sequence, and unnumbered tickets (sequence `null`, treated as `+Infinity`) follow all numbered ones. Within a shared rank, which includes every pair of unnumbered tickets, the order was arbitrary. Discovery left such tickets in whatever order the directory listing returned. The prereq topo sort then re-sorted them by slug, so a ticket whose name sorted late lost every tie, however long it had waited. Unnumbered is now the common case (1 of 44 `implement/` tickets numbered on SiteCAD's board, 2026-10-31), so in practice this was an unbounded wait, not an edge case. One such wait preceded a confirmed production outage on SiteCAD: the ticket sat unpicked for three days, until a human forced it with `--only`.

**Decision:** Resolved — tiebreak by arrival in the stage, oldest first, reusing the `backlog/` aging mechanism (`arrivalsFromLog` / `stageArrivals`, now in `scripts/lib/stage-arrivals.mjs`) for any stage. Arrival means the commit that brought the ticket to the stage's top level. A re-sequence keeps it, and a move in from another stage restarts it. A ticket with no arrival (uncommitted, or git unreadable) counts as the newest. Tickets that still tie are ordered by file name; this is common, because a split lands its tickets in one commit. Both discovery and the topo sort use this order (`byQueueOrder` in `scripts/lib/tickets.mjs`), and the topo sort only moves a ticket to satisfy a prereq. There is no priority field, so this does not reopen Q12's inflation problem. There is also no cross-iteration cache. `live` re-discovers after each stage transition rather than on a timer, so the cost is one `git log` per stage that has a tie, per ticket worked (0.19 s for SiteCAD's `implement/`, its busiest stage). A stage with no same-sequence tie at its top level skips the git call entirely.
