import assert from 'node:assert/strict';
import { filterGraph, layoutGraph, relatedTo, NODE_H, NODE_W } from '../webview/graph';
import { loadFixtureGraph } from './loadFixture';

const g = loadFixtureGraph();
const order = g.groups.map((x) => x.name);
let passed = 0;
const test = (name: string, fn: () => void) => {
  fn();
  passed++;
  console.log('  ✓', name);
};

test('hiding a group bridges edges across it', () => {
  const v = filterGraph(g, new Set(['Alerting']), '*');
  assert.equal(v.nodes.some((n) => n.group === 'Alerting'), false);
  const bridged = v.edges.find(
    (e) => e.from === '.|dynatrace_management_zone_v2.payments' && e.to === '.|module.synthetic',
  );
  assert.ok(bridged?.bridged, 'management zone → module should be bridged over the hidden alerting profile');
});

test('directory filter keeps only that directory', () => {
  const v = filterGraph(g, new Set(), 'modules/synthetic');
  assert.ok(v.nodes.length > 0 && v.nodes.every((n) => n.dir === 'modules/synthetic'));
  assert.ok(v.edges.every((e) => e.from.startsWith('modules/synthetic') && e.to.startsWith('modules/synthetic')));
});

test('layout places every visible node, with no overlaps', () => {
  for (const hidden of [[], ['Variables & locals'], ['Alerting', 'Data sources']]) {
    const v = filterGraph(g, new Set(hidden), '*');
    const l = layoutGraph(v, order);
    for (const n of v.nodes) assert.ok(l.pos.has(n.id), `no position for ${n.id}`);
    const boxes = v.nodes.map((n) => ({ id: n.id, ...l.pos.get(n.id)! }));
    for (let i = 0; i < boxes.length; i++)
      for (let j = i + 1; j < boxes.length; j++) {
        const a = boxes[i];
        const b = boxes[j];
        const overlap = a.x < b.x + NODE_W && b.x < a.x + NODE_W && a.y < b.y + NODE_H && b.y < a.y + NODE_H;
        assert.equal(overlap, false, `${a.id} overlaps ${b.id}`);
      }
  }
});

test('unlinked nodes get a labelled section per group', () => {
  const v = filterGraph(g, new Set(), '*');
  const l = layoutGraph(v, order);
  const linked = new Set(v.edges.flatMap((e) => [e.from, e.to]));
  const unlinked = v.nodes.filter((n) => !linked.has(n.id));
  assert.equal(l.labels.reduce((s, x) => s + x.count, 0), unlinked.length);
});

test('selection highlights upstream and downstream only', () => {
  const v = filterGraph(g, new Set(), '*');
  const r = relatedTo(v, '.|dynatrace_alerting.payments');
  assert.ok(r.nodes.has('.|dynatrace_management_zone_v2.payments')); // upstream
  assert.ok(r.nodes.has('.|local.tier')); // upstream
  assert.ok(r.nodes.has('.|var.environment')); // upstream of upstream
  assert.ok(r.nodes.has('.|dynatrace_slack_notification.payments_oncall')); // downstream
  assert.ok(r.nodes.has('.|module.synthetic')); // downstream
  assert.equal(r.nodes.has('.|dynatrace_alerting.per_team'), false); // sibling, not related
  assert.equal(r.nodes.has('.|dynatrace_slo_v2.payments_availability'), false); // sibling of upstream
});

console.log(`\n${passed} tests passed`);
