const vscode = require('vscode');
const path = require('node:path');
const { assign, innermost } = require('./diff');
const { mentions } = require('./git');
const { flows, upstream } = require('./graph');

const K = vscode.SymbolKind;
const FN = new Set([K.Function, K.Method, K.Constructor]);
const HOLDS = new Set([K.Property, K.Field, K.Variable, K.Constant]);
const SCOPE = new Set([K.Class, K.Interface, K.Struct, K.Object, K.Property]);
const NOT_CALLS = /^(if|for|while|switch|catch|return|function|await|typeof|match|when)$/;
const CALLERS_UP = 4, MAX_NODES = 150, WAIT_MS = 15000;
const cmd = (...a) => vscode.commands.executeCommand(...a);
const sleep = ms => new Promise(r => setTimeout(r, ms));

/** Functions of a file as {name, start, end, pos, anon}, lines from 1; null when no language server answers.
 *  `invite: wrap(() => ...)` is a function called invite; `router.get('/x', () => ...)` is one without a name to look up (anon). */
async function functionsOf(uri) {
  const top = await cmd('vscode.executeDocumentSymbolProvider', uri);
  if (!top) return null;
  const out = [], isCallback = s => FN.has(s.kind) && / callback$/.test(s.name);
  const walk = (list, prefix, inNamed) => { // inNamed: a named function already holds these
    for (const s of list) {
      const range = s.range || s.location.range, kids = s.children || [];
      const put = (name, anon) => out.push({ name, anon, start: range.start.line + 1, end: range.end.line + 1, pos: (s.selectionRange || range).start });
      const wraps = !FN.has(s.kind) && HOLDS.has(s.kind) && kids.some(isCallback);
      if (isCallback(s)) { if (!inNamed && /['"`]/.test(s.name)) put(s.name.replace(/ callback$/, ''), true); }
      else if (FN.has(s.kind) || wraps) put(prefix + s.name, false);
      walk(kids, SCOPE.has(s.kind) && !wraps ? s.name + '.' : '', inNamed || wraps || (FN.has(s.kind) && !isCallback(s)));
    }
  };
  walk(top, '', false);
  return out;
}

async function analyze(root, files, say = () => {}, cancelled = () => false) {
  const nodes = new Map(), edges = new Map(), other = [], noServer = new Set(), waited = new Set();
  let cut = false;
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
  const link = (a, b) => edges.set(a + '\0' + b, [a, b]);
  const idOf = (uri, pos) => `${uri.fsPath}:${pos.line}:${pos.character}`;

  async function add(uri, name, pos, start, end) {
    const id = idOf(uri, pos);
    if (nodes.has(id)) return nodes.get(id);
    if (nodes.size >= MAX_NODES) { cut = true; return null; }
    const p = rel(uri.fsPath), doc = await vscode.workspace.openTextDocument(uri);
    const head = doc.getText(new vscode.Range(start - 1, 0, Math.max(pos.line, start - 1), 0));
    const test = /(^|[/_.-])(tests?|specs?|__tests__)([/_.-]|$)/i.test(p) || /#\[(\w+::)*test\b/.test(head);
    const n = { id, name, path: p, line: pos.line + 1, start, end, test, changed: false, hunks: [], external: [] };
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
  const addFn = async (uri, f) => {
    const n = await add(uri, f.name, f.pos, f.start, f.end);
    if (n && f.anon) n.top = true;
    return n;
  };
  const hierarchy = n => patient('calls' + path.extname(n.path), () => cmd('vscode.prepareCallHierarchy', ...posOf(n)));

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
      if (f) { if (idOf(uri, f.pos) !== n.id) out.set(idOf(uri, f.pos), () => addFn(uri, f)); }
      else if (item) out.set(idOf(uri, item.selectionRange.start), () => addItem(item));
    }
    return [...out.values()];
  }

  /** Functions that `n` calls. Servers have no call hierarchy for wrapped functions: there, each called name is looked up. */
  async function callees(n) {
    const items = n.top ? [] : await hierarchy(n), at = [];
    if (items?.length) for (const c of await cmd('vscode.provideOutgoingCalls', items[0]) || []) at.push([c.to.uri, c.to.selectionRange.start, c.to]);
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

  for (const f of files) {
    if (cancelled()) return null;
    if (f.status === 'deleted' || !f.hunks.length) { other.push({ path: f.path, status: f.status, hunks: f.hunks }); continue; }
    say(`Reading ${f.path}`);
    const uri = vscode.Uri.file(path.join(root, f.path)), ext = path.extname(f.path);
    let fns = null;
    try {
      await vscode.workspace.openTextDocument(uri);
      await patient('symbols' + ext, async () => { fns = await functionsOf(uri); return fns && [1]; });
    } catch { /* binary or unreadable: listed without functions */ }
    if (!fns) noServer.add(ext || f.path);
    const { hit, other: rest } = assign(f.hunks, fns || []);
    if (rest.length) other.push({ path: f.path, status: f.status, hunks: rest });
    for (const [fn, hunks] of hit) {
      const n = await addFn(uri, fn);
      if (n) Object.assign(n, { changed: true, hunks });
      else other.push({ path: f.path, status: f.status, hunks });
    }
  }

  const changed = [...nodes.values()];
  for (const n of changed) {
    if (cancelled()) return null;
    say(`Finding what ${n.name} calls`);
    for (const t of await callees(n)) link(n.id, t.id);
  }
  let ring = changed;
  const asked = new Set();
  for (let up = 0; up <= CALLERS_UP && ring.length; up++) {
    const next = [];
    for (const n of ring) {
      if (cancelled()) return null;
      if (n.top || asked.has(n.id)) continue;
      asked.add(n.id);
      say(`Finding callers of ${n.name}`);
      const found = await callers(n);
      if (up === CALLERS_UP) { cut ||= found.length > 0; continue; }
      for (const make of found) {
        const c = await make();
        if (c) { link(c.id, n.id); next.push(c); }
      }
    }
    ring = next;
  }

  const E = [...edges.values()], all = flows(nodes, E);
  const order = [...new Set(all.flatMap(f => f.steps.map(s => s.id)))].filter(id => nodes.get(id).changed);
  for (const n of nodes.values()) {
    n.callers = E.filter(e => e[1] === n.id && e[0] !== n.id).map(e => e[0]);
    n.callees = E.filter(e => e[0] === n.id && e[1] !== n.id).map(e => e[1]);
    if (!n.changed) continue;
    n.tests = [...upstream(n.id, E)].filter(id => nodes.get(id).test);
    // servers miss some uses (require(), strings, other languages): list what a text search finds beyond them
    const known = [n, ...n.callers.map(id => nodes.get(id))];
    n.mentions = (await mentions(root, n.name.split('.').at(-1))).filter(m => !known.some(k => k.path === m.path && k.start <= m.line && m.line <= k.end));
    n.mentionCount = n.mentions.length;
    n.mentions = n.mentionCount > 100 ? [] : n.mentions.slice(0, 30); // a name this common tells nothing
  }
  return { nodes: Object.fromEntries(nodes), flows: all, order, other, noServer: [...noServer], cut };
}

module.exports = { analyze, functionsOf };
