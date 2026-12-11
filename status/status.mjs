#!/usr/bin/env node
// External status page for Concept Services.
// Runs outside our servers (GitHub Actions), checks public endpoints with read-only GET
// requests, keeps 90 days of history in <data>/history.json and renders a static page.
//
//   node status/status.mjs --data <dir> --out <dir> [--no-check]
//
// No dependencies; Node 20+. Only status, timing and a short reason are stored, never
// response bodies.

import { mkdir, readFile, writeFile, copyFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const arg = (name, fallback) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : fallback;
};
const dataDir = path.resolve(arg('--data', path.join(here, '.data')));
const outDir = path.resolve(arg('--out', path.join(here, '.site')));
const runChecks = !args.includes('--no-check');

const config = JSON.parse(await readFile(path.join(here, 'config.json'), 'utf8'));
const manual = existsSync(path.join(here, 'incidents.json'))
  ? JSON.parse(await readFile(path.join(here, 'incidents.json'), 'utf8')).notes ?? []
  : [];
const components = config.groups.flatMap((g) => g.components);
const DAY = 86400000;

// ---------- checks ----------

async function probe(check) {
  const started = Date.now();
  try {
    const res = await fetch(check.url, {
      method: 'GET',
      redirect: 'follow',
      signal: AbortSignal.timeout(config.timeoutMs),
      headers: { 'user-agent': 'ConceptServices-StatusPage/1.0', accept: '*/*' },
    });
    const text = await res.text();
    const ms = Date.now() - started;
    if (!res.ok) return { ok: false, ms, detail: `HTTP ${res.status}` };
    if (check.expect === 'html') {
      const type = res.headers.get('content-type') ?? '';
      return type.includes('html') ? { ok: true, ms } : { ok: false, ms, detail: 'Unexpected content' };
    }
    let body;
    try {
      body = JSON.parse(text);
    } catch {
      return { ok: false, ms, detail: 'Invalid response' };
    }
    if (check.expect === 'json-ready') return body.ready === true ? { ok: true, ms } : { ok: false, ms, detail: 'Not ready' };
    return body.ok === true ? { ok: true, ms } : { ok: false, ms, detail: 'Unhealthy' };
  } catch (err) {
    const ms = Date.now() - started;
    const timeout = err?.name === 'TimeoutError' || err?.name === 'AbortError';
    return { ok: false, ms, detail: timeout ? 'Timeout' : 'Connection failed' };
  }
}

async function probeWithRetry(check) {
  const first = await probe(check);
  if (first.ok) return first;
  await new Promise((r) => setTimeout(r, 3000));
  return probe(check);
}

async function checkComponent(component) {
  const primary = component.checks.filter((c) => !c.fallback);
  const fallback = component.checks.filter((c) => c.fallback);
  const results = await Promise.all(primary.map(probeWithRetry));
  const ms = Math.max(...results.map((r) => r.ms));
  const failed = results.find((r) => !r.ok);
  if (!failed) {
    return ms > config.slowMs ? { status: 'degraded', ms, detail: 'Slow response' } : { status: 'up', ms };
  }
  if (fallback.length) {
    const fb = await Promise.all(fallback.map(probeWithRetry));
    if (fb.every((r) => r.ok)) return { status: 'degraded', ms, detail: failed.detail };
  }
  return { status: 'down', ms, detail: failed.detail };
}

// ---------- history ----------

function emptyHistory() {
  return { version: 1, updatedAt: null, components: {}, raw: [], incidents: [] };
}

function record(history, id, result, at) {
  const iso = at.toISOString();
  const day = iso.slice(0, 10);
  const comp = (history.components[id] ??= { days: {} });
  const d = (comp.days[day] ??= { up: 0, degraded: 0, down: 0 });
  d[result.status] += 1;
  Object.assign(comp, { lastStatus: result.status, lastCheckedAt: iso, lastMs: result.ms, lastDetail: result.detail ?? null });
  history.raw.push({ t: iso, id, s: result.status, ms: result.ms });

  const open = history.incidents.find((i) => i.component === id && !i.end);
  if (result.status !== 'up') {
    if (open) {
      if (result.status === 'down') open.worst = 'down';
      open.lastSeen = iso;
      open.detail = result.detail ?? open.detail;
    } else {
      history.incidents.push({ id: `${id}-${iso}`, component: id, start: iso, end: null, worst: result.status, lastSeen: iso, detail: result.detail ?? null });
    }
  } else if (open) {
    open.end = iso;
  }
}

function prune(history, now) {
  const dayCutoff = new Date(now - config.retentionDays * DAY).toISOString().slice(0, 10);
  for (const comp of Object.values(history.components)) {
    for (const day of Object.keys(comp.days)) if (day < dayCutoff) delete comp.days[day];
  }
  const rawCutoff = new Date(now - config.rawRetentionHours * 3600000).toISOString();
  history.raw = history.raw.filter((r) => r.t >= rawCutoff);
  const incCutoff = new Date(now - config.retentionDays * DAY).toISOString();
  history.incidents = history.incidents.filter((i) => !i.end || i.end >= incCutoff);
  // Components removed from config stop being shown but their incidents age out naturally.
}

// ---------- page ----------

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const LABEL = { up: 'Operational', degraded: 'Degraded', down: 'Outage', unknown: 'No data' };

function dayStats(d) {
  if (!d) return null;
  const total = d.up + d.degraded + d.down;
  return { ...d, total, uptime: total ? (d.up + d.degraded) / total : null };
}

function dayClass(s) {
  if (!s || !s.total) return 'none';
  if (s.down / s.total > 0.05) return 'down';
  if (s.down > 0) return 'partial';
  if (s.degraded > 0) return 'degraded';
  return 'up';
}

function fmtDuration(ms) {
  const m = Math.max(1, Math.round(ms / 60000));
  if (m < 60) return `${m} min`;
  const h = Math.floor(m / 60);
  if (h < 48) return `${h} h ${m % 60} min`;
  return `${Math.floor(h / 24)} days ${h % 24} h`;
}

const fmtTime = (iso) => new Date(iso).toISOString().replace('T', ' ').slice(0, 16) + ' UTC';

function render(history, now) {
  const days = [];
  for (let i = config.retentionDays - 1; i >= 0; i--) days.push(new Date(now - i * DAY).toISOString().slice(0, 10));
  const nameOf = Object.fromEntries(components.map((c) => [c.id, c.name]));

  const prodIds = config.groups[0].components.map((c) => c.id);
  const prodStatuses = prodIds.map((id) => history.components[id]?.lastStatus ?? 'unknown');
  const activeNotes = manual.filter((n) => !n.end && n.status !== 'resolved');
  let banner = { cls: 'up', text: 'All systems operational' };
  if (prodStatuses.includes('down')) {
    banner = prodStatuses.every((s) => s === 'down') ? { cls: 'down', text: 'Major outage' } : { cls: 'down', text: 'Partial outage' };
  } else if (prodStatuses.includes('degraded')) banner = { cls: 'degraded', text: 'Degraded performance' };
  else if (prodStatuses.includes('unknown')) banner = { cls: 'none', text: 'Status unknown' };

  const groupsHtml = config.groups
    .map((g) => {
      const rows = g.components
        .map((c) => {
          const h = history.components[c.id] ?? { days: {} };
          const stats = days.map((d) => dayStats(h.days[d]));
          let up = 0;
          let total = 0;
          for (const s of stats) if (s) { up += s.up + s.degraded; total += s.total; }
          const pct = total ? ((up / total) * 100).toFixed(2) + '%' : '-';
          const bars = stats
            .map((s, i) => {
              const tip = s
                ? `${days[i]}: ${(s.uptime * 100).toFixed(2)}% uptime` + (s.down ? `, ~${s.down * 5} min outage` : '') + (s.degraded ? `, ~${s.degraded * 5} min degraded` : '')
                : `${days[i]}: no data`;
              return `<span class="bar ${dayClass(s)}" data-tip="${esc(tip)}" tabindex="0" aria-label="${esc(tip)}"></span>`;
            })
            .join('');
          const st = h.lastStatus ?? 'unknown';
          return `<div class="comp">
  <div class="comp-head"><div><strong>${esc(c.name)}</strong> <span class="muted">${esc(c.description ?? '')}</span></div>
  <span class="pill ${st === 'unknown' ? 'none' : st}">${LABEL[st]}${h.lastDetail && st !== 'up' ? ' &middot; ' + esc(h.lastDetail) : ''}</span></div>
  <div class="bars">${bars}</div>
  <div class="legend"><span>${config.retentionDays} days ago</span><span>${pct} uptime</span><span>Today</span></div>
</div>`;
        })
        .join('\n');
      return `<section class="group"><h2>${esc(g.name)}</h2>${g.note ? `<p class="muted">${esc(g.note)}</p>` : ''}${rows}</section>`;
    })
    .join('\n');

  const auto = history.incidents
    .filter((i) => nameOf[i.component])
    .map((i) => ({
      start: i.start,
      html: `<strong>${esc(nameOf[i.component])}</strong> &middot; ${i.worst === 'down' ? 'Outage' : 'Degraded performance'}${i.detail ? ` <span class="muted">(${esc(i.detail)})</span>` : ''}
<div class="muted">${fmtTime(i.start)} &ndash; ${i.end ? `${fmtTime(i.end)} &middot; ${fmtDuration(Date.parse(i.end) - Date.parse(i.start))}` : '<b class="ongoing">ongoing</b>'}</div>`,
    }));
  const notes = manual.map((n) => ({
    start: n.start,
    html: `<strong>${esc(n.title)}</strong> &middot; <span class="tag">${esc(n.status ?? 'update')}</span>${n.components?.length ? ` <span class="muted">${esc(n.components.map((id) => nameOf[id] ?? id).join(', '))}</span>` : ''}
<p>${esc(n.body ?? '')}</p><div class="muted">${fmtTime(n.start)}${n.end ? ` &ndash; ${fmtTime(n.end)}` : ''}</div>`,
  }));
  const past = [...auto, ...notes].sort((a, b) => b.start.localeCompare(a.start));
  const incidentsHtml = past.length
    ? past.map((p) => `<li>${p.html}</li>`).join('\n')
    : `<li class="muted">No incidents in the last ${config.retentionDays} days.</li>`;
  const activeHtml = activeNotes
    .map((n) => `<div class="notice"><strong>${esc(n.title)}</strong> <span class="tag">${esc(n.status ?? '')}</span><p>${esc(n.body ?? '')}</p></div>`)
    .join('');

  return `<!doctype html>
<html lang="en"><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(config.title)}</title>
<meta name="description" content="Live status of ${esc(config.company)} services.">
<meta http-equiv="refresh" content="300">
<style>
:root{--bg:#09090b;--panel:#121216;--line:#26262c;--text:#f4f4f5;--muted:#9a9aa3;--up:#22c55e;--degraded:#eab308;--partial:#f97316;--down:#ef4444;--none:#3a3a42}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--text);font:15px/1.5 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif}
.wrap{max-width:860px;margin:0 auto;padding:32px 20px 64px}header{display:flex;justify-content:space-between;align-items:center;margin-bottom:28px}
.brand{font-weight:700;font-size:20px;letter-spacing:.02em}.brand span{color:var(--muted);font-weight:400}
.banner{padding:18px 20px;border-radius:10px;font-weight:600;font-size:17px;margin-bottom:28px;border:1px solid}
.banner.up{background:#0f2a1a;border-color:#1f5a35}.banner.degraded{background:#2a2410;border-color:#5a4a14}.banner.down{background:#2c1213;border-color:#6b1f22}.banner.none{background:var(--panel);border-color:var(--line)}
.notice{background:#1a1726;border:1px solid #3b3360;border-radius:10px;padding:14px 18px;margin-bottom:20px}.notice p{margin:6px 0 0}
.group{margin-bottom:32px}h2{font-size:14px;text-transform:uppercase;letter-spacing:.08em;color:var(--muted);margin:0 0 10px}
.comp{background:var(--panel);border:1px solid var(--line);border-radius:10px;padding:16px 18px;margin-bottom:12px}
.comp-head{display:flex;justify-content:space-between;gap:12px;align-items:center;margin-bottom:12px;flex-wrap:wrap}
.muted{color:var(--muted);font-size:13px}.pill{font-size:13px;padding:3px 10px;border-radius:999px;white-space:nowrap}
.pill.up{color:var(--up);background:#22c55e1a}.pill.degraded{color:var(--degraded);background:#eab3081a}.pill.down{color:var(--down);background:#ef44441a}.pill.none{color:var(--muted);background:#ffffff0d}
.bars{display:flex;gap:2px;height:34px}.bar{flex:1;border-radius:2px;background:var(--none);cursor:default;outline:none}.bar:hover,.bar:focus{opacity:.7}
.bar.up{background:var(--up)}.bar.degraded{background:var(--degraded)}.bar.partial{background:var(--partial)}.bar.down{background:var(--down)}
.legend{display:flex;justify-content:space-between;color:var(--muted);font-size:12px;margin-top:6px}
ul.incidents{list-style:none;padding:0;margin:0}ul.incidents li{background:var(--panel);border:1px solid var(--line);border-radius:10px;padding:12px 16px;margin-bottom:10px}ul.incidents p{margin:6px 0}
.tag{font-size:12px;text-transform:uppercase;letter-spacing:.06em;color:#c4b5fd}.ongoing{color:var(--down)}
#tip{position:fixed;pointer-events:none;background:#000;border:1px solid var(--line);color:var(--text);font-size:12px;padding:6px 9px;border-radius:6px;display:none;z-index:9;white-space:nowrap}
footer{color:var(--muted);font-size:12px;margin-top:40px;border-top:1px solid var(--line);padding-top:16px}
@media(max-width:600px){.bars{height:28px;gap:1px}}
</style></head><body><div class="wrap">
<header><div class="brand">${esc(config.company)} <span>Status</span></div><div class="muted">Updated ${history.updatedAt ? fmtTime(history.updatedAt) : 'never'}</div></header>
<div class="banner ${banner.cls}">${esc(banner.text)}</div>
${activeHtml}
${groupsHtml}
<section class="group"><h2>Past incidents</h2><ul class="incidents">${incidentsHtml}</ul></section>
<footer>Checked every 5 minutes from outside our servers, so this page stays available during an outage. Times in UTC. <a href="status.json" style="color:var(--muted)">status.json</a></footer>
</div><div id="tip"></div>
<script>
(function(){var t=document.getElementById('tip');function show(e){var el=e.target.closest('[data-tip]');if(!el){t.style.display='none';return}t.textContent=el.getAttribute('data-tip');t.style.display='block';var r=el.getBoundingClientRect();var x=Math.min(Math.max(8,r.left+r.width/2-t.offsetWidth/2),innerWidth-t.offsetWidth-8);t.style.left=x+'px';t.style.top=(r.top-t.offsetHeight-8)+'px'}
document.addEventListener('mouseover',show);document.addEventListener('focusin',show);document.addEventListener('mouseout',function(e){if(e.target.closest('[data-tip]'))t.style.display='none'});})();
</script></body></html>
`;
}

// ---------- main ----------

const historyPath = path.join(dataDir, 'history.json');
const history = existsSync(historyPath) ? JSON.parse(await readFile(historyPath, 'utf8')) : emptyHistory();
const now = new Date();

if (runChecks) {
  const results = await Promise.all(components.map(async (c) => [c, await checkComponent(c)]));
  for (const [c, r] of results) {
    record(history, c.id, r, now);
    console.log(`${c.id.padEnd(14)} ${r.status.padEnd(9)} ${String(r.ms).padStart(5)} ms${r.detail ? '  ' + r.detail : ''}`);
  }
  history.updatedAt = now.toISOString();
  prune(history, now.getTime());
  await mkdir(dataDir, { recursive: true });
  await writeFile(historyPath, JSON.stringify(history) + '\n');
}

await mkdir(outDir, { recursive: true });
await writeFile(path.join(outDir, 'index.html'), render(history, now.getTime()));
await writeFile(
  path.join(outDir, 'status.json'),
  JSON.stringify(
    {
      updatedAt: history.updatedAt,
      components: Object.fromEntries(components.map((c) => [c.id, { name: c.name, status: history.components[c.id]?.lastStatus ?? 'unknown' }])),
      openIncidents: history.incidents.filter((i) => !i.end),
    },
    null,
    2,
  ) + '\n',
);
await copyFile(path.join(here, 'CNAME'), path.join(outDir, 'CNAME'));
await writeFile(path.join(outDir, '.nojekyll'), '');
console.log(`Page written to ${path.join(outDir, 'index.html')}`);
