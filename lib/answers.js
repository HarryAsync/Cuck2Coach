const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

/** Keeps answers, one file each. VS Code's own storage is one value for everything, and loses some when several are saved at once. */
function answers(dir) {
  const loaded = new Map(), file = key => path.join(dir, crypto.createHash('sha1').update(key).digest('hex') + '.json');
  let names;
  try { fs.mkdirSync(dir, { recursive: true }); names = new Set(fs.readdirSync(dir)); } catch { names = new Set(); }
  return {
    get(key) {
      if (!loaded.has(key) && names.has(path.basename(file(key)))) {
        try { loaded.set(key, JSON.parse(fs.readFileSync(file(key), 'utf8'))); } catch { names.delete(path.basename(file(key))); } // damaged: ask again
      }
      return loaded.get(key);
    },
    /** shortcut: answers are never deleted, add a limit when the folder gets large */
    set(key, value) {
      loaded.set(key, value);
      try { // through a second file, so that a crash or another window never leaves half an answer
        const tmp = `${file(key)}.${process.pid}`;
        fs.writeFileSync(tmp, JSON.stringify(value));
        fs.renameSync(tmp, file(key));
      } catch { /* disk full or read-only: it is kept for this session */ }
    },
  };
}

module.exports = { answers };
