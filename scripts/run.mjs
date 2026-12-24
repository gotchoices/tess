#!/usr/bin/env node
/**
 * Ticket Runner — processes outstanding tickets through the pipeline stages
 * by invoking an agentic CLI tool for each one.
 *
 * Version: 2.0.0
 *
 * Key design choices:
 *   - The default `live` strategy re-discovers the ticket board after every
 *     transition, so tickets the agent creates mid-run are picked up and
 *     re-prioritized in the same run.  The `batch` and `chase` strategies instead
 *     snapshot the ticket list once at startup — tickets created during the run
 *     are NOT picked up until the next invocation, so each snapshotted ticket
 *     advances exactly one stage per run.  Either way the snapshot built below is
 *     used for the startup cycle check, the dry-run listing, the banner, and
 *     resume-note placement; `live` owns discovery from there on.
 *   - The agent owns the stage transition: it creates next-stage file(s) and
 *     deletes the source ticket file.  The runner commits after the agent completes.
 *     This keeps commits out of interactive agent sessions while ensuring clean
 *     commit-per-ticket history when running the pipeline.
 *   - Agent logs are captured in tickets/.logs/ (git-ignored), one per ticket per stage.
 *   - Numeric filename prefix encodes *sequence* (lower runs sooner); the prefix is
 *     optional — unnumbered tickets follow after all numbered ones in a stage.
 *   - Tickets may declare `prereq: <slug>, <slug>` in the header.  Prereqs must
 *     land (advance stage) before dependents; the runner topologically sorts the
 *     snapshot and errors on cycles or sequence-number violations.
 *   - If `tickets/.version` is missing or older than the current format, the runner
 *     auto-migrates legacy v1 tickets and commits the migration.
 *
 * This file is the orchestrator: it parses args, builds the snapshot, then hands
 * off to a strategy in lib/strategies/ that decides traversal order.  All other
 * concerns (discovery, agent invocation, logging, git, state) live in lib/.
 *
 * Usage:
 *   node tess/scripts/run.mjs [options]
 *
 * See `--help` for full options.
 */

import { mkdir } from 'node:fs/promises';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

import { discoverTickets, formatSeq, indexAllTickets, prereqNotes, resolvePrereqs, firstUnsatisfied, boardLocation, findTransitiveBlocker, inShard, inOnly, shardGuard, KNOWN_STAGES } from './lib/tickets.mjs';
import { checkBoard, readBoardContext, ticketProblems } from './lib/board-check.mjs';
import { sequenceConflicts, topoSortAndCheck } from './lib/topo.mjs';
import { readAndClearInProgress, readInProgress, addResumeNote } from './lib/state.mjs';
import { ensureLogsDir, pruneOldLogs } from './lib/logging.mjs';
import { watchCodeVersion } from './lib/code-version.mjs';
import { getTessVersion, runMigrationIfNeeded, reconcileWorkingTree } from './lib/git.mjs';
import { parseArgs, formatStageSummary } from './lib/cli.mjs';
import { strategies } from './lib/strategies/index.mjs';
import { handlePreExistingError, pruneKnownFailures } from './lib/pre-existing-error.mjs';
import { pruneCompletedTickets } from './lib/prune-completed.mjs';
import { sweepSyncBlocked } from './lib/sync.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const TESS_ROOT = join(__dirname, '..');

/** Exit code for an unresolved `tickets/.sync-blocked` — distinct from 75 (RUNNER_RESTART_EXIT_CODE,
 *  "restart me on new code", which this is not) so a supervisor's restart loop actually ends. */
const SYNC_BLOCKED_EXIT_CODE = 3;

async function main() {
	const opts = parseArgs(process.argv.slice(2));

	const repoRoot = process.cwd();
	const ticketsDir = join(repoRoot, 'tickets');

	// ── Shard guard ──
	// A board declaring `runner-shards: N` is shared by N runners on separate clones, and the
	// `--shard k/N` split is all that keeps them off each other's tickets.  A start that would
	// leave the split is refused here, ahead of the reconcile, migration and prune steps below,
	// because each of those can commit and a refused start must leave history as it found it.
	// The board context read here is the board check's too: none of those steps touch
	// `releases.md` or `tickets/rules/`.
	const boardContext = await readBoardContext(ticketsDir);
	const guard = shardGuard({ runnerShards: boardContext.runnerShards, shard: opts.shard, only: opts.only, wholeBoard: opts.wholeBoard, dryRun: opts.dryRun });
	for (const warning of guard.warnings) console.warn(`[runner] warning: ${warning}`);
	if (guard.refuse) {
		console.error(`\n[runner] Refusing to start: ${guard.refuse}`);
		process.exit(2);
	}

	// ── Clean-tree invariant ──
	// Every commit the runner makes stages the whole tree, so anything already dirty when a
	// ticket starts gets captured by whichever ticket finishes next, under that ticket's name.
	// Reconcile first and the sweep has nothing foreign left to pick up.  This must stay ahead
	// of the migration and prune steps below: both make their own commits and would otherwise
	// absorb the residue before anyone looked at it.  Ownership comes from the `.in-progress`
	// marker, read non-destructively — `readAndClearInProgress` still owns clearing it, after
	// the `--dry-run` early return.
	const interrupted = await readInProgress(ticketsDir);
	const reconciled = reconcileWorkingTree(repoRoot, {
		owner: interrupted ? { stage: interrupted.stage, slug: interrupted.slug } : null,
		mode: opts.dirtyTree,
		noCommit: opts.noCommit,
		dryRun: opts.dryRun,
		label: 'this run',
	});
	if (reconciled.action === 'abort') process.exit(1);

	const tessVersion = getTessVersion(TESS_ROOT);
	const logsDir = await ensureLogsDir(ticketsDir);

	// ── Sync-blocked sweep ──
	// A prior run that spent its whole per-ticket-sync failure budget (lib/sync.mjs) left
	// `tickets/.sync-blocked` and exited.  Nobody deletes that file by hand — restarting tess IS
	// the retry, so try the sync again, right here, before picking any ticket.  Succeeds → the
	// file is gone and startup continues as normal.  Still conflicts → the file is updated (not
	// replaced — `firstBlockedAt` survives) and this process exits the same way the first one did.
	// Comes after the clean-tree invariant above (a sync needs a clean tree to rebase) and before
	// migration/prune (neither should run against a tree this process is about to give up on).
	if (!opts.dryRun) {
		const sweepCtx = { repoRoot, ticketsDir, opts, tessVersion, logsDir };
		const swept = await sweepSyncBlocked(sweepCtx);
		if (swept.blocked) {
			console.error(`\n[runner] tickets/.sync-blocked still conflicts after a retry (attempt ${swept.record?.attempts ?? '?'}) — not picking up any ticket.`);
			console.error(`[runner] Reason: ${swept.record?.reason ?? 'unknown'}`);
			console.error('[runner] Inspect and resolve by hand, or re-run tess once the upstream branch has moved.');
			process.exit(SYNC_BLOCKED_EXIT_CODE);
		}
	}

	// Auto-migrate legacy format before snapshotting tickets.
	await runMigrationIfNeeded(ticketsDir, repoRoot, { noCommit: opts.noCommit, dryRun: opts.dryRun });

	// Sweep stale completed tickets (default: older than 30 days by git landing date).
	if (opts.pruneCompleted) {
		const pruned = await pruneCompletedTickets(ticketsDir, repoRoot, {
			maxAgeDays: opts.pruneCompletedDays,
			dryRun: opts.dryRun,
			noCommit: opts.noCommit,
		});
		if (pruned.removed > 0) {
			const verb = opts.dryRun ? 'Would prune' : 'Pruned';
			console.log(`\n  ${verb} ${pruned.removed} completed ticket(s) older than ${opts.pruneCompletedDays} days.`);
		}

		// Reconcile the known-failure ledger: drop entries whose tracking ticket has
		// landed in complete/, so a later regression of the same test isn't wrongly
		// suppressed and the ledger doesn't grow unbounded. Entries whose slug
		// resolves nowhere are kept and warned about, not dropped.
		const staleKnown = await pruneKnownFailures(ticketsDir, repoRoot, {
			dryRun: opts.dryRun,
			noCommit: opts.noCommit,
		});
		if (staleKnown.removed > 0) {
			const verb = opts.dryRun ? 'Would prune' : 'Pruned';
			console.log(`\n  ${verb} ${staleKnown.removed} resolved known-failure ledger entr${staleKnown.removed === 1 ? 'y' : 'ies'}.`);
		}
	}

	// ── Board check ──
	// A board that contradicts its own release list — a backlog folder for an unlisted code, a
	// folder named after the current release, a slug filed twice — is not safe to rank.  Like a
	// prereq cycle, it stops the run before any agent does anything, dry-run included.  The
	// prereq index built here is reused by --skip-blocked below.
	const indexWithPrereqs = await indexAllTickets(ticketsDir, { withPrereqs: true });
	const board = await checkBoard(ticketsDir, boardContext, indexWithPrereqs);
	for (const warning of board.warnings) console.warn(`[runner] warning: ${warning}`);
	if (board.errors.length > 0) {
		console.error(`\n[runner] The ticket board is inconsistent; fix ${board.errors.length === 1 ? 'this' : 'these'} before running:`);
		for (const error of board.errors) console.error(`  - ${error}`);
		process.exit(1);
	}

	// ── Build the snapshot ──
	// Discover each requested stage, then topologically sort within the stage so
	// prereqs run before dependents.  Across stages we preserve the order declared
	// via --stages.
	const allTickets = [];
	for (const { stage, maxSequence } of opts.stages) {
		const tickets = await discoverTickets(ticketsDir, stage, maxSequence);
		allTickets.push(...tickets);
	}

	if (allTickets.length === 0) {
		console.log(`No tickets found in stages: ${formatStageSummary(opts.stages)}`);
		return;
	}

	const byStage = new Map();
	for (const t of allTickets) {
		if (!byStage.has(t.stage)) byStage.set(t.stage, []);
		byStage.get(t.stage).push(t);
	}
	const ordered = [];
	for (const { stage } of opts.stages) {
		const bucket = byStage.get(stage);
		if (!bucket) continue;
		try {
			ordered.push(...topoSortAndCheck(bucket));
		} catch (err) {
			console.error(`\n[runner] ${err.message}`);
			process.exit(1);
		}
		// A warning: tickets get renumbered while runners are up, and a runner that restarts itself must come back.
		for (const { prereq, dependent } of sequenceConflicts(bucket)) {
			console.warn(`[runner] warning: "${prereq.file}" is a prereq of "${dependent.file}" and has the later number. It runs first, at its own number, and "${dependent.file}" waits for it; re-number one if that is too late.`);
		}
	}
	allTickets.length = 0;
	allTickets.push(...ordered);

	// --skip-blocked: pre-filter the snapshot by walking each ticket's prereq
	// chain across the cross-stage index.  Anything reaching a slug parked in
	// blocked/ is dropped before the run starts (vs the runtime gate, which
	// only defers tickets whose direct prereq is behind).
	if (opts.skipBlocked) {
		const kept = [];
		const skipped = [];
		for (const t of allTickets) {
			const blocker = findTransitiveBlocker(t, indexWithPrereqs);
			if (blocker) skipped.push({ ticket: t, blocker });
			else kept.push(t);
		}
		if (skipped.length > 0) {
			console.log(`\nSkipping ${skipped.length} ticket(s) transitively blocked:`);
			for (const { ticket, blocker } of skipped) {
				console.log(`  [${ticket.stage.padEnd(9)}] ${ticket.file}  → blocked via "${blocker.slug}"`);
			}
		}
		allTickets.length = 0;
		allTickets.push(...kept);
	}

	// --only: keep just the explicitly named tickets (live re-applies it per pick).
	// A name that never matches is very likely a typo or the wrong --stages, not
	// silent — say so rather than let the runner quietly no-op.
	if (opts.only) {
		const mine = allTickets.filter(t => inOnly(t.slug, opts.only));
		const found = new Set(mine.map(t => t.slug));
		for (const slug of opts.only) {
			if (!found.has(slug)) {
				console.warn(`[runner] warning: --only named "${slug}" but it is not in ${formatStageSummary(opts.stages)} right now.`);
			}
		}
		allTickets.length = 0;
		allTickets.push(...mine);
	}

	// --shard: keep only this runner's share of the board (live re-applies it per pick).
	if (opts.shard) {
		const mine = allTickets.filter(t => inShard(t.slug, opts.shard));
		allTickets.length = 0;
		allTickets.push(...mine);
	}

	const totalFound = allTickets.length;
	if (opts.maxTickets < totalFound) allTickets.splice(opts.maxTickets);

	if (opts.dryRun) {
		console.log(`\ntess (${tessVersion})`);
		console.log(`Pending tickets in: ${formatStageSummary(opts.stages)}`);
		console.log(`Strategy: ${opts.strategy}\n`);
		// Snapshot-time runnability and cross-stage prereq checks, for visibility
		// only — the actual gates run in runOneStage against the live filesystem.
		// The startup index and board context still describe this board: a
		// dry-run changes nothing in between.
		for (const t of allTickets) {
			const resolutions = resolvePrereqs(t, indexWithPrereqs);
			const unsat = firstUnsatisfied(resolutions);
			const note = unsat ? `  ⚠ deferred: prereq "${unsat.slug}" in ${boardLocation(unsat.stage, unsat.folder)}` : '';
			console.log(`  [${t.stage.padEnd(9)}] seq ${formatSeq(t.sequence).padStart(4)}  ${t.file}${note}`);
			const details = [
				...ticketProblems(t, boardContext).map(problem => `⚠ not runnable: ${problem}`),
				...prereqNotes(resolutions),
			];
			for (const line of details) console.log(`${' '.repeat(24)}${line}`);
		}
		const limitNote = totalFound > allTickets.length ? ` (limited to ${allTickets.length} of ${totalFound})` : '';
		console.log(`\n${allTickets.length} ticket(s) would be processed${limitNote}.`);
		return;
	}

	// ── Resume handling: if a prior run was interrupted, the in-progress marker
	// names the ticket that was being processed.  If it's still in this snapshot,
	// prepend a resume note so the agent picks up where it left off, and hoist
	// the ticket to the front of the queue so the resumed work runs first
	// regardless of its stage. ──
	const priorRun = await readAndClearInProgress(ticketsDir);
	if (priorRun) {
		console.log(`\n  Prior incomplete run detected: ${priorRun.file} (${priorRun.stage})`);
		console.log(`    Started: ${priorRun.startedAt}  |  Log: ${priorRun.logFile}`);
		const matchIdx = allTickets.findIndex(t => t.file === priorRun.file && t.stage === priorRun.stage);
		if (matchIdx !== -1) {
			const match = allTickets[matchIdx];
			try {
				await addResumeNote(match.path, priorRun);
				console.log(`    Added resume note to ${match.file}`);
			} catch (err) {
				console.warn(`    Failed to add resume note: ${err.message}`);
			}
			if (matchIdx > 0) {
				allTickets.splice(matchIdx, 1);
				allTickets.unshift(match);
				console.log(`    Hoisted to front of queue — resumed ticket runs first.`);
			}
		} else {
			console.log(`    Ticket no longer in batch — skipping resume note.`);
		}
	}

	const limitNote = totalFound > allTickets.length ? `, limited to ${allTickets.length}` : '';
	const banner = [
		`${'═'.repeat(72)}`,
		`  tess (${tessVersion})`,
		`  Snapshotted ${totalFound} ticket(s)${limitNote}.`,
		`  Strategy: ${opts.strategy}`,
		`${'═'.repeat(72)}`,
	].join('\n');
	console.log(banner);

	const pruned = await pruneOldLogs(logsDir, priorRun?.logFile);
	if (pruned.removedGroups > 0) {
		console.log(`  Pruned ${pruned.removedGroups} old log set(s) (${pruned.removedFiles} file(s)).`);
	}

	const strategy = strategies[opts.strategy];
	// One context object for the whole run: strategies pass it straight through to
	// `runOneStage`, which hangs per-run state on it (`lastRanTicket`,
	// `firstAgentErrorNoted`, `dirtyTreeHalt`), and the final triage sweep below reads
	// the same object rather than a second copy that would miss those flags.
	const runCtx = {
		snapshot: allTickets,
		ticketsDir,
		repoRoot,
		tessRoot: TESS_ROOT,
		tessVersion,
		logsDir,
		opts,
		// Set when a supervisor restarts us on RUNNER_RESTART_EXIT_CODE; runOneStage checks it.
		codeWatch: watchCodeVersion(TESS_ROOT),
	};
	let result;
	try {
		result = await strategy.run(runCtx);
	} finally {
		// Agents sometimes rmdir a stage folder after deleting its last ticket.
		// Re-create the standard set so the next run / human sees a stable layout.
		await Promise.all(
			KNOWN_STAGES.map(s => mkdir(join(ticketsDir, s), { recursive: true })),
		);
		// Per-ticket triage runs inside run-ticket.mjs catch the common case.
		// This final sweep catches reports left when the last ticket errored or
		// timed out — i.e. the runner is about to conclude with a report still
		// sitting in tickets/.  Not after a stage overrun: triage commits the whole tree, which
		// would land the overrun under the triage subject; the git-ignored report waits for the
		// next run instead.
		if (!runCtx.stageOverrun) await handlePreExistingError(runCtx);
	}

	// Tess's own code moved under us: exit for the supervisor to restart the run on it.
	if (runCtx.restartForCode) {
		process.exit(runCtx.codeWatch.exitCode);
	}

	// A mid-run dirty tree the runner could not salvage stops the strategy through the same
	// `stopped` outcome a `.stop` file uses, but it is a failure, not a requested halt — say so
	// and exit non-zero, so an unattended caller does not read it as a clean drain.
	if (runCtx.dirtyTreeHalt) {
		console.error('\nHalted: the working tree could not be salvaged mid-run; remaining tickets were not processed.');
		console.error('Inspect with `git status`, sort the tree out, then re-run.');
		process.exit(1);
	}

	// An agent left its ticket past the stage its prompt named; nothing was committed.  Exit
	// non-zero so a supervisor does not restart straight into a startup salvage, which would
	// commit the overrun without the ticket's own subject — the one the review stage greps for.
	if (runCtx.stageOverrun) {
		console.error(`\nHalted: ${runCtx.stageOverrun}`);
		console.error('Nothing was committed and remaining tickets were not processed; re-run once it is committed.');
		process.exit(1);
	}

	// A board-declared `gate-command:` (lib/gate-command.mjs) rejected a ticket's work even after
	// the retries `run-ticket.mjs` grants it; nothing was committed.  Same failure-not-halt
	// treatment as a stage overrun: exit non-zero so an unattended caller does not read this as a
	// clean drain.
	if (runCtx.gateCommandFailed) {
		const { command, ticket, attempts } = runCtx.gateCommandFailed;
		console.error(`\nHalted: gate-command "${command}" failed for ${ticket} after ${attempts} attempt(s).`);
		console.error('Nothing was committed and remaining tickets were not processed; re-run once it passes.');
		process.exit(1);
	}

	// A ticket landed and committed, but syncing it to the shared remote spent its whole
	// failure budget (lib/sync.mjs) — `tickets/.sync-blocked` is written.  Also a `stopped`
	// outcome, also a failure rather than a requested halt: exit non-zero, non-75 (that code
	// means "restart me on new code" to the supervisor wrapper, which this is not) so the
	// wrapper's loop actually ends rather than spin on the same conflict.
	if (runCtx.syncBlocked) {
		console.error(`\nHalted: sync to the shared remote is blocked after ${runCtx.syncBlocked.attempts} attempt(s); remaining tickets were not processed.`);
		console.error(`Reason: ${runCtx.syncBlocked.reason}`);
		console.error('See tickets/.sync-blocked. Restarting tess retries the sync before picking up any ticket.');
		process.exit(SYNC_BLOCKED_EXIT_CODE);
	}

	const errors = result?.errors ?? [];
	if (errors.length > 0) {
		console.error(`\nDone with ${errors.length} agent error(s):`);
		for (const e of errors) {
			console.error(`  - ${e.slug} (exit ${e.exitCode})`);
		}
		process.exit(errors[0].exitCode || 1);
	}

	console.log(`\nDone.`);
}

main().catch((err) => {
	console.error('Ticket runner failed:', err);
	process.exit(1);
});
