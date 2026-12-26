const { execFile } = require('node:child_process');
const { createHash } = require('node:crypto');
const fs = require('node:fs/promises');
const path = require('node:path');
const { parseDiff } = require('./diff');
const { env } = require('./env');
const { isSecret, isGenerated } = require('./safe');

function run(cmd, args, cwd) {
  return new Promise((ok, fail) => execFile(cmd, args, { cwd, env: env(), maxBuffer: 64 << 20 }, (e, out, err) => {
    if (!e) return ok(out);
    fail(new Error(e.code === 'ENOENT' ? `"${cmd}" is not installed or not on PATH` : `${cmd} ${args[0]}: ${(err || e.message).trim()}`));
  }));
}
const git = (cwd, ...args) => run('git', ['-c', 'core.quotepath=off', ...args], cwd);
const one = async (cwd, ...args) => (await git(cwd, ...args)).trim();

const DIFF = ['diff', '--no-ext-diff', '--no-textconv', '--no-color', '-M', '--src-prefix=a/', '--dst-prefix=b/'];

async function untracked(root) {
  const out = [];
  for (const p of (await git(root, 'ls-files', '--others', '--exclude-standard', '-z')).split('\0').filter(Boolean)) {
    const st = await fs.lstat(path.join(root, p));
    if (!st.isFile() || st.size > 1 << 20) { out.push({ path: p, text: null }); continue; }
    const text = await fs.readFile(path.join(root, p), 'utf8');
    out.push({ path: p, text: text.includes('\0') ? null : text });
  }
  return out;
}

/** Changed files from `base` to the files on disk, new untracked files included. */
async function changedFiles(root, base) {
  const files = parseDiff(await git(root, ...DIFF, '-U0', base, '--'));
  for (const u of await untracked(root)) {
    const n = u.text == null ? 0 : u.text.replace(/\n$/, '').split('\n').length;
    files.push({ path: u.path, oldPath: null, status: 'added', hunks: n ? [{ start: 1, end: n, added: n, removed: [] }] : [] });
  }
  return files;
}

/** Gives each text its share of `max`: short ones stay whole, only the longest are cut. */
function share(parts, max) {
  let left = max, n = parts.length;
  const size = new Map();
  for (const p of [...parts].sort((a, b) => a.text.length - b.text.length)) {
    const take = Math.min(p.text.length, Math.floor(left / n--));
    size.set(p, take);
    left -= take;
  }
  return parts.map(p => (size.get(p) < p.text.length ? { ...p, text: p.text.slice(0, size.get(p)) + '\n[the rest of this file is left out]\n', cut: true } : p));
}

/** The change as text for a prompt. `left`: secret files held back, `skipped`: generated files, `cut`: files that did not fit whole. */
async function diffText(root, base, max = 200000) {
  const files = await changedFiles(root, base), names = f => [f.oldPath, f.path].filter(Boolean);
  const left = files.filter(f => names(f).some(isSecret)).map(f => f.path);
  const skipped = files.filter(f => !left.includes(f.path) && isGenerated(f.path)).map(f => f.path);
  const keep = files.filter(f => !left.includes(f.path) && !skipped.includes(f.path)), fresh = new Map((await untracked(root)).map(u => [u.path, u.text]));
  const parts = [];
  for (const f of keep) {
    if (fresh.has(f.path)) { if (fresh.get(f.path) != null) parts.push({ path: f.path, text: `new file ${f.path}\n${fresh.get(f.path)}` }); continue; }
    parts.push({ path: f.path, text: await git(root, '--literal-pathspecs', ...DIFF, '-U3', base, '--', ...new Set(names(f))) });
  }
  const fit = share(parts, max);
  return { text: fit.map(p => p.text).join('\n'), cut: fit.filter(p => p.cut).map(p => p.path), left, skipped };
}

/** Changes when any line of the change does. */
async function fingerprint(root, base) {
  const text = await git(root, ...DIFF, '-U0', base, '--') + JSON.stringify(await untracked(root));
  return createHash('sha1').update(text).digest('hex');
}

/** Lines that contain `name` as a word, in tracked and new files. */
async function mentions(root, name) {
  if (!/^[\w$']+$/.test(name)) return [];
  const out = await git(root, 'grep', '--untracked', '-nwIFz', '-e', name).catch(() => ''); // exit code 1 means no match
  return out.split('\n').filter(Boolean).map(l => l.split('\0')).map(([path, line, text]) => ({ path, line: +line, text: text.trim().slice(0, 160) })).filter(m => !isSecret(m.path));
}

module.exports = { mentions, run, git, one, changedFiles, diffText, share, fingerprint };
