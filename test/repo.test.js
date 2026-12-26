const test = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { changedFiles, diffText, share, fingerprint } = require('../lib/git');
const { deletedFunctions } = require('../lib/deleted');
const { isSecret, isGenerated, redact, secretIn } = require('../lib/safe');
const { assign } = require('../lib/diff');

/** A repo with `before` committed and `after` on disk; null deletes a file. */
function repo(t, before, after) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fl-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const git = (...a) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...a], { cwd: root });
  const put = files => { for (const [p, text] of Object.entries(files)) { const f = path.join(root, p); if (text == null) fs.unlinkSync(f); else { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, text); } } };
  git('init', '-q'); put(before); git('add', '-f', '.'); git('commit', '-qm', 'one'); put(after);
  return root;
}
const deleted = async root => deletedFunctions(root, 'HEAD', await changedFiles(root, 'HEAD'));
const fakeKey = 'sk' + '_live_' + 'a1b2c3d4e5f6g7h8';

test('secrets: files that hold them are held back, source code about them is not', () => {
  for (const p of ['.env', '.env.local', '.npmrc', 'a/credentials.json', 'serviceAccountKey.json', 'config/secrets.yml', 'x.pem', 'prod.tfvars', '.aws/credentials']) assert.ok(isSecret(p), p);
  for (const p of ['src/secrets.js', 'credentials.ts', 'src/env.js', 'keyboard.js', 'package.json']) assert.ok(!isSecret(p), p);
});

test('secrets: values in code are hidden and found, line count is kept', () => {
  const src = `const a = "${fakeKey}";\nconst dbPassword = 'hunter2hunter2';\nconst url = "postgres://bob:s3cretpw@db.example.com/x";\n-----BEGIN PRIVATE KEY-----\nabc\ndef\n-----END PRIVATE KEY-----\nconst ok = process.env.API_KEY;`;
  const out = redact(src);
  for (const v of [fakeKey, 'hunter2hunter2', 's3cretpw', 'abc']) assert.ok(!out.includes(v), v);
  assert.ok(out.includes('process.env.API_KEY'));
  assert.equal(out.split('\n').length, src.split('\n').length);
  assert.deepEqual(src.split('\n').map(secretIn), ['sure', 'maybe', 'maybe', 'sure', null, null, null, null]);
  assert.equal(secretIn('password: "your_password1"'), null);
  assert.equal(secretIn('label: "Enter your password"'), null);
});

test('diff text: a huge lockfile cannot crowd out the real change', async t => {
  const big = Array.from({ length: 6000 }, (_, i) => `"node_modules/pkg${i}": {"version":"1.0.${i}"},`).join('\n');
  const root = repo(t, { 'package-lock.json': '{}\n', 'src/app.js': 'let a = 1;\n', '.npmrc': 'x\n', 'big.js': '\n' },
    { 'package-lock.json': big, 'src/app.js': 'let a = 2; // REAL\n', 'src/new.js': 'NEWFILE\n', '.npmrc': 'TOPSECRET\n', 'big.js': big });
  const d = await diffText(root, 'HEAD', 50000);
  assert.ok(d.text.includes('REAL') && d.text.includes('NEWFILE') && !d.text.includes('TOPSECRET'));
  assert.deepEqual([d.left, d.skipped, d.cut], [['.npmrc'], ['package-lock.json'], ['big.js']]);
  assert.ok(isGenerated('web/yarn.lock') && !isGenerated('src/lock.js'));
  assert.equal(share([{ text: 'aaaa' }, { text: 'b' }], 100).some(p => p.cut), false);
});

test('fingerprint: changes with a tracked or a new file', async t => {
  const root = repo(t, { 'a.js': '1\n' }, { 'a.js': '2\n' });
  const one = await fingerprint(root, 'HEAD');
  assert.equal(await fingerprint(root, 'HEAD'), one);
  fs.writeFileSync(path.join(root, 'b.js'), 'x');
  assert.notEqual(await fingerprint(root, 'HEAD'), one);
});

test('a function removed right after another does not mark its neighbour as changed', () => {
  const a = { start: 1, end: 3 }, c = { start: 4, end: 6 };
  assert.equal(assign([{ start: 3, end: 3, added: 0 }], [a, c]).hit.size, 0);
  assert.equal(assign([{ start: 0, end: 0, added: 0 }], [a, c]).hit.size, 0);
  assert.deepEqual([...assign([{ start: 2, end: 2, added: 0 }], [a, c]).hit.keys()], [a]);
});

test('deleted: a function that is still used is found, in the same file and in others', async t => {
  const root = repo(t, {
    'src/pay.js': 'export function charge(n) {\n  return n;\n}\nexport function total() {\n  return charge(1);\n}\nfunction hidden() {\n  return 1;\n}\n',
    'src/cart.js': "import { charge } from './pay';\n// charge is great\nexport const buy = () => charge(2);\n",
    'src/other.js': 'function hidden() {}\nhidden();\nlog("charge");\n', 'README.md': 'charge it\n',
  }, { 'src/pay.js': 'export function total() {\n  return charge(1);\n}\n' });
  const d = await deleted(root);
  assert.deepEqual(d.map(x => x.name), ['charge']);
  assert.deepEqual(d[0].uses.map(u => [u.path, u.line, u.sure]), [['src/cart.js', 1, true], ['src/cart.js', 3, true], ['src/pay.js', 2, true]]);
});

test('deleted: renamed, whole file gone, other languages; moved or unused functions are not reported', async t => {
  const root = repo(t, {
    'a.py': 'def fetch_user(id):\n    return id\n\ndef unused():\n    pass\n', 'b.py': 'from a import fetch_user\nfetch_user(1)\n',
    'lib/old.js': 'const gone = (a) => a;\nmodule.exports = {\n  gone,\n};\n', 'main.js': "const { gone } = require('./lib/old');\ngone(1);\n",
    'from.js': 'export function moved() {\n}\n', 'use.js': 'moved();\n',
  }, { 'a.py': 'def load_user(id):\n    return id\n', 'lib/old.js': null, 'from.js': '\n', 'to.js': 'export function moved() {\n}\n' });
  const d = await deleted(root);
  assert.deepEqual(d.map(x => [x.name, x.uses.every(u => u.sure)]).sort(), [['fetch_user', true], ['gone', true]]);
});

/* the conclusion */
const rv = require('../lib/review');

test('local problems: a deleted function in use says stop, a loose match and test keys do not', async t => {
  const root = repo(t, { 'pay.js': 'export function charge() {\n}\n', 'cart.js': "import { charge } from './pay';\ncharge();\n" },
    { 'pay.js': '\n', 'a.js': `const k = "${fakeKey}";\n`, 'test/a.js': "const password = 'abcdef123456';\n", '.env': 'X=1\n', '.env.example': 'X=\n' });
  const files = await changedFiles(root, 'HEAD'), p = await rv.localProblems(root, files, await deletedFunctions(root, 'HEAD', files));
  assert.deepEqual(p.map(x => [x.check, x.level, x.file, x.line]), [['breaking', 'stop', 'cart.js', 1], ['security', 'check', '.env', 1], ['security', 'stop', 'a.js', 1]]);
  assert.ok(!JSON.stringify(p).includes(fakeKey));
  const text = rv.fixPrompt(p[0], 'a -> b');
  assert.ok(text.includes('cart.js, line 1') && text.includes('- cart.js:2') && text.includes('a -> b'));
});

test('settle: places that do not exist cannot say stop, a missing check is unsure', () => {
  const at = (o) => ({ check: 'edge', level: 'stop', title: 't', why: 'w', fix: 'f', file: 'a.js', line: 5, journey: 1, ...o });
  const r = rv.settle({ problems: [at(), at(), at({ file: '../../etc/passwd', title: 'x' })], checks: [{ check: 'security', result: 'clear', note: 'n' }, { check: 'data', result: 'problems', note: '' }], unchecked: ['u'] }, [{ path: 'a.js', start: 1, end: 9 }], [{ id: 'J' }]);
  assert.deepEqual(r.problems.map(p => [p.level, p.ok, p.journey]), [['stop', true, 'J'], ['check', false, 'J']]);
  assert.deepEqual(Object.values(r.checks).map(c => c.result), ['clear', 'unsure', 'problems', 'unsure']);
  assert.equal(rv.verdict(r.problems, r).level, 'stop');
  assert.equal(rv.verdict([], r).level, 'check');
  assert.equal(rv.verdict([], null).level, 'none');
});

test('numberDiff: numbers are those of the new version', () => {
  assert.equal(rv.numberDiff('diff --git a/a b/a\nnew file mode 1\n@@ -1,2 +4,2 @@ x\n same\n-old\n+new\nnew file b.js\nfirst'),
    'diff --git a/a b/a\nnew file mode 1\n@@ -1,2 +4,2 @@ x\n4:  same\n-old\n5: +new\nnew file b.js\n1: first');
});

test('fix prompt: control and direction characters are removed', () => {
  assert.doesNotMatch(rv.fixPrompt({ title: 'a\x1b[2J\u202eb', why: '', fix: '', file: '', line: 0 }), /[\x1b\u202e]/);
});
