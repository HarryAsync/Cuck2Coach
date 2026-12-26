const vs = acquireVsCodeApi();
const app = document.getElementById('app');
let S = null, tab = 'flow', flow = 0, sel = null, plan = null, quiz = null, planText = '';
const busy = new Set(), errors = {};

/** el('p.dim', {onclick}, 'text', child): text is never parsed as HTML. */
function el(spec, props, ...kids) {
  const [tag, ...cls] = spec.split('.'), e = document.createElement(tag);
  e.className = cls.join(' ');
  Object.assign(e, props || {});
  e.append(...kids.flat(Infinity).filter(k => k != null && k !== false));
  return e;
}
const send = (type, more) => vs.postMessage({ type, ...more });
const btn = (text, onclick, more) => el('button.btn' + (more?.main ? '.main' : ''), { onclick, disabled: !!more?.disabled }, text);
const plural = (n, w) => `${n} ${w}${n === 1 ? '' : 's'}`;
const FACT = () => el('span.src', { title: 'Computed by git and the language server' }, 'From code');
const AI = () => el('span.src', { title: 'Written by Claude; it can be wrong' }, 'Claude');

function draw() {
  if (!S) return app.replaceChildren(el('main', null, el('p', null, 'No change is loaded.'), btn('Choose a change', () => send('choose'), { main: true })));
  const done = S.order.filter(id => S.nodes[id].done).length;
  const tabs = { flow: 'Flows', plan: 'Plan check', quiz: 'Test yourself', rest: 'Files and blind spots' };
  app.replaceChildren(
    el('header', null,
      el('div.row', null, el('h1', null, S.label), btn('All changes', () => send('all')), btn('Refresh', () => send('refresh')), btn('Choose another change', () => send('choose'))),
      el('div.dim', null, `${plural(S.files, 'file')} and ${plural(S.order.length, 'function')} changed. ${done} of ${S.order.length} understood.`),
      el('nav', null, Object.entries(tabs).map(([k, t]) => el('button' + (tab === k ? '.on' : ''), { onclick: () => { tab = k; draw(); } }, t)))),
    el('main', null, { flow: flowTab, plan: planTab, quiz: quizTab, rest: restTab }[tab]()));
}

function select(id, open = true) {
  sel = id;
  if (!S.flows[flow]?.steps.some(s => s.id === id)) flow = Math.max(0, S.flows.findIndex(f => f.steps.some(s => s.id === id)));
  if (open) send(S.nodes[id].changed ? 'diff' : 'open', { id });
  const y = scrollY;
  draw();
  scrollTo(0, y);
}

/* flows */
function flowTab() {
  if (!S.flows.length) return el('p', null, 'No changed functions were found. See "Files and blind spots" for what did change.');
  const f = S.flows[flow];
  const step = d => { const id = S.order[S.order.indexOf(sel) + d]; if (id) select(id); };
  const k = S.order.indexOf(sel);
  return el('div', null,
    el('div.row', { style: 'margin-bottom:14px' },
      btn(k < 0 ? 'Start the tour' : 'Next change', () => step(1), { main: true, disabled: k === S.order.length - 1 }),
      btn('Previous', () => step(-1), { disabled: k <= 0 }),
      el('span.dim', null, k < 0 ? 'Changed functions, in the order the code runs.' : `Change ${k + 1} of ${S.order.length}`)),
    el('div.cols', null,
      el('div', null, el('h3', { style: 'margin-top:0' }, 'Starts at'),
        S.flows.map((x, i) => el('button.item' + (i === flow ? '.on' : ''), { onclick: () => { flow = i; select(x.steps.find(s => S.nodes[s.id].changed).id); } },
          S.nodes[x.root].name, el('small', null, `${S.nodes[x.root].test ? 'Test, ' : ''}${plural(x.steps.filter(s => S.nodes[s.id].changed).length, 'change')}, ${S.nodes[x.root].path}`)))),
      el('div', null, map(f), sel ? card(S.nodes[sel]) : el('p.dim', null, 'Click a function to open its code. A coloured outline means it changed, a dashed outline means it is a test.'))));
}

function map(f) {
  const W = 178, H = 42, GX = 46, GY = 12, NS = 'http://www.w3.org/2000/svg', at = {}, used = [];
  for (const { id, depth } of f.steps) { used[depth] ??= 0; at[id] = [10 + depth * (W + GX), 10 + used[depth]++ * (H + GY)]; }
  const s = (t, a, ...k) => { const e = document.createElementNS(NS, t); for (const x in a) e.setAttribute(x, a[x]); e.append(...k); return e; };
  const cut = (t, n) => (t.length > n ? t.slice(0, n - 1) + '…' : t), tail = (t, n) => (t.length > n ? '…' + t.slice(1 - n) : t);
  const w = 20 + used.length * (W + GX) - GX, h = 20 + Math.max(...used) * (H + GY) - GY;
  const lines = f.edges.map(([a, b]) => {
    const x = at[a][0] + W, y = at[a][1] + H / 2, X = at[b][0], Y = at[b][1] + H / 2;
    return s('path', { d: `M${x} ${y}C${x + GX / 2} ${y} ${X - GX / 2} ${Y} ${X} ${Y}` });
  });
  const boxes = f.steps.map(({ id }) => {
    const n = S.nodes[id], [x, y] = at[id];
    const g = s('g', { class: [n.changed && 'chg', n.test && 'test', id === sel && 'sel'].filter(Boolean).join(' '), tabindex: 0, role: 'button', 'aria-label': `${n.name}${n.changed ? ', changed' : ''}` },
      s('title', {}, `${n.name}\n${n.path}:${n.line}`), s('rect', { x, y, width: W, height: H, rx: 4 }),
      s('text', { x: x + 9, y: y + 18 }, (n.done ? '✓ ' : '') + cut(n.name, 23)), s('text', { x: x + 9, y: y + 33, class: 'p' }, tail(`${n.path}:${n.line}`, 28)));
    g.onclick = () => select(id);
    g.onkeydown = e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); select(id); } };
    return g;
  });
  return el('div', { id: 'map' }, s('svg', { width: w, height: h }, ...lines, ...boxes));
}

const links = ids => el('ul', null, ids.map(id => el('li', null, el('button.link', { onclick: () => select(id) }, S.nodes[id].name), S.nodes[id].changed ? ' (changed)' : '', S.nodes[id].test ? ' (test)' : '')));

function card(n) {
  const wait = busy.has(n.id), ai = n.ai;
  const quiet = n.callers.filter(id => !S.nodes[id].changed && !S.nodes[id].test);
  const removed = n.hunks.flatMap(h => h.removed);
  return el('section', null,
    el('h2', null, n.name), el('div.dim', null, `${n.path}, lines ${n.start} to ${n.end}`),
    el('div.row', { style: 'margin:10px 0' },
      btn('Open code', () => send('open', { id: n.id })),
      n.changed && btn('Open diff', () => send('diff', { id: n.id })),
      n.changed && btn(n.done ? 'Understood ✓' : 'Mark as understood', () => { n.done = !n.done; send('done', { id: n.id, on: n.done }); draw(); })),
    n.changed && [
      el('h3', null, 'Explanation ', AI()),
      ai ? [el('p', null, ai.does), ai.change && [el('b', null, 'What changed'), el('p', null, ai.change)], el('b', null, 'Check'), el('p', null, ai.check), btn('Show line by line in terminal', () => send('explain', { id: n.id })), el('p.dim', null, 'You can also hover any line of this function in the editor.')]
        : el('div.row', null, btn(wait ? 'Claude is reading…' : 'Explain this function', () => explain([n.id]), { disabled: wait }),
          !wait && S.order.filter(id => !S.nodes[id].ai).length > 1 && btn(`Explain all ${S.order.filter(id => !S.nodes[id].ai).length} changes`, () => explain(S.order.filter(id => !S.nodes[id].ai))),
          !wait && el('span.dim', null, 'One Claude request for each function, more for very long ones.')),
      errors[n.id] && el('p.err', null, errors[n.id]),
      el('h3', null, 'Impact ', FACT()),
      quiet.length ? [el('p', null, `${plural(quiet.length, 'direct caller')} did not change. Make sure ${quiet.length === 1 ? 'it still works' : 'they still work'}:`), links(quiet)] : el('p', null, 'No unchanged direct callers were found.'),
      el('p' + (n.tests.length ? '' : '.partial'), null, n.tests.length ? `Reached by ${plural(n.tests.length, 'test')}:` : 'No test that reaches this function was found.'), n.tests.length > 0 && links(n.tests),
      n.mentionCount > 100 && el('p.dim', null, `The name is too common for a text search (${n.mentionCount} places), so uses that the language server cannot see are not listed.`),
      n.mentions.length > 0 && el('details', { style: 'margin-bottom:12px' }, el('summary', null, `The name also appears in ${plural(n.mentionCount, 'other place')}. Not confirmed as uses, so check them.`),
        el('ul', null, n.mentions.map((m, i) => el('li', null, el('button.link', { onclick: () => send('mention', { id: n.id, i }) }, `${m.path}:${m.line}`), ` ${m.text}`))), n.mentionCount > 30 && el('p.dim', null, 'Only the first 30 are listed.')),
      removed.length > 0 && [el('h3', null, 'Removed lines ', FACT()), el('pre', null, removed.join('\n'))],
    ],
    n.callees.length > 0 && [el('h3', null, 'Calls ', FACT()), links(n.callees)],
    n.external.length > 0 && el('p.dim', null, 'Also calls code outside this project: ' + n.external.join(', ')));
}

function explain(ids) {
  const [id, ...rest] = ids;
  if (!id) return;
  busy.add(id); delete errors[id];
  explain.queue = rest;
  send('explain', { id });
  draw();
}

/* plan and quiz */
const place = x => (x.ok ? el('button.link', { onclick: () => send('openAt', { path: x.file, line: x.line }) }, `${x.file}:${x.line}`) : x.file ? el('span.dim', null, `${x.file}:${x.line}, not on a changed line`) : null);
const limits = r => [r.cut && el('p.err', null, 'The change was too large. Claude saw only the first part, so this result is incomplete.'), r.left.length > 0 && el('p.dim', null, 'Not sent to Claude because they may hold secrets: ' + r.left.join(', '))];

function planTab() {
  const wait = busy.has('plan'), icon = { done: '✓ Done', partial: '◐ Partly done', missing: '✗ Missing' };
  return el('div', null,
    el('p', null, 'Paste the plan you approved, with its edge cases. Claude compares it with the change and lists what is missing and what was added without being planned.'),
    el('textarea', { value: planText, ariaLabel: 'Approved plan', oninput: e => { planText = e.target.value; } }),
    el('div.row', { style: 'margin:8px 0 14px' }, btn(wait ? 'Comparing…' : 'Compare with the change', () => { if (!planText.trim()) return; busy.add('plan'); delete errors.plan; send('plan', { text: planText }); draw(); }, { main: true, disabled: wait }), el('span.dim', null, 'Sends the plan and the diff to Claude.')),
    errors.plan && el('p.err', null, errors.plan),
    plan && [limits(plan), el('h3', null, 'Planned ', AI()),
      plan.items.map(i => el('p', null, el('b.' + i.status, null, icon[i.status]), ` ${i.item}. ${i.note} `, place(i))),
      el('h3', null, 'Not in the plan ', AI()), plan.unplanned.length ? plan.unplanned.map(u => el('p', null, u.what + ' ', place(u))) : el('p', null, 'Claude found nothing that was not planned.')]);
}

function quizTab() {
  const wait = busy.has('quiz');
  return el('div', null,
    el('p', null, 'Answer these in your own words before you push. If you cannot answer one, open the code it points to.'),
    el('div.row', null, btn(wait ? 'Writing questions…' : quiz ? 'New questions' : 'Ask me 5 questions', () => { busy.add('quiz'); delete errors.quiz; send('quiz'); draw(); }, { main: true, disabled: wait }), el('span.dim', null, 'Sends the diff to Claude.')),
    errors.quiz && el('p.err', null, errors.quiz),
    quiz && [limits(quiz), quiz.questions.map(q => el('details', null, el('summary', null, q.question), el('p', null, q.answer + ' ', place(q))))]);
}

function restTab() {
  return el('div', null,
    el('h3', { style: 'margin-top:0' }, 'Changes outside functions ', FACT()),
    S.other.length ? el('ul', null, S.other.map(o => el('li', null, el('button.link', { onclick: () => send('diff', { path: o.path }) }, o.path), ` ${o.status}${o.hunks.length ? ', ' + plural(o.hunks.length, 'place') : ''}`))) : el('p', null, 'None.'),
    el('h3', null, 'What this review cannot see'),
    el('ul', null,
      S.noServer.length > 0 && el('li.partial', null, `No language server answered for ${S.noServer.join(', ')}. Install its VS Code extension, then refresh.`),
      S.cut && el('li.partial', null, 'The graph was cut at 4 levels of callers or 150 functions, so there are more callers than shown.'),
      el('li', null, 'Older JavaScript that uses require(), and projects without a tsconfig.json or jsconfig.json, often show no callers from other files. Look at "The name also appears in" on each function.'),
      el('li', null, 'Calls through HTTP, queues, configuration, reflection or macros may be missing.'),
      el('li', null, 'If callers look incomplete, the language server may still be loading. Wait, then refresh.'),
      el('li', null, 'A test that reaches a function does not prove that it checks the change.')));
}

addEventListener('message', ({ data: m }) => {
  if (m.type === 'state') {
    if (S?.label !== m.label) { plan = quiz = sel = null; flow = 0; planText = m.plan; }
    S = m;
    if (!S.nodes[sel]) sel = null;
    if (!S.flows[flow]) flow = 0;
  } else if (m.type === 'explained') {
    if (S.nodes[m.id]) S.nodes[m.id].ai = m.ai;
    if (busy.delete(m.id) && explain.queue?.length) return explain(explain.queue);
  } else if (m.type === 'plan') { plan = m; busy.delete('plan'); }
  else if (m.type === 'quiz') { quiz = m; busy.delete('quiz'); }
  else if (m.type === 'error') { const k = m.of === 'explain' ? m.id : m.of; busy.delete(k); errors[k] = m.text; if (m.of === 'explain') explain.queue = []; }
  const y = scrollY;
  draw();
  scrollTo(0, y);
});
draw();
send('ready');
