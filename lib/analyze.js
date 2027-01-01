const vscode = require('vscode');
const path = require('node:path');
const { assign, innermost, withoutDetails } = require('./diff');
const { holds } = require('./holds');
const { flows, mainSteps, upstream } = require('./graph');

const K = vscode.SymbolKind;
const FN = new Set([K.Function, K.Method, K.Constructor]);
const HOLDS = new Set([K.Property, K.Field, K.Variable, K.Constant]);
const INLINE = new Set([K.Method, K.Property, K.Field]);
const SCOPE = new Set([K.Class, K.Interface, K.Struct, K.Object, K.Property]);
const NOT_CALLS = /^(if|for|while|switch|catch|return|function|await|typeof|match|when)$/;
const CALLERS_UP = 4, MAX_NODES = 150, MORE = 60, WAIT_MS = 15000;
const BUDGET_MS = 30000; // for finding callers: a flow with fewer starts now is better than all of them in minutes
const NOT_CODE = /\.(json\w*|ya?ml|toml|lock|md|mdx|mmd|txt|csv|svg|png|jpe?g|gif|ico|css|scss|less|html|xml|env\S*|snap|sql|properties|plist|vsix)$|(^|\/)\.?[\w-]+$/i;
const cmd = (...a) => vscode.commands.executeCommand(...a);
const sleep = ms => new Promise(r => setTimeout(r, ms));

/** Functions of a file as {name, start, end, pos, anon}, lines from 1; null when no language server answers.
 *  `const pay = () => ...` and `invite: wrap(() => ...)` are functions called pay and invite; `router.get('/x', () => ...)` is one without a name to look up (anon). */
async function functionsOf(uri) {
  const top = await cmd('vscode.executeDocumentSymbolProvider', uri);
  if (!top) return null;
  const doc = await vscode.workspace.openTextDocument(uri);
  const out = [], isCallback = s => FN.has(s.kind) && / callback$|^<function>$/.test(s.name); // <function>: one without a name, as in onClick={() => ...}
  const walk = (list, prefix, inNamed) => { // inNamed: a named function already holds these
    for (const s of list) {
      const range = s.range || s.location.range, kids = s.children || [];
      if (s.kind === K.Interface || /^\s*(export\s+)?(declare\s+)?(type|interface)\s/.test(doc.lineAt(range.start.line).text)) continue; // describes functions, has none
      const kind = !FN.has(s.kind) && HOLDS.has(s.kind) ? holds(doc.getText(range)) : null;
      const wraps = kind === 'function' || (kind === 'wrapped' && kids.some(isCallback));
      const put = (name, anon) => out.push({ name, anon, wrapped: kind === 'wrapped', start: range.start.line + 1, end: range.end.line + 1, pos: (s.selectionRange || range).start });
      if (isCallback(s)) { if (!inNamed && /['"`]/.test(s.name)) put(s.name.replace(/ callback$/, ''), true); }
      // a one-line `onClick: () => close()` inside a function is a detail of that function
      else if ((FN.has(s.kind) || wraps) && !(inNamed && INLINE.has(s.kind) && range.start.line === range.end.line)) put(prefix + s.name, false);
      walk(kids, SCOPE.has(s.kind) && !wraps ? s.name + '.' : '', inNamed || wraps || (FN.has(s.kind) && !isCallback(s)));
    }
  };
  walk(top, '', false);
  return out;
}

async function analyze(root, files, say = () => {}, cancelled = () => false) {
  const nodes = new Map(), edges = new Map(), other = [], noServer = new Set(), waited = new Set();
  let cut = false, limit = MAX_NODES, around = 0; // around: unchanged functions, the only ones that are limited
  const inside = p => p.startsWith(root + path.sep) && !/[\\/](node_modules|target|dist-newstyle|\.git)[\\/]/.test(p.slice(root.length));
  const rel = p => path.relative(root, p).split(path.sep).join('/');
  /** Servers answer with nothing while they load: wait, once per language and question. */
  const patient = async (key, get, wait = WAIT_MS) => {
    let r = await get();
    const until = Date.now() + (waited.has(key) ? 0 : wait);
    while (!r?.length && Date.now() < until && !cancelled()) { await sleep(500); r = await get(); }
    waited.add(key);
    return r;
  };
  const link = (a, b) => edges.set(a + '\0' + b, [a, b]);
  const idOf = (uri, pos) => `${uri.fsPath}:${pos.line}:${pos.character}`;

  async function add(uri, name, pos, start, end, changed = false) {
    const id = idOf(uri, pos);
    if (nodes.has(id)) return nodes.get(id);
    if (!changed && around >= limit) { cut = true; return null; }
    if (!changed) around++;
    const p = rel(uri.fsPath), doc = await vscode.workspace.openTextDocument(uri);
    const head = doc.getText(new vscode.Range(start - 1, 0, Math.max(pos.line, start - 1), 0));
    const test = /(^|[/_.-])(tests?|specs?|__tests__)([/_.-]|$)/i.test(p) || /#\[(\w+::)*test\b/.test(head);
    const n = { id, name, path: p, line: pos.line + 1, start, end, test, changed, hunks: [], external: [], callers: [], callees: [], tests: [] };
    nodes.set(id, n);
    return n;
  }
  const addItem = async i => {
    const n = await add(i.uri, i.name, i.selectionRange.start, i.range.start.line + 1, i.range.end.line + 1);
    if (n && (i.kind === K.File || i.kind === K.Module)) n.top = true; // code outside any function: nothing calls it
    return n;
  };
  const posOf = n => [vscode.Uri.file(path.join(root, n.path)), new vscode.Position(n.line - 1, +n.id.split(':').at(-1))];

  const known = new Map();
  const fnsIn = async uri => {
    if (!known.has(uri.fsPath)) known.set(uri.fsPath, await functionsOf(uri) || []);
    return known.get(uri.fsPath);
  };
  const addFn = async (uri, f, changed) => {
    const n = await add(uri, f.name, f.pos, f.start, f.end, changed);
    if (n && f.anon) n.top = true;
    if (n) n.wrapped = f.wrapped;
    return n;
  };
  // servers have no call hierarchy for a wrapped function, so there is nothing to wait for
  const hierarchy = async n => (n.wrapped ? [] : patient('calls' + path.extname(n.path), () => cmd('vscode.prepareCallHierarchy', ...posOf(n))));

  /** Uses of `n`, each given to the function around it. References also find a function that is passed along instead of called,
   *  and one question is half the time of asking for the call hierarchy as well. */
  async function callers(n) {
    const out = new Map(), name = n.name.split('.').at(-1).replace(/[^\w]/g, '');
    const put = (uri, f) => { if (idOf(uri, f.pos) !== n.id) out.set(idOf(uri, f.pos), () => addFn(uri, f)); };
    const uses = await cmd('vscode.executeReferenceProvider', ...posOf(n)); // empty is an answer too, and asking again can take half a minute
    for (const r of uses || []) {
      if (!inside(r.uri.fsPath)) continue;
      const line = r.range.start.line, f = innermost(await fnsIn(r.uri), line + 1);
      if (f) { put(r.uri, f); continue; }
      const doc = await vscode.workspace.openTextDocument(r.uri); // code outside any function, but not an import or export
      if (name && new RegExp(`[.<]${name}\\b|\\b${name}\\s*\\(`).test(doc.lineAt(line).text) && idOf(r.uri, r.range.start) !== n.id)
        put(r.uri, { name: path.basename(r.uri.fsPath), pos: new vscode.Position(0, 0), start: 1, end: doc.lineCount, anon: true });
    }
    if (uses) return [...out.values()];
    const items = await hierarchy(n);
    for (const c of items?.length ? await cmd('vscode.provideIncomingCalls', items[0]) || [] : []) {
      if (!inside(c.from.uri.fsPath)) continue;
      const f = innermost(await fnsIn(c.from.uri), c.fromRanges[0].start.line + 1);
      if (f) put(c.from.uri, f); else out.set(idOf(c.from.uri, c.from.selectionRange.start), () => addItem(c.from));
    }
    return [...out.values()];
  }

  /** Functions that `n` calls. Servers have no call hierarchy for wrapped functions: there, each called name is looked up. */
  async function callees(n) {
    const items = n.top ? [] : await hierarchy(n), at = [];
    const first = c => Math.min(...c.fromRanges.map(r => r.start.line * 1e4 + r.start.character)); // in the order the code calls them
    if (items?.length) for (const c of (await cmd('vscode.provideOutgoingCalls', items[0]) || []).sort((a, b) => first(a) - first(b))) at.push([c.to.uri, c.to.selectionRange.start, c.to]);
    else {
      const uri = posOf(n)[0], doc = await vscode.workspace.openTextDocument(uri), names = new Map();
      const from = doc.offsetAt(new vscode.Position(n.start - 1, 0)), text = doc.getText(new vscode.Range(n.start - 1, 0, n.end - 1, 1e6));
      for (const m of text.matchAll(/([A-Za-z_$][\w$]*)\s*(?:<[^<>()]*>)?\(/g)) if (!NOT_CALLS.test(m[1]) && !names.has(m[1])) names.set(m[1], doc.positionAt(from + m.index));
      for (const pos of names.values()) {
        const d = (await cmd('vscode.executeDefinitionProvider', uri, pos) || [])[0];
        if (d) at.push([d.targetUri || d.uri, (d.targetSelectionRange || d.targetRange || d.range).start]);
      }
    }
    const out = [];
    for (const [uri, pos, item] of at) {
      if (!inside(uri.fsPath)) { if (item && !n.external.includes(item.name)) n.external.push(item.name); continue; }
      const f = (await fnsIn(uri)).find(x => !x.anon && x.pos.line === pos.line && x.pos.character === pos.character);
      const t = f ? await addFn(uri, f) : item && await addItem(item);
      if (t && t !== n) out.push(t);
    }
    return out;
  }

  // each language may need time to load: wait for all of them at once
  const first = new Map(files.filter(f => f.status !== 'deleted' && f.hunks.length && !NOT_CODE.test(f.path)).reverse().map(f => [path.extname(f.path), f]));
  say('Waiting for the language servers');
  await Promise.all([...first].map(async ([ext, f]) => {
    const uri = vscode.Uri.file(path.join(root, f.path));
    try { await vscode.workspace.openTextDocument(uri); await patient('symbols' + ext, async () => (await functionsOf(uri)) && [1], 6000); } catch { /* the loop below lists it */ }
  }));
  for (const f of files) {
    if (cancelled()) return null;
    if (f.status === 'deleted' || !f.hunks.length) { other.push({ path: f.path, status: f.status, hunks: f.hunks }); continue; }
    if (NOT_CODE.test(f.path)) { other.push({ path: f.path, status: f.status, hunks: f.hunks }); continue; }
    say(`Reading ${f.path}`);
    const uri = vscode.Uri.file(path.join(root, f.path)), ext = path.extname(f.path);
    let fns = null;
    try {
      await vscode.workspace.openTextDocument(uri);
      fns = await functionsOf(uri);
    } catch { /* binary or unreadable: listed without functions */ }
    if (!fns) noServer.add(ext);
    const { hit, other: rest } = assign(f.hunks, fns || []);
    if (rest.length) other.push({ path: f.path, status: f.status, hunks: rest });
    for (const [fn, hunks] of withoutDetails(hit)) {
      const n = await addFn(uri, fn, true);
      n.hunks = hunks;
      if (n.test && !other.some(o => o.path === f.path)) other.push({ path: f.path, status: f.status, hunks }); // tests are no steps
    }
  }

  const changed = [...nodes.values()].filter(n => !n.test);
  for (const n of changed) {
    if (cancelled()) return null;
    say(`Finding what ${n.name} calls`);
    for (const t of await callees(n)) link(n.id, t.id);
    n.loaded = true; // all it calls is known
  }
  // a named function inside another changed one belongs to it, however it is handed on
  for (const n of changed) {
    const outer = innermost(changed.filter(o => o !== n && o.path === n.path && o.start <= n.start && n.end <= o.end), n.start);
    if (outer) link(outer.id, n.id);
  }
  limit = around + MAX_NODES; // what they call must not use up the places for their callers
  // where the flows start matters most: first all the way up from functions that no changed one calls, then the others, while there is time
  const called = new Set([...edges.values()].map(e => e[1])), asked = new Set();
  let stop = Infinity; // set after the first answer, which can wait until the server has loaded a whole monorepo
  for (let ring of [changed.filter(n => !called.has(n.id)), changed.filter(n => called.has(n.id))]) for (let up = 0; up <= CALLERS_UP && ring.length; up++) {
    const next = [];
    for (const n of ring) {
      if (cancelled()) return null;
      if (n.top || n.test || asked.has(n.id)) continue;
      if (Date.now() > stop) { cut = true; break; }
      asked.add(n.id);
      say(`Finding callers of ${n.name}`);
      const found = await callers(n);
      if (stop === Infinity) stop = Date.now() + BUDGET_MS;
      if (up === CALLERS_UP) { cut ||= found.length > 0; continue; }
      n.asked = true; // its callers are known
      for (const make of found) {
        const c = await make();
        if (c) { link(c.id, n.id); next.push(c); }
      }
    }
    ring = next;
  }

  const E = [...edges.values()], all = flows(nodes, E);
  const order = [...new Set(all.flatMap(f => f.steps.map(s => s.id)))].filter(id => nodes.get(id).changed && !nodes.get(id).test);
  for (const n of nodes.values()) {
    n.callers = E.filter(e => e[1] === n.id && e[0] !== n.id).map(e => e[0]);
    n.callees = E.filter(e => e[0] === n.id && e[1] !== n.id).map(e => e[1]);
    if (!n.changed) continue;
    n.tests = [...upstream(n.id, E)].filter(id => nodes.get(id).test);
  }
  for (const f of all) f.main = mainSteps(f, nodes);
  /** Looks up what an unchanged function calls. Returns it and the functions that are new. */
  async function more(id) {
    const n = nodes.get(id), before = new Set(nodes.keys());
    if (!n || n.loaded) return n ? [n] : [];
    limit = around + MORE;
    const found = (await callees(n)).filter(t => t !== n);
    n.callees = [...new Set([...found.map(t => t.id), ...n.callees])];
    for (const t of found) if (!t.callers.includes(id)) t.callers.push(id);
    n.loaded = true;
    return [n, ...found.filter(t => !before.has(t.id))];
  }
  return { nodes: Object.fromEntries(nodes), flows: all, order, other, noServer: [...noServer], cut, more };
}

module.exports = { analyze, functionsOf };
