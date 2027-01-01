/** Runs jobs, `size` at a time, and never the same key twice. An urgent job goes first and may use `extra` more places,
 *  so that what you look at does not wait for work in the background. */
function queue(size, extra) {
  const jobs = new Map(); // key -> {run, urgent, running, done}
  let waiting = [], running = 0; // waiting: keys, next one first
  const next = () => {
    while (waiting.length && running < size + (jobs.get(waiting[0]).urgent ? extra : 0)) {
      const key = waiting.shift(), j = jobs.get(key);
      j.running = true;
      running++;
      const end = f => v => { running--; jobs.delete(key); f(v); next(); };
      j.run().then(end(j.ok), end(j.fail));
    }
  };
  return {
    has: key => jobs.has(key),
    add(key, run, urgent) {
      let j = jobs.get(key);
      if (!j) {
        jobs.set(key, j = { run });
        j.done = new Promise((ok, fail) => Object.assign(j, { ok, fail }));
        waiting.push(key);
      }
      if (urgent && !j.running) { j.urgent = true; waiting = [key, ...waiting.filter(k => k !== key)]; }
      next();
      return j.done;
    },
    /** Drops background jobs that did not start. */
    clear() {
      const drop = waiting.filter(k => !jobs.get(k).urgent);
      waiting = waiting.filter(k => jobs.get(k).urgent);
      for (const k of drop) { const j = jobs.get(k); jobs.delete(k); j.fail(Object.assign(new Error('stopped'), { dropped: true })); }
    },
  };
}

module.exports = { queue };
