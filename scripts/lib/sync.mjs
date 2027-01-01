/**
 * Per-ticket sync: after each ticket commits, rebase this checkout's unpushed commits onto its
 * upstream branch and push, so a runner checkout never drifts more than a ticket or two from the
 * shared remote. Design: team message "tess per-ticket sync: design Nate approved" (2026-10-30).
 *
 * Flow per attempt:
 *   1. Fetch the upstream remote/branch. Read from both sides' history what no conflict will show:
 *      ticket edits a stage ended without seeing (`unseenEdits`) and tickets split twice
 *      (`findSplitRaces`). Rebase onto the upstream.
 *   2. Clean rebase → push. A push rejected by a racing pusher retries fetch+rebase+push a
 *      bounded number of times (MAX_PUSH_RACE_RETRIES) rather than force-pushing. A push refused
 *      by a local pre-push hook is a verdict on the commits themselves, so it is not retried: it
 *      writes `.sync-blocked` at once, with git's output as the reason. Any other push failure
 *      (network, authentication, a server-side refusal) counts toward the failure budget below.
 *   3. In a conflicted rebase, the files of a ticket with an unseen edit go to the side that moved
 *      it (`settleEditConflicts`); step 4 places the edit. What is still in conflict goes to one
 *      bounded agent turn per conflicting commit (runResolveAgent): it resolves the files in
 *      place, verifies the repo's own build/tests, and stops — it never runs rebase/commit/push
 *      itself. The runner trusts the agent's verdict only as far as the git state it left behind:
 *      exit 0 AND no remaining conflict markers is "resolved"; anything else is
 *      `git rebase --abort`.
 *   4. Once the rebase itself reports success — whether or not any conflict round ran — the first
 *      gate places the unseen ticket edits (`gateUnseenEdits`): one git merged into a ticket still
 *      being worked stays there; any other is appended to the ticket's new file under a heading of
 *      its own; and when the ticket was finished, split or dropped, one bounded turn
 *      (runEditDecisionAgent) decides, checked against the board (`droppedEdits`).
 *      The next gate (`findDuplicateSlugs`, lib/tickets.mjs) re-reads the whole ticket board:
 *      a *clean, conflict-free* rebase can still replay an old add past a later delete with
 *      nothing to flag as a conflict, resurrecting a ticket file the other side had deleted. A
 *      duplicate found here gets its own bounded resolve turn (runDuplicateSlugResolveAgent); a
 *      resolve that succeeds is committed as its own commit (the agent never commits). A resolve
 *      that fails resets the working tree to its pre-rebase HEAD, exactly as a `rebase --abort`
 *      would, since there is no in-progress rebase left to abort by the time this gate runs.
 *      A third gate catches two checkouts that each split the same ticket into different
 *      successors: both delete the parent and add differently named files, so neither git nor the
 *      board re-read sees anything. It is detected from history *before* the rebase
 *      (`findSplitRaces`), since afterwards both sides' deletions look the same; the runner picks
 *      which split to keep (`chooseSplit`), and after the duplicate-slug gate one bounded turn
 *      (runSplitRaceResolveAgent) removes the other, verified against the board and committed the
 *      same way. Once all three pass, a submodule checkout that sat on the gitlink the rebase
 *      replaced is checked out at the new one (`followSubmodulePins`, lib/git.mjs): `git rebase`
 *      moves the gitlink and never the checkout. Last, a project that declares
 *      `sync-verify-command:` has it run when the rebase replayed code onto new upstream code
 *      (`gateSyncVerify`): a clean rebase can still break the build, when one side changed a shape
 *      the other side's new code uses. A failure gets one bounded resolve turn
 *      (buildSyncVerifyPrompt), the command is rerun, and the turn's changes are committed as
 *      their own commit; a failure that remains resets to the pre-rebase HEAD and puts the
 *      submodule checkouts just moved back on their old pins.
 *   5. A resolve that fails (conflict, ticket edit, duplicate-slug, split race or verify) leaves
 *      the local commit(s) in place, unpushed, and counts toward MAX_CONSECUTIVE_SYNC_FAILURES.
 *      Once that budget is spent, `.sync-blocked` is written and the caller (run-ticket.mjs)
 *      reports a `stopped` outcome so the run ends — a human (or a fresh restart, which
 *      re-attempts via `sweepSyncBlocked`) has to look at it. A split race where both splits
 *      already have code committed skips the budget: no rebase is attempted and `.sync-blocked` is
 *      written at once, since retrying cannot choose between two sides' code.
 *
 * Hard rules carried over from the design: never force-push; never resolve a conflict by taking
 * one side wholesale (see buildResolvePrompt); push only commits a verification step passed.
 *
 * Deliberately not built yet: resolving a pure ticket-stage-move conflict (both sides only moved
 * the same ticket file between stage folders) mechanically, without an agent turn. The design
 * message calls this a "probably" optimization, not a requirement, and the rename/delete shapes
 * such a conflict can take are varied enough that a first cut risks mis-resolving exactly the
 * case this feature exists to get right. Those conflicts go through the resolve agent for now.
 * An edit on one side against a move on the other is not that case: the move wins and the edit is
 * kept, so steps 3 and 4 settle it without choosing between two moves.
 */

import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { readFile, writeFile, unlink } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { runGateCommand } from './gate-command.mjs';
import { declaredSubmodulePaths, followSubmodulePins } from './git.mjs';
import { runAgent } from './process.mjs';
import { readProjectRules, syncVerifyCommandOf } from './project-rules.mjs';
import { stopAtLimit } from './state.mjs';
import { KNOWN_STAGES, boardLocation, byName, findDuplicateSlugs, indexAllTickets, parseSlug } from './tickets.mjs';

export const SYNC_BLOCKED_FILE = '.sync-blocked';

/** "a few tickets" (design message) before the runner gives up and stops for a human. */
export const MAX_CONSECUTIVE_SYNC_FAILURES = 3;

/** "retry a couple times" when a push loses a race to another pusher. */
export const MAX_PUSH_RACE_RETRIES = 2;

/** Past Node's 1 MB default the call throws, and `ls-files -s` over the tickets folder takes about 130 bytes per ticket (356 KB measured on a board of 2,700). */
const MAX_GIT_OUTPUT_BYTES = 64 * 1024 * 1024;

function runGit(cwd, args) {
	return execFileSync('git', args, { cwd, encoding: 'utf-8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: MAX_GIT_OUTPUT_BYTES });
}

/** Never throws. `{ ok, output }` — `output` is stdout+stderr either way, for logging/diagnosis. */
function tryGit(cwd, args) {
	try {
		return { ok: true, output: runGit(cwd, args) };
	} catch (err) {
		return { ok: false, output: `${err.stdout ?? ''}${err.stderr ?? ''}` || err.message };
	}
}

/** HEAD's upstream as `remote/branch`, or null when none is configured (sync is then a no-op). */
export function upstreamRef(cwd) {
	try {
		return runGit(cwd, ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}']).trim() || null;
	} catch {
		return null;
	}
}

/** Split an `@{u}`-shaped ref on its first `/` — a remote name never contains one. */
export function splitUpstream(upstream) {
	const slash = upstream.indexOf('/');
	return { remote: upstream.slice(0, slash), branch: upstream.slice(slash + 1) };
}

function isRebaseInProgress(cwd) {
	return existsSync(join(cwd, '.git', 'rebase-merge')) || existsSync(join(cwd, '.git', 'rebase-apply'));
}

/** Paths with unmerged (`U*`) index entries — empty once every conflict in the current rebase step is resolved and staged. */
export function conflictedFiles(cwd) {
	const out = tryGit(cwd, ['diff', '--name-only', '--diff-filter=U']);
	return out.ok ? out.output.split('\n').map(s => s.trim()).filter(Boolean) : [];
}

/** `["<short-sha> <subject>", ...]` for `range`, oldest first — what a conflict prompt shows for "our"/"their" commits. */
function commitSummaries(cwd, range) {
	const out = tryGit(cwd, ['log', '--reverse', '--format=%h %s', range]);
	return out.ok ? out.output.split('\n').map(s => s.trim()).filter(Boolean) : [];
}

/** `[hash, subject]` of a `<short-sha> <subject>` summary. */
function splitSummary(summary) {
	const space = summary.indexOf(' ');
	return [summary.slice(0, space), summary.slice(space + 1)];
}

function formatCommits(commits) {
	return commits.length === 0 ? '  (none)' : commits.map(c => `  - ${c}`).join('\n');
}

/** The tickets folder as a repo-relative git pathspec — `tickets` unless a project moved it. */
function ticketsPrefix(ctx) {
	return relative(ctx.repoRoot, ctx.ticketsDir).replaceAll('\\', '/');
}

/** `<stage>/<file>.md` or `backlog/<folder>/<file>.md` relative to the tickets folder, or null for anything else under it. */
function ticketPath(repoPath, prefix) {
	if (!repoPath.startsWith(`${prefix}/`) || !repoPath.endsWith('.md')) return null;
	const rel = repoPath.slice(prefix.length + 1);
	const parts = rel.split('/');
	if (parts.length === 2 && KNOWN_STAGES.includes(parts[0])) return rel;
	if (parts.length === 3 && parts[0] === 'backlog' && !parts[1].startsWith('.')) return rel;
	return null;
}

/**
 * Every commit in `range` that touches the tickets folder, oldest first, as
 * `{ summary: '<short-sha> <subject>', changes: [{ status: 'A'|'D'|'M', path }] }` with `path` a
 * `ticketPath`. `--no-renames` matters: with rename detection a stage move reads as one `R` line
 * and the delete `findSplitRaces` looks for disappears.
 * NOTE: the upstream's range can hold merge commits. The commits a merge brought in are listed
 * themselves (unless it kept nothing of their tickets), but the merge lists no files, so what it
 * changed on its own, by resolving a conflict say, is missed. If that ever hides a split or a
 * move, add a `--diff-merges=` mode.
 */
function ticketChanges(ctx, range) {
	const prefix = ticketsPrefix(ctx);
	const out = tryGit(ctx.repoRoot, ['-c', 'core.quotePath=false', 'log', '--reverse', '--no-renames', '--name-status', '--format=%x1e%h %s', range, '--', prefix]);
	if (!out.ok) return [];
	return out.output.split('\x1e').slice(1).map(chunk => {
		const [summary, ...lines] = chunk.split('\n');
		const changes = lines.flatMap(line => {
			const match = line.match(/^([ADM])\t(.+)$/);
			const path = match && ticketPath(match[2], prefix);
			return path ? [{ status: match[1], path }] : [];
		});
		return { summary: summary.trim(), changes };
	});
}

/** `<stage>/<slug>`, or `backlog/<folder>/<slug>`: a ticket's place on the board, whatever its number. */
const ticketLabel = rel => `${rel.slice(0, rel.lastIndexOf('/'))}/${parseSlug(rel)}`;

const isFinished = rel => rel.startsWith('complete/');

/**
 * What became of each ticket between two commits: a Map from `ticketLabel` to `{ before, after }`,
 * each `{ sha, path, rel }` (`sha` is the blob) or null. A renumbering in place is one entry with
 * both. It compares the two trees, so a merge commit between them hides nothing.
 */
function netTicketChanges(ctx, from, to) {
	const prefix = ticketsPrefix(ctx);
	const fields = runGit(ctx.repoRoot, ['diff-tree', '-r', '-z', '--no-renames', from, to, '--', prefix]).split('\0');
	const changes = new Map();
	for (let i = 0; i + 1 < fields.length; i += 2) {
		const [, , shaBefore, shaAfter, status] = fields[i].split(' ');
		const path = fields[i + 1];
		const rel = ticketPath(path, prefix);
		if (!rel) continue;
		const label = ticketLabel(rel);
		const entry = changes.get(label) ?? { before: null, after: null };
		if (status !== 'A') entry.before = { sha: shaBefore, path, rel };
		if (status !== 'D') entry.after = { sha: shaAfter, path, rel };
		changes.set(label, entry);
	}
	return changes;
}

const LANDED_STAGES = ['review', 'complete'];

/**
 * One side's split of `parentPath`: the successor slugs (`closure`) — what the commit(s) deleting
 * it added, then what any later commit deleting a successor added, so a split child that was
 * itself split carries its grandchildren — the commits that made or touched them, and whether
 * any successor was added under `review/` or `complete/` (`landed`: code was committed for it).
 */
function splitOf(side, parentPath) {
	const closure = new Set();
	const commits = [];
	const inClosure = change => closure.has(parseSlug(change.path));
	for (const { summary, changes } of side) {
		const deletesParent = changes.some(c => c.status === 'D' && c.path === parentPath);
		if (!deletesParent && !changes.some(inClosure)) continue;
		commits.push(summary);
		if (deletesParent || changes.some(c => c.status === 'D' && inClosure(c))) {
			for (const c of changes) if (c.status === 'A') closure.add(parseSlug(c.path));
		}
	}
	const landed = side.some(({ changes }) => changes.some(c => c.status === 'A' && LANDED_STAGES.includes(c.path.split('/')[0]) && inClosure(c)));
	return { closure, commits, landed };
}

/**
 * Ticket paths both sides deleted where each side wrote successors the other did not — two
 * checkouts splitting the same ticket differently (docs/DESIGN.md § Per-Ticket Sync). Comparing
 * successor sets, not just the shared deletion, keeps out the shapes that are not a race: the
 * same stage move on both sides (equal sets), one side's move that also filed a ticket (one set
 * contains the other), a prune on both (no successors), and a decline on one (none on that side).
 * Takes `ticketChanges` output for our range and theirs; returns
 * `[{ parentPath, ours: { closure, only, landed, commits }, theirs: { … } }]`, slug lists sorted.
 */
export function findSplitRaces(ourChanges, theirChanges) {
	const deletedBy = side => new Set(side.flatMap(({ changes }) => changes.filter(c => c.status === 'D').map(c => c.path)));
	const theirDeletes = deletedBy(theirChanges);
	const races = [];
	for (const parentPath of [...deletedBy(ourChanges)].filter(p => theirDeletes.has(p)).sort(byName)) {
		const ours = splitOf(ourChanges, parentPath);
		const theirs = splitOf(theirChanges, parentPath);
		const report = (side, other) => ({
			closure: [...side.closure].sort(byName),
			only: [...side.closure].filter(s => !other.closure.has(s)).sort(byName),
			landed: side.landed,
			commits: side.commits,
		});
		const race = { parentPath, ours: report(ours, theirs), theirs: report(theirs, ours) };
		if (race.ours.only.length > 0 && race.theirs.only.length > 0) races.push(race);
	}
	return races;
}

const KEPT_BECAUSE_LANDED = 'it has a ticket in `review/` or `complete/`, so code was committed for it, and the other split has none';
const KEPT_BECAUSE_PUSHED = 'neither split has code committed yet, and other checkouts can already see the one on the upstream and may have started working it, while this checkout\'s was never pushed';

/**
 * Which split of a raced ticket survives: `{ parentPath, keptSide, kept, discarded, why }`, or null
 * when both have landed work — removing either then means reverting code, which needs a person.
 * The runner decides rather than the resolve agent, so the outcome is predictable and checkable.
 */
function chooseSplit({ parentPath, ours, theirs }) {
	if (ours.landed && theirs.landed) return null;
	if (ours.landed) {
		// NOTE: keeping ours discards children already pushed, which a third checkout may be
		// working; when it syncs, its move of a discarded child lands as "deleted on one side,
		// advanced on the other", which findSplitRaces does not report, and shows up as a review/
		// ticket whose split was discarded. If that happens in practice, also report that shape
		// when the deleting commit is a `sync: discard duplicate split` commit.
		return { parentPath, keptSide: 'ours', kept: ours, discarded: theirs, why: KEPT_BECAUSE_LANDED };
	}
	return { parentPath, keptSide: 'theirs', kept: theirs, discarded: ours, why: theirs.landed ? KEPT_BECAUSE_LANDED : KEPT_BECAUSE_PUSHED };
}

/** The `.sync-blocked` reason for split races neither side can give up without reverting code. */
function bothLandedReason(ctx, races) {
	const prefix = ticketsPrefix(ctx);
	return [
		'not rebased: the same ticket was split differently on this checkout and on the upstream, and both splits have a ticket in review/ or complete/, so code was committed on both sides. A person has to keep one split and revert the other\'s code and tickets.',
		...races.flatMap(({ parentPath, ours, theirs }) => [
			`${prefix}/${parentPath}`,
			`  ours: ${ours.commits.join('; ')}`,
			`  theirs: ${theirs.commits.join('; ')}`,
		]),
	].join('\n');
}

/** Every index entry that is a ticket, unmerged stages included: `{ sha, stage, path, rel }`, `path` from the repo root and `rel` its `ticketPath`. */
function ticketIndex(ctx) {
	const prefix = ticketsPrefix(ctx);
	return runGit(ctx.repoRoot, ['ls-files', '-s', '-z', '--', prefix]).split('\0').flatMap(line => {
		const match = line.match(/^\d+ ([0-9a-f]+) ([0-3])\t(.+)$/);
		const rel = match && ticketPath(match[3], prefix);
		return rel ? [{ sha: match[1], stage: Number(match[2]), path: match[3], rel }] : [];
	});
}

/** `text` in a Markdown fence longer than any run of backticks inside it: tickets hold fenced blocks of their own. */
function fenced(text, language) {
	const longest = Math.max(0, ...(text.match(/`+/g) ?? []).map(run => run.length));
	const fence = '`'.repeat(Math.max(3, longest + 1));
	return [`${fence}${language}`, text, fence].join('\n');
}

/** What changed between two blobs, as `-`/`+` lines with a blank line between places. A diff, not only the added lines: an edit can also take a requirement out. */
function changedLines(repoRoot, from, to) {
	const diff = runGit(repoRoot, ['diff', '--no-ext-diff', '--no-color', '--text', '-U0', from, to]);
	const hunks = diff.split(/^@@ [^\n]*\n/m).slice(1); // `[^\n]`, not `.`: a CRLF file's hunk header can hold a `\r`
	return hunks.map(hunk => hunk.split('\n').filter(line => /^[-+]/.test(line)).join('\n')).join('\n\n');
}

/** The heading people already use when they move such an edit by hand. */
const CARRIED_EDIT_HEADING = '## Added while this stage was running, may not be built';

function carriedEditSection({ path, commits, diff }) {
	const source = commits.length > 0 ? `: ${commits.join('; ')}` : '';
	return [
		CARRIED_EDIT_HEADING,
		'',
		`Made to \`${path}\` while the text above was being written, so its author did not see it${source}. Check each point against the code. A changed header line has not been applied above.`,
		'',
		fenced(diff, 'diff'),
	].join('\n');
}

/** The blob at `path` in commit `rev`, or null when that commit has no such file. */
function blobAt(repoRoot, rev, path) {
	const out = tryGit(repoRoot, ['rev-parse', '--verify', '--quiet', `${rev}:${path}`]);
	return out.ok ? out.output.trim() : null;
}

/**
 * The ticket edits a stage ended without seeing, in both directions: one side (the mover) no longer
 * has the ticket in the folder it had at the merge base, and the other (the editor) still has it
 * there, with other text. Read from history before the rebase, so it does not matter what git then
 * makes of each: a conflict, a clean merge into the moved file, or two copies. Each is
 * - `slug`, and the editor's file as `path`, `rel` and `sha` (its blob);
 * - `mover`: its `tip` commit, and the index `stage` that holds its side during the rebase;
 * - `diff`: what the edit changed. Empty when there is nothing to place: only the number changed,
 *   or the mover's copy already had this very text when it was moved;
 * - `commits`: the editor's commits, as a ticket cites them;
 * - `deletedBy`: the mover's commits that moved the ticket on;
 * - `heirs`: the slugs that carry it on, its own and those of the tickets it was split into;
 * - `files`: the mover's `{ sha, path, rel }` for each of those;
 * - `conflicted`: set by `settleEditConflicts`.
 */
function unseenEdits(ctx, { mergeBase, ourTip, theirTip, ourChanges, theirChanges }) {
	const { repoRoot } = ctx;
	const prefix = ticketsPrefix(ctx);
	const slugsWith = (net, when) => new Set([...net.values()].flatMap(entry => (entry[when] ? [parseSlug(entry[when].rel)] : [])));
	const side = (tip, stage, changes, cite) => {
		const net = netTicketChanges(ctx, mergeBase, tip);
		return { tip, stage, changes, cite, net, had: slugsWith(net, 'before'), wrote: slugsWith(net, 'after') };
	};
	// A commit of ours is cited by its subject alone: the rebase is about to give it another hash.
	const ours = side(ourTip, 3, ourChanges, (hash, subject) => subject);
	const theirs = side(theirTip, 2, theirChanges, (hash, subject) => `\`${hash}\` ${subject}`);

	return [[ours, theirs], [theirs, ours]].flatMap(([mover, editor]) => [...mover.net].flatMap(([label, { before, after }]) => {
		const edited = editor.net.get(label);
		if (!before || after || !edited?.before || !edited.after) return [];
		const { path, rel, sha } = edited.after;
		const slug = parseSlug(rel);

		const touching = ({ changes }, status) => changes.filter(c => ticketLabel(c.path) === label && (!status || c.status === status));
		const seen = mover.changes.some(commit => touching(commit, 'D').some(c => blobAt(repoRoot, `${splitSummary(commit.summary)[0]}~1`, `${prefix}/${c.path}`) === sha));

		// One commit often moves several tickets, so its other files are successors only when neither
		// side had or wrote a ticket of that name.
		const { closure, commits: deletedBy } = splitOf(mover.changes, before.rel);
		const heirs = new Set([slug, ...[...closure].filter(s => !mover.had.has(s) && !editor.wrote.has(s))]);

		return [{
			slug, path, rel, sha,
			mover: { tip: mover.tip, stage: mover.stage },
			diff: seen ? '' : changedLines(repoRoot, edited.before.sha, sha),
			commits: editor.changes.filter(commit => touching(commit).length > 0).map(({ summary }) => editor.cite(...splitSummary(summary))),
			deletedBy,
			heirs,
			files: [...mover.net.values()].flatMap(entry => (entry.after && heirs.has(parseSlug(entry.after.rel)) ? [entry.after] : [])),
			conflicted: false,
		}];
	}));
}

/**
 * In a conflict round, let the mover's side win every unmerged file of a ticket that has an unseen
 * edit. The edit is not lost by that: `gateUnseenEdits` places it once the rebase is through. What
 * stays in conflict is for the resolve agent.
 */
function settleEditConflicts(ctx, edits) {
	if (edits.length === 0) return;
	const { repoRoot } = ctx;
	const unmerged = ticketIndex(ctx).filter(entry => entry.stage > 0);
	for (const path of new Set(unmerged.map(entry => entry.path))) {
		const concerned = edits.filter(edit => edit.heirs.has(parseSlug(path)));
		if (concerned.length === 0) continue;
		for (const edit of concerned) edit.conflicted = true;
		const { stage } = concerned[0].mover;
		if (unmerged.some(entry => entry.path === path && entry.stage === stage)) {
			runGit(repoRoot, ['checkout', '-q', stage === 3 ? '--theirs' : '--ours', '--', path]);
			runGit(repoRoot, ['add', '--', path]);
		} else {
			runGit(repoRoot, ['rm', '-q', '-f', '--', path]);
		}
	}
}

/**
 * Put each unseen edit where somebody will read it, as far as that takes no judgment, and return
 * the edits that do need some. An edit git merged into a ticket still being worked stays there.
 * For any other, the ticket's new files go back to exactly what their stage wrote, and the edit is
 * appended to the ticket's new file unless the ticket was finished, split or dropped.
 */
function placeUnseenEdits(ctx, edits) {
	const { repoRoot } = ctx;
	const board = ticketIndex(ctx);
	const onBoard = new Map(board.map(({ path, sha }) => [path, sha]));
	// Sorted before any file changes: tickets moved in one commit can share a successor.
	const sorted = edits.map(edit => {
		const strays = board.filter(({ path, rel }) => edit.heirs.has(parseSlug(rel)) && !blobAt(repoRoot, edit.mover.tip, path));
		const changed = edit.files.filter(({ path, sha }) => onBoard.get(path) !== sha);
		const merged = !edit.conflicted && strays.length === 0 && changed.length > 0 && !changed.some(f => isFinished(f.rel));
		return { edit, strays, changed, merged };
	});
	const mergedInto = new Set(sorted.filter(s => s.merged).flatMap(s => s.changed.map(f => f.path)));
	const toPlace = sorted.filter(s => !s.merged);
	for (const { edit, strays, changed } of toPlace) {
		for (const { path } of strays) runGit(repoRoot, ['rm', '-q', '-f', '--ignore-unmatch', '--', path]);
		// In a working stage too: after a conflict git can leave its own merge there, markers included.
		for (const { path } of changed) if (!mergedInto.has(path)) runGit(repoRoot, ['checkout', '-q', edit.mover.tip, '--', path]);
	}
	return toPlace.map(s => s.edit).filter(edit => {
		if (!edit.diff) return false;
		const own = edit.files.filter(f => parseSlug(f.rel) === edit.slug);
		if (own.length !== 1 || isFinished(own[0].rel)) return true;
		carryEdit(ctx, edit, own[0]);
		return false;
	});
}

function carryEdit({ repoRoot }, edit, home) {
	const file = join(repoRoot, home.path);
	writeFileSync(file, `${readFileSync(file, 'utf-8').trimEnd()}\n\n${carriedEditSection(edit)}\n`);
	runGit(repoRoot, ['add', '--', home.path]);
	const source = edit.commits.length > 0 ? ` (${edit.commits.join('; ')})` : '';
	console.log(`[runner] sync: carried an edit of ${ticketLabel(edit.rel)}${source} into ${ticketLabel(home.rel)}`);
}

/** The ticket line and the our/their commit lists every resolve prompt opens with. */
function commitContextLines({ ticket, upstream, ourCommits, theirCommits, ourHeading = 'Our commit(s) just replayed onto the upstream tip' }) {
	return [
		ticket ? `The ticket just completed on this checkout: **${ticket.stage}/${ticket.slug}** (${ticket.file}).` : 'No specific ticket is attributed to this sync attempt (this is a startup retry of a previously blocked sync).',
		'',
		`## ${ourHeading}`,
		'',
		formatCommits(ourCommits),
		'',
		`## Commit(s) already on ${upstream} that this checkout did not have`,
		'',
		formatCommits(theirCommits),
	];
}

/** `runAgent` options for every resolve turn. */
const resolveTurnOptions = ctx => ({ stage: 'sync-resolve', difficulty: 'hard', stopRequested: stopAtLimit(ctx) });

/** Create a resolve turn's log file under `logsDir`, headed by `headerLines`; `name(ts)` gives its file name. */
async function startResolveLog(ctx, name, headerLines) {
	const ts = new Date().toISOString().replace(/[:.]/g, '-');
	const logFile = join(ctx.logsDir, name(ts));
	await writeFile(logFile, [
		...headerLines,
		`Agent: ${ctx.opts.agent}`,
		`Tess: ${ctx.tessVersion}`,
		`Started: ${new Date().toISOString()}`,
		'═'.repeat(72),
		'',
	].join('\n'));
	return logFile;
}

/**
 * Commit a post-rebase resolve, staging only the tickets folder: the rebase may have moved a
 * submodule gitlink whose checkout has not followed yet, and `-A` over the whole tree would record
 * that stale checkout as the pin. `leave` lists the untracked files to keep out of it
 * (`untrackedTicketFiles`): a ticket a person is still writing here, once committed, would be
 * deleted by the reset when a later gate fails.
 */
function commitTicketsResolve(ctx, subject, ticket, leave) {
	tryGit(ctx.repoRoot, ['add', '-A', '--', ticketsPrefix(ctx), ...leave.map(path => `:(exclude,literal)${path}`)]);
	return tryGit(ctx.repoRoot, ['commit', '-m', `${subject}${ticket ? ` found after ${ticket.stage}/${ticket.slug}` : ''}`]);
}

function untrackedTicketFiles(ctx) {
	const prefix = ticketsPrefix(ctx);
	return newRecords(new Set(), statusRecords(ctx.repoRoot)).filter(({ code, path }) => code === '??' && path.startsWith(`${prefix}/`)).map(({ path }) => path);
}

/**
 * The prompt for one bounded resolve turn. Gives the agent everything it has to reconcile by
 * hand — it cannot `git log` its way to "our" commits mid-rebase, since HEAD is a synthetic
 * mid-replay state — and is explicit that git-state transitions (`rebase --continue/--abort`,
 * `commit`, `push`) stay the runner's job: trusting the agent for those would make an unverifiable
 * "done" claim the only signal the runner has, which is exactly what it must not do (see
 * `runResolveAgent`'s own git-state check after the agent exits).
 */
function buildResolvePrompt({ ticket, upstream, conflicts, ourCommits, theirCommits, round }) {
	return [
		`# Sync conflict resolution (round ${round})`,
		'',
		`Rebasing this checkout's unpushed commit(s) onto \`${upstream}\` hit a conflict.`,
		...commitContextLines({ ticket, upstream, ourCommits, theirCommits, ourHeading: 'Our commit(s) being replayed onto the upstream tip' }),
		'',
		'## Files currently in conflict',
		'',
		...conflicts.map(f => `- \`${f}\``),
		'',
		'## Your job',
		'',
		'1. Resolve every conflict marker in the files above so the result reflects the real, intended content of BOTH sides. Never resolve by deleting one side wholesale or keeping only "ours"/"theirs" without reading what each side actually changed — a prior incident: a rebase resolved this way silently brought back a section the other side had deliberately deleted.',
		'2. If a conflict is purely a ticket file that moved between `tickets/` stage folders on both sides, resolve it to whichever location reflects real, confirmed progress — do not resurrect a stage the ticket has already moved past, and do not drop real content from either side.',
		'3. Once resolved, `git add` every file listed above — nothing else. Do not stage or touch files that are not in that list.',
		'4. Run this repository\'s own build and test commands for the package(s) the resolved files belong to — check its AGENTS.md / docs/development.md for the real commands rather than guessing. Confirm they pass before finishing.',
		'5. Do NOT run `git rebase --continue`, `git rebase --abort`, `git commit`, or `git push` — the runner does that once you are done. Do NOT create, move, or delete any ticket files beyond what resolving the conflict above requires.',
		'6. If you cannot safely resolve a conflict — content you cannot reconcile, or a test you cannot get to pass — leave it unresolved and say so plainly in your final message. Exit normally either way: the runner checks the actual git state, not your narration, and aborts the rebase itself if anything is still conflicted.',
		'',
		'Work only inside this repository\'s working tree. Nothing else is expected of you this turn.',
	].join('\n');
}

/**
 * Run one bounded resolve turn and report what the git state actually looks like afterward —
 * not what the agent claimed. `agentRunner` is injectable (tests supply a fake; production is
 * `runAgent` from lib/process.mjs).
 */
async function runResolveAgent(ctx, { ticket, upstream, conflicts, ourCommits, theirCommits, round }, { agentRunner = runAgent } = {}) {
	const { repoRoot, opts } = ctx;
	const prompt = buildResolvePrompt({ ticket, upstream, conflicts, ourCommits, theirCommits, round });
	const logFile = await startResolveLog(ctx, ts => `sync-resolve.${ts}.round${round}.log`, [
		`Sync conflict resolve — round ${round}`,
		`Upstream: ${upstream}`,
		`Conflicted files: ${conflicts.join(', ') || '(none listed)'}`,
	]);

	const result = await agentRunner(opts.agent, prompt, repoRoot, logFile, resolveTurnOptions(ctx));
	const stillConflicted = conflictedFiles(repoRoot);
	if (result.exitCode !== 0) {
		return { ok: false, reason: `resolve agent exited ${result.exitCode}`, logFile };
	}
	if (stillConflicted.length > 0) {
		return { ok: false, reason: `resolve agent exited 0 but left ${stillConflicted.length} file(s) still conflicted: ${stillConflicted.join(', ')}`, logFile };
	}
	return { ok: true, logFile };
}

/** The deciding prompt's account of one edit `placeUnseenEdits` found no place for. */
function strandedEditLines(edit) {
	return [
		`## \`${edit.path}\``,
		'',
		'The commits that moved this ticket on, or that later changed what they wrote in its place:',
		'',
		formatCommits(edit.deletedBy),
		'',
		'The ticket files those commits wrote:',
		'',
		...(edit.files.length > 0 ? edit.files.map(f => `- \`${f.path}\``) : ['  (none)']),
		'',
		`The whole edited text: \`git show ${edit.sha}\`. The edit, as a section ready to append to a ticket:`,
		'',
		fenced(carriedEditSection(edit), 'markdown'),
		'',
	];
}

/**
 * The prompt for the one bounded turn over ticket edits the runner cannot place itself: the ticket
 * was finished, split or dropped, so where the edit belongs depends on what it asks for and on what
 * the code does.
 */
function buildEditDecisionPrompt({ ticket, upstream, edits, ourCommits, theirCommits }) {
	return [
		'# Sync ticket-edit decision',
		'',
		`Rebasing this checkout's unpushed commit(s) onto \`${upstream}\` succeeded. But while each ticket below was edited on one side, the other side moved it on, so whoever wrote its new file had not read the edit. Each new file holds exactly what its stage wrote, and the old file is gone. Decide where each edit goes.`,
		...commitContextLines({ ticket, upstream, ourCommits, theirCommits }),
		'',
		'Commit hashes in this prompt are from before the rebase and still resolve with `git show <sha>`.',
		'',
		...edits.flatMap(strandedEditLines),
		'## Your job',
		'',
		'For each edit, by what became of its ticket:',
		'',
		'1. **Finished (the file of its own name is in `complete/`):** read the edit against the code. If it asks for work or a check that the code does not already meet, or you cannot tell, file a new ticket for it, in the stage this project\'s ticket rules give for new work and with the finished ticket\'s anchor fields, naming the old path in its body. Otherwise append the section shown to the finished ticket. Never work the edit into the finished ticket\'s own text, where it would read as done. If the edit changes a header line that still means something on a finished ticket, such as a mark for whoever checks it next, change that line there too.',
		'2. **Split (every file has another name):** append the section shown to the successor it fits best. If all of them are finished, follow rule 1.',
		'3. **Nothing in its place:** put the edited file back at its old path, unless the commit that deleted it says why the ticket was dropped. Then file what is still wanted as in rule 1. If nothing is, put the file back all the same: dropping an edit is a person\'s decision.',
		'4. Change ticket files only, and only for these edits. The runner reads the board and not your message: this sync attempt fails unless each edit\'s full old path is named in a ticket file you added or changed, or, for a ticket with no file of its own name above, is back on the board.',
		'5. Do NOT run `git commit`, `git rebase`, `git reset` or `git push` — the runner commits the result once you are done.',
		'',
		'Work only inside this repository\'s working tree. Nothing else is expected of you this turn.',
	].join('\n');
}

/** Run the one bounded turn over the edits that need judgment, then check on the board that it lost none (`droppedEdits`). */
async function runEditDecisionAgent(ctx, { ticket, upstream, edits, ourCommits, theirCommits }, { agentRunner = runAgent } = {}) {
	const { repoRoot, opts } = ctx;
	const prompt = buildEditDecisionPrompt({ ticket, upstream, edits, ourCommits, theirCommits });
	const paths = edits.map(edit => edit.path).join(', ');
	const logFile = await startResolveLog(ctx, ts => `sync-edits.${ts}.log`, [
		'Sync ticket-edit decision',
		`Upstream: ${upstream}`,
		`Edited tickets: ${paths}`,
	]);

	const indexBefore = ticketIndex(ctx);
	const statusBefore = statusRecords(repoRoot);
	const result = await agentRunner(opts.agent, prompt, repoRoot, logFile, resolveTurnOptions(ctx));
	stageKeptEdits(ctx, edits, statusBefore);
	if (result.exitCode !== 0) {
		return { ok: false, reason: `the agent deciding about the edit of ${paths} exited ${result.exitCode}`, logFile };
	}
	const dropped = droppedEdits(ctx, edits, indexBefore);
	if (dropped.length > 0) {
		return { ok: false, reason: `the deciding agent exited 0 but dropped the edit of ${dropped.join(', ')}: no ticket file it added or changed names that path, and the old file is not back as the ticket's only copy`, logFile };
	}
	return { ok: true, logFile };
}

/**
 * Post-rebase gate for the ticket edits found before the rebase (`unseenEdits`; module doc, step 4),
 * and the first one: it removes the second copy an edit can leave on the board, which the
 * duplicate-slug turn would take for a stale one and delete with the edit in it.
 */
async function gateUnseenEdits(ctx, { ticket, upstream, edits, ourCommits, theirCommits }, { agentRunner } = {}) {
	if (edits.length === 0) return { ok: true };
	const stranded = placeUnseenEdits(ctx, edits);
	if (stranded.length > 0) {
		const decided = await runEditDecisionAgent(ctx, { ticket, upstream, edits: stranded, ourCommits, theirCommits }, { agentRunner });
		if (!decided.ok) return decided;
	}
	if (tryGit(ctx.repoRoot, ['diff', '--cached', '--quiet']).ok) return { ok: true };
	const committed = commitTicketsResolve(ctx, 'sync: keep ticket edits made while a stage ended', ticket, untrackedTicketFiles(ctx));
	return committed.ok ? { ok: true } : { ok: false, reason: `could not commit the ticket edits kept — ${committed.output.trim()}` };
}

/**
 * Stage each ticket file a deciding turn wrote for one of `edits` (it names the old path, or is the
 * old file put back) and left unstaged. `droppedEdits` reads the index, and the reset after a
 * failed turn removes only files the index holds: a new ticket left untracked would be swept into
 * the next ticket's commit. Any other file that appeared meanwhile may be a person's.
 */
function stageKeptEdits(ctx, edits, statusBefore) {
	const prefix = ticketsPrefix(ctx);
	for (const { path } of newRecords(statusBefore, statusRecords(ctx.repoRoot))) {
		const file = join(ctx.repoRoot, path);
		if (!ticketPath(path, prefix) || !existsSync(file)) continue;
		const text = readFileSync(file, 'utf-8');
		if (edits.some(edit => path === edit.path || text.includes(edit.path))) runGit(ctx.repoRoot, ['add', '--', path]);
	}
}

/**
 * The old paths in `edits` that a deciding turn lost: named by no other ticket file whose index
 * entry the turn added or changed, and not back in the index as the ticket's only copy. Beside a
 * finished ticket the old file does not count: the duplicate-slug turn, which runs next, would take
 * it for the stale copy and delete the edit with it.
 */
function droppedEdits(ctx, edits, indexBefore) {
	const key = entry => `${entry.stage} ${entry.sha} ${entry.path}`;
	const known = new Set(indexBefore.map(key));
	const after = ticketIndex(ctx);
	const written = after.filter(entry => !known.has(key(entry))).map(entry => ({ path: entry.path, text: runGit(ctx.repoRoot, ['cat-file', 'blob', entry.sha]) }));
	const isNamed = ({ path }) => written.some(file => file.path !== path && file.text.includes(path));
	const isBack = ({ path, slug, files }) => !files.some(f => parseSlug(f.rel) === slug) && after.some(entry => entry.path === path);
	return edits.filter(edit => !isNamed(edit) && !isBack(edit)).map(edit => edit.path);
}

/**
 * The prompt for the one bounded resolve turn over a post-rebase duplicate-slug finding. Unlike
 * `buildResolvePrompt`, there are no conflict markers to point at — the rebase itself reported
 * success — so this instead gives the agent the duplicate slugs and the same stage-precedence
 * convention `indexAllTickets` already applies when it silently picks a winner for prereq lookups
 * (most-advanced stage wins), so a human-legible resolve matches what the board does invisibly.
 */
function buildDuplicateSlugPrompt({ ticket, upstream, duplicates, ourCommits, theirCommits }) {
	return [
		'# Sync duplicate-ticket-slug resolution',
		'',
		`Rebasing this checkout's unpushed commit(s) onto \`${upstream}\` reported success with no conflicts, but left ${duplicates.length} ticket slug(s) sitting at more than one path on the board — the shape a rebase produces when it replays an old add past a later delete with nothing to flag as a conflict.`,
		...commitContextLines({ ticket, upstream, ourCommits, theirCommits }),
		'',
		'## Duplicate slugs',
		'',
		...duplicates.flatMap(({ slug, paths }) => [`- \`${slug}\`:`, ...paths.map(p => `  - \`${p}\``)]),
		'',
		'## Your job',
		'',
		'1. For each slug above, decide whether one copy is a stale duplicate of the other — the usual case, almost always the copy lacking the later stage\'s content, e.g. no `## Review findings` beside a `complete/` copy that has them — or the two are genuinely different tickets that happen to share a slug. Delete the stale copy; if they are genuinely different, rename one and update any `prereq:` elsewhere on the board that names it.',
		'2. If you cannot tell which copy is stale, do not guess — leave it as-is and say so plainly in your final message. The runner re-reads the board itself rather than trusting this narration, and treats this sync attempt as failed if any duplicate remains.',
		'3. `git add`/`git rm` whatever files this requires. Do not stage or touch anything else, and do not create, move, or delete any ticket file beyond what resolving the listed duplicates requires.',
		'4. Do NOT run `git commit`, `git rebase --continue`, `git rebase --abort`, or `git push` — the runner commits the result once you are done.',
		'',
		'Work only inside this repository\'s working tree. Nothing else is expected of you this turn.',
	].join('\n');
}

/**
 * Run the one bounded resolve turn over a duplicate-slug finding and report whether the board is
 * actually clean afterward — not what the agent claimed. Mirrors `runResolveAgent`'s trust
 * boundary (re-check the real state, not the exit code alone), but against `findDuplicateSlugs`
 * rather than conflict markers, and commits a successful resolve itself: unlike a conflict
 * resolve, which lands inside the paused rebase's own `--continue`, there is no in-progress
 * rebase step left here to fold the fix into.
 */
async function runDuplicateSlugResolveAgent(ctx, { ticket, upstream, duplicates, ourCommits, theirCommits }, { agentRunner = runAgent } = {}) {
	const { repoRoot, ticketsDir, opts } = ctx;
	const prompt = buildDuplicateSlugPrompt({ ticket, upstream, duplicates, ourCommits, theirCommits });
	const logFile = await startResolveLog(ctx, ts => `sync-dedup.${ts}.log`, [
		'Sync duplicate-slug resolve',
		`Upstream: ${upstream}`,
		`Duplicate slugs: ${duplicates.map(d => d.slug).join(', ') || '(none listed)'}`,
	]);

	const leave = untrackedTicketFiles(ctx);
	const result = await agentRunner(opts.agent, prompt, repoRoot, logFile, resolveTurnOptions(ctx));
	if (result.exitCode !== 0) {
		return { ok: false, reason: `duplicate-slug resolve agent exited ${result.exitCode}`, logFile };
	}
	const remaining = await findDuplicateSlugs(ticketsDir);
	if (remaining.length > 0) {
		return { ok: false, reason: `resolve agent exited 0 but ${remaining.length} duplicate slug(s) remain: ${remaining.map(d => d.slug).join(', ')}`, logFile };
	}
	const committed = commitTicketsResolve(ctx, 'sync: resolve duplicate ticket slug(s)', ticket, leave);
	if (!committed.ok) {
		return { ok: false, reason: `could not commit the duplicate-slug resolution — ${committed.output.trim()}`, logFile };
	}
	return { ok: true, logFile };
}

/**
 * Post-rebase gate: re-read the whole board for a duplicate slug the rebase itself didn't flag
 * as a conflict (module doc, step 4). A clean board is a no-op; a finding gets the one bounded
 * resolve turn above.
 */
async function gateDuplicateSlugs(ctx, { ticket, upstream, ourCommits, theirCommits }, { agentRunner } = {}) {
	const duplicates = await findDuplicateSlugs(ctx.ticketsDir);
	if (duplicates.length === 0) return { ok: true };
	return await runDuplicateSlugResolveAgent(ctx, { ticket, upstream, duplicates, ourCommits, theirCommits }, { agentRunner });
}

const isOnBoard = (board, slug) => board.has(slug) && !board.get(slug).pruned;

/**
 * The prompt for the one bounded turn over split races found before the rebase. Each race has
 * already been decided (`chooseSplit`), so the agent removes the discarded split, carries over
 * anything only it said, and re-points `prereq:` lines; `board` is `indexAllTickets` read just
 * before the turn, for where each successor sits now.
 */
function buildSplitRacePrompt({ ticket, upstream, prefix, decided, board, ourCommits, theirCommits }) {
	const where = slug => {
		const record = board.get(slug);
		return isOnBoard(board, slug) ? `- \`${prefix}/${boardLocation(record.stage, record.folder)}${record.file}\`` : `- \`${slug}\` (no longer on the board)`;
	};
	const sideName = side => (side === 'ours' ? 'this checkout\'s split' : `the split already on ${upstream}`);
	return [
		'# Sync duplicate-split resolution',
		'',
		`Rebasing this checkout's unpushed commit(s) onto \`${upstream}\` reported success, but ${decided.length} ticket(s) were split differently on each side: this checkout and \`${upstream}\` each deleted the same ticket file and wrote their own follow-on tickets, under different names. Nothing conflicted and no slug repeats, so the board now holds both splits of the same work. The runner has already decided which split to keep for each ticket below.`,
		...commitContextLines({ ticket, upstream, ourCommits, theirCommits }),
		'',
		'Commit hashes in this prompt are from before the rebase and still resolve: `git show <sha>` shows either split as it was written.',
		'',
		...decided.flatMap(({ parentPath, keptSide, kept, discarded, why }) => [
			`## \`${prefix}/${parentPath}\``,
			'',
			`Keep ${sideName(keptSide)}: ${why}.`,
			'',
			'Kept split — its tickets now:',
			...kept.closure.map(where),
			'',
			'Kept split — commits:',
			formatCommits(kept.commits),
			'',
			'Discarded split — remove these tickets:',
			...discarded.only.map(where),
			'',
			'Discarded split — commits:',
			formatCommits(discarded.commits),
			'',
		]),
		'## Your job',
		'',
		'1. `git rm` every ticket file listed under "Discarded split — remove these tickets".',
		'2. Before deleting, read both splits. If a discarded ticket states a requirement, edge case or acceptance criterion that no kept ticket covers, add it to the body of the kept ticket it fits best, saying which discarded ticket it came from.',
		'3. Rewrite every `prereq:` anywhere on the board that names a discarded slug to the kept slug that covers the same work, or remove it if none does.',
		`4. Touch nothing outside \`${prefix}/\`, and \`git add\` what you change there. Do NOT run \`git commit\`, \`git rebase\` or \`git push\` — the runner commits the result once you are done.`,
		'5. If the two splits turn out not to be the same work, or you cannot tell which kept ticket covers a discarded one, change nothing and say so plainly in your final message. Exit normally either way: the runner checks the board itself, not your narration, and treats this sync attempt as failed if a discarded ticket remains, a kept ticket is gone, or a `prereq:` still names a discarded slug.',
		'',
		'Work only inside this repository\'s working tree. Nothing else is expected of you this turn.',
	].join('\n');
}

/**
 * What is still wrong with the board after a split-race resolve turn, or null when it is
 * resolved: every discarded successor gone, every kept one that was on the board (`before`) still
 * there, no `prereq:` naming a discarded slug, and no duplicate slug.
 */
async function splitResolveProblem(ticketsDir, decided, before) {
	const after = await indexAllTickets(ticketsDir, { withPrereqs: true });
	const discarded = new Set(decided.flatMap(d => d.discarded.only));
	const left = [...discarded].filter(slug => isOnBoard(after, slug));
	if (left.length > 0) return `discarded ticket(s) still on the board: ${left.join(', ')}`;
	const lost = decided.flatMap(d => d.kept.closure).filter(slug => isOnBoard(before, slug) && !isOnBoard(after, slug));
	if (lost.length > 0) return `kept ticket(s) gone from the board: ${lost.join(', ')}`;
	const dangling = [...after].flatMap(([slug, record]) => record.prereqs.filter(p => discarded.has(p)).map(p => `${slug} → ${p}`));
	if (dangling.length > 0) return `prereq(s) still name a discarded ticket: ${dangling.join(', ')}`;
	const duplicates = await findDuplicateSlugs(ticketsDir);
	if (duplicates.length > 0) return `duplicate slug(s) on the board: ${duplicates.map(d => d.slug).join(', ')}`;
	return null;
}

/**
 * Run the one bounded turn over the split races found (and `chooseSplit`-decided) before the
 * rebase, then check the board itself (`splitResolveProblem`) and commit, the same trust boundary
 * as `runDuplicateSlugResolveAgent`.
 */
async function runSplitRaceResolveAgent(ctx, { ticket, upstream, decided, ourCommits, theirCommits }, { agentRunner = runAgent } = {}) {
	const { repoRoot, ticketsDir, opts } = ctx;
	const parents = [...new Set(decided.map(d => parseSlug(d.parentPath)))].join(', ');
	const before = await indexAllTickets(ticketsDir);
	const prompt = buildSplitRacePrompt({ ticket, upstream, prefix: ticketsPrefix(ctx), decided, board: before, ourCommits, theirCommits });
	const logFile = await startResolveLog(ctx, ts => `sync-split.${ts}.log`, [
		'Sync split-race resolve',
		`Upstream: ${upstream}`,
		`Split tickets: ${parents}`,
	]);

	const leave = untrackedTicketFiles(ctx);
	const result = await agentRunner(opts.agent, prompt, repoRoot, logFile, resolveTurnOptions(ctx));
	if (result.exitCode !== 0) {
		return { ok: false, reason: `split-race resolve agent exited ${result.exitCode}`, logFile };
	}
	const problem = await splitResolveProblem(ticketsDir, decided, before);
	if (problem) {
		return { ok: false, reason: `split-race resolve agent exited 0 but ${problem}`, logFile };
	}
	const committed = commitTicketsResolve(ctx, `sync: discard duplicate split of ${parents}`, ticket, leave);
	if (!committed.ok) {
		return { ok: false, reason: `could not commit the split-race resolution — ${committed.output.trim()}`, logFile };
	}
	return { ok: true, logFile };
}

/** Post-rebase gate for split races found before the rebase (module doc, step 4); none is a no-op. */
async function gateSplitRaces(ctx, { ticket, upstream, decided, ourCommits, theirCommits }, { agentRunner } = {}) {
	if (decided.length === 0) return { ok: true };
	return await runSplitRaceResolveAgent(ctx, { ticket, upstream, decided, ourCommits, theirCommits }, { agentRunner });
}

/**
 * Wall-time cap on one run of a project's `sync-verify-command:`; a run past it fails.
 * NOTE: `execSync` kills the shell, not its children, so a timed-out command's own processes can
 * outlive it. If that shows up, run the command in its own process group and kill the group.
 */
export const SYNC_VERIFY_TIMEOUT_MS = 20 * 60 * 1000;

/** How much of a failed verify's output the resolve prompt carries: the tail, where a compiler's summary is. */
const MAX_VERIFY_OUTPUT_CHARS = 12000;

/** Paths `from..to` changed outside the tickets folder, as `git diff` names them. */
function changedOutsideTickets(ctx, from, to) {
	const out = tryGit(ctx.repoRoot, ['-c', 'core.quotePath=false', 'diff', '--name-only', '--no-renames', from, to, '--', '.', `:(exclude)${ticketsPrefix(ctx)}`]);
	return out.ok ? out.output.split('\n').filter(Boolean) : [];
}

function runSyncVerify(command, env, repoRoot) {
	const started = Date.now();
	const result = runGateCommand(command, { cwd: repoRoot, env, timeoutMs: SYNC_VERIFY_TIMEOUT_MS });
	console.log(`[runner] sync: sync-verify-command ${result.ok ? 'passed' : 'failed'} in ${((Date.now() - started) / 1000).toFixed(1)} s.`);
	return result;
}

/** `git status` as a set of `XY path` records, untracked files listed one by one. */
function statusRecords(repoRoot) {
	const out = tryGit(repoRoot, ['status', '--porcelain=v1', '-z', '--no-renames', '--untracked-files=all']);
	return new Set(out.ok ? out.output.split('\0').filter(Boolean) : []);
}

/** The records in `after` that `before` lacks: what a resolve turn changed. */
const newRecords = (before, after) => [...after].filter(r => !before.has(r)).map(r => ({ code: r.slice(0, 2), path: r.slice(3) }));

/**
 * The prompt for the one bounded turn over a failed `sync-verify-command:`. The rebase reported
 * no conflict, so the agent is given the command, the tail of its output and the two ranges it
 * checked, and is told what this failure usually is.
 */
function buildSyncVerifyPrompt({ ticket, upstream, command, output, env, ourCommits, theirCommits, submodules }) {
	const tail = output.length > MAX_VERIFY_OUTPUT_CHARS ? `…\n${output.slice(-MAX_VERIFY_OUTPUT_CHARS)}` : output;
	const rerun = `TESS_SYNC_OURS=${env.TESS_SYNC_OURS} TESS_SYNC_THEIRS=${env.TESS_SYNC_THEIRS} ${command}`;
	return [
		'# Sync build-break resolution',
		'',
		`Rebasing this checkout's unpushed commit(s) onto \`${upstream}\` reported no conflict, but the project's sync-verify-command failed on the result. A clean rebase can still break the build: one side changed a shape (a type, a signature, a column, a test helper) that code the other side added still uses.`,
		...commitContextLines({ ticket, upstream, ourCommits, theirCommits }),
		'',
		'## The failed check',
		'',
		`\`${rerun}\``,
		'',
		`\`TESS_SYNC_OURS\` is our commits as replayed and \`TESS_SYNC_THEIRS\` the upstream commits this checkout did not have; \`git diff <range>\` shows either side. The end of the command's output:`,
		'',
		'```',
		tail,
		'```',
		'',
		'## Your job',
		'',
		'1. Read what each side changed and why, then fix the break so the result keeps both: usually that means updating code from one side to the shape the other side changed on purpose. Never revert either side\'s change to make the check pass.',
		`2. Rerun the check above until it passes.`,
		`3. Change only the files the fix needs. Do not create, move or delete ticket files, and do not edit inside a submodule${submodules.length > 0 ? ` (${submodules.map(p => `\`${p}\``).join(', ')})` : ''}: if the fix needs one, change nothing and say so.`,
		'4. Do NOT run `git commit`, `git rebase`, `git reset` or `git push`. The runner reruns the check itself and, if it passes, commits your fix as its own commit.',
		'5. If you cannot fix it, say so plainly in your final message. Exit normally either way: the runner checks the result, not your narration.',
		'',
		'Work only inside this repository\'s working tree. Nothing else is expected of you this turn.',
	].join('\n');
}

/**
 * Post-rebase gate: a project's `sync-verify-command:` (lib/project-rules.mjs), run only when the
 * rebase replayed code onto new upstream code — the upstream had commits this checkout lacked,
 * and both our replayed range and theirs changed something outside the tickets folder. A rebase
 * that replayed only ticket moves, or onto only ticket moves, cannot break the build, and skipping
 * those keeps the check off most syncs. A failure gets one bounded resolve turn; the runner then
 * reruns the command and commits the turn's changes as their own commit. Anything else fails.
 */
async function gateSyncVerify(ctx, { ticket, upstream, upstreamSha, mergeBase, ourCommits, theirCommits }, { agentRunner = runAgent } = {}) {
	const { repoRoot, ticketsDir, opts } = ctx;
	if (theirCommits.length === 0 || !mergeBase) return { ok: true };
	const { rules } = await readProjectRules(ticketsDir);
	const declared = syncVerifyCommandOf(rules);
	for (const error of declared.errors) console.warn(`[runner] sync: ${error} — not verifying this rebase.`);
	if (!declared.syncVerifyCommand) return { ok: true };

	const head = runGit(repoRoot, ['rev-parse', 'HEAD']).trim();
	if (changedOutsideTickets(ctx, upstreamSha, head).length === 0 || changedOutsideTickets(ctx, mergeBase, upstreamSha).length === 0) return { ok: true };

	const { command } = declared.syncVerifyCommand;
	const env = {
		...process.env,
		TESS_SYNC_OURS: `${upstreamSha}..${head}`,
		TESS_SYNC_THEIRS: `${mergeBase}..${upstreamSha}`,
		...(ticket ? { TESS_TICKET_SLUG: ticket.slug, TESS_TICKET_FROM_STAGE: ticket.stage } : {}),
	};
	const first = runSyncVerify(command, env, repoRoot);
	if (first.ok) return { ok: true };

	const before = statusRecords(repoRoot);
	const submodules = declaredSubmodulePaths(repoRoot);
	const prompt = buildSyncVerifyPrompt({ ticket, upstream, command, output: first.output, env, ourCommits, theirCommits, submodules });
	const logFile = await startResolveLog(ctx, ts => `sync-verify.${ts}.log`, [
		'Sync verify resolve',
		`Upstream: ${upstream}`,
		`Command: ${command}`,
	]);
	const result = await agentRunner(opts.agent, prompt, repoRoot, logFile, resolveTurnOptions(ctx));
	const changes = newRecords(before, statusRecords(repoRoot));
	const fail = reason => {
		// The caller's reset puts tracked files back; files the turn created are removed here, or the
		// next ticket's commit would sweep them up under its own name.
		for (const { code, path } of changes) if (code === '??') rmSync(join(repoRoot, path), { force: true });
		return { ok: false, reason, logFile };
	};
	if (result.exitCode !== 0) return fail(`sync-verify resolve agent exited ${result.exitCode}`);
	const touched = changes.filter(c => submodules.includes(c.path)).map(c => c.path);
	if (touched.length > 0) return fail(`sync-verify resolve agent changed submodule(s) ${touched.join(', ')}, which a sync commit cannot carry`);
	const second = runSyncVerify(command, env, repoRoot);
	if (!second.ok) return fail(`sync-verify-command "${command}" still fails after the resolve turn: ${firstLine(second.output)}`);
	if (changes.length === 0) {
		console.log('[runner] sync: sync-verify-command passed on its rerun with nothing changed; the first failure did not repeat.');
		return { ok: true, logFile };
	}
	tryGit(repoRoot, ['add', '-A', '--', ...changes.map(c => c.path)]);
	const committed = tryGit(repoRoot, ['commit', '-m', `sync: fix the build the rebase onto ${upstream} broke${ticket ? ` found after ${ticket.stage}/${ticket.slug}` : ''}`]);
	if (!committed.ok) return fail(`could not commit the sync-verify fix — ${committed.output.trim()}`);
	return { ok: true, logFile };
}

/**
 * Undo `bringSubmodulesAlong` after a failed sync verify has reset the branch to its old gitlinks:
 * each checkout it moved goes back to the pin it left, parents before their nested submodules.
 */
function putSubmodulesBack(repoRoot, moves) {
	for (const { path, from, outcome } of moves) {
		if (outcome !== 'followed') continue;
		const back = tryGit(repoRoot, ['-C', path, 'checkout', '-q', '--detach', from]);
		if (!back.ok) console.error(`[runner] sync: could not put ${path} back on its old pin ${from.slice(0, 9)} — ${back.output.trim()}`);
	}
}

/**
 * Rebase onto `upstream`, driving the resolve agent through as many conflict rounds as the
 * replay needs (bounded by one more than the number of local commits — a well-formed rebase
 * never needs more rounds than commits being replayed), then the post-rebase gates
 * (`gateUnseenEdits`, `gateDuplicateSlugs`, `gateSplitRaces`, then `gateSyncVerify` once the
 * submodules have followed their pins). Returns `{ ok, ourCommits, theirCommits,
 * conflictedFiles, reason?, blockNow? }`. On any failure the working tree ends up exactly what it
 * was before this call, local commits included — a conflict aborts the in-progress rebase; a gate
 * finding that can't be resolved resets back to the commit recorded before the rebase started,
 * since by then the rebase itself has already finished and left nothing to abort. A split race
 * with code on both sides returns `blockNow` before the rebase starts.
 */
async function rebaseOntoUpstream(ctx, { upstream, ticket }, { agentRunner } = {}) {
	const { repoRoot } = ctx;
	const ourCommits = commitSummaries(repoRoot, `${upstream}..HEAD`);
	const theirCommits = commitSummaries(repoRoot, `HEAD..${upstream}`);

	if (ourCommits.length === 0) return { ok: true, ourCommits, theirCommits }; // nothing of ours to replay

	// Read before the rebase: replaying ours rewrites it, and drops our copy of any commit theirs already holds.
	const upstreamMoved = theirCommits.length > 0;
	const ourChanges = upstreamMoved ? ticketChanges(ctx, `${upstream}..HEAD`) : [];
	const theirChanges = upstreamMoved ? ticketChanges(ctx, `HEAD..${upstream}`) : [];
	const splitRaces = findSplitRaces(ourChanges, theirChanges);
	const decided = splitRaces.map(chooseSplit);
	const undecidable = splitRaces.filter((_, i) => !decided[i]);
	if (undecidable.length > 0) {
		return { ok: false, blockNow: true, reason: bothLandedReason(ctx, undecidable), ourCommits, theirCommits, conflictedFiles: [] };
	}

	const preRebaseHead = runGit(repoRoot, ['rev-parse', 'HEAD']).trim();
	const upstreamSha = runGit(repoRoot, ['rev-parse', upstream]).trim();
	const base = tryGit(repoRoot, ['merge-base', preRebaseHead, upstreamSha]);
	const mergeBase = base.ok ? base.output.trim() : null;
	const edits = upstreamMoved && mergeBase ? unseenEdits(ctx, { mergeBase, ourTip: preRebaseHead, theirTip: upstreamSha, ourChanges, theirChanges }) : [];

	let rebase = tryGit(repoRoot, ['rebase', upstream]);
	let round = 0;
	const maxRounds = ourCommits.length + 1;
	const abort = (reason, files) => {
		tryGit(repoRoot, ['rebase', '--abort']);
		return { ok: false, reason, ourCommits, theirCommits, conflictedFiles: files };
	};

	while (!rebase.ok && isRebaseInProgress(repoRoot)) {
		round++;
		let conflicts = conflictedFiles(repoRoot);
		if (round > maxRounds) return abort(`needed more than ${maxRounds} conflict round(s) for ${ourCommits.length} commit(s) — aborting`, conflicts);
		try {
			settleEditConflicts(ctx, edits);
			conflicts = conflictedFiles(repoRoot);
			if (conflicts.length > 0) {
				const resolved = await runResolveAgent(ctx, { ticket, upstream, conflicts, ourCommits, theirCommits, round }, { agentRunner });
				if (!resolved.ok) return abort(resolved.reason, conflicts);
			}
		} catch (err) {
			// A git call that throws here (a held index lock, say) must not leave the checkout mid-rebase.
			return abort(`conflict round ${round} failed: ${err.message.trim()}`, conflicts);
		}
		// `-c core.editor=true`: every conflict is already staged with its original message intact,
		// so continuing never needs an editor — but refuse to let one hang the run if it ever does.
		rebase = tryGit(repoRoot, ['-c', 'core.editor=true', 'rebase', '--continue']);
	}

	if (!rebase.ok) return abort(`rebase failed: ${rebase.output.trim()}`, []);

	for (const gate of [gateUnseenEdits, gateDuplicateSlugs, gateSplitRaces]) {
		let passed;
		try {
			passed = await gate(ctx, { ticket, upstream, edits, decided, ourCommits, theirCommits }, { agentRunner });
		} catch (err) {
			// A git call or an agent start that throws here must not leave the branch rebased and unchecked.
			passed = { ok: false, reason: `a check of the rebased board failed: ${err.message.trim()}` };
		}
		if (!passed.ok) {
			tryGit(repoRoot, ['reset', '--hard', preRebaseHead]);
			return { ok: false, reason: passed.reason, ourCommits, theirCommits, conflictedFiles: [] };
		}
	}

	// Only now: the reset above puts the old gitlinks back, so a checkout moved before it would be
	// left ahead of its pin. The verify below needs them moved, so its failure moves them back.
	const moves = bringSubmodulesAlong(repoRoot, preRebaseHead);
	const verified = await gateSyncVerify(ctx, { ticket, upstream, upstreamSha, mergeBase, ourCommits, theirCommits }, { agentRunner });
	if (!verified.ok) {
		tryGit(repoRoot, ['reset', '--hard', preRebaseHead]);
		putSubmodulesBack(repoRoot, moves);
		return { ok: false, reason: verified.reason, ourCommits, theirCommits, conflictedFiles: [] };
	}
	return { ok: true, ourCommits, theirCommits };
}

const LEFT_BECAUSE = {
	dirty: 'its working tree has uncommitted changes',
	'off-pin': 'it was not on the old pin',
	missing: 'the new pin is not in its object store, even after a fetch',
	'not-forward': 'the new pin does not descend from the old one',
};

/**
 * Check out the new pin in each submodule that was following the one the rebase replaced
 * (`followSubmodulePins`, lib/git.mjs), and say what happened to each pin that moved. A checkout
 * left where it was gets one line here, and the commit-time pin guard treats it as it always has.
 * Returns the moves, for `putSubmodulesBack`.
 */
function bringSubmodulesAlong(repoRoot, preRebaseHead) {
	const moves = followSubmodulePins(repoRoot, preRebaseHead);
	for (const { path, from, to, outcome, error } of moves) {
		const move = `${from.slice(0, 9)} → ${to.slice(0, 9)}`;
		if (outcome === 'followed') console.log(`[runner] sync: ${path} followed its pin ${move}.`);
		else if (outcome === 'failed') console.error(`[runner] sync: could not bring ${path} along to its new pin (${move}) — ${error}`);
		else if (outcome !== 'not-checked-out') console.warn(`[runner] sync: ${path}'s pin moved ${move}; checkout left where it is, because ${LEFT_BECAUSE[outcome]}.`);
	}
	return moves;
}

/** Cap on git's output carried into a `.sync-blocked` reason — a hook may print a lot. */
const MAX_REFUSAL_OUTPUT_CHARS = 4000;

/**
 * Sort a failed `git push`'s combined output into 'race' (the remote moved on — refetch, rebase
 * and retry), 'refused-locally' (a local pre-push hook said no before git contacted the remote
 * for the update, so no ref status line is printed) or 'other'.
 * NOTE: these are git's English messages; under another LANG every failure reads as 'other',
 * which still prints the output and stops after the failure budget — no worse than before.
 */
function classifyPushFailure(output) {
	if (/^ ! \[rejected\] .*\((fetch first|non-fast-forward)\)\s*$/m.test(output)) return 'race';
	if (output.includes('failed to push some refs') && !/^ ! \[(remote )?rejected\] /m.test(output)) return 'refused-locally';
	return 'other';
}

function firstLine(output) {
	return output.split('\n').map(s => s.trim()).find(Boolean) ?? '(no output)';
}

function pushUpstream(repoRoot, upstream) {
	const { remote, branch } = splitUpstream(upstream);
	// Explicit refspec, never `git push` bare: this must never become a force-push, and spelling
	// out `HEAD:<branch>` keeps that true regardless of how `push.default` is configured locally.
	return tryGit(repoRoot, ['push', remote, `HEAD:${branch}`]);
}

function syncBlockedPath(ticketsDir) {
	return join(ticketsDir, SYNC_BLOCKED_FILE);
}

export async function readSyncBlocked(ticketsDir) {
	try {
		return JSON.parse(await readFile(syncBlockedPath(ticketsDir), 'utf-8'));
	} catch {
		return null;
	}
}

/** Write (or update, preserving `firstBlockedAt`) the `.sync-blocked` record. Returns the record written. */
async function writeSyncBlocked(ticketsDir, { upstream, ticket, reason, ourCommits, theirCommits, conflictedFiles: files }) {
	const prior = await readSyncBlocked(ticketsDir);
	const now = new Date().toISOString();
	const record = {
		firstBlockedAt: prior?.firstBlockedAt ?? now,
		lastAttemptAt: now,
		attempts: (prior?.attempts ?? 0) + 1,
		upstream,
		lastTicket: ticket ? `${ticket.stage}/${ticket.slug}` : (prior?.lastTicket ?? null),
		reason,
		ourCommits,
		theirCommits,
		conflictedFiles: files,
	};
	await writeFile(syncBlockedPath(ticketsDir), JSON.stringify(record, null, '\t') + '\n', 'utf-8');
	return record;
}

export async function clearSyncBlocked(ticketsDir) {
	await unlink(syncBlockedPath(ticketsDir)).catch(() => {});
}

/**
 * Attempt to land this checkout's unpushed commits on `upstream`. Returns one of:
 *   { outcome: 'skipped' }       — sync disabled (`--no-commit` or `--no-sync`)
 *   { outcome: 'no-upstream' }   — HEAD has no upstream branch; sync is a no-op for this checkout
 *   { outcome: 'nothing-to-sync' } — no unpushed commits
 *   { outcome: 'pushed' }        — landed; `ctx.syncConsecutiveFailures` reset to 0
 *   { outcome: 'blocked', record } — hit MAX_CONSECUTIVE_SYNC_FAILURES, or a failure no retry can
 *                                   clear (a pre-push hook refusal, a split race with code on both
 *                                   sides); `record` is the `.sync-blocked` content (also written
 *                                   to disk)
 *   { outcome: 'failed' }        — this attempt failed but the budget isn't spent yet; local
 *                                   commit(s) kept, nothing pushed, try again after the next ticket
 *
 * `ticket` is the just-landed ticket for the resolve prompt's context, or null for the startup
 * sweep retry, which has no specific ticket to attribute the attempt to.
 */
export async function syncAfterTicket(ctx, { ticket = null, agentRunner } = {}) {
	const { repoRoot, ticketsDir, opts } = ctx;
	if (opts.noCommit || opts.noSync) return { outcome: 'skipped' };

	const upstream = upstreamRef(repoRoot);
	if (!upstream) {
		if (!ctx.syncNoUpstreamWarned) {
			console.warn('[runner] sync: HEAD has no upstream branch — per-ticket sync is disabled for this checkout.');
			ctx.syncNoUpstreamWarned = true;
		}
		return { outcome: 'no-upstream' };
	}
	const { remote, branch } = splitUpstream(upstream);

	for (let attempt = 0; attempt <= MAX_PUSH_RACE_RETRIES; attempt++) {
		const fetch = tryGit(repoRoot, ['fetch', remote, branch]);
		if (!fetch.ok) {
			// A network blip isn't a conflict the resolve agent could fix — don't burn the
			// consecutive-failure budget on it, just try again after the next ticket.
			console.error(`[runner] sync: fetch ${remote} ${branch} failed — ${fetch.output.trim()}`);
			return { outcome: 'failed' };
		}

		const rebased = await rebaseOntoUpstream(ctx, { upstream, ticket }, { agentRunner });
		if (rebased.blockNow) {
			console.error(`[runner] sync: ${rebased.reason}`);
			// No failure budget: retrying finds the same two splits, and every further ticket
			// would stack another commit on the history a person has to untangle.
			return await blockAtOnce(ctx, { upstream, ticket, ...rebased });
		}
		if (!rebased.ok) {
			return await recordOrCountFailure(ctx, { upstream, ticket, ...rebased });
		}
		if (rebased.ourCommits.length === 0) return { outcome: 'nothing-to-sync' };

		const push = pushUpstream(repoRoot, upstream);
		if (push.ok) {
			ctx.syncConsecutiveFailures = 0;
			console.log(`[runner] sync: pushed ${rebased.ourCommits.length} commit(s) to ${upstream}.`);
			return { outcome: 'pushed' };
		}
		const output = push.output.trim();
		const kind = classifyPushFailure(output);
		if (kind === 'refused-locally') {
			console.error(`[runner] sync: a local pre-push hook refused the push to ${upstream}; not retrying — the refused commit has to be fixed by hand.\n${output}`);
			// No failure budget: a hook verdict won't clear on its own, and every further ticket
			// would stack another commit on the one that has to be rewritten.
			return await blockAtOnce(ctx, { upstream, ticket, reason: `push refused by a local pre-push hook\n${output.slice(0, MAX_REFUSAL_OUTPUT_CHARS)}`, ourCommits: commitSummaries(repoRoot, `${upstream}..HEAD`), theirCommits: [], conflictedFiles: [] });
		}
		if (kind === 'other') {
			console.error(`[runner] sync: push to ${upstream} failed:\n${output}`);
			return await recordOrCountFailure(ctx, { upstream, ticket, reason: `push failed — ${firstLine(output)}`, ourCommits: commitSummaries(repoRoot, `${upstream}..HEAD`), theirCommits: [], conflictedFiles: [] });
		}
		if (attempt < MAX_PUSH_RACE_RETRIES) {
			console.warn(`[runner] sync: push to ${upstream} rejected (attempt ${attempt + 1}/${MAX_PUSH_RACE_RETRIES + 1}) — another pusher won the race; retrying.\n${output}`);
		}
	}

	return await recordOrCountFailure(ctx, { upstream, ticket, reason: `push kept losing the race to another pusher past ${MAX_PUSH_RACE_RETRIES} retries`, ourCommits: commitSummaries(repoRoot, `${upstream}..HEAD`), theirCommits: [], conflictedFiles: [] });
}

/** Write `.sync-blocked` now, skipping the failure budget — for a failure no retry can clear. */
async function blockAtOnce(ctx, info) {
	return { outcome: 'blocked', record: await writeSyncBlocked(ctx.ticketsDir, info) };
}

/** Bump the in-memory streak; only touch disk once the budget is actually spent. */
async function recordOrCountFailure(ctx, info) {
	ctx.syncConsecutiveFailures = (ctx.syncConsecutiveFailures ?? 0) + 1;
	console.error(`[runner] sync: did not land (failure ${ctx.syncConsecutiveFailures}/${MAX_CONSECUTIVE_SYNC_FAILURES}) — ${info.reason}. Local commit(s) kept; nothing pushed.`);
	if (ctx.syncConsecutiveFailures < MAX_CONSECUTIVE_SYNC_FAILURES) return { outcome: 'failed' };
	const record = await writeSyncBlocked(ctx.ticketsDir, info);
	return { outcome: 'blocked', record };
}

/**
 * Startup sweep: if a prior run left `.sync-blocked`, retry before picking any ticket. Success
 * clears the file and returns `{ blocked: false }`. A conflict that recurs updates the file (not
 * a fresh one — `writeSyncBlocked` preserves `firstBlockedAt`) and returns `{ blocked: true,
 * record }` so the caller can exit without touching the board. Nobody deletes the file by hand;
 * restarting tess IS the retry.
 */
export async function sweepSyncBlocked(ctx, { agentRunner } = {}) {
	const { ticketsDir, opts } = ctx;
	const existing = await readSyncBlocked(ticketsDir);
	if (!existing) return { blocked: false };

	// A run with sync disabled for itself (`--no-commit`/`--no-sync`) has no way to verify
	// whether the block is still real, and clearing the file on its say-so would throw away
	// that information for the next run that DOES sync. Leave the file alone and let this run
	// proceed anyway — it was never going to touch the remote regardless.
	if (opts.noCommit || opts.noSync) {
		console.log('[runner] .sync-blocked present, but sync is disabled for this run (--no-commit/--no-sync) — leaving it as-is and continuing.');
		return { blocked: false };
	}

	console.log(`[runner] .sync-blocked present (blocked since ${existing.firstBlockedAt}, ${existing.attempts} attempt(s)) — retrying before picking any ticket.`);
	// The startup retry isn't attributable to a specific ticket, and a prior failed attempt may
	// already have spent the whole in-run failure budget conceptually — but this is a fresh
	// process, so the streak starts at 0 and one more failure here writes straight back to the
	// same file (attempts increments, firstBlockedAt is preserved) rather than resetting the clock.
	ctx.syncConsecutiveFailures = MAX_CONSECUTIVE_SYNC_FAILURES - 1;
	const result = await syncAfterTicket(ctx, { ticket: null, agentRunner });
	if (result.outcome === 'pushed' || result.outcome === 'nothing-to-sync' || result.outcome === 'no-upstream') {
		await clearSyncBlocked(ticketsDir);
		console.log('[runner] .sync-blocked resolved — cleared, continuing startup.');
		return { blocked: false };
	}
	return { blocked: true, record: result.record ?? await readSyncBlocked(ticketsDir) };
}
