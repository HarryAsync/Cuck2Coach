const vscode = require('vscode');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

exports.run = async () => {
  const api = await vscode.extensions.getExtension('local.flowlens').activate();
  const root = vscode.workspace.workspaceFolders[0].uri.fsPath;
  const setAuto = on => vscode.workspace.getConfiguration('c2c').update('autoExplain', on, vscode.ConfigurationTarget.Global);
  const until = async (what, f) => { for (let i = 0; i < 50; i++) { if (await f()) return; await new Promise(r => setTimeout(r, 200)); } assert.fail(`never happened: ${what}. Asked: ${asked().join()}. Seen: ${await lens('src/new.js')}`); };
  const asked = () => fs.readFileSync(process.env.FL_OUT + '.log', 'utf8').split('\n').filter(Boolean);
  const lens = async file => (await vscode.commands.executeCommand('vscode.executeCodeLensProvider', vscode.Uri.file(path.join(root, file)), 50)).map(l => l.command?.title || '');
  await setAuto(false);
  await api.start({ root, base: 'HEAD', label: 'Uncommitted changes' });
  const r = api.state().result, all = Object.values(r.nodes), by = n => all.find(x => x.name === n), names = ids => ids.map(i => r.nodes[i].name).sort();
  fs.writeFileSync(process.env.FL_OUT, JSON.stringify({ type: 'state', label: 'Uncommitted changes', plan: '', files: api.state().files.length, ...r }));

  assert.deepEqual(names(r.order), ["router.get('/pay')", 'added', 'calls.invite', 'long', 'price', 'Card'].sort());
  assert.deepEqual(by('Card').hunks.length, 2, 'a value read from a store and an inline handler belong to their component');
  assert.ok(names(by('price').callers).includes('onTap'), 'a handler made with useCallback is a function');
  assert.equal(by('untouched').changed, false);
  assert.ok(names(by('price').callers).includes('checkout') && names(by('price').callers).includes('untouched'), names(by('price').callers).join());
  assert.ok(names(by('price').tests).includes('testCheckout'), 'a test two calls up is found');
  assert.ok(names(by('price').callers).includes('calls.invite') && !by('createAll'), 'the wrapped handler is the caller, not the function around it');
  assert.ok(names(by('calls.invite').callees).includes('price') && names(by("router.get('/pay')").callees).includes('price'));
  assert.deepEqual(by("router.get('/pay')").callers, []);
  assert.ok(names(by('price').callers).includes('outer'), 'a callback inside a named function belongs to that function');
  assert.deepEqual(names(r.flows.map(f => f.root)), ["router.get('/pay')", 'added', 'calls.invite', 'long', 'Card'].concat(names(r.flows.map(f => f.root)).includes('price') ? ['price'] : []).sort(), 'one flow per changed action, none per caller');
  assert.ok(r.other.some(o => o.path === 'notes.zzz'), 'changes outside functions are listed');

  const uri = vscode.Uri.file(path.join(root, 'src/price.js'));
  const hover = async line => (await vscode.commands.executeCommand('vscode.executeHoverProvider', uri, new vscode.Position(line, 4))).flatMap(h => h.contents.map(c => c.value)).join('\n');
  assert.match(await hover(1), /command:flowlens\.explainHere/);
  assert.deepEqual(asked(), [], 'with automatic explanations off, nothing is sent without a click');
  await vscode.commands.executeCommand('flowlens.explainHere', uri.toString(), 1);
  const text = await hover(1);
  assert.match(text, /explains(&nbsp;| )2/);
  assert.doesNotMatch(text, /[^\\]\[x\]\(command:evil\)/, 'links from Claude are escaped');
  assert.match(await hover(2), /explains(&nbsp;| )3/);

  await api.message({ type: 'explain', id: by('long').id });
  assert.match((await vscode.commands.executeCommand('vscode.executeHoverProvider', vscode.Uri.file(path.join(root, 'src/long.js')), new vscode.Position(651, 6))).flatMap(h => h.contents.map(c => c.value)).join(), /explains(&nbsp;| )652/, 'a very long function is explained in parts');
  assert.equal(vscode.window.terminals.length, 0);

  // automatic: changed functions without a click, a helper once the cursor stops there, nothing twice
  assert.ok((await lens('src/new.js')).includes('$(sparkle) Explain this function'));
  assert.deepEqual(api.state().names, { flows: {}, labels: {} }, 'nothing is named without a click either');
  await setAuto(true);
  await until('flows named', () => api.state().names.flows[by('added').id]?.name.startsWith('Flow '));
  assert.ok(api.state().names.labels[by('price').id].startsWith('Label '));
  await until('summary above a changed function', async () => (await lens('src/new.js')).some(t => t.startsWith('$(sparkle) does it')));
  await until('all changes explained', async () => (await lens('src/handlers.js')).filter(t => t.startsWith('$(sparkle) does it')).length === 2);
  assert.ok(!asked().some(l => l.includes('checkout.js')), 'unchanged functions are not explained up front');
  const ed = await vscode.window.showTextDocument(vscode.Uri.file(path.join(root, 'src/checkout.js')), { viewColumn: vscode.ViewColumn.One });
  ed.selection = new vscode.Selection(2, 4, 2, 4);
  await until('helper explained', async () => (await lens('src/checkout.js')).some(t => t.startsWith('$(sparkle) does it')));
  await until('line notes of the helper', () => asked().some(l => l === 'lines src/checkout.js 2'));
  // a helper: what it calls is looked up when you open it, and named
  assert.ok(!by('untouched').loaded);
  await api.message({ type: 'more', id: by('checkout').id });
  assert.ok(by('checkout').loaded && names(by('checkout').callees).includes('price'));
  await api.message({ type: 'more', id: by('onTap').id });
  const added = Object.values(api.state().result.nodes).find(x => x.name === 'deepHelper');
  assert.ok(added && by('onTap').callees.includes(added.id), 'a function that no change touches is found on demand');
  await until('new helper named', () => api.state().names.labels[added.id]);
  const before = asked().filter(l => l.startsWith('names')).length;
  await api.start({ root, base: 'HEAD', label: 'Uncommitted changes' });
  await until('names again', () => Object.keys(api.state().names.flows).length > 3);
  assert.equal(asked().filter(l => l.startsWith('names')).length, before, 'the same change is not named twice');
  assert.equal(asked().filter(l => l.startsWith('summary src/long.js')).length, 1, 'a long function gets one summary, not one per part');
  assert.equal(new Set(asked()).size, asked().length, 'no request twice: ' + asked().join());
  assert.equal(vscode.workspace.getConfiguration('diffEditor').get('codeLens'), true);

  await api.message({ type: 'open', id: by('price').id });
  const old = vscode.workspace.textDocuments.find(x => x.uri.scheme === 'flowlens');
  assert.match(old.getText(), /n \* 2/);
  console.log('PASS all VS Code checks');
};
