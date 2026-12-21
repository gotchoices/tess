/**
 * The commits that carry one stage's work on one ticket, read from git
 * history.  The review prompt (lib/prompt.mjs) lists the implement stage's, so
 * a reviewer reads the whole change rather than its last commit.
 *
 * A stage's work usually lands in the one commit the runner makes when the
 * stage finishes, `ticket(<stage>): <slug>` (lib/git.mjs `commitTicket`).  An
 * interrupted run splits it.  The timed-out and agent-error paths commit the
 * whole tree with the resume note, as `tess: <verb> on <slug> — added resume
 * note` (lib/run-ticket.mjs `persistResumeNote`), and the clean-tree reconcile
 * commits an interrupted agent's residue as `ticket(<stage>): <slug> (partial —
 * …)` (lib/git.mjs `salvageMessage`).  The run that resumes commits only what
 * it changed itself, so the finishing commit alone can show none of the code.
 *
 * Walking back from the newest commit of `stage` — its finishing commit, or a
 * resume note when the agent errored after writing its handoff — each resume
 * note and salvage of the same stage belongs to it, up to the next finishing
 * commit of any stage: the one that brought the ticket into `stage`, or an
 * earlier pass through it.  A resume note's subject does not name its stage,
 * so its stage is read from the ticket file it wrote.
 */

import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { parseSlug } from './tickets.mjs';

const execFileAsync = promisify(execFile);

/** Starts each commit's block in the log; a `--name-only` line is a path, which never starts with `--`. */
const COMMIT_MARKER = '--tess-commit ';

const escapeRegExp = text => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** `{ hash, subject, paths }` per commit, in the log's (newest-first) order. */
function parseLog(log) {
	const commits = [];
	for (const line of log.split(/\r?\n/)) {
		if (line.startsWith(COMMIT_MARKER)) {
			const rest = line.slice(COMMIT_MARKER.length);
			const space = rest.indexOf(' ');
			commits.push({ hash: rest.slice(0, space), subject: rest.slice(space + 1), paths: [] });
		} else if (line.trim() !== '' && commits.length > 0) {
			commits.at(-1).paths.push(line);
		}
	}
	return commits;
}

/**
 * The commits of `stage`'s latest pass over `slug`, oldest first, from `git log
 * --name-only` text in the format `stageCommits` asks for (paths relative to the
 * tickets directory).  Empty when the log holds no commit of `stage`.
 */
export function stageCommitsFromLog(log, slug, stage) {
	const name = escapeRegExp(slug);
	// A slug is followed by the end of the subject or a space, so `foo` never matches `foo-bar`'s commits.
	const stageCommit = new RegExp(`^ticket\\((\\w+)\\): ${name}(?=$|\\s)( \\(partial\\b)?`);
	const resumeNote = new RegExp(`^tess: .+ on ${name} — added resume note$`);
	const wroteTicketIn = (commit, where) => commit.paths.some(path => path.startsWith(`${where}/`)
		&& !path.slice(where.length + 1).includes('/') && parseSlug(path) === slug);

	const picked = [];
	for (const commit of parseLog(log)) {
		const match = stageCommit.exec(commit.subject);
		const finishes = match != null && match[2] == null;
		if (picked.length > 0 && finishes) break;
		const ofStage = match != null ? match[1] === stage : resumeNote.test(commit.subject) && wroteTicketIn(commit, stage);
		if (ofStage) picked.push(commit);
	}
	return picked.reverse().map(({ hash, subject }) => ({ hash, subject }));
}

/**
 * `stageCommitsFromLog` over the history of the repository holding
 * `ticketsDir`, read with one `git log` run there.  Empty when git fails (not a
 * repository, no commits yet); the caller says what that costs.
 */
export async function stageCommits(ticketsDir, slug, stage) {
	let log;
	try {
		// `-F --grep` narrows the walk to commits whose message names the slug anywhere (SiteCAD,
		// 2026-12-21: 0.1 s over its whole history); `stageCommitsFromLog` reads only their subjects.
		({ stdout: log } = await execFileAsync('git', [
			'-c', 'core.quotePath=false',
			'log', '-F', `--grep=${slug}`, '--relative', '--name-only', `--format=${COMMIT_MARKER}%H %s`,
		], { cwd: ticketsDir, encoding: 'utf-8', maxBuffer: 64 * 1024 * 1024 }));
	} catch {
		return [];
	}
	return stageCommitsFromLog(log, slug, stage);
}
