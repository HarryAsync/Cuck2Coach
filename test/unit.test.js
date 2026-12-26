const test = require('node:test');
const assert = require('node:assert/strict');
const { parseDiff, assign } = require('../lib/diff');
const { env } = require('../lib/env');
const { flows, upstream } = require('../lib/graph');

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

test('flows: call order, tests last, cycles still shown', () => {
  const n = (id, changed, t) => [id, { id, changed: !!changed, test: !!t }];
  const nodes = new Map([n('t', 0, 1), n('main'), n('a', 1), n('b', 1), n('x', 1), n('y')]);
  const edges = [['t', 'a'], ['main', 'a'], ['a', 'b'], ['x', 'y'], ['y', 'x'], ['b', 'b']];
  const loop = new Map([n('p'), n('q'), n('c', 1), n('r')]);
  assert.deepEqual(flows(loop, [['p', 'q'], ['q', 'p'], ['q', 'c'], ['r', 'c']]).map(x => x.root).sort(), ['p', 'r'], 'a cycle that leads to a change is kept');
  const f = flows(nodes, edges);
  assert.deepEqual(f.map(x => x.root), ['main', 'x', 't']);
  assert.deepEqual(f[0].steps, [{ id: 'main', depth: 0 }, { id: 'a', depth: 1 }, { id: 'b', depth: 2 }]);
  assert.deepEqual([...upstream('b', edges)].sort(), ['a', 'main', 't']);
});

test('env: usual install folders are searched after the given PATH', () => {
  const old = process.env.PATH;
  process.env.PATH = '/usr/bin:/bin';
  try { assert.match(env().PATH, /^\/usr\/bin:\/bin:\/opt\/homebrew\/bin:/); } finally { process.env.PATH = old; }
});
