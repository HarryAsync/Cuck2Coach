/** nodes: Map id -> {id, changed, test}; edges: [caller, callee][].
 *  One flow per entry point (a node nobody in the graph calls), steps in call order. */
function flows(nodes, edges) {
  const down = new Map([...nodes.keys()].map(k => [k, []])), called = new Set();
  for (const [a, b] of edges) if (a !== b) { down.get(a).push(b); called.add(b); }
  const covered = new Set(), out = [];
  const walk = root => {
    const seen = new Set(), steps = [];
    const go = (id, depth) => {
      if (seen.has(id)) return;
      seen.add(id);
      steps.push({ id, depth });
      covered.add(id);
      for (const c of down.get(id)) go(c, depth + 1);
    };
    go(root, 0);
    if (steps.some(s => nodes.get(s.id).changed)) out.push({ root, steps, edges: edges.filter(([a, b]) => a !== b && seen.has(a) && seen.has(b)) });
  };
  for (const id of nodes.keys()) if (!called.has(id)) walk(id);
  for (const id of nodes.keys()) if (!covered.has(id)) walk(id); // only in a cycle
  const count = f => f.steps.filter(s => nodes.get(s.id).changed).length;
  return out.sort((a, b) => !!nodes.get(a.root).test - !!nodes.get(b.root).test || count(b) - count(a));
}

/** Everything that directly or indirectly calls `id`. */
function upstream(id, edges) {
  const seen = new Set(), todo = [id];
  while (todo.length) {
    const x = todo.pop();
    for (const [a, b] of edges) if (b === x && a !== id && !seen.has(a)) { seen.add(a); todo.push(a); }
  }
  return seen;
}

module.exports = { flows, upstream };
