const vscode = require('vscode');
const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const path = require('node:path');
const { run, git, one, changedFiles, isSecret } = require('./lib/git');
const { innermost } = require('./lib/diff');
const { analyze, functionsOf } = require('./lib/analyze');
const claude = require('./lib/claude');
const { queue } = require('./lib/queue');
const { answers } = require('./lib/answers');

const WHOLE = 400, PART = 200; // a function longer than WHOLE lines gets its line notes in parts of PART lines
const sha = s => crypto.createHash('sha1').update(s).digest('hex');
let ctx, saved, panel, scm = null, review = null; // review: {root, base, label, result, files, names}
const jobs = queue(3, 2), failed = new Map(); // failed: key -> message, not asked again without a click
const badges = new vscode.EventEmitter(), lensesChanged = new vscode.EventEmitter();
const MAX_NAMED = 90; // functions named in one request
const MAX_AUTO = 60; // requests a review starts by itself; what is left is asked for when you open it
let failures = 0; // in a row
const auto = () => vscode.workspace.getConfiguration('c2c').get('autoExplain');

const copies = () => path.join(ctx.globalStorageUri.fsPath, 'copies');
const fail = e => vscode.window.showErrorMessage(`C2C: ${e.message}`);
const guard = f => async (...a) => { try { return await f(...a); } catch (e) { fail(e); } };
const post = m => panel?.webview.postMessage(m);

async function repoRoot() {
  const folders = vscode.workspace.workspaceFolders || [];
  const at = vscode.window.activeTextEditor?.document.uri;
  const f = (at?.scheme === 'file' && vscode.workspace.getWorkspaceFolder(at)) || folders[0];
  if (!f) throw new Error('open the project folder first');
  return one(f.uri.fsPath, 'rev-parse', '--show-toplevel');
}

/* choosing what to compare */
async function choose() {
  const root = await repoRoot();
  const kind = await vscode.window.showQuickPick([
    { id: 'local', label: '$(edit) My uncommitted changes', detail: 'Everything since the last commit' },
    { id: 'branch', label: '$(git-branch) My current branch against another branch', detail: 'All commits on this branch, plus uncommitted changes' },
    { id: 'pushed', label: '$(cloud) A pushed branch', detail: 'Opens a separate copy in a new window; your work is not touched' },
    { id: 'pr', label: '$(git-pull-request) A GitHub pull request', detail: 'Opens a separate copy in a new window; your work is not touched' },
  ], { title: 'What do you want to understand?' });
  if (kind?.id === 'local') return start({ root, base: 'HEAD', label: 'Uncommitted changes' });
  if (kind?.id === 'branch') {
    const b = await pickBranch(root, 'Compare the current branch with');
    if (b) return start({ root, base: await one(root, 'merge-base', b, 'HEAD'), label: `${await one(root, 'rev-parse', '--abbrev-ref', 'HEAD')} against ${b}` });
  }
  if (kind?.id === 'pushed') {
    await git(root, 'fetch', '--all', '--quiet');
    const b = await pickBranch(root, 'Branch to understand', true);
    const into = b && await pickBranch(root, `Compare ${b} with`);
    if (into) return openCopy(root, await one(root, 'rev-parse', b), await one(root, 'merge-base', into, b), `${b} against ${into}`);
  }
  if (kind?.id === 'pr') return choosePr(root);
}

async function pickBranch(root, title, remote) {
  const refs = (await one(root, 'for-each-ref', '--sort=-committerdate', '--format=%(refname)', ...(remote ? ['refs/remotes'] : ['refs/heads', 'refs/remotes'])))
    .split('\n').filter(r => r && !r.endsWith('/HEAD')).map(r => r.replace(/^refs\/(heads|remotes)\//, ''));
  if (!refs.length) throw new Error('no branches found');
  return vscode.window.showQuickPick(refs, { title });
}

async function choosePr(root) {
  const open = JSON.parse(await run('gh', ['pr', 'list', '--limit', '100', '--json', 'number,title,author'], root));
  const other = { label: '$(search) Another pull request, by number' };
  const pick = await vscode.window.showQuickPick([...open.map(p => ({ label: `#${p.number} ${p.title}`, description: p.author.login, n: p.number })), other], { title: 'Pull request' });
  const n = pick === other ? await vscode.window.showInputBox({ title: 'Pull request number', validateInput: v => (/^\d+$/.test(v) ? null : 'Digits only') }) : pick?.n;
  if (!n) return;
  const pr = JSON.parse(await run('gh', ['pr', 'view', String(n), '--json', 'number,title,url,headRefOid,baseRefOid'], root));
  const slug = new URL(pr.url).pathname.split('/').slice(1, 3).join('/').toLowerCase();
  const remotes = (await one(root, 'remote', '-v')).split('\n').map(l => l.split(/\s+/));
  const remote = remotes.find(([, url]) => url?.toLowerCase().replace(/\.git$/, '').endsWith(slug))?.[0] || 'origin';
  await git(root, 'fetch', '--quiet', remote, `pull/${pr.number}/head`, pr.baseRefOid);
  // the PR's own base commit, because a merged PR has no difference to the branch it went into
  return openCopy(root, pr.headRefOid, await one(root, 'merge-base', pr.baseRefOid, pr.headRefOid), `PR #${pr.number}: ${pr.title}`);
}

/** The change is checked out in its own folder, so that the language server sees the right files. */
async function openCopy(root, head, base, label) {
  const dir = path.join(copies(), `${path.basename(root)}-${sha(root + head).slice(0, 10)}`);
  await fs.mkdir(copies(), { recursive: true });
  if (!await fs.stat(dir).catch(() => null)) {
    await git(root, 'worktree', 'prune');
    await git(root, 'worktree', 'add', '--detach', dir, head);
  }
  await fs.writeFile(dir + '.json', JSON.stringify({ from: root, base, label }));
  await vscode.commands.executeCommand('vscode.openFolder', vscode.Uri.file(dir), { forceNewWindow: true });
}

async function cleanup() {
  const names = (await fs.readdir(copies()).catch(() => [])).filter(n => n.endsWith('.json'));
  if (!names.length) return vscode.window.showInformationMessage('C2C: there are no review copies.');
  const go = await vscode.window.showWarningMessage(`Remove ${names.length} review copies? Close their windows first. Copies you edited are kept.`, { modal: true }, 'Remove');
  if (!go) return;
  const kept = [];
  for (const n of names) {
    const info = path.join(copies(), n), dir = info.slice(0, -5);
    try {
      if (await fs.stat(dir).catch(() => null)) await git(JSON.parse(await fs.readFile(info, 'utf8')).from, 'worktree', 'remove', dir);
      await fs.unlink(info);
    } catch (e) { kept.push(`${path.basename(dir)}: ${e.message}`); }
  }
  vscode.window.showInformationMessage(`C2C: removed ${names.length - kept.length}.${kept.length ? ' Kept ' + kept.join('; ') : ''}`);
}

/* the review */
async function start(target) {
  await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: 'C2C', cancellable: true }, async (p, token) => {
    const files = await changedFiles(target.root, target.base);
    if (!files.length) return vscode.window.showInformationMessage(`C2C: no changes in "${target.label}".`);
    const result = await analyze(target.root, files, message => p.report({ message }), () => token.isCancellationRequested);
    if (!result) return;
    mark(null);
    review = { root: target.root, base: target.base, label: target.label, files, result, names: { flows: {}, labels: {} } };
    jobs.clear();
    failed.clear();
    failures = 0;
    showInSourceControl();
    openPanel();
    await sendState();
    nameSteps().catch(fail);
    explainChanges().catch(fail);
  });
}

async function nodeText(n) {
  const doc = await vscode.workspace.openTextDocument(path.join(review.root, n.path));
  return { id: n.id, name: n.name, path: n.path, start: n.start, text: textOf(doc, n), hunks: n.hunks };
}
const textOf = (doc, f) => doc.getText(new vscode.Range(f.start - 1, 0, f.end - 1, 1e6));
// Line numbers are stored from the function's start, so an answer survives edits above the function.
const keyOf = f => 'explain:' + sha(JSON.stringify([f.path, f.text, f.hunks.map(h => [h.start - f.start, h.added, h.removed])]));

/** What to send for the line notes of `f`: all of it, or for a long function the part around `line`, or else the parts that changed (all if none did). */
function partsOf(f, line) {
  const code = f.text.split('\n');
  if (code.length <= WHOLE) return [f];
  const out = [];
  for (let i = 0; i < code.length; i += PART) {
    const start = f.start + i, text = code.slice(i, i + PART), end = start + text.length - 1;
    const hunks = f.hunks.filter(h => h.start <= end && h.end >= start);
    if (line ? start <= line && line <= end : hunks.length || !f.hunks.length) out.push({ ...f, start, hunks, text: text.join('\n'), partOf: f.name });
  }
  return out;
}
// shortcut: a summary always sends the whole function, trim it if one is ever too long for Claude
const keyFor = (kind, f) => (kind === 'summary' ? 'brief' : kind) + keyOf(f), known = (kind, f) => saved.get(keyFor(kind, f));

/** kind: summary ({does, change}) or lines ({line from the start of `f`: text}). */
function explain(kind, f, { urgent, retry } = {}) {
  const key = keyFor(kind, f), have = saved.get(key);
  if (have) return Promise.resolve(have);
  if (isSecret(f.path)) return Promise.reject(new Error('this file may hold secrets, so it is not sent to Claude'));
  if (retry) failed.delete(key);
  if (failed.has(key)) return Promise.reject(new Error(failed.get(key)));
  const isNew = !jobs.has(key), done = jobs.add(key, async () => {
    const a = await claude.ask(kind, claude.explainPrompt(kind, f)), last = f.start + f.text.split('\n').length - 1;
    const r = kind === 'summary' ? { ...a, change: f.hunks.length ? a.change : '' }
      : Object.fromEntries(a.lines.filter(l => l.line >= f.start && l.line <= last).map(l => [l.line - f.start, l.text]));
    saved.set(key, r);
    return r;
  }, urgent);
  if (isNew) done.then(() => { failures = 0; }, e => {
    if (e.dropped) return;
    failed.set(key, e.message);
    if (++failures === 2) jobs.clear(); // not signed in or out of quota: do not repeat it for every function
  }).finally(() => explained(f));
  return done;
}

/** Asks for the line notes and the summary, the summary first. */
async function ask(f, line, how) {
  const lines = partsOf(f, line || (f.hunks.length ? 0 : f.start)).map(p => explain('lines', p, how)); // the last urgent one goes first
  const done = Promise.all([explain('summary', f, how), ...lines]);
  done.catch(() => {});
  explained(f);
  return done;
}

/** Explains the changed functions before you open them: all summaries first. */
async function explainChanges() {
  const at = review;
  if (!at || !auto()) return;
  const fs = [];
  for (const id of at.result.order) fs.push(await nodeText(at.result.nodes[id]));
  if (review !== at) return;
  const todo = [...fs.map(f => ['summary', f]), ...fs.flatMap(f => partsOf(f)).map(p => ['lines', p])].filter(([kind, p]) => !known(kind, p) && !isSecret(p.path));
  for (const [kind, p] of todo.slice(0, MAX_AUTO)) explain(kind, p).catch(() => {}); // shown where the explanation would be
  await sendState();
  lensesChanged.fire();
}

/** What there is to show for `f` right now. */
function stateOf(f) {
  const key = keyFor('summary', f);
  return { ai: saved.get(key), waiting: jobs.has(key), error: failed.get(key) };
}

/** Brings the editor and the panel up to date after something about `f` changed. */
async function explained(f) {
  lensesChanged.fire();
  showNote(vscode.window.activeTextEditor).catch(() => {});
  const n = f.id && review?.result.nodes[f.id];
  if (n) try { post({ type: 'ai', id: n.id, ...stateOf(await nodeText(n)) }); } catch { /* the file is gone: refresh tells */ }
}

/** Plain words for the diagram: names of the flows and labels of their steps, or only labels for the functions in `only`.
 *  Until they are there, or when automatic explanations are off, the panel shows the names from the code. */
async function nameSteps({ only, manual } = {}) {
  const at = review, { nodes, flows } = at.result, seen = new Set();
  const ok = id => !nodes[id].test && !isSecret(nodes[id].path);
  const live = only ? [] : flows.filter(f => ok(f.root)), inside = f => f.main.filter(r => r.kind === 'step').flatMap(r => r.ids).filter(ok);
  // what is visible first comes first, because a huge change does not fit
  for (const id of only || [...live.map(f => f.root), ...live.flatMap(inside), ...live.flatMap(f => f.main.flatMap(r => r.ids)), ...live.flatMap(inside).flatMap(id => nodes[id].callees)]) if (ok(id)) seen.add(id);
  const ids = [...seen].slice(0, MAX_NAMED), number = id => ids.indexOf(id) + 1, numbers = l => l.map(number).filter(Boolean);
  if (!ids.length) return;
  const steps = [];
  for (const id of ids) {
    const f = await nodeText(nodes[id]);
    steps.push({ name: f.name, path: f.path, changed: nodes[id].changed, text: f.text.split('\n').slice(0, nodes[id].changed ? 60 : 12).map(l => l.slice(0, 200)).join('\n') });
  }
  const asked = live.filter(f => number(f.root));
  const prompt = claude.namesPrompt(asked.map(f => ({ starts: numbers(f.starts), action: number(f.root), then: numbers([...inside(f).filter(id => id !== f.root), ...nodes[f.root].callees]) })), steps);
  const key = 'names' + sha(prompt), tell = more => { Object.assign(at.names, more); if (review === at) post({ type: 'names', names: at.names }); };
  let a = saved.get(key);
  if (!a) {
    if (!auto() && !manual) return;
    if (!only) tell({ waiting: true, error: undefined });
    try { a = await jobs.add(key, () => claude.ask('names', prompt), true); } catch (e) { if (!only) tell({ waiting: false, error: e.message }); return; }
    saved.set(key, a);
  }
  const { names } = at;
  for (const s of a.steps) if (ids[s.step - 1] && s.label.trim()) names.labels[ids[s.step - 1]] = s.label.trim();
  for (const f of a.flows) if (asked[f.flow - 1] && f.name.trim()) names.flows[asked[f.flow - 1].root] = { name: f.name.trim(), does: f.does.trim() };
  tell(only ? {} : { waiting: false, error: undefined });
}

async function sendState() {
  const { nodes, more, ...rest } = review.result, view = {};
  for (const n of Object.values(nodes)) {
    const f = await nodeText(n);
    view[n.id] = { ...n, ...stateOf(f) };
  }
  post({ type: 'state', label: review.label, base: review.base, auto: auto(), names: review.names, ...rest, nodes: view });
}

function openPanel() {
  if (panel) return panel.reveal(vscode.ViewColumn.Two, true);
  panel = vscode.window.createWebviewPanel('flowlens', 'C2C', { viewColumn: vscode.ViewColumn.Two, preserveFocus: true },
    { enableScripts: true, retainContextWhenHidden: true, localResourceRoots: [vscode.Uri.joinPath(ctx.extensionUri, 'media')] });
  const src = f => panel.webview.asWebviewUri(vscode.Uri.joinPath(ctx.extensionUri, 'media', f));
  const nonce = crypto.randomBytes(16).toString('hex');
  panel.webview.onDidReceiveMessage(onMessage);
  panel.onDidDispose(() => { panel = null; });
  panel.webview.html = `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${panel.webview.cspSource} 'unsafe-inline'; script-src 'nonce-${nonce}'">
<link rel="stylesheet" href="${src('panel.css')}"></head><body><div id="app"></div><script nonce="${nonce}" src="${src('panel.js')}"></script></body></html>`;
}

async function onMessage(m) {
  const n = m.id && review?.result.nodes[m.id];
  try {
    if (m.type === 'ready') return review && await sendState();
    if (m.type === 'choose') return await choose();
    if (!review) return;
    if (m.type === 'refresh') return await start(review);
    if (m.type === 'open' && n) {
      clearTimeout(openTimer); // walking past a step with the arrow keys does not explain it
      if (auto() && failures < 2 && !isSecret(n.path)) openTimer = setTimeout(async () => { try { await ask(await nodeText(n), 0, { urgent: true }); } catch { /* the panel shows it */ } }, 700);
      await (n.changed ? openDiff(n.path, Math.max(n.start, n.hunks[0].start), true) : openAt(n.path, n.line));
      return mark(n);
    }
    if (m.type === 'more' && n) {
      const at = review, found = await at.result.more(n.id), fresh = found.slice(1);
      for (const x of found) at.result.nodes[x.id] = x;
      if (review !== at) return;
      post({ type: 'more', id: n.id, nodes: await Promise.all(found.map(async x => ({ ...x, ...stateOf(await nodeText(x)) }))) });
      return await nameSteps({ only: fresh.map(x => x.id) });
    }
    if (m.type === 'names') return await nameSteps({ manual: true });
    if (m.type === 'diff') { mark(null); return await openDiff(m.path, 0); }
    if (m.type === 'explain' && n) return void await ask(await nodeText(n), 0, { urgent: true, retry: true });
    if (m.type === 'auto') return await vscode.workspace.getConfiguration('c2c').update('autoExplain', !auto(), vscode.ConfigurationTarget.Global);
    if (m.type === 'all') return await openAll();
  } catch (e) {
    if (m.type === 'explain') return; // the panel already shows it
    if (m.type === 'more') post({ type: 'more', id: m.id, nodes: [] });
    fail(e);
  }
}

async function openAt(p, line) {
  const pos = new vscode.Position(Math.max(0, line - 1), 0);
  const ed = await vscode.window.showTextDocument(vscode.Uri.file(path.join(review.root, p)), { viewColumn: vscode.ViewColumn.One, preserveFocus: true, selection: new vscode.Range(pos, pos) });
  ed.revealRange(new vscode.Range(pos, pos), vscode.TextEditorRevealType.InCenter);
}
/** `keep`: the keyboard stays in the panel, for walking through a flow. */
async function openDiff(p, line, keep = false) {
  const f = review.files.find(x => x.path === p);
  if (!f) return;
  const old = before(f);
  if (f.status === 'deleted') return vscode.window.showTextDocument(old, { viewColumn: vscode.ViewColumn.One, preserveFocus: keep });
  const l = (line || f.hunks[0]?.start || 1) - 1, at = new vscode.Range(l, 0, l, 0);
  await vscode.commands.executeCommand('vscode.diff', old, vscode.Uri.file(path.join(review.root, p)), `${path.basename(p)} (${review.label})`, { viewColumn: vscode.ViewColumn.One, selection: at, preserveFocus: keep });
}

const before = f => vscode.Uri.from({ scheme: 'flowlens', path: '/' + (f.oldPath || f.path), query: JSON.stringify({ root: review.root, base: review.base, none: !f.oldPath }) });
const after = f => vscode.Uri.file(path.join(review.root, f.path));

/** All files in one scrolling diff editor. */
const openAll = () => vscode.commands.executeCommand('vscode.changes', review.label,
  review.files.map(f => [after(f), f.status === 'added' ? undefined : before(f), f.status === 'deleted' ? undefined : after(f)]));

/** Lists the change in the Source Control view with gutter marks, as Git does for uncommitted changes (which it already lists itself). */
function showInSourceControl() {
  const first = !scm;
  scm?.dispose();
  scm = null;
  if (review.base !== 'HEAD') {
    scm = vscode.scm.createSourceControl('flowlens', `C2C: ${review.label}`, vscode.Uri.file(review.root));
    scm.inputBox.visible = false;
    scm.quickDiffProvider = { provideOriginalResource: uri => { const f = fileOf(uri); return f && f.status !== 'added' ? before(f) : undefined; } };
    scm.createResourceGroup('changes', 'Changes').resourceStates = review.files.map(f => ({
      resourceUri: after(f), decorations: { strikeThrough: f.status === 'deleted', tooltip: f.status },
      command: { command: 'flowlens.openDiff', title: 'Open Changes', arguments: [f.path] },
    }));
    if (first) vscode.commands.executeCommand('workbench.view.scm');
  }
  badges.fire(undefined);
}
const fileOf = uri => review && uri.scheme === 'file' && review.files.find(f => after(f).fsPath === uri.fsPath);
function badge(uri) {
  const f = scm && fileOf(uri);
  return f ? new vscode.FileDecoration(f.status[0].toUpperCase(), f.status, new vscode.ThemeColor(`gitDecoration.${f.status}ResourceForeground`)) : undefined;
}

/* explanations in the editor, in any file, with or without a review */
const seen = new WeakMap(); // document -> {version, fns}
async function fnsOf(doc) {
  const old = seen.get(doc);
  if (old?.version === doc.version) return old.fns;
  const version = doc.version, fns = await functionsOf(doc.uri) || [];
  if (fns.length) seen.set(doc, { version, fns }); // empty can mean that the language server is still loading
  return fns;
}
function describe(doc, fn) {
  const root = vscode.workspace.getWorkspaceFolder(doc.uri)?.uri.fsPath;
  const n = review && Object.values(review.result.nodes).find(x => x.start === fn.start && x.name === fn.name && path.join(review.root, x.path) === doc.uri.fsPath);
  return { fn, n, f: { id: n?.id, name: fn.name, path: n ? n.path : root ? path.relative(root, doc.uri.fsPath) : path.basename(doc.uri.fsPath), start: fn.start, text: textOf(doc, fn), hunks: n?.hunks || [] } };
}
async function functionAt(doc, line) {
  const fn = innermost(await fnsOf(doc), line);
  return fn && describe(doc, fn);
}

async function hover(doc, pos, token) {
  if (!doc.lineAt(pos.line).text.trim()) return null;
  const at = await functionAt(doc, pos.line + 1);
  if (!at) return null;
  const md = new vscode.MarkdownString('', true);
  md.isTrusted = { enabledCommands: ['flowlens.explainHere'] };
  const part = partsOf(at.f, pos.line + 1)[0];
  // the hover fills itself in when an answer that is on its way arrives
  const coming = [['summary', at.f], ['lines', part]].filter(([kind, p]) => jobs.has(keyFor(kind, p)));
  if (coming.length) await Promise.race([
    Promise.allSettled(coming.map(([kind, p]) => explain(kind, p))),
    new Promise(r => token.onCancellationRequested(r))]);
  const lines = known('lines', part), ai = known('summary', at.f);
  // appendText escapes, so text from Claude or from the code cannot add links
  if (lines) md.appendMarkdown(`**Line ${pos.line + 1}** `).appendText(lines[pos.line + 1 - part.start] || 'No separate explanation for this line.').appendMarkdown('\n\n');
  if (ai) {
    md.appendMarkdown('**Function** ').appendText(`${at.fn.name}: ${ai.does}`);
    if (ai.change) md.appendMarkdown('\n\n**What changed** ').appendText(ai.change);
  }
  if (lines || ai) md.appendMarkdown('\n\n*$(sparkle) Written by Claude*');
  if (!lines || !ai) {
    const args = encodeURIComponent(JSON.stringify([doc.uri.toString(), pos.line])), error = failed.get(keyFor('summary', at.f)) || failed.get(keyFor('lines', part));
    if (error) md.appendMarkdown('\n\n$(warning) ').appendText(error);
    md.appendMarkdown(`\n\n[$(sparkle) ${error ? 'Try again' : 'Explain this function'}](command:flowlens.explainHere?${args} "Asks Claude; the answer is kept")`);
  }
  if (at.n?.asked) md.appendMarkdown(`\n\n$(verified) ${at.n.callers.length} callers and ${at.n.callees.length} callees in this review` + (at.n.changed ? `, reached by ${at.n.tests.length} tests` : ''));
  return new vscode.Hover(md);
}

const oneLine = (s, max) => { const t = s.replace(/\s+/g, ' ').replace(/\$\(/g, '$ (').trim(); return t.length > max ? t.slice(0, max - 1) + '…' : t; };
const sentence = s => /^.*?[.!?](?=\s|$)/s.exec(s)?.[0] || s;

/** The line above a function: its summary, or how far it is. */
async function lenses(doc) {
  const out = [];
  for (const fn of await fnsOf(doc)) {
    const { n, f } = describe(doc, fn), s = stateOf(f);
    if (!s.ai && !s.waiting && !s.error && !n?.changed) continue;
    const args = [doc.uri.toString(), fn.pos.line], at = new vscode.Range(fn.start - 1, 0, fn.start - 1, 0);
    out.push(new vscode.CodeLens(at, s.waiting ? { title: '$(loading~spin) Claude is reading…', command: '' }
      : s.ai ? { title: `$(sparkle) ${oneLine(sentence(s.ai.does), 130)}${s.ai.change ? ' Changed: ' + oneLine(sentence(s.ai.change), 130) : ''}`, command: 'flowlens.show', arguments: args, tooltip: 'Show the whole explanation' }
        : { title: s.error ? '$(warning) Claude could not explain this. Try again' : '$(sparkle) Explain this function', command: 'flowlens.explainHere', arguments: args, tooltip: s.error }));
  }
  return out;
}

const noteStyle = vscode.window.createTextEditorDecorationType({ after: { margin: '0 0 0 3em', color: new vscode.ThemeColor('editorCodeLens.foreground') }, rangeBehavior: vscode.DecorationRangeBehavior.ClosedClosed });
/** The note at the end of the line the cursor is on. */
async function showNote(ed) {
  for (const e of vscode.window.visibleTextEditors) if (e !== ed) e.setDecorations(noteStyle, []);
  if (ed?.document.uri.scheme !== 'file') return;
  if (ed.document.isDirty) return ed.setDecorations(noteStyle, []);
  const line = ed.selection.active.line, at = await functionAt(ed.document, line + 1);
  if (line !== ed.selection.active.line) return; // moved on meanwhile
  const part = at && partsOf(at.f, line + 1)[0], text = part && known('lines', part)?.[line + 1 - part.start];
  ed.setDecorations(noteStyle, text ? [{ range: ed.document.lineAt(line).range, renderOptions: { after: { contentText: '← ' + oneLine(text, 160) } } }] : []);
}

// a box and no background: VS Code paints the green of added lines over a background, which mixes into other colours
const edge = (borderWidth, more) => vscode.window.createTextEditorDecorationType({ isWholeLine: true, borderColor: 'rgb(56,139,253)', borderStyle: 'solid', borderWidth, ...more });
const sides = edge('0 3px 0 3px', { overviewRulerColor: 'rgb(56,139,253)' }), top = edge('3px 0 0 0'), bottom = edge('0 0 3px 0');
let focused = null;
/** Draws a box around the function of the step you are on, in a diff or in plain code. Code outside any function is a whole file: no box. */
function mark(n) {
  focused = n && n.name !== path.basename(n.path) ? { file: path.join(review.root, n.path), range: new vscode.Range(n.start - 1, 0, n.end - 1, 0) } : null;
  showFocus();
}
function showFocus() {
  for (const e of vscode.window.visibleTextEditors) {
    const r = focused && e.document.uri.scheme === 'file' && e.document.uri.fsPath === focused.file && focused.range;
    e.setDecorations(sides, r ? [r] : []);
    e.setDecorations(top, r ? [new vscode.Range(r.start, r.start)] : []);
    e.setDecorations(bottom, r ? [new vscode.Range(r.end, r.end)] : []);
  }
}

let noteTimer, stopTimer, openTimer;
function onCursor(ed) {
  clearTimeout(noteTimer);
  clearTimeout(stopTimer);
  if (!ed) return;
  noteTimer = setTimeout(() => showNote(ed).catch(() => {}), 80);
  stopTimer = setTimeout(() => explainStop(ed).catch(() => {}), 1000); // a failure is shown above the function
}
/** You stopped at a function: explain it. Not while you edit, or every pause would be a request. */
async function explainStop(ed) {
  const p = ed.document.uri.fsPath, inside = review && ed.document.uri.scheme === 'file' && p.startsWith(review.root + path.sep);
  if (!inside || !auto() || failures > 1 || ed.document.isDirty || /[\\/]node_modules[\\/]/.test(p) || isSecret(p)) return;
  const line = ed.selection.active.line + 1, at = await functionAt(ed.document, line);
  if (at) await ask(at.f, line, { urgent: true });
}

async function explainHere(uri, line) {
  const ed = vscode.window.activeTextEditor;
  const fromLink = typeof uri === 'string' && Number.isInteger(line);
  if (!fromLink && !ed) return;
  const doc = fromLink ? await vscode.workspace.openTextDocument(vscode.Uri.parse(uri)) : ed.document;
  const l = (fromLink ? line : ed.selection.active.line) + 1, at = await functionAt(doc, l);
  if (!at) throw new Error('no function here, or no language server for this file');
  await vscode.window.withProgress({ location: vscode.ProgressLocation.Window, title: `Claude is reading ${at.fn.name}` }, () => ask(at.f, l, { urgent: true, retry: true }));
}

/** Click on a summary: the whole explanation, as a hover. */
async function show(uri, line) {
  const now = vscode.window.activeTextEditor; // may be a side of a diff, which must stay open
  const ed = now?.document.uri.toString() === uri ? now : await vscode.window.showTextDocument(vscode.Uri.parse(uri));
  const at = new vscode.Position(line, ed.document.lineAt(line).firstNonWhitespaceCharacterIndex);
  ed.selection = new vscode.Selection(at, at);
  await vscode.commands.executeCommand('editor.action.showHover');
}

async function activate(context) {
  ctx = context;
  saved = answers(path.join(context.globalStorageUri.fsPath, 'answers'));
  context.subscriptions.push(
    vscode.commands.registerCommand('flowlens.review', guard(choose)),
    vscode.commands.registerCommand('flowlens.explainHere', guard(explainHere)),
    vscode.commands.registerCommand('flowlens.cleanup', guard(cleanup)),
    vscode.commands.registerCommand('flowlens.show', guard(show)),
    vscode.languages.registerHoverProvider({ scheme: 'file' }, { provideHover: hover }),
    vscode.languages.registerCodeLensProvider({ scheme: 'file' }, { onDidChangeCodeLenses: lensesChanged.event, provideCodeLenses: lenses }),
    vscode.window.onDidChangeTextEditorSelection(e => onCursor(e.textEditor)),
    vscode.window.onDidChangeActiveTextEditor(onCursor),
    vscode.window.onDidChangeVisibleTextEditors(showFocus),
    vscode.workspace.onDidChangeConfiguration(guard(async e => {
      if (!e.affectsConfiguration('c2c.autoExplain')) return;
      if (auto()) { failures = 0; if (review) nameSteps().catch(fail); await explainChanges(); } else jobs.clear();
      if (review) await sendState();
    })),
    noteStyle, sides, top, bottom, lensesChanged,
    vscode.workspace.registerTextDocumentContentProvider('flowlens', {
      provideTextDocumentContent(uri) {
        const q = JSON.parse(uri.query);
        return q.none ? '' : git(q.root, 'show', `${q.base}:${uri.path.slice(1)}`);
      },
    }),
    vscode.commands.registerCommand('flowlens.openDiff', guard(p => openDiff(p, 0))),
    vscode.window.registerFileDecorationProvider({ onDidChangeFileDecorations: badges.event, provideFileDecoration: badge }), badges);
  // a window opened by openCopy starts its review by itself
  const dir = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
  if (dir && path.dirname(dir) === copies()) {
    const info = await fs.readFile(dir + '.json', 'utf8').then(JSON.parse, () => null);
    if (info) guard(start)({ root: dir, base: info.base, label: info.label });
  }
  return { start: guard(start), state: () => review, message: onMessage };
}

module.exports = { activate };
