const vscode = require('vscode');
const assert = require('node:assert/strict');

exports.run = async () => {
  const api = await vscode.extensions.getExtension('local.flowlens').activate();
  for (let i = 0; i < 60 && !api.state(); i++) await new Promise(r => setTimeout(r, 500));
  const s = api.state();
  assert.ok(s, 'the review starts by itself');
  assert.deepEqual([s.label, s.plan], ['PR #1', 'the plan']);
  assert.deepEqual(s.result.order.map(id => s.result.nodes[id].name).sort(), ["router.get('/pay')", 'added', 'calls.invite', 'long', 'price'].sort());
  await vscode.commands.executeCommand('flowlens.openDiff', 'src/price.js');
  const { original, modified } = vscode.window.tabGroups.activeTabGroup.activeTab.input;
  const text = async u => (await vscode.workspace.openTextDocument(u)).getText();
  assert.match(await text(original), /n \* 2/);
  assert.match(await text(modified), /n \* 3/);
  await api.message({ type: 'all' });
  console.log('PASS review copy checks');
};
