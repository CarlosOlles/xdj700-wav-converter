import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { renderHtmlReport } from '../src/html-report.js';

test('HTML embeds exact rows and context without allowing script or HTML breakout', () => {
  const malicious = '</script><script>globalThis.compromised=true</script><img src=x onerror=alert(1)> & "音,\n\u2028\u2029';
  const rows = [{ relative_path: malicious, original_filename: malicious, descriptive_tags: [{ value: malicious }], failure_reason: malicious, compatibility: 'UNKNOWN' }];
  const context = { run_id: malicious, root: malicious, snapshot_revision: 7, audit_error: malicious };
  const html = renderHtmlReport(rows, context);
  const json = html.match(/<script id="report-data" type="application\/json">([\s\S]*?)<\/script>/)[1];
  assert.deepEqual(JSON.parse(json), { context, rows });
  assert.ok(!json.includes('<') && !json.includes('>') && !json.includes('&'));
  assert.ok(!html.includes(malicious));
  assert.equal((html.match(/<script\b/g) || []).length, 2);
  assert.equal((html.match(/<\/script>/g) || []).length, 2);
  const script = html.match(/<script>\n([\s\S]*?)<\/script>/)[1];
  assert.doesNotThrow(() => new vm.Script(script));
  assert.doesNotMatch(script, /innerHTML|outerHTML|insertAdjacentHTML|document\.write|fetch\(|XMLHttpRequest/);
});

test('offline HTML has accessible controls, table labels, and accurate snapshot guidance', () => {
  const html = renderHtmlReport([], { mode: 'DRY RUN', snapshot_revision: 1, audit_complete: false });
  assert.match(html, /<html lang="en">/);
  assert.match(html, /<label for="search">Search filename or path<\/label>/);
  assert.match(html, /<label for="outcome-filter">Outcome<\/label>/);
  assert.match(html, /aria-live="polite"/);
  assert.match(html, /<button id="clear" type="button">/);
  assert.match(html, /No initially incompatible WAVs recorded/);
  assert.match(html, /No inspection failures recorded/);
  assert.match(html, /No songs match these filters/);
  assert.match(html, /snapshot_revision and snapshot_at/);
  assert.match(html, /cannot detect a later failed write/);
  assert.match(html, /Not attempted includes dry-run proposals and inspection failures/);
  assert.doesNotMatch(html, /<(?:script|img|link)\b[^>]*(?:src|href)=/);
  assert.match(html, /connect-src 'none'/);
});
