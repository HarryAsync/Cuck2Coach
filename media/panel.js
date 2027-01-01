const vs = acquireVsCodeApi();
const app = document.getElementById('app');
let S = null, flow = 0, sel = null, full = false, small = false; // small: show the flows of a single step too
let flipped = new Set(); // steps opened by hand in the short view, closed by hand in the full one
const loading = new Set();

/** el('p.dim', {onclick}, 'text', child): text is never parsed as HTML. */
function el(spec, props, ...kids) {
  const [tag, ...cls] = spec.split('.'), e = document.createElement(tag);
  e.className = cls.join(' ');
  for (const [k, v] of Object.entries(props || {})) if (v !== undefined) k.includes('-') || k === 'role' ? e.setAttribute(k, v) : e[k] = v;
  e.append(...kids.flat(Infinity).filter(k => k != null && k !== false));
  return e;
}
const send = (type, more) => vs.postMessage({ type, ...more });
const link = (text, onclick, more) => el('button.link', { onclick, ...more }, text);
const plural = (n, w) => `${n} ${w}${n === 1 ? '' : 's'}`;
/** 'CallService.initiateCall' -> 'Initiate call'; a route or another name that is not one word stays as it is. */
const title = name => { if (!/^[\w$.]+$/.test(name)) return name; const t = name.split('.').at(-1).replace(/[_$]+/g, ' ').replace(/([a-z\d])([A-Z])/g, '$1 $2').trim().toLowerCase(); return t ? t[0].toUpperCase() + t.slice(1) : name; };
const label = id => S.names.labels[id] || title(S.nodes[id].name);
const nameOf = f => S.names.flows[f.root]?.name || title(S.nodes[f.root].name);
const where = n => `${n.name}\n${n.path}:${n.line}`;

function draw() {
  if (!S) return app.replaceChildren(el('main.empty', null, el('p', null, 'No change is loaded.'), el('button.btn', { onclick: () => send('choose') }, 'Choose a change')));
  const f = S.flows[flow], y = scrollY, at = document.activeElement?.dataset?.key;
  app.replaceChildren(
    el('div.cols', null,
      el('nav', { 'aria-label': 'Flows' }, list()),
      el('main', null, f ? story(f) : el('p', null, 'No changed functions were found.'), left())),
    el('footer', null, el('span', null, S.label), link('All changes', () => send('all')), link('Refresh', () => send('refresh')), link('Choose another change', () => send('choose')),
      link(`Automatic explanations: ${S.auto ? 'on' : 'off'}`, () => send('auto'))));
  if (at) [...document.querySelectorAll('[data-key]')].find(e => e.dataset.key === at)?.focus({ preventScroll: true });
  scrollTo(0, y);
  for (const [id, d] of [['prev', -1], ['next', 1]]) if (document.getElementById(id)) document.getElementById(id).disabled = !near(d);
}
/** Flows, then in a fold the changes that nothing was found to lead to or from. */
function list() {
  const item = (x, i) => el('button.flow' + (i === flow ? '.on' : ''), { onclick: () => pick(i), 'aria-current': i === flow ? 'true' : undefined }, nameOf(x));
  const all = S.flows.map((x, i) => [x, i]), alone = all.filter(([x]) => x.main.length < 2), real = all.filter(([x]) => x.main.length > 1);
  if (!real.length || alone.length < 3) return all.map(a => item(...a));
  const open = small || alone.some(([, i]) => i === flow);
  return [real.map(a => item(...a)), el('button.flow.dim', { 'data-key': 'small', 'aria-expanded': String(open), onclick: () => { small = !open; if (!small && alone.some(([, i]) => i === flow)) pick(real[0][1]); else draw(); } }, `${open ? '▾' : '▸'} ${alone.length} single changes`), open && alone.map(a => item(...a))];
}
function pick(i) { flow = i; sel = S.flows[i]?.root ?? null; flipped = new Set(); draw(); }
function select(id) { sel = id; send('open', { id }); draw(); }

/* one flow */
function story(f) {
  const n = S.names, does = n.flows[f.root]?.does;
  const view = (text, on) => el('button' + (full === on ? '.on' : ''), { 'aria-pressed': String(full === on), onclick: () => { full = on; flipped = new Set(); draw(); } }, text);
  return [
    el('h1', null, nameOf(f)),
    does ? el('p.does', null, does) : n.waiting ? el('p.dim', { role: 'status' }, 'Claude is reading this flow…')
      : n.error ? el('p.err', null, n.error + ' ', link('Try again', () => send('names'))) : !S.auto && el('p', null, link('Describe these flows with Claude', () => send('names'))),
    el('div.bar', null, el('div.views', { role: 'group', 'aria-label': 'How much to show' }, view('Main steps', false), view('Full flow', true)),
      el('button.btn', { id: 'prev', 'data-key': 'prev', onclick: () => go(-1) }, 'Previous'), el('button.btn', { id: 'next', 'data-key': 'next', onclick: () => go(1) }, 'Next')),
    el('div.steps', { onkeydown: walk }, diagram(f)),
    sel && S.nodes[sel] && detail(S.nodes[sel])];
}

/** The rows of a flow. Unchanged functions that a step calls are folded into it; changed ones always have their own row. */
function diagram(f) {
  const own = new Set(f.main.flatMap(r => r.ids)), shown = new Set();
  const isOpen = key => flipped.has(key) !== full;
  const flip = key => { flipped.has(key) ? flipped.delete(key) : flipped.add(key); draw(); };
  /** Changed functions below `id` that have no row of their own here: they belong to another flow. */
  const hidden = id => { const seen = new Set([id]), out = []; for (const x of seen) for (const k of S.nodes[x].callees) if (!own.has(k) && !seen.has(k)) { seen.add(k); if (S.nodes[k].changed) out.push(k); } return out.length; };
  const fold = (key, count, changes) => el('button.fold' + (changes ? '.has' : ''), { 'data-key': 'fold:' + key, title: (isOpen(key) ? 'Hide' : 'Show what is inside') + (changes ? `, ${changes} changed` : ''), 'aria-expanded': String(isOpen(key)), onclick: () => flip(key) }, isOpen(key) ? '−' : `+${count}`);

  const step = id => {
    const n = S.nodes[id], again = shown.has(id);
    shown.add(id);
    const kids = n.callees.filter(k => k !== id && !own.has(k) && !S.nodes[k].test && !shown.has(k)), open = isOpen(id);
    const ask = () => { loading.add(id); if (!full) flipped.add(id); send('more', { id }); draw(); };
    const chip = again ? null : loading.has(id) ? el('span.fold', { role: 'status' }, '…')
      : !n.loaded ? el('button.fold', { 'data-key': 'fold:' + id, title: 'Look up what this step calls', 'aria-label': 'Look up what this step calls', onclick: ask }, '+')
        : kids.length ? fold(id, kids.length, hidden(id)) : null;
    const none = n.loaded && !n.changed && flipped.has(id) && el('div.dim.note', null, n.external.length ? 'Only calls code outside this project: ' + n.external.slice(0, 6).join(', ') : 'Calls nothing else that could be found.');
    const inside = !again && open && (kids.length ? kids.map(k => (shown.has(k) ? null : step(k))) : none);
    return el('div.step' + (n.changed ? '.chg' : '') + (id === sel ? '.sel' : ''), null,
      el('div.box', null, el('button.name', { 'data-key': 'step:' + id, 'data-id': id, title: where(n), 'aria-current': id === sel ? 'step' : undefined, onclick: () => select(id) }, label(id), n.changed && el('span.tag', null, 'Changed'), label(id) !== n.name && el('code', null, n.name)), chip),
      inside && el('div.inside', null, inside));
  };
  return f.main.map(r => {
    if (r.ids.length === 1) return step(r.ids[0]);
    const key = r.kind;
    return el('div.step.group', null,
      el('div.box', null, el('button.name', { 'data-key': 'group:' + key, onclick: () => flip(key) }, r.kind === 'start' ? `Starts from ${plural(r.ids.length, 'place')}` : `${plural(r.ids.length, 'step')} in between`), fold(key, r.ids.length)),
      isOpen(key) && el('div.inside', null, r.ids.map(step)));
  });
}

/** The step before (-1) or after (1) the selected one. The short view goes through main steps only, even when a fold is open. */
function near(d) {
  const all = [...document.querySelectorAll('.name[data-id]')], can = b => full || !b.closest('.inside');
  for (let i = all.findIndex(b => b.dataset.id === sel) + d; all[i]; i += d) if (can(all[i])) return all[i];
}
function go(d) {
  const id = near(d)?.dataset.id;
  if (!id) return;
  select(id);
  document.querySelector('.sel').scrollIntoView({ block: 'nearest' });
  return true;
}
function walk(e) {
  const d = { ArrowDown: 1, ArrowRight: 1, ArrowUp: -1, ArrowLeft: -1 }[e.key];
  if (!d) return;
  e.preventDefault();
  if (go(d)) document.querySelector('.sel .name').focus({ preventScroll: true });
}

function detail(n) {
  const ai = n.ai;
  return el('section', { 'aria-label': 'Selected step' }, el('h2', null, label(n.id)),
    ai ? [n.changed && ai.change && [el('h3', null, 'What changed'), el('p', null, ai.change)], el('h3', null, 'Explanation'), el('p', null, ai.does)]
      : n.waiting ? el('p.dim', { role: 'status' }, 'Claude is reading this step…')
        : el('p', null, n.error && el('span.err', null, n.error + ' '), link(n.error ? 'Try again' : 'Explain this step', () => { Object.assign(n, { waiting: true, error: undefined }); send('explain', { id: n.id }); draw(); })));
}

/** What the flows do not show: only there when there is something to say. */
function left() {
  const missed = [S.noServer.length > 0 && `Functions could not be read in ${S.noServer.join(', ')}. Install the VS Code extension for it, then refresh.`, S.cut && 'There are more callers than the flows show.'].filter(Boolean);
  return [S.other.length > 0 && el('details', null, el('summary', null, `${plural(S.other.length, 'changed file')} with changes outside these flows`),
    el('ul', null, S.other.map(o => el('li', null, link(o.path, () => send('diff', { path: o.path })), o.status === 'modified' ? '' : ` (${o.status})`)))),
  missed.map(t => el('p.warn', null, t))];
}

addEventListener('message', ({ data: m }) => {
  if (m.type === 'state') {
    const same = S?.label === m.label, root = same && S.flows[flow]?.root;
    S = m;
    const i = S.flows.findIndex(f => f.root === root);
    if (i < 0) return pick(0);
    flow = i;
    if (!S.nodes[sel]) sel = root;
  } else if (!S) return;
  else if (m.type === 'names') S.names = m.names;
  else if (m.type === 'more') { loading.delete(m.id); for (const n of m.nodes) S.nodes[n.id] = n; }
  else if (m.type === 'ai') {
    if (!S.nodes[m.id]) return;
    Object.assign(S.nodes[m.id], { ai: m.ai, waiting: m.waiting, error: m.error });
    if (m.id !== sel) return; // nothing on screen changes
  }
  draw();
});
draw();
send('ready');
