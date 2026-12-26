const vs = acquireVsCodeApi();
const app = document.getElementById('app');
const FIRST = 4;
let S = null, tab = 'breaks', shown = FIRST, open = new Set(), sel = null, plan = null, planText = '', copied = null, asking = false, looking = false;
const busy = new Set(), queue = [];
let errors = {};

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

/** Keeps the keyboard focus and the scroll position when the page is drawn again. */
function draw() {
  const y = scrollY, at = [...document.querySelectorAll('button,summary,textarea')].indexOf(document.activeElement);
  render();
  scrollTo(0, y);
  if (at >= 0) document.querySelectorAll('button,summary,textarea')[at]?.focus({ preventScroll: true });
}
function render() {
  if (!S) return app.replaceChildren(el('main', null, el('p', null, 'No change is loaded.'), btn('Choose a change', () => send('choose'), { main: true })));
  const tabs = { breaks: 'What can break', details: 'Details' };
  app.replaceChildren(
    el('header', null,
      el('div.row', null, el('h1', null, S.label), btn('Refresh', () => send('refresh')), btn('Choose another change', () => send('choose'))),
      el('div.dim', null, `${plural(S.files, 'file')} and ${plural(S.order.length, 'function')} changed.`),
      el('nav', null, Object.entries(tabs).map(([k, t]) => el('button' + (tab === k ? '.on' : ''), { onclick: () => { tab = k; draw(); } }, t)))),
    el('main', null, S.stale && el('div.banner', { role: 'status' }, 'The code changed since this review, so lines and conclusions may be out of date. ', btn('Refresh', () => send('refresh'))),
      { breaks: breaksTab, details: detailsTab }[tab]()));
}

/* what can break */
const RESULT = { problems: ['✗', 'Problems found', 'missing'], clear: ['✓', 'Nothing found', 'done'], not_applicable: ['–', 'Not part of this change', 'dim'], unsure: ['?', "Couldn't decide", 'partial'] };
const HEAD = { stop: 'missing', check: 'partial', clear: 'done', none: 'dim' };

function breaksTab() {
  const c = S.check, wait = S.checking || asking, on = Math.min(shown, S.journeys.length);
  return el('div', null,
    el('div.verdict.' + S.verdict.level, null, el('h2.' + HEAD[S.verdict.level], null, S.verdict.text),
      c ? el('p.dim', null, `Claude checked the change and ${plural(c.covered, 'journey')} of ${S.journeys.length}. It can be wrong in both directions, so this is not a proof.`)
        : el('p.dim', null, S.problems.length ? 'Found without Claude. Run the check to look for more.' : 'Claude looks at security, breaking changes, edge cases and data safety.'),
      el('div.row', null, btn(wait ? 'Checking… this can take a few minutes' : c ? 'Check again' : 'Check what can break', () => { asking = true; send('check', { shown: on }); draw(); }, { main: true, disabled: wait }),
        el('span.dim', null, `Sends the diff and the code of ${plural(on, 'journey')} to Claude.`)),
      S.error && el('p.err', null, S.error)),
    S.problems.map(problem),
    c && [el('h3', null, 'The 4 checks ', AI()), Object.entries(S.names).map(([k, name]) => {
      const local = c.checks[k].result !== 'problems' && S.problems.some(p => p.check === k), [icon, text, cls] = RESULT[local ? 'problems' : c.checks[k].result];
      return el('div.check', null, el('b.' + cls, { ariaHidden: 'true' }, icon), el('span', null, el('b', null, name), `: ${text}. `, el('span.dim', null, local ? '' : c.checks[k].note)));
    })],
    c && c.unchecked.length > 0 && [el('h3', null, "Couldn't check"), el('ul', null, c.unchecked.map(u => el('li', null, u)))],
    journeyList(on));
}

function problem(p) {
  const i = S.journeys.findIndex(j => j.id === p.journey);
  return el('section.problem.' + p.level, null,
    el('div.dim', null, `${p.level === 'stop' ? 'Fix before you push' : 'Check this'} · ${S.names[p.check]} `, p.by === 'code' ? FACT() : AI()),
    el('h2', null, p.title), el('p', null, p.why),
    el('p', null, el('b', null, 'Where: '), p.ok ? el('button.link', { onclick: () => send('openAt', { path: p.file, line: p.line }) }, `${p.file}:${p.line}`) : el('span.dim', null, `${p.file ? `${p.file}:${p.line}` : 'no place given'}. This place could not be confirmed, so be careful with this one.`)),
    p.uses?.length > 1 && el('ul', null, p.uses.slice(1, 10).map(u => el('li', null, el('button.link', { onclick: () => send('openAt', { path: u.path, line: u.line }) }, `${u.path}:${u.line}`), ` ${u.text}`))),
    el('p', null, el('b', null, 'Fix: '), p.fix),
    el('div.row', null, btn(copied === p.id ? 'Copied ✓' : 'Copy fix prompt', () => send('copy', { id: p.id }), { main: true }), i >= 0 && btn('See journey', () => showJourney(i))),
    el('details.quiet', null, el('summary', null, 'Read the prompt'), el('pre', null, p.prompt)));
}

function showJourney(i) {
  shown = Math.max(shown, Math.ceil((i + 1) / FIRST) * FIRST);
  open.add(S.journeys[i].id);
  draw();
  document.getElementById('j' + i)?.scrollIntoView({ block: 'start', behavior: 'smooth' });
}

function journeyList(on) {
  const left = S.journeys.length - on;
  return el('div', null,
    el('h3.big', null, 'Journeys through this change ', FACT()),
    S.journeys.length ? el('p.dim', null, 'From where the code starts, through what changed, to what it ends in. The riskiest are first.') : el('p', null, 'No changed function was found, so there is no journey to follow. See Details for what did change.'),
    S.journeys.slice(0, on).map(journey),
    el('div.row', { style: 'margin-top:12px' },
      left > 0 && btn(`Show ${Math.min(FIRST, left)} more`, () => { shown = on + FIRST; draw(); }),
      left > 0 && el('span.dim', null, `${left} not shown`),
      left <= 0 && S.cut && btn(looking ? 'Looking…' : 'Look further', () => { looking = true; send('more'); draw(); }, { disabled: looking }),
      left <= 0 && S.cut && el('span.dim', null, 'The search stopped before the end of the code.')));
}

const END = 'No database, payment or outside call was found on this way';
function journey(j, i) {
  const root = S.nodes[j.root], e = j.ends[0], is = open.has(j.id);
  const more = j.ends.slice(1);
  return el('section.journey', { id: 'j' + i },
    el('button.top', { ariaExpanded: String(is), onclick: () => { if (is) open.delete(j.id); else open.add(j.id); draw(); } },
      el('b', null, `${is ? '▾' : '▸'} ${root.entry.text ? root.entry.label.replace(/^[^:]*: /, '') : root.name} → ${e ? S.kinds[e.kind].label.toLowerCase() : 'no known end'}`),
      el('small', null, `Changed: ${j.steps.filter(s => S.nodes[s.id].changed).map(s => S.nodes[s.id].name).join(', ')}${j.why.length ? '. ' + j.why[0][0].toUpperCase() + j.why.join(', ').slice(1) : ''}.`)),
    is && el('ol', null,
      j.steps.map((s, k) => { const n = S.nodes[s.id]; return el('li' + (n.changed ? '.chg' : ''), null,
        !k && el('div.dim', null, root.entry.label), s.back && el('div.dim', null, `Back in ${S.nodes[s.back].name}, which then calls`),
        el('button.link', { onclick: () => send(n.changed ? 'diff' : 'open', { id: n.id }) }, n.name), n.changed && el('span.tag', null, 'changed'), el('div.dim', null, `${n.path}:${n.line}`)); }),
      e ? el('li.end', null, e.back && e.id === e.back && el('div.dim', null, `Back in ${S.nodes[e.back].name}, which then does this`), el('b', null, S.kinds[e.kind].label), el('div', null, el('button.link', { onclick: () => send('openAt', { path: S.nodes[e.id].path, line: e.line }) }, `${S.nodes[e.id].path}:${e.line}`), ' ', el('code', null, e.text)),
        S.kinds[e.kind].breaks && el('div.partial', null, 'It goes on in another program or later in time. That part is not followed.')) : el('li.end.dim', null, END + '.')),
    is && more.length > 0 && el('details.quiet', null, el('summary', null, `It also leads to ${plural(more.length, 'other end')}`),
      el('ul', null, more.slice(0, 20).map(x => el('li', null, S.kinds[x.kind].label + ': ', el('button.link', { onclick: () => send('openAt', { path: S.nodes[x.id].path, line: x.line }) }, `${S.nodes[x.id].path}:${x.line}`), ' ', el('code', null, x.text)))), more.length > 20 && el('p.dim', null, 'Only the first 20 are listed.')));
}

/* details */
function select(id) { sel = id; draw(); }

function detailsTab() {
  return el('div', null,
    el('div.row', null, el('h3', { style: 'margin:0' }, 'Changed functions'), btn('All changes in one diff', () => send('all'))),
    S.order.length ? el('div.cols', null,
      el('div', null, S.order.map(id => el('button.item' + (id === sel ? '.on' : ''), { onclick: () => select(id) }, S.nodes[id].name, el('small', null, `${S.nodes[id].path}:${S.nodes[id].line}`)))),
      el('div', null, sel ? card(S.nodes[sel]) : el('p.dim', null, 'Click a function to see who uses it and what it does.'))) : el('p', null, 'None were found.'),
    el('details', null, el('summary', null, 'Compare with a plan'), planCheck()),
    limitsOf());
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
      n.changed && btn('Open diff', () => send('diff', { id: n.id }))),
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

/** Explains one function after the other. A click while it runs adds to the queue. */
function explain(ids) {
  for (const id of ids) if (!busy.has(id)) { busy.add(id); delete errors[id]; queue.push(id); }
  if (!explain.now) next();
  draw();
}
function next() {
  explain.now = queue.shift();
  if (explain.now) send('explain', { id: explain.now });
}

/* plan */
const place = x => (x.ok ? el('button.link', { onclick: () => send('openAt', { path: x.file, line: x.line }) }, `${x.file}:${x.line}`) : x.file ? el('span.dim', null, `${x.file}:${x.line}, not on a changed line`) : null);
const limits = r => [r.cut.length > 0 && el('p.err', null, 'Too long to send whole, so this result is incomplete: ' + r.cut.join(', ')), r.left.length > 0 && el('p.dim', null, 'Not sent to Claude because they may hold secrets: ' + r.left.join(', '))];

function planCheck() {
  const wait = busy.has('plan'), icon = { done: '✓ Done', partial: '◐ Partly done', missing: '✗ Missing' };
  return el('div', null,
    el('p', null, 'Paste the plan you approved, with its edge cases. Claude compares it with the change and lists what is missing and what was added without being planned.'),
    el('textarea', { value: planText, ariaLabel: 'Approved plan', oninput: e => { planText = e.target.value; } }),
    el('div.row', { style: 'margin:8px 0 14px' }, btn(wait ? 'Comparing…' : 'Compare with the change', () => { if (!planText.trim()) return; busy.add('plan'); delete errors.plan; plan = null; send('plan', { text: planText }); draw(); }, { main: true, disabled: wait }), el('span.dim', null, 'Sends the plan and the diff to Claude.')),
    errors.plan && el('p.err', null, errors.plan),
    plan && [limits(plan), el('h3', null, 'Planned ', AI()),
      plan.items.map(i => el('p', null, el('b.' + i.status, null, icon[i.status]), ` ${i.item}. ${i.note} `, place(i))),
      el('h3', null, 'Not in the plan ', AI()), plan.unplanned.length ? plan.unplanned.map(u => el('p', null, u.what + ' ', place(u))) : el('p', null, 'Claude found nothing that was not planned.')]);
}

function limitsOf() {
  return el('div', null,
    el('h3', null, 'Changes outside functions ', FACT()),
    S.other.length ? el('ul', null, S.other.map(o => el('li', null, el('button.link', { onclick: () => send('diff', { path: o.path }) }, o.path), ` ${o.status}${o.hunks.length ? ', ' + plural(o.hunks.length, 'place') : ''}`))) : el('p', null, 'None.'),
    el('h3', null, 'What this review cannot see'),
    el('ul', null,
      S.noServer.length > 0 && el('li.partial', null, `No language server answered for ${S.noServer.join(', ')}. Install its VS Code extension, then refresh.`),
      S.cut && el('li.partial', null, 'The search stopped before the end, so there is more code around this change than shown. Use "Look further" under the journeys.'),
      el('li', null, 'Databases, payments and outside calls are found by pattern. A library this extension does not know is not recognised as an end.'),
      el('li', null, 'Deleted functions are found by name. A function that was moved to another changed file is not reported.'),
      el('li', null, 'Older JavaScript that uses require(), and projects without a tsconfig.json or jsconfig.json, often show no callers from other files. Look at "The name also appears in" on each function.'),
      el('li', null, 'Calls through HTTP, queues, configuration, reflection or macros may be missing.'),
      el('li', null, 'If callers look incomplete, the language server may still be loading. Wait, then refresh.'),
      el('li', null, 'A test that reaches a function does not prove that it checks the change.')));
}

addEventListener('message', ({ data: m }) => {
  if (m.type === 'state') {
    if (S?.review !== m.review) { // a new review: answers about the old one are gone
      if (S?.label !== m.label) planText = m.plan;
      plan = sel = copied = null; shown = FIRST; open = new Set(m.journeys.slice(0, 1).map(j => j.id)); errors = {}; busy.clear(); queue.length = 0; explain.now = null;
    }
    S = m; asking = looking = false;
    if (!S.nodes[sel]) sel = null;
  } else if (!S || (m.review && m.review !== S.review)) return; // late answer for another review
  else if (m.type === 'stale') S.stale = m.stale;
  else if (m.type === 'copied') copied = m.id;
  else if (m.type === 'explained') { if (S.nodes[m.id]) S.nodes[m.id].ai = m.ai; busy.delete(m.id); if (explain.now === m.id) next(); }
  else if (m.type === 'plan') { plan = m; busy.delete('plan'); }
  else if (m.type === 'error') {
    const k = m.of === 'explain' ? m.id : m.of;
    busy.delete(k); errors[k] = m.text;
    if (m.of === 'check') asking = false;
    if (m.of === 'more') looking = false;
    if (m.of === 'explain') { queue.forEach(id => busy.delete(id)); queue.length = 0; explain.now = null; }
  }
  draw();
});
draw();
send('ready');
