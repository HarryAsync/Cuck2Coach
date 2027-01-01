const nextTo = (edges, from, to) => {
  const m = new Map();
  for (const e of edges) if (e[0] !== e[1]) m.set(e[from], [...(m.get(e[from]) || []), e[to]]);
  return id => m.get(id) || [];
};
/** Everything reachable from `id` along `next`: Map id -> number of steps, nearest first. */
function reach(id, next) {
  const far = new Map([[id, 0]]);
  for (const x of far.keys()) for (const y of next(x)) if (!far.has(y)) far.set(y, far.get(x) + 1);
  return far;
}

const LARGE = 8;

/** nodes: Map id -> {id, changed, test}; edges: [caller, callee][].
 *  One flow per changed action, however many places start it. The action is the first changed function on the way:
 *  a changed function that it leads to is part of its flow. A flow with more than LARGE changes is several actions behind
 *  one door (a start-up function, a screen): each of them in another file that has changes of its own gets its own flow. Tests are no actions.
 *  `up` marks the steps before the action. */
function flows(nodes, edges) {
  const callees = nextTo(edges, 0, 1), callers = nextTo(edges, 1, 0), covered = new Set(), out = [];
  const live = id => nodes.get(id).changed && !nodes.get(id).test;
  const changesFrom = id => [...reach(id, callees).keys()].filter(live);

  const add = (root, apart) => {
    const down = id => callees(id).filter(c => !apart.has(c));
    const before = reach(root, callers), after = reach(root, down), seen = new Set(), steps = [];
    const up = [...before].filter(([id]) => !after.has(id)).reverse(), deep = up[0]?.[1] || 0; // farthest first
    const go = (id, depth) => {
      if (seen.has(id)) return;
      seen.add(id);
      steps.push({ id, depth, up: false });
      for (const c of down(id)) go(c, depth + 1);
    };
    go(root, deep);
    for (const id of seen) covered.add(id);
    steps.unshift(...up.map(([id, far]) => ({ id, depth: deep - far, up: true })));
    // a place that starts it: nobody calls it, or only its own circle does
    const starts = up.map(([id]) => id).filter(id => { const own = reach(id, callees); return callers(id).every(c => own.has(c)); });
    out.push({ root, starts, steps });
  };
  const split = root => {
    if (covered.has(root)) return;
    covered.add(root);
    const next = changesFrom(root).length <= LARGE ? [] // else the first changed functions behind it
      : [...reach(root, id => (id !== root && live(id) ? [] : callees(id))).keys()].filter(id => id !== root && live(id) && nodes.get(id).path !== nodes.get(root).path && changesFrom(id).filter(x => x !== root).length > 1);
    add(root, new Set(next));
    next.forEach(split);
  };
  for (const id of [...nodes.keys()].filter(live)) {
    const after = reach(id, callees);
    if ([...reach(id, callers).keys()].every(x => after.has(x) || !live(x))) split(id);
  }
  for (const id of [...nodes.keys()].filter(live)) if (!covered.has(id)) split(id); // behind a circle that was split
  const count = f => f.steps.filter(s => !s.up && live(s.id)).length;
  return out.sort((a, b) => count(b) - count(a));
}

/** The short story of a flow: where it starts, what lies between, then the changed functions in call order, at most LARGE of them, the nearest to the action.
 *  Rows are {kind, ids}; one with several ids is folded. Other functions that a step calls are not rows: the panel shows them inside it. */
function mainSteps({ starts, steps }, nodes) {
  const used = id => !nodes.get(id).test, first = starts.filter(used);
  const between = steps.filter(s => s.up && used(s.id) && !first.includes(s.id)).map(s => s.id);
  const rows = [{ kind: 'start', ids: first }, { kind: 'between', ids: between }].filter(r => r.ids.length);
  const changed = steps.filter(s => !s.up && nodes.get(s.id).changed), near = new Set([...changed].sort((a, b) => a.depth - b.depth).slice(0, LARGE));
  for (const s of changed) if (near.has(s)) rows.push({ kind: 'step', ids: [s.id] });
  return rows;
}

/** Everything that directly or indirectly calls `id`. */
function upstream(id, edges) {
  const all = reach(id, nextTo(edges, 1, 0));
  all.delete(id);
  return new Set(all.keys());
}

module.exports = { flows, mainSteps, upstream };
