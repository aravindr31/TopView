import type { DiagnosticKind, GraphEdge, GraphNode, NodeDiagnostic, TfBlock } from './types';

const nodeId = (dir: string, address: string) => `${dir}|${address}`;

function isLikelyTfRef(ref: string, explicitDependsOn: boolean): boolean {
  if (explicitDependsOn) return true;
  if (
    ref.startsWith('var.') ||
    ref.startsWith('local.') ||
    ref.startsWith('module.') ||
    ref.startsWith('data.')
  ) {
    return true;
  }
  const dot = ref.indexOf('.');
  return dot > 0 && ref.slice(0, dot).includes('_');
}

function findCycleNodes(nodeIds: string[], edges: GraphEdge[]): Set<string> {
  const adj = new Map<string, string[]>();
  for (const e of edges) {
    const list = adj.get(e.from);
    if (list) list.push(e.to);
    else adj.set(e.from, [e.to]);
  }

  let index = 0;
  const indices = new Map<string, number>();
  const lowlink = new Map<string, number>();
  const onStack = new Set<string>();
  const stack: string[] = [];
  const inCycle = new Set<string>();

  const strongConnect = (v: string) => {
    indices.set(v, index);
    lowlink.set(v, index);
    index++;
    stack.push(v);
    onStack.add(v);

    for (const w of adj.get(v) ?? []) {
      if (w === v) inCycle.add(v);
      if (!indices.has(w)) {
        strongConnect(w);
        lowlink.set(v, Math.min(lowlink.get(v)!, lowlink.get(w)!));
      } else if (onStack.has(w)) {
        lowlink.set(v, Math.min(lowlink.get(v)!, indices.get(w)!));
      }
    }

    if (lowlink.get(v) === indices.get(v)) {
      const scc: string[] = [];
      let w: string;
      do {
        w = stack.pop()!;
        onStack.delete(w);
        scc.push(w);
      } while (w !== v);
      if (scc.length > 1) {
        for (const id of scc) inCycle.add(id);
      }
    }
  };

  for (const id of nodeIds) {
    if (!indices.has(id)) strongConnect(id);
  }
  return inCycle;
}

export function annotateDiagnostics(
  blocks: TfBlock[],
  nodes: GraphNode[],
  edges: GraphEdge[],
  configRefsByDir?: Map<string, string[]>,
): Record<DiagnosticKind, number> {
  const byKey = new Set(nodes.map((n) => n.id));
  const outgoing = new Set(edges.map((e) => e.from));
  const usedInConfig = new Set<string>();
  if (configRefsByDir) {
    for (const [dir, refs] of configRefsByDir) {
      for (const r of refs) usedInConfig.add(nodeId(dir, r));
    }
  }

  const diagsByNode = new Map<string, NodeDiagnostic[]>();
  const pushDiag = (id: string, d: NodeDiagnostic) => {
    const list = diagsByNode.get(id);
    if (list) list.push(d);
    else diagsByNode.set(id, [d]);
  };

  for (const b of blocks) {
    const id = nodeId(b.dir, b.id);
    const missing = new Set<string>();
    for (const r of b.refs) {
      if (isLikelyTfRef(r, false) && !byKey.has(nodeId(b.dir, r))) missing.add(r);
    }
    for (const r of b.dependsOn) {
      if (isLikelyTfRef(r, true) && !byKey.has(nodeId(b.dir, r))) missing.add(r);
    }
    for (const ref of missing) {
      pushDiag(id, { kind: 'brokenRef', ref, message: `Unresolved reference: ${ref}` });
    }
  }

  for (const n of nodes) {
    if (
      (n.kind === 'variable' || n.kind === 'local' || n.kind === 'data') &&
      !outgoing.has(n.id) &&
      !usedInConfig.has(n.id)
    ) {
      pushDiag(n.id, {
        kind: 'unused',
        message: `Unused ${n.kind === 'data' ? 'data source' : n.kind}`,
      });
    }
  }

  const cycleNodes = findCycleNodes(
    nodes.map((n) => n.id),
    edges,
  );
  for (const id of cycleNodes) {
    pushDiag(id, { kind: 'cycle', message: 'Part of a dependency cycle' });
  }

  const summary: Record<DiagnosticKind, number> = { unused: 0, brokenRef: 0, cycle: 0 };
  for (const n of nodes) {
    const list = diagsByNode.get(n.id);
    if (!list?.length) continue;
    n.diagnostics = list;
    const kinds = new Set(list.map((d) => d.kind));
    for (const k of kinds) summary[k]++;
  }
  return summary;
}
