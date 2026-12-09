import dagre from '@dagrejs/dagre';
import type { GraphData, GraphEdge, GraphNode } from '../src/graph/types';

export const NODE_W = 232;
export const NODE_H = 60;

export interface VEdge extends GraphEdge {
  /** True when this edge skips over one or more hidden nodes. */
  bridged: boolean;
}

export interface Visible {
  nodes: GraphNode[];
  edges: VEdge[];
}

/** Apply the directory filter and group visibility; edges through hidden nodes are bridged. */
export function filterGraph(
  g: GraphData,
  hidden: Set<string>,
  dir: string,
  onlyChanged = false,
  onlyIssues = false,
): Visible {
  let nodes = g.nodes.filter((n) => dir === '*' || n.dir === dir);
  if (onlyChanged && (g.compare || g.plan)) {
    nodes = nodes.filter(
      (n) => (g.compare && n.diff && n.diff.status !== 'unchanged') || (g.plan && n.plan && n.plan.action !== 'no-op'),
    );
  }
  if (onlyIssues) {
    nodes = nodes.filter((n) => !!n.diagnostics?.length);
  }
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const upstream = new Map<string, GraphEdge[]>();
  for (const e of g.edges) {
    if (!byId.has(e.from) || !byId.has(e.to)) continue;
    const list = upstream.get(e.to);
    if (list) list.push(e);
    else upstream.set(e.to, [e]);
  }

  const visible = nodes.filter((n) => !hidden.has(n.group));
  const edges = new Map<string, VEdge>();
  for (const v of visible) {
    const seen = new Set<string>();
    const stack: { edge: GraphEdge; bridged: boolean }[] = (upstream.get(v.id) ?? []).map((edge) => ({ edge, bridged: false }));
    while (stack.length) {
      const { edge, bridged } = stack.pop()!;
      const u = byId.get(edge.from)!;
      if (u.id === v.id) continue;
      if (hidden.has(u.group)) {
        if (seen.has(u.id)) continue;
        seen.add(u.id);
        for (const e2 of upstream.get(u.id) ?? []) stack.push({ edge: e2, bridged: true });
      } else {
        const id = `${u.id}>${v.id}`;
        const prev = edges.get(id);
        if (!prev || (prev.bridged && !bridged)) {
          edges.set(id, {
            id,
            from: u.id,
            to: v.id,
            kind: bridged ? 'ref' : edge.kind,
            diffStatus: bridged ? undefined : edge.diffStatus,
            bridged,
          });
        }
      }
    }
  }
  return { nodes: visible, edges: [...edges.values()] };
}

export interface Layout {
  pos: Map<string, { x: number; y: number }>;
  labels: { id: string; group: string; count: number; x: number; y: number }[];
  key: string;
}

/**
 * Linked nodes are laid out left→right by dagre (dependencies on the left).
 * Nodes with no edges are common in Dynatrace repos, so they go in a grid below,
 * one labelled section per group, instead of one tall column.
 */
export function layoutGraph(v: Visible, groupOrder: string[]): Layout {
  const connected = new Set<string>();
  for (const e of v.edges) {
    connected.add(e.from);
    connected.add(e.to);
  }
  const linked = v.nodes.filter((n) => connected.has(n.id));
  const pos = new Map<string, { x: number; y: number }>();
  let y = 0;

  if (linked.length) {
    const g = new dagre.graphlib.Graph();
    g.setGraph({ rankdir: 'LR', nodesep: 22, ranksep: 90, marginx: 8, marginy: 8 });
    g.setDefaultEdgeLabel(() => ({}));
    linked.forEach((n) => g.setNode(n.id, { width: NODE_W, height: NODE_H }));
    v.edges.forEach((e) => g.setEdge(e.from, e.to));
    dagre.layout(g);
    linked.forEach((n) => {
      const p = g.node(n.id);
      pos.set(n.id, { x: p.x - NODE_W / 2, y: p.y - NODE_H / 2 });
    });
    y = (g.graph().height ?? 0) + 60;
  }

  const labels: Layout['labels'] = [];
  const COLS = 4;
  const GAP_X = 20;
  const GAP_Y = 16;
  for (const group of groupOrder) {
    const members = v.nodes.filter((n) => !connected.has(n.id) && n.group === group);
    if (!members.length) continue;
    labels.push({ id: `label:${group}`, group, count: members.length, x: 0, y });
    y += 34;
    members.forEach((n, i) => {
      pos.set(n.id, { x: (i % COLS) * (NODE_W + GAP_X), y: y + Math.floor(i / COLS) * (NODE_H + GAP_Y) });
    });
    y += Math.ceil(members.length / COLS) * (NODE_H + GAP_Y) + 24;
  }

  const key = v.nodes.map((n) => n.id).join(',') + '|' + v.edges.map((e) => e.id).join(',');
  return { pos, labels, key };
}

export interface Related {
  nodes: Set<string>;
  edges: Set<string>;
}

/** Everything upstream and downstream of `id` in the visible graph. */
export function relatedTo(v: Visible, id: string): Related {
  const up = new Map<string, VEdge[]>();
  const down = new Map<string, VEdge[]>();
  for (const e of v.edges) {
    (up.get(e.to) ?? up.set(e.to, []).get(e.to)!).push(e);
    (down.get(e.from) ?? down.set(e.from, []).get(e.from)!).push(e);
  }
  const nodes = new Set<string>([id]);
  const edges = new Set<string>();
  const walk = (adj: Map<string, VEdge[]>, next: (e: VEdge) => string) => {
    const stack = [id];
    const seen = new Set<string>([id]);
    while (stack.length) {
      const cur = stack.pop()!;
      for (const e of adj.get(cur) ?? []) {
        edges.add(e.id);
        const n = next(e);
        nodes.add(n);
        if (!seen.has(n)) {
          seen.add(n);
          stack.push(n);
        }
      }
    }
  };
  walk(up, (e) => e.from);
  walk(down, (e) => e.to);
  return { nodes, edges };
}
