const test = require('node:test');
const assert = require('node:assert/strict');
const { parseDiff, assign } = require('../lib/diff');
const { holds } = require('../lib/holds');
const { env } = require('../lib/env');
const { journeys, upstream } = require('../lib/graph');
const { effectsIn, entryKind, registeredBy, registration } = require('../lib/effects');

test('diff: removed code that looks like a header, pure deletion, rename, delete', () => {
  const f = parseDiff(['diff --git a/a.sql b/a.sql', '--- a/a.sql', '+++ b/a.sql', '@@ -3 +3 @@', '--- a/note', '+++ b/other', '@@ -9,2 +8,0 @@', '-x', '-y',
    'diff --git a/old.js b/new.js', 'rename from old.js', 'rename to new.js', 'diff --git a/d b/d', 'deleted file mode 100644', '--- a/d', '+++ /dev/null', '@@ -1 +0,0 @@', '-z'].join('\n'));
  assert.deepEqual(f.map(x => [x.path, x.oldPath, x.status]), [['a.sql', 'a.sql', 'modified'], ['new.js', 'old.js', 'renamed'], ['d', 'd', 'deleted']]);
  assert.deepEqual(f[0].hunks, [{ start: 3, end: 3, added: 1, removed: ['-- a/note'] }, { start: 8, end: 8, added: 0, removed: ['x', 'y'] }]);
});

test('assign: innermost function wins, a hunk can touch two, the rest is reported', () => {
  const outer = { start: 1, end: 20 }, inner = { start: 5, end: 8 }, next = { start: 21, end: 30 };
  const span = { start: 20, end: 22 }, { hit, other } = assign([{ start: 6, end: 6 }, span, { start: 40, end: 40 }], [outer, inner, next]);
  assert.deepEqual([...hit.keys()], [inner, outer, next]);
  assert.deepEqual(other, [{ start: 40, end: 40 }]);
});

const graph = (list, calls) => [
  new Map(list.map(([id, o = {}]) => [id, { id, changed: false, test: false, effects: [], tests: [], entry: { kind: 'unknown' }, ...o }])),
  calls.map(([from, to, ...lines]) => ({ from, to, lines: lines.length ? lines : [1] }))];
const fx = (kind, line = 1) => ({ kind, line, text: kind });
const way = j => j.steps.map(s => s.id).join(' ');

test('journeys: from the start, through the change, to what a caller does with the result', () => {
  const [n, e] = graph([['route'], ['checkout'], ['log', { effects: [fx('delete')] }], ['discount', { changed: true }], ['order'], ['pay', { effects: [fx('payment', 9)] }], ['t', { test: true }]],
    [['route', 'checkout'], ['checkout', 'log', 2], ['checkout', 'discount', 3], ['checkout', 'order', 4], ['order', 'pay'], ['t', 'checkout']]);
  const [j, ...rest] = journeys(n, e);
  assert.equal(rest.length, 0, 'a test starts no journey');
  assert.equal(way(j), 'route checkout discount order pay');
  assert.equal(j.steps[3].back, 'checkout');
  assert.deepEqual(j.ends.map(x => [x.kind, x.back]), [['payment', 'checkout']], 'what ran before the change is not affected');
});

test('journeys: riskiest first, changes on one way are merged, cycles do not hang', () => {
  const [n, e] = graph([['a', { changed: true }], ['b', { changed: true, effects: [fx('write')] }], ['r', { changed: true, effects: [fx('read')] }], ['x', { changed: true }], ['y'], ['z', { changed: true, effects: [fx('payment')] }]],
    [['a', 'b'], ['x', 'y'], ['y', 'x'], ['b', 'b']]);
  const j = journeys(n, e);
  assert.deepEqual(j.map(way), ['z', 'a b', 'r', 'x']);
  assert.ok(j[1].why.includes('2 changed functions on the way') && j[1].why.includes('no test reaches the change'));
  assert.deepEqual([...upstream('b', e)], ['a']);
});

test('effects: databases, payments, requests and jobs are found, look-alikes are not', () => {
  const kind = l => effectsIn(l, 1)[0]?.kind;
  for (const [l, k] of [['await prisma.order.create({ data })', 'write'], ['await User.findById(id)', 'read'], ['db.collection("a").deleteOne(q)', 'delete'], ['cur.execute("DELETE FROM users WHERE id=1")', 'delete'],
    ['db.query("UPDATE users SET a = 1")', 'write'], ['await stripe.charges.create(x)', 'payment'], ['razorpay.orders.create(x)', 'payment'], ['await chargeCard(total)', 'payment'], ['await fetch("https://x.com/a")', 'api'],
    ['const r = await fetch("/api/pay", o)', 'own'], ['axios.post(url, b)', 'api'], ['requests.get(url)', 'api'], ['emailQueue.add(job)', 'queue'], ['fs.writeFileSync(p, t)', 'file'], ['User.objects.filter(a=1)', 'read'], ['await order.save()', 'write'], ['self.session.add(user)', 'write']]) assert.equal(kind(l), k, l);
  for (const l of ['cache.delete(key)', 'hash.update(x)', 'Object.create(null)', 'set.add(1)', 'await Promise.all(x)', '// await stripe.charges.create()', 'log("fetch(1)")', 'prefetch(x)', 'items.filter(Boolean)', 'el.remove()', 'ctx.save();', 'updateTotal(n)', 'const m = new Map()']) assert.equal(kind(l), undefined, l);
  assert.deepEqual(effectsIn('/* a\n db.insert(1)\n*/\ndb.insert(1)', 10).map(e => e.line), [13]);
});

test('entry: what starts a journey', () => {
  const k = (name, path, o) => entryKind({ name, path, ...o }).kind;
  assert.deepEqual([k("router.post('/pay')", 'a.js', { top: true }), k('POST', 'app/api/pay/route.ts'), k('Cart', 'src/Cart.tsx'), k('a.js', 'a.js', { top: true }), k('f', 'a.js')], ['route', 'route', 'screen', 'load', 'unknown']);
});

test('entry: a handler that is handed to a router, an event or a schedule', () => {
  assert.equal(registeredBy("router.post('/api/pay', requireLogin, pay)").label, 'Web request: POST /api/pay');
  assert.equal(registeredBy("bus.on('paid', send)").kind, 'event');
  assert.equal(registeredBy("cron.schedule('* * * * *', run)").kind, 'job');
  assert.equal(registeredBy('export { pay }'), null);
  assert.equal(registration(["r.get('/a', a)", "r.post('/b', b)"], 13).label, 'Web request: POST /b');
  assert.equal(registration(["r.post('/b',", '  login,', '  b)'], 2).text, "r.post('/b', login, b)");
  assert.equal(registration(["r.post('/b', b)", 'export { b }'], 9), null);
  const [n, e] = graph([['app'], ['h', { starts: true, changed: true }]], [['app', 'h']]);
  assert.deepEqual(journeys(n, e).map(way).sort(), ['app h', 'h']);
});

test('holds: functions kept in variables are functions, results of calls are not', () => {
  for (const [t, k] of [['pay = async (a: number) => { return a; }', 'function'], ['pay = a => a', 'function'], ['pay: Handler = async (req, res) => {}', 'function'], ['pay = (a = (1), b): Promise<{ x: 1 }> => a', 'function'], ['pay = <T,>(a: T) => a', 'function'], ['pay = function () {}', 'function'],
    ['export const pay = () => 1', 'function'], ['cb = useCallback(async () => {}, [])', 'wrapped'], ["invite: wrap('x', async () => {})", 'wrapped'], ['total = cart.map(i => i.price)', null], ['total = (a + b).map((x) => x)', null], ['rows = await load(() => 1)', null], ['n = 1', null], ['ok = a === (b) => 1', null]]) assert.equal(holds(t), k, t);
});

test('env: usual install folders are searched after the given PATH', () => {
  const old = process.env.PATH;
  process.env.PATH = '/usr/bin:/bin';
  try { assert.match(env().PATH, /^\/usr\/bin:\/bin:\/opt\/homebrew\/bin:/); } finally { process.env.PATH = old; }
});
