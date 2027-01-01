#!/bin/sh
# Runs test/vscode.test.js in a real VS Code with its own profile, a sample repo and a fake `claude`.
set -eu
here=$(cd "$(dirname "$0")/.." && pwd)
app=${VSCODE_BIN:-$(ls -d "/Applications/Visual Studio Code.app/Contents/MacOS/"* | head -1)}
tmp=$(cd "$(mktemp -d /tmp/flXXXX)" && pwd -P)
trap 'rm -rf "$tmp" 2>/dev/null || { sleep 2; rm -rf "$tmp"; }' EXIT # VS Code may still be writing
mkdir -p "$tmp/bin" "$tmp/ext" "$tmp/repo/src"
cat > "$tmp/bin/claude" <<'S'
#!/usr/bin/env node
const fs = require('fs'), log = process.env.FL_OUT + '.log';
let s = ''; process.stdin.on('data', d => s += d).on('end', () => {
  const lines = [...s.matchAll(/^(\d+): \s*\S/gm)].map(m => ({ line: +m[1], text: `explains ${m[1]} [x](command:evil)` }));
  const part = /^File (.+?)\.(?: |\n)[^]*?<code>\n(\d+):/.exec(s), notes = s.includes('Fill in `lines`');
  fs.appendFileSync(log, part ? `${notes ? 'lines' : 'summary'} ${part[1]} ${part[2]}\n` : `names ${require('crypto').createHash('sha1').update(s).digest('hex')}${s.includes('SECRET') ? ' LEAK' : ''}\n`);
  const all = (re, f) => [...s.matchAll(re)].map(m => f(+m[1]));
  console.log(JSON.stringify({ is_error: false, structured_output: !part ? { flows: all(/^Flow (\d+):/gm, i => ({ flow: i, name: `Flow ${i}`, does: 'd' })), steps: [...all(/^--- (\d+)\. /gm, i => ({ step: i, label: `Label ${i}` })), { step: 999, label: 'x' }] }
    : notes ? { lines } : { does: 'does it', change: 'c' } }));
});
S
chmod +x "$tmp/bin/claude"
cd "$tmp/repo"
git init -q -b main; git config user.email t@example.com; git config user.name t
printf '{"compilerOptions":{"checkJs":true,"jsx":"preserve","module":"esnext","moduleResolution":"bundler"},"include":["src"]}' > jsconfig.json
printf 'function price(n) {\n  return n * 2;\n}\nfunction untouched() {\n  return price(1);\n}\nexport { price, untouched };\n' > src/price.js
printf "import { price } from './price';\nfunction checkout(cart) {\n  return cart.map(i => price(i));\n}\nexport { checkout };\n" > src/checkout.js
printf "import { checkout } from './checkout';\nfunction testCheckout() {\n  checkout([1]);\n}\ntestCheckout();\n" > src/checkout.test.js
cat > src/card.jsx <<'J'
import { price } from './price';
const useStore = f => f({ a: 1 });
const useCallback = f => f;
function deepHelper() { return 1; }
export const Card = () => {
  const a = useStore(c => c.a);
  const onTap = useCallback(async () => {
    deepHelper();
    price(2);
  });
  return [a, onTap, { onClick: () => 1 }];
};
J
cat > src/handlers.js <<'J'
import { price } from './price';
const wrap = (name, f) => f;
const router = { get(path, f) {} };
export function createAll() {
  return {
    calls: {
      invite: wrap('calls.invite', async () => {
        const a = 1;
        return price(a);
      }),
      other: wrap('calls.other', async () => 2),
    },
  };
}
export function outer() {
  return wrap('in a transaction', () => {
    return price(3);
  });
}
router.get('/pay', () => {
  price(5);
});
J
node -e 'console.log("export function long() {\n" + Array.from({length: 700}, (_, i) => "  let v" + i + " = 0;").join("\n") + "\n}")' > src/long.js
git add .; git commit -qm one
sed -i '' 's/const a = 1;/const a = 7;/; s/price(5)/price(6)/' src/handlers.js
sed -i '' 's/c => c.a/c => c.a + 1/; s/onClick: () => 1/onClick: () => 2/' src/card.jsx
sed -i '' 's/let v10 = 0/let v10 = 1/; s/let v650 = 0/let v650 = 1/' src/long.js
printf 'function price(n) {\n  if (n < 0) throw new Error("negative");\n  return n * 3;\n}\nfunction untouched() {\n  return price(1);\n}\nexport { price, untouched };\n' > src/price.js
printf 'function added() {\n  return 1;\n}\n' > src/new.js; echo SECRET > .env; echo note > notes.zzz
touch "$tmp/result.json.log"
open=$tmp/repo test=$here/test/vscode.test.js
if [ "${1:-}" = copy ]; then # the window that a pushed branch or a PR opens
  git add src; git commit -qm two
  open=$tmp/u/User/globalStorage/local.flowlens/copies/repo-x test=$here/test/copy.test.js
  mkdir -p "$(dirname "$open")"; git worktree add -q --detach "$open" HEAD
  printf '{"from":"%s","base":"%s","label":"PR #1"}' "$tmp/repo" "$(git rev-parse HEAD~1)" > "$open.json"
fi
# VSCODE_CLI stops VS Code from rebuilding PATH, which would find the real claude
VSCODE_CLI=1 PATH="$tmp/bin:$PATH" FL_OUT="$tmp/result.json" "$app" "$open" --user-data-dir="$tmp/u" --extensions-dir="$tmp/ext" --disable-workspace-trust \
  --skip-welcome --skip-release-notes --disable-updates --extensionDevelopmentPath="$here" --extensionTestsPath="$test" > "$tmp/log" 2>&1 || { cat "$tmp/log" | tail -40; exit 1; }
grep -E 'PASS|FAIL' "$tmp/log" || { tail -40 "$tmp/log"; exit 1; }
[ -z "${KEEP:-}" ] || cp "$tmp/result.json" "$KEEP"
