const vscode = require('vscode');
const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const path = require('node:path');
const { run, git, one, changedFiles, diffText, share, fingerprint } = require('./lib/git');
const { innermost } = require('./lib/diff');
const { analyze, functionsOf } = require('./lib/analyze');
const { deletedFunctions } = require('./lib/deleted');
const { isSecret } = require('./lib/safe');
const { KINDS } = require('./lib/effects');
const rv = require('./lib/review');
const claude = require('./lib/claude');
const terminal = require('./lib/terminal');

const WHOLE = 400, PART = 200; // a function longer than WHOLE lines is explained in parts of PART lines
const sha = s => crypto.createHash('sha1').update(s).digest('hex');
let ctx, panel, scm = null, watcher = null, reviews = 0, review = null; // review: {id, root, base, label, plan, files, result, local, print, stale, checking, check}
const pending = new Map();
const badges = new vscode.EventEmitter();

const copies = () => path.join(ctx.globalStorageUri.fsPath, 'copies');
const fail = e => vscode.window.showErrorMessage(`FlowLens: ${e.message}`);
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
    if (into) return openCopy(root, await one(root, 'rev-parse', b), await one(root, 'merge-base', into, b), `${b} against ${into}`, '');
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
  const pr = JSON.parse(await run('gh', ['pr', 'view', String(n), '--json', 'number,title,body,url,headRefOid,baseRefOid'], root));
  const slug = new URL(pr.url).pathname.split('/').slice(1, 3).join('/').toLowerCase();
  const remotes = (await one(root, 'remote', '-v')).split('\n').map(l => l.split(/\s+/));
  const remote = remotes.find(([, url]) => url?.toLowerCase().replace(/\.git$/, '').endsWith(slug))?.[0] || 'origin';
  await git(root, 'fetch', '--quiet', remote, `pull/${pr.number}/head`, pr.baseRefOid);
  // the PR's own base commit, because a merged PR has no difference to the branch it went into
  return openCopy(root, pr.headRefOid, await one(root, 'merge-base', pr.baseRefOid, pr.headRefOid), `PR #${pr.number}: ${pr.title}`, `${pr.title}\n\n${pr.body || ''}`.trim());
}

/** The change is checked out in its own folder, so that the language server sees the right files. */
async function openCopy(root, head, base, label, plan) {
  const dir = path.join(copies(), `${path.basename(root)}-${sha(root + head).slice(0, 10)}`);
  await fs.mkdir(copies(), { recursive: true });
  if (!await fs.stat(dir).catch(() => null)) {
    await git(root, 'worktree', 'prune');
    await git(root, 'worktree', 'add', '--detach', dir, head);
  }
  await fs.writeFile(dir + '.json', JSON.stringify({ from: root, base, label, plan }));
  await vscode.commands.executeCommand('vscode.openFolder', vscode.Uri.file(dir), { forceNewWindow: true });
}

async function cleanup() {
  const names = (await fs.readdir(copies()).catch(() => [])).filter(n => n.endsWith('.json'));
  if (!names.length) return vscode.window.showInformationMessage('FlowLens: there are no review copies.');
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
  vscode.window.showInformationMessage(`FlowLens: removed ${names.length - kept.length}.${kept.length ? ' Kept ' + kept.join('; ') : ''}`);
}

/* the review */
async function start({ root, base, label, plan }) {
  await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: 'FlowLens', cancellable: true }, async (p, token) => {
    const print = await fingerprint(root, base), files = await changedFiles(root, base);
    if (!files.length) return vscode.window.showInformationMessage(`FlowLens: no changes in "${label}".`);
    const say = message => p.report({ message });
    const result = await analyze(root, files, say, () => token.isCancellationRequested);
    if (!result) return;
    say('Looking for deleted functions that are still used');
    const local = await rv.localProblems(root, files, await deletedFunctions(root, base, files));
    review = { id: ++reviews, root, base, label, plan, files, result, local, print };
    watch(root);
    showInSourceControl();
    openPanel();
    await sendState();
  });
}

/** An agent may edit files while the panel is open: say so, because line numbers and conclusions are then out of date. */
function watch(root) {
  watcher?.dispose();
  let timer;
  const look = uri => {
    if (/[\\/](\.git|node_modules)[\\/]/.test(uri.fsPath)) return;
    clearTimeout(timer);
    timer = setTimeout(async () => {
      const at = review;
      if (at?.root !== root) return;
      const stale = await fingerprint(root, at.base).then(x => x !== at.print, () => false);
      if (review === at && !!at.stale !== stale) { at.stale = stale; post({ type: 'stale', review: at.id, stale }); }
    }, 800);
  };
  const w = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(vscode.Uri.file(root), '**/*'));
  watcher = vscode.Disposable.from(w, w.onDidChange(look), w.onDidCreate(look), w.onDidDelete(look), { dispose: () => clearTimeout(timer) });
}

const MAX_CODE = 150000;
/** Asks Claude for the conclusion on the first `shown` journeys. */
async function conclude(shown) {
  if (review.checking) return;
  if (await fingerprint(review.root, review.base) !== review.print) {
    const old = review;
    await start(review);
    if (review === old) return; // cancelled, or nothing is left to review
  }
  const at = review, { nodes, journeys } = at.result, on = journeys.slice(0, shown);
  at.checking = true; at.error = null;
  try {
    await sendState();
    const d = await diffText(at.root, at.base, MAX_CODE);
    const ids = new Set(on.flatMap(j => [...j.steps.map(s => s.id), ...j.ends.map(e => e.id)]));
    const all = [];
    for (const n of [...ids].map(id => nodes[id])) if (!isSecret(n.path)) {
      const t = await nodeText(n);
      all.push({ name: n.name, path: n.path, start: n.start, changed: n.changed, text: t.text.split('\n').map((l, i) => `${n.start + i}: ${l}`).join('\n') });
    }
    const code = share(all, MAX_CODE), blind = rv.blindSpots(at.result, on.length, d);
    const cut = code.filter(c => c.cut).map(c => c.name);
    if (cut.length) blind.push(`Too long to send whole: ${cut.join(', ')}.`);
    const answer = await claude.ask('review', claude.reviewPrompt({ diff: rv.numberDiff(d.text), journeys: on.map(j => rv.journeyText(j, nodes)), code, found: at.local.map(p => `${p.title} (${p.file}:${p.line})`), blind }));
    const sent = [...code.map(c => ({ path: c.path, start: c.start, end: c.start + c.text.split('\n').length - 1 })),
      ...at.files.filter(f => f.status !== 'deleted' && !d.left.includes(f.path) && !d.skipped.includes(f.path)).flatMap(f => f.hunks.map(h => ({ path: f.path, start: h.start - 3, end: h.end + 3 })))];
    at.check = { ...rv.settle(answer, sent, on), blind, covered: on.length };
  } catch (e) { at.error = e.message; } finally { at.checking = false; }
  if (review === at) await sendState();
}

const problemsOf = r => [...r.local, ...(r.check?.problems || [])].sort((a, b) => (b.level === 'stop') - (a.level === 'stop'));
const promptOf = p => { const j = review.result.journeys.find(x => x.id === p.journey); return rv.fixPrompt(p, j && rv.journeyText(j, review.result.nodes)); };

async function lookFurther() {
  const at = review;
  const result = await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: 'FlowLens: looking further' }, () => at.result.more());
  if (!result || review !== at) return;
  at.result = result;
  await sendState();
}

async function nodeText(n) {
  const doc = await vscode.workspace.openTextDocument(path.join(review.root, n.path));
  return { name: n.name, path: n.path, start: n.start, text: textOf(doc, n), hunks: n.hunks };
}
const textOf = (doc, f) => doc.getText(new vscode.Range(f.start - 1, 0, f.end - 1, 1e6));
// Line numbers are stored from the function's start, so an answer survives edits above the function.
const keyOf = f => 'explain:' + sha(JSON.stringify([f.path, f.text, f.hunks.map(h => [h.start - f.start, h.added, h.removed])]));

/** What to send for `f`: all of it, or for a long function the part around `line`, or else the parts that changed. */
function partsOf(f, line) {
  const code = f.text.split('\n');
  if (code.length <= WHOLE) return [f];
  const out = [];
  for (let i = 0; i < code.length; i += PART) {
    const start = f.start + i, text = code.slice(i, i + PART), end = start + text.length - 1;
    const hunks = f.hunks.filter(h => h.start <= end && h.end >= start);
    if (line ? start <= line && line <= end : hunks.length) out.push({ ...f, start, hunks, text: text.join('\n'), partOf: f.name });
  }
  return out;
}
const merge = ais => ({ does: ais.map(a => a.does).join(' '), change: ais.map(a => a.change).filter(Boolean).join(' '), check: ais.map(a => a.check).join(' ') });

function explain(f) {
  const key = keyOf(f), known = ctx.globalState.get(key);
  if (known) return Promise.resolve(known);
  if (!pending.has(key)) {
    pending.set(key, claude.ask('explain', claude.explainPrompt(f)).then(async a => {
      const last = f.start + f.text.split('\n').length - 1;
      const r = { does: a.does, change: f.hunks.length ? a.change : '', check: a.check, lines: Object.fromEntries(a.lines.filter(l => l.line >= f.start && l.line <= last).map(l => [l.line - f.start, l.text])) };
      await ctx.globalState.update(key, r); // shortcut: answers are never evicted, add a limit when storage gets large
      return r;
    }).finally(() => pending.delete(key)));
  }
  return pending.get(key);
}

async function explainAndPrint(f, line) {
  if (isSecret(f.path)) throw new Error('this file may hold secrets, so it is not sent to Claude');
  const parts = partsOf(f, line), done = [];
  try {
    for (const [i, p] of parts.entries()) {
      if (!ctx.globalState.get(keyOf(p))) terminal.print('', `Claude is reading ${terminal.clean(f.name)}, lines ${p.start} to ${p.start + p.text.split('\n').length - 1}${parts.length > 1 ? ` (part ${i + 1} of ${parts.length})` : ''}...`);
      done.push({ ...p, ai: await explain(p) });
    }
  } catch (e) { terminal.print(`Failed: ${terminal.clean(e.message)}`); throw e; }
  terminal.printAnswer(f.name, f.path, done);
  return merge(done.map(d => d.ai));
}

async function sendState() {
  const at = review, { nodes, more, ...rest } = at.result, view = {};
  for (const n of Object.values(nodes)) {
    view[n.id] = { ...n };
    if (!n.changed) continue;
    const f = await nodeText(n), ais = partsOf(f).map(p => ctx.globalState.get(keyOf(p)));
    view[n.id].ai = ais.every(Boolean) ? merge(ais) : undefined;
  }
  const problems = problemsOf(at);
  if (review !== at) return;
  post({ type: 'state', review: at.id, label: at.label, plan: at.plan || '', files: at.files.length, ...rest, nodes: view, kinds: KINDS, names: rv.CHECKS,
    problems: problems.map(p => ({ ...p, prompt: promptOf(p) })), verdict: rv.verdict(problems, at.check), check: at.check && { checks: at.check.checks, unchecked: [...at.check.unchecked, ...at.check.blind], covered: at.check.covered },
    checking: !!at.checking, error: at.error || '', stale: !!at.stale });
}

function openPanel() {
  if (panel) return panel.reveal(vscode.ViewColumn.Two, true);
  panel = vscode.window.createWebviewPanel('flowlens', 'FlowLens', { viewColumn: vscode.ViewColumn.Two, preserveFocus: true },
    { enableScripts: true, retainContextWhenHidden: true, localResourceRoots: [vscode.Uri.joinPath(ctx.extensionUri, 'media')] });
  const src = f => panel.webview.asWebviewUri(vscode.Uri.joinPath(ctx.extensionUri, 'media', f));
  const nonce = crypto.randomBytes(16).toString('hex');
  panel.webview.onDidReceiveMessage(onMessage);
  panel.onDidDispose(() => { panel = null; });
  panel.webview.html = `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${panel.webview.cspSource} 'unsafe-inline'; script-src 'nonce-${nonce}'">
<link rel="stylesheet" href="${src('panel.css')}"></head><body><div id="app"></div><script nonce="${nonce}" src="${src('panel.js')}"></script></body></html>`;
}

/** Only files that this review is about can be opened by name. */
const known = p => review.files.some(f => f.path === p && f.status !== 'deleted') || Object.values(review.result.nodes).some(n => n.path === p) || review.local.some(x => x.uses?.some(u => u.path === p));

async function onMessage(m) {
  const at = review, n = m.id && review?.result.nodes[m.id];
  try {
    if (m.type === 'ready') return review && await sendState();
    if (m.type === 'choose') return await choose();
    if (!review) return;
    if (m.type === 'refresh') return await start(review);
    if (m.type === 'open' && n) return await openAt(n.path, n.changed ? Math.max(n.line, n.hunks[0].start) : n.line);
    if (m.type === 'mention' && n?.mentions?.[m.i]) return await openAt(n.mentions[m.i].path, n.mentions[m.i].line);
    if (m.type === 'openAt' && known(m.path)) return await openAt(m.path, m.line);
    if (m.type === 'diff') return await openDiff(n ? n.path : m.path, n ? Math.max(n.start, n.hunks[0]?.start || 0) : 0);
    if (m.type === 'explain' && n) return post({ type: 'explained', review: at.id, id: n.id, ai: await explainAndPrint(await nodeText(n)) });
    if (m.type === 'all') return await openAll();
    if (m.type === 'check') return await conclude(Math.max(1, Math.min(200, m.shown | 0)));
    if (m.type === 'more') return await lookFurther();
    if (m.type === 'copy') {
      const p = problemsOf(review).find(x => x.id === m.id);
      if (!p) return;
      await vscode.env.clipboard.writeText(promptOf(p));
      return post({ type: 'copied', id: p.id });
    }
    if (m.type === 'plan') {
      const d = await diffText(at.root, at.base);
      const a = await claude.ask('plan', claude.planPrompt(m.text, d.text));
      // a location counts as confirmed only when it is on, or within 3 lines of, a changed line
      const sure = x => ({ ...x, ok: at.files.some(f => f.path === x.file && f.status !== 'deleted' && f.hunks.some(h => x.line >= h.start - 3 && x.line <= h.end + 3)) });
      const answer = { items: a.items.map(sure), unplanned: a.unplanned.map(sure) };
      post({ type: m.type, review: at.id, ...answer, cut: d.cut, left: d.left, skipped: d.skipped });
    }
  } catch (e) {
    post({ type: 'error', review: at?.id, of: m.type, id: m.id, text: e.message });
    if (!['explain', 'plan'].includes(m.type)) fail(e);
  }
}

async function openAt(p, line) {
  const pos = new vscode.Position(Math.max(0, line - 1), 0);
  const ed = await vscode.window.showTextDocument(vscode.Uri.file(path.join(review.root, p)), { viewColumn: vscode.ViewColumn.One, selection: new vscode.Range(pos, pos) });
  ed.revealRange(new vscode.Range(pos, pos), vscode.TextEditorRevealType.InCenter);
}
async function openDiff(p, line) {
  const f = review.files.find(x => x.path === p);
  if (!f) return;
  const old = before(f);
  if (f.status === 'deleted') return vscode.window.showTextDocument(old, { viewColumn: vscode.ViewColumn.One });
  const l = (line || f.hunks[0]?.start || 1) - 1, at = new vscode.Range(l, 0, l, 0);
  await vscode.commands.executeCommand('vscode.diff', old, vscode.Uri.file(path.join(review.root, p)), `${path.basename(p)} (${review.label})`, { viewColumn: vscode.ViewColumn.One, selection: at });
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
    scm = vscode.scm.createSourceControl('flowlens', `FlowLens: ${review.label}`, vscode.Uri.file(review.root));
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

/* hover, in any file, with or without a review */
async function functionAt(doc, line) {
  const fn = innermost(await functionsOf(doc.uri) || [], line);
  if (!fn) return null;
  const root = vscode.workspace.getWorkspaceFolder(doc.uri)?.uri.fsPath;
  const n = review && Object.values(review.result.nodes).find(x => path.join(review.root, x.path) === doc.uri.fsPath && x.name === fn.name && x.start === fn.start);
  return { fn, n, f: { name: fn.name, path: n ? n.path : root ? path.relative(root, doc.uri.fsPath) : path.basename(doc.uri.fsPath), start: fn.start, text: textOf(doc, fn), hunks: n?.hunks || [] } };
}

async function hover(doc, pos) {
  if (!doc.lineAt(pos.line).text.trim()) return null;
  const at = await functionAt(doc, pos.line + 1);
  if (!at) return null;
  const md = new vscode.MarkdownString('', true);
  md.isTrusted = { enabledCommands: ['flowlens.explainHere'] };
  const part = partsOf(at.f, pos.line + 1)[0], key = keyOf(part), ai = ctx.globalState.get(key);
  // appendText escapes, so text from Claude or from the code cannot add links
  if (ai) {
    md.appendMarkdown(`**Line ${pos.line + 1}** `).appendText(ai.lines[pos.line + 1 - part.start] || 'No separate explanation for this line.');
    md.appendMarkdown('\n\n**Function** ').appendText(`${at.fn.name}: ${ai.does}`);
    md.appendMarkdown('\n\n*$(sparkle) Written by Claude*');
  } else if (pending.has(key)) md.appendMarkdown('$(loading~spin) Claude is reading this function. Hover again in a few seconds.');
  else {
    const args = encodeURIComponent(JSON.stringify([doc.uri.toString(), pos.line]));
    md.appendMarkdown(`[$(sparkle) Explain every line of this function](command:flowlens.explainHere?${args} "Uses one Claude request; the answer is kept")`);
  }
  if (at.n) md.appendMarkdown(`\n\n$(verified) ${at.n.callers.length} callers and ${at.n.callees.length} callees in this review` + (at.n.changed ? `, reached by ${at.n.tests.length} tests` : ''));
  return new vscode.Hover(md);
}

async function explainHere(uri, line) {
  const ed = vscode.window.activeTextEditor;
  const fromLink = typeof uri === 'string' && Number.isInteger(line);
  if (!fromLink && !ed) return;
  const doc = fromLink ? await vscode.workspace.openTextDocument(vscode.Uri.parse(uri)) : ed.document;
  const at = await functionAt(doc, (fromLink ? line : ed.selection.active.line) + 1);
  if (!at) throw new Error('no function here, or no language server for this file');
  await vscode.window.withProgress({ location: vscode.ProgressLocation.Window, title: `Claude is reading ${at.fn.name}` }, async () => {
    await explainAndPrint(at.f, (fromLink ? line : ed.selection.active.line) + 1);
    if (at.n?.changed) await sendState();
  });
  vscode.window.setStatusBarMessage(`$(sparkle) ${at.fn.name} explained: hover any of its lines`, 6000);
}

async function activate(context) {
  ctx = context;
  context.subscriptions.push(
    vscode.commands.registerCommand('flowlens.review', guard(choose)),
    vscode.commands.registerCommand('flowlens.explainHere', guard(explainHere)),
    vscode.commands.registerCommand('flowlens.cleanup', guard(cleanup)),
    vscode.languages.registerHoverProvider({ scheme: 'file' }, { provideHover: hover }),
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
    if (info) guard(start)({ root: dir, base: info.base, label: info.label, plan: info.plan });
  }
  return { start: guard(start), state: () => review, message: onMessage };
}

module.exports = { activate };
