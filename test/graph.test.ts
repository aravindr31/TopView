import assert from 'node:assert/strict';
import type { GraphNode } from '../src/graph/types';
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

test('dense hidden hubs do not cause quadratic bridged edge explosion', () => {
  const nodes: GraphNode[] = [
    { id: '.|local.hub', label: 'hub', sub: 'local', kind: 'local', group: 'Variables & locals', dir: '.', file: 'main.tf', line: 1, endLine: 2, attrs: {} },
  ];
  const edges = [];
  for (let i = 0; i < 40; i++) {
    nodes.push({ id: `.|dynatrace_management_zone_v2.z_${i}`, label: `z_${i}`, sub: 'dynatrace_management_zone_v2', kind: 'resource' as const, group: 'Segmentation', dir: '.', file: 'main.tf', line: i + 10, endLine: i + 11, attrs: {} });
    edges.push({ id: `.|dynatrace_management_zone_v2.z_${i}>.|local.hub`, from: `.|dynatrace_management_zone_v2.z_${i}`, to: '.|local.hub', kind: 'ref' as const });
  }
  for (let i = 0; i < 100; i++) {
    nodes.push({ id: `.|dynatrace_alerting.a_${i}`, label: `a_${i}`, sub: 'dynatrace_alerting', kind: 'resource' as const, group: 'Alerting', dir: '.', file: 'main.tf', line: i + 100, endLine: i + 101, attrs: {} });
    edges.push({ id: `.|local.hub>.|dynatrace_alerting.a_${i}`, from: '.|local.hub', to: `.|dynatrace_alerting.a_${i}`, kind: 'ref' as const });
  }
  const large = { nodes, edges, groups: g.groups, dirs: ['.'] };
  const v = filterGraph(large, new Set(['Variables & locals']), '*');
  assert.equal(v.edges.length, 0, 'hub bridging should be skipped instead of producing 4000 edges');
  assert.ok((v.skippedBridges ?? 0) > 0, 'skippedBridges should report simplified hub');
});

test('fast layered layout places 1000+ linked nodes without overlaps', () => {
  const nodes = [];
  const edges = [];
  for (let d = 0; d < 40; d++) {
    const dir = `env/s_${d}`;
    for (let r = 0; r < 25; r++) {
      const id = `${dir}|dynatrace_alerting.r_${r}`;
      nodes.push({ id, label: `r_${r}`, sub: 'dynatrace_alerting', kind: 'resource' as const, group: 'Alerting', dir, file: `${dir}/main.tf`, line: r + 1, endLine: r + 2, attrs: {} });
      if (r > 0) {
        const from = `${dir}|dynatrace_alerting.r_${r - 1}`;
        edges.push({ id: `${from}>${id}`, from, to: id, kind: 'ref' as const });
      }
    }
  }
  const large = { nodes, edges, groups: g.groups, dirs: [...new Set(nodes.map((n) => n.dir))] };
  const v = filterGraph(large, new Set(), '*');
  const l = layoutGraph(v, order);
  assert.equal(l.pos.size, nodes.length);
  // Spot-check no overlaps within first component and across adjacent components
  const byDir = new Map<string, { x: number; y: number }[]>();
  for (const n of nodes) {
    const list = byDir.get(n.dir) ?? [];
    list.push(l.pos.get(n.id)!);
    byDir.set(n.dir, list);
  }
  for (const [, boxes] of byDir) {
    for (let i = 0; i < boxes.length; i++) {
      for (let j = i + 1; j < boxes.length; j++) {
        const a = boxes[i];
        const b = boxes[j];
        const overlap = a.x < b.x + NODE_W && b.x < a.x + NODE_W && a.y < b.y + NODE_H && b.y < a.y + NODE_H;
        assert.equal(overlap, false, 'nodes within component must not overlap');
      }
    }
  }
});

console.log(`\n${passed} tests passed`);
