/* Runs a submitted policy through the 200 levels inside the browser (Pyodide).
 * Uses the same flappy/ package as the local evaluator and streams the same
 * JSONL records back to the page, one message per line. */
importScripts('https://cdn.jsdelivr.net/pyodide/v0.26.4/full/pyodide.js');

const ROOT = '/home/pyodide/proj';

onmessage = async (e) => {
  const { filename, code, py, data } = e.data;
  try {
    const pyodide = await loadPyodide({
      stdout: (t) => postMessage({ type: 'log', text: t }),
      stderr: (t) => postMessage({ type: 'log', text: t }),
    });
    const manifest = await (await fetch(py + 'manifest.json', { cache: 'no-cache' })).json();
    for (const rel of manifest) {
      const text = await (await fetch(py + rel, { cache: 'no-cache' })).text();
      const path = `${ROOT}/${rel}`;
      pyodide.FS.mkdirTree(path.slice(0, path.lastIndexOf('/')));
      pyodide.FS.writeFile(path, text);
    }
    const levels = await (await fetch(data + 'levels.json', { cache: 'no-cache' })).json();
    pyodide.FS.mkdirTree(`${ROOT}/levels`);
    for (const c of levels) {
      pyodide.FS.writeFile(`${ROOT}/levels/level_${String(c.level).padStart(3, '0')}.json`, JSON.stringify(c));
    }
    const safe = filename.replace(/[^\w.-]/g, '_');
    pyodide.FS.mkdirTree(`${ROOT}/submissions`);
    pyodide.FS.writeFile(`${ROOT}/submissions/${safe}`, code);
    try { await pyodide.loadPackagesFromImports(code); } catch (err) { /* unknown import: reported on load */ }

    pyodide.globals.set('emit', (line) => postMessage({ type: 'line', line }));
    pyodide.globals.set('POLICY_PATH', `${ROOT}/submissions/${safe}`);
    pyodide.globals.set('POLICY_NAME', filename);
    await pyodide.runPythonAsync(`
import asyncio, json, sys, time, traceback
from datetime import datetime
sys.path.insert(0, "${ROOT}")
sys.path.insert(0, "${ROOT}/policies")
from flappy.config import DEFAULT_CONFIG
from flappy.course import NUM_LEVELS, load_levels
from flappy.evaluate import load_policy, run_level, summarize

ids = list(range(1, NUM_LEVELS + 1))
emit(json.dumps({"type": "meta", "policy": POLICY_NAME, "path": POLICY_NAME,
                 "started": datetime.now().isoformat(timespec="seconds"),
                 "levels": ids, "config": DEFAULT_CONFIG.to_dict(), "runtime": "pyodide"}))
t0 = time.perf_counter()
try:
    policy = load_policy(POLICY_PATH)
except Exception as e:
    emit(json.dumps({"type": "fatal", "error": "".join(traceback.format_exception(type(e), e, e.__traceback__))}))
else:
    results = []
    for course in load_levels(ids):
        res = run_level(policy, course, DEFAULT_CONFIG, 120.0)
        results.append(res)
        emit(json.dumps(res, separators=(",", ":")))
        await asyncio.sleep(0)
    emit(json.dumps(summarize(results, time.perf_counter() - t0)))
`);
    postMessage({ type: 'end' });
  } catch (err) {
    postMessage({ type: 'error', error: String(err && err.message ? err.message : err) });
  }
};
