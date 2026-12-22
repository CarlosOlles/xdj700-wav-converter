// All report values enter the page as inert JSON, then as DOM text nodes.
// Escaping '<' prevents a metadata value from closing the JSON script element.
function embeddedJson(value) {
  return JSON.stringify(value).replace(/[<>&\u2028\u2029]/g, char => `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`);
}

export function renderHtmlReport(rows, context) {
  const data = embeddedJson({ context, rows });
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="referrer" content="no-referrer">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'none'; img-src 'none'; base-uri 'none'; form-action 'none'">
<title>WAV conversion report</title>
<style>
:root { color-scheme: light; --ink:#172b36; --muted:#475b66; --line:#cbd5da; --paper:#fff; --ground:#f3f6f7; --accent:#155769; --warning:#714a0c; }
* { box-sizing:border-box; }
body { margin:0; color:var(--ink); background:var(--ground); font:1rem/1.5 system-ui,-apple-system,"Segoe UI",sans-serif; }
main { max-width:96rem; margin:auto; padding:2rem; }
h1 { font-size:2rem; line-height:1.2; margin:.25rem 0 1rem; }
h2 { font-size:1.25rem; margin:0 0 .5rem; }
p { margin:.5rem 0; }
.eyebrow { color:var(--accent); font-weight:700; letter-spacing:.08em; font-size:.8rem; text-transform:uppercase; }
.muted { color:var(--muted); }
.run-info { display:grid; grid-template-columns:repeat(3,minmax(0,1fr)); gap:1rem; margin:1.5rem 0; }
dt { font-size:.85rem; font-weight:600; color:var(--muted); }
dd { margin:.25rem 0 0; overflow-wrap:anywhere; white-space:pre-wrap; }
.wide { grid-column:1/-1; }
.notice { border-left:.25rem solid var(--accent); padding:.75rem 1rem; background:#e8f0f3; margin:1rem 0; }
.notice.warning { color:var(--warning); border-color:var(--warning); background:#fff4db; }
.counts { display:grid; grid-template-columns:repeat(6,minmax(0,1fr)); margin:1.5rem 0; border:1px solid var(--line); background:var(--paper); }
.counts div { padding:1rem; border-right:1px solid var(--line); }
.counts div:last-child { border:0; }
.counts dd { font-size:1.75rem; font-weight:700; font-variant-numeric:tabular-nums; }
.controls { display:flex; flex-wrap:wrap; align-items:end; gap:1rem; padding:1rem; background:var(--paper); border:1px solid var(--line); }
.control { display:flex; flex-direction:column; gap:.35rem; }
.search-control { flex:1; min-width:min(100%,18rem); }
label { font-weight:600; }
input, select, button { font:inherit; color:var(--ink); padding:.6rem .75rem; border:1px solid #718793; border-radius:.25rem; background:var(--paper); min-height:2.75rem; }
input { width:100%; }
button { cursor:pointer; }
button:hover { background:var(--ground); }
:focus-visible { outline:3px solid var(--accent); outline-offset:3px; }
section { margin:1.75rem 0; }
.table-scroll { overflow-x:auto; border:1px solid var(--line); background:var(--paper); }
table { width:100%; border-collapse:collapse; text-align:left; font-size:.9rem; }
caption { text-align:left; padding:.75rem 1rem; font-weight:600; color:var(--muted); }
th, td { padding:1rem; vertical-align:top; border-top:1px solid var(--line); }
thead th { background:#eaf0f2; color:var(--ink); white-space:nowrap; }
tbody th { font-weight:400; min-width:15rem; max-width:28rem; }
td { min-width:11rem; max-width:30rem; }
.filename { font-weight:700; }
.text { white-space:pre-wrap; overflow-wrap:anywhere; }
.path { margin-top:.25rem; color:var(--muted); }
.status { font-weight:700; }
.checks { margin:.5rem 0; padding:0; list-style:none; }
.checks li { margin:.25rem 0; }
details { margin-top:.75rem; }
summary { cursor:pointer; color:var(--accent); font-weight:600; padding:.25rem 0; }
.details-list { margin:1rem 0; }
.details-list dt { margin-top:.75rem; }
.details-list dd { font-size:.85rem; max-height:24rem; overflow:auto; }
.empty { padding:1.25rem; border:1px dashed var(--line); background:var(--paper); }
[hidden] { display:none !important; }
footer { border-top:1px solid var(--line); padding-top:1rem; font-size:.85rem; color:var(--muted); }
@media(max-width:64rem) { .counts { grid-template-columns:repeat(3,minmax(0,1fr)); } .counts div { border-bottom:1px solid var(--line); } .run-info { grid-template-columns:repeat(2,minmax(0,1fr)); } }
@media(max-width:40rem) { main { padding:1rem; } h1 { font-size:1.6rem; } .counts { grid-template-columns:repeat(2,minmax(0,1fr)); } .run-info { grid-template-columns:1fr; } .control { width:100%; } .counts div { padding:.75rem; } }
</style>
</head>
<body><main>
<header><p class="eyebrow">XDJ-700 · execution record</p><h1>WAV conversion report</h1><p id="run-summary"></p><dl class="run-info" id="run-info"></dl></header>
<div class="notice" id="completeness" role="status"></div>
<dl class="counts" id="counts" aria-label="Unique song counts"></dl>
<p class="muted">An attempt starts when its journal intent is saved; FFmpeg may not have started. Successfully replaced means audio and metadata passed validation and replacement occurred. A later audit error can count the same song as both successfully replaced and failed. Not attempted includes dry-run proposals and inspection failures. Counts use unique relative paths and describe this snapshot.</p>
<div class="controls" role="search" aria-label="Filter reported songs">
<div class="control search-control"><label for="search">Search filename or path</label><input id="search" type="search" placeholder="Find a song or folder" autocomplete="off"></div>
<div class="control"><label for="outcome-filter">Outcome</label><select id="outcome-filter"><option value="all">All reported songs</option><option value="attempted">Conversion attempted</option><option value="replaced">Successfully replaced</option><option value="failed">Failed</option><option value="not-attempted">Not attempted</option><option value="proposed">Would convert (dry run)</option><option value="unknown">Inspection failures (unknown)</option></select></div>
<button id="clear" type="button">Clear filters</button>
</div>
<p id="result-count" role="status" aria-live="polite" class="muted"></p>
<section aria-labelledby="incompatible-heading"><h2 id="incompatible-heading">Initially incompatible WAVs</h2><p class="muted">Original properties and container repair evidence remain here after conversion. Compatible WAVs, ignored formats, and verified AppleDouble metadata sidecars are excluded.</p><div id="incompatible-table"></div></section>
<section aria-labelledby="unknown-heading"><h2 id="unknown-heading">Inspection failures · compatibility unknown</h2><p class="muted">These WAVs could not be inspected and have no conversion attempt.</p><div id="unknown-table"></div></section>
<noscript><p class="notice warning">Enable JavaScript to read this self-contained report. All report data is embedded in this file; no network connection is needed. The companion compatibility.csv is also readable without JavaScript.</p></noscript>
<footer><p id="snapshot"></p><p>CSV and HTML are saved separately. Compare snapshot_revision and snapshot_at with compatibility.csv: different values mean one file is stale. A saved page cannot detect a later failed write; consult execution.log and the command output if a run reported an audit error. An in-progress or incomplete snapshot is not a final result.</p><p>This report works offline and does not open or read your music files. Completed-run audit files are history, not audio backups or inputs to future runs. Deleting them loses diagnostics and does not undo conversion. Never delete an active run's files.</p></footer>
</main>
<script id="report-data" type="application/json">${data}</script>
<script>
'use strict';
(() => {
  const { context, rows } = JSON.parse(document.getElementById('report-data').textContent);
  const relevant = rows.filter(row => row.compatibility === 'INCOMPATIBLE' || row.compatibility === 'UNKNOWN');
  const unique = [...new Map(relevant.map(row => [row.relative_path, row])).values()];
  const byId = id => document.getElementById(id);
  const text = value => value == null ? 'Unavailable' : typeof value === 'object' ? JSON.stringify(value, null, 2) : String(value);
  const node = (tag, content, className) => { const element = document.createElement(tag); if (content !== undefined) element.textContent = text(content); if (className) element.className = className; return element; };
  const utc = value => { if (!value) return 'Not recorded'; const date = new Date(value); return Number.isNaN(date.valueOf()) ? text(value) : date.toISOString().replace('T', ' ').replace('Z', ' UTC'); };
  const definition = (list, label, value, className) => { const group = node('div'); if (className) group.className = className; group.append(node('dt', label), node('dd', value)); list.append(group); };
  byId('run-summary').textContent = text(context.mode) + ' · ' + text(context.run_status) + ' · Started ' + utc(context.started_at);
  for (const [label, value, style] of [['Execution mode',context.mode],['Started (UTC)',utc(context.started_at)],['Ended (UTC)',utc(context.ended_at)],['Inspection',context.inspection_complete ? 'Complete' : 'Incomplete'],['Audit persistence',context.audit_complete === false ? 'Incomplete — audit write failed' : 'No audit failure recorded in this snapshot'],['Run ID',context.run_id],['Scanned root',context.root,'wide']]) definition(byId('run-info'),label,value,style);
  const complete = Boolean(context.ended_at) && context.inspection_complete && context.audit_complete !== false && ['COMPLETED','COMPLETED WITH ERRORS'].includes(context.run_status);
  const notice = byId('completeness');
  notice.classList.toggle('warning', !complete || context.run_status !== 'COMPLETED');
  notice.textContent = (complete ? 'Final snapshot for this run. ' : 'Incomplete or in-progress snapshot. The recorded results may not describe every file or the final outcome. ') + (context.mode === 'DRY RUN' ? 'Dry run: proposals only, FFmpeg not checked; no conversions attempted or files replaced. ' : '') + (context.audit_error ? 'Audit error: ' + context.audit_error : '');
  const predicates = {
    all: () => true,
    attempted: row => row.conversion_attempted === true,
    replaced: row => row.converted_correctly === true,
    failed: row => row.failed === true,
    'not-attempted': row => row.conversion_attempted !== true,
    proposed: row => row.outcome === 'WOULD CONVERT',
    unknown: row => row.compatibility === 'UNKNOWN'
  };
  for (const [label, key] of [['Attempted','attempted'],['Successfully replaced','replaced'],['Failed','failed'],['Not attempted','not-attempted'],['Would convert','proposed'],['Unknown compatibility','unknown']]) definition(byId('counts'), label, unique.filter(predicates[key]).length);
  byId('snapshot').textContent = 'Snapshot revision: ' + text(context.snapshot_revision) + ' · Saved: ' + utc(context.snapshot_at) + ' · All execution timestamps use UTC.';
  function format(row) {
    return text(row.encoding) + ' · ' + text(row.valid_bit_depth) + '-bit (' + text(row.container_bits) + '-bit container) · ' + text(row.sample_rate) + ' Hz · ' + text(row.channels) + ' channel(s)';
  }
  function details(row) {
    const element = node('details'); element.append(node('summary', 'Original properties and metadata'));
    const list = node('dl', undefined, 'details-list');
    for (const [key, value] of Object.entries(row)) definition(list, key.replaceAll('_', ' '), text(value));
    element.append(list); return element;
  }
  function renderTable(containerId, records, unknown, filtering) {
    const container = byId(containerId); container.replaceChildren();
    if (!records.length) { container.append(node('p', filtering ? 'No songs match these filters.' : unknown ? 'No inspection failures recorded.' : 'No initially incompatible WAVs recorded.', 'empty')); return; }
    const scroll = node('div', undefined, 'table-scroll'); scroll.tabIndex = 0; scroll.setAttribute('role','region'); scroll.setAttribute('aria-label', unknown ? 'Inspection failure table, scroll horizontally if needed' : 'Incompatible WAV table, scroll horizontally if needed');
    const table = node('table'); table.append(node('caption', records.length + (unknown ? ' WAV inspection failure(s)' : ' initially incompatible WAV(s)')));
    const head = node('thead'); const headings = node('tr');
    for (const label of ['Song and original format','Attempt and outcome','Validation and replacement','Reasons and errors']) { const cell = node('th',label); cell.scope='col'; headings.append(cell); }
    head.append(headings); table.append(head); const body = node('tbody');
    for (const row of records) {
      const tr = node('tr'); const song = node('th'); song.scope='row';
      song.append(node('div',row.original_filename,'filename text'),node('div',row.relative_path,'path text'),node('p',format(row),'text'),details(row));
      const outcome = node('td'); outcome.append(node('div',row.outcome,'status text'));
      const checks = node('ul',undefined,'checks');
      for (const [label,value] of [['Attempted',row.conversion_attempted],['Successfully replaced',row.converted_correctly],['Failed',row.failed]]) checks.append(node('li',label + ': ' + (value === true ? 'Yes' : 'No')));
      outcome.append(checks);
      const validation = node('td'); for (const [label,value] of [['Audio',row.audio_validation],['Metadata',row.metadata_validation],['Replacement',row.replacement]]) validation.append(node('p',label + ': ' + text(value),'text'));
      const reason = node('td'); reason.append(node('p', unknown ? 'Compatibility unknown: inspection failed.' : (row.incompatibility_reasons || []).join('; ') || 'No reason recorded.', 'text'));
      if (row.failure_phase) reason.append(node('p','Failure phase: ' + row.failure_phase,'text'));
      if (row.failure_reason) reason.append(node('p',row.failure_reason,'text'));
      tr.append(song,outcome,validation,reason); body.append(tr);
    }
    table.append(body); scroll.append(table); container.append(scroll);
  }
  function refresh() {
    const query = byId('search').value.toLocaleLowerCase(); const filter = byId('outcome-filter').value;
    const filtered = unique.filter(row => predicates[filter](row) && (text(row.original_filename) + '\\n' + text(row.relative_path) + '\\n' + text(row.absolute_path)).toLocaleLowerCase().includes(query));
    byId('result-count').textContent = 'Showing ' + filtered.length + ' of ' + unique.length + ' reported song(s).';
    const filtering = Boolean(query) || filter !== 'all';
    renderTable('incompatible-table',filtered.filter(row => row.compatibility === 'INCOMPATIBLE'),false,filtering);
    renderTable('unknown-table',filtered.filter(row => row.compatibility === 'UNKNOWN'),true,filtering);
  }
  byId('search').addEventListener('input',refresh);
  byId('outcome-filter').addEventListener('change',refresh);
  byId('clear').addEventListener('click',() => { byId('search').value=''; byId('outcome-filter').value='all'; refresh(); byId('search').focus(); });
  refresh();
})();
</script>
</body></html>`;
}
