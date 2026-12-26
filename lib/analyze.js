const vscode = require('vscode');
const path = require('node:path');
const { assign, innermost } = require('./diff');
const { holds } = require('./holds');
const { mentions } = require('./git');
const { journeys, upstream } = require('./graph');
const { effectsIn, entryKind, registration } = require('./effects');
const { isGenerated } = require('./safe');
const { NOT_CODE } = require('./deleted');

const K = vscode.SymbolKind;
const FN = new Set([K.Function, K.Method, K.Constructor]);
const HOLDS = new Set([K.Property, K.Field, K.Variable, K.Constant]);
const SCOPE = new Set([K.Class, K.Interface, K.Struct, K.Object, K.Property]);
const NOT_CALLS = /^(if|for|while|switch|catch|return|function|await|typeof|match|when)$/;
const STEP = 150, WAIT_MS = 15000; // functions looked up at a time
const cmd = (...a) => vscode.commands.executeCommand(...a);
const sleep = ms => new Promise(r => setTimeout(r, ms));

/** Functions of a file as {name, start, end, pos, anon}, lines from 1; null when no language server answers.
 *  `const pay = () => ...` and `invite: wrap(() => ...)` are functions called pay and invite; `router.get('/x', () => ...)` is one without a name to look up (anon). */
async function functionsOf(uri) {
  const top = await cmd('vscode.executeDocumentSymbolProvider', uri);
  if (!top) return null;
  const doc = await vscode.workspace.openTextDocument(uri);
  const out = [], isCallback = s => FN.has(s.kind) && / callback$/.test(s.name);
  const walk = (list, prefix, inNamed) => { // inNamed: a named function already holds these
    for (const s of list) {
      const range = s.range || s.location.range, kids = s.children || [];
      const text = !FN.has(s.kind) && HOLDS.has(s.kind) && holds(doc.getText(range)), kept = text === 'wrapped' && !kids.some(isCallback) ? null : text, wraps = !!kept;
      const put = (name, anon) => out.push({ name, anon, wrapped: kept === 'wrapped', start: range.start.line + 1, end: range.end.line + 1, pos: (s.selectionRange || range).start });
      if (isCallback(s)) { if (!inNamed && /['"`]/.test(s.name)) put(s.name.replace(/ callback$/, ''), true); }
      else if (FN.has(s.kind) || wraps) put(prefix + s.name, false);
      walk(kids, SCOPE.has(s.kind) && !wraps ? s.name + '.' : '', inNamed || wraps || (FN.has(s.kind) && !isCallback(s)));
    }
  };
  walk(top, '', false);
  return out;
}

/** Follows the change up to where it starts and down to where it ends. Stops after STEP functions; `result.more()` goes on from there. */
async function analyze(root, files, say = () => {}, cancelled = () => false) {
  const nodes = new Map(), edges = new Map(), other = [], noServer = new Set(), waited = new Set();
  let limit = STEP;
  const inside = p => p.startsWith(root + path.sep) && !/[\\/](node_modules|target|dist-newstyle|\.git)[\\/]/.test(p.slice(root.length));
  const rel = p => path.relative(root, p).split(path.sep).join('/');
  /** Servers answer with nothing while they load: wait, once per language and question. */
  const patient = async (key, get) => {
    let r = await get();
    const until = Date.now() + (waited.has(key) ? 0 : WAIT_MS);
    while (!r?.length && Date.now() < until && !cancelled()) { await sleep(500); r = await get(); }
    waited.add(key);
    return r;
  };
  const link = (from, to, lines) => {
    const key = from + '\0' + to, old = edges.get(key);
    edges.set(key, { from, to, lines: [...new Set([...(old?.lines || []), ...lines])] });
  };
  const idOf = (uri, pos) => `${uri.fsPath}:${pos.line}:${pos.character}`;

  /** False for a line of `n` that is in another function inside it: that one is a step of its own. */
  const owns = (n, fns, line) => {
    const f = innermost(fns, line);
    return !f || f.start < n.start || f.end > n.end || (f.start === n.start && f.end === n.end);
  };
  async function add(uri, name, pos, start, end) {
    const id = idOf(uri, pos);
    if (nodes.has(id)) return nodes.get(id);
    const p = rel(uri.fsPath), doc = await vscode.workspace.openTextDocument(uri);
    const head = doc.getText(new vscode.Range(start - 1, 0, Math.max(pos.line, start - 1), 0));
    const test = /(^|[/_.-])(tests?|specs?|__tests__)([/_.-]|$)/i.test(p) || /#\[(\w+::)*test\b/.test(head);
    const n = { id, name, path: p, line: pos.line + 1, start, end, test, changed: false, hunks: [], external: [], effects: [] };
    nodes.set(id, n);
    const fns = await fnsIn(uri), code = doc.getText(new vscode.Range(start - 1, 0, end - 1, 1e6));
    n.effects = effectsIn(code, start).filter(e => owns(n, fns, e.line));
    n.entry = entryKind(n, head);
    return n;
  }
  const addItem = async i => {
    const n = await add(i.uri, i.name, i.selectionRange.start, i.range.start.line + 1, i.range.end.line + 1);
    if (i.kind === K.File || i.kind === K.Module) Object.assign(n, { top: true, entry: entryKind({ ...n, top: true }) }); // code outside any function: nothing calls it
    return n;
  };
  const posOf = n => [vscode.Uri.file(path.join(root, n.path)), new vscode.Position(n.line - 1, +n.id.split(':').at(-1))];

  const known = new Map();
  const fnsIn = async uri => {
    if (!known.has(uri.fsPath)) known.set(uri.fsPath, await functionsOf(uri) || []);
    return known.get(uri.fsPath);
  };
  const addFn = async (uri, f) => {
    const n = await add(uri, f.name, f.pos, f.start, f.end);
    n.wrapped = f.wrapped;
    if (f.anon) Object.assign(n, { top: true, entry: entryKind({ ...n, top: true }) });
    return n;
  };
  // servers have no call hierarchy for a wrapped function, so there is nothing to wait for
  const hierarchy = async n => (n.wrapped ? [] : patient('calls' + path.extname(n.path), () => cmd('vscode.prepareCallHierarchy', ...posOf(n))));

  /** Call hierarchy names the nearest declaration, which can be a huge outer function, so the enclosing function is looked up by line. */
  async function callers(n) {
    const items = await hierarchy(n), at = [];
    for (const c of items?.length ? await cmd('vscode.provideIncomingCalls', items[0]) || [] : []) for (const r of c.fromRanges) at.push([c.from.uri, r.start, c.from]);
    // references also find a function that is passed along instead of called
    for (const r of await cmd('vscode.executeReferenceProvider', ...posOf(n)) || []) at.push([r.uri, r.range.start]);
    const out = new Map();
    for (const [uri, pos, item] of at) {
      if (!inside(uri.fsPath)) continue;
      const f = innermost(await fnsIn(uri), pos.line + 1);
      const put = (id, make) => { if (!out.has(id)) out.set(id, { make, lines: [] }); out.get(id).lines.push(pos.line + 1); };
      if (f) { if (idOf(uri, f.pos) !== n.id) put(idOf(uri, f.pos), () => addFn(uri, f)); }
      else {
        if (item) put(idOf(uri, item.selectionRange.start), () => addItem(item));
        // router.post('/pay', requireLogin, pay): the handler starts here, whoever else calls it
        const doc = await vscode.workspace.openTextDocument(uri);
        const by = registration(doc.getText(new vscode.Range(Math.max(0, pos.line - 5), 0, pos.line, 1e6)).split('\n'), pos.character);
        if (by) Object.assign(n, { entry: by, starts: true });
      }
    }
    return [...out.values()];
  }

  /** Functions that `n` calls. Servers have no call hierarchy for wrapped functions: there, each called name is looked up. */
  async function callees(n) {
    const items = n.top ? [] : await hierarchy(n), at = [];
    if (items?.length) for (const c of await cmd('vscode.provideOutgoingCalls', items[0]) || []) at.push([c.to.uri, c.to.selectionRange.start, c.to, c.fromRanges.map(r => r.start.line + 1)]);
    else {
      const uri = posOf(n)[0], doc = await vscode.workspace.openTextDocument(uri), names = new Map(), fns = await fnsIn(uri);
      const from = doc.offsetAt(new vscode.Position(n.start - 1, 0)), text = doc.getText(new vscode.Range(n.start - 1, 0, n.end - 1, 1e6));
      for (const m of text.matchAll(/([A-Za-z_$][\w$]*)\s*(?:<[^<>()]*>)?\(/g)) {
        const pos = doc.positionAt(from + m.index);
        if (!NOT_CALLS.test(m[1]) && owns(n, fns, pos.line + 1)) names.set(m[1], [...(names.get(m[1]) || []), pos]);
      }
      for (const all of names.values()) {
        const d = (await cmd('vscode.executeDefinitionProvider', uri, all[0]) || [])[0];
        if (d) at.push([d.targetUri || d.uri, (d.targetSelectionRange || d.targetRange || d.range).start, null, all.map(p => p.line + 1)]);
      }
    }
    const out = [];
    for (const [uri, pos, item, lines] of at) {
      if (!inside(uri.fsPath)) { if (item && !n.external.includes(item.name)) n.external.push(item.name); continue; }
      const f = (await fnsIn(uri)).find(x => !x.anon && x.pos.line === pos.line && x.pos.character === pos.character);
      if (idOf(uri, pos) !== n.id && (f || item)) out.push({ make: () => (f ? addFn(uri, f) : addItem(item)), lines });
    }
    return out;
  }

  for (const f of files) {
    if (cancelled()) return null;
    if (f.status === 'deleted' || !f.hunks.length || isGenerated(f.path)) { other.push({ path: f.path, status: f.status, hunks: f.hunks }); continue; }
    say(`Reading ${f.path}`);
    const uri = vscode.Uri.file(path.join(root, f.path)), ext = path.extname(f.path);
    let fns = null;
    try {
      await vscode.workspace.openTextDocument(uri);
      const get = async () => { fns = await functionsOf(uri); return fns && [1]; };
      await (NOT_CODE.test(f.path) ? get() : patient('symbols' + ext, get)); // nothing to wait for in a text file
    } catch { /* binary or unreadable: listed without functions */ }
    if (!fns && !NOT_CODE.test(f.path)) noServer.add(ext || f.path);
    const { hit, other: rest } = assign(f.hunks, fns || []);
    if (rest.length) other.push({ path: f.path, status: f.status, hunks: rest });
    for (const [fn, hunks] of hit) {
      Object.assign(await addFn(uri, fn), { changed: true, hunks });
    }
  }

  const changed = [...nodes.values()], work = [], below = new Map(), above = new Set(), from = new Map();
  limit = changed.length + STEP;
  /** Looks at what `n` calls from line `after` on: before that line the change has had no effect yet. */
  const goDown = async (n, after) => {
    const before = from.get(n.id) ?? Infinity;
    if (n.test || before <= after) return;
    from.set(n.id, after);
    say(`Following ${n.name}`);
    if (!below.has(n.id)) below.set(n.id, await callees(n));
    for (const c of below.get(n.id)) {
      const last = Math.max(...c.lines);
      if (last < after || last >= before) continue; // too early, or followed already
      work.push(async () => {
        const t = await c.make();
        link(n.id, t.id, c.lines);
        work.push(() => goDown(t, 0));
      });
    }
  };
  const goUp = async n => {
    if (n.top || above.has(n.id)) return;
    above.add(n.id);
    say(`Finding callers of ${n.name}`);
    for (const c of await callers(n)) work.push(async () => {
      const a = await c.make();
      link(a.id, n.id, c.lines);
      work.push(() => goUp(a), () => goDown(a, Math.min(...c.lines)));
    });
  };
  for (const n of changed) work.push(() => goUp(n), () => goDown(n, 0));

  async function go() {
    // nearest first, so what is cut is what is furthest from the change
    while (work.length && nodes.size < limit) {
      if (cancelled()) return null;
      await work.shift()();
    }
    const E = [...edges.values()];
    for (const n of nodes.values()) {
      n.callers = E.filter(e => e.to === n.id && e.from !== n.id).map(e => e.from);
      n.callees = E.filter(e => e.from === n.id && e.to !== n.id).map(e => e.to);
      // chargeCard() of this project is a step, not an end: what it does inside counts
      n.effects = n.effects.filter(e => !e.guess || (e.line !== n.line && !E.some(x => x.from === n.id && x.lines.includes(e.line))));
      if (!n.changed) continue;
      n.tests = [...upstream(n.id, E)].filter(id => nodes.get(id).test);
      if (n.mentions) continue;
      // servers miss some uses (require(), strings, other languages): list what a text search finds beyond them
      const seen = [n, ...n.callers.map(id => nodes.get(id))];
      n.mentions = (await mentions(root, n.name.split('.').at(-1))).filter(m => !seen.some(k => k.path === m.path && k.start <= m.line && m.line <= k.end));
      n.mentionCount = n.mentions.length;
      n.mentions = n.mentionCount > 100 ? [] : n.mentions.slice(0, 30); // a name this common tells nothing
    }
    const found = journeys(nodes, E);
    const order = [...new Set([...found.flatMap(j => j.steps.map(s => s.id)), ...nodes.keys()])].filter(id => nodes.get(id).changed);
    return { nodes: Object.fromEntries(nodes), journeys: found, order, other, noServer: [...noServer], cut: work.length > 0, more: () => { limit = nodes.size + STEP; return go(); } };
  }
  return go();
}

module.exports = { analyze, functionsOf };
