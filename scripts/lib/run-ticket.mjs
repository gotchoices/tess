/**
 * Per-ticket stage runner.
 *
 * Encapsulates one stage transition for one ticket: stop check, agent
 * invocation with idle-timeout retries, in-progress state, log file,
 * and commit.  All strategies share this helper; the only thing they
 * decide is which ticket to feed it next.
 *
 * Outcome kinds:
 *   - 'success'      : agent completed cleanly; ticket was advanced
 *   - 'timed-out'    : exhausted retries; resume note prepended; ticket
 *                      remains in its source stage
 *   - 'agent-error'  : agent exited non-zero (non-timeout); the strategy
 *                      decides whether to abort the run.  `exitCode` is set.
 *   - 'skipped'      : ticket file was already moved before we ran it
 *   - 'stopped'      : halt requested — a .stop file was detected (between tickets, or while
 *                      waiting for a usage limit to reset), the runner refused to
 *                      continue with a working tree it could not salvage, or (unlike those
 *                      two) work WAS performed and committed but syncing it to the shared
 *                      remote spent its whole failure budget (lib/sync.mjs); `ctx.syncBlocked`
 *                      is set when it's the latter.  Also when the agent succeeded but left the
 *                      ticket past the stage its prompt named: nothing is committed and
 *                      `ctx.stageOverrun` holds the diagnostic.  Also when the board declares a
 *                      `gate-command:` (lib/gate-command.mjs) and it exits non-zero: the ticket
 *                      is moved back to its source stage, a resume note is added, and the agent
 *                      is resumed (lib/gate-command.mjs `MAX_GATE_RETRIES`) before giving up; once
 *                      retries are exhausted, nothing is committed and `ctx.gateCommandFailed`
 *                      holds the diagnostic
 *   - 'deferred'     : a cross-stage prereq is still behind (parked in
 *                      blocked/, or deferred to a later release); the strategy
 *                      adds the slug to its run-local deferred set so
 *                      dependents cascade
 *   - 'invalid'      : the ticket is not runnable — its header contradicts the
 *                      board (lib/board-check.mjs `ticketProblems`); `problems`
 *                      lists why.  No agent ran and nothing was committed; the
 *                      strategy treats it like 'deferred' (live: excludes it)
 */

import { writeFile, access } from 'node:fs/promises';
import { constants } from 'node:fs';
import { deferralReason, firstUnsatisfied, formatSeq, indexAllTickets, nextStageFor, prereqNotes, resolvePrereqs, restoreTicketPath, stageOverrunFor, transitionLabel } from './tickets.mjs';
import { readBoardContext, ticketProblems } from './board-check.mjs';
import { runAgent, MAX_TIMEOUT_RETRIES } from './process.mjs';
import { commitAll, commitTicket, reconcileWorkingTree } from './git.mjs';
import { writeInProgress, clearInProgress, addResumeNote, checkStop, stopAtLimit } from './state.mjs';
import { logPath } from './logging.mjs';
import { buildPrompt } from './prompt.mjs';
import { maybeRefreshIndex } from './refresh-index.mjs';
import { handlePreExistingError } from './pre-existing-error.mjs';
import { syncAfterTicket } from './sync.mjs';
import { runGateCommand, MAX_GATE_RETRIES } from './gate-command.mjs';

/**
 * Persist a resume note onto a ticket that did not complete cleanly, and
 * commit it so the next run picks up where this one left off.  `.in-progress`
 * is git-ignored, so the committed note — not the marker — is what carries
 * resume state across commits and checkouts.  Shared by the timed-out and
 * agent-error paths; both leave the ticket in its source stage.
 */
async function persistResumeNote(ticket, ctx, { startedAt, logFile, commitVerb }) {
	const { repoRoot, opts } = ctx;
	try {
		await access(ticket.path, constants.R_OK);
		await addResumeNote(ticket.path, { startedAt, agent: opts.agent, logFile });
		if (!opts.noCommit) {
			// Through commitAll, not a bare `git add -A` + `git commit` pair, so this sweep is
			// covered by the mass-deletion guard like every other commit the runner makes.
			commitAll(repoRoot, `tess: ${commitVerb} on ${ticket.slug} — added resume note`, { context: ticket.slug });
		}
	} catch { /* ticket file may have been moved */ }
}

export async function runOneStage(ticket, ctx, { label }) {
	const { ticketsDir, repoRoot, tessRoot, tessVersion, logsDir, opts } = ctx;

	if (ctx.stoppedAtLimit || await checkStop(ticketsDir)) {
		console.log('\n⏹  Stop file detected — halting before next ticket.');
		return { kind: 'stopped' };
	}

	// Tess's code moved since this run started (a pin bump or checkout): stop before the next
	// ticket, same as a stop file, and let run.mjs exit for a restart onto the new code.
	const moved = ctx.codeWatch?.changed();
	if (moved) {
		console.log(`\n⟳  tess moved ${moved.from} → ${moved.to} — halting before next ticket to restart on it.`);
		ctx.restartForCode = true;
		return { kind: 'stopped' };
	}

	// Guard: a previous agent may have already moved this ticket.
	try {
		await access(ticket.path, constants.R_OK);
	} catch {
		console.log(`\n  ${label} Skipped (already moved): ${ticket.file}\n`);
		return { kind: 'skipped' };
	}

	// Runnability gate — the one place per-ticket board rules are enforced.  A ticket whose header
	// contradicts the board gets no agent and no commit, and stays where it is so its dependents
	// defer behind it.  Ahead of the index refresh and the prereq gate: neither matters for a ticket
	// that will not run, and the reason it cannot run is the more useful thing to print.
	// Read once and kept for the gate-command check below too, rather than re-read after the agent
	// runs — consistent with every other board rule here, which binds at the start of the stage.
	const boardContext = await readBoardContext(ticketsDir);
	const problems = ticketProblems(ticket, boardContext);
	if (problems.length > 0) {
		console.log(`\n  ${label} Not runnable ${ticket.stage}/${ticket.file}:`);
		for (const problem of problems) console.log(`    - ${problem}`);
		console.log('');
		return { kind: 'invalid', problems };
	}

	if (opts.refreshIndex) {
		await maybeRefreshIndex(repoRoot);
	}

	// Cross-stage prereq gate: if a prereq lives in an earlier-rank stage,
	// a peer-but-different stage, blocked/, or a later release's backlog
	// folder, defer this ticket.  Same-stage edges are handled by the per-stage
	// topo sort and pass through here.
	// Resolving also surfaces the prereqs the board alone cannot explain —
	// completed-then-pruned (satisfied, via tombstone) and unknown — which both
	// the log and the agent's prompt carry, so neither reads as missing work.
	const prereqStatus = ticket.prereqs.length > 0
		? resolvePrereqs(ticket, await indexAllTickets(ticketsDir))
		: [];
	const unsatisfied = firstUnsatisfied(prereqStatus);
	if (unsatisfied) {
		console.log(`\n  ${label} Deferred ${ticket.file}: ${deferralReason(unsatisfied)}.\n`);
		return { kind: 'deferred', prereq: unsatisfied.slug, prereqStage: unsatisfied.stage };
	}
	const notes = prereqNotes(prereqStatus);
	for (const note of notes) console.log(`  ${label} ${note}`);

	// Clean-tree invariant, mid-run arm.  Anything dirty right now belongs to the ticket the
	// runner ran *before* this one — the second-and-later agent-error path deliberately skips
	// persistResumeNote and so commits nothing, carrying its residue forward.  Salvage it under
	// the previous ticket's name before this agent adds edits of its own.
	//
	// Once per ticket, ahead of the retry loop: a retry's dirt is this ticket's own partial work,
	// already correctly attributed, and salvaging it here would split it into a separate commit
	// and defeat the resume-note mechanism.
	//
	// `abort` is a startup-only choice — aborting mid-run would leave the board half-processed —
	// so mid-run salvages unless the operator asked to ignore.
	const reconciled = reconcileWorkingTree(repoRoot, {
		owner: ctx.lastRanTicket ? { stage: ctx.lastRanTicket.stage, slug: ctx.lastRanTicket.slug } : null,
		mode: opts.dirtyTree === 'ignore' ? 'ignore' : 'salvage',
		noCommit: opts.noCommit,
		dryRun: opts.dryRun,
		label: `${ticket.stage}/${ticket.file}`,
	});
	if (reconciled.action === 'abort') {
		console.error('\n⏹  Working tree could not be salvaged — halting before next ticket.');
		// `stopped` is what every strategy already breaks on, but a `.stop` file is a *requested*
		// halt and this is a failure — flag it on the shared per-run ctx so run.mjs can exit
		// non-zero instead of concluding with a clean "Done."
		ctx.dirtyTreeHalt = true;
		return { kind: 'stopped' };
	}

	let attempt = 0;
	let lastResult = null;
	let lastLogFile = null;
	let lastStartedAt = null;
	let success = false;
	let gateAttempt = 0;

	// A retryable gate-command failure (below) `continue`s this loop with `attempt` reset to 0.
	// By then the ticket has been moved back to its source stage and carries a fresh resume note,
	// so the inner loop is a faithful fresh attempt, not a continuation of the rejected one.
	for (;;) {
		attempt = 0;
		success = false;

		while (attempt <= MAX_TIMEOUT_RETRIES) {
			// On retry, prepend a resume note pointing at the prior attempt's log so
			// the agent can read what it had been doing and resume rather than restart.
			if (attempt > 0) {
				try {
					await access(ticket.path, constants.R_OK);
				} catch {
					console.log(`  Ticket no longer present — not retrying.`);
					break;
				}
				try {
					await addResumeNote(ticket.path, {
						startedAt: lastStartedAt,
						agent: opts.agent,
						logFile: lastLogFile,
					});
					console.log(`\n  Retrying after timeout (attempt ${attempt + 1}/${MAX_TIMEOUT_RETRIES + 1}) — resume note added.`);
				} catch (err) {
					console.warn(`  Failed to add resume note: ${err.message}`);
				}
				if (await checkStop(ticketsDir)) {
					console.log('\n⏹  Stop file detected — halting before retry.');
					return { kind: 'stopped' };
				}
			}

			const currentLog = logPath(logsDir, ticket);
			const startedAt = new Date().toISOString();
			lastLogFile = currentLog;
			lastStartedAt = startedAt;

			const attemptLabel = attempt > 0 ? `  (retry ${attempt})` : '';
			const ticketBanner = [
				`${'─'.repeat(72)}`,
				`  ${label} ${ticket.file}${attemptLabel}`,
				`  Stage: ${transitionLabel(ticket)}  |  Sequence: ${formatSeq(ticket.sequence)}`,
				`  Log: ${currentLog}`,
				`${'─'.repeat(72)}`,
			].join('\n');
			console.log(ticketBanner);

			await writeFile(currentLog, [
				`Ticket: ${ticket.file}`,
				`Stage: ${transitionLabel(ticket)}`,
				`Sequence: ${formatSeq(ticket.sequence)}`,
				`Agent: ${opts.agent}`,
				`Tess: ${tessVersion}`,
				`Started: ${startedAt}`,
				`Attempt: ${attempt + 1}${attempt > 0 ? ' (retry after timeout)' : ''}`,
				'═'.repeat(72),
				'',
			].join('\n'));

			await writeInProgress(ticketsDir, ticket, currentLog, opts.agent);

			let prompt;
			try {
				prompt = await buildPrompt(ticket, tessRoot, repoRoot, notes);
			} catch (err) {
				if (err.code === 'ENOENT') {
					await clearInProgress(ticketsDir);
					console.log(`\n  ${label} Skipped (removed mid-processing): ${ticket.file}\n`);
					return { kind: 'skipped' };
				}
				throw err;
			}
			// From here on, an agent has touched the tree, so any dirt the *next* ticket finds is
			// most plausibly this ticket's.  Set before the call, not after: an agent that errors or
			// times out has still had the chance to edit files.
			// NOTE: if a human edits the tree between two tickets, that edit is credited to this
			// ticket instead.  Accepted: a loud, wrong-by-one attribution beats a silent sweep into
			// whichever ticket happens to finish next.
			ctx.lastRanTicket = ticket;

			lastResult = await runAgent(opts.agent, prompt, repoRoot, currentLog, {
				stage: ticket.stage,
				tokenBudget: opts.tokenBudget,
				difficulty: ticket.difficulty,
				stopRequested: stopAtLimit(ctx),
			});

			// `.in-progress` stays: the next run reads it to credit the partial edits to this ticket
			// and to add its resume note.
			if (lastResult.stoppedAtLimit) return { kind: 'stopped' };

			if (lastResult.exitCode === 0) {
				success = true;
				break;
			}

			if (lastResult.timedOut && attempt < MAX_TIMEOUT_RETRIES) {
				console.error(`\n  Ticket timed out — will retry with resume note.`);
				attempt++;
				continue;
			}

			break;
		}

		if (!success) break;

		await clearInProgress(ticketsDir);
		// Halt rather than commit: `commitTicket` names the commit from the pre-run ticket, so a
		// skipped stage would land looking like an ordinary advance.  The tree stays as the agent
		// left it for a human — committing the overrun, or moving the ticket back, is their call.
		const overrun = await stageOverrunFor(ticket, ticketsDir);
		if (overrun) {
			console.error(`\n⏹  ${overrun}\n   Halting before commit — nothing was committed.`);
			ctx.stageOverrun = overrun;
			return { kind: 'stopped' };
		}
		// The board's own post-agent, pre-commit hook (lib/project-rules.mjs `gate-command:`).
		// Gated on `!opts.noCommit` like the commit itself: with nothing about to be committed
		// there is nothing for the hook to gate. The transition rides in the environment so a
		// project that only wants a heavy check at one stage can no-op at the others — tess has
		// no notion of which stage deserves which check.
		if (!opts.noCommit && boardContext.gateCommand) {
			const gate = runGateCommand(boardContext.gateCommand.command, {
				cwd: repoRoot,
				env: {
					...process.env,
					TESS_TICKET_SLUG: ticket.slug,
					TESS_TICKET_FROM_STAGE: ticket.stage,
					TESS_TICKET_TO_STAGE: nextStageFor(ticket),
				},
			});
			if (!gate.ok) {
				// Resume rather than halt outright, up to MAX_GATE_RETRIES: the agent's work is
				// otherwise done, and most gate failures (a lint error, a broken test) are things
				// the same agent can fix given the command's own output.  Move the ticket back to
				// its source stage first — the agent moved it on the way out, uncommitted, and a
				// retry must see the same stage its prompt will describe.
				let retryPrepared = false;
				let prepFailure = null;
				if (gateAttempt < MAX_GATE_RETRIES) {
					console.error(`\n  gate-command "${boardContext.gateCommand.command}" failed for ${ticket.slug} (${transitionLabel(ticket)}) — resuming the agent to fix it (attempt ${gateAttempt + 2}/${MAX_GATE_RETRIES + 1}).`);
					if (gate.output) console.error(gate.output);
					try {
						await restoreTicketPath(ticketsDir, ticket);
						// restoreTicketPath can't relocate a ticket the agent renamed, split, or
						// removed as part of the same work that failed the gate — slug continuity
						// isn't guaranteed (AGENTS.md's ticket workflow allows all three). Confirm
						// the ticket actually landed back at `ticket.path` before trusting the
						// retry, rather than discard the signal and resume an agent against a
						// ticket it can no longer find — which previously surfaced as a plain
						// 'skipped' outcome on the next loop, silently dropping the gate failure.
						await access(ticket.path, constants.R_OK);
						await addResumeNote(ticket.path, {
							startedAt: lastStartedAt,
							agent: opts.agent,
							logFile: lastLogFile,
							reason: 'gate-failed',
							gateCommand: boardContext.gateCommand.command,
							gateOutput: gate.output,
						});
						retryPrepared = true;
						gateAttempt++;
					} catch (err) {
						prepFailure = err.message;
						console.warn(`  Failed to prepare gate-command retry: ${err.message}`);
					}
				}
				if (retryPrepared) {
					if (await checkStop(ticketsDir)) {
						console.log('\n⏹  Stop file detected — halting before retry.');
						return { kind: 'stopped' };
					}
					continue;
				}
				const halted = prepFailure
					? `could not prepare a retry for ${ticket.slug} (${transitionLabel(ticket)}) after its gate-command failed: ${prepFailure}.  The ticket likely no longer sits at its pre-run path (renamed, split, or moved by the agent).`
					: `gate-command "${boardContext.gateCommand.command}" failed for ${ticket.slug} (${transitionLabel(ticket)}) after ${gateAttempt + 1} attempt(s).`;
				console.error(`\n⏹  ${halted}\n   Halting before commit — nothing was committed.`);
				if (gate.output) console.error(gate.output);
				ctx.gateCommandFailed = { command: boardContext.gateCommand.command, ticket: ticket.slug, output: gate.output, attempts: gateAttempt + 1 };
				return { kind: 'stopped' };
			}
		}
		if (!opts.noCommit && commitTicket(ticket, repoRoot)) {
			console.log(`  Committed.`);
			// Land this ticket's commit on the shared remote now, rather than let drift accumulate
			// across many tickets — see lib/sync.mjs. A sync that spends the whole failure budget
			// (a conflict the resolve agent could not clear, or a push that kept losing its race)
			// is a `stopped` outcome like a `.stop` file or an unsalvageable dirty tree: the local
			// commit stays, nothing is pushed, and the run ends for a human (or a restart, which
			// retries via `sweepSyncBlocked`) to look at — never force-pushed, never silently
			// dropped.
			const sync = await syncAfterTicket(ctx, { ticket });
			if (sync.outcome === 'blocked') {
				console.error(`\n⏹  Sync to the shared remote is blocked — halting before next ticket. See tickets/.sync-blocked.`);
				ctx.syncBlocked = sync.record;
				return { kind: 'stopped' };
			}
		}
		await handlePreExistingError(ctx);
		console.log(`\n  ${label} Complete: ${ticket.file}\n`);
		return { kind: 'success', budgetTriggered: !!lastResult?.budgetTriggered };
	}

	if (lastResult?.timedOut) {
		// All timeout retries exhausted. Annotate the ticket with a resume note
		// pointing at the latest log so the next run picks up where this one
		// left off, then return so the strategy can decide what to do next
		// (batch continues; chase ends the chain).
		await persistResumeNote(ticket, ctx, { startedAt: lastStartedAt, logFile: lastLogFile, commitVerb: 'timed out' });
		await clearInProgress(ticketsDir);
		console.error(`\n  ${label} Timed out ${attempt + 1} time(s) on: ${ticket.file}`);
		console.error(`    Latest log: ${lastLogFile}`);
		console.error(`    Resume note added — re-run tess to pick up where it left off.\n`);
		return { kind: 'timed-out' };
	}

	// Agent exited non-zero (non-timeout). Preserve a resume note for the FIRST
	// errored ticket of the run so the next run resumes its partial work. A
	// credit outage fails every remaining ticket, but only the first did any
	// real work, so later errors are left alone — annotating them would only add
	// noise (and, before this gate, each would overwrite `.in-progress`, leaving
	// the marker on the LAST ticket rather than the first). `ctx` is the same
	// object for every ticket in a run and is recreated per run, so the flag
	// scopes to "first error this run". The committed note — not the git-ignored
	// `.in-progress` marker — is what carries resume state forward, so we clear
	// the marker here as the success and timed-out paths do.
	if (!ctx.firstAgentErrorNoted) {
		ctx.firstAgentErrorNoted = true;
		await persistResumeNote(ticket, ctx, { startedAt: lastStartedAt, logFile: lastLogFile, commitVerb: 'agent error' });
	}
	await clearInProgress(ticketsDir);

	if (lastResult) {
		console.error(`\nAgent exited with code ${lastResult.exitCode} on ticket: ${ticket.file}`);
		console.error(`Log: ${lastLogFile}`);
		return { kind: 'agent-error', exitCode: lastResult.exitCode };
	}

	return { kind: 'agent-error', exitCode: 1 };
}
