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

module.exports = { run, git, one, changedFiles, isSecret };
