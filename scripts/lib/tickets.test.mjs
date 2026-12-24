import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { test } from 'node:test';

import {
	deferralReason,
	discoverTickets,
	findDuplicateSlugs,
	findTicketBySlug,
	findUnsatisfiedPrereq,
	headerFieldLines,
	indexAllTickets,
	inShard,
	bypassesReview,
	nextStageFor,
	parseDifficulty,
	parseListField,
	parsePrereqs,
	parseReview,
	parseTarget,
	transitionLabel,
	prereqNotes,
	resolvePrereqs,
	restoreTicketPath,
	shardGuard,
	stageOverrunFor,
} from './tickets.mjs';
import { TOMBSTONE_FILE } from './tombstones.mjs';
import { sequenceConflicts, topoSortAndCheck } from './topo.mjs';
import { commitAt, git, makeBoard, withHeader } from './test-board.mjs';

const ticket = (slug, stage, prereqs) => ({ slug, stage, prereqs, file: `${slug}.md` });

const TOMB = { slug: 'session-store', file: '3-session-store.md', completedAt: '2026-01-02', commit: 'abcdef1234567890', prunedAt: '2026-02-04T00:00:00.000Z' };

test('a prereq with a tombstone but no ticket file resolves as pruned, not unknown', async () => {
	const ticketsDir = await makeBoard({ implement: ['user-model.md'] }, { tombstones: [TOMB] });
	const index = await indexAllTickets(ticketsDir);

	const [resolution] = resolvePrereqs(ticket('user-model', 'implement', ['session-store']), index);

	assert.equal(resolution.status, 'pruned');
	assert.equal(resolution.completedAt, '2026-01-02');
	assert.equal(resolution.commit, 'abcdef1234567890');
});

test('a tombstoned prereq satisfies its dependent instead of deferring it', async () => {
	const ticketsDir = await makeBoard({ implement: ['user-model.md'] }, { tombstones: [TOMB] });

	const unsatisfied = await findUnsatisfiedPrereq(ticket('user-model', 'implement', ['session-store']), ticketsDir);

	assert.equal(unsatisfied, null);
});

test('the runner reports a tombstoned prereq as completed and pruned', async () => {
	const ticketsDir = await makeBoard({ implement: ['user-model.md'] }, { tombstones: [TOMB] });
	const index = await indexAllTickets(ticketsDir);

	const notes = prereqNotes(resolvePrereqs(ticket('user-model', 'implement', ['session-store']), index));

	assert.deepEqual(notes, ['prereq "session-store": completed 2026-01-02, pruned, commit abcdef12']);
});

test('a slug matching neither the board nor a tombstone stays unknown and stays visible', async () => {
	const ticketsDir = await makeBoard({ implement: ['user-model.md'] }, { tombstones: [TOMB] });
	const index = await indexAllTickets(ticketsDir);
	const dependent = ticket('user-model', 'implement', ['never-existed']);

	const [resolution] = resolvePrereqs(dependent, index);

	assert.equal(resolution.status, 'unknown');
	assert.equal(await findUnsatisfiedPrereq(dependent, ticketsDir), null);  // unchanged: assumed complete
	assert.deepEqual(prereqNotes([resolution]), ['prereq "never-existed": not on the board and no tombstone — unknown, assumed complete']);
});

test('a live ticket outranks a stale tombstone for the same slug', async () => {
	// A slug reopened after an earlier completion must resolve to where it now
	// sits, so the dependent still defers on it.
	const ticketsDir = await makeBoard({ implement: ['user-model.md'], plan: ['session-store.md'] }, { tombstones: [TOMB] });
	const index = await indexAllTickets(ticketsDir);

	assert.equal(index.get('session-store').pruned, undefined);
	const unsatisfied = await findUnsatisfiedPrereq(ticket('user-model', 'implement', ['session-store']), ticketsDir, index);
	assert.deepEqual({ slug: unsatisfied?.slug, stage: unsatisfied?.stage }, { slug: 'session-store', stage: 'plan' });
});

test('a prereq resolved on the board produces no note', async () => {
	const ticketsDir = await makeBoard({ implement: ['user-model.md'], complete: ['session-store.md'] });
	const index = await indexAllTickets(ticketsDir);

	const resolutions = resolvePrereqs(ticket('user-model', 'implement', ['session-store']), index);

	assert.deepEqual(resolutions.map(r => r.status), ['satisfied']);
	assert.deepEqual(prereqNotes(resolutions), []);
});

test('a damaged tombstone ledger degrades to skipping bad lines rather than failing the run', async () => {
	const ticketsDir = await makeBoard({ implement: ['user-model.md'] });
	await writeFile(
		join(ticketsDir, TOMBSTONE_FILE),
		`not json at all\n{"slug":"","completedAt":"2026-01-01"}\n${JSON.stringify(TOMB)}\n`,
		'utf-8',
	);
	const index = await indexAllTickets(ticketsDir);

	assert.equal(index.get('session-store').pruned, true);
	assert.equal(index.size, 2);
});

// ── Backlog sub-folders and releases ──────────────────────────────────────

const RELEASES = '# Releases\n\n## BETA\n\n## GA\n\n## V2\n';

/** The fields of an index record that say where it sits. */
const placeOf = record => ({ stage: record.stage, folder: record.folder, releaseRank: record.releaseRank });

test('discovery reads backlog sub-folders only when asked, one level deep, skipping dot-folders and non-.md files', async () => {
	const ticketsDir = await makeBoard({
		backlog: ['top.md', 'notes.txt'],
		'backlog/GA': ['deferred.md', 'readme.txt'],
		'backlog/GA/nested': ['too-deep.md'],
		'backlog/.hidden': ['hidden.md'],
	}, { releases: RELEASES });

	const plain = await discoverTickets(ticketsDir, 'backlog', Infinity);
	const withFolders = await discoverTickets(ticketsDir, 'backlog', Infinity, { includeFolders: true });

	assert.deepEqual(plain.map(t => t.slug), ['top']);
	assert.deepEqual(withFolders.map(t => [t.slug, t.folder, t.releaseRank, t.release]), [['top', null, 0, 'BETA'], ['deferred', 'GA', 1, 'GA']]);
	// Identity is unchanged: the folder is part of the path, not of the file name or slug.
	assert.equal(withFolders[1].file, 'deferred.md');
	assert.equal(withFolders[1].path, join(ticketsDir, 'backlog', 'GA', 'deferred.md'));
});

test('the index always includes backlog folder tickets: top level first, folders in name order', async () => {
	const ticketsDir = await makeBoard({
		backlog: ['shared.md'],
		'backlog/GA': ['shared.md', 'in-both.md'],
		'backlog/V2': ['in-both.md', 'only-v2.md'],
		'backlog/V2/nested': ['too-deep.md'],
	}, { releases: RELEASES, tombstones: [TOMB] });

	const index = await indexAllTickets(ticketsDir);

	assert.deepEqual(placeOf(index.get('shared')), { stage: 'backlog', folder: null, releaseRank: 0 });
	assert.deepEqual(placeOf(index.get('in-both')), { stage: 'backlog', folder: 'GA', releaseRank: 1 });
	assert.deepEqual(placeOf(index.get('only-v2')), { stage: 'backlog', folder: 'V2', releaseRank: 2 });
	assert.deepEqual(placeOf(index.get('session-store')), { stage: 'complete', folder: null, releaseRank: 0 });
	assert.equal(index.has('too-deep'), false);
});

// ── findDuplicateSlugs ────────────────────────────────────────────────────

test('findDuplicateSlugs sees nothing on a healthy board, one slug per path', async () => {
	const ticketsDir = await makeBoard({ implement: ['user-model.md'], complete: ['session-store.md'] });
	assert.deepEqual(await findDuplicateSlugs(ticketsDir), []);
});

test('findDuplicateSlugs surfaces a slug shared across stages — the shape indexAllTickets masks', async () => {
	const ticketsDir = await makeBoard({ implement: ['user-model.md'], complete: ['user-model.md'] });

	// indexAllTickets silently picks the most-advanced copy for prereq lookups...
	const index = await indexAllTickets(ticketsDir);
	assert.equal(index.get('user-model').stage, 'complete');

	// ...which is exactly why this walk, not that one, has to be the gate.
	assert.deepEqual(await findDuplicateSlugs(ticketsDir), [
		{ slug: 'user-model', paths: ['tickets/implement/user-model.md', 'tickets/complete/user-model.md'] },
	]);
});

test('findDuplicateSlugs sorts multiple findings by slug and reports every path, not just the first two', async () => {
	const ticketsDir = await makeBoard({
		implement: ['zeta.md', 'alpha.md'],
		review: ['zeta.md'],
		complete: ['alpha.md'],
		blocked: ['alpha.md'],
	});

	assert.deepEqual(await findDuplicateSlugs(ticketsDir), [
		{ slug: 'alpha', paths: ['tickets/implement/alpha.md', 'tickets/complete/alpha.md', 'tickets/blocked/alpha.md'] },
		{ slug: 'zeta', paths: ['tickets/implement/zeta.md', 'tickets/review/zeta.md'] },
	]);
});

test('findTicketBySlug looks inside backlog folders when backlog is one of the stages searched', async () => {
	const ticketsDir = await makeBoard({ 'backlog/GA': [['2-parked.md', withHeader('target: GA', 'prereq: a')]] }, { releases: RELEASES });

	const found = await findTicketBySlug(ticketsDir, 'parked', ['blocked', 'backlog']);

	assert.deepEqual(
		[found.stage, found.folder, found.file, found.releaseRank, found.target, found.prereqs],
		['backlog', 'GA', '2-parked.md', 1, 'GA', ['a']],
	);
	assert.equal(await findTicketBySlug(ticketsDir, 'parked', ['plan']), null);
});

// DESIGN.md Q14: same-sequence tickets queue by arrival in the stage, oldest first — not by name or listing order.
test('same-sequence tickets queue oldest arrival in the stage first, an uncommitted one last', async () => {
	const ticketsDir = await makeBoard({ implement: [] });
	const repo = dirname(ticketsDir);
	git(repo, ['init', '-q']);
	const add = name => writeFile(join(ticketsDir, 'implement', name), withHeader(), 'utf-8');
	await commitAt(repo, 1_700_000_000, () => add('zeta.md'));
	await commitAt(repo, 1_700_000_100, () => add('3-numbered.md'));
	await commitAt(repo, 1_700_000_200, () => add('alpha.md'));
	await add('mid.md');

	const discovered = await discoverTickets(ticketsDir, 'implement', Infinity);

	const expected = ['numbered', 'zeta', 'alpha', 'mid'];
	assert.deepEqual(discovered.map(t => t.slug), expected);
	assert.deepEqual(topoSortAndCheck(discovered).map(t => t.slug), expected);
});

// DESIGN.md Q13, amended 2026-12-24: a prereq edge outranks a sequence number that contradicts it.
test('a prereq numbered after its dependent still runs first, and is reported as a conflict; a cycle is an error', async () => {
	const ticketsDir = await makeBoard({
		implement: [
			['2-urgent.md', withHeader('prereq: groundwork')],
			['3-groundwork.md', withHeader()],
			['1-first.md', withHeader()],
			['4-last.md', withHeader('prereq: urgent, unnumbered')],
			['unnumbered.md', withHeader()],
		],
	});
	const discovered = await discoverTickets(ticketsDir, 'implement', Infinity);

	assert.deepEqual(topoSortAndCheck(discovered).map(t => t.slug), ['first', 'groundwork', 'urgent', 'unnumbered', 'last']);
	assert.deepEqual(
		sequenceConflicts(discovered).map(({ prereq, dependent }) => [prereq.file, dependent.file]),
		[['3-groundwork.md', '2-urgent.md']],
	);

	const cyclic = discovered.map(t => (t.slug === 'groundwork' ? { ...t, prereqs: ['urgent'] } : t));
	assert.throws(() => topoSortAndCheck(cyclic), /Cycle detected.*2-urgent\.md.*3-groundwork\.md/);
});

test('a discovered ticket carries its target: and its header region', async () => {
	const content = '---\ndescription: x\ntarget: GA\n---\n\ntarget: V2 in the body is prose\n';
	const ticketsDir = await makeBoard({ implement: [['x.md', content], 'plain.md'] }, { releases: RELEASES });

	const tickets = await discoverTickets(ticketsDir, 'implement', Infinity);
	const bySlug = Object.fromEntries(tickets.map(t => [t.slug, t]));

	assert.equal(bySlug.x.target, 'GA');
	assert.equal(bySlug.x.header, 'description: x\ntarget: GA');
	assert.equal(bySlug.plain.target, null);
	assert.equal(parseTarget('---\ntarget:\nprereq: a\n---\n'), null);  // an empty field is absent
});

test('a prereq deferred to a later release is release-order: it defers the dependent and says which way to move', async () => {
	const ticketsDir = await makeBoard({
		implement: [['user-model.md', withHeader('prereq: session-store')]],
		'backlog/GA': ['session-store.md'],
	}, { releases: RELEASES });
	const [dependent] = await discoverTickets(ticketsDir, 'implement', Infinity);
	const index = await indexAllTickets(ticketsDir);

	const [resolution] = resolvePrereqs(dependent, index);

	const message = 'prereq "session-store" is deferred to release GA (backlog/GA/) but this ticket is due in BETA — pull the prereq into backlog/ or defer this ticket to backlog/GA/';
	assert.equal(resolution.status, 'release-order');
	assert.equal(resolution.folder, 'GA');
	assert.equal((await findUnsatisfiedPrereq(dependent, ticketsDir, index))?.slug, 'session-store');
	assert.equal(deferralReason(resolution), message);
	assert.deepEqual(prereqNotes([resolution]), [message]);
});

test('a top-level backlog ticket whose prereq sits in a release folder is release-order', async () => {
	// The --stages backlog case: the dependent is current, its prereq is not.
	const ticketsDir = await makeBoard({
		backlog: [['promote-me.md', withHeader('prereq: later')]],
		'backlog/V2': ['later.md'],
	}, { releases: RELEASES });
	const [dependent] = await discoverTickets(ticketsDir, 'backlog', Infinity);

	const [resolution] = resolvePrereqs(dependent, await indexAllTickets(ticketsDir));

	assert.equal(resolution.status, 'release-order');
});

test('without releases.md, a prereq in a curated backlog folder is behind, not unknown', async () => {
	const ticketsDir = await makeBoard({
		implement: [['user-model.md', withHeader('prereq: session-store')]],
		'backlog/post-release-features': ['session-store.md'],
	});
	const [dependent] = await discoverTickets(ticketsDir, 'implement', Infinity);

	const [resolution] = resolvePrereqs(dependent, await indexAllTickets(ticketsDir));

	assert.equal(resolution.status, 'behind');
	assert.equal(deferralReason(resolution), 'prereq "session-store" is in backlog/post-release-features/');
	assert.deepEqual(prereqNotes([resolution]), []);
});

test('a top-level backlog ticket whose prereq sits in a backlog folder is behind: the topo sort never sees folder tickets', async () => {
	// Same stage normally means "the topo sort orders it", but `--stages backlog` snapshots the top
	// level only, so nothing would stop the dependent being promoted ahead of its parked prereq.
	const ticketsDir = await makeBoard({
		backlog: [['promote-me.md', withHeader('prereq: parked, sibling')], 'sibling.md'],
		'backlog/libraries': ['parked.md'],
	});
	const dependent = (await discoverTickets(ticketsDir, 'backlog', Infinity)).find(t => t.slug === 'promote-me');

	const resolutions = resolvePrereqs(dependent, await indexAllTickets(ticketsDir));

	assert.deepEqual(resolutions.map(r => [r.slug, r.status]), [['parked', 'behind'], ['sibling', 'satisfied']]);
});

test('release order only looks forward: a prereq in the same or an earlier release is judged by stage and folder', async () => {
	const ticketsDir = await makeBoard({
		'backlog/V2': [['late.md', withHeader('prereq: early, same, current')], 'same.md'],
		'backlog/GA': ['early.md'],
		plan: ['current.md'],
	}, { releases: RELEASES });
	const late = (await discoverTickets(ticketsDir, 'backlog', Infinity, { includeFolders: true })).find(t => t.slug === 'late');

	const resolutions = resolvePrereqs(late, await indexAllTickets(ticketsDir));

	// None is release-order.  `early` is behind only because it sits in another folder: nothing has promoted it yet.
	assert.deepEqual(resolutions.map(r => [r.slug, r.status]), [['early', 'behind'], ['same', 'satisfied'], ['current', 'satisfied']]);
});

// An empty header field used to swallow the following line, so `prereq:` with
// nothing after it turned the next field's value into bogus prereq slugs — the
// noise the tombstone-aware reporting made visible.
test('an empty prereq: field yields no prereqs instead of consuming the next header line', () => {
	const content = 'description: x\nprereq:\nfiles: packages/a.ts, packages/b.ts\ndifficulty: hard\n----\nbody\n';

	assert.deepEqual(parsePrereqs(content), []);
	assert.equal(parseDifficulty(content), 'hard');
});

test('a populated prereq: field still parses, stripping sequence prefixes and .md', () => {
	const content = 'description: x\nprereq: 3-session-store, user-model.md\nfiles: packages/a.ts\n----\nbody\n';

	assert.deepEqual(parsePrereqs(content), ['session-store', 'user-model']);
});

// ── Header fencing ────────────────────────────────────────────────────────
// The corpus uses three shapes, and the header must be delimited correctly in
// all of them. Census of this repo's 643 tickets at the time of writing: 433
// open with `---`, 56 with `----`, 154 carry no fence at all. Fixtures are
// written as template literals with real newlines rather than '\n' escapes, so
// the fence characters are unambiguous on the page.

const FOUR_DASH = `----
description: x
prereq: session-store, user-model
difficulty: hard
----

## Body

prereq: this-is-prose-not-a-field
`;

const THREE_DASH = `---
description: x
prereq: session-store, user-model
difficulty: hard
---

## Body

prereq: this-is-prose-not-a-field
`;

const UNFENCED = `description: x
prereq: session-store, user-model
difficulty: hard

## Body
`;

test('a four-dash fenced header parses its fields', () => {
	assert.deepEqual(parsePrereqs(FOUR_DASH), ['session-store', 'user-model']);
	assert.equal(parseDifficulty(FOUR_DASH), 'hard');
});

test('a three-dash fenced header parses its fields rather than collapsing to empty', () => {
	// The regression to guard: treating the opening `---` as the *closing*
	// divider empties the header region and silently drops every prereq in the
	// three-dash majority of the corpus.
	assert.deepEqual(parsePrereqs(THREE_DASH), ['session-store', 'user-model']);
	assert.equal(parseDifficulty(THREE_DASH), 'hard');
});

test('an unfenced header parses its fields', () => {
	assert.deepEqual(parsePrereqs(UNFENCED), ['session-store', 'user-model']);
	assert.equal(parseDifficulty(UNFENCED), 'hard');
});

test('a fenced header stops at its closing fence, so body prose is never read as a field', () => {
	for (const [shape, content] of [['four-dash', FOUR_DASH], ['three-dash', THREE_DASH]]) {
		assert.ok(!parsePrereqs(content).includes('this-is-prose-not-a-field'), `${shape} leaked body prose into prereqs`);
	}
});

test('an unfenced header stops at a horizontal rule in the body', () => {
	const content = `description: x
prereq: session-store

---

## Body

prereq: this-is-prose-not-a-field
`;

	assert.deepEqual(parsePrereqs(content), ['session-store']);
});

test('headerFieldLines gives every matching header line with its 1-based line number, and nothing from the body', () => {
	const content = '---\ndescription: x\ntarget: BETA\nTARGET:  GA \n---\ntarget: V2\n';

	assert.deepEqual(headerFieldLines(content, 'target'), [{ line: 3, value: 'BETA' }, { line: 4, value: 'GA' }]);
	assert.deepEqual(headerFieldLines('description: x\r\nprereq:\r\nfiles: a.ts\r\n----\r\n', 'prereq|files'), [
		{ line: 2, value: '' },
		{ line: 3, value: 'a.ts' },
	]);
});

test('an empty field in a three-dash header does not swallow the next line', () => {
	const content = `---
description: x
prereq:
files: packages/a.ts, packages/b.ts
difficulty: easy
---
body
`;

	assert.deepEqual(parsePrereqs(content), []);
	assert.equal(parseDifficulty(content), 'easy');
});

// Regression guard for a subtle escaping trap: the field pattern is assembled
// in a template literal, where `\S` degrades to a bare `S`. Combined with the
// `i` flag that turns `[^\S\r\n]*` into "any char but s", which eats the
// value's leading characters up to its first `s` — `easy` reads as `sy`.
test('a field value keeps its leading characters, including before an "s"', () => {
	const content = `---
difficulty: easy
prereq: session-store, weather-ops-v1, hydrology-erosion-analysis
---
body
`;

	assert.equal(parseDifficulty(content), 'easy');
	assert.deepEqual(parsePrereqs(content), ['session-store', 'weather-ops-v1', 'hydrology-erosion-analysis']);
});

test('a tab after the colon is skipped like a space', () => {
	assert.equal(parseDifficulty('---\ndifficulty:\thard\n---\n'), 'hard');
});

// ── List-valued header fields ─────────────────────────────────────────────

test('parseListField reads the comma, bracket and indented-list forms, dropping quotes', () => {
	const listForm = ['---', 'description: x', 'features:', '  - SIT-BRA', '\t- "SIT-CRT"', 'files:', '  - packages/a.ts', '---', ''].join('\n');

	assert.deepEqual(parseListField('features: SIT-BRA, SIT-CRT\n----\n', 'features'), ['SIT-BRA', 'SIT-CRT']);
	assert.deepEqual(parseListField('features: [ "SIT-BRA", \'SIT-CRT\' ]\n----\n', 'features'), ['SIT-BRA', 'SIT-CRT']);
	assert.deepEqual(parseListField(listForm, 'features'), ['SIT-BRA', 'SIT-CRT']);  // stops at `files:`
});

test('parseListField yields nothing for an absent field, an empty one, or one holding only empty items', () => {
	for (const content of [
		'description: x\n----\n',
		'features:\nfiles: a.ts\n----\n',
		'features: []\n----\n',
		'features: [ ]\n----\n',
		'features: , ""\n----\n',
		'features:\n  -\n  - ""\n----\n',
	]) {
		assert.deepEqual(parseListField(content, 'features'), [], JSON.stringify(content));
	}
});

test('the list form ends at the first line that is not an indented item, and at the end of the header', () => {
	assert.deepEqual(parseListField('features:\n  - A\n\n  - B\n----\n', 'features'), ['A']);  // a blank line ends it
	assert.deepEqual(parseListField('features:\n- A\n----\n', 'features'), []);  // an unindented dash is not an item
	assert.deepEqual(parseListField('features:\n---\n  - A\n', 'features'), []);  // an unfenced header ends at a rule
});

test('parseListField matches the name case-insensitively, reads only the header, and accepts a cut-out header region', async () => {
	const content = '---\ndescription: x\nFeatures: A\n---\n\nfeatures: B is body prose\n';
	const ticketsDir = await makeBoard({ implement: [['x.md', content]] });
	const [ticket] = await discoverTickets(ticketsDir, 'implement', Infinity);

	assert.deepEqual(parseListField(content, 'features'), ['A']);
	assert.deepEqual(parseListField(ticket.header, 'features'), ['A']);
	assert.deepEqual(parseListField(content, 'aspects'), []);
});

// ── `review:` and the per-ticket stage graph ──────────────────────────────

/** The one implement/ ticket of a board whose header holds `lines`. */
async function implementTicket(...lines) {
	const ticketsDir = await makeBoard({ implement: [['x.md', withHeader(...lines)]] });
	const [ticket] = await discoverTickets(ticketsDir, 'implement', Infinity);
	return ticket;
}

test('parseReview reads the field lowercased, and treats an absent or empty one as null', () => {
	assert.equal(parseReview('---\ndescription: x\nreview: skip\n---\n'), 'skip');
	assert.equal(parseReview('---\ndescription: x\nReview: SKIP\n---\n'), 'skip');
	assert.equal(parseReview('---\ndescription: x\nreview:\nfiles: a.ts\n---\n'), null);
	assert.equal(parseReview('---\ndescription: x\n---\n\nreview: skip is body prose\n'), null);
	assert.equal(parseReview(withHeader()), null);
});

test('an implement ticket declaring review: skip advances to complete instead of review', async () => {
	const ticket = await implementTicket('review: skip');

	assert.equal(ticket.review, 'skip');
	assert.equal(bypassesReview(ticket), true);
	assert.equal(nextStageFor(ticket), 'complete');
	assert.equal(transitionLabel(ticket), 'implement → complete (review skipped — review: skip)');
});

test('without the field — or with a value that is not skip — an implement ticket still goes to review', async () => {
	for (const lines of [[], ['review: none'], ['review: false'], ['review: skipped']]) {
		const ticket = await implementTicket(...lines);

		assert.equal(bypassesReview(ticket), false, JSON.stringify(lines));
		assert.equal(nextStageFor(ticket), 'review', JSON.stringify(lines));
		assert.equal(transitionLabel(ticket), 'implement → review', JSON.stringify(lines));
	}
});

test('review: skip is inert outside implement/, and a terminal stage still advances nowhere', async () => {
	const ticketsDir = await makeBoard({
		plan: [['p.md', withHeader('review: skip')]],
		review: [['r.md', withHeader('review: skip')]],
		complete: [['c.md', withHeader('review: skip')]],
	});
	const [plan] = await discoverTickets(ticketsDir, 'plan', Infinity);
	const [review] = await discoverTickets(ticketsDir, 'review', Infinity);
	const [complete] = await discoverTickets(ticketsDir, 'complete', Infinity);

	assert.equal(nextStageFor(plan), 'implement');       // the field names one edge: implement → review
	assert.equal(nextStageFor(review), 'complete');      // not re-read as "skip the complete stage"
	assert.equal(nextStageFor(complete), null);
});

test('an implement ticket the agent wrote straight into complete/ is a stage overrun, reported with how to commit it by hand', async () => {
	// regression: `ticket(implement): bug-lamina-autocommit-write-crash-leaves-cell-without-fact` skipped review/ unannounced
	const ticketsDir = await makeBoard({ complete: ['x.md'] });

	assert.equal(
		await stageOverrunFor({ slug: 'x', stage: 'implement', review: null }, ticketsDir),
		'x was directed implement → review, but the agent left it in complete/.  '
			+ 'Move it to review/ and commit as "ticket(implement): x", or commit it where it is with a subject that names the skipped stage.',
	);
});

test('a ticket left at its directed stage, parked in blocked/, or split away under new slugs is not a stage overrun', async () => {
	const ran = { slug: 'x', stage: 'implement', review: null };
	const rows = [
		['advanced as directed', ran, { review: ['x.md'] }],
		['review: skip directs it to complete/', { ...ran, review: 'skip' }, { complete: ['x.md'] }],
		['parked sideways in blocked/', ran, { blocked: ['x.md'] }],
		['split into new slugs', ran, { review: ['x-store.md', 'x-ui.md'] }],
		['split away, its slug reused from an earlier pruned completion', ran, { review: ['x-store.md'] }, { tombstones: [{ ...TOMB, slug: 'x', file: 'x.md' }] }],
	];

	for (const [name, ticket, places, extra] of rows) {
		assert.equal(await stageOverrunFor(ticket, await makeBoard(places, extra)), null, name);
	}
});

test('indexAllTickets records each ticket\'s resolved path, top-level and inside a backlog folder', async () => {
	const ticketsDir = await makeBoard({ implement: ['a.md'], 'backlog/GA': ['b.md'] }, { releases: RELEASES });
	const index = await indexAllTickets(ticketsDir);

	assert.equal(index.get('a').path, join(ticketsDir, 'implement', 'a.md'));
	assert.equal(index.get('b').path, join(ticketsDir, 'backlog', 'GA', 'b.md'));
});

test('restoreTicketPath moves a ticket back to its original stage, undoing an agent\'s own uncommitted move', async () => {
	// Simulates what a gate-command retry needs: the agent moved x.md on to review/ as its last
	// step, uncommitted, before the gate rejected the attempt. `implement: []` just pre-creates
	// the source folder the real runner always has standing (`run.mjs` re-creates every known
	// stage folder after each run) — `restoreTicketPath` is not itself responsible for that.
	const ticketsDir = await makeBoard({ review: ['x.md'], implement: [] });
	const ticket = { slug: 'x', path: join(ticketsDir, 'implement', 'x.md') };

	assert.equal(await restoreTicketPath(ticketsDir, ticket), true);
	assert.equal(await readFile(ticket.path, 'utf-8'), withHeader());
	await assert.rejects(readFile(join(ticketsDir, 'review', 'x.md'), 'utf-8'), { code: 'ENOENT' });
});

test('restoreTicketPath is a no-op when the ticket already sits at the given path', async () => {
	const ticketsDir = await makeBoard({ implement: ['x.md'] });
	const ticket = { slug: 'x', path: join(ticketsDir, 'implement', 'x.md') };

	assert.equal(await restoreTicketPath(ticketsDir, ticket), false);
	assert.equal(await readFile(ticket.path, 'utf-8'), withHeader());
});

test('restoreTicketPath is a no-op when the ticket is no longer found on the board at all', async () => {
	const ticketsDir = await makeBoard({}, { tombstones: [{ ...TOMB, slug: 'x', file: 'x.md' }] });
	const ticket = { slug: 'x', path: join(ticketsDir, 'implement', 'x.md') };

	assert.equal(await restoreTicketPath(ticketsDir, ticket), false);
});

test('shardGuard keeps a runner-shards: board inside its split: it refuses a start that leaves it and names the shard owning each --only slug', () => {
	const runnerShards = { count: 2, declaredIn: ['tickets/rules/runners.md'] };
	const shard = (index, count) => ({ index, count });
	const owner = slug => [0, 1].find(index => inShard(slug, shard(index, 2)));
	const ok = { refuse: null, warnings: [] };
	const UNSHARDED = /^this board is split 2 ways \(tickets\/rules\/runners\.md declares runner-shards: 2\) and this runner has no share of it\.  Start with one of:\n  --shard k\/2 .*\n  --only <slugs> .*\n  --whole-board .*$/;
	const rows = [
		['no declaration, no flags', { runnerShards: null }, ok],
		['no declaration, any shard count', { runnerShards: null, shard: shard(0, 3) }, ok],
		['no declaration, --only', { runnerShards: null, only: new Set(['gamma']) }, ok],
		['no declaration, --whole-board', { runnerShards: null, wholeBoard: true }, ok],
		['matching --shard', { shard: shard(1, 2) }, ok],
		['matching --shard with --only', { shard: shard(0, 2), only: new Set(['gamma']) }, ok],
		['--whole-board', { wholeBoard: true }, ok],
		['--whole-board with --only', { wholeBoard: true, only: new Set(['gamma']) }, ok],
		['mismatched --shard, dry run', { shard: shard(0, 3), dryRun: true }, ok],
		['unsharded, dry run', { dryRun: true }, ok],
		['mismatched --shard', { shard: shard(0, 3) }, { refuse: '--shard 0/3 does not match this board: tickets/rules/runners.md declares runner-shards: 2, so every runner starts with --shard k/2', warnings: [] }],
		['unsharded', {}, { refuse: UNSHARDED, warnings: [] }],
		['--whole-board with --shard, even undeclared and dry', { runnerShards: null, wholeBoard: true, shard: shard(0, 2), dryRun: true }, { refuse: '--whole-board works every ticket and --shard only one share of them — pass one or the other', warnings: [] }],
		['--only alone', { only: new Set(['gamma', 'beta']) }, { refuse: null, warnings: ['gamma', 'beta'].map(slug => `--only "${slug}" is shard ${owner(slug)} of 2 — stop or skip that runner for it, or it may be worked twice`) }],
	];

	for (const [name, flags, expected] of rows) {
		const { refuse, warnings } = shardGuard({ runnerShards, shard: null, only: null, wholeBoard: false, dryRun: false, ...flags });
		if (expected.refuse instanceof RegExp) assert.match(refuse, expected.refuse, name);
		else assert.equal(refuse, expected.refuse, name);
		assert.deepEqual(warnings, expected.warnings, name);
	}
});
