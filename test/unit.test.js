const test = require('node:test');
const assert = require('node:assert/strict');
const { parseDiff, assign, withoutDetails } = require('../lib/diff');
const { env } = require('../lib/env');
const { holds } = require('../lib/holds');
const { flows, mainSteps, upstream } = require('../lib/graph');
const { queue } = require('../lib/queue');
const { answers } = require('../lib/answers');
const fs = require('node:fs');
const path = require('node:path');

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

const n = (id, changed, t) => [id, { id, changed: !!changed, test: !!t }];
const ids = f => f.steps.map(s => s.id);

test('flows: one per changed action, however many places start it', () => {
  const nodes = new Map([n('profile'), n('sheet'), n('banner'), n('initiate', 1), n('decline', 1), n('log', 1), n('api'), n('t', 0, 1)]);
  const f = flows(nodes, [['profile', 'initiate'], ['sheet', 'initiate'], ['banner', 'decline'], ['t', 'decline'], ['initiate', 'api'], ['initiate', 'log'], ['decline', 'log']]);
  assert.deepEqual(f.map(x => x.root), ['initiate', 'decline'], 'a changed helper of both does not join them or get its own flow');
  assert.deepEqual(f[0].starts.sort(), ['profile', 'sheet']);
  assert.deepEqual(f[1].starts.sort(), ['banner', 't']);
  assert.deepEqual(f[0].steps.slice(2), [{ id: 'initiate', depth: 1, up: false }, { id: 'api', depth: 2, up: false }, { id: 'log', depth: 2, up: false }]);
});

test('flows: cycles and unchanged steps in between lose no change; tests are no actions', () => {
  const nodes = new Map([n('t', 1, 1), n('a', 1), n('mid'), n('b', 1), n('x', 1), n('y', 1), n('z', 1), n('alone', 1, 1), n('p'), n('q'), n('c', 1)]);
  const edges = [['t', 'a'], ['a', 'mid'], ['mid', 'b'], ['b', 'b'], ['x', 'y'], ['y', 'x'], ['y', 'z'], ['p', 'q'], ['q', 'p'], ['q', 'c']];
  const f = flows(nodes, edges);
  assert.deepEqual(f.map(x => x.root).sort(), ['a', 'c', 'x']);
  assert.deepEqual(ids(f.find(x => x.root === 'a')), ['t', 'a', 'mid', 'b']);
  assert.deepEqual(f.find(x => x.root === 'c').starts.sort(), ['p', 'q'], 'callers in a cycle still count as starts');
  assert.deepEqual([...upstream('b', edges)].sort(), ['a', 'mid', 't']);
});

test('flows: a changed door to many actions does not swallow them', () => {
  const at = (id, path, c) => [id, { id, path, changed: !!c, test: false }];
  const list = [at('listen', 'app', 1), at('routes', 'routes')], edges = [['listen', 'routes'], ['listen', 'config']];
  for (const a of ['initiate', 'decline', 'end', 'join']) { list.push(at(a, 'calls', 1), at(a + 'Save', 'calls', 1)); edges.push(['routes', a], [a, a + 'Save'], [a + 'Save', a]); }
  const nodes = new Map([...list, at('config', 'app', 1)]), f = flows(nodes, edges);
  assert.deepEqual(f.map(x => x.root).sort(), ['decline', 'end', 'initiate', 'join', 'listen']);
  for (const x of nodes.values()) if (x.changed) assert.equal(f.filter(y => y.steps.some(s => s.id === x.id && !s.up)).length, 1, x.id);
  assert.deepEqual(mainSteps(f.find(x => x.root === 'listen'), nodes).map(r => r.ids), [['listen'], ['config']]);
  assert.deepEqual(mainSteps(f.find(x => x.root === 'initiate'), nodes).map(r => r.ids), [['listen'], ['routes'], ['initiate'], ['initiateSave']]);
  for (const x of nodes.values()) x.path = 'one';
  const [one, ...rest] = flows(nodes, edges);
  assert.equal(rest.length, 0, 'one file, such as a class, is not cut into pieces');
  assert.deepEqual(mainSteps(one, nodes).map(r => r.ids[0]), ['listen', 'initiate', 'initiateSave', 'decline', 'end', 'join', 'config', 'declineSave'].sort((a, b) => ids(one).indexOf(a) - ids(one).indexOf(b)), 'at most 8 changes, the nearest ones');
});

test('withoutDetails: handlers inside a new component are part of it, in an old one they are not', () => {
  const card = { start: 1, end: 20 }, tap = { start: 5, end: 8 }, old = { start: 30, end: 50 }, close = { start: 35, end: 37 };
  const all = { start: 1, end: 20, added: 20 }, some = { start: 35, end: 37, added: 3 };
  assert.deepEqual(withoutDetails(new Map([[card, [all]], [tap, [all]], [old, [some]], [close, [some]]])).map(([f]) => f), [card, old, close]);
});

test('main steps: starts and what lies between are folded, every change has its own row, tests have none', () => {
  const nodes = new Map([n('profile'), n('sheet'), n('hook'), n('initiate', 1), n('mid'), n('deep', 1), n('api'), n('t', 0, 1), n('t2', 1, 1)]);
  const [f] = flows(nodes, [['profile', 'hook'], ['sheet', 'hook'], ['hook', 'initiate'], ['initiate', 'mid'], ['mid', 'deep'], ['initiate', 'api'], ['t', 'initiate'], ['t2', 'initiate']]);
  const rows = mainSteps(f, nodes);
  assert.deepEqual(rows.map(r => r.kind), ['start', 'between', 'step', 'step']);
  assert.deepEqual(rows[0].ids.sort(), ['profile', 'sheet']);
  assert.deepEqual(rows.slice(1).map(r => r.ids), [['hook'], ['initiate'], ['deep']]);
});

test('holds: functions kept in variables are functions, results of calls and hooks are not', () => {
  for (const [t, k] of [['pay = async (a: number) => { return a; }', 'function'], ['pay = a => a', 'function'], ['pay: Handler = async (req, res) => {}', 'function'], ['pay = (a = (1), b): Promise<{ x: 1 }> => a', 'function'], ['pay = <T,>(a: T) => a', 'function'], ['pay = function () {}', 'function'],
    ['export const pay = () => 1', 'function'], ['Card = memo(() => null)', 'wrapped'], ['cb = useCallback(async () => {}, [])', 'wrapped'], ['cb = React.useCallback(() => {}, [])', 'wrapped'], ["invite: wrap('x', async () => {})", 'wrapped'],
    ['pauseStartedAt = useRecordingStore(context => context.pauseStartedAt)', null], ['groups = useMemo(() => { return 1; }, [])', null], ['total = cart.map(i => i.price)', null], ['total = (a + b).map((x) => x)', null], ['rows = await load(() => 1)', null], ['n = 1', null], ['ok = a === (b) => 1', null]]) assert.equal(holds(t), k, t);
});

test('env: usual install folders are searched after the given PATH', () => {
  const old = process.env.PATH;
  process.env.PATH = '/usr/bin:/bin';
  try { assert.match(env().PATH, /^\/usr\/bin:\/bin:\/opt\/homebrew\/bin:/); } finally { process.env.PATH = old; }
});

test('queue: limit, no job twice, urgent first in an extra place, clear drops only what waits in the background', async () => {
  const q = queue(1, 1), ran = [], end = {};
  const job = k => () => { ran.push(k); return new Promise((ok, fail) => { end[k] = { ok, fail }; }); };
  const a = q.add('a', job('a')), b = q.add('b', job('b')), c = q.add('c', job('c'));
  assert.equal(q.add('a', job('a')), a);
  assert.deepEqual(ran, ['a']);
  q.add('c', job('c'), true);
  assert.deepEqual(ran, ['a', 'c'], 'c overtakes b and does not wait for a');
  const d = q.add('d', job('d'), true);
  q.clear();
  await assert.rejects(b, e => e.dropped);
  end.a.fail(new Error('x')); await assert.rejects(a, /x/);
  end.c.ok(3); assert.equal(await c, 3);
  assert.deepEqual(ran, ['a', 'c', 'd'], 'urgent work survives clear, and a failure does not block the queue');
  end.d.ok(); await d;
  assert.equal(q.has('a') || q.has('b') || q.has('d'), false);
});

test('answers: many at once are all kept for the next session, a damaged one is asked again', t => {
  const dir = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'fl-'));
  t.after(() => fs.rmSync(dir, { recursive: true }));
  const a = answers(dir);
  for (let i = 0; i < 50; i++) a.set('k' + i, { i });
  const b = answers(dir);
  for (let i = 0; i < 50; i++) assert.deepEqual(b.get('k' + i), { i });
  assert.equal(b.get('other'), undefined);
  for (const f of fs.readdirSync(dir)) fs.writeFileSync(path.join(dir, f), '{');
  assert.equal(answers(dir).get('k1'), undefined);
});
