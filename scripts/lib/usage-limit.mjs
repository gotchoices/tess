/**
 * Usage limits: how long to wait once an agent reports that its account has
 * spent its allowance (a session, weekly or per-model limit), and the wait.
 *
 * An adapter recognizes the report and says when the limit resets;
 * `runAgent` (lib/process.mjs) waits here and starts the agent again.
 */

/** Past the stated reset, so the first call does not race it. */
const RESET_MARGIN_MS = 60 * 1000;

/** Shortest wait, so a reset time already behind us cannot start agents in a tight loop. */
const MIN_WAIT_MS = 5 * 60 * 1000;

/** Wait before trying again when the agent did not say when its limit resets. */
const UNKNOWN_RESET_WAIT_MS = 30 * 60 * 1000;

/** How often a wait looks at the clock and the stop request. */
const POLL_MS = 5 * 1000;

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];

/** `resets 3:40pm (America/Denver)`, `resets Nov 29, 10am (America/Denver)`. Groups: month, day, hour, minute, am/pm, zone. */
const RESET_RE = /\bresets\s+(?:([a-z]{3})[a-z]*\s+(\d{1,2})(?:,|\s+at)?\s+)?(\d{1,2})(?::(\d{2}))?\s*(am|pm)(?:\s*\(([^)]+)\))?/i;

/** The wall clock in `timeZone` at `ms`, encoded as the UTC timestamp that reads the same. Throws on an unknown zone. */
function wallClock(ms, timeZone) {
	const parts = new Intl.DateTimeFormat('en-US', {
		timeZone, hourCycle: 'h23',
		year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric',
	}).formatToParts(ms);
	const part = type => Number(parts.find(p => p.type === type).value);
	return Date.UTC(part('year'), part('month') - 1, part('day'), part('hour'), part('minute'), part('second'));
}

/** The instant at which `timeZone`'s wall clock reads `wall` (encoded as `wallClock` does). */
function instantOf(wall, timeZone) {
	const offsetAt = ms => wallClock(ms, timeZone) - Math.floor(ms / 1000) * 1000;
	// The first offset is read hours away from the answer; the second corrects it across a clock change.
	const guess = wall - offsetAt(wall);
	return wall - offsetAt(guess);
}

/**
 * The reset time a limit message states, as epoch milliseconds, or null when it
 * states none this can read. The message gives no year, and often no date: the
 * time meant is the next one, or one just passed while the message was on its way.
 */
export function parseResetTime(text, now = Date.now()) {
	const m = RESET_RE.exec(text ?? '');
	if (!m) return null;
	const [, monthName, day, hour, minute = '0', meridiem, timeZone] = m;
	const hours = (Number(hour) % 12) + (meridiem.toLowerCase() === 'pm' ? 12 : 0);
	try {
		const today = new Date(wallClock(now, timeZone));
		if (monthName) {
			const month = MONTHS.indexOf(monthName.toLowerCase());
			if (month === -1) return null;
			const inYear = year => instantOf(Date.UTC(year, month, Number(day), hours, Number(minute)), timeZone);
			const thisYear = inYear(today.getUTCFullYear());
			return thisYear >= now - DAY_MS ? thisYear : inYear(today.getUTCFullYear() + 1);
		}
		const onDay = offset => instantOf(Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate() + offset, hours, Number(minute)), timeZone);
		return [-1, 0, 1].map(onDay).find(at => at >= now - HOUR_MS);
	} catch {
		return null;  // a time zone this Node does not know
	}
}

/** When to start the agent again, as epoch milliseconds. `resetsAt` is null when the agent did not say. */
export function resumeTime(resetsAt, now = Date.now()) {
	if (resetsAt == null) return now + UNKNOWN_RESET_WAIT_MS;
	return Math.max(resetsAt + RESET_MARGIN_MS, now + MIN_WAIT_MS);
}

/**
 * Wait until `until`. Returns false when `stopRequested` ended the wait early.
 * Polls the clock rather than sleeping once for the whole wait: a timer stands
 * still while the computer is suspended, and would overshoot by that long.
 */
export async function waitUntil(until, { stopRequested = async () => false, pollMs = POLL_MS } = {}) {
	for (;;) {
		if (await stopRequested()) return false;
		const left = until - Date.now();
		if (left <= 0) return true;
		await new Promise(resolve => setTimeout(resolve, Math.min(left, pollMs)));
	}
}
