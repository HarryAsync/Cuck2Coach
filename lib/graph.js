const { KINDS } = require('./effects');

/** Shortest way from `from` along `next(id) -> ids`: Map id -> the id before it. */
function reach(from, next) {
  const prev = new Map([[from, null]]), todo = [from];
  for (let i = 0; i < todo.length; i++) for (const b of next(todo[i])) if (!prev.has(b)) { prev.set(b, todo[i]); todo.push(b); }
  return prev;
}
const wayTo = (prev, id) => { const out = []; for (let x = id; x != null; x = prev.get(x)) out.push(x); return out; }; // id first

/** nodes: Map id -> {id, changed, test, effects, tests, entry, starts}; edges: [{from, to, lines}], lines being where `from` uses `to`.
 *  A journey starts where nobody calls (a route, a screen), goes through a changed function and ends at an effect.
 *  What a caller does after the changed function returned belongs to it as well: a wrong total is charged by the next line. */
function journeys(nodes, edges) {
  const down = new Map([...nodes.keys()].map(k => [k, []])), up = new Map([...nodes.keys()].map(k => [k, []]));
  for (const e of edges) if (e.from !== e.to) { down.get(e.from).push(e); up.get(e.to).push(e); }
  const live = id => !nodes.get(id).test, known = new Map();
  /** Effects at or below `id`, counting only what `id` does from line `after` on, without going back into `skip`. */
  const below = (id, after, skip) => {
    const key = id + '\0' + after + '\0' + skip;
    if (known.has(key)) return known.get(key);
    const first = new Set(down.get(id).filter(e => e.to !== skip && Math.max(...e.lines) >= after).map(e => e.to));
    const prev = reach(id, x => (x === id ? [...first] : down.get(x).map(e => e.to)).filter(y => y !== skip && live(y)));
    const out = [];
    for (const x of prev.keys()) for (const f of nodes.get(x).effects) if (x !== id || f.line >= after) out.push({ ...f, id: x, via: wayTo(prev, x).reverse().slice(1) });
    known.set(key, out);
    return out;
  };

  const out = [];
  for (const c of nodes.values()) {
    if (!c.changed || c.test) continue;
    const prev = reach(c.id, x => up.get(x).map(e => e.from).filter(live));
    let roots = [...prev.keys()].filter(x => nodes.get(x).starts || !up.get(x).some(e => live(e.from)));
    if (!roots.length) roots = [c.id]; // only in a cycle
    for (const root of roots) {
      const path = wayTo(prev, root), ends = [], seen = new Set(); // root ... c
      for (let i = path.length - 1; i >= 0; i--) {
        const inner = path[i + 1], after = inner ? Math.min(...down.get(path[i]).find(e => e.to === inner).lines) : 0;
        for (const f of below(path[i], after, inner || '')) {
          const key = f.id + ':' + f.line;
          if (seen.has(key)) continue;
          seen.add(key);
          ends.push({ kind: f.kind, line: f.line, text: f.text, id: f.id, back: inner ? path[i] : null, via: f.via });
        }
      }
      ends.sort((a, b) => KINDS[b.kind].risk - KINDS[a.kind].risk); // stable: the nearest one first
      const end = ends[0], steps = path.map(id => ({ id }));
      if (end) end.via.filter(id => !path.includes(id)).forEach((id, i) => steps.push({ id, back: i ? null : end.back }));
      out.push({ id: root + '>' + c.id, root, target: c.id, steps, ends });
    }
  }
  // two changed functions on one way are one journey
  const has = (j, id) => j.steps.some(s => s.id === id);
  const kept = out.filter(j => !out.some(k => k !== j && k.root === j.root && has(k, j.target) && (!has(j, k.target) || k.steps.length > j.steps.length || (k.steps.length === j.steps.length && out.indexOf(k) < out.indexOf(j)))
    && (k.ends[0]?.id === j.ends[0]?.id && k.ends[0]?.line === j.ends[0]?.line)));
  for (const j of kept) Object.assign(j, risk(j, nodes));
  return kept.sort((a, b) => b.risk - a.risk || a.steps.length - b.steps.length);
}

/** The order is a rule, not a judgement: what it ends in, who can start it, how much changed, whether a test covers it. */
function risk(j, nodes) {
  const why = [], n = j.steps.filter(s => nodes.get(s.id).changed).length, entry = nodes.get(j.root).entry;
  const kinds = [...new Set(j.ends.map(e => e.kind))];
  let r = (kinds.length ? KINDS[kinds[0]].risk * 10 : 0) + Math.min(kinds.length, 4);
  if (kinds.length && KINDS[kinds[0]].risk > 1) why.push(KINDS[kinds[0]].label.toLowerCase());
  if (entry?.kind === 'route') { r += 6; why.push('starts with a web request'); }
  if (n > 1) { r += Math.min(n, 5) * 2; why.push(`${n} changed functions on the way`); }
  if (!nodes.get(j.target).tests?.length) { r += 4; why.push('no test reaches the change'); }
  return { risk: r, why };
}

/** Everything that directly or indirectly calls `id`. */
function upstream(id, edges) {
  const seen = new Set(), todo = [id];
  while (todo.length) {
    const x = todo.pop();
    for (const { from, to } of edges) if (to === x && from !== id && !seen.has(from)) { seen.add(from); todo.push(from); }
  }
  return seen;
}

module.exports = { journeys, upstream };
