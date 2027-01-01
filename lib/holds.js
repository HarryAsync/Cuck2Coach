const NAME = String.raw`^\s*(?:(?:export|default|const|let|var|public|private|protected|static|readonly|override)\s+)*(?:[\w$#]+|"[^"]*"|'[^']*')\s*[?!]?\s*`;
const TYPED = new RegExp(NAME + String.raw`:([\s\S]*?[^=!<>])=(?![=>])\s*`), PLAIN = new RegExp(NAME + String.raw`(?:=(?![=>])|:)\s*`);
const count = (s, c) => s.split(c).length;

/** Servers list `const pay = async () => {}` as a variable. Tells from its text what a variable or property holds:
 *  'function' for a function itself, 'wrapped' for one handed to a plain call, as in `useCallback(() => {})`, else null.
 *  `const total = cart.map(i => i.price)` and `const user = useStore(s => s.user)` hold a value: the callback belongs to the code around it. */
function holds(text) {
  const t = TYPED.exec(text); // `name: Type = value`; for `name: value` with an = inside its parentheses, the = is not ours
  if (t && count(t[1], '(') === count(t[1], ')')) { const k = valueKind(text.slice(t[0].length)); if (k) return k; }
  const m = PLAIN.exec(text);
  return m && valueKind(text.slice(m[0].length));
}
function valueKind(value) {
  const s = value.replace(/^async\b\s*/, '');
  if (/^function\b|^[\w$]+\s*=>/.test(s)) return 'function';
  const generic = /^<[^()]*>\s*(?=\()/.exec(s), from = generic ? generic[0].length : 0;
  if (s[from] === '(') {
    let depth = 0, i = from;
    for (; i < s.length; i++) { if (s[i] === '(') depth++; else if (s[i] === ')' && !--depth) break; }
    return /^\s*(?::[^;]*?)?=>/.test(s.slice(i + 1)) ? 'function' : null;
  }
  const call = /^(?!await\b|new\b)(?:React\.)?([\w$]+)\s*(?:<[^()]*>)?\(/.exec(s)?.[1];
  return !call || /^(lazy|dynamic|loadable)$/.test(call) || (/^use[A-Z]/.test(call) && !/(Callback|Handler|Event)$/.test(call)) ? null : 'wrapped'; // a hook returns a value, unless it is made to return a function; lazy() only loads a file
}
module.exports = { holds };
