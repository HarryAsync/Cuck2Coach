/** What must not reach a prompt: secret files, secret values, and generated files that would crowd out the real change. */
const SECRET_FILE = new RegExp('(^|/)(' + [
  '\\.env[^/]*', '\\.(npmrc|netrc|pypirc|pgpass|git-credentials|htpasswd)', 'id_(rsa|dsa|ecdsa|ed25519)',
  '[^/]*\\.(pem|key|p12|pfx|jks|keystore|ppk|kdbx|tfvars|tfstate)',
  // only data files: secrets.js or credentials.ts is source code that has to be reviewed
  '[^/]*(credentials?|secrets?|service[-_]?account[^/]*|adminsdk[^/]*)\\.(json|ya?ml|toml|ini|properties|txt|xml|conf|cfg)',
  '\\.aws/(credentials|config)', '\\.docker/config\\.json', '\\.kube/config',
].join('|') + ')$', 'i');
const isSecret = p => SECRET_FILE.test(p);
const isTemplate = p => /\.(example|sample|template|dist)$/i.test(p);

const GENERATED = new RegExp('(^|/)(' + [
  'package-lock\\.json', 'npm-shrinkwrap\\.json', 'pnpm-lock\\.yaml', 'packages\\.lock\\.json', 'bun\\.lockb?', 'go\\.sum',
  '(yarn|cargo|poetry|uv|pipfile|composer|gemfile|podfile|pubspec|flake|mix|deno)\\.lock',
  '[^/]*\\.(min\\.(js|css)|map|snap)', '(node_modules|dist|\\.next|coverage)/.*',
].join('|') + ')$', 'i');
const isGenerated = p => GENERATED.test(p);

const TOKENS = [
  /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g, /\b[sr]k_(?:live|test)_[A-Za-z0-9]{10,}/g, /\bsk-[A-Za-z0-9_-]{20,}/g, /\bgh[pousr]_[A-Za-z0-9]{30,}/g,
  /\bgithub_pat_[A-Za-z0-9_]{30,}/g, /\bglpat-[A-Za-z0-9_-]{16,}/g, /\bxox[abprs]-[A-Za-z0-9-]{10,}/g, /\bAIza[A-Za-z0-9_-]{30,}/g, /\bnpm_[A-Za-z0-9]{30,}/g,
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g,
];
const KEY_BLOCK = /-----BEGIN [A-Z ]*PRIVATE KEY-----(?:(?!-----END)[\s\S]){0,5000}(?:-----END [A-Z ]*PRIVATE KEY-----)?/g;
const LOGIN_URL = /(\b[a-z][a-z0-9+.-]*:\/\/[^\s:/@'"`]*:)([^\s@/'"`]+)(@[^\s/'"`]*)/gi;
const NAMED = /([\w-]*(?:password|passwd|secret|token|api[_-]?key|private[_-]?key|access[_-]?key)[\w-]*["']?\s*[:=]\s*)(["'`])([^"'`\s]{8,})\2/gi;
const HIDDEN = '[hidden: looks like a secret]';

/** Replaces secret values; the number of lines stays the same. */
function redact(text) {
  let s = text.replace(KEY_BLOCK, m => HIDDEN + '\n'.repeat(m.split('\n').length - 1));
  for (const t of TOKENS) s = s.replace(t, HIDDEN);
  return s.replace(LOGIN_URL, (m, a, b, c) => (b.startsWith('$') ? m : a + HIDDEN + c)).replace(NAMED, (m, a, q, v) => (v.startsWith('${') || v.startsWith('[hidden') ? m : a + q + HIDDEN + q));
}

/** 'sure' for a known key format, 'maybe' for a value that only has a telling name, else null. */
function secretIn(line) {
  if (/-----BEGIN [A-Z ]*PRIVATE KEY-----/.test(line) || TOKENS.some(t => line.search(t) >= 0)) return 'sure';
  for (const [, , v, host] of line.matchAll(LOGIN_URL)) if (!v.startsWith('$') && !v.startsWith('{') && !/^@(localhost|127\.|(db|postgres)(:|$))/.test(host)) return 'maybe';
  for (const [, , , v] of line.matchAll(NAMED)) if (/\d/.test(v) && /[a-z]/i.test(v) && !/^(your|example|change|x{3}|<|test|\$\{|process\.)/i.test(v)) return 'maybe';
  return null;
}

module.exports = { isSecret, isTemplate, isGenerated, redact, secretIn };
