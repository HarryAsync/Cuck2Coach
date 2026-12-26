/** Where code leaves the program or changes something that lasts. Found by pattern, so it can miss a library it does not know. */
const KINDS = {
  payment: { risk: 6, label: 'Moves money' },
  delete: { risk: 5, label: 'Deletes stored data' },
  write: { risk: 4, label: 'Changes stored data' },
  queue: { risk: 3, label: 'Sends a job or event', breaks: true },
  message: { risk: 3, label: 'Sends a message to someone' },
  own: { risk: 3, label: 'Calls your own backend', breaks: true },
  api: { risk: 3, label: 'Calls another service' },
  file: { risk: 2, label: 'Changes files' },
  read: { risk: 1, label: 'Reads stored data' },
};

// A capital name alone could be any class, so it counts as a model only when it is awaited: await User.create()
const DB = String.raw`(?:(?:\bawait\s+(?!Promise\b)[A-Z]\w*|\b(?:db|database|prisma|knex|supabase|mongoose|sequelize|drizzle|firestore|redis|dynamo\w*|conn|connection|pool|trx|tx|session|cursor|em|objects|collection|\w*(?:[Rr]epo|[Rr]epository|[Mm]odel|[Cc]ollection|DB|Db|Dao|DAO))\b)(?:\([^()]*\))?(?:\??\.\w+(?:\([^()]*\))?)*?\??\.)`;
const RULES = [ // [kind, pattern, true when it is only the name of a function]
  ['payment', /\b(stripe|razorpay|paypal|braintree|adyen|juspay|hyperswitch|cashfree|payu|paddle|squareClient)\w*(\([^()]*\))?\??\.\w/i],
  ['payment', /\b(charge|refund|capture)(Card|Payment|Customer|Order)\w*\s*\(/i, true],
  ['delete', new RegExp(DB + String.raw`(delete\w*|destroy|remove\w*|truncate|drop\w*|findOneAnd(Delete|Remove)|del)\s*\(`)],
  ['write', new RegExp(DB + String.raw`(insert\w*|update\w*|upsert\w*|create|createMany|bulk\w*|save\w*|persist|replaceOne|findOneAnd(Update|Replace)|findByIdAnd\w+|commit|set|hset|add|add_all)\s*\(`)],
  ['write', /\bawait\s+[\w$.]+\.save\s*\(|\b(?!ctx\b|context\b|canvas\b)\w+\.save\(\)\s*;?\s*$/],
  ['queue', /\b\w*(queue|producer|publisher|pubsub|eventbus|kafka|sqs|sns|rabbit\w*|channel)\w*\??\.(add|send\w*|publish\w*|produce|enqueue|push|emit)\s*\(|\.(apply_async|delay)\s*\(/i],
  ['queue', /\b(enqueue|publishEvent|sendToQueue)\w*\s*\(/i, true],
  ['message', /\b(sendgrid|sgMail|twilio|resend|nodemailer|mailer|transporter|postmark|mailgun|fcm)\w*\??\.\w/i],
  ['message', /\bsend_?(mail|email|sms|push|notification|whatsapp)\w*\s*\(/i, true],
  ['api', /(^|[^\w.$])fetch\s*\(|\b(axios|got|ky|superagent|httpx|requests|urllib\d?|reqwest|HttpClient|httpClient|restTemplate)\b\s*(\(|\??\.(get|post|put|patch|delete|request|send|urlopen)\w*\s*\()|\bhttps?\.(get|request|Get|Post|NewRequest|Do)\s*\(/],
  ['file', /\bfs\w*\.(promises\.)?(write\w*|append\w*|unlink\w*|rm\w*|rename\w*|truncate\w*|createWriteStream)\s*\(|\bos\.(remove|unlink|rename|rmdir|Remove\w*|WriteFile|Rename)\s*\(|\bshutil\.\w+\s*\(/],
  ['read', new RegExp(DB + String.raw`(find\w*|select\w*|query\w*|get|get_or_404|aggregate|count\w*|first\w*|filter|all|scan|hget\w*)\s*\(`)],
];
const SQL = [
  ['delete', /\b(DELETE\s+FROM|TRUNCATE\s+(TABLE\s+)?\w|DROP\s+(TABLE|COLUMN|DATABASE))\b/],
  ['write', /\b(INSERT\s+(IGNORE\s+)?INTO|UPDATE\s+[\w."\x60\[\]]+\s+SET|MERGE\s+INTO|ALTER\s+TABLE)\b/i],
  ['read', /\bSELECT\b.+\bFROM\b/],
];

/** [{kind, line, text}] for the code of one function whose first line has number `start`. One effect for each line, the riskiest. */
function effectsIn(code, start) {
  const out = [];
  let block = false;
  code.split('\n').forEach((raw, i) => {
    let l = raw;
    if (block) { const e = l.indexOf('*/'); if (e < 0) return; l = l.slice(e + 2); block = false; }
    l = l.replace(/\/\*.*?\*\//g, '');
    if (/^\s*(\/\/|#(?!\[)|\*)/.test(l)) return;
    if (/^\s*\/\*/.test(l)) { block = true; return; }
    l = l.replace(/(^|\s)\/\/.*$/, '');
    const calls = l.replace(/(["'`])(?:\\.|(?!\1).)*\1/g, '""');
    const found = RULES.filter(([, re]) => re.test(calls));
    const hits = [...found, ...SQL.filter(([, re]) => re.test(l))].map(([k]) => k);
    if (!hits.length) return;
    let kind = hits.sort((a, b) => KINDS[b].risk - KINDS[a].risk)[0];
    // a path without a host is served by this project itself, or by one next to it
    if (kind === 'api' && /\(\s*(["'`])\/(?!\/)/.test(l)) kind = 'own';
    // `guess`: told by a telling function name only
    out.push({ kind, line: start + i, text: raw.trim().slice(0, 160), ...(found.every(r => r[2]) && found.length ? { guess: true } : {}) });
  });
  return out;
}

/** What starts the code when nobody in the project calls it: {kind, label}. */
function entryKind(n, head = '') {
  if (/\.(get|post|put|patch|delete|all|route|use)\((["'`])/i.test(n.name) || /@\w*\.?(get|post|put|patch|delete|route|api_view|(Get|Post|Put|Patch|Delete|Request)Mapping)\b/i.test(head)
    || /(^|\/)(pages\/api\/|api\/.*route\.[jt]sx?$|app\/.*\/route\.[jt]sx?$|routes?\/|controllers?\/)/.test(n.path)) return { kind: 'route', label: 'Web request' };
  if (/\b(cron|schedule|every|interval)\b/i.test(n.name)) return { kind: 'job', label: 'Scheduled job' };
  if (/\.(tsx|jsx|vue|svelte)$/.test(n.path)) return { kind: 'screen', label: 'Screen' };
  if (/\.(on|once|addEventListener|subscribe|consume|process)\((["'`])/.test(n.name)) return { kind: 'event', label: 'Event' };
  if (n.top) return { kind: 'load', label: 'Runs when the file loads' };
  return { kind: 'unknown', label: 'Start: no caller was found' };
}

/** The line outside any function where a handler is handed over, as in `router.post('/pay', requireLogin, pay)`: {kind, label, text}, or null. */
function registeredBy(line) {
  const m = /\.(get|post|put|patch|delete|all|route|use|on|once|addEventListener|subscribe|consume|process|schedule)\(\s*(["'`])([^"'`]*)\2/i.exec(line);
  if (!m) return null;
  const how = m[1].toLowerCase(), text = line.trim().slice(0, 300);
  if (how === 'schedule') return { kind: 'job', label: `Scheduled job: ${m[3]}`, text };
  if (/^(on|once|addeventlistener|subscribe|consume|process)$/.test(how)) return { kind: 'event', label: `Event: ${m[3]}`, text };
  return { kind: 'route', label: `Web request: ${/^(all|route|use)$/.test(how) ? '' : how.toUpperCase() + ' '}${m[3]}`, text };
}

/** The same for a handler at `column` of the last line, when the call may have begun some lines before. */
function registration(lines, column) {
  for (let k = lines.length - 1; k >= 0; k--) {
    const by = registeredBy(lines[k]);
    if (!by) continue;
    const upTo = [...lines.slice(k, -1), lines.at(-1).slice(0, column)].join('\n').replace(/(["'`])(?:\\.|(?!\1).)*\1/g, '');
    // still inside its parentheses: the handler is one of the arguments
    return upTo.split('(').length > upTo.split(')').length ? { ...by, text: lines.slice(k).map(l => l.trim()).join(' ').slice(0, 300) } : null;
  }
  return null;
}

module.exports = { registeredBy, registration, KINDS, effectsIn, entryKind };
