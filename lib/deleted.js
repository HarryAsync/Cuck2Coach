const fs = require('node:fs/promises');
const path = require('node:path');
const { git, mentions } = require('./git');

const NOT_NAMES = /^(if|for|while|switch|catch|return|function|else|do|try|with|constructor|super|new|await|main|__\w+__)$/;
const DEFS = [
  ['function', /^(\s*)(?:export\s+)?(?:default\s+)?(?:async\s+)?function\s*\*?\s*([\w$]+)/],
  ['function', /^(\s*)(?:export\s+)?(?:const|let|var)\s+([\w$]+)\s*(?::[^=]+)?=\s*(?:async\s*)?(?:function\b|\([^)]*\)\s*(?::[^=]+)?=>|\([^)]*$|[\w$]+\s*=>)/],
  ['function', /^(\s*)(?:export\s+)?(?:default\s+)?(?:abstract\s+)?class\s+([\w$]+)/],
  ['function', /^(\s*)(?:async\s+)?def\s+(?:self\.)?(\w+)/],
  ['function', /^(\s*)func\s+(\w+)/],
  ['method', /^(\s*)func\s+\([^)]*\)\s*(\w+)/],
  ['function', /^(\s*)(?:pub(?:\([^)]*\))?\s+)?(?:(?:async|unsafe|const)\s+)*fn\s+(\w+)/],
  ['function', /^(\s*)(?:(?:public|private|internal|override|suspend|inline|open)\s+)*fun\s+(?:[\w<>]+\.)?(\w+)/],
  ['method', /^(\s*)(?:(?:public|private|protected|static|final|abstract|async|override|virtual)\s+)+[\w<>[\],.? ]*?([\w$]+)\s*\([^;]*$/],
  ['method', /^(\s+)(?:async\s+)?([\w$]+)\s*\([^)]*\)\s*(?::[^{]+)?\{\s*$/],
];
const JS = /\.[cm]?[jt]sx?$/;
const NOT_CODE = /\.(md|mdx|txt|rst|json|ya?ml|toml|lock|csv|svg|html?|s?css|less|log|snap|map)$/i;

/** The function a line defines, as {name, kind, local, line}, or null. */
function definedOn(line) {
  for (const [kind, re] of DEFS) {
    const m = re.exec(line);
    if (m && !NOT_NAMES.test(m[2])) return { name: m[2], line, kind: kind === 'function' && m[1] && /\b(def|fun|fn)\b/.test(line) ? 'method' : kind, local: !!m[1] && kind === 'function' };
  }
  return null;
}
const definedIn = lines => lines.map(definedOn).filter(Boolean);
/** A line without its comments and strings, so that a name in prose is not taken for a use. */
const bare = l => l.replace(/(["'`])(?:\\.|(?!\1).)*\1/g, '""').replace(/(^|\s)(\/\/|#(?!\[)|\*|\/\*|<!--).*$/, '');
const has = (text, name) => new RegExp(`(^|[^\\w$])${name.replace(/\$/g, '\\$')}($|[^\\w$])`).test(text);

const exportedIn = (src, d) => /^\s*export\b/.test(d.line) || new RegExp(`(export\\s*(default\\s*)?\\{[^}]*|export\\s+default\\s+|module\\.exports\\s*=\\s*(\\{[^}]*)?|exports\\.)\\b${d.name.replace(/\$/g, '\\$')}(?![\\w$])`).test(src);

/** Functions the change removed whose name is still used: [{name, path, kind, uses: [{path, line, text, sure}]}].
 *  Found by name, in any language and without a language server. A function moved to another changed file is not listed. */
async function deletedFunctions(root, base, files) {
  const read = p => fs.readFile(path.join(root, p), 'utf8').catch(() => '');
  const now = new Map();
  const text = async p => { if (!now.has(p)) now.set(p, await read(p)); return now.get(p); };
  const added = new Set();
  for (const f of files) if (f.status !== 'deleted') {
    const lines = (await text(f.path)).split('\n');
    for (const h of f.hunks) if (h.added) for (const d of definedIn(lines.slice(h.start - 1, h.end))) added.add(d.name);
  }
  const out = [];
  for (const f of files) {
    if (!f.oldPath || NOT_CODE.test(f.oldPath)) continue;
    const here = new Set(f.status === 'deleted' ? [] : definedIn((await text(f.path)).split('\n')).map(d => d.name));
    const gone = new Map(definedIn(f.hunks.flatMap(h => h.removed)).filter(d => !here.has(d.name) && !added.has(d.name)).map(d => [d.name, d]));
    if (!gone.size) continue;
    const src = await git(root, 'show', `${base}:${f.oldPath}`), stem = path.basename(f.oldPath).replace(/\.\w+$/, ''), folder = path.basename(path.dirname(f.oldPath));
    for (const d of gone.values()) {
      const far = d.kind === 'method' || (!d.local && (!JS.test(f.oldPath) || exportedIn(src, d)));
      const found = (await mentions(root, d.name)).filter(m => !NOT_CODE.test(m.path) && has(bare(m.text), d.name) && (far || m.path === f.path));
      if (found.length > 100) continue; // a name this common tells nothing
      const uses = [];
      for (const m of found) {
        const t = await text(m.path);
        if (m.path !== f.path && definedIn(t.split('\n')).some(x => x.name === d.name)) continue; // has its own
        uses.push({ ...m, sure: d.kind === 'function' && (m.path === f.path || has(t, stem === 'index' ? folder : stem) || path.dirname(m.path) === path.dirname(f.oldPath) && /\.go$/.test(m.path)) });
      }
      if (uses.length) out.push({ name: d.name, path: f.oldPath, kind: d.kind, uses: uses.sort((a, b) => b.sure - a.sure).slice(0, 30), count: uses.length });
    }
  }
  return out;
}

module.exports = { deletedFunctions, definedOn, NOT_CODE };
