/**
 * Tests for the per-ticket sync (lib/sync.mjs). Each case builds real throwaway git repos in the
 * OS temp dir — a bare "origin" plus one or two clones — and drives `syncAfterTicket` /
 * `sweepSyncBlocked` against them. The resolve agent itself is never really invoked: `agentRunner`
 * is injected with a fake that edits the working tree the way a real resolve turn would, so the
 * git-state verification in `runResolveAgent` (no remaining conflict markers, exit code) is
 * exercised for real.
 *
 *   cd tess && node --test scripts/lib/sync.test.mjs
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { execSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, rmSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

import {
	syncAfterTicket, sweepSyncBlocked, readSyncBlocked, upstreamRef, splitUpstream,
	conflictedFiles, findSplitRaces, MAX_CONSECUTIVE_SYNC_FAILURES,
} from './sync.mjs';

// ── fixtures ────────────────────────────────────────────────────────────────

function run(cwd, cmd) {
	return execSync(cmd, { cwd, encoding: 'utf-8', stdio: 'pipe' });
}

function makeBareOrigin(t) {
	const dir = mkdtempSync(join(tmpdir(), 'tess-sync-origin-'));
	run(dir, 'git init -q --bare -b dev');
	t.after(() => { try { rmSync(dir, { recursive: true, force: true, maxRetries: 5 }); } catch { /* windows locks .git objects */ } });
	return dir;
}

/** Clone `originDir` into a fresh temp dir, with user/email set and `dev` tracked. */
function makeClone(t, originDir, label) {
	const dir = mkdtempSync(join(tmpdir(), `tess-sync-${label}-`));
	run(dir, `git clone -q "${originDir}" .`);
	run(dir, 'git config user.email tess@example.invalid');
	run(dir, 'git config user.name "tess test"');
	run(dir, 'git config commit.gpgsign false');
	t.after(() => { try { rmSync(dir, { recursive: true, force: true, maxRetries: 5 }); } catch { /* windows locks .git objects */ } });
	return dir;
}

/** Seed the bare origin with one commit on `dev`, via a throwaway seed clone. */
function seedOrigin(t, originDir, files) {
	const seed = makeClone(t, originDir, 'seed-tmp');
	for (const [name, content] of Object.entries(files)) writeFile(seed, name, content);
	run(seed, 'git add -A');
	run(seed, 'git commit -q -m seed');
	run(seed, 'git push -q origin dev');
}

function writeFile(dir, name, content) {
	mkdirSync(join(dir, name, '..'), { recursive: true });
	writeFileSync(join(dir, name), content);
}

function commit(dir, message) {
	run(dir, 'git add -A');
	run(dir, `git commit -q -m "${message}"`);
}

const headSha = dir => run(dir, 'git rev-parse HEAD').trim();
const originLog = originDir => run(originDir, 'git log --reverse --format=%s dev').trim().split('\n');

function makeCtx(repoRoot, overrides = {}) {
	const ticketsDir = join(repoRoot, 'tickets');
	const logsDir = join(ticketsDir, '.logs');
	mkdirSync(logsDir, { recursive: true });
	return {
		repoRoot,
		ticketsDir,
		opts: { agent: 'fake', noCommit: false, noSync: false, ...overrides.opts },
		tessVersion: 'test',
		logsDir,
	};
}

const fakeTicket = { stage: 'implement', slug: 'example-ticket', file: 'example-ticket.md' };

// ── upstreamRef / splitUpstream ──────────────────────────────────────────────

test('upstreamRef reads the tracked remote branch; null with none configured', (t) => {
	const origin = makeBareOrigin(t);
	seedOrigin(t, origin, { 'a.txt': 'a\n' });
	const clone = makeClone(t, origin, 'a');
	assert.equal(upstreamRef(clone), 'origin/dev');

	run(clone, 'git checkout -q -b no-upstream-branch'); // a fresh local branch tracks nothing by default
	assert.equal(upstreamRef(clone), null);
});

test('splitUpstream splits on the first slash only', () => {
	assert.deepEqual(splitUpstream('origin/dev'), { remote: 'origin', branch: 'dev' });
	assert.deepEqual(splitUpstream('origin/feature/x'), { remote: 'origin', branch: 'feature/x' });
});

// ── clean sync, no conflict ──────────────────────────────────────────────────

test('syncAfterTicket pushes a clean commit and resets the failure counter', async (t) => {
	const origin = makeBareOrigin(t);
	seedOrigin(t, origin, { 'a.txt': 'a\n' });
	const clone = makeClone(t, origin, 'a');
	writeFile(clone, 'b.txt', 'b\n');
	commit(clone, 'ticket(implement): example-ticket');
	const ctx = makeCtx(clone);
	ctx.syncConsecutiveFailures = 2; // simulate prior failures; a clean push must reset this

	const result = await syncAfterTicket(ctx, { ticket: fakeTicket });

	assert.equal(result.outcome, 'pushed');
	assert.equal(ctx.syncConsecutiveFailures, 0);
	assert.deepEqual(originLog(origin), ['seed', 'ticket(implement): example-ticket']);
	assert.equal(headSha(clone), run(origin, 'git rev-parse dev').trim());
});

test('syncAfterTicket is a no-op with --no-commit or --no-sync, and with no upstream', async (t) => {
	const origin = makeBareOrigin(t);
	seedOrigin(t, origin, { 'a.txt': 'a\n' });
	const clone = makeClone(t, origin, 'a');
	writeFile(clone, 'b.txt', 'b\n');
	commit(clone, 'ticket(implement): example-ticket');

	assert.equal((await syncAfterTicket(makeCtx(clone, { opts: { noCommit: true } }))).outcome, 'skipped');
	assert.equal((await syncAfterTicket(makeCtx(clone, { opts: { noSync: true } }))).outcome, 'skipped');

	run(clone, 'git branch --unset-upstream');
	assert.equal((await syncAfterTicket(makeCtx(clone))).outcome, 'no-upstream');
	// Nothing was pushed in any of the three cases.
	assert.deepEqual(originLog(origin), ['seed']);
});

test('syncAfterTicket reports nothing-to-sync when there are no unpushed commits', async (t) => {
	const origin = makeBareOrigin(t);
	seedOrigin(t, origin, { 'a.txt': 'a\n' });
	const clone = makeClone(t, origin, 'a');
	const result = await syncAfterTicket(makeCtx(clone));
	assert.equal(result.outcome, 'nothing-to-sync');
});

test('syncAfterTicket rebases a non-conflicting upstream advance before pushing', async (t) => {
	const origin = makeBareOrigin(t);
	seedOrigin(t, origin, { 'a.txt': 'a\n' });
	const clone = makeClone(t, origin, 'a');

	// Someone else lands a commit on a different file while our ticket is in flight.
	const other = makeClone(t, origin, 'other');
	writeFile(other, 'c.txt', 'c\n');
	commit(other, 'other work');
	run(other, 'git push -q origin dev');

	writeFile(clone, 'b.txt', 'b\n');
	commit(clone, 'ticket(implement): example-ticket');

	const result = await syncAfterTicket(makeCtx(clone), { ticket: fakeTicket });
	assert.equal(result.outcome, 'pushed');
	assert.deepEqual(originLog(origin), ['seed', 'other work', 'ticket(implement): example-ticket']);
	assert.ok(existsSync(join(clone, 'c.txt')), 'rebased in the other side\'s file');
});

// ── conflict → resolve agent ─────────────────────────────────────────────────

/** A fake `agentRunner` that resolves every currently-conflicted file to `content`, `git add`s it, and exits 0. */
function fakeResolver(content) {
	return async (_agent, _prompt, cwd) => {
		for (const f of conflictedFiles(cwd)) {
			writeFileSync(join(cwd, f), content);
			run(cwd, `git add -- "${f}"`);
		}
		return { exitCode: 0 };
	};
}

/** A fake `agentRunner` that reports success without actually resolving anything. */
async function lyingResolver() {
	return { exitCode: 0 };
}

/** A fake `agentRunner` that reports it gave up. */
async function givingUpResolver() {
	return { exitCode: 1 };
}

function makeConflict(t, origin) {
	seedOrigin(t, origin, { 'shared.txt': 'base\n' });
	const clone = makeClone(t, origin, 'a');

	const other = makeClone(t, origin, 'other');
	writeFileSync(join(other, 'shared.txt'), 'their change\n');
	commit(other, 'their change');
	run(other, 'git push -q origin dev');

	writeFileSync(join(clone, 'shared.txt'), 'our change\n');
	commit(clone, 'ticket(implement): example-ticket');
	return clone;
}

test('syncAfterTicket resolves a real conflict via the resolve agent and pushes', async (t) => {
	const origin = makeBareOrigin(t);
	const clone = makeConflict(t, origin);

	const result = await syncAfterTicket(makeCtx(clone), { ticket: fakeTicket, agentRunner: fakeResolver('resolved\n') });

	assert.equal(result.outcome, 'pushed');
	assert.equal(readFileSync(join(clone, 'shared.txt'), 'utf-8'), 'resolved\n');
	assert.deepEqual(originLog(origin), ['seed', 'their change', 'ticket(implement): example-ticket']);
	assert.deepEqual(conflictedFiles(clone), []);
	assert.ok(!existsSync(join(clone, '.git', 'rebase-merge')) && !existsSync(join(clone, '.git', 'rebase-apply')), 'rebase finished, not left mid-flight');
});

test('syncAfterTicket aborts and keeps the local commit when the resolve agent cannot actually resolve it', async (t) => {
	const origin = makeBareOrigin(t);
	const clone = makeConflict(t, origin);
	const localHead = headSha(clone);

	const result = await syncAfterTicket(makeCtx(clone), { ticket: fakeTicket, agentRunner: givingUpResolver });

	assert.equal(result.outcome, 'failed');
	assert.equal(headSha(clone), localHead, 'local commit preserved, not rewritten');
	assert.deepEqual(originLog(origin), ['seed', 'their change'], 'nothing pushed');
	assert.deepEqual(conflictedFiles(clone), [], 'rebase was aborted, not left conflicted');
	assert.ok(!existsSync(join(clone, '.git', 'rebase-merge')));
});

test('syncAfterTicket distrusts an exit-0 resolver that left conflict markers unresolved', async (t) => {
	const origin = makeBareOrigin(t);
	const clone = makeConflict(t, origin);
	const localHead = headSha(clone);

	const result = await syncAfterTicket(makeCtx(clone), { ticket: fakeTicket, agentRunner: lyingResolver });

	assert.equal(result.outcome, 'failed');
	assert.equal(headSha(clone), localHead);
	assert.deepEqual(originLog(origin), ['seed', 'their change']);
});

// ── an edit to a ticket the other side moved on ──────────────────────────────

const CARRIED_HEADING = '## Added while this stage was running, may not be built';
const TICKET_X = 'description: x\n----\nFirst requirement.\nSecond requirement.\n';
/** An edit of `TICKET_X` that leaves too little of it for git to see a rename. */
const REWRITTEN_X = 'description: what x is really for\nfiles: c.mjs, d.mjs\n----\nEverything said here before is replaced.\nThird requirement.\n';
/** Long enough that git sees a rename when a stage moves it and changes one line of it (`builtX`). */
const LONG_X = 'description: x\nfiles: a.mjs\n----\nFirst requirement.\nSecond requirement.\nThe limit is forty.\nNothing else changes.\nThe readme says so.\n';
/** What a stage makes of `LONG_X` that rewrites one requirement's line. */
const builtX = which => LONG_X.replace(`${which} requirement.`, `${which} requirement: built and tested.`);
/** An edit of `LONG_X` that conflicts with `builtX('Second')`. */
const BESIDE_SECOND = LONG_X.replace('Second requirement.\n', 'Second requirement.\nThird requirement.\n');
/** What a stage writes for its successor: too little in common with `TICKET_X` for git to see a rename. */
const handoff = stage => `description: ${stage} of x\nfiles: a.mjs, b.mjs\n----\n# What the ${stage} handoff says\n\nBuilt and tested; three gaps are listed below.\n`;

/** Replace `tickets/<from>` by the files in `to` (tickets-relative path → content), as one stage commit. */
function advance(dir, from, to, message) {
	rmSync(join(dir, 'tickets', from));
	for (const [path, content] of Object.entries(to)) writeFile(dir, `tickets/${path}`, content);
	commit(dir, message);
}

/** `implement/x.md` on the origin, the other side's `theirs(dir)` commits pushed, and our `ours(dir)` commits in flight. */
function makeEditRace(t, origin, { theirs, ours, seed = {} }) {
	seedOrigin(t, origin, { 'tickets/implement/x.md': TICKET_X, ...seed });
	const clone = makeClone(t, origin, 'a');
	const other = makeClone(t, origin, 'other');
	theirs(other);
	run(other, 'git push -q origin dev');
	ours(clone);
	return clone;
}

/** Commit `text` as the new content of `implement/x.md`. */
const editX = (text, message = 'tickets: x gains a requirement') => dir => {
	writeFile(dir, 'tickets/implement/x.md', text);
	commit(dir, message);
};

/** Commit `text` as `implement/1-x.md` in place of `implement/x.md`. */
const renumberX = text => dir => advance(dir, 'implement/x.md', { 'implement/1-x.md': text }, 'tickets: x gains a requirement');

const readTicket = (dir, path) => readFileSync(join(dir, 'tickets', path), 'utf-8');
const originFiles = originDir => run(originDir, 'git ls-tree -r --name-only dev -- tickets').trim().split('\n').filter(f => !f.includes('/.logs/'));

/** Assert `file` is `before` followed by one carried-edit section holding exactly `diff`, and naming `source`. */
function assertCarried(file, before, source, diff, fence = '```') {
	assert.equal(file, [
		before,
		CARRIED_HEADING,
		'',
		`Made to \`tickets/implement/x.md\` while the text above was being written, so its author did not see it: ${source}. Check each point against the code. A changed header line has not been applied above.`,
		'',
		`${fence}diff`,
		...diff,
		fence,
		'',
	].join('\n'));
}

async function noResolver() {
	throw new Error('no resolve turn should run');
}

/** The new ticket a deciding turn files for the edit made at `path`. */
const refiled = path => ({ 'fix/x-third-requirement.md': `description: y\n----\nAdded to \`tickets/${path}\` as it was finished: the third requirement.\n` });

/** A deciding turn that writes `refiled(path)`, and the prompts it was given. */
function refilingResolver(path) {
	const prompts = [];
	const resolver = async (_agent, prompt, cwd) => {
		prompts.push(prompt);
		for (const [name, content] of Object.entries(refiled(path))) writeFile(cwd, `tickets/${name}`, content);
		return { exitCode: 0 };
	};
	return { resolver, prompts };
}

test('an upstream edit of a ticket our stage moved on is carried into the new file with no resolve turn', async (t) => {
	// regression: 2026-12-24, SiteCAD — a requirement added to an implement ticket while it was being
	// built was dropped when the resolve turn removed the old copy.
	const origin = makeBareOrigin(t);
	const clone = makeEditRace(t, origin, {
		theirs: editX(`${TICKET_X}A third, with a sample:\n\`\`\`\`md\nsample\n\`\`\`\`\n`),
		ours: dir => advance(dir, 'implement/x.md', { 'review/x.md': handoff('implement') }, 'ticket(implement): x'),
	});
	const editSha = run(origin, 'git log -1 --format=%h dev').trim();

	const result = await syncAfterTicket(makeCtx(clone), { ticket: fakeTicket, agentRunner: noResolver });

	assert.equal(result.outcome, 'pushed');
	assert.deepEqual(originFiles(origin), ['tickets/review/x.md']);
	assertCarried(readTicket(clone, 'review/x.md'), handoff('implement'), `\`${editSha}\` tickets: x gains a requirement`,
		['+A third, with a sample:', '+````md', '+sample', '+````'], '`````');
});

test('our edit of a ticket the upstream moved on is carried too, a removed line included', async (t) => {
	// Our commit is cited by subject alone: the rebase is about to give it another hash.
	const origin = makeBareOrigin(t);
	const clone = makeEditRace(t, origin, {
		theirs: dir => advance(dir, 'implement/x.md', { 'review/2-x.md': handoff('implement') }, 'ticket(implement): x'),
		ours: editX(TICKET_X.replace('Second requirement.\n', ''), 'ticket(review): y'),
	});

	const result = await syncAfterTicket(makeCtx(clone), { ticket: fakeTicket, agentRunner: noResolver });

	assert.equal(result.outcome, 'pushed');
	assert.deepEqual(originFiles(origin), ['tickets/review/2-x.md']);
	assertCarried(readTicket(clone, 'review/2-x.md'), handoff('implement'), 'ticket(review): y', ['-Second requirement.']);
});

test('an edit that also renumbered the ticket file is carried', async (t) => {
	// git pairs the renumbering as a rename and reports modify/delete on the new number, a path our
	// commit never had.
	const origin = makeBareOrigin(t);
	const clone = makeEditRace(t, origin, {
		theirs: dir => advance(dir, 'implement/x.md', { 'implement/1-x.md': `${TICKET_X}Third requirement.\n` }, 'tickets: x goes first'),
		ours: dir => advance(dir, 'implement/x.md', { 'review/x.md': handoff('implement') }, 'ticket(implement): x'),
	});

	const result = await syncAfterTicket(makeCtx(clone), { ticket: fakeTicket, agentRunner: noResolver });

	assert.equal(result.outcome, 'pushed');
	assert.deepEqual(originFiles(origin), ['tickets/review/x.md']);
	assert.match(readTicket(clone, 'review/x.md'), /^\+Third requirement\.$/m);
});

test('a code conflict beside the ticket goes to the resolve turn alone', async (t) => {
	const origin = makeBareOrigin(t);
	const clone = makeEditRace(t, origin, {
		seed: { 'shared.txt': 'base\n' },
		theirs: dir => {
			writeFile(dir, 'shared.txt', 'their change\n');
			editX(`${TICKET_X}Third requirement.\n`)(dir);
		},
		ours: dir => {
			writeFile(dir, 'shared.txt', 'our change\n');
			advance(dir, 'implement/x.md', { 'review/x.md': handoff('implement') }, 'ticket(implement): x');
		},
	});
	const seen = [];
	const resolver = async (agent, prompt, cwd) => {
		seen.push(...conflictedFiles(cwd));
		assert.doesNotMatch(prompt, /implement\/x\.md/);
		return await fakeResolver('resolved\n')(agent, prompt, cwd);
	};

	const result = await syncAfterTicket(makeCtx(clone), { ticket: fakeTicket, agentRunner: resolver });

	assert.equal(result.outcome, 'pushed');
	assert.deepEqual(seen, ['shared.txt']);
	assert.match(readTicket(clone, 'review/x.md'), /^\+Third requirement\.$/m);
});

/**
 * Each case leaves the edit no ticket the runner can put it in by itself. `edit` is the upstream's
 * edit of a ticket that held `seed`, and leaves it at `path`; `to` is what our stage wrote in place
 * of `implement/x.md`; `keep` is what a deciding turn writes to keep the edit.
 */
const NEEDS_JUDGMENT = [
	{
		name: 'finished',
		to: { 'complete/x.md': handoff('review') },
		keep: refiled('implement/x.md'),
	},
	{
		name: 'split',
		to: { 'implement/x-one.md': 'description: one\n----\nThe first half.\n', 'implement/x-two.md': 'description: two\n----\nThe second half.\n' },
		keep: { 'implement/x-two.md': 'description: two\n----\nThe second half.\n\nFrom `tickets/implement/x.md`: the third requirement.\n' },
	},
	{
		// regression: SiteCAD, 2026-11 — git took the move for a rename and merged three edits into
		// finished tickets, with no conflict and no turn.
		name: 'finished, with most of its text kept',
		seed: LONG_X,
		edit: editX(`${LONG_X}Third requirement.\n`),
		to: { 'complete/x.md': builtX('First') },
		keep: refiled('implement/x.md'),
	},
	{
		name: 'finished, by an edit that renumbered and rewrote the file',
		edit: renumberX(REWRITTEN_X),
		path: 'implement/1-x.md',
		to: { 'complete/x.md': handoff('review') },
		keep: refiled('implement/1-x.md'),
	},
	{
		name: 'finished, with the edit beside a line the stage changed',
		seed: LONG_X,
		edit: editX(BESIDE_SECOND),
		to: { 'complete/x.md': builtX('Second') },
		keep: refiled('implement/x.md'),
	},
	{
		name: 'finished, with most of its text kept, by an edit that also renumbered it',
		seed: LONG_X,
		edit: renumberX(`${LONG_X}Third requirement.\n`),
		path: 'implement/1-x.md',
		to: { 'complete/x.md': builtX('First') },
		keep: refiled('implement/1-x.md'),
	},
];
for (const { name, seed = TICKET_X, edit = editX(`${TICKET_X}Third requirement.\n`), path: editedPath = 'implement/x.md', to, keep } of NEEDS_JUDGMENT) {
	const makeCase = (t, origin) => makeEditRace(t, origin, {
		seed: { 'tickets/implement/x.md': seed },
		theirs: edit,
		ours: dir => advance(dir, 'implement/x.md', to, 'ticket(implement): x'),
	});

	test(`a deciding turn that writes nothing for the edit is refused: ticket ${name}`, async (t) => {
		const origin = makeBareOrigin(t);
		const clone = makeCase(t, origin);
		const localHead = headSha(clone);
		const ctx = makeCtx(clone);
		ctx.syncConsecutiveFailures = MAX_CONSECUTIVE_SYNC_FAILURES - 1; // so that this one failure records its reason

		const result = await syncAfterTicket(ctx, { ticket: fakeTicket, agentRunner: lyingResolver });

		assert.equal(result.outcome, 'blocked');
		assert.ok(result.record.reason.includes(`tickets/${editedPath}`), result.record.reason);
		assert.equal(headSha(clone), localHead, 'local commit preserved, not rewritten');
		assert.deepEqual(originLog(origin), ['seed', 'tickets: x gains a requirement'], 'nothing pushed');
	});

	test(`a deciding turn that writes the edit elsewhere is accepted, though left unstaged: ticket ${name}`, async (t) => {
		const origin = makeBareOrigin(t);
		const clone = makeCase(t, origin);
		let prompt = '';
		const resolver = async (_agent, p, cwd) => {
			prompt = p;
			for (const [path, content] of Object.entries(to)) assert.equal(readTicket(cwd, path), content, `${path} is what the stage wrote`);
			for (const [path, content] of Object.entries(keep)) writeFile(cwd, `tickets/${path}`, content);
			return { exitCode: 0 };
		};

		const result = await syncAfterTicket(makeCtx(clone), { ticket: fakeTicket, agentRunner: resolver });

		assert.equal(result.outcome, 'pushed');
		assert.match(prompt, /^\+Third requirement\.$/m);
		for (const path of Object.keys(to)) assert.ok(prompt.includes(`\`tickets/${path}\``), `the prompt says where the ticket went: ${path}`);
		const expected = { ...to, ...keep };
		assert.deepEqual(originFiles(origin), Object.keys(expected).map(path => `tickets/${path}`).sort());
		for (const [path, content] of Object.entries(expected)) assert.equal(run(origin, `git show dev:tickets/${path}`), content);
	});
}

test('our edit of a ticket the upstream finished goes to a deciding turn', async (t) => {
	const origin = makeBareOrigin(t);
	const clone = makeEditRace(t, origin, {
		seed: { 'tickets/implement/x.md': LONG_X },
		theirs: dir => advance(dir, 'implement/x.md', { 'complete/x.md': builtX('First') }, 'ticket(review): x'),
		ours: editX(`${LONG_X}Third requirement.\n`, 'ticket(review): y'),
	});
	const { resolver, prompts } = refilingResolver('implement/x.md');

	const result = await syncAfterTicket(makeCtx(clone), { ticket: fakeTicket, agentRunner: resolver });

	assert.equal(result.outcome, 'pushed');
	assert.equal(prompts.length, 1);
	assert.match(prompts[0], /^\+Third requirement\.$/m);
	assert.deepEqual(originFiles(origin), ['tickets/complete/x.md', 'tickets/fix/x-third-requirement.md']);
	assert.equal(readTicket(clone, 'complete/x.md'), builtX('First'));
});

test('an edit git merged into a live ticket stays there, and another ticket of the same commit gets its own carried', async (t) => {
	const origin = makeBareOrigin(t);
	const ticketY = TICKET_X.replace('description: x', 'description: y');
	const clone = makeEditRace(t, origin, {
		seed: { 'tickets/implement/x.md': LONG_X, 'tickets/implement/y.md': ticketY },
		theirs: dir => {
			writeFile(dir, 'tickets/implement/y.md', `${ticketY}Fourth requirement.\n`);
			editX(`${LONG_X}Third requirement.\n`)(dir);
		},
		ours: dir => {
			rmSync(join(dir, 'tickets/implement/y.md'));
			writeFile(dir, 'tickets/review/y.md', handoff('implement'));
			advance(dir, 'implement/x.md', { 'review/x.md': builtX('First') }, 'ticket(implement): x and y');
		},
	});

	const result = await syncAfterTicket(makeCtx(clone), { ticket: fakeTicket, agentRunner: noResolver });

	assert.equal(result.outcome, 'pushed');
	assert.equal(readTicket(clone, 'review/x.md'), `${builtX('First')}Third requirement.\n`);
	const y = readTicket(clone, 'review/y.md');
	assert.ok(y.startsWith(`${handoff('implement')}\n${CARRIED_HEADING}\n`), y);
	assert.match(y, /^\+Fourth requirement\.$/m);
});

test('an edit the finishing stage had seen starts no turn', async (t) => {
	const origin = makeBareOrigin(t);
	const clone = makeEditRace(t, origin, {
		theirs: editX(`${TICKET_X}Third requirement.\n`),
		ours: dir => {
			run(dir, 'git fetch -q origin dev');
			run(dir, 'git cherry-pick -x FETCH_HEAD'); // `-x`: without it a pick made in the same second is the very same commit
			advance(dir, 'implement/x.md', { 'complete/x.md': handoff('review') }, 'ticket(review): x');
		},
	});

	const result = await syncAfterTicket(makeCtx(clone), { ticket: fakeTicket, agentRunner: noResolver });

	assert.equal(result.outcome, 'pushed');
	assert.equal(readTicket(clone, 'complete/x.md'), handoff('review'));
});

test('a push that loses its race after a deciding turn does not ask about the edit again', async (t) => {
	const origin = makeBareOrigin(t);
	const clone = makeEditRace(t, origin, {
		theirs: editX(`${TICKET_X}Third requirement.\n`),
		ours: dir => advance(dir, 'implement/x.md', { 'complete/x.md': handoff('review') }, 'ticket(review): x'),
	});
	const third = makeClone(t, origin, 'third');
	const { resolver, prompts } = refilingResolver('implement/x.md');
	const racedResolver = async (...args) => {
		writeFile(third, 'c.txt', 'c\n');
		commit(third, 'other work');
		run(third, 'git push -q origin dev');
		return await resolver(...args);
	};

	const result = await syncAfterTicket(makeCtx(clone), { ticket: fakeTicket, agentRunner: racedResolver });

	assert.equal(result.outcome, 'pushed');
	assert.equal(prompts.length, 1);
	assert.ok(originLog(origin).includes('other work'));
});

test('a deciding turn that puts the old file back beside the finished ticket is refused', async (t) => {
	// Two copies of one slug: the duplicate-slug turn would take the old one for stale and delete it with the edit.
	const origin = makeBareOrigin(t);
	const clone = makeEditRace(t, origin, {
		theirs: editX(`${TICKET_X}Third requirement.\n`),
		ours: dir => advance(dir, 'implement/x.md', { 'complete/x.md': handoff('review') }, 'ticket(review): x'),
	});
	const localHead = headSha(clone);
	let turns = 0;
	const resolver = async (_agent, _prompt, cwd) => {
		turns++;
		if (turns === 1) writeFile(cwd, 'tickets/implement/x.md', `${TICKET_X}Third requirement.\n`);
		else rmSync(join(cwd, 'tickets/implement/x.md'));
		return { exitCode: 0 };
	};

	const result = await syncAfterTicket(makeCtx(clone), { ticket: fakeTicket, agentRunner: resolver });

	assert.equal(result.outcome, 'failed');
	assert.equal(turns, 1);
	assert.equal(headSha(clone), localHead);
	assert.ok(!existsSync(join(clone, 'tickets/implement/x.md')));
});

test('a ticket somebody is writing in the checkout survives a sync that carries an edit and then fails', async (t) => {
	const origin = makeBareOrigin(t);
	const clone = makeEditRace(t, origin, {
		theirs: dir => {
			writeFile(dir, 'tickets/fix/y.md', 'description: y\n----\nFrom the upstream.\n');
			editX(`${TICKET_X}Third requirement.\n`)(dir);
		},
		ours: dir => {
			writeFile(dir, 'tickets/plan/y.md', 'description: y\n----\nFrom this checkout.\n');
			advance(dir, 'implement/x.md', { 'review/x.md': handoff('implement') }, 'ticket(implement): x');
		},
	});
	writeFile(clone, 'tickets/backlog/draft.md', 'description: a draft\n');

	const result = await syncAfterTicket(makeCtx(clone), { ticket: fakeTicket, agentRunner: givingUpResolver }); // the duplicate `y` fails it

	assert.equal(result.outcome, 'failed');
	assert.equal(readTicket(clone, 'backlog/draft.md'), 'description: a draft\n');
});

test('an edit that renumbered a live ticket and rewrote most of it is carried with no turn', async (t) => {
	const origin = makeBareOrigin(t);
	const clone = makeEditRace(t, origin, {
		theirs: renumberX(REWRITTEN_X),
		ours: dir => advance(dir, 'implement/x.md', { 'review/x.md': handoff('implement') }, 'ticket(implement): x'),
	});

	const result = await syncAfterTicket(makeCtx(clone), { ticket: fakeTicket, agentRunner: noResolver });

	assert.equal(result.outcome, 'pushed');
	assert.deepEqual(originFiles(origin), ['tickets/review/x.md']);
	const x = readTicket(clone, 'review/x.md');
	assert.ok(x.startsWith(`${handoff('implement')}\n${CARRIED_HEADING}\n`), x);
	assert.match(x, /^\+Third requirement\.$/m);
});

test('a live ticket git merged a renumbered edit into, conflict markers included, goes back to its stage\'s text with the edit carried', async (t) => {
	// Two new names for one file: git writes its own merge into both, so not even the stage's side of
	// the conflict is what the stage wrote.
	const origin = makeBareOrigin(t);
	const clone = makeEditRace(t, origin, {
		seed: { 'tickets/implement/x.md': LONG_X },
		theirs: renumberX(BESIDE_SECOND),
		ours: dir => advance(dir, 'implement/x.md', { 'review/x.md': builtX('Second') }, 'ticket(implement): x'),
	});

	const result = await syncAfterTicket(makeCtx(clone), { ticket: fakeTicket, agentRunner: noResolver });

	assert.equal(result.outcome, 'pushed');
	assert.deepEqual(originFiles(origin), ['tickets/review/x.md']);
	const x = readTicket(clone, 'review/x.md');
	assert.ok(x.startsWith(`${builtX('Second')}\n${CARRIED_HEADING}\n`), x);
	assert.match(x, /^\+Third requirement\.$/m);
});

test('two unpushed moves of one ticket that end in complete/ ask one deciding turn about the original edit', async (t) => {
	const origin = makeBareOrigin(t);
	const clone = makeEditRace(t, origin, {
		theirs: editX(`${TICKET_X}Third requirement.\n`),
		ours: dir => {
			advance(dir, 'implement/x.md', { 'review/x.md': handoff('implement') }, 'ticket(implement): x');
			advance(dir, 'review/x.md', { 'complete/x.md': 'Summary: the feature shipped.\n\n## Review findings\n\nNone.\n' }, 'ticket(review): x');
		},
	});
	const { resolver, prompts } = refilingResolver('implement/x.md');

	const result = await syncAfterTicket(makeCtx(clone), { ticket: fakeTicket, agentRunner: resolver });

	assert.equal(result.outcome, 'pushed');
	assert.equal(prompts.length, 1);
	assert.match(prompts[0], /^\+Third requirement\.$/m);
	assert.ok(prompts[0].includes('tickets/implement/x.md'));
	assert.deepEqual(originFiles(origin), ['tickets/complete/x.md', 'tickets/fix/x-third-requirement.md']);
});

test('a ticket both sides moved is not taken for an edit of the old copy', async (t) => {
	// git pairs the upstream's move as a rename and reports modify/delete on the *new* path, which
	// looks the same in the index. Carrying it would fold their review ticket into our blocked one.
	const origin = makeBareOrigin(t);
	const clone = makeEditRace(t, origin, {
		theirs: dir => advance(dir, 'implement/x.md', { 'review/x.md': `${TICKET_X}Built.\n` }, 'ticket(implement): x'),
		ours: dir => advance(dir, 'implement/x.md', { 'blocked/x.md': handoff('implement') }, 'ticket(implement): x'),
	});
	let conflicts = [];
	const resolver = async (_agent, _prompt, cwd) => {
		conflicts = conflictedFiles(cwd);
		return { exitCode: 1 };
	};

	const result = await syncAfterTicket(makeCtx(clone), { ticket: fakeTicket, agentRunner: resolver });

	assert.equal(result.outcome, 'failed');
	assert.deepEqual(conflicts, ['tickets/review/x.md']);
});

// ── post-rebase duplicate-slug gate ──────────────────────────────────────────

/**
 * Two independent, non-conflicting histories that each legitimately create a ticket file for the
 * same slug — one already on `origin/dev`, one in our own unpushed commit. Rebasing ours onto
 * theirs is a plain, non-overlapping file add on each side, so git never flags it as a conflict —
 * exactly the shape `check-ticket-slug-uniqueness.mjs` exists to catch after the fact.
 */
function makeDuplicateSlug(t, origin) {
	seedOrigin(t, origin, { 'seed.txt': 'seed\n' });
	const clone = makeClone(t, origin, 'a');

	const other = makeClone(t, origin, 'other');
	writeFile(other, 'tickets/complete/foo.md', 'description: x\n----\ndone\n');
	commit(other, 'ticket(complete): foo');
	run(other, 'git push -q origin dev');

	writeFile(clone, 'tickets/implement/foo.md', 'description: x\n----\nin progress\n');
	commit(clone, 'ticket(implement): foo');
	return clone;
}

/** A fake `agentRunner` that resolves a post-rebase gate finding by deleting the ticket files at `paths` — it does not commit; the runner does that once the board is confirmed clean. */
function removingResolver(...paths) {
	return async (_agent, _prompt, cwd) => {
		run(cwd, `git rm -q -- ${paths.map(p => `"${p}"`).join(' ')}`);
		return { exitCode: 0 };
	};
}

test('syncAfterTicket catches a clean-rebase duplicate slug, resolves it, and pushes', async (t) => {
	const origin = makeBareOrigin(t);
	const clone = makeDuplicateSlug(t, origin);

	const result = await syncAfterTicket(makeCtx(clone), { ticket: fakeTicket, agentRunner: removingResolver('tickets/implement/foo.md') });

	assert.equal(result.outcome, 'pushed');
	assert.ok(!existsSync(join(clone, 'tickets', 'implement', 'foo.md')), 'stale copy removed');
	assert.ok(existsSync(join(clone, 'tickets', 'complete', 'foo.md')), 'the other side\'s copy kept');
	assert.deepEqual(originLog(origin), ['seed', 'ticket(complete): foo', 'ticket(implement): foo', 'sync: resolve duplicate ticket slug(s) found after implement/example-ticket']);
});

test('syncAfterTicket resets to the pre-rebase commit when a duplicate slug cannot be resolved', async (t) => {
	const origin = makeBareOrigin(t);
	const clone = makeDuplicateSlug(t, origin);
	const localHead = headSha(clone);

	const result = await syncAfterTicket(makeCtx(clone), { ticket: fakeTicket, agentRunner: givingUpResolver });

	assert.equal(result.outcome, 'failed');
	assert.equal(headSha(clone), localHead, 'local commit preserved, not rewritten');
	assert.deepEqual(originLog(origin), ['seed', 'ticket(complete): foo'], 'nothing pushed');
	assert.ok(existsSync(join(clone, 'tickets', 'implement', 'foo.md')), 'working tree restored, not left mid-resolve');
	assert.ok(!existsSync(join(clone, '.git', 'rebase-merge')) && !existsSync(join(clone, '.git', 'rebase-apply')));
});

// ── split race: two checkouts splitting the same ticket differently ─────────

/** One commit of `ticketChanges` output: `changeset('ab12 subject', 'D plan/p.md', 'A implement/c.md')`. */
function changeset(summary, ...changes) {
	return { summary, changes: changes.map(c => { const [status, path] = c.split(' '); return { status, path }; }) };
}

test('findSplitRaces reports a ticket only when each side wrote successors the other did not', () => {
	// docs/DESIGN.md § Per-Ticket Sync: the split-race detection rule and its non-race shapes.
	const rows = [
		{
			name: 'different splits; one side split a child again and implemented a grandchild',
			ours: [changeset('o1 ticket(plan): p', 'D plan/p.md', 'A implement/a1.md', 'A implement/a2.md')],
			theirs: [
				changeset('t1 ticket(plan): p', 'D plan/p.md', 'A plan/b1.md', 'A implement/2-b2.md'),
				changeset('t2 ticket(implement): other', 'D implement/other.md', 'A review/other.md'),
				changeset('t3 ticket(plan): b1', 'D plan/b1.md', 'A implement/b1x.md', 'A implement/b1y.md'),
				changeset('t4 ticket(implement): b1x', 'D implement/b1x.md', 'A review/b1x.md'),
			],
			expected: [{
				parentPath: 'plan/p.md',
				ours: { only: ['a1', 'a2'], landed: false, commits: ['o1 ticket(plan): p'] },
				theirs: { only: ['b1', 'b1x', 'b1y', 'b2'], landed: true, commits: ['t1 ticket(plan): p', 't3 ticket(plan): b1', 't4 ticket(implement): b1x'] },
			}],
		},
		{
			name: 'partly overlapping splits, the shared child under different sequence prefixes',
			ours: [changeset('o1 ticket(plan): p', 'D plan/p.md', 'A implement/c.md', 'A implement/a1.md')],
			theirs: [changeset('t1 ticket(plan): p', 'D plan/p.md', 'A implement/3-c.md', 'A implement/b1.md')],
			expected: [{
				parentPath: 'plan/p.md',
				ours: { only: ['a1'], landed: false, commits: ['o1 ticket(plan): p'] },
				theirs: { only: ['b1'], landed: false, commits: ['t1 ticket(plan): p'] },
			}],
		},
		{
			name: 'the same stage move on both sides',
			ours: [changeset('o1 ticket(implement): x', 'D implement/x.md', 'A review/x.md')],
			theirs: [changeset('t1 ticket(implement): x', 'D implement/x.md', 'A review/x.md')],
			expected: [],
		},
		{
			name: 'the same move, one side also filing a backlog ticket',
			ours: [changeset('o1 ticket(implement): x', 'D implement/x.md', 'A review/x.md', 'A backlog/feat-y.md')],
			theirs: [changeset('t1 ticket(implement): x', 'D implement/x.md', 'A review/x.md')],
			expected: [],
		},
		{
			name: 'both prune sweeps deleting the same completed ticket',
			ours: [changeset('o1 tess: prune', 'D complete/old.md')],
			theirs: [changeset('t1 tess: prune', 'D complete/old.md')],
			expected: [],
		},
		{
			name: 'one side declined the ticket, the other worked it',
			ours: [changeset('o1 decline p', 'D plan/p.md')],
			theirs: [changeset('t1 ticket(plan): p', 'D plan/p.md', 'A implement/p1.md')],
			expected: [],
		},
	];
	const pick = ({ only, landed, commits }) => ({ only, landed, commits });
	for (const { name, ours, theirs, expected } of rows) {
		const races = findSplitRaces(ours, theirs).map(r => ({ parentPath: r.parentPath, ours: pick(r.ours), theirs: pick(r.theirs) }));
		assert.deepEqual(races, expected, name);
	}
});

/** Delete `tickets/plan/parent.md` and add one implement ticket per child, as a plan stage commit. */
function splitParent(dir, children) {
	rmSync(join(dir, 'tickets', 'plan', 'parent.md'));
	for (const child of children) writeFile(dir, `tickets/implement/${child}.md`, `description: ${child}\n----\nbody\n`);
	commit(dir, 'ticket(plan): parent');
}

/**
 * The 2026-11-13 incident: another checkout has pushed its split of `plan/parent.md` into
 * `b1..b3`, and ours split the same ticket into `a1..a4`. Both delete the same file and add
 * differently named ones, so the rebase is clean and the board repeats no slug.
 */
function makeSplitRace(t, origin) {
	seedOrigin(t, origin, { 'tickets/plan/parent.md': 'description: parent\n----\nbody\n' });
	const clone = makeClone(t, origin, 'a');
	const other = makeClone(t, origin, 'other');
	splitParent(other, ['b1', 'b2', 'b3']);
	run(other, 'git push -q origin dev');
	splitParent(clone, ['a1', 'a2', 'a3', 'a4']);
	return clone;
}

const implementFiles = clone => readdirSync(join(clone, 'tickets', 'implement')).sort();

test('syncAfterTicket discards our split when the upstream already holds a different split of the same ticket', async (t) => {
	// regression: self-sync-cant-see-two-checkouts-splitting-the-same-ticket-differently. Neither
	// split has code, so the one already pushed is kept.
	const origin = makeBareOrigin(t);
	const clone = makeSplitRace(t, origin);
	const ours = ['a1', 'a2', 'a3', 'a4'].map(s => `tickets/implement/${s}.md`);

	const result = await syncAfterTicket(makeCtx(clone), { ticket: fakeTicket, agentRunner: removingResolver(...ours) });

	assert.equal(result.outcome, 'pushed');
	assert.deepEqual(originLog(origin), ['seed', 'ticket(plan): parent', 'ticket(plan): parent', 'sync: discard duplicate split of parent found after implement/example-ticket']);
	assert.deepEqual(implementFiles(clone), ['b1.md', 'b2.md', 'b3.md']);
});

test('syncAfterTicket resets to the pre-rebase commit when a split race is left unresolved', async (t) => {
	// A resolve agent that cannot tell the splits apart changes nothing and exits 0 (its prompt
	// says so), so the board check, not the exit code, has to catch it.
	const origin = makeBareOrigin(t);
	const clone = makeSplitRace(t, origin);
	const localHead = headSha(clone);

	const result = await syncAfterTicket(makeCtx(clone), { ticket: fakeTicket, agentRunner: lyingResolver });

	assert.equal(result.outcome, 'failed');
	assert.equal(headSha(clone), localHead, 'local commit preserved, not rewritten');
	assert.deepEqual(originLog(origin), ['seed', 'ticket(plan): parent'], 'nothing pushed');
	assert.deepEqual(implementFiles(clone), ['a1.md', 'a2.md', 'a3.md', 'a4.md'], 'working tree restored');
});

test('a stage move and a prune made identically on both sides are not taken for a split race', async (t) => {
	const origin = makeBareOrigin(t);
	seedOrigin(t, origin, { 'tickets/implement/x.md': 'description: x\n----\nbody\n', 'tickets/complete/old.md': 'description: old\n----\ndone\n' });
	const clone = makeClone(t, origin, 'a');
	const other = makeClone(t, origin, 'other');
	for (const [dir, work] of [[other, 'their work'], [clone, 'our work']]) {
		writeFile(dir, 'tickets/review/x.md', 'description: x\n----\nbody\n');
		rmSync(join(dir, 'tickets', 'implement', 'x.md'));
		commit(dir, 'ticket(implement): x');
		rmSync(join(dir, 'tickets', 'complete', 'old.md'));
		commit(dir, 'tess: prune');
		writeFile(dir, `${work.replace(' ', '-')}.txt`, `${work}\n`);
		commit(dir, work);
	}
	run(other, 'git push -q origin dev');

	const result = await syncAfterTicket(makeCtx(clone), { ticket: fakeTicket, agentRunner: givingUpResolver });

	assert.equal(result.outcome, 'pushed', 'no resolve turn ran');
	assert.deepEqual(originLog(origin), ['seed', 'ticket(implement): x', 'tess: prune', 'their work', 'our work']);
});

// ── submodule checkouts follow a pin the rebase moved ────────────────────────

/** `git submodule` refuses a local-path remote unless told otherwise (CVE-2022-39253). */
const FILE_PROTOCOL = '-c protocol.file.allow=always';

/** A bare origin whose `dev` records the bare origin `subOrigin` as a submodule at `path`. */
function makeOriginWithSubmodule(t, subOrigin, path) {
	const origin = makeBareOrigin(t);
	const seed = makeClone(t, origin, 'seed-sub');
	run(seed, `git ${FILE_PROTOCOL} submodule add -q "${subOrigin}" ${path}`);
	commit(seed, `add ${path}`);
	run(seed, 'git push -q origin dev');
	return origin;
}

/** A bare superproject origin recording a submodule at `lib`; with `nested`, `lib` in turn records
 *  one at `deep`, and `inner.txt` lives there instead. */
function makeSubmoduleOrigin(t, { nested = false } = {}) {
	const leaf = makeBareOrigin(t);
	seedOrigin(t, leaf, { 'inner.txt': 'inner\n' });
	return makeOriginWithSubmodule(t, nested ? makeOriginWithSubmodule(t, leaf, 'deep') : leaf, 'lib');
}

/** `makeClone` with every submodule checked out at its pin and able to commit. */
function makeSubmoduleClone(t, origin, label) {
	const clone = makeClone(t, origin, label);
	run(clone, `git ${FILE_PROTOCOL} submodule update -q --init --recursive`);
	run(clone, 'git submodule foreach -q --recursive "git config user.email tess@example.invalid && git config user.name tess-test && git config commit.gpgsign false"');
	return { clone, lib: join(clone, 'lib') };
}

/** The other runner changes `inner.txt` in the innermost submodule of `levels`, moves every pin
 *  above it, and pushes each level while our ticket is in flight. */
function movePinUpstream(t, origin, levels = ['lib']) {
	const { clone } = makeSubmoduleClone(t, origin, 'other');
	const dirs = levels.map((_, i) => join(clone, ...levels.slice(0, i + 1)));
	writeFile(dirs.at(-1), 'inner.txt', 'newer\n');
	for (const dir of [...dirs.reverse(), clone]) {
		commit(dir, 'move forward');
		run(dir, 'git push -q origin HEAD:dev');
	}
}

test('a sync leaves a submodule checkout that was off the old pin where it is', async (t) => {
	// docs/DESIGN.md § The Clean-Tree Invariant: a checkout not on the pin may be there on purpose.
	const origin = makeSubmoduleOrigin(t);
	const ours = makeSubmoduleClone(t, origin, 'a');
	movePinUpstream(t, origin);
	writeFile(ours.lib, 'inner.txt', 'mid-edit\n');
	commit(ours.lib, 'local lib work');
	const localLib = headSha(ours.lib);
	writeFile(ours.clone, 'b.txt', 'b\n');
	run(ours.clone, 'git add b.txt'); // not `commit`: its `git add -A` would record the local lib commit as the pin
	run(ours.clone, 'git commit -q -m "ticket(implement): example-ticket"');

	const result = await syncAfterTicket(makeCtx(ours.clone), { ticket: fakeTicket });

	assert.equal(result.outcome, 'pushed');
	assert.equal(headSha(ours.lib), localLib);
});

test('a sync whose rebase moves a submodule pin checks out the new pin, nested submodules included, where the checkout sat on the old one', async (t) => {
	// regression: tess-per-ticket-sync-leaves-submodule-checkouts-behind-the-pin. The nested level:
	// a nested checkout left on the old commit is uncommitted content in the followed submodule, so
	// every later commit reports it stranded and the next follow refuses it as dirty.
	const origin = makeSubmoduleOrigin(t, { nested: true });
	const ours = makeSubmoduleClone(t, origin, 'a');
	movePinUpstream(t, origin, ['lib', 'deep']);
	writeFile(ours.clone, 'b.txt', 'b\n');
	commit(ours.clone, 'ticket(implement): example-ticket');

	const result = await syncAfterTicket(makeCtx(ours.clone), { ticket: fakeTicket });

	assert.equal(result.outcome, 'pushed');
	assert.equal(headSha(ours.lib), run(ours.clone, 'git rev-parse HEAD:lib').trim(), 'checkout is on the pin HEAD records');
	assert.equal(run(ours.clone, 'git status --porcelain'), '');
	assert.equal(run(ours.lib, 'git status --porcelain'), '', 'nested checkout is on the pin lib records');
});

// ── post-rebase sync-verify-command ──────────────────────────────────────────

const VERIFY_RULE = '---\nsync-verify-command: node verify.mjs\n---\n';

/** Logs each run's ranges to `.git/verify-runs` (outside the working tree), then fails when `caller.txt` uses a name `api.txt` no longer has. */
const VERIFY_SCRIPT = [
	'import { appendFileSync, existsSync, readFileSync } from \'node:fs\';',
	'appendFileSync(\'.git/verify-runs\', `${process.env.TESS_SYNC_OURS} ${process.env.TESS_SYNC_THEIRS}\\n`);',
	'const read = file => readFileSync(file, \'utf-8\').trim();',
	'if (existsSync(\'caller.txt\') && read(\'caller.txt\') !== read(\'api.txt\')) {',
	'\tconsole.log(`caller.txt uses ${read(\'caller.txt\')}, api.txt has ${read(\'api.txt\')}`);',
	'\tprocess.exit(1);',
	'}',
].join('\n') + '\n';

const verifyRuns = clone => (existsSync(join(clone, '.git', 'verify-runs')) ? readFileSync(join(clone, '.git', 'verify-runs'), 'utf-8').trim().split('\n') : []);

/** A board declaring `node verify.mjs`, the other side's commit of `theirs` pushed, and our ticket commit of `ours` in flight. */
function makeVerifyRace(t, origin, { theirs, ours }) {
	seedOrigin(t, origin, { 'tickets/rules/verify.md': VERIFY_RULE, 'verify.mjs': VERIFY_SCRIPT, 'api.txt': 'old\n' });
	const clone = makeClone(t, origin, 'a');
	const other = makeClone(t, origin, 'other');
	for (const [name, content] of Object.entries(theirs)) writeFile(other, name, content);
	commit(other, 'their change');
	run(other, 'git push -q origin dev');
	for (const [name, content] of Object.entries(ours)) writeFile(clone, name, content);
	commit(clone, 'ticket(implement): example-ticket');
	return clone;
}

test('sync-verify-command does not run when one side changed only tickets', async (t) => {
	const origin = makeBareOrigin(t);
	const clone = makeVerifyRace(t, origin, { theirs: { 'api.txt': 'new\n' }, ours: { 'tickets/implement/foo.md': 'description: x\n----\nbody\n' } });

	const result = await syncAfterTicket(makeCtx(clone), { ticket: fakeTicket });

	assert.equal(result.outcome, 'pushed');
	assert.deepEqual(verifyRuns(clone), []);
});

test('sync-verify-command runs on a rebase that replayed code onto new code, given both ranges, and a pass pushes', async (t) => {
	const origin = makeBareOrigin(t);
	const clone = makeVerifyRace(t, origin, { theirs: { 'other.txt': 'x\n' }, ours: { 'caller.txt': 'old\n' } });

	const result = await syncAfterTicket(makeCtx(clone), { ticket: fakeTicket });

	assert.equal(result.outcome, 'pushed');
	const sha = rev => run(clone, `git rev-parse ${rev}`).trim();
	assert.deepEqual(verifyRuns(clone), [`${sha('HEAD~1')}..${sha('HEAD')} ${sha('HEAD~2')}..${sha('HEAD~1')}`]);
});

test('a sync-verify-command failure gets one resolve turn, whose fix is committed as its own commit and pushed', async (t) => {
	// regression: 2026-11-22, SiteCAD — two clean rebases each replayed a test using a shape the
	// other side had just changed, and pushed a dev that did not build.
	const origin = makeBareOrigin(t);
	const clone = makeVerifyRace(t, origin, { theirs: { 'api.txt': 'new\n' }, ours: { 'caller.txt': 'old\n' } });
	let prompt = '';
	const fixingResolver = async (_agent, p, cwd) => {
		prompt = p;
		writeFileSync(join(cwd, 'caller.txt'), 'new\n');
		return { exitCode: 0 };
	};

	const result = await syncAfterTicket(makeCtx(clone), { ticket: fakeTicket, agentRunner: fixingResolver });

	assert.equal(result.outcome, 'pushed');
	assert.match(prompt, /caller\.txt uses old, api\.txt has new/);
	assert.deepEqual(originLog(origin), ['seed', 'their change', 'ticket(implement): example-ticket', 'sync: fix the build the rebase onto origin/dev broke found after implement/example-ticket']);
	assert.equal(verifyRuns(clone).length, 2);
});

test('a sync-verify-command that still fails after the resolve turn resets to the pre-rebase commit and counts a failure', async (t) => {
	const origin = makeBareOrigin(t);
	const clone = makeVerifyRace(t, origin, { theirs: { 'api.txt': 'new\n' }, ours: { 'caller.txt': 'old\n' } });
	const localHead = headSha(clone);
	const ctx = makeCtx(clone);
	const scratchingResolver = async (_agent, _prompt, cwd) => {
		writeFileSync(join(cwd, 'scratch.txt'), 'notes\n');
		return { exitCode: 0 };
	};

	const result = await syncAfterTicket(ctx, { ticket: fakeTicket, agentRunner: scratchingResolver });

	assert.equal(result.outcome, 'failed');
	assert.equal(ctx.syncConsecutiveFailures, 1);
	assert.equal(headSha(clone), localHead, 'local commit preserved, not rewritten');
	assert.deepEqual(originLog(origin), ['seed', 'their change'], 'nothing pushed');
	assert.equal(run(clone, 'git status --porcelain'), '', 'the turn\'s new file is gone too');
});

test('a sync-verify-command failure that cannot be resolved puts the submodule checkouts it moved back on their old pins', async (t) => {
	const origin = makeSubmoduleOrigin(t);
	const setup = makeClone(t, origin, 'setup');
	writeFile(setup, 'tickets/rules/verify.md', VERIFY_RULE);
	writeFile(setup, 'verify.mjs', 'import { readFileSync } from \'node:fs\';\nprocess.exit(readFileSync(\'lib/inner.txt\', \'utf-8\').trim() === \'inner\' ? 0 : 1);\n');
	commit(setup, 'declare verify');
	run(setup, 'git push -q origin dev');
	const ours = makeSubmoduleClone(t, origin, 'a');
	const oldPin = headSha(ours.lib);
	movePinUpstream(t, origin);
	writeFile(ours.clone, 'b.txt', 'b\n');
	commit(ours.clone, 'ticket(implement): example-ticket');

	const result = await syncAfterTicket(makeCtx(ours.clone), { ticket: fakeTicket, agentRunner: givingUpResolver });

	assert.equal(result.outcome, 'failed');
	assert.equal(headSha(ours.lib), oldPin, 'the verify ran against the followed pin, then the checkout went back');
	assert.equal(run(ours.clone, 'git status --porcelain'), '');
});

// ── failure budget → .sync-blocked ───────────────────────────────────────────

test('repeated failures write .sync-blocked only once the budget is spent, and never before', async (t) => {
	const origin = makeBareOrigin(t);
	const clone = makeConflict(t, origin);
	const ctx = makeCtx(clone);

	for (let i = 1; i < MAX_CONSECUTIVE_SYNC_FAILURES; i++) {
		const result = await syncAfterTicket(ctx, { ticket: fakeTicket, agentRunner: givingUpResolver });
		assert.equal(result.outcome, 'failed', `attempt ${i} should not block yet`);
		assert.equal(await readSyncBlocked(ctx.ticketsDir), null);
	}

	const final = await syncAfterTicket(ctx, { ticket: fakeTicket, agentRunner: givingUpResolver });
	assert.equal(final.outcome, 'blocked');
	const onDisk = await readSyncBlocked(ctx.ticketsDir);
	assert.equal(onDisk.attempts, 1);
	assert.equal(onDisk.lastTicket, 'implement/example-ticket');
	assert.ok(onDisk.reason);
	assert.deepEqual(onDisk.ourCommits.length, 1);
});

test('a push refused by a local pre-push hook blocks at once, with the hook output as the reason', async (t) => {
	const origin = makeBareOrigin(t);
	seedOrigin(t, origin, { 'a.txt': 'a\n' });
	const clone = makeClone(t, origin, 'a');
	const hooks = mkdtempSync(join(tmpdir(), 'tess-sync-hooks-'));
	t.after(() => rmSync(hooks, { recursive: true, force: true }));
	writeFileSync(join(hooks, 'pre-push'), '#!/bin/sh\necho PIN-GUARD-MARKER >&2\nexit 1\n', { mode: 0o755 });
	run(clone, `git config core.hooksPath "${hooks}"`);
	writeFile(clone, 'b.txt', 'b\n');
	commit(clone, 'ticket(implement): example-ticket');
	const ctx = makeCtx(clone);

	const result = await syncAfterTicket(ctx, { ticket: fakeTicket });

	assert.equal(result.outcome, 'blocked');
	const onDisk = await readSyncBlocked(ctx.ticketsDir);
	assert.equal(onDisk.attempts, 1);
	assert.match(onDisk.reason, /PIN-GUARD-MARKER/);
	assert.deepEqual(originLog(origin), ['seed']);
});

// ── sweepSyncBlocked ──────────────────────────────────────────────────────────

test('sweepSyncBlocked is a no-op when there is nothing to sweep', async (t) => {
	const origin = makeBareOrigin(t);
	seedOrigin(t, origin, { 'a.txt': 'a\n' });
	const clone = makeClone(t, origin, 'a');
	const result = await sweepSyncBlocked(makeCtx(clone));
	assert.deepEqual(result, { blocked: false });
});

test('sweepSyncBlocked clears the file once the retry resolves cleanly', async (t) => {
	const origin = makeBareOrigin(t);
	const clone = makeConflict(t, origin);
	const ctx = makeCtx(clone);

	// Spend the budget (with a resolver that gives up) to produce a real .sync-blocked file.
	for (let i = 0; i < MAX_CONSECUTIVE_SYNC_FAILURES; i++) {
		await syncAfterTicket(ctx, { ticket: fakeTicket, agentRunner: givingUpResolver });
	}
	assert.ok(await readSyncBlocked(ctx.ticketsDir));

	// A fresh process (fresh ctx, counter reset) retries at startup — this time the resolver
	// actually fixes the conflict, same as a real agent turn that succeeds on a second look.
	const freshCtx = makeCtx(clone);
	const swept = await sweepSyncBlocked(freshCtx, { agentRunner: fakeResolver('resolved\n') });

	assert.equal(swept.blocked, false);
	assert.equal(await readSyncBlocked(ctx.ticketsDir), null, 'file cleared');
	assert.deepEqual(originLog(origin), ['seed', 'their change', 'ticket(implement): example-ticket']);
});

test('sweepSyncBlocked leaves the file untouched when sync is disabled for this run', async (t) => {
	const origin = makeBareOrigin(t);
	const clone = makeConflict(t, origin);
	const ctx = makeCtx(clone);
	for (let i = 0; i < MAX_CONSECUTIVE_SYNC_FAILURES; i++) {
		await syncAfterTicket(ctx, { ticket: fakeTicket, agentRunner: givingUpResolver });
	}
	const before = await readSyncBlocked(ctx.ticketsDir);

	const noSyncCtx = makeCtx(clone, { opts: { noSync: true } });
	const swept = await sweepSyncBlocked(noSyncCtx);

	assert.equal(swept.blocked, false, 'does not hold this run hostage to a block it never checked');
	assert.deepEqual(await readSyncBlocked(ctx.ticketsDir), before, 'file left exactly as it was — not cleared on a run that never verified it');
});

test('sweepSyncBlocked updates (not replaces) the record when the conflict recurs, and exits blocked', async (t) => {
	const origin = makeBareOrigin(t);
	const clone = makeConflict(t, origin);
	const ctx = makeCtx(clone);
	for (let i = 0; i < MAX_CONSECUTIVE_SYNC_FAILURES; i++) {
		await syncAfterTicket(ctx, { ticket: fakeTicket, agentRunner: givingUpResolver });
	}
	const before = await readSyncBlocked(ctx.ticketsDir);
	assert.equal(before.attempts, 1);

	const freshCtx = makeCtx(clone);
	const swept = await sweepSyncBlocked(freshCtx, { agentRunner: givingUpResolver });

	assert.equal(swept.blocked, true);
	const after = await readSyncBlocked(ctx.ticketsDir);
	assert.equal(after.firstBlockedAt, before.firstBlockedAt, 'first-blocked timestamp preserved');
	assert.equal(after.attempts, 2, 'attempts incremented, not reset');
});
