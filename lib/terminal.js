const vscode = require('vscode');

let write = null, term = null;
// Escape codes in code or in an answer must not control the terminal.
const clean = s => s.replace(/\t/g, '  ').replace(/[\x00-\x09\x0b-\x1f\x7f-\x9f]/g, '');
const bold = s => `\x1b[1m${clean(s)}\x1b[0m`, dim = s => `\x1b[2m${clean(s)}\x1b[0m`, cyan = s => `\x1b[36m${clean(s)}\x1b[0m`;

function print(...lines) {
  if (!term) {
    const out = new vscode.EventEmitter(), early = [];
    let open = false;
    write = s => (open ? out.fire(s) : early.push(s));
    term = vscode.window.createTerminal({ name: 'FlowLens', iconPath: new vscode.ThemeIcon('sparkle'), pty: {
      onDidWrite: out.event,
      open() { open = true; early.forEach(s => out.fire(s)); },
      close() { term = null; },
    } });
  }
  term.show(true);
  write(lines.join('\n').replace(/\n/g, '\r\n') + '\r\n');
}

/** parts: [{start, text, ai}] */
function printAnswer(name, path, parts) {
  const out = ['', bold(`${name}  (${path})`)];
  for (const { start, text, ai } of parts) {
    const code = text.split('\n');
    out.push('', clean(ai.does));
    if (ai.change) out.push('', bold('What changed'), clean(ai.change));
    out.push('', bold('Check'), clean(ai.check), '', bold('Line by line'));
    code.forEach((l, i) => { if (ai.lines[i]) out.push(`${dim(String(start + i).padStart(6))}  ${cyan(l)}`, `        ${clean(ai.lines[i])}`); });
  }
  print(...out);
}

module.exports = { print, printAnswer, clean };
