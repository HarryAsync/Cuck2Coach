const { execFile } = require('node:child_process');
const fs = require('node:fs/promises');
const path = require('node:path');
const { parseDiff } = require('./diff');
const { env } = require('./env');

function run(cmd, args, cwd) {
  return new Promise((ok, fail) => execFile(cmd, args, { cwd, env: env(), maxBuffer: 64 << 20 }, (e, out, err) => {
    if (!e) return ok(out);
    fail(new Error(e.code === 'ENOENT' ? `"${cmd}" is not installed or not on PATH` : `${cmd} ${args[0]}: ${(err || e.message).trim()}`));
  }));
}
const git = (cwd, ...args) => run('git', ['-c', 'core.quotepath=off', ...args], cwd);
const one = async (cwd, ...args) => (await git(cwd, ...args)).trim();

const DIFF = ['diff', '--no-ext-diff', '--no-textconv', '--no-color', '-M', '--src-prefix=a/', '--dst-prefix=b/'];
// Never put into a prompt.
const isSecret = p => /(^|\/)(\.env[^/]*|id_(rsa|ed25519)|[^/]*\.(pem|key|p12|pfx))$/i.test(p);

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

/** The change as text for a prompt; `cut` is true when it did not fit, `left` lists files held back. */
async function diffText(root, base, max = 200000) {
  const files = await changedFiles(root, base);
  const left = files.map(f => f.path).filter(isSecret);
  const keep = files.filter(f => !isSecret(f.path) && !(f.oldPath && isSecret(f.oldPath)));
  const paths = keep.flatMap(f => (f.oldPath && f.oldPath !== f.path ? [f.oldPath, f.path] : [f.path]));
  let text = paths.length ? await git(root, '--literal-pathspecs', ...DIFF, '-U3', base, '--', ...paths) : '';
  for (const u of await untracked(root)) if (u.text != null && !isSecret(u.path)) text += `\nnew file ${u.path}\n${u.text}`;
  return { text: text.slice(0, max), cut: text.length > max, left };
}

/** Lines that contain `name` as a word, in tracked and new files. */
async function mentions(root, name) {
  if (!/^[\w$']+$/.test(name)) return [];
  const out = await git(root, 'grep', '--untracked', '-nwIFz', '-e', name).catch(() => ''); // exit code 1 means no match
  return out.split('\n').filter(Boolean).map(l => l.split('\0')).map(([path, line, text]) => ({ path, line: +line, text: text.trim().slice(0, 160) })).filter(m => !isSecret(m.path));
}

module.exports = { mentions, run, git, one, changedFiles, diffText, isSecret };
