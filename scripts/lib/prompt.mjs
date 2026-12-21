/**
 * Builds agent prompts: the per-ticket prompt (workflow rules + ticket
 * contents + framing) and the gardener's (garden rules + shared conventions +
 * backlog inventory + human feedback).
 *
 * If the project has the local code-search MCP server wired up AND the index
 * has been built, a directive block is injected at the END of the prompt
 * naming the exact `mcp__<server>__<tool>` ids — agents weight the last
 * instruction in the prompt heavily, so this is where the nudge has the most
 * effect.  When search isn't available, no mention of it appears at all.
 *
 * The rules file contains `<!-- stage:NAME -->...<!-- /stage -->` blocks for
 * every stage so a human reads one coherent document; at prompt-build time we
 * keep only the active stage's block, reducing cognitive load and leaving
 * room for per-stage rules to grow without bloating cross-stage context.
 * The project's rules addenda (`tickets/rules/*.md`) follow the core rules,
 * filtered the same way.
 */

import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { bypassesReview, formatSeq, nextStageFor } from './tickets.mjs';
import { DECISION_DONE, DECISION_OTHER, optionFor, parseBrief } from './brief.mjs';
import { RULES_DIR, readProjectRules } from './project-rules.mjs';
import { detectSearch } from './detect-search.mjs';
import { boardCheckLines, inventoryText, releaseSummary } from './garden-inventory.mjs';
import { stageCommits } from './stage-commits.mjs';

/**
 * Build the full prompt for a ticket.
 *
 * `prereqNotes` (from lib/tickets.mjs) carries the prereq resolutions the
 * ticket file cannot explain on its own — a slug that landed and was later
 * pruned out of `complete/`, or one nothing on the board vouches for.  Agents
 * have mis-triaged the former as blocked-on-missing-work, so it goes in the
 * prompt, not just the runner's console.
 */
export async function buildPrompt(ticket, tessRoot, repoRoot, prereqNotes = []) {
	const rulesFile = join(tessRoot, 'agent-rules', 'tickets.md');
	const [content, rules, projectRules, searchServer] = await Promise.all([
		readFile(ticket.path, 'utf-8'),
		readFile(rulesFile, 'utf-8'),
		readProjectRules(join(repoRoot, 'tickets')),
		detectSearch(repoRoot),
	]);

	const sections = [
		`# Ticket: ${ticket.file} (stage: ${ticket.stage}, sequence: ${formatSeq(ticket.sequence)})`,
		`# Next stage: ${nextStageFor(ticket)}`,
		'',
		'## Ticket workflow rules:',
		'',
		filterStageBlocks(rules, ticket.stage),
		// NOTE: every addendum rides in every ticket prompt, uncapped.  If addenda grow large, cap
		// their size or require stage blocks, so each stage pays only for the text it uses.
		...projectRuleSections(projectRules.rules, ticket.stage),
		'',
		`## Contents of \`${ticket.path}\`:`,
		'',
		content,
		'',
		'## End',
	];

	if (prereqNotes.length > 0) {
		sections.push(
			'',
			'## Prereq status (resolved by the runner)',
			'',
			...prereqNotes.map(n => `- ${n}`),
			'',
			'A prereq marked `pruned` has already landed — its ticket was archived and swept out of `complete/`. Treat it as done.',
		);
	}

	if (ticket.stage === 'review') {
		const commits = await stageCommits(join(repoRoot, 'tickets'), ticket.slug, 'implement');
		sections.push(...implementCommitsSection(ticket.slug, commits));
	}
	if (bypassesReview(ticket)) sections.push(...reviewSkipSection());
	if (ticket.decision) sections.push(...decisionSection(content));

	if (searchServer) {
		sections.push(searchDirective(searchServer));
	}

	sections.push(
		'Work ticket as described above.',
		'Do NOT commit — runner handles commits after you complete.',
	);

	return sections.join('\n');
}

/**
 * Told to a review agent: the implement stage's commits, which the review rules
 * say to read first.  The runner lists them because an interrupted implement run
 * leaves part of the change in a resume-note or salvage commit, which a search
 * for the last `ticket(implement):` commit never finds (lib/stage-commits.mjs).
 */
function implementCommitsSection(slug, commits) {
	const heading = ['', '## The implement stage\'s commits (listed by the runner)', ''];
	if (commits.length === 0) {
		return [
			...heading,
			`The runner found no implement-stage commit for \`${slug}\` in this checkout's history. Find the change by hand (\`git log -F --grep=${slug} --format='%h %s'\`), and say in your review findings how you found it.`,
			'',
		];
	}
	const hashes = commits.map(commit => commit.hash.slice(0, 12));
	return [
		...heading,
		commits.length === 1
			? 'The change under review is this one commit:'
			: `The change under review is all ${commits.length} of these commits, oldest first. An interrupted run left part of the change in the earlier ones, and the last shows only what the resumed run changed:`,
		'',
		...commits.map((commit, i) => `- \`${hashes[i]}\` ${commit.subject}`),
		'',
		`Read ${commits.length === 1 ? 'it' : 'every one'}: \`git show ${hashes.join(' ')}\`.`,
		'',
	];
}

/**
 * Told to an implement agent whose ticket declares `review: skip`.
 *
 * The runner has already taken the review edge out of this ticket's graph — it
 * commits the transition as implement → complete either way — so this section
 * is not what makes the skip happen.  It exists because the implement stage
 * rules, a few thousand tokens earlier in the same prompt, say to hand off
 * into `review/`; without an override the agent would write the wrong file
 * into the wrong folder.  Late in the prompt, where agents weight instructions
 * most heavily.
 */
function reviewSkipSection() {
	return [
		'',
		'## Review stage skipped for this ticket',
		'',
		'This ticket\'s header declares `review: skip`, so the runner has removed the review stage from its path: `implement/ → complete/`.',
		'Where the stage rules above say to hand off into `review/`, write the `complete/` ticket instead — the archived summary of finished work (what was built, key files, testing notes, usage).',
		'No reviewer comes after you: the implement stage\'s own bar for build, tests and an honest account of what was left undone is the last one this ticket gets.',
		'If the work turns out to need a review pass after all — it was less mechanical than the ticket assumed, or you are unsure of a change you made — write the `review/` ticket as normal and say why in it. The skip is the ticket author\'s estimate, not an instruction to lower the bar.',
		'',
	];
}

/**
 * Told to the agent whose ticket still carries a human's answer — one that
 * came out of `blocked/` when it was answered and has not been applied yet:
 * the answer, resolved against the brief so "A" is never left for the agent to
 * look up and misread.  Late in the prompt for the same reason as
 * `reviewSkipSection`: the ticket body above it was written before anyone had
 * decided, and argues for its own recommendation.
 */
function decisionSection(content) {
	const brief = parseBrief(content);
	const option = optionFor(brief, brief.decision);
	const answer = option
		? `option ${option.key}: ${option.text}`
		: brief.decision === DECISION_DONE
			? 'done — the human performed the step or made the observation this ticket waited on'
			: brief.decision === DECISION_OTHER
				? 'none of the listed options — the note below is the answer'
				: `"${brief.decision}", which names no listed option — read it with the note below as the answer in the human's own words`;
	return [
		'',
		'## The decision to apply',
		'',
		`- Decision: ${answer}`,
		`- Note: ${brief.decisionNote ?? '(none)'}`,
		`- Decided by: ${brief.decided ?? '(not recorded)'}`,
		...(brief.recommend && option && option.key.toLowerCase() !== brief.recommend.key.toLowerCase()
			? [`- This is NOT the option the ticket recommended (${brief.recommend.key}). Apply the human's choice; the recommendation was declined.`]
			: []),
		'',
		'This ticket came out of `blocked/` when a human answered it, and nothing has applied the answer yet. Apply exactly this as part of this stage\'s work, as *A ticket that arrives with a decision* in the rules above describes. Where the note and the option text differ, the note wins. If it cannot be applied as written, do not guess: send the ticket back to `blocked/` with a sharper question.',
		'',
	];
}

/**
 * Build the distill pass's prompt for one blocked ticket.
 *
 * `entry` is the ticket's inbox entry (lib/inbox.mjs `readInbox`), `reasons`
 * why it is due this pass, `others` the rest of the inbox as entries (so the
 * agent can see a sibling that the same answer would settle), and `rules` the
 * project rules addenda.
 */
export async function buildDistillPrompt(tessRoot, repoRoot, { entry, reasons, others, rules, date }) {
	const [distillRules, sharedRules, content, searchServer] = await Promise.all([
		readFile(join(tessRoot, 'agent-rules', 'distill.md'), 'utf-8'),
		readFile(join(tessRoot, 'agent-rules', 'tickets.md'), 'utf-8'),
		readFile(entry.path, 'utf-8'),
		detectSearch(repoRoot),
	]);

	const sections = [
		`# Distill pass — tickets/blocked/${entry.file}`,
		'',
		'## Distill rules:',
		'',
		distillRules,
		'',
		'## Shared workflow conventions (stage-specific blocks removed):',
		'',
		filterStageBlocks(sharedRules, null),
		...projectRuleSections(rules, null),
		'',
		`## Why this ticket is due`,
		'',
		...reasons.map(reason => `- ${reason}`),
		'',
		`Today is ${date}; that is the value \`checked:\` takes once you have verified the ticket against the tree.`,
		'',
		'## What waits on this ticket (derived from `prereq:` — do not write it into the ticket)',
		'',
		...(entry.waiting.length > 0 ? entry.waiting.map(w => `- ${w.slug} (${w.stage}/)`) : ['- nothing']),
		'',
		'## The rest of the inbox (one line each — read a file before you merge with it)',
		'',
		...(others.length > 0
			? others.map(other => `- ${other.file}: ${other.brief.question ?? other.description ?? '(no description)'}`)
			: ['- (no other blocked tickets)']),
		'',
		`## Contents of \`${entry.path}\`:`,
		'',
		content,
		'',
		'## End',
	];

	if (searchServer) sections.push(searchDirective(searchServer));

	sections.push(
		'Distill this one ticket as described above.',
		'Do NOT commit — the runner handles the commit after you complete.',
	);

	return sections.join('\n');
}

/**
 * Build the gardener's prompt for one pass over the backlog.
 *
 * `inventory` is lib/garden-inventory.mjs `buildInventory`'s result, `rules`
 * the project rules addenda (`readProjectRules(…).rules`), and `board`
 * `checkBoard`'s `{ errors, warnings }`, which get a section only when there
 * are any.  A null `feedback` means none was given, and the prompt then
 * forbids every move the garden rules reserve for the human.
 */
export async function buildGardenPrompt(tessRoot, repoRoot, { inventory, releases, rules, board, declineAfterDays, feedback }) {
	const [gardenRules, sharedRules, searchServer] = await Promise.all([
		readFile(join(tessRoot, 'agent-rules', 'garden.md'), 'utf-8'),
		readFile(join(tessRoot, 'agent-rules', 'tickets.md'), 'utf-8'),
		detectSearch(repoRoot),
	]);
	const { top, folders } = inventory.counts;
	const boardLines = boardCheckLines(board);

	const sections = [
		`# Backlog gardening pass — ${top + folders} ticket(s) in tickets/backlog/ (${top} at the top level, ${folders} in sub-folders)`,
		'',
		'## Gardening rules:',
		'',
		gardenRules,
		'',
		'## Shared workflow conventions (stage-specific blocks removed):',
		'',
		filterStageBlocks(sharedRules, null),
		...projectRuleSections(rules, null),
	];

	if (boardLines.length > 0) {
		sections.push(
			'',
			'## Board check',
			'',
			'The runner\'s startup board check finds these on the current board. Report them; do not rename folders or move tickets to clear them.',
			'',
			...boardLines,
		);
	}

	sections.push(
		'',
		'## Backlog inventory (headers only — read the full files you act on):',
		'',
		releaseSummary(releases),
		`Paths are relative to tickets/backlog/. \`age\` is whole days since the ticket arrived at the top level of backlog/, read from git history (\`new\`: no commit has put it there yet). \`PROPOSE-DECLINE\` marks an age of ${declineAfterDays} days or more.`,
		'',
		...inventoryText(inventory.groups),
		'## Human feedback:',
		'',
		feedback ?? 'None provided this pass — consolidate, backfill, rank, and propose declines only. Do NOT decline, promote, defer, or pull forward any ticket.',
		'',
		'## End',
	);

	if (searchServer) {
		sections.push(searchDirective(searchServer));
	}

	sections.push(
		'Work the gardening pass as described above.',
		'Do NOT commit — the runner handles the commit after you complete.',
	);

	return sections.join('\n');
}

/**
 * Prompt lines for the project's rules addenda (lib/project-rules.mjs): per
 * addendum, a blank line, a `## Project rules (tickets/rules/<name>)` heading,
 * a blank line and its body with stage blocks filtered by `filterStageBlocks`
 * (`keepStage` null strips them all, as for the gardener).  An addendum with
 * nothing left to say — a declaration-only file — adds no heading.
 */
export function projectRuleSections(rules, keepStage) {
	return rules.flatMap(({ name, body }) => {
		const text = filterStageBlocks(body, keepStage).trim();
		return text === '' ? [] : ['', `## Project rules (tickets/${RULES_DIR}/${name})`, '', text];
	});
}

// Strip every `<!-- stage:NAME -->...<!-- /stage -->` block except the one
// matching `keepStage`; pass `null` to strip ALL stage blocks (used by the
// gardener, which wants only the cross-stage conventions).  Falls through
// unchanged when the file has no markers (legacy) or a named keepStage isn't
// marked (config skew) — both are safer than emptying the rules section.
// Line endings are normalized to LF before processing so CRLF checkouts
// (Windows) match the same regexes.
export function filterStageBlocks(rules, keepStage) {
	const normalized = rules.replace(/\r\n/g, '\n');
	const stageNames = [...normalized.matchAll(/<!-- stage:(\w+) -->/g)].map(m => m[1]);
	if (stageNames.length === 0) return normalized;
	if (keepStage !== null && !stageNames.includes(keepStage)) return normalized;
	const filtered = normalized.replace(
		/<!-- stage:(\w+) -->\n?([\s\S]*?)\n?<!-- \/stage -->\n?/g,
		(_match, name, body) => name === keepStage ? body + '\n' : '',
	);
	// Collapse the blank-line runs left behind where blocks were removed.
	return filtered.replace(/\n{3,}/g, '\n\n');
}

export function searchDirective(serverName) {
	// MCP tool ids preserve the server name verbatim — e.g. server "code-search"
	// gives `mcp__code-search__search_code` (with the dash, not an underscore).
	// Full tool surface is documented in the project's root AGENTS.md (see
	// tess/agent-rules/search.md, appended by `init.mjs --with-search`).  This
	// block exists to (a) load the deferred schemas, (b) recency-bias the agent
	// toward search before grep/Glob/Read, and (c) embed the choice rule —
	// agents have been seen feeding identifier lists into search_code, which
	// embeds as noise (weak-top warning) and wastes a tool call.
	const ns = `mcp__${serverName}__`;
	const toolNames = [`${ns}search_code`, `${ns}find_references`, `${ns}read_chunk`];
	return [
		'',
		'## Code-search tools',
		'',
		'Deferred tools — load schemas first:',
		'',
		`    ToolSearch({ query: "select:${toolNames.join(',')}" })`,
		'',
		'Use them before grep/Glob/Read for codebase exploration. Picking right one matters:',
		'',
		'- **Identifier-shaped query** (single symbol, camelCase, snake_case, or name list like `fooBar bazQux`) → `find_references`.',
		'- **Prose query** ("where do we…", "what handles…", identifier unknown) → `search_code`.',
		'',
		'`search_code` embeds query as natural language, so identifier bag collapses to noise (negative cosine / "weak top" warning). On weak-top result, switch tool or rephrase — do not trust relative-% ranking on noisy hits. See AGENTS.md § Code search for full tool surface, parameters, fallback rules.',
		'',
	].join('\n');
}
