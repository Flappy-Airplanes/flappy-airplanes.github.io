/* Static (GitHub Pages) backend for the Flappy Airplanes UI.
 *
 * The local testbed talks to server.py through /api/*.  On a static host there is
 * no server, so this file intercepts those fetch() calls:
 *   - levels, config, policy list and the bundled baseline runs come from data/
 *   - submitted policies run in the visitor's browser with Pyodide (pyworker.js),
 *     using the exact same flappy/ Python package as the local evaluator.
 * Runs made by a visitor live only in that browser tab.
 */
(function () {
  const here = document.currentScript.src;
  const DATA = new URL('../data/', here).href;
  const PY = new URL('../py/', here).href;
  // revalidate data/code on every load so a redeploy shows up immediately (Pages caches for 10 min)
  const fresh = (u) => realFetch(u, { cache: 'no-cache' });
  const WORKER = new URL('pyworker.js', here).href;
  const realFetch = window.fetch.bind(window);

  const staticCache = new Map();   // run id -> parsed run
  const jobs = new Map();          // run id -> in-browser job
  const blobUrls = new Map();

  const json = (obj, status = 200) =>
    new Response(JSON.stringify(obj), { status, headers: { 'Content-Type': 'application/json' } });

  function parseJsonl(text) {
    const run = { meta: null, levels: [], summary: null, fatal: null };
    for (const line of text.split('\n')) {
      if (!line.trim()) continue;
      let o;
      try { o = JSON.parse(line); } catch (e) { continue; }
      if (o.type === 'meta') run.meta = o;
      else if (o.type === 'level') run.levels.push(o);
      else if (o.type === 'summary') run.summary = o;
      else if (o.type === 'fatal') run.fatal = o.error;
    }
    return run;
  }

  function stamp(name) {
    const d = new Date();
    const p = (n) => String(n).padStart(2, '0');
    const stem = name.replace(/\.py$/i, '').replace(/[^\w.-]/g, '_').slice(0, 60) || 'policy';
    let id = `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}_${stem}`;
    let k = 1;
    const base = id;
    while (jobs.has(id)) id = `${base}-${++k}`;
    return id;
  }

  function startJob(filename, code) {
    const id = stamp(filename);
    const job = { id, lines: [], meta: null, levels: [], summary: null, fatal: null,
                  status: 'running', log: '', worker: null };
    jobs.set(id, job);
    const w = new Worker(WORKER);
    job.worker = w;
    w.onmessage = (e) => {
      const m = e.data;
      if (m.type === 'line') {
        job.lines.push(m.line);
        const o = JSON.parse(m.line);
        if (o.type === 'meta') job.meta = o;
        else if (o.type === 'level') job.levels.push(o);
        else if (o.type === 'summary') { job.summary = o; job.status = 'done'; }
        else if (o.type === 'fatal') { job.fatal = o.error; job.status = 'failed'; }
      } else if (m.type === 'log') {
        job.log += m.text + '\n';
      } else if (m.type === 'end') {
        if (job.status === 'running') job.status = job.summary ? 'done' : 'failed';
        w.terminate();
      } else if (m.type === 'error') {
        job.fatal = job.fatal || m.error;
        job.status = 'failed';
        w.terminate();
      }
    };
    w.onerror = (e) => { job.fatal = job.fatal || String(e.message || e); job.status = 'failed'; };
    w.postMessage({ filename, code, py: PY, data: DATA });
    return id;
  }

  async function staticRuns() {
    if (!staticCache.has('__list__')) {
      const r = await fresh(DATA + 'runs.json');
      staticCache.set('__list__', r.ok ? await r.json() : []);
    }
    return staticCache.get('__list__');
  }

  async function handle(path, query, init) {
    const method = ((init && init.method) || 'GET').toUpperCase();
    if (method === 'GET') {
      if (path === '/api/levels') return fresh(DATA + 'levels.json');
      if (path === '/api/config') return fresh(DATA + 'config.json');
      if (path === '/api/policies') return fresh(DATA + 'policies.json');
      if (path === '/api/runs') {
        const mine = [...jobs.values()].map((j) => ({
          id: j.id, policy: (j.meta && j.meta.policy) || j.id, started: j.meta && j.meta.started,
          status: j.status, summary: j.summary,
        }));
        return json(mine.reverse().concat(await staticRuns()));
      }
      const m = path.match(/^\/api\/runs\/([^/]+)$/);
      if (m) {
        const id = decodeURIComponent(m[1]);
        const since = Number(query.get('since') || 0);
        const job = jobs.get(id);
        if (job) {
          return json({ id, status: job.status, meta: job.meta, summary: job.summary, fatal: job.fatal,
                        log: job.status === 'failed' ? job.log : '', count: job.levels.length,
                        since, levels: job.levels.slice(since) });
        }
        if (!staticCache.has(id)) {
          const r = await fresh(DATA + 'runs/' + encodeURIComponent(id) + '.jsonl');
          if (!r.ok) return json({ error: 'run not found' }, 404);
          staticCache.set(id, parseJsonl(await r.text()));
        }
        const run = staticCache.get(id);
        return json({ id, status: run.summary ? 'done' : 'incomplete', meta: run.meta, summary: run.summary,
                      fatal: run.fatal, log: '', count: run.levels.length, since, levels: run.levels.slice(since) });
      }
    } else if (method === 'POST') {
      if (path === '/api/submit') {
        const body = JSON.parse((init && init.body) || '{}');
        if (body.policy) {
          const name = String(body.policy).split('/').pop();
          const r = await fresh(PY + 'policies/' + encodeURIComponent(name));
          if (!r.ok) return json({ error: `policies/${name} not found` }, 404);
          return json({ id: startJob(name, await r.text()) });
        }
        if (typeof body.code !== 'string' || !body.code.trim()) return json({ error: 'empty file' }, 400);
        const filename = body.filename || 'submission.py';
        if (!/\.py$/i.test(filename)) return json({ error: 'please submit a .py file' }, 400);
        return json({ id: startJob(filename, body.code) });
      }
      const m = path.match(/^\/api\/runs\/([^/]+)\/stop$/);
      if (m) {
        const job = jobs.get(decodeURIComponent(m[1]));
        if (job && job.status === 'running') {
          job.worker.terminate();
          job.status = 'failed';
          job.fatal = job.fatal || 'stopped by user';
        }
        return json({ ok: true });
      }
    }
    return json({ error: 'unknown endpoint' }, 404);
  }

  window.fetch = function (input, init) {
    const url = new URL(typeof input === 'string' ? input : input.url, location.href);
    if (url.origin === location.origin && url.pathname.startsWith('/api/')) {
      return handle(url.pathname, url.searchParams, init).catch((e) => json({ error: String(e) }, 500));
    }
    return realFetch(input, init);
  };

  window.FA_RAW_URL = function (id) {
    const job = jobs.get(id);
    if (!job) return DATA + 'runs/' + encodeURIComponent(id) + '.jsonl';
    if (job.status === 'running') return '#';
    if (!blobUrls.has(id)) {
      blobUrls.set(id, URL.createObjectURL(new Blob([job.lines.join('\n') + '\n'], { type: 'application/x-ndjson' })));
    }
    return blobUrls.get(id);
  };
})();
