# Tess

*From Latin "tessera" — a ticket or token.*

Tess is a lightweight, agent-driven ticketing system for software projects. It provides a structured pipeline where AI coding agents (Claude, Cursor, Augment, Codex) process tickets through workflow stages — from triage through implementation and review to completion.

When using the Codex adapter, `codex-cli` must be version `0.112.0` or newer.

Tess lives as its own repository and integrates into any project, giving every repo the same ticket pipeline without duplicating code.

## How It Works

Tickets are markdown files organized into stage folders inside a project's `tickets/` directory. Each ticket file is named with an optional sequence prefix (`3-my-feature.md` — lower runs sooner) and contains a lightweight metadata header followed by architecture notes and TODO items. The sequence prefix is optional; unnumbered tickets follow after all numbered ones in a stage, and tickets sharing a sequence run oldest-arrival-in-stage first.

A runner script processes tickets one at a time, invoking an AI agent for each. The agent owns the full stage transition: it creates the next-stage file(s), deletes the source ticket, and commits. The runner chooses what to work next under one of three strategies — **live** (default; re-discover and re-prioritize the whole board after every transition, picking up tickets created mid-run), **batch** (snapshot at startup; drain stage-by-stage), or **chase** (snapshot at startup; follow one ticket through every stage before moving to the next). See [Strategies](#strategies) below.

```
tickets/
├── backlog/       # Parked specs — not yet ready to work
├── fix/           # Bug triage and reproduction
├── plan/          # Feature design and research
├── implement/     # Ready for implementation
├── review/        # Code review and validation
├── complete/      # Archived completed work
├── blocked/       # Parked — spec proposals and external dependencies
├── releases.md    # Optional ordered release list (see Releases)
├── AGENTS.md      # Points to tess agent rules
├── CLAUDE.md      # Points to tess agent rules
├── .version       # Ticket format version (managed by tess)
├── .logs/         # Agent execution logs (git-ignored)
├── .in-progress   # Current ticket state for resume (git-ignored)
└── .sync-blocked  # Present only when per-ticket sync gave up (git-ignored; see Per-Ticket Sync)
```

## Quick Start

### 1. Install tess into your project

```bash
# Git submodule:
git submodule add https://github.com/gotchoices/tess.git tess
node tess/scripts/init.mjs

# Git subtree (works with git worktrees; submodules do not):
git subtree add --prefix=tess https://github.com/gotchoices/tess.git main --squash
node tess/scripts/init.mjs

# Symlink (tess cloned elsewhere):
node /path/to/tess/scripts/init.mjs
```

This creates the `tickets/` folder with stage subdirectories and connects tess's agent rules into your project.

### 2. Create a ticket

Drop a markdown file into `tickets/fix/`, `tickets/plan/`, or `tickets/backlog/`:

```
tickets/plan/3-user-auth.md
```

```markdown
description: Add JWT-based authentication
prereq: session-store, user-model
files: src/server.ts, src/middleware/auth.ts
----
Design a JWT auth flow with refresh tokens.

- Access tokens: short-lived (15min)
- Refresh tokens: long-lived, stored httpOnly
- Middleware to protect routes

TODO
- Define token schema and expiry strategy
- Implement login/refresh endpoints
- Add auth middleware
- Write integration tests
```

`prereq:` lists slugs of other tickets that must land (advance stage) first — no sequence prefix, no `.md` extension, since the sequence can change. The runner topologically sorts each stage to respect these edges and errors on cycles. Where a prereq has a later sequence number than its dependent, the prereq still runs first, at its own number, and the runner warns at start.

**Cross-stage prereqs.** Prereqs are resolved across the whole pipeline, not just the current stage. The runner ranks stages as `backlog (0) < fix = plan (1) < implement (2) < review (3) < complete (4)` and treats a prereq as *satisfied* only when it sits in a strictly later rank than its dependent (same-stage ordering is enforced by topo sort). Practical effect:

- Prereq still in an earlier stage, in a peer-but-different stage (e.g. dependent in `plan/` with prereq still in `fix/`), or parked in `blocked/` → the dependent is **deferred** for this run and any sibling listing it as `prereq:` is deferred too. The cascade is transitive through the queue.
- Prereq deferred to a later release than its dependent (filed in a `backlog/<CODE>/` folder further down `tickets/releases.md`) → the dependent is **deferred** whatever the stages, and the runner says which ticket to move. See [Releases](#releases).
- Prereq slug not on the board but carrying a **tombstone** in `tickets/.pruned-tickets.jsonl` → it completed and was later swept out of `complete/` (see [Pruning Completed Tickets](#pruning-completed-tickets)). Satisfied, and the runner says so — `prereq "<slug>": completed <date>, pruned` — in the dry-run listing, the run log, and the agent's prompt, so a landed prereq never reads as missing work.
- Prereq slug matching neither the board nor a tombstone is **unknown**: still assumed already complete and ignored (a stale reference, or work that predates the tombstone ledger), but reported rather than silently dropped, since it is the one case nothing can vouch for.

Agents do **not** need to mirror this state by hand — `blocked/` is reserved for human sign-off and missing external code, never for "my prereq isn't done yet." See `agent-rules/tickets.md` for the agent-facing rule.

Pass `--skip-blocked` to pre-filter the snapshot: any ticket whose prereq chain transitively reaches a slug in `blocked/` is dropped before the run starts, so it never appears in the dry-run listing or the live banner. This is a stricter, upfront filter — the runtime cross-stage gate still handles the broader cases (prereq still in plan, peer-stage mismatch, etc.) by deferring at the moment of processing.

### 3. Run the pipeline

```bash
# See what would be processed
node tess/scripts/run.mjs --dry-run

# Process all tickets
node tess/scripts/run.mjs

# Only specific stages
node tess/scripts/run.mjs --stages implement,fix

# Cap each stage to its own max sequence (work only the earliest slots)
node tess/scripts/run.mjs --stages review:10,implement:12,fix:15,plan:15

# Include backlog for a promote-from-backlog pass (not in the default set)
node tess/scripts/run.mjs --stages backlog:15

# Use a different agent
node tess/scripts/run.mjs --agent cursor

# Chase a ticket through every stage before moving on
node tess/scripts/run.mjs --strategy chase
```

### Options

| Option | Default | Description |
|---|---|---|
| `--max-sequence <n>` | _unlimited_ | Default sequence ceiling for all stages (sequences can include decimals). Unnumbered tickets are skipped whenever this is finite. |
| `--stages <list>` | `review,implement,fix,plan` | Stages to process, with optional per-stage max (`review:10,implement:12`). The order is the cross-stage priority (earlier = higher). `backlog` is a valid target but excluded from the default set. A list that puts a stage ahead of one later in the pipeline — `plan` before `implement`, say — is refused at startup, since it would starve the later stage for as long as the runner runs; `fix` and `plan` may come in either order. The refusal is skipped with `--only`, whose fixed set of tickets cannot starve. |
| `--allow-stage-order` | — | Accept a `--stages` list that is out of pipeline order, for a deliberate one-off. |
| `--agent <name>` | `claude` | Agent adapter: `claude`, `cursor`, `auggie`, or `codex` |
| `--strategy <name>` | `live` | Selection strategy: `live`, `batch`, or `chase`. See [Strategies](#strategies). |
| `--max <n>` | _unlimited_ | Stop after processing at most n tickets (with `live`, caps stage transitions rather than snapshot size) |
| `--token-budget <n>` | _unset_ | Soft per-ticket context budget (claude only). When the running context size crosses *n* tokens, a one-shot `BUDGET_WARNING` is injected via a PreToolUse hook so the agent splits residual work into continuation tickets. See [Token Budget](#token-budget). |
| `--no-commit` | — | Skip automatic git commit after each ticket (also skips the migration commit) |
| `--no-sync` | — | Commit each ticket locally but skip the post-commit sync to the upstream branch. No-op with `--no-commit` (nothing new to sync) or when `HEAD` has no upstream. See [Per-Ticket Sync](#per-ticket-sync). |
| `--dirty-tree <mode>` | `salvage` | What to do when the working tree is already dirty before a ticket starts: `salvage` (commit the leftovers first, under their own name), `abort` (refuse to start, exit 1), or `ignore` (proceed anyway). See [Clean Working Tree](#clean-working-tree). |
| `--skip-blocked` | — | Pre-filter the snapshot: drop any ticket whose prereq chain reaches a slug parked in `blocked/`. The runtime cross-stage prereq gate still applies to other misses. |
| `--shard <k>/<n>` | _unset_ | Only run tickets whose slug hashes to shard *k* of *n* (0-based). Lets *n* runners on separate clones split the same stages without picking the same ticket; a ticket stays in its shard as it moves through stages. A same-stage prereq in another shard holds its dependent until it leaves the stage, since nothing orders two runners' work; a runner whose remaining tickets all wait on another shard's chain stops, listing each ticket and the prereq it waits on. The split holds only while every runner uses it with the same *n*: a board that declares [`runner-shards: n`](#project-rules) refuses any other start. |
| `--only <slugs>` | _unset_ | Comma-separated ticket slugs (no sequence prefix, no `.md`). Restricts selection to exactly these tickets, overriding the runner's priority/sequence ranking within `--stages` entirely — for hand-assigning specific tickets to a runner, e.g. splitting work between two clones without relying on shard hashing. A named ticket still must sit in one of the requested `--stages`. Composes with `--shard` (a ticket must pass both). On a [`runner-shards:`](#project-rules) board, `--only` without `--shard` runs but warns which shard owns each named slug, since that shard's runner may pick it up too. |
| `--whole-board` | — | Work every ticket on a board that declares [`runner-shards:`](#project-rules) — for when every other runner on it is stopped. A usage error with `--shard`; no effect on a board without the declaration. |
| `--refresh-index` | — | Run the local code indexer incrementally before each ticket. No-op if `tickets/.index/` does not exist. See [Local Code Search](#local-code-search-optional). |
| `--prune-completed-days <n>` | `30` | Remove completed tickets whose landing commit is older than *n* days. Runs once per run. See [Pruning Completed Tickets](#pruning-completed-tickets). |
| `--no-prune-completed` | — | Skip the stale-completed-ticket sweep entirely. |
| `--dry-run` | — | List tickets without invoking the agent |

### Init Options

| Option | Default | Description |
|---|---|---|
| `--ignore-stages` | — | Add ticket stage folders (fix/, plan/, etc.) to .gitignore |
| `--no-ignore-stages` | — | Keep ticket stage folders tracked in git |
| `--with-search` | — | Wire the MCP code-search server for the chosen agent |
| `--no-search` | — | Skip the MCP code search prompt |
| `--with-commit-hook` | — | Install a post-commit hook that refreshes the index after every commit |
| `--no-commit-hook` | — | Skip the commit-hook prompt |
| `--agent <name>` | `claude` | Target agent for `--with-search`: `claude`, `cursor`, `codex`, `auggie` |

When neither flag is passed, init will prompt interactively. The default is to **not** ignore stage folders. Use `--ignore-stages` when each developer maintains separate tickets that shouldn't be committed to the shared repo.

## Strategies

The runner picks the next ticket to work using a strategy. All three strategies share the same agent invocation, logging, and commit pipeline — they differ in how they choose the next ticket. `live` reassesses the board continuously; `batch` and `chase` traverse a snapshot frozen at startup.

### `live` (default)

After **every** stage transition, live re-discovers the entire ticket board from disk and re-applies the priority policy, then runs the current highest-priority ticket. The policy is the same one `batch` uses — cross-stage order from `--stages` (default `review,implement,fix,plan`: drive in-flight work toward done before opening new work), and within each stage prereqs before dependents then lower sequence first — but it is re-evaluated each iteration instead of once.

Because it reads disk every iteration, a ticket created mid-run is picked up the same run: a `review` that files a `fix` sees that fix jump to the front (fix is highest-priority) and resolved next; a `plan` that splits into several `implement` tickets sees them ranked in immediately. A ticket whose prereq is still *behind but advancing* is skipped only for the current pass and becomes selectable the moment its prereq moves forward — so an entire prereq chain can drain in one run. Whatever the reason a ticket is skipped in a pass, a dependent in the same stage is skipped with it, so it never runs ahead of work that has not landed.

A slug that errors, times out or is not runnable (see [Releases](#releases)) is excluded for the rest of the run (next run resumes an interrupted one via its resume note), and its dependents stay gated behind it — including a dependent in the same stage, which the stage-rank gate alone would let through. A per-slug transition cap (12) and a global run cap backstop an agent that regresses or re-spawns a ticket in a loop. `--max <n>` caps the number of transitions (not a snapshot length).

Best for: unattended runs that should clear the whole pipeline — including the follow-up work earlier stages generate — in a single invocation, always working the most important thing next.

### `batch`

Snapshot the ticket list at startup, then drain each stage in topo/sequence order: every snapshotted ticket advances exactly **one** stage per run, and tickets created during the run roll into the next run. The pipeline-wide order is `--stages` (default `review,implement,fix,plan`); within each stage, prereqs come before dependents and lower sequences come first.

Best for: steady, reviewable progress with a fixed, predictable batch per run. Each run produces a clean one-transition-per-ticket diff so you can inspect what each stage did before the next pass.

### `chase`

Pick one root ticket and follow it through **every** stage to `complete/` before moving to the next root. Ticket-major instead of stage-major.

After each stage transition, chase looks up the same slug in any forward-ranked stage (an agent is free to jump straight from `fix/` to `review/` when no separate implementation pass is needed), then in `blocked/` and `backlog/`. It does **not** rely on a filesystem diff — other agents may be modifying `tickets/` in parallel. If the slug landed somewhere past its current stage, the chase continues from there; if it landed in `blocked/` or `backlog/`, the chain ends and the slug is recorded as **deferred** for the rest of the run.

**Deferral cascade.** A slug enters the run's deferred set when the agent moves it to `blocked/` or `backlog/`, when the cross-stage prereq gate rejects it because a prereq is still behind, when the ticket is not runnable (see [Releases](#releases)), *or* when the agent errors on it. A queued root that lists a deferred slug as `prereq:` is skipped — and the skipped root is itself added to the deferred set, so the skip cascades transitively through the queue. The same cascade applies in `batch` mode. This prevents tess from charging into work whose prerequisite just bounced, hasn't caught up, or failed — without throwing away independent work elsewhere in the queue. Any agent errors collected during the run surface as a non-zero exit code once the runner finishes the rest of the snapshot.

**Splits.** If an agent splits one ticket into multiple next-stage tickets, chase follows the same-slug branch and leaves the siblings in place for the next run.

**Safety cap.** A single chain is bounded to 6 stage transitions, in case an agent regresses a ticket (e.g. `implement` → `plan`) and creates a loop. The natural pipeline tops out at 4 (`backlog → plan → implement → review → complete`).

Best for: focused work on a single feature, or when you want fewer parallel work-in-progress trails in git history.

```bash
# Default — live: reassess the board after every transition
node tess/scripts/run.mjs

# Snapshot at startup, drain stage by stage
node tess/scripts/run.mjs --strategy batch

# Follow each root ticket all the way through
node tess/scripts/run.mjs --strategy chase

# Live, but stop after 3 transitions
node tess/scripts/run.mjs --max 3
```

## Token Budget

A long-running ticket can outgrow the model's context window mid-task, leaving an interrupted commit that is awkward to resume from. The `--token-budget <n>` flag (claude only) gives you a soft cushion: the runner watches Claude's per-turn context size and, when the threshold is crossed, injects a one-shot `BUDGET_WARNING` through a PreToolUse hook. The agent's instructions (in `agent-rules/tickets.md`) tell it to stop investigating, capture remaining TODOs as continuation ticket(s) in the **same** stage, delete the source ticket, and exit cleanly.

```bash
# Suggested starting point — claude's context is 200k.
node tess/scripts/run.mjs --token-budget 160000
```

The warning is purely advisory; the agent stays in control. After the agent splits and the runner commits, behavior depends on strategy:

- **live** re-discovers the board and picks up the new same-stage continuations immediately, ranked against everything else.
- **chase** picks up the new same-stage continuations as part of the current chain (depth-first, before advancing the original slug forward).
- **batch** lets the continuations roll into the next run, preserving the snapshot-once-per-run guarantee.

The budget applies per ticket — every new ticket invocation starts from zero.

## Pruning Completed Tickets

`complete/` is an archive of finished work, and left alone it grows without bound. At the start of every run (before snapshotting), the runner removes completed tickets that landed more than 30 days ago and commits the deletion as `tess: prune <n> completed ticket(s) older than <d> days`.

Age is measured by each file's most-recent **git commit timestamp**, not its filesystem mtime — a checkout rewrites mtimes, but the commit date reflects when the ticket actually reached `complete/`. Untracked completed tickets (no commit history) are left alone since they can't be dated. Because pruning is a tracked deletion, anything removed stays recoverable from git history.

```bash
# Keep a 90-day archive instead of the default 30
node tess/scripts/run.mjs --prune-completed-days 90

# Turn the sweep off
node tess/scripts/run.mjs --no-prune-completed
```

`--dry-run` reports what the sweep would remove without deleting anything (and writes no tombstones). The sweep also honors `--no-commit` (deletes the files but leaves the commit to you).

**Tombstones.** Deleting a completed ticket also deletes the board's only evidence that the work landed: every `prereq:` naming that slug becomes unresolvable, and a *completed-and-pruned* prereq then reads exactly like one that never existed. So before each removal the sweep appends one record per ticket to `tickets/.pruned-tickets.jsonl`:

```json
{"slug":"session-store","file":"3-session-store.md","completedAt":"2026-01-02","commit":"<sha>","prunedAt":"2026-02-04T10:11:12.000Z"}
```

The ledger is git-tracked (that is the whole point — it outlives the ticket) and strictly append-only: a prune costs one append regardless of ledger size, and two branches that both pruned merge by union instead of conflicting. `completedAt` and `commit` come from the ticket file's last commit, so the record answers "did this land, and when?" without a `git log` dig. Malformed lines are skipped on read; a slug appearing twice (a ticket reopened, re-completed and re-pruned) resolves to the record with the **latest `completedAt`** — not to the last line, because a union merge and the backfill below both put records into the file out of chronological order.

**Backfilling a pre-ledger history.** A project that pruned before it had a ledger has no tombstones for that older work, so every `prereq:` naming it still reads as unknown. Nothing is lost, though — a prune is its own commit, and the commit says what it deleted — so the records can be reconstructed from git history once:

```bash
# Rehearse: report what would be appended, write nothing
node tess/scripts/backfill-tombstones.mjs --dry-run

# Append the reconstructed records
node tess/scripts/backfill-tombstones.mjs
```

For every commit whose subject starts `tess: prune `, the backfill reads the tickets that commit deleted and dates each one from the last commit to touch it beforehand — the same two values a live sweep records. It is idempotent: a record is skipped whenever its `(slug, landing commit)` pair is already in the ledger, so sweeps that wrote their own tombstones contribute nothing and a second run appends zero. `--project <dir>` points it at a project other than the working directory, `--ref <rev>` scans sweeps reachable from something other than `HEAD`. Two ticket files that differ only by sequence prefix (`3-x.md`, `4-x.md`) are one slug, so a sweep that removed both leaves one tombstone.

## Releases

Everything not explicitly deferred is due in the **current** release. Tess reads the releases from one optional file, `tickets/releases.md`, and reads what is deferred from where a ticket sits: a ticket in `backlog/<CODE>/` is deferred to release `<CODE>`, and every other ticket is current.

### The release list

```markdown
# Releases

Optional preamble prose — ignored, and kept as-is when tess rewrites the file.

## BETA
due: 2026-11-01

Free-form exit criteria: any markdown except a level-2 heading.

## GA

Exit criteria.
```

The file is a line grammar, not a general markdown document:

- Every line starting `## ` outside a fenced code block starts an entry, and its heading text is the release **code**. A code is an uppercase letter followed by 1–7 uppercase letters or digits (`BETA`, `GA`, `V2`) — no hyphens.
- The first non-blank line after a heading may be `due: YYYY-MM-DD` (field name in any case, like a ticket header field), which must be a real calendar date. Every other line is exit-criteria text.
- The first entry is the **current** release; the entries below it are later releases, in order.

**No `releases.md` → the release model is off.** Sub-folders of `backlog/` are plain human-curated folders and nothing about them is validated; a `target:` header makes a ticket not runnable. **`releases.md` present → the model is on**, even when it lists no releases. An empty list means everything is current, so every backlog sub-folder is then an error.

### Deferral folders

With the model on, each sub-folder of `backlog/` must be named after a listed code other than the current one: `backlog/GA/` holds work deferred to `GA`. Current work lives at `backlog/` top level and in every other stage. Tess reads the tickets directly inside a folder and nothing deeper.

The runner never works a folder ticket — `--stages backlog` processes the top level only — but folder tickets are on the board for prereq resolution, with or without `releases.md`, so a `prereq:` naming one resolves to where it sits instead of reading as unknown.

### Startup board check

Before anything runs, `--dry-run` included, the runner checks the board against the list. Any error is printed and the runner exits 1, as it does for a prereq cycle:

- a `releases.md` problem — a malformed code, a code listed twice, a malformed or impossible `due:` date — named with its line number;
- a backlog sub-folder that is not a listed code; matching is exact and case-sensitive, so `beta/` is not `BETA`, even on Windows;
- a backlog sub-folder named after the current release — current tickets live directly in `backlog/`;
- the same slug filed in two places across `backlog/` and its sub-folders (checked with or without `releases.md`);
- a malformed [project rules](#project-rules) addendum in `tickets/rules/`.

Warnings are printed and the run continues: a directory nested inside a release folder (tess ignores it), and any ticket whose prereq is deferred to a later release than the ticket itself — including a folder ticket, which the runner would otherwise never mention. The check runs once per run, not between tickets.

### Prereqs into a later release

A prereq deferred to a later release than its dependent cannot land first, so it defers the dependent whatever their stages. The run log, the dry-run and the startup warning give the same message, naming which ticket to move:

```
prereq "session-store" is deferred to release GA (backlog/GA/) but this ticket is due in BETA — pull the prereq into backlog/ or defer this ticket to backlog/GA/
```

### `target:` and not-runnable tickets

A ticket's location already says its release, so the `target:` header is normally left off. When present it must agree with the location. If it does not, the ticket is **not runnable**: the runner logs `Not runnable <stage>/<file>:` with one line per problem, runs no agent, commits nothing, and leaves the ticket where it is so its dependents defer (`batch` and `chase` defer the slug; `live` excludes it for the rest of the run). `--dry-run` prints the same problems as `⚠ not runnable:` lines. The problems are:

- `target:` on any ticket when `releases.md` does not exist;
- `target:` naming a code the list does not have;
- a ticket in `backlog/<CODE>/` whose `target:` names a different release;
- a ticket anywhere else whose `target:` names a later release than the current one.
- a `review:` header whose value is not `skip` (see [Ticket Format](#ticket-format)).

On a board that requires anchors, a ticket with none is not runnable in the same way — see **Anchor** under [Ticket Format](#ticket-format).

### Shipping a release

```bash
node tess/scripts/release.mjs ship --dry-run   # print what shipping would do; change nothing
node tess/scripts/release.mjs ship             # ship and commit
```

Shipping makes the next release current. Run from the project root, `ship`:

- moves each ticket directly inside `backlog/<NEXT>/` up to `backlog/`, keeping its filename, and removes the emptied folder. Tracked tickets move with `git mv`, so the commit records renames; moved any other way, a large folder reads as that many deletions and trips the mass-deletion guard every tess commit goes through;
- removes each `target: <SHIPPED>` header line from tickets in every stage except `complete/`, which is an archive. Only a line inside the header counts; body text is never touched. `target: <NEXT>` lines stay, because they now name the current release;
- removes the first entry from `releases.md`, leaving the preamble and every other entry byte-for-byte as they were;
- commits the result as `tess: ship release <SHIPPED>`.

It changes nothing and exits 1 when `releases.md` is absent, lists no releases, or has errors; when `backlog/<SHIPPED>/` exists; or when a ticket in `backlog/<NEXT>/` would collide with one at the top level — the same filename, or the same slug under any sequence prefix. Collisions compare ignoring case, because on a case-insensitive filesystem one file would overwrite the other. It also refuses a dirty working tree, since the commit captures the whole tree (`--dry-run` reports one); `--no-commit` skips both that check and the commit.

Anything in `backlog/<NEXT>/` that is not a ticket — a non-`.md` file, a dot-file such as `.gitkeep`, a directory — also stops the ship, and `ship` names each one. Moving only the tickets would leave the folder behind, named after the release that is now current, which the startup board check rejects; move or delete those entries, then ship.

`releases.md` is rewritten last. A ship interrupted part-way leaves the list still naming the shipped release as current, and planning again finds only the work left: tickets already moved are no longer in the folder, and stripped lines are gone. The interruption leaves the tree dirty, so finish with `ship --no-commit` and commit the result. A ship whose commit failed is different: the list already starts at the next release, so commit the result by hand — running `ship` again would ship that release too.

Tess rewrites nothing outside `tickets/`. A tool that tags other files with release codes does its own strip; `ship` prints the shipped code, and the commit subject names it.

## Backlog Gardening

Every processing stage generates backlog tickets, but `backlog/` drains only through a human — left alone it grows into a flat list that's expensive to triage. The **gardener** is a dedicated agent pass that turns that queue into fewer, better-ranked decisions:

```bash
node tess/scripts/garden.mjs                          # consolidate, backfill headers and anchors, rank, propose declines
node tess/scripts/garden.mjs --feedback decisions.md  # also execute declines/promotions/deferrals from a file
node tess/scripts/garden.mjs "decline the two CLI cosmetic bugs; defer the sync cluster to GA"
node tess/scripts/garden.mjs --dry-run                # print the grouped inventory and board check, invoke nothing
```

The gardener reads the whole backlog, sub-folders included, grouped by [release](#releases): the top level of `backlog/` (current work), then each release folder in `releases.md` order, then any other folder. It also runs the [startup board check](#startup-board-check), but unlike the runner it does not stop on errors: it hands them to the agent, which reports them and leaves the folders alone, because fixing them is a human's call.

What it does (rules in `agent-rules/garden.md`):

1. **Backfill** — every backlog bug gets `severity:` / `likelihood:`; every backlog ticket gets `tradeoffs:` (the honest one-sentence decline argument), derived from the ticket body and the code it references. Every backlog ticket also gets an **anchor** (see [Ticket Format](#ticket-format)): a project-declared field such as `features:` when the body names that kind of thing, otherwise `architecture:` naming the document the work touches. The gardener never invents a code; a ticket nothing fits is listed for the human instead.
2. **Merge & cluster** — duplicates fold together; several tickets that are symptoms of one underlying weakness become a single **theme ticket** whose deliverable is the invariant that retires the class (a type change, a property test, a boundary assertion), with the instances kept as evidence arms. Merges stay within one place, since a merge across folders would move work between releases.
3. **Rank** — release first (the top level before any release folder, folders in `releases.md` order), then severity × likelihood, then cost (`difficulty:` and the size of the change). Only top-level tickets get sequence prefixes, because the runner never promotes a folder ticket. The full ranked picture, grouped by release, goes to `tickets/.garden-report.md` (tracked, overwritten each pass).
4. **Propose declines** — a top-level ticket that has waited `--decline-after-days` (default 60) or longer is listed under *Propose decline* with its age and the reason from its `tradeoffs:` line. Age is days since the ticket arrived at the top level of `backlog/`, read from a single `git log` over `tickets/backlog`: a re-sequence keeps it, arriving from a release folder or from another stage restarts it, and an uncommitted ticket reads `new` and is never proposed. Nothing is declined without feedback.
5. **Execute feedback** — only with explicit human feedback:
   - **Decline** — the ticket is deleted **and** recorded as an accepted-tradeoff `NOTE:` comment at the code site, so future reviewers don't re-discover and re-file the finding.
   - **Promote** — the ticket moves to `plan/` (or `fix/`).
   - **Defer** — the ticket moves into `backlog/<CODE>/`. The code must be a later release listed in `releases.md`, not the current one; a request naming any other code is reported as unresolvable and nothing moves.
   - **Pull forward** — a folder ticket moves up to `backlog/`.

   Without feedback the gardener never declines, promotes, defers or pulls forward — those calls stay human.

Options: `--agent` (default `claude`), `--difficulty` (model tier, default `hard`), `--decline-after-days` (default `60`), `--token-budget`, `--no-commit`, `--dry-run`. The pass commits as `tess: garden backlog (<n> removed, <m> added, <k> updated)`, counting removals and additions by slug across `backlog/` and its sub-folders, so neither a re-sequence nor a move between folders reads as churn. It reconciles the working tree first (see [Clean Working Tree](#clean-working-tree)) so leftovers do not land under that message.

## Decisions (the blocked inbox)

`blocked/` drains only through a human, and a blocked ticket is long: the proposal, the alternatives, the evidence. Three pieces turn that folder into something a person can clear in a sitting, with the ticket as the only place a question and its answer are recorded.

### The brief

Every blocked ticket restates its proposal in header fields — the **brief** — that the dashboard renders as a card:

```markdown
needs: decision
question: May a failed preview read stop a customer from cancelling?
options:
  - A: Let them confirm anyway; say the history check could not run. → implement
  - B: Keep the block as it is and close this. → complete
recommend: A — cancelling is the customer's way out.
if-nothing: Today's block goes live with the next promotion.
reversible: yes — one condition, one sentence, one test assertion.
confidence: high
checked: 2026-11-23
```

| Field | Value |
|---|---|
| `needs:` | `decision` (choose between options), `action` (a step only a human can take), `observation` (something only a human can look at or run, and report), `upstream` (wait for something outside the repo) |
| `question:` | One plain sentence: the question, the instruction, or what is awaited |
| `options:` | Decisions only. Indented `- KEY: sentence` lines, at least two. An option may end `→ <stage>`: where the ticket goes if it is chosen |
| `recommend:` | Decisions only. The key the agent would choose, ` — `, and why |
| `if-nothing:` | What happens, and by when, if nobody answers |
| `then:` | Optional. Where the ticket goes once answered, for any answer whose option names no stage |
| `reversible:` | Decisions only. `yes`, `costly` or `no` for the recommended option, ` — `, and what undoing it involves |
| `confidence:` | Decisions only. `high` or `low`: how sure the agent is of its recommendation |
| `checked:` | The date the ticket's premise was last verified against the tree |

Agents write the brief when they file a blocked ticket (`agent-rules/tickets.md` § *A blocked ticket carries a brief*). Two things a card shows are computed, not stored: the tickets waiting on it (every live ticket whose `prereq:` chain reaches it) and its age in `blocked/`.

**Where an answered ticket goes.** A destination is `fix`, `plan`, `implement`, `review`, `complete`, `backlog`, or `backlog/<CODE>` for a later release in `tickets/releases.md`. The chosen option's own `→ <stage>` decides; failing that the brief's `then:`; failing that `fix` for a `bug-` slug and `plan` for anything else. The agent writing the brief names a stage when it knows better than that default: a ticket that was being implemented when it hit the question goes back to `implement`, an option that leaves nothing to do goes to `complete`, an option to put the work off goes to `backlog`. The human can override it when answering.

### The distill pass

```bash
node tess/scripts/distill.mjs --dry-run    # list the due tickets and why
node tess/scripts/distill.mjs              # one agent per due ticket
node tess/scripts/distill.mjs --only user-auth-timeout,billing-rounding
node tess/scripts/distill.mjs --all --max 10
```

A blocked ticket is **due** when its brief is missing or incomplete, when a human sent a question back (`ask:`), or when a file its `files:` header names has a commit after its `checked:` date. For each due ticket one agent (rules in `agent-rules/distill.md`) checks the ticket's premise against the current tree, writes or corrects the brief, answers the `ask:`, and folds together tickets that one answer would settle. A ticket whose question the code has since answered is not closed: its brief recommends closing it, so the human clears it with one click. The pass never answers a ticket, never moves one out of `blocked/`, never touches one a human has answered, and edits nothing outside `blocked/`.

Tickets are worked most-waited-on first, then oldest. Options: `--only <slugs>`, `--all` (re-check every unanswered ticket), `--max <n>`, `--agent`, `--difficulty` (for a ticket that names none; default `medium`), `--token-budget`, `--no-commit`, `--ignore-runner`, `--dry-run`.

Each ticket commits as `tess: distill <slug>`, and the commit takes only `tickets/blocked/` — the one folder the pass may touch — so unlike the runner and the gardener it neither needs nor makes a clean tree: other uncommitted work is left exactly where it is. A ticket whose agent failed is committed too, as `tess: distill <slug> (partial — the agent did not finish)`, so its half-written edits are not swept up later under another name. Two limits follow from sharing a checkout with the runner, whose commits do stage the whole tree:

- The pass refuses to start (exit 2) while `tickets/.in-progress` says the runner is working a ticket here. `--ignore-runner` overrides it, for a marker left by a run that died.
- It has a stop request of its own, honoured between tickets, and never reads `tickets/.stop`: consuming the runner's stop file would leave the runner running.

The dashboard's Decisions page starts the same pass from a **Distill** button — all due tickets, the first *n*, or one ticket — shows which ticket it is on, and can ask it to stop after the current one.

### Answering

The dashboard's **Decisions** page (see [Web Dashboard](#web-dashboard)) sorts the inbox into lanes:

| Lane | Tickets | How it is answered |
|---|---|---|
| Quick decisions | `reversible: yes` and `confidence: high` | One compact row each, the recommended option already chosen: one click accepts it, or pick another option first. Each row is answered on its own |
| Needs thought | Every other decision | One card at a time: options, what happens if nothing is decided, what waits on it |
| Yours to do | `action` and `observation` | Do the step, then mark it done with what you saw |
| Decided | Answered and sent on, not yet applied | Withdraw an answer, which brings the ticket back |
| Waiting | `upstream` | Nothing to do |
| Not yet distilled | No usable brief | Run the distill pass |

Answering does two things in one commit that touches only that ticket (`decision: <slug> — <value> → <stage>`). It writes the answer into the header:

```markdown
decision: A
decision-note: Paige words the sentence.
decided: Nate, 2026-11-23
```

and it moves the file out of `blocked/` to its destination. So `blocked/` only ever holds what still waits on a human, and nothing is left in the working tree for the runner's whole-tree commits to sweep up.

`decision:` is an option key, `other` (the note is the answer), or `done` (the step was performed, or the observation made). Each option on a card shows where it sends the ticket, and the card lets you send it somewhere else. Asking instead of answering writes `ask: <question>` and leaves the ticket in `blocked/`, due for the distill pass. Answering by hand in an editor works exactly as well: add the fields and move the file.

### Applying

An answered ticket is an ordinary ticket in an ordinary stage, so **the runner has no special case for it**: it is discovered, sequenced, sharded, prereq-gated, `--only`-selected and anchor-checked like any other, and whatever decides which runner works which ticket decides it for this one too. Sent to `complete/` or `backlog/`, it is simply closed or parked, and no agent runs.

In a working stage, the agent that picks it up finds `decision:` in the header and a section of its prompt restating the answer in words. Applying it is the first part of that stage's work (`agent-rules/tickets.md` § *A ticket that arrives with a decision*): write the chosen option into the specification, do the stage's work on what the option asks for, and hand off a ticket without the brief or the answer, its body opening with one line recording what was decided. An answer that cannot be applied as written is not guessed at: the ticket goes back to `blocked/` without its answer fields, its brief rewritten to ask only what is still open.

Until that agent runs, the answer can be withdrawn from the Decided lane: the ticket returns to `blocked/` exactly as it was. A ticket sent to `complete/` or `backlog/` keeps its answer for good, and stays in the Decided lane for a week so a wrong click can be taken back. Withdrawing is refused for a ticket the runner in this checkout is working at that moment.

## Local Code Search (optional)

Tess can build a local vector index of the repository and expose it to the agent as an MCP `search_code` tool.  No API keys, no network calls after the first model download.

Three pieces, each independent:

1. **Indexer** — `node tess/scripts/index.mjs` walks `git ls-files`, chunks each file, embeds the chunks with a local code-aware embedding model (`jinaai/jina-embeddings-v2-base-code`, 768-dim, ~155MB quantized on first run), and stores vectors in `tickets/.index/index.db` (sqlite + sqlite-vec).  Incremental by content hash — re-running on a typical diff is sub-second.  If you have an existing index from the legacy MiniLM model, the indexer will refuse to open it and point you at `--rebuild`.
2. **MCP server** — `tess/scripts/mcp-search.mjs` is a stdio MCP server exposing `search_code`, `find_references`, and `read_chunk` against the same DB.  Started by the agent, dies with it; nothing runs in the background between invocations.
3. **Per-agent config** — `init` writes the right MCP config for the chosen agent (Claude `.mcp.json`, Cursor `.cursor/mcp.json`, codex sample TOML).

### Enable it

```bash
node tess/scripts/init.mjs --with-search --agent claude
```

That single command writes the MCP config, runs `npm install` inside `tess/`, builds the initial index (the first run downloads a ~155MB embedding model), and appends a `## Code search (tess)` section to your project's root `AGENTS.md` so any agent — not just the tess runner — is pointed at the index.  Re-running is safe and incremental.

### Keep it fresh

```bash
node tess/scripts/index.mjs                    # incremental refresh
node tess/scripts/index.mjs --watch            # debounced fs watcher
node tess/scripts/index.mjs --status           # row counts + last refresh
node tess/scripts/index.mjs --config           # show effective filter config
node tess/scripts/index.mjs --rebuild          # full rebuild
node tess/scripts/run.mjs --refresh-index ...  # refresh between every ticket
```

For hands-off freshness, pass `--with-commit-hook` to `init.mjs` (or accept the prompt).  This installs a `.git/hooks/post-commit` that fires the indexer in the background after every commit — the commit feels instant; the index trails by a second or two.  Remove the `# >>> tess search index >>>` block from the hook to disable.

All artifacts live under `tickets/.index/` (gitignored).  Full uninstall: delete that folder and remove the `code-search` entry from your agent's MCP config.

### Customize what gets indexed

By default the indexer skips `node_modules/`, `dist/`, `build/`, `.git/`, `tickets/`, `team/`, `docs/`, plus a handful of cache folders, and indexes a fixed list of source extensions. The `docs/` and `team/` defaults exist because long-form prose dominates the embedding signal vs. actual code, dragging down the rankings of real source matches.

To override either set, create `tickets/index-config.json`:

```json
{
  "exclude":    ["examples/", "vendor/"],
  "include":    ["docs/architecture/"],
  "extensions": [".graphql", ".proto"]
}
```

- `exclude` — additional directory prefixes to skip (joined with the defaults).
- `include` — re-include a path under an otherwise-excluded directory. Checked before `exclude`, so e.g. `docs/architecture/` lets you index that subtree while leaving the rest of `docs/` out.
- `extensions` — additional file extensions beyond the built-in source list (lowercase, leading dot optional).

All entries are directory-prefix matches (trailing `/` added if missing) — same semantics as the built-in excludes, applied to `git ls-files` output. Inspect the merged result any time with `node tess/scripts/index.mjs --config`. Edits take effect on the next refresh; no rebuild needed.

The config is also visible (and the only way to change it is by hand on disk) from the dashboard's Index page at `/index`.

### Query from the command line

`tess/scripts/search.mjs` is a thin CLI over the same index, sharing all ranking and formatting logic with the MCP server — useful for ad-hoc exploration without an agent in the loop.

```bash
# Semantic search (default mode)
node tess/scripts/search.mjs "where do we evict pages from the buffer pool"
node tess/scripts/search.mjs -k 5 --path "packages/lamina-substrate/%" "page eviction"

# Literal search; "|" ORs alternatives
node tess/scripts/search.mjs --refs "composeNewSlot|defaultComposeNewSlot"

# Read a line range (handy for expanding a snippet you just got back)
node tess/scripts/search.mjs --read packages/lamina/src/index.ts:120-160

# JSON output for piping into jq / scripts
node tess/scripts/search.mjs --json "page eviction" | jq '.matches[0].path'
```

The script has a shebang and is marked executable, so on Unix you can also invoke it directly (`./tess/scripts/search.mjs "..."`). After `npm install` inside `tess/`, the bin entry exposes it as `tess-search` (use `npx tess-search` from the project root, or symlink it onto your `PATH`). Exit codes: `0` on hits, `1` on no hits, `2` on usage / missing-index errors.

## Ticket Lifecycle

```
backlog/ ─→ plan/ ─┐
                   ├─→ implement/ ──→ review/ ──→ complete/
            fix/ ──┘
                   ↕
               blocked/
```

- **backlog** — Parked specifications that aren't ready to work yet (promoted to `plan/` when ready)
- **fix** — Reproduce a bug, research cause, output implementation ticket(s)
- **plan** — Design a feature, resolve questions, output implementation ticket(s)
- **implement** — Build it, ensure tests pass, output review ticket (or, with `review: skip` in the header, a complete ticket)
- **review** — Inspect code quality and hygiene, verify tests, update docs, output complete ticket
- **complete** — Archived summary of finished work
- **blocked** — The human's inbox: proposed text where the specification or architecture is silent or contradictory, plus dependencies outside this repo. Not for "a sibling ticket isn't done" — that's `prereq:`. Each ticket carries a brief the dashboard shows as a card; answering one moves it to the stage the answer names. See [Decisions](#decisions-the-blocked-inbox).

Before committing, the runner checks where the agent left the ticket. One left further along than the stage its prompt named — an `implement/` ticket written straight into `complete/` without `review: skip`, a `backlog/` ticket promoted past `plan/` — is not committed: the runner prints where it went, leaves the working tree as the agent made it, and exits 1. Move the ticket to the stage it was directed to and commit it as `ticket(<stage>): <slug>`, or commit it where it is with a subject that names the skipped stage, then re-run. A move sideways into `blocked/`, and a split into new slugs, are not overruns.

## Ticket Format

```markdown
description: <brief description>
prereq: <slugs of other tickets that must land first — comma-separated, no prefix, no .md>
architecture: <anchor: repo-relative architecture document path, optionally #section — or a field declared in tickets/rules/; required only when a project rules section declares anchor fields>
files: <optional list of relevant files>
difficulty: <optional: easy | medium | hard — defaults to medium>
target: <optional: a release code from tickets/releases.md — normally omitted; the ticket's location already says its release>
review: <optional: implement tickets only — `skip` advances implement/ straight to complete/, with no review pass>
severity: <backlog bugs: corruption | wrong-result | edge-case | cosmetic>
likelihood: <backlog bugs: normal-use | unusual | contrived>
tradeoffs: <backlog tickets: one sentence on why a maintainer might decline or defer this>
needs: <blocked tickets: decision | action | observation | upstream — the first field of the brief; see Decisions>
----
<Architecture description — prose, diagrams, interfaces/types>

<TODO list of sub-tasks, organized by phase if needed>
```

**Header fences.** The header is the field block above the body. A **fence** is a line of three or more dashes and nothing else, and the parser accepts every shape found in practice: a closing fence only (as above), an opening *and* closing pair (`----` … `----` or YAML-style `---` … `---`), or no fence at all. If the first line is a fence the header starts after it; the header then ends at the next fence, or at end-of-file if there is none.

Two consequences: in an unfenced ticket a `---` horizontal rule in the prose ends the header, and any line inside the header region beginning with a header field name is read as a field regardless of intent. An empty field (`prereq:` with nothing after it) is valid and parses as absent.

**Filename convention:** `<slug>.md` with an optional `<sequence>-` prefix where lower sequence runs sooner (integer or decimal, e.g. `3-my-feature.md` or `3.5-my-feature.md`). The sequence number is not part of the ticket's identity — reference tickets by slug only in `prereq:`.

**Backlog prefixes.** `backlog/` is the one stage that mixes kinds of work, so prefix each backlog ticket's slug with its kind — `bug-`, `feat-`, or `debt-` (e.g. `feat-export-csv.md`). The prefix is part of the slug and travels with the ticket for its whole life, so there's no need to strip it on promotion (`fix/bug-export-csv` is fine). Decisions aren't prefixed — they go to `blocked/`. When `tickets/releases.md` exists, sub-folders of `backlog/` are release deferral folders, one per listed code (see [Releases](#releases)); without it they are a human-curated convenience. Agents don't create them.

**Difficulty (`easy` | `medium` | `hard`, default `medium`):** a portable, agent-agnostic estimate of how much horsepower a ticket needs. The runner maps it — together with the pipeline stage and per-agent config — to a concrete model and reasoning-effort. See [Model & Effort Selection](#model--effort-selection). Reserve `hard` for genuinely demanding work (it selects the strongest, most expensive model) and `easy` for mechanical changes.

**Target (`target:`, optional):** the release a ticket is due in. Normally omitted — a ticket's location already says it (see [Releases](#releases)). When present it must agree with that location, or the runner treats the ticket as not runnable.

**Review (`review:`, optional, `implement/` only):** `review: skip` takes the review stage out of *this* ticket's path — the runner advances it `implement/ → complete/` and no review agent ever sees it. It is for work mechanical enough that a review cycle costs more than it buys: applying one documented shared primitive in one file, a rename, a mechanical migration across many near-identical tickets. Omit it wherever there is judgment to second-guess. The skip is the runner's own stage-graph decision, not a request to the agent: it drives the prompt's `# Next stage:`, appears in the run banner as `implement → complete (review skipped — review: skip)`, and lands in the commit message as `ticket(implement): <slug> — review skipped (review: skip)`, so the history says which tickets went unreviewed and why. Any other value — including `review: none` or `review: false` — is **not runnable**: the runner refuses the ticket rather than guess, so a typo can never read as a skip. The field is inert outside `implement/`: a ticket that somehow reaches `review/` carrying it is reviewed like any other, because refusing it would leave a ticket nothing could move on.

**Anchor (`architecture:`, or a field the project declares; opt-in):** a ticket names at least one part of the specification it serves. Tess owns `architecture:` — repo-relative paths to architecture documents, each optionally with a `#section` slug, conventionally under `docs/` (`architecture: docs/terrain.md#brush-pre-warm`); a project adds fields such as `features:` through [Project Rules](#project-rules). An anchor field may hold one value, a comma list, `[a, b]`, or indented `- item` lines under an empty field; an empty field or `[]` does not count. **Anchors are required only once an addendum in `tickets/rules/` lists at least one field under `anchor-fields:`** — rubric's init writes such a file, and a project with no other specification opts in with `anchor-fields: architecture`. On such a board, a ticket the runner is about to work with no anchor is **not runnable**: it logs `Not runnable <stage>/<file>:` with `no anchor — …`, runs no agent and commits nothing (see [`target:` and not-runnable tickets](#target-and-not-runnable-tickets)); the gardener's inventory marks `anchor: MISSING` and the triage prompt asks for one. On any other board `architecture:` is an ordinary optional field, nothing is marked missing, and no ticket is refused for lacking it. A ticket whose slug is listed in a declared [`anchor-baseline:`](#project-rules) ledger counts as anchored regardless. Tickets in `blocked/` and `complete/` are never worked, so never checked. Tess checks only that an anchor is present, not that its path or section exists: resolving a section would mean reimplementing a markdown renderer's heading-slug rules, and a project's own link checker catches dangling paths better.

## Project Rules

A project can append its own rules to every agent prompt, declare more header fields that count as an anchor, and declare how many runners share its board, without editing tess. Each `.md` file directly inside `tickets/rules/` is one **addendum**. Addenda are read in code-unit filename order (`10-a.md` before `9-b.md`, uppercase before lowercase); sub-folders and other files are ignored.

```markdown
---
anchor-fields: features, aspects
---
Rule text appended to every ticket prompt.
```

- **Declaration header.** A file declares something only when its first line is a fence (`---` or longer). The header then runs to the next fence, by the same rules as a ticket header, and the body is everything after it. A file whose first line is not a fence is all body and declares nothing, so leading prose is never read as fields.
- **`anchor-fields:`** lists ticket header fields that count as an anchor, written as a comma list, `[a, b]`, or indented `- item` lines. Each name is a lowercase letter followed by lowercase letters, digits or hyphens. `architecture:` always counts and may be listed — `anchor-fields: architecture` is the smallest declaration. Listing at least one field is what makes anchors **required** on the board; a field listed by two addenda counts once.
- **`runner-shards:`** says *n* runners on separate clones share this board, each started with `--shard k/n` — a whole number of 2 or more. Runners on separate clones see each other's work only once it is pushed and merged, so the [`--shard`](#options) split is all that keeps two of them off the same ticket, and one runner started without it silently works the other runners' tickets too. On a declaring board a runner refuses to start, exiting 2 before it commits anything, when it is given a different `--shard` count, or none of `--shard k/n`, `--only <slugs>` and `--whole-board`. `--only` without `--shard` runs, warning which shard owns each named slug; `--whole-board` is the explicit override for when every other runner is stopped. `--dry-run` is never refused. Two addenda may declare the same count; different counts are an error. Without the declaration a runner starts sharded any way, or not at all, as before.
- **`anchor-baseline:`** names a JSON file, relative to the project root, that grandfathers tickets filed before the anchor rule existed: a top-level object keyed by ticket slug, the same shape a project's own static anchor check already ledgers. A ticket whose slug is a key in that file counts as anchored even with no anchor field, so the ledger a project keeps for its own static check also clears the ticket for pickup. Opt-in and independent of `anchor-fields:` — a board with no declaration grandfathers nothing. A missing or unparsable file is a startup board error, same as a malformed `runner-shards:`, and grandfathers nothing while it stands (fails closed). Two addenda may declare the same path; different paths are an error.
- **`gate-command:`** names a shell command tess runs after an agent succeeds and before it commits that ticket's stage transition — a generic post-agent, pre-commit hook, the one point every project sharing tess can plug its own check into regardless of what that project happens to be. It runs once per ticket, every stage, in the project root, with the transition in its environment — `TESS_TICKET_SLUG`, `TESS_TICKET_FROM_STAGE`, `TESS_TICKET_TO_STAGE` — so a project that only wants a heavy check at one stage (e.g. the project's own full test/lint gate, run only on the way into `review/` or `complete/`) reads those and no-ops elsewhere; tess itself has no notion of which stage deserves which check. A non-zero exit moves the ticket back to its source stage, adds a resume note carrying the command and its output, and resumes the same agent to fix it — once (`MAX_GATE_RETRIES` in `lib/gate-command.mjs`), since most gate failures (a lint error, a broken test) are things the agent that just finished can fix given the command's own output. Only once that retry also fails does the run halt exactly like a stage overrun: nothing is committed, the tree is left as the last attempt left it, and `ctx.gateCommandFailed` carries the diagnostic and exits the run non-zero. Opt-in and independent of the other fields — a board with no declaration runs nothing. Two addenda may declare the same command; different commands are an error.
- **`sync-verify-command:`** names a shell command the [per-ticket sync](#per-ticket-sync) runs after a rebase that replayed this checkout's code onto new upstream code: the upstream had commits this checkout lacked, and both sides changed something outside the tickets folder. A rebase with no conflict can still break the build, when one side changed a shape that code the other side added still uses. It runs in the project root with the two ranges in its environment — `TESS_SYNC_OURS` (our commits as replayed) and `TESS_SYNC_THEIRS` (the upstream commits we lacked), each `<sha>..<sha>` — plus `TESS_TICKET_SLUG` and `TESS_TICKET_FROM_STAGE` when a ticket triggered the sync, so a project can check only what the two ranges touched. It is killed after 20 minutes (`SYNC_VERIFY_TIMEOUT_MS` in `lib/sync.mjs`), and its wall time is logged. Same declaration rules as `gate-command:`; what happens on a failure is under [Per-Ticket Sync](#per-ticket-sync).
- **`done-field:`** names the ticket header field in which this project records that a human performed a step a blocked ticket waited on. Marking such a ticket done on the dashboard's [Decisions](#decisions-the-blocked-inbox) page then writes `<field>: <who>, <date>` beside `decision: done`, in the same one-ticket commit, and withdrawing the answer removes it. For a project whose own checks require that record before a ticket leaves `blocked/`. A field name like those under `anchor-fields:`; two addenda may declare the same field, different fields are an error. Without the declaration, done is recorded in `decision:` and `decided:` only.
- **Other fields.** Tess reads only `anchor-fields:`, `runner-shards:`, `anchor-baseline:`, `gate-command:`, `sync-verify-command:` and `done-field:`, so other tools can keep their settings in the same header.
- **Stage blocks.** A body may use the `<!-- stage:NAME -->` … `<!-- /stage -->` blocks of `agent-rules/tickets.md`, filtered the same way: a ticket's prompt keeps the block for its stage and drops the others. As in `tickets.md`, a body that has blocks but none for the ticket's stage is kept whole, markers included — so when a rule must stay out of some prompts, give every stage the runner works a block (an empty one is fine).
- **Where addenda appear.** In a ticket prompt, each addendum follows the core workflow rules under a `## Project rules (tickets/rules/<name>)` heading. The gardener's prompt carries them after the shared conventions with every stage block stripped. An addendum with no text left after filtering — a declaration-only file — adds no heading. The pre-existing-failure triage prompt names the accepted anchor fields for any `fix/` ticket it files. Every prompt carries every addendum, so keep them to a few lines.
- **Errors.** An opening fence with no closing fence (`unterminated header`), a malformed field name, a `runner-shards:` value that is not a whole number of 2 or more, two addenda declaring different `runner-shards:` counts, an empty `anchor-baseline:`, two addenda declaring different `anchor-baseline:` paths, a declared `anchor-baseline:` file that does not exist or is not a JSON object, an empty `gate-command:` or `sync-verify-command:`, two addenda declaring different commands for either, or a `tickets/rules` file where the folder should be is a [startup board error](#startup-board-check): the runner prints it and exits 1 before any agent runs, `--dry-run` included. The board check does not run again between tickets, so a ticket that an addendum broken mid-run leaves without an anchor lists those errors under its `Not runnable` line.

Without a `tickets/rules/` folder — or with addenda that list no anchor field — prompts are unchanged and anchors are not required.

## Model & Effort Selection

Tickets carry only a portable `difficulty:`; the concrete **model** and **reasoning-effort** are API-specific, so they live in a tess-level config (`tess/config/agents.json`) keyed per agent rather than on the ticket. Each agent adapter resolves them at invocation time, so the same `difficulty` notion works across `claude`, `codex`, `cursor`, etc. — each using its own model names and effort vocabulary.

The selection has a compact base rule plus sparse per-cell overrides:

- **Difficulty picks the model tier** — so the strongest model is reserved for the hardest tickets.
- **Stage picks the effort** — `implement` runs hottest, the rest a notch lower.
- **`overrides[stage][difficulty]`** pins a specific cell's model and/or effort when the base rule doesn't fit.

The resulting defaults for `claude` (in `scripts/lib/model-selection.mjs`, overridable by `config/agents.json`), shown as model · effort:

| stage | easy | medium | hard |
|---|---|---|---|
| fix / plan | `sonnet` · high | `opus` · high | `fable` · high |
| implement | `sonnet` · xhigh | `opus` · xhigh | `fable` · xhigh |
| review | **`opus` · medium** | `opus` · high | `fable` · high |

The `medium` column reproduces the historical effort profile (`xhigh` for `implement`, `high` elsewhere) while naming the model explicitly instead of inheriting whatever was last configured interactively. `easy` saves cost with Sonnet; `hard` escalates to Fable. The bolded cell is an override: an `easy` review still runs on Opus (cheap models miss bugs) but at reduced effort.

Models are named by **tier alias** (`sonnet` / `opus` / `fable`) rather than a pinned id like `claude-opus-5`, because `claude --model` resolves an alias to the latest release in that family — so a new Opus or Fable is picked up without a config edit. Pin a full id in `config/agents.json` when a run must stay on a specific version. Aliases are a `claude` convention; other adapters use whatever their own CLI accepts.

`config/agents.json` is deep-merged over the built-in defaults, so a partial file only restates what it changes. A `null` or missing model/effort means "pass no flag — use the agent's own default," which is how every non-`claude` agent behaves until you add a block for it. Example — pin a cross-cutting cell and add a `codex` policy:

```json
{
  "claude": {
    "overrides": {
      "review": { "easy": { "model": "claude-opus-5", "effort": "medium" } }
    }
  },
  "codex": {
    "model": { "easy": "gpt-5-mini", "medium": "gpt-5", "hard": "gpt-5" },
    "effort": { "implement": "high", "default": "medium" }
  }
}
```

> **Note:** effort vocabularies are model-specific — a value valid for one model may be rejected by another. If a model in a given tier rejects an effort value, set a supported one for that stage in the config.

### Session names

The `claude` adapter gives every session a display name (`claude --name`) of the form `tess:<prefix>:<ticket>.<stage>.<timestamp>`, so runs from several checkouts on one account can be told apart. `<prefix>` is the machine or container hostname unless the `TESS_SESSION_NAME_PREFIX` environment variable is set:

```bash
TESS_SESSION_NAME_PREFIX=sitecad-a node tess/scripts/run.mjs
```

## Stopping the Runner

Create a `tickets/.stop` file to gracefully halt the runner between tickets:

```bash
touch tickets/.stop
```

The runner checks for this file before each ticket. When found, it finishes any in-progress commit, removes the stop file, and exits. It also checks while waiting for a [usage limit](#usage-limits) to reset. The `.stop` file is git-ignored.

## Incomplete Run Recovery

The runner tracks which ticket is currently being processed in `tickets/.in-progress`. If a run is interrupted (disconnection, timeout, crash), the next run detects the incomplete state and prepends a resume note to the ticket file with:

- When and which agent last attempted the ticket
- A pointer to the prior run's log file
- Instructions to read the log, assess progress, and resume rather than restart

The agent sees this note as part of the ticket content and can read the log to understand what was already accomplished. The resume note is removed by the agent when it begins working.

The resume note is committed to the ticket file itself, so it carries across runs regardless of strategy. Under `batch` and `chase`, when the resumed ticket is present in the new run's snapshot it is also hoisted to the front of the queue so it runs first — even if it sits in a later stage than other queued tickets (in `chase`, it becomes the first root and is chased forward from its current stage). Under `live` there is no frozen queue to hoist within; the ticket is re-discovered with its note in place and selected by normal cross-stage priority.

The Claude adapter's log carries one more thing worth knowing when reading it by hand: every `[session ...]`, `[ASSISTANT]`, `[TOOL:...]`, tool-result `✓` and `[RESULT ...]` block it writes opens with an ISO timestamp (`[2026-11-17T20:30:00.123Z] [TOOL:Read]\n...`). The stage log otherwise carries only its own `Started:` header and the CLI's own final `[RESULT ... | Ns]` total, from which no individual call's duration is computable — diffing two consecutive block timestamps gives that. The thinking heartbeat (a run of bare `.` characters) is exempt: it has no block structure of its own to timestamp.

If the incomplete ticket is no longer present (e.g., it was manually moved), the runner simply clears the stale state and proceeds normally.

### Usage limits

When an agent stops because its account has spent a usage limit (`You've hit your session limit · resets 3:40pm (America/Denver)`), the runner waits until a minute after the reset, then starts a new agent on the same work, pointed at the log of the one that was cut off and at its edits, which stay in the working tree. The ticket is not counted as an error, and no other ticket starts meanwhile, since it would hit the same limit. If the agent gives no reset time, the runner tries again every 30 minutes. The wait has no upper bound: a weekly limit can hold a run for days. The runner's triage and sync agents, the gardener and the distill pass wait the same way.

To end the wait, `touch tickets/.stop`: the run ends within seconds, and the next one resumes the ticket with a resume note. Killing the runner is just as safe. Only the `claude` adapter recognizes a limit so far; with the others it is still an ordinary agent error. An adapter adds it by returning `usageLimit` from its `formatStream` (`scripts/lib/agents/index.mjs`).

### Idle-timeout retries

If the agent goes idle for too long (10 minutes with no output), the runner kills it and retries the same ticket once with a resume note pointing at the prior run's log. If the retry also times out, the runner commits a resume note to the ticket and moves on to the next one rather than aborting the whole batch — so an unattended run can finish the rest of the queue and you can pick up the timed-out ticket on the next invocation. That commit carries the agent's partial work as well, so a review prompt lists every commit of the implement stage, resume notes and salvages included, not only the last `ticket(implement):` commit.

## Clean Working Tree

The runner commits with `git add -A`, so each commit it makes captures **whatever is in the tree**, not what that particular ticket changed. That is deliberate — ticket agents touch arbitrary paths and the runner cannot enumerate them ahead of time — but it means uncommitted edits that were already sitting there when a ticket started get absorbed into that ticket's commit, under that ticket's name. A killed agent leaves exactly those edits behind, and the mis-filing is silent. Nothing is lost; what breaks is attribution.

So before it starts any ticket — once at startup, then again before each ticket — the runner checks the tree and, by default, commits anything it finds under its own honest message first:

| What was found | Commit message |
|---|---|
| A ticket was interrupted (named by `tickets/.in-progress` at startup, or the previous ticket this run) | `ticket(<stage>): <slug> (partial — salvaged from interrupted run)` |
| No owner can be worked out — your own uncommitted work, a prior `--no-commit` run | `tess: salvage uncommitted working tree (no ticket in progress)` |

Every case except "the tree was already clean" prints the paths and what was done with them, and a salvage prints `git reset --soft HEAD~1` in case the attribution is wrong. A clean tree says nothing.

`--dirty-tree` picks the behaviour:

- **`salvage`** (default) — commit the leftovers, then carry on.
- **`abort`** — refuse to start: print the paths and exit 1. Startup only; there is no useful place to stop mid-run, so a mid-run dirty tree is always salvaged.
- **`ignore`** — proceed and let the leftovers roll into the next ticket's commit (the behaviour before this check existed), but say so loudly.

`--no-commit` suppresses the salvage — nothing is committed, so nothing can be mis-attributed — but it does not soften `abort`. `--dry-run` reports what a real run would have done and changes nothing.

If a mid-run salvage cannot be committed (it would capture a suspicious mass deletion, or git itself failed), the runner stops before the next ticket and exits non-zero rather than working on a tree it does not understand.

`scripts/garden.mjs` runs the same check at the top of its pass, before it invokes the gardener and before its own `git add -A` commit — its commit is unscoped too, so leftovers sitting there would otherwise land under `tess: garden backlog (...)`. It has no `--dirty-tree` flag of its own: it is human-invoked and single-shot, so it always salvages and the operator sees the notice.

`scripts/release.mjs ship` runs the check too, but always refuses a dirty tree instead of salvaging it: a ship has no interrupted ticket to attribute leftovers to, and its commit would file them under `tess: ship release <CODE>`. `ship --no-commit` skips the check with the commit.

## Per-Ticket Sync

On a checkout whose `HEAD` tracks an upstream branch, the runner tries to land each ticket's commit there right after making it — fetch, rebase onto the upstream, push — rather than let a checkout's unpushed history grow across many tickets before anyone looks at it. A checkout with no upstream configured is unaffected (logged once, not every ticket); `--no-commit` and `--no-sync` both disable it.

A clean rebase just pushes. A push that loses a race to another pusher retries fetch–rebase–push a bounded number of times — never a force-push, under any circumstance.

When one side edited a ticket's file while the other side's stage moved the ticket on, the runner keeps both, whether or not git reports a conflict. If the ticket went to another working stage, the edit is either merged into its new file by git, when the stage changed little of the text, or appended there by the runner, as a diff under the heading `## Added while this stage was running, may not be built`, for the next stage to check against the code. If the ticket was finished, split or dropped, one bounded agent turn decides where the edit goes: work the code does not already do gets a new ticket, and a plain note goes under that heading in the finished ticket, whose own text stays as its stage wrote it. The sync fails if an edit ends up nowhere.

A rebase with any other conflict hands it to one bounded agent turn: told which commits are "ours" and "theirs" and which files are conflicted, and explicitly **not** to run `rebase --continue/--abort`, `commit`, or `push` itself — those stay the runner's own git-state transitions, and the runner verifies them mechanically (no remaining conflict markers, a clean exit) rather than trust the agent's own account of what it did. Anything that doesn't verify is `git rebase --abort`, which restores the tree exactly as it was — the ticket's local commit survives, unpushed.

Even a rebase that reports no conflict at all gets one more check: the whole ticket board is re-read for a slug now sitting at more than one path, the shape a rebase produces when two unrelated histories each legitimately add a file for the same slug — no overlapping change, so git never flags it. A finding there gets the same one bounded agent turn, told the duplicate's paths instead of conflict markers; a resolve that succeeds is committed as its own commit (there is no in-progress rebase left to fold it into), and one that fails resets the branch back to the commit recorded just before the rebase started. A second check catches two checkouts that each split the same ticket into differently named tickets, which leaves no conflict and no repeated slug: the runner keeps one split (the one with code committed, else the one already pushed), has the same kind of agent turn remove the other, and stops at once for a person when both splits have code.

`git rebase` moves a submodule's gitlink but never its checkout, so once the rebase is through the runner checks out the new pin in each submodule that was following the old one: checked out, clean (no untracked files either), sitting exactly on the old pin, with the new pin descending from it — and then, by the same rules, that submodule's own submodules. Any other submodule checkout is left where it is, with one log line — it may be there on purpose. The runner does not rebuild anything the host builds from a submodule.

A project that declares [`sync-verify-command:`](#project-rules) has it run last, once the submodules have followed, whenever the rebase replayed code onto new upstream code. A failure gets one bounded agent turn, given the command's output and both ranges and told to fix the break without reverting either side; the runner then reruns the command itself and commits the turn's changes as their own commit. A turn that touches a submodule, or a command that still fails, resets the branch to the commit recorded before the rebase, removes the files the turn created, and puts the submodule checkouts just moved back on their old pins.

A resolve failure — conflict, ticket edit, duplicate slug, split or verify — counts toward a small budget (a few tickets' worth) before the runner gives up: it writes `tickets/.sync-blocked` (what was tried, what conflicted, why) and stops before the next ticket, the same way a `.stop` file does — except this is a failure, so the process exits non-zero rather than concluding cleanly. **Nobody deletes that file by hand.** Restarting tess retries the same sync before picking up any ticket; success clears the file, a recurring conflict updates it and exits the same way again. See [docs/DESIGN.md § Per-Ticket Sync](docs/DESIGN.md#per-ticket-sync) for the full design and the reasoning behind it.

## Pre-existing Test Failure Triage

If the agent working a ticket runs tests and one fails in a way that is plainly unrelated to its own changes — broken at HEAD before its edits, in code it never touched — it writes `tickets/.pre-existing-error.md` summarising what it ran and what failed, then finishes its own ticket normally. The workflow rule for this lives in `agent-rules/tickets.md` (§ *Pre-existing test failures*).

After each ticket commits (and again once the run is wrapping up), the runner checks for that file. Policy is **fix the root cause as early as possible — never work around, skip, or defer it**. If the report is present, it dispatches a triage agent — same adapter, focused prompt — instructed to either:

- reproduce the failure, fix the root cause in place, and let the runner commit; or
- file a prioritized ticket into `tickets/fix/` (the top-priority processing stage) so the normal fix→implement→review pipeline resolves the root cause on its next iteration, ahead of feature work; or
- only when the cause is genuinely upstream, file into `tickets/blocked/` naming the external dependency.

Triage never routes a reproducible failure to `backlog/` and never resolves one with `it.skip`, a deleted test, or a loosened assertion. To keep the same failure from being re-triaged from cold by every subsequent ticket, triage records it in `tickets/.pre-existing-known.md`. Each entry is one line: a backticked test signature, then free prose, then a tail that must be the last thing on the line — ``- `<signature>` — <prose> → <slug> | <state> | <YYYY-MM-DD>`` (the arrow may be `→` or `->`). `<state>` is `in-flight` (a `fix/` ticket is live), `blocked` (a `blocked/` ticket is), or `one-off` (investigated and resolved with no ticket filed — a deliberate permanent record, whose slug position reads `no tracking ticket`). Before dispatching, the runner consults the ledger and short-circuits when an `in-flight`/`blocked` entry's signature appears in the report; `one-off` entries suppress nothing. The prose carries its weight: a signature is usually a file path, one file can hold two unrelated failures, and the match is on the signature alone — so the entry should say which tests, which error text, and how to confirm it is this failure rather than a new one at the same path. A suppressed report is written to `tickets/.logs/pre-existing-error.suppressed.<ts>.log` before it is deleted, so a wrong match is recoverable.

The runner deletes the report afterwards and commits any resulting changes as `tess: triage pre-existing test failure`. Triage respects `--token-budget` and `--no-commit`. The `.pre-existing-error.md` file is gitignored.

**Ledger reconciliation.** The ledger is committed (not gitignored) so it persists across runs and agents — which means it also needs sweeping, or it accumulates entries for failures long since fixed and starts suppressing re-triage of *genuine regressions* that reuse the same test path. Triage removes an entry only when it personally re-runs the test and finds it gone, or lands a fix in place; the common case — a failure that flows `fix → implement → review → complete` through the normal pipeline — leaves its entry orphaned, since nothing re-reads the ledger when the tracking ticket lands. So at the start of every run (alongside the completed-ticket sweep, and gated by the same `--no-prune-completed` / `--dry-run` flags), the runner reconciles the ledger against live ticket state and commits the change as `tess: prune <n> resolved known-failure ledger entr(y/ies)`. An entry is dropped only when both halves hold: its state is `in-flight` or `blocked`, **and** its slug resolves on the board to `complete/` — including via `.pruned-tickets.jsonl`, so a completed-then-swept tracker still prunes. Everything else is kept: entries still live in `fix`/`plan`/`implement`/`review`/`blocked`/`backlog`, `one-off` records, and — reported on the console rather than acted on — entries whose slug resolves nowhere. Absence is not evidence a fix landed; it is equally a typo, a rename, or a tracker on another repository's board, and none of those should delete accumulated triage detail. Pruning is safe-conservative — it removes only the *suppression*, never re-detection: if a failure is in fact still broken after its tracker completed, the next ticket that trips it reproduces it at HEAD, re-files, and re-adds the entry. A ledger with entry-shaped lines that parse to nothing is reported too: that state reads as "empty" everywhere, and went unnoticed for a year of entries once already.

## Design Philosophy

- **Snapshot-based** — Ticket list captured once per run; newly created tickets wait for the next run
- **Agent-owned transitions** — The agent creates and deletes ticket files; the runner handles commits
- **Commit per ticket** — Clean git history for human review between runs
- **Sequence-driven** — Tickets processed lowest-sequence-first within each stage (optional prefix; unnumbered tickets trail numbered ones; a same-sequence tie goes to the ticket that has waited longest in the stage)
- **Prereq-aware** — `prereq:` edges topologically sort tickets within a stage and gate them across stages by pipeline rank; an edge outranks a sequence number that contradicts it, and a cycle fails fast
- **Non-interactive** — Batch processing with human review between runs

## Ticket Format Migration

`tickets/.version` records the ticket format. Legacy format v1 used numeric prefixes to encode *priority* (higher = sooner) and a `dependencies:` header; the current format v2 uses *sequence* (lower = sooner) with a `prereq:` header and slug-only references.

The runner auto-migrates on first invocation against a v1 project: it inverts numbering (preserving execution order), renames `dependencies:` to `prereq:`, strips sequence prefixes from inter-ticket references, and commits the migration as its own commit. The migration is source-controlled — inspect the diff and revert if needed.

To run the migration explicitly (with a dry-run preview):

```bash
node tess/scripts/migrate.mjs --dry-run
node tess/scripts/migrate.mjs
```

## Web Dashboard

Tess includes a web dashboard for browsing the ticket pipeline, viewing tickets by stage, and reading ticket details.

### Running the Dashboard

```bash
cd tess/ui
npm install
npm run dev
```

The dashboard starts on `http://localhost:3004` by default.

### Decisions

The **Decisions** page is where the blocked inbox is answered: one card per ticket, built from its brief, sorted into lanes, with keyboard shortcuts for working through them (see [Decisions](#decisions-the-blocked-inbox)). It is the dashboard's one page that writes: each answer changes one ticket's header, moves it to the stage the answer names, and commits that one ticket as the checkout's git user. Set `TESS_UI_NO_COMMIT=1` to have it write and move the file and leave the commit to you — the runner will then salvage the change under its own subject the next time it starts a ticket.

### Cross-Linking

If a sibling system is detected (e.g., `teamos/` exists at the project root), the dashboard shows a link in the navigation bar. Both teamos and tess auto-detect each other and display reciprocal links. Override the project root with the `TESS_PROJECT_ROOT` environment variable:

```bash
TESS_PROJECT_ROOT=/path/to/project npm run dev
```

## Further Reading

- [docs/](docs/) — Design principles, installation architecture, and development status
