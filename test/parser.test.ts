import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import * as path from 'node:path';
import { buildGraph } from '../src/graph/build';
import type { TfBlock } from '../src/graph/types';
import { parseTerraform } from '../src/parser/hcl';

const root = path.join(__dirname, '..', 'fixtures', 'sample');

function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((f) => {
    const p = path.join(dir, f);
    return statSync(p).isDirectory() ? walk(p) : p.endsWith('.tf') ? [p] : [];
  });
}

const blocks: TfBlock[] = walk(root).flatMap((f) => {
  const rel = path.relative(root, f).split(path.sep).join('/');
  return parseTerraform(readFileSync(f, 'utf8'), rel, path.posix.dirname(rel));
});
const g = buildGraph(blocks);

const node = (dir: string, addr: string) => {
  const n = g.nodes.find((x) => x.id === `${dir}|${addr}`);
  assert.ok(n, `missing node ${dir}|${addr}`);
  return n;
};
const hasEdge = (from: string, to: string, dir = '.') => g.edges.some((e) => e.id === `${dir}|${from}>${dir}|${to}`);

let passed = 0;
const test = (name: string, fn: () => void) => {
  fn();
  passed++;
  console.log('  ✓', name);
};

test('finds every declared object', () => {
  const kinds = (k: string) => g.nodes.filter((n) => n.kind === k).length;
  assert.equal(kinds('resource'), 11);
  assert.equal(kinds('variable'), 6); // 4 root + 2 in module
  assert.equal(kinds('local'), 2);
  assert.equal(kinds('module'), 1);
  assert.equal(kinds('output'), 1);
  assert.equal(kinds('data'), 1);
});

test('groups Dynatrace resources by purpose', () => {
  assert.equal(node('.', 'dynatrace_alerting.payments').group, 'Alerting');
  assert.equal(node('.', 'dynatrace_slack_notification.per_team').group, 'Alerting');
  assert.equal(node('.', 'dynatrace_metric_events.payments_error_rate').group, 'Detection');
  assert.equal(node('.', 'dynatrace_service_anomalies_v2.payments').group, 'Detection');
  assert.equal(node('.', 'dynatrace_management_zone_v2.payments').group, 'Segmentation');
  assert.equal(node('.', 'dynatrace_slo_v2.payments_availability').group, 'Visualization');
  assert.equal(node('.', 'dynatrace_json_dashboard.overview').group, 'Visualization');
  assert.equal(node('modules/synthetic', 'dynatrace_http_monitor.health').group, 'Synthetic');
  assert.equal(node('.', 'data.dynatrace_application.web').group, 'Data sources');
});

test('plain attribute references become edges', () => {
  assert.ok(hasEdge('dynatrace_management_zone_v2.payments', 'dynatrace_alerting.payments'));
  assert.ok(hasEdge('dynatrace_alerting.payments', 'dynatrace_slack_notification.payments_oncall'));
  assert.ok(hasEdge('dynatrace_management_zone_v2.payments', 'dynatrace_metric_events.payments_error_rate'));
});

test('indexed references (per_team[each.key]) resolve', () => {
  assert.ok(hasEdge('dynatrace_alerting.per_team', 'dynatrace_slack_notification.per_team'));
  assert.ok(hasEdge('dynatrace_alerting.per_team', 'dynatrace_email_notification.digest'));
});

test('references inside ${} in strings and heredocs are found', () => {
  assert.ok(hasEdge('dynatrace_management_zone_v2.payments', 'dynatrace_slo_v2.payments_availability')); // escaped quotes + interpolation
  assert.ok(hasEdge('dynatrace_management_zone_v2.payments', 'dynatrace_json_dashboard.overview')); // heredoc
  assert.ok(hasEdge('data.dynatrace_application.web', 'dynatrace_json_dashboard.overview'));
});

test('mentions in comments and plain strings are NOT edges', () => {
  assert.equal(hasEdge('dynatrace_alerting.payments', 'dynatrace_email_notification.digest'), false);
});

test('var, local, module and output links', () => {
  assert.ok(hasEdge('var.slack_webhook_url', 'dynatrace_slack_notification.per_team'));
  assert.ok(hasEdge('local.teams', 'dynatrace_alerting.per_team'));
  assert.ok(hasEdge('local.tier', 'dynatrace_alerting.payments'));
  assert.ok(hasEdge('var.environment', 'local.tier'));
  assert.ok(hasEdge('dynatrace_alerting.payments', 'module.synthetic'));
  assert.ok(hasEdge('dynatrace_alerting.payments', 'output.alerting_profile_id'));
});

test('explicit depends_on is marked', () => {
  const e = g.edges.find((x) => x.id === '.|dynatrace_slack_notification.per_team>.|dynatrace_slack_notification.payments_oncall');
  assert.equal(e?.kind, 'depends_on');
});

test('for_each is flagged; module source is captured', () => {
  assert.equal(node('.', 'dynatrace_alerting.per_team').multi, 'for_each');
  assert.equal(node('.', 'dynatrace_alerting.payments').multi, undefined);
  assert.equal(node('.', 'module.synthetic').source, './modules/synthetic');
});

test('same-named variables in different directories stay separate', () => {
  assert.ok(hasEdge('var.environment', 'dynatrace_http_monitor.health', 'modules/synthetic'));
  assert.ok(hasEdge('var.alerting_profile_id', 'dynatrace_http_monitor.health', 'modules/synthetic'));
  assert.equal(g.edges.some((e) => e.from === '.|var.environment' && e.to.startsWith('modules/synthetic')), false);
});

test('line numbers point at the block', () => {
  const n = node('.', 'dynatrace_management_zone_v2.payments');
  const src = readFileSync(path.join(root, n.file), 'utf8').split('\n');
  assert.match(src[n.line - 1], /resource "dynatrace_management_zone_v2" "payments"/);
});

console.log(`\n${passed} tests passed — ${g.nodes.length} nodes, ${g.edges.length} edges`);
