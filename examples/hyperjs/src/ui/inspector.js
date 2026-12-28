const byId = id => document.getElementById(id);
const json = value => JSON.stringify(value, null, 2);
const results = new Map();
let selected = 0;
let busy = false;

async function load(path) {
  const response = await fetch(path, { cache: 'no-store' });
  if (!response.ok) throw new Error('Cannot load ' + path);
  return response.json();
}

function renderRecord({ fields, timestamp, message, level }) {
  const row = document.createElement('details');
  row.open = true;
  row.className = level;
  const summary = document.createElement('summary');
  const label = document.createElement('small');
  label.textContent = level.toUpperCase() + '  ·  ' + timestamp.slice(11, 23) + ' UTC';
  summary.append(label, message);
  const body = document.createElement('pre');
  body.textContent = json(fields);
  row.append(summary, body);
  return row;
}

async function request(scenario) {
  const start = performance.now();
  const response = await fetch(scenario.path, {
    method: scenario.method,
    headers: { ...(scenario.body && { 'content-type': 'application/json' }), ...scenario.headers },
    body: JSON.stringify(scenario.body?.type === 'client_log'
      ? { ...scenario.body, id: crypto.randomUUID(), clientTimestamp: new Date().toISOString() }
      : scenario.body),
    cache: 'no-store',
  });
  const text = await response.text();
  const duration = Math.round(performance.now() - start);
  const trace = response.headers.get('x-blyp-trace-id');
  if (!trace) throw new Error('No trace header on the response.');
  const records = await load('/demo/traces/' + encodeURIComponent(trace));
  return {
    trace, records, duration, status: response.status, headers: Object.fromEntries(response.headers),
    body: text ? json(JSON.parse(text)) : 'No response body',
    passed: response.status === scenario.status && records.length === scenario.count,
  };
}

async function init() {
  const cases = await load('/demo/scenarios');
  const buttons = cases.map((scenario, index) => {
    const group = scenario.path === '/inngest' ? 'Client logs' : scenario.status >= 400 ? 'Errors' : 'Requests';
    const nav = byId('scenarios');
    if (nav.dataset.group !== group) {
      nav.dataset.group = group;
      const heading = document.createElement('h3');
      heading.textContent = group;
      nav.append(heading);
    }
    byId('picker').add(new Option(scenario.name, index));
    const button = document.createElement('button');
    button.append(scenario.name, document.createElement('small'));
    button.onclick = () => {
      selected = index;
      render();
      if (!results.has(index) && !busy) run([index]);
    };
    nav.append(button);
    return button;
  });

  function render() {
    const scenario = cases[selected];
    const result = results.get(selected);
    const passed = [...results.values()].filter(item => item.passed).length;
    const failed = results.size - passed;
    byId('progress').textContent = passed + ' / ' + cases.length + ' passed' + (failed ? ' · ' + failed + ' failed' : '');
    byId('all').disabled = byId('run').disabled = busy;
    byId('all').textContent = busy ? 'Running…' : 'Run all ' + cases.length;
    buttons.forEach((button, index) => {
      const item = results.get(index);
      if (index === selected) button.setAttribute('aria-current', 'true');
      else button.removeAttribute('aria-current');
      const label = button.lastChild;
      label.textContent = item ? (item.passed ? '✓ ' : '✕ ') + (item.status ?? 'Err') : cases[index].status;
      label.dataset.ok = String(item?.passed);
      byId('picker').options[index].text = cases[index].name + '  ·  ' + label.textContent;
    });
    byId('picker').value = selected;
    byId('inspector').hidden = false;
    for (const key of ['note', 'method', 'path']) byId(key).textContent = scenario[key];
    byId('title').textContent = scenario.name;
    byId('error').hidden = !result?.error;
    byId('error').textContent = result?.error || '';
    byId('result').hidden = !result?.trace;
    if (!result?.trace) return;
    byId('verdict').dataset.ok = String(result.passed);
    byId('verdict').textContent = result.passed ? '✓ Passed' : 'Expected HTTP ' + scenario.status + ' and ' + scenario.count + ' records';
    byId('time').textContent = result.duration + ' ms';
    byId('trace').textContent = result.trace;
    byId('status').textContent = result.status;
    byId('status').classList.toggle('negative', result.status >= 400);
    byId('body').textContent = result.body;
    byId('headers').querySelector('pre').textContent = json(result.headers);
    byId('count').textContent = result.records.length;
    byId('events').replaceChildren(...result.records.map(renderRecord));
    if (!result.records.length) byId('events').textContent = 'No records for this trace.';
  }

  async function run(indices) {
    busy = true;
    for (const index of indices) results.delete(index);
    render();
    for (const index of indices) {
      try {
        results.set(index, await request(cases[index]));
      } catch (error) {
        results.set(index, { error: error.message });
      }
      render();
    }
    busy = false;
    render();
  }

  byId('picker').onchange = event => buttons[event.target.value].click();
  byId('run').onclick = () => run([selected]);
  byId('all').onclick = () => run(cases.map((_, i) => i));
  byId('copy').onclick = async () => {
    const trace = results.get(selected).trace;
    try {
      await navigator.clipboard.writeText(trace);
      byId('trace').textContent = 'Copied';
      setTimeout(() => {
        if (byId('trace').textContent === 'Copied') byId('trace').textContent = trace;
      }, 1200);
    } catch {
      window.getSelection().selectAllChildren(byId('trace'));
    }
  };
  await run([0]);
}

init().catch(error => { byId('progress').textContent = error.message; });
