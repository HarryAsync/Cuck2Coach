const vscode = require('vscode');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

exports.run = async () => {
  const api = await vscode.extensions.getExtension('local.flowlens').activate();
  const root = vscode.workspace.workspaceFolders[0].uri.fsPath;
  await api.start({ root, base: 'HEAD', label: 'Uncommitted changes' });
  const r = api.state().result, all = Object.values(r.nodes), by = n => all.find(x => x.name === n), names = ids => ids.map(i => r.nodes[i].name).sort();
  fs.writeFileSync(process.env.FL_OUT, JSON.stringify({ type: 'state', label: 'Uncommitted changes', plan: '', files: api.state().files.length, ...r }));

  assert.deepEqual(names(r.order), ["router.get('/pay')", 'added', 'calls.invite', 'long', 'price'].sort());
  assert.equal(by('untouched').changed, false);
  assert.ok(names(by('price').callers).includes('checkout') && names(by('price').callers).includes('untouched'), names(by('price').callers).join());
  assert.ok(names(by('price').tests).includes('testCheckout'), 'a test two calls up is found');
  assert.ok(names(by('price').callers).includes('calls.invite') && !by('createAll'), 'the wrapped handler is the caller, not the function around it');
  assert.ok(names(by('calls.invite').callees).includes('price') && names(by("router.get('/pay')").callees).includes('price'));
  assert.deepEqual(by("router.get('/pay')").callers, []);
  assert.ok(names(by('price').callers).includes('outer'), 'a callback inside a named function belongs to that function');
  assert.ok(names(r.flows.map(f => f.root)).includes('checkout.test.js'));
  assert.ok(by('price').mentions.some(m => m.path === 'src/legacy.js'), 'a use the server cannot see is still listed');
  assert.ok(r.other.some(o => o.path === 'notes.zzz'), 'changes outside functions are listed');

  const uri = vscode.Uri.file(path.join(root, 'src/price.js'));
  const hover = async line => (await vscode.commands.executeCommand('vscode.executeHoverProvider', uri, new vscode.Position(line, 4))).flatMap(h => h.contents.map(c => c.value)).join('\n');
  assert.match(await hover(1), /command:flowlens\.explainHere/);
  await vscode.commands.executeCommand('flowlens.explainHere', uri.toString(), 1);
  const text = await hover(1);
  assert.match(text, /explains(&nbsp;| )2/);
  assert.doesNotMatch(text, /[^\\]\[x\]\(command:evil\)/, 'links from Claude are escaped');
  assert.match(await hover(2), /explains(&nbsp;| )3/);

  await api.message({ type: 'explain', id: by('long').id });
  assert.match((await vscode.commands.executeCommand('vscode.executeHoverProvider', vscode.Uri.file(path.join(root, 'src/long.js')), new vscode.Position(651, 6))).flatMap(h => h.contents.map(c => c.value)).join(), /explains(&nbsp;| )652/, 'a very long function is explained in parts');
  assert.ok(vscode.window.terminals.some(t => t.name === 'FlowLens'));
  assert.equal(require('../lib/terminal').clean('a\x1b]0;x\x07b'), 'a]0;xb');

  const { ask, planPrompt } = require('../lib/claude');
  assert.equal((await ask('plan', planPrompt('p', 'd'))).items.length, 1);
  const d = await require('../lib/git').diffText(root, 'HEAD');
  assert.ok(!d.text.includes('SECRET') && d.left.includes('.env') && d.text.includes('function added'));
  await api.message({ type: 'diff', id: by('price').id });
  const old = vscode.workspace.textDocuments.find(x => x.uri.scheme === 'flowlens');
  assert.match(old.getText(), /n \* 2/);
  console.log('PASS all VS Code checks');
};
