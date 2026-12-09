import type {
  AttrDiff,
  EdgeDiffStatus,
  GraphData,
  GraphEdge,
  GraphNode,
  NodeDiff,
  NodeDiffStatus,
} from './types';

function diffAttrs(before: Record<string, string>, after: Record<string, string>): AttrDiff[] {
  const keys = [...new Set([...Object.keys(before), ...Object.keys(after)])].sort();
  const diffs: AttrDiff[] = [];
  for (const key of keys) {
    const hasBefore = Object.prototype.hasOwnProperty.call(before, key);
    const hasAfter = Object.prototype.hasOwnProperty.call(after, key);
    if (!hasBefore && hasAfter) {
      diffs.push({ key, kind: 'added', after: after[key] });
    } else if (hasBefore && !hasAfter) {
      diffs.push({ key, kind: 'removed', before: before[key] });
    } else if (before[key] !== after[key]) {
      diffs.push({ key, kind: 'changed', before: before[key], after: after[key] });
    }
  }
  return diffs;
}

/**
 * Compare two Terraform dependency graphs (`base` -> `target`) and propagate
 * downstream blast-radius impact from every added, removed, or modified node.
 */
export function diffGraphs(base: GraphData, target: GraphData, baseRef: string, targetRef: string): GraphData {
  const baseById = new Map(base.nodes.map((n) => [n.id, n]));
  const targetById = new Map(target.nodes.map((n) => [n.id, n]));
  const allIds = [...new Set([...targetById.keys(), ...baseById.keys()])];

  const nodes: GraphNode[] = [];
  for (const id of allIds) {
    const b = baseById.get(id);
    const t = targetById.get(id);

    if (!b && t) {
      nodes.push({ ...t, diff: { status: 'added' } });
      continue;
    }
    if (b && !t) {
      nodes.push({
        ...b,
        diff: { status: 'removed', baseFile: b.file, baseLine: b.line },
      });
      continue;
    }
    if (!b || !t) continue;

    const attrDiffs = diffAttrs(
      { ...b.nestedAttrs, ...b.attrs },
      { ...t.nestedAttrs, ...t.attrs },
    );
    const multiChanged = b.multi !== t.multi ? { before: b.multi, after: t.multi } : undefined;
    const sourceChanged = b.source !== t.source ? { before: b.source, after: t.source } : undefined;
    const fileChanged = b.file !== t.file ? { before: b.file, after: t.file } : undefined;
    const bodyChanged = b.bodyHash && t.bodyHash ? b.bodyHash !== t.bodyHash : false;
    const nestedChanged = bodyChanged && attrDiffs.length === 0 && !multiChanged && !sourceChanged;
    const modified = attrDiffs.length > 0 || !!multiChanged || !!sourceChanged || !!fileChanged || bodyChanged;

    const diff: NodeDiff = {
      status: modified ? 'modified' : 'unchanged',
      baseFile: b.file,
      baseLine: b.line,
    };
    if (attrDiffs.length) diff.attrDiffs = attrDiffs;
    if (nestedChanged) diff.nestedChanged = true;
    if (multiChanged) diff.multiChanged = multiChanged;
    if (sourceChanged) diff.sourceChanged = sourceChanged;
    if (fileChanged) diff.fileChanged = fileChanged;

    nodes.push({ ...t, diff });
  }

  nodes.sort((a, b) => a.dir.localeCompare(b.dir) || a.file.localeCompare(b.file) || a.line - b.line || a.id.localeCompare(b.id));

  const baseEdges = new Map(base.edges.map((e) => [e.id, e]));
  const targetEdges = new Map(target.edges.map((e) => [e.id, e]));
  const allEdgeIds = [...new Set([...targetEdges.keys(), ...baseEdges.keys()])];

  const edges: GraphEdge[] = [];
  for (const id of allEdgeIds) {
    const be = baseEdges.get(id);
    const te = targetEdges.get(id);
    let diffStatus: EdgeDiffStatus = 'unchanged';
    if (!be && te) diffStatus = 'added';
    else if (be && !te) diffStatus = 'removed';
    const edge = (te ?? be)!;
    edges.push({ ...edge, diffStatus });
  }

  // Propagate downstream impact across the combined graph so changes to
  // variables, locals, removed blocks, or modified resources surface their blast radius.
  const downstream = new Map<string, string[]>();
  for (const e of edges) {
    const list = downstream.get(e.from);
    if (list) list.push(e.to);
    else downstream.set(e.from, [e.to]);
  }

  const impactedBy = new Map<string, string[]>();
  const impactCount = new Map<string, number>();
  const directChanges = nodes.filter((n) => n.diff && n.diff.status !== 'unchanged');

  for (const seed of directChanges) {
    const seen = new Set<string>([seed.id]);
    const stack = [...(downstream.get(seed.id) ?? [])];
    let reached = 0;
    while (stack.length) {
      const cur = stack.pop()!;
      if (seen.has(cur)) continue;
      seen.add(cur);
      reached++;
      const list = impactedBy.get(cur);
      if (list) list.push(seed.id);
      else impactedBy.set(cur, [seed.id]);
      for (const next of downstream.get(cur) ?? []) {
        if (!seen.has(next)) stack.push(next);
      }
    }
    if (reached > 0) impactCount.set(seed.id, reached);
  }

  const counts: Record<NodeDiffStatus, number> = {
    added: 0,
    removed: 0,
    modified: 0,
    impacted: 0,
    unchanged: 0,
  };

  for (const n of nodes) {
    if (!n.diff) continue;
    const sources = impactedBy.get(n.id);
    if (sources?.length) n.diff.impactedBy = sources;
    if (n.diff.status === 'unchanged' && sources?.length) {
      n.diff.status = 'impacted';
    }
    const count = impactCount.get(n.id);
    if (count) n.diff.impactCount = count;
    counts[n.diff.status]++;
  }

  const groups = target.groups.length ? target.groups : base.groups;
  const dirs = [...new Set(nodes.map((n) => n.dir))].sort();
  return {
    nodes,
    edges,
    groups,
    dirs,
    tfvars: target.tfvars,
    diagnosticsSummary: target.diagnosticsSummary,
    compare: { baseRef, targetRef, counts },
  };
}
