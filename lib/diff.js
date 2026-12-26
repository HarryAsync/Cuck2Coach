/** Parses `git diff -U0`. Hunk lines are counted, so code that looks like a diff header is safe. */
function parseDiff(text) {
  const files = [];
  let f = null, h = null, minus = 0, plus = 0;
  for (const l of text.split('\n')) {
    if (minus > 0 && l[0] === '-') { h.removed.push(l.slice(1)); minus--; continue; }
    if (plus > 0 && l[0] === '+') { plus--; continue; }
    let m;
    if ((m = /^diff --git a\/(.*) b\/(.*)$/.exec(l))) files.push(f = { path: m[2], oldPath: m[1], status: 'modified', hunks: [] });
    else if (!f) continue;
    else if (l.startsWith('new file')) { f.status = 'added'; f.oldPath = null; }
    else if (l.startsWith('deleted file')) f.status = 'deleted';
    else if (l.startsWith('rename from ')) { f.status = 'renamed'; f.oldPath = l.slice(12); }
    else if (l.startsWith('rename to ')) f.path = l.slice(10);
    else if (l.startsWith('+++ b/')) f.path = l.slice(6).replace(/\t$/, '');
    else if ((m = /^@@ -\d+(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(l))) {
      minus = +(m[1] ?? 1); plus = +(m[3] ?? 1);
      const s = +m[2]; // when nothing was added, git gives the line before the gap, which is 0 at the top of a file
      f.hunks.push(h = { start: s, end: s + Math.max(plus, 1) - 1, added: plus, removed: [] });
    }
  }
  return files;
}

/** Innermost of `fns` ({start,end}, lines from 1) that holds the line. */
function innermost(fns, line) {
  let best = null;
  for (const f of fns) if (f.start <= line && line <= f.end && (!best || f.end - f.start <= best.end - best.start)) best = f;
  return best;
}

/** Gives each hunk to the functions it touches; what is in no function goes to `other`. */
function assign(hunks, fns) {
  const hit = new Map(), other = [];
  for (const h of hunks) {
    const found = new Set();
    // lines were only removed: the function is changed if the gap is inside it, not if the gap is right after it
    if (h.added === 0) {
      const f = innermost(fns.filter(x => x.start <= h.start && h.start < x.end), h.start);
      if (f) found.add(f);
    } else for (let n = h.start; n <= h.end; n++) {
      const f = innermost(fns, n);
      if (f) found.add(f);
    }
    if (!found.size) other.push(h);
    for (const f of found) hit.set(f, [...(hit.get(f) || []), h]);
  }
  return { hit, other };
}

module.exports = { parseDiff, innermost, assign };
