import assert from 'node:assert/strict';
import { mkdir, rename, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { test } from 'node:test';

import { stageCommits } from './stage-commits.mjs';
import { git, makeBoard, withHeader } from './test-board.mjs';

/** A board in a fresh repository, and a `commit(subject, …edits)` that applies each edit and commits the whole tree. */
async function repoWithBoard() {
	const ticketsDir = await makeBoard({ plan: ['foo.md'], implement: ['foo-bar.md'] });
	const repo = dirname(ticketsDir);
	git(repo, ['init', '-q']);
	const touch = async path => {
		await mkdir(dirname(join(repo, path)), { recursive: true });
		await writeFile(join(repo, path), `${path} ${Math.random()}\n`, 'utf-8');
	};
	const move = async (from, to) => {
		await mkdir(dirname(join(ticketsDir, to)), { recursive: true });
		await rename(join(ticketsDir, from), join(ticketsDir, to));
	};
	const commit = async (subject, ...edits) => {
		for (const edit of edits) await edit();
		git(repo, ['add', '-A']);
		git(repo, ['commit', '-q', '--allow-empty', '-m', subject]);
		return git(repo, ['rev-parse', 'HEAD']).trim();
	};
	await commit('tickets: file foo');
	return { ticketsDir, touch, move, commit };
}

test('an interrupted implement pass is read whole, oldest first: resume note, salvage and the finishing commit', async () => {
	const { ticketsDir, touch, move, commit } = await repoWithBoard();
	await commit('ticket(plan): foo', () => move('plan/foo.md', 'implement/foo.md'));
	const note = await commit('tess: timed out on foo — added resume note', () => touch('tickets/implement/foo.md'), () => touch('src/a.js'));
	// `foo` is a prefix of `foo-bar`: neither of these is foo's.
	await commit('tess: agent error on foo-bar — added resume note', () => touch('tickets/implement/foo-bar.md'), () => touch('src/b.js'));
	const salvage = await commit('ticket(implement): foo (partial — salvaged from interrupted run)', () => touch('src/c.js'));
	await commit('ticket(implement): foo-bar', () => move('implement/foo-bar.md', 'review/foo-bar.md'));
	const finish = await commit('ticket(implement): foo', () => move('implement/foo.md', 'review/foo.md'));
	// The review stage's own interruption, after the implement pass: not part of it.
	await commit('tess: timed out on foo — added resume note', () => touch('tickets/review/foo.md'));

	assert.deepEqual(await stageCommits(ticketsDir, 'foo', 'implement'), [
		{ hash: note, subject: 'tess: timed out on foo — added resume note' },
		{ hash: salvage, subject: 'ticket(implement): foo (partial — salvaged from interrupted run)' },
		{ hash: finish, subject: 'ticket(implement): foo' },
	]);
});

test('a second implement pass stops at the first pass\'s finishing commit and skips the review stage\'s resume note between them', async () => {
	const { ticketsDir, touch, move, commit } = await repoWithBoard();
	await commit('ticket(plan): foo', () => move('plan/foo.md', 'implement/foo.md'));
	await commit('tess: timed out on foo — added resume note', () => touch('tickets/implement/foo.md'), () => touch('src/a.js'));
	await commit('ticket(implement): foo', () => move('implement/foo.md', 'review/foo.md'));
	await commit('tess: timed out on foo — added resume note', () => touch('tickets/review/foo.md'), () => touch('src/b.js'));
	await commit('tickets: send foo back to implement', () => move('review/foo.md', 'implement/foo.md'));
	const second = await commit('ticket(implement): foo — review skipped (review: skip)', () => move('implement/foo.md', 'complete/foo.md'));

	assert.deepEqual(await stageCommits(ticketsDir, 'foo', 'implement'), [
		{ hash: second, subject: 'ticket(implement): foo — review skipped (review: skip)' },
	]);
});

test('a run that errored after writing its handoff leaves only a resume note, which stands for the pass; another stage\'s note, or no repository, is none', async () => {
	const { ticketsDir, touch, move, commit } = await repoWithBoard();
	await commit('tess: timed out on foo — added resume note', () => touch('tickets/plan/foo.md'));
	assert.deepEqual(await stageCommits(ticketsDir, 'foo', 'implement'), []);

	await commit('ticket(plan): foo', () => move('plan/foo.md', 'implement/foo.md'));
	const note = await commit('tess: agent error on foo — added resume note',
		() => touch('tickets/implement/foo.md'), () => touch('tickets/review/foo.md'), () => touch('src/a.js'));
	assert.deepEqual(await stageCommits(ticketsDir, 'foo', 'implement'), [
		{ hash: note, subject: 'tess: agent error on foo — added resume note' },
	]);

	const bare = await makeBoard({ review: [['foo.md', withHeader()]] });
	assert.deepEqual(await stageCommits(bare, 'foo', 'implement'), []);
});
