/**
 * Waiting out a usage limit: reading the reset time, `runAgent`'s wait and
 * restart, and a stop file ending the wait.  The agent is a small Node script
 * that prints Claude stream records, read by the real Claude `formatStream`.
 */

import assert from 'node:assert/strict';
import { access, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

import { agents } from './agents/index.mjs';
import { handlePreExistingError } from './pre-existing-error.mjs';
import { runAgent } from './process.mjs';
import { runOneStage } from './run-ticket.mjs';
import { ensureLogsDir } from './logging.mjs';
import { readInProgress } from './state.mjs';
import { discoverTickets } from './tickets.mjs';
import { git, makeBoard } from './test-board.mjs';
import { parseResetTime, resumeTime, waitUntil } from './usage-limit.mjs';

const TESS_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const MINUTE = 60 * 1000;
const at = iso => Date.parse(iso);
const exists = path => access(path).then(() => true, () => false);

test('parseResetTime reads a time of day in the zone the message names', () => {
	const now = at('2026-12-31T20:43:00Z');  // 1:43pm in Denver
	assert.equal(parseResetTime('You\'ve hit your session limit · resets 3:40pm (America/Denver)', now), at('2026-12-31T22:40:00Z'));
	assert.equal(parseResetTime('You\'ve hit your weekly limit · resets 5pm (America/Denver)', now), at('2027-01-01T00:00:00Z'));
});

test('parseResetTime takes a time already past today as tomorrow\'s, unless it has only just passed', () => {
	const now = at('2026-12-31T22:42:00Z');  // 3:42pm in Denver
	assert.equal(parseResetTime('resets 12am (America/Denver)', now), at('2027-01-01T07:00:00Z'));
	assert.equal(parseResetTime('resets 3:40pm (America/Denver)', now), at('2026-12-31T22:40:00Z'));
});

test('parseResetTime reads a date, across a year end and a clock change', () => {
	assert.equal(
		parseResetTime('You\'ve hit your weekly limit · resets Nov 29, 10am (America/Denver) · out of usage credits', at('2026-11-26T12:00:00Z')),
		at('2026-11-29T17:00:00Z'),
	);
	assert.equal(parseResetTime('resets Jan 2, 10am (America/Denver)', at('2026-12-30T12:00:00Z')), at('2027-01-02T17:00:00Z'));
	// Denver goes from UTC-7 to UTC-6 at 2am on 2026-03-08.
	assert.equal(parseResetTime('resets Mar 8, 3am (America/Denver)', at('2026-03-07T12:00:00Z')), at('2026-03-08T09:00:00Z'));
});

test('parseResetTime is null when the message states no time it can read', () => {
	for (const text of [undefined, '', 'You\'ve hit your session limit', 'resets soon', 'resets 3pm (Nowhere/Special)']) {
		assert.equal(parseResetTime(text), null, String(text));
	}
});

test('resumeTime waits past the reset, and never so briefly that a stale reset spins', () => {
	const now = at('2026-12-31T20:00:00Z');
	assert.equal(resumeTime(now + 100 * MINUTE, now), now + 101 * MINUTE);
	assert.equal(resumeTime(now - 60 * MINUTE, now), now + 5 * MINUTE);
	assert.equal(resumeTime(null, now), now + 30 * MINUTE);
});

test('waitUntil ends at the time, or early on a stop request', async () => {
	assert.equal(await waitUntil(Date.now() + 30, { pollMs: 5 }), true);
	let polls = 0;
	assert.equal(await waitUntil(Date.now() + 60 * MINUTE, { pollMs: 1, stopRequested: async () => ++polls === 3 }), false);
});

const LIMIT_MESSAGE = 'You\'ve hit your session limit · resets 3:40pm (America/Denver)';
const result = (fields = {}) => ({ type: 'result', is_error: false, result: 'done', ...fields });
const limited = result({ is_error: true, result: LIMIT_MESSAGE });
const rateLimit = (status, resetsAt) => ({ type: 'rate_limit_event', rate_limit_info: { status, resetsAt, rateLimitType: 'five_hour' } });

/** What the Claude adapter makes of the last of `records`. */
async function lastFormatted(records) {
	const { formatStream } = await agents.claude(join('logs', 'x.prompt.md'), '');
	return records.map(record => formatStream(JSON.stringify(record))).at(-1);
}

test('the Claude adapter reports a limit from the rejected record, whatever the message says', async () => {
	const formatted = await lastFormatted([rateLimit('rejected', 1797127200), result({ is_error: true, result: 'some later wording' })]);
	assert.deepEqual(formatted.usageLimit, { resetsAt: 1797127200000 });
	assert.equal(formatted.exitCode, 1);
});

test('the Claude adapter reports a limit from the message alone', async () => {
	for (const message of [LIMIT_MESSAGE, 'You\'ve hit your Fable limit · resets 7pm (America/Denver). Switch to another model, or manage usage credits at https://claude.ai/settings/usage, to continue.']) {
		const { usageLimit } = await lastFormatted([rateLimit('allowed_warning', 1797127200), result({ is_error: true, result: message })]);
		assert.ok(usageLimit.resetsAt > Date.now() - 60 * MINUTE, message);
		assert.notEqual(usageLimit.resetsAt, 1797127200000, 'an allowed record\'s reset is not the one that was hit');
	}
	assert.deepEqual((await lastFormatted([result({ is_error: true, result: 'You\'ve hit your session limit' })])).usageLimit, { resetsAt: null });
});

test('the Claude adapter reports no limit for work that succeeded or failed another way', async () => {
	assert.equal((await lastFormatted([result({ result: `Documented "${LIMIT_MESSAGE}"` })])).usageLimit, undefined);
	assert.equal((await lastFormatted([rateLimit('allowed', 1797127200), result({ is_error: true, result: 'API Error: 500' })])).usageLimit, undefined);
	assert.equal((await lastFormatted([rateLimit('rejected', 1797127200), rateLimit('allowed', 1797127200), result({ is_error: true, result: 'API Error: 500' })])).usageLimit, undefined);
});

/**
 * Register an agent whose nth run prints the nth of `runs` (each a list of
 * stream records), and return the prompts it is given.  `onRun` is called as
 * each run starts.
 */
function useFakeAgent(t, runs, onRun = async () => {}) {
	const prompts = [];
	agents.fake = async (instructionFile, prompt) => {
		await onRun();
		const { formatStream } = await agents.claude(instructionFile, prompt);
		const output = runs[prompts.length].map(record => JSON.stringify(record)).join('\n') + '\n';
		prompts.push(prompt);
		return { cmd: process.execPath, args: ['-e', `process.stdout.write(${JSON.stringify(output)})`], formatStream };
	};
	t.after(() => { delete agents.fake; });
	return prompts;
}

test('runAgent waits out each limit it hits, then resumes the same work', async t => {
	const prompts = useFakeAgent(t, [[rateLimit('rejected', 1797127200), limited], [limited], [result()]]);
	const ticketsDir = await makeBoard();
	const logFile = join(await ensureLogsDir(ticketsDir), 'x.log');
	const waits = [];

	const outcome = await runAgent('fake', 'Do the work.', dirname(ticketsDir), logFile, { waitFor: async until => { waits.push(until); return true; } });

	assert.deepEqual(outcome, { exitCode: 0, timedOut: false, budgetTriggered: false });
	assert.equal(waits.length, 2);
	assert.equal(prompts[0], 'Do the work.');
	for (const prompt of prompts.slice(1)) {
		assert.ok(prompt.startsWith('Do the work.\n'));
		assert.ok(prompt.includes(logFile), 'the resumed agent is pointed at the log of the one cut off');
		assert.equal(prompt.split('## Resuming after a usage limit').length, 2, 'the note is added once, not once per limit');
	}
	const log = await readFile(logFile, 'utf-8');
	assert.equal(log.match(/\[runner\] Usage limit reached/g).length, 2);
	assert.match(log, /RESULT ✓ DONE/);
});

test('runAgent returns any other failure without waiting', async t => {
	useFakeAgent(t, [[result({ is_error: true, result: 'API Error: 500' })]]);
	const ticketsDir = await makeBoard();
	const logFile = join(await ensureLogsDir(ticketsDir), 'x.log');

	const outcome = await runAgent('fake', 'Do the work.', dirname(ticketsDir), logFile, { waitFor: () => assert.fail('waited') });

	assert.deepEqual(outcome, { exitCode: 1, timedOut: false, budgetTriggered: false });
});

/** A board in a git repo and the run context for it, with a fake agent that hits a limit just as someone asks for a stop. */
async function stoppedAtLimitRun(t) {
	const ticketsDir = await makeBoard({ implement: ['a.md', 'b.md'] });
	const repoRoot = dirname(ticketsDir);
	git(repoRoot, ['init', '-q']);
	await writeFile(join(ticketsDir, '.gitignore'), '.logs/\n.stop\n.in-progress\n.pre-existing-error.md\n');
	git(repoRoot, ['add', '-A']);
	git(repoRoot, ['commit', '-q', '-m', 'board']);
	const prompts = useFakeAgent(t, [[limited]], () => writeFile(join(ticketsDir, '.stop'), ''));
	const ctx = { ticketsDir, repoRoot, tessRoot: TESS_ROOT, tessVersion: 'test', logsDir: await ensureLogsDir(ticketsDir), opts: { agent: 'fake', dirtyTree: 'salvage', noSync: true } };
	return { ticketsDir, repoRoot, ctx, prompts };
}

test('a stop file ends the wait and the run, leaving the ticket for the next run to resume', async t => {
	const { ticketsDir, repoRoot, ctx, prompts } = await stoppedAtLimitRun(t);
	const [a, b] = await discoverTickets(ticketsDir, 'implement', Infinity);

	assert.deepEqual(await runOneStage(a, ctx, { label: '[test]' }), { kind: 'stopped' });

	assert.equal((await readInProgress(ticketsDir)).slug, 'a', 'the marker is what gives the next run its resume note');
	assert.equal(await exists(join(ticketsDir, '.stop')), false, 'the request is spent, so the next run starts');
	assert.equal(git(repoRoot, ['log', '--format=%s']).trim(), 'board', 'nothing was committed');
	assert.deepEqual(await runOneStage(b, ctx, { label: '[test]' }), { kind: 'stopped' });
	assert.equal(prompts.length, 1, 'no agent started after the stop');
});

test('a triage stopped at a limit keeps its report for the next run', async t => {
	const { ticketsDir, ctx, prompts } = await stoppedAtLimitRun(t);
	const report = join(ticketsDir, '.pre-existing-error.md');
	await writeFile(report, 'some.test.ts fails');

	await handlePreExistingError(ctx);
	assert.equal(await exists(report), true);

	assert.equal(await handlePreExistingError(ctx), false, 'the sweep at the end of the run starts no agent');
	assert.equal(prompts.length, 1);
});
