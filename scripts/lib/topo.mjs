/**
 * Topological sort over the ticket snapshot.
 *
 * Tickets may declare `prereq: <slug>` pointing at other tickets that must land
 * first.  Within the snapshot, we verify the DAG and sort so prereqs run before
 * dependents.  A prereq edge is a fact and a sequence number a preference, so
 * the edge wins where the two disagree (`sequenceConflicts` lists those pairs).
 * Cycles are a hard error.
 */

import { byQueueOrder } from './tickets.mjs';

/** Every prereq edge whose two ends are both in `tickets`, as `{ prereq, dependent }`. */
function prereqEdges(tickets) {
	const bySlug = new Map();
	for (const t of tickets) {
		// If two tickets in the batch share a slug (different stages), index by
		// the first-seen copy; prereqs resolve to whichever is present.
		if (!bySlug.has(t.slug)) bySlug.set(t.slug, t);
	}
	return tickets.flatMap(dependent => dependent.prereqs
		.map(ref => ({ prereq: bySlug.get(ref), dependent }))
		.filter(({ prereq }) => prereq && prereq !== dependent));  // a prereq outside the snapshot is likely complete already
}

/**
 * The prereq edges whose sequence numbers say the opposite: the prereq carries
 * the later one.  Harmless to the order, since the sort follows the edge, but
 * the dependent then waits for its prereq's turn, so a runner names them once.
 */
export function sequenceConflicts(tickets) {
	return prereqEdges(tickets).filter(({ prereq, dependent }) =>
		prereq.sequence != null && dependent.sequence != null && prereq.sequence > dependent.sequence);
}

/**
 * Kahn's algorithm, picking among ready tickets in in-stage queue order
 * (sequence, then arrival) and, past that, in the order they were given —
 * discovery's, so the topo sort only ever moves a ticket to satisfy a prereq.
 */
export function topoSortAndCheck(tickets) {
	const position = new Map(tickets.map((t, i) => [t, i]));
	const graph = new Map(tickets.map(t => [t, []]));        // prereq-ticket → dependent-tickets
	const indegree = new Map(tickets.map(t => [t, 0]));

	for (const { prereq, dependent } of prereqEdges(tickets)) {
		graph.get(prereq).push(dependent);
		indegree.set(dependent, indegree.get(dependent) + 1);
	}

	const queue = tickets.filter(t => indegree.get(t) === 0);
	const sorted = [];
	while (queue.length > 0) {
		queue.sort((a, b) => byQueueOrder(a, b) || position.get(a) - position.get(b));
		const next = queue.shift();
		sorted.push(next);
		for (const dep of graph.get(next)) {
			indegree.set(dep, indegree.get(dep) - 1);
			if (indegree.get(dep) === 0) queue.push(dep);
		}
	}

	if (sorted.length < tickets.length) {
		const cyclic = tickets.filter(t => indegree.get(t) > 0).map(t => t.file).join(', ');
		throw new Error(`Cycle detected in ticket prereqs involving: ${cyclic}`);
	}

	return sorted;
}
