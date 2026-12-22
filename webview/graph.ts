import dagre from '@dagrejs/dagre';
import type { GraphData, GraphEdge, GraphNode } from '../src/graph/types';

export const NODE_W = 232;
export const NODE_H = 60;

/** Guardrails against K×M edge explosions when bridging across hidden hub vars/locals. */
const MAX_BRIDGE_SOURCES_PER_HIDDEN = 50;
const MAX_BRIDGE_TARGETS_PER_HIDDEN = 50;
const MAX_BRIDGE_PRODUCT_PER_HIDDEN = 200;
const MAX_TOTAL_BRIDGED_EDGES = 2000;
const FAST_LAYOUT_TOTAL_THRESHOLD = 800;
const FAST_LAYOUT_COMPONENT_THRESHOLD = 250;

export interface VEdge extends GraphEdge {
  /** True when this edge skips over one or more hidden nodes. */
  bridged: boolean;
}

export interface Visible {
  nodes: GraphNode[];
  edges: VEdge[];
  /** Non-zero when one or more hidden hubs were too dense to bridge safely. */
  skippedBridges?: number;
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

  const byId = new Map<string, GraphNode>();
  const isHiddenId = new Set<string>();
  const visible: GraphNode[] = [];
  for (const n of nodes) {
    byId.set(n.id, n);
    if (hidden.has(n.group)) isHiddenId.add(n.id);
    else visible.push(n);
  }

  const edges = new Map<string, VEdge>();
  // When nothing in the filtered set is hidden, keep only direct edges in a single pass.
  if (isHiddenId.size === 0) {
    for (const e of g.edges) {
      if (e.from === e.to || !byId.has(e.from) || !byId.has(e.to)) continue;
      const id = `${e.from}>${e.to}`;
      if (!edges.has(id)) {
        edges.set(id, { ...e, id, bridged: false });
      }
    }
    return { nodes: visible, edges: [...edges.values()] };
  }

  const hiddenUp = new Map<string, string[]>();
  const hiddenDown = new Map<string, string[]>();
  const pushAdj = (map: Map<string, string[]>, k: string, v: string) => {
    const list = map.get(k);
    if (list) list.push(v);
    else map.set(k, [v]);
  };

  for (const e of g.edges) {
    if (e.from === e.to || !byId.has(e.from) || !byId.has(e.to)) continue;
    const fromHidden = isHiddenId.has(e.from);
    const toHidden = isHiddenId.has(e.to);
    if (!fromHidden && !toHidden) {
      const id = `${e.from}>${e.to}`;
      if (!edges.has(id)) {
        edges.set(id, { ...e, id, bridged: false });
      }
    } else if (toHidden) {
      pushAdj(hiddenUp, e.to, e.from);
    }
    if (fromHidden) {
      pushAdj(hiddenDown, e.from, e.to);
    }
  }

  // Skip bridging across extreme hidden hub nodes (e.g., a local aggregating 50 resources
  // referenced by 200 resources -> 10,000 bridged edges that freeze layout and rendering).
  const blockedHubs = new Set<string>();
  let skippedBridges = 0;
  for (const h of isHiddenId) {
    const inDeg = hiddenUp.get(h)?.length ?? 0;
    const outDeg = hiddenDown.get(h)?.length ?? 0;
    if (
      inDeg === 0 ||
      outDeg === 0 ||
      inDeg > MAX_BRIDGE_SOURCES_PER_HIDDEN ||
      outDeg > MAX_BRIDGE_TARGETS_PER_HIDDEN ||
      inDeg * outDeg > MAX_BRIDGE_PRODUCT_PER_HIDDEN
    ) {
      blockedHubs.add(h);
      if (inDeg * outDeg > MAX_BRIDGE_PRODUCT_PER_HIDDEN || (inDeg > MAX_BRIDGE_SOURCES_PER_HIDDEN && outDeg > 0) || (outDeg > MAX_BRIDGE_TARGETS_PER_HIDDEN && inDeg > 0)) {
        skippedBridges++;
      }
    }
  }

  // Memoize visible upstream nodes reachable through non-blocked hidden nodes.
  const upVisibleCache = new Map<string, Set<string>>();
  const getVisibleUp = (hiddenId: string, active: Set<string>): Set<string> => {
    const cached = upVisibleCache.get(hiddenId);
    if (cached) return cached;
    if (blockedHubs.has(hiddenId) || active.has(hiddenId)) return new Set();
    active.add(hiddenId);
    const out = new Set<string>();
    for (const u of hiddenUp.get(hiddenId) ?? []) {
      if (!isHiddenId.has(u)) {
        out.add(u);
      } else if (!blockedHubs.has(u)) {
        for (const anc of getVisibleUp(u, active)) {
          out.add(anc);
          if (out.size > MAX_BRIDGE_SOURCES_PER_HIDDEN) break;
        }
      }
      if (out.size > MAX_BRIDGE_SOURCES_PER_HIDDEN) {
        blockedHubs.add(hiddenId);
        skippedBridges++;
        active.delete(hiddenId);
        upVisibleCache.set(hiddenId, new Set());
        return upVisibleCache.get(hiddenId)!;
      }
    }
    active.delete(hiddenId);
    upVisibleCache.set(hiddenId, out);
    return out;
  };

  let bridgedCount = 0;
  for (const h of isHiddenId) {
    if (blockedHubs.has(h)) continue;
    const directDown = hiddenDown.get(h);
    if (!directDown?.length) continue;
    const visTargets = directDown.filter((t) => !isHiddenId.has(t));
    if (!visTargets.length) continue;
    const visSources = getVisibleUp(h, new Set());
    if (!visSources.size) continue;
    if (visSources.size * visTargets.length > MAX_BRIDGE_PRODUCT_PER_HIDDEN) {
      skippedBridges++;
      continue;
    }
    for (const u of visSources) {
      for (const v of visTargets) {
        if (u === v) continue;
        const id = `${u}>${v}`;
        if (edges.has(id)) continue;
        if (bridgedCount >= MAX_TOTAL_BRIDGED_EDGES) {
          skippedBridges++;
          return { nodes: visible, edges: [...edges.values()], skippedBridges };
        }
        edges.set(id, { id, from: u, to: v, kind: 'ref', bridged: true });
        bridgedCount++;
      }
    }
  }

  return skippedBridges ? { nodes: visible, edges: [...edges.values()], skippedBridges } : { nodes: visible, edges: [...edges.values()] };
}

export interface Layout {
  pos: Map<string, { x: number; y: number }>;
  labels: { id: string; group: string; count: number; x: number; y: number }[];
  key: string;
}

interface PlacedComponent {
  nodes: GraphNode[];
  positions: { id: string; x: number; y: number }[];
  width: number;
  height: number;
}

/**
 * Fast, cycle-safe left→right layered layout for very large graphs where dagre
 * becomes slow on the webview main thread. Guarantees zero node overlaps.
 */
function layoutComponentFast(nodes: GraphNode[], edges: VEdge[]): PlacedComponent {
  const ids = new Set(nodes.map((n) => n.id));
  const up = new Map<string, string[]>();
  const down = new Map<string, string[]>();
  const indeg = new Map<string, number>();

  for (const n of nodes) {
    indeg.set(n.id, 0);
  }
  for (const e of edges) {
    if (e.from === e.to || !ids.has(e.from) || !ids.has(e.to)) continue;
    (down.get(e.from) ?? down.set(e.from, []).get(e.from)!).push(e.to);
    (up.get(e.to) ?? up.set(e.to, []).get(e.to)!).push(e.from);
    indeg.set(e.to, (indeg.get(e.to) ?? 0) + 1);
  }

  // Kahn topological pass assigns longest-path ranks; leftover cycle nodes get appended safely.
  const rank = new Map<string, number>();
  const queue: string[] = [];
  for (const n of nodes) {
    if ((indeg.get(n.id) ?? 0) === 0) {
      rank.set(n.id, 0);
      queue.push(n.id);
    }
  }
  let head = 0;
  while (head < queue.length) {
    const u = queue[head++];
    const ru = rank.get(u) ?? 0;
    for (const v of down.get(u) ?? []) {
      const nextRank = ru + 1;
      if (nextRank > (rank.get(v) ?? 0)) rank.set(v, nextRank);
      const deg = (indeg.get(v) ?? 0) - 1;
      indeg.set(v, deg);
      if (deg === 0) queue.push(v);
    }
  }
  for (const n of nodes) {
    if (!rank.has(n.id)) {
      let maxParent = -1;
      for (const p of up.get(n.id) ?? []) {
        const rp = rank.get(p);
        if (rp !== undefined && rp > maxParent) maxParent = rp;
      }
      rank.set(n.id, maxParent + 1);
    }
  }

  const layers = new Map<number, GraphNode[]>();
  let maxRank = 0;
  for (const n of nodes) {
    const r = rank.get(n.id) ?? 0;
    if (r > maxRank) maxRank = r;
    const list = layers.get(r);
    if (list) list.push(n);
    else layers.set(r, [n]);
  }

  const rankSep = 90;
  const nodeSep = 22;
  const orderIndex = new Map<string, number>();
  let maxLayerCount = 1;
  for (let r = 0; r <= maxRank; r++) {
    const layer = layers.get(r);
    if (!layer?.length) continue;
    if (r > 0) {
      // One barycenter pass keeps connected nodes vertically aligned.
      layer.sort((a, b) => {
        const avg = (id: string) => {
          const ps = up.get(id);
          if (!ps?.length) return Infinity;
          let sum = 0;
          let cnt = 0;
          for (const p of ps) {
            const idx = orderIndex.get(p);
            if (idx !== undefined) {
              sum += idx;
              cnt++;
            }
          }
          return cnt ? sum / cnt : Infinity;
        };
        return avg(a.id) - avg(b.id) || a.label.localeCompare(b.label) || a.id.localeCompare(b.id);
      });
    } else {
      layer.sort((a, b) => a.label.localeCompare(b.label) || a.id.localeCompare(b.id));
    }
    layer.forEach((n, i) => orderIndex.set(n.id, i));
    if (layer.length > maxLayerCount) maxLayerCount = layer.length;
  }

  const height = maxLayerCount * NODE_H + (maxLayerCount - 1) * nodeSep;
  const positions: { id: string; x: number; y: number }[] = [];
  let maxX = NODE_W;
  for (let r = 0; r <= maxRank; r++) {
    const layer = layers.get(r);
    if (!layer?.length) continue;
    const x = r * (NODE_W + rankSep);
    const layerH = layer.length * NODE_H + (layer.length - 1) * nodeSep;
    const yStart = (height - layerH) / 2;
    layer.forEach((n, i) => {
      positions.push({ id: n.id, x, y: yStart + i * (NODE_H + nodeSep) });
    });
    if (x + NODE_W > maxX) maxX = x + NODE_W;
  }

  return { nodes, positions, width: maxX, height };
}

/**
 * Linked nodes are split into connected components, laid out left→right by dagre
 * independently (fast even for thousands of nodes across many modules), and packed
 * cleanly into rows. Unlinked nodes go in a compact grid below, grouped by purpose.
 */
export function layoutGraph(v: Visible, groupOrder: string[]): Layout {
  const adj = new Map<string, string[]>();
  const edgesByNode = new Map<string, VEdge[]>();
  const connected = new Set<string>();

  for (const e of v.edges) {
    connected.add(e.from);
    connected.add(e.to);
    (adj.get(e.from) ?? adj.set(e.from, []).get(e.from)!).push(e.to);
    (adj.get(e.to) ?? adj.set(e.to, []).get(e.to)!).push(e.from);
    (edgesByNode.get(e.from) ?? edgesByNode.set(e.from, []).get(e.from)!).push(e);
  }

  const nodeById = new Map(v.nodes.map((n) => [n.id, n]));
  const visited = new Set<string>();
  const components: { nodes: GraphNode[]; edges: VEdge[] }[] = [];

  for (const n of v.nodes) {
    if (!connected.has(n.id) || visited.has(n.id)) continue;
    const compNodes: GraphNode[] = [];
    const compEdges: VEdge[] = [];
    const compIds = new Set<string>();
    const stack = [n.id];
    visited.add(n.id);
    while (stack.length) {
      const id = stack.pop()!;
      const node = nodeById.get(id);
      if (node) compNodes.push(node);
      compIds.add(id);
      for (const next of adj.get(id) ?? []) {
        if (!visited.has(next)) {
          visited.add(next);
          stack.push(next);
        }
      }
    }
    for (const id of compIds) {
      for (const e of edgesByNode.get(id) ?? []) {
        if (compIds.has(e.to)) compEdges.push(e);
      }
    }
    components.push({ nodes: compNodes, edges: compEdges });
  }

  components.sort((a, b) => b.nodes.length - a.nodes.length || a.nodes[0].id.localeCompare(b.nodes[0].id));

  const placed: PlacedComponent[] = [];
  let totalArea = 0;
  const useFastAll = connected.size > FAST_LAYOUT_TOTAL_THRESHOLD;

  for (const comp of components) {
    if (useFastAll || comp.nodes.length > FAST_LAYOUT_COMPONENT_THRESHOLD || comp.edges.length > 1000) {
      const fast = layoutComponentFast(comp.nodes, comp.edges);
      totalArea += (fast.width + 64) * (fast.height + 48);
      placed.push(fast);
      continue;
    }

    const g = new dagre.graphlib.Graph();
    const graphCfg: dagre.GraphLabel = { rankdir: 'LR', nodesep: 22, ranksep: 90, marginx: 8, marginy: 8 };
    g.setGraph(graphCfg);
    g.setDefaultEdgeLabel(() => ({}));
    for (const n of comp.nodes) g.setNode(n.id, { width: NODE_W, height: NODE_H });
    for (const e of comp.edges) g.setEdge(e.from, e.to);
    dagre.layout(g);

    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    const raw: { id: string; x: number; y: number }[] = [];
    for (const n of comp.nodes) {
      const p = g.node(n.id);
      const x = p.x - NODE_W / 2;
      const y = p.y - NODE_H / 2;
      raw.push({ id: n.id, x, y });
      if (x < minX) minX = x;
      if (y < minY) minY = y;
      if (x + NODE_W > maxX) maxX = x + NODE_W;
      if (y + NODE_H > maxY) maxY = y + NODE_H;
    }

    const width = Math.max(NODE_W, maxX - minX);
    const height = Math.max(NODE_H, maxY - minY);
    totalArea += (width + 64) * (height + 48);
    placed.push({
      nodes: comp.nodes,
      positions: raw.map((p) => ({ id: p.id, x: p.x - minX, y: p.y - minY })),
      width,
      height,
    });
  }

  const pos = new Map<string, { x: number; y: number }>();
  const COMP_GAP_X = 64;
  const COMP_GAP_Y = 48;
  const maxRowWidth = placed.length <= 1 ? Infinity : Math.max(1800, Math.ceil(Math.sqrt(totalArea * 1.5)));

  let rowX = 0;
  let rowY = 0;
  let rowH = 0;
  let totalH = 0;

  for (const c of placed) {
    if (rowX > 0 && rowX + c.width > maxRowWidth) {
      rowY += rowH + COMP_GAP_Y;
      rowX = 0;
      rowH = 0;
    }
    for (const p of c.positions) {
      pos.set(p.id, { x: rowX + p.x, y: rowY + p.y });
    }
    rowX += c.width + COMP_GAP_X;
    if (c.height > rowH) rowH = c.height;
    if (rowY + rowH > totalH) totalH = rowY + rowH;
  }

  let y = placed.length ? totalH + 60 : 0;

  const unlinkedByGroup = new Map<string, GraphNode[]>();
  for (const n of v.nodes) {
    if (connected.has(n.id)) continue;
    const list = unlinkedByGroup.get(n.group);
    if (list) list.push(n);
    else unlinkedByGroup.set(n.group, [n]);
  }

  const labels: Layout['labels'] = [];
  const GAP_X = 20;
  const GAP_Y = 16;
  for (const group of groupOrder) {
    const members = unlinkedByGroup.get(group);
    if (!members?.length) continue;
    const cols = Math.min(10, Math.max(4, Math.ceil(Math.sqrt(members.length))));
    labels.push({ id: `label:${group}`, group, count: members.length, x: 0, y });
    y += 34;
    members.forEach((n, i) => {
      pos.set(n.id, { x: (i % cols) * (NODE_W + GAP_X), y: y + Math.floor(i / cols) * (NODE_H + GAP_Y) });
    });
    y += Math.ceil(members.length / cols) * (NODE_H + GAP_Y) + 24;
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
