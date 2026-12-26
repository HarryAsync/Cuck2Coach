const os = require('node:os');
const path = require('node:path');

/** VS Code opened from the Dock may not have the terminal's PATH, so add the usual install folders. */
const env = () => ({ ...process.env, PATH: [process.env.PATH, '/opt/homebrew/bin', '/usr/local/bin', path.join(os.homedir(), '.local/bin')].filter(Boolean).join(path.delimiter) });

module.exports = { env };
