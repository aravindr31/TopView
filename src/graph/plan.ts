import { resolveLocalModuleDir } from './build';
import type { AttrDiff, GraphData, GraphNode, PlanAction, PlanNodeInfo } from './types';

interface RawPlanChange {
  actions?: string[];
  before?: Record<string, unknown> | null;
  after?: Record<string, unknown> | null;
  after_unknown?: Record<string, unknown> | boolean | null;
}

interface RawResourceChange {
  address?: string;
  module_address?: string;
  mode?: string;
  type?: string;
  name?: string;
  change?: RawPlanChange;
}

const ACTION_PRIORITY: Record<PlanAction, number> = {
  replace: 5,
  delete: 4,
  create: 3,
  update: 2,
  impacted: 1,
  'no-op': 0,
};

function mapActions(actions: string[] | undefined): PlanAction {
  if (!actions?.length) return 'no-op';
  const hasCreate = actions.includes('create');
  const hasDelete = actions.includes('delete');
  if (hasCreate && hasDelete) return 'replace';
  if (hasCreate) return 'create';
  if (hasDelete) return 'delete';
  if (actions.includes('update')) return 'update';
  return 'no-op';
}

function formatPlanVal(v: unknown): string {
  if (v === undefined) return 'null';
  const s = typeof v === 'string' ? JSON.stringify(v) : JSON.stringify(v);
  return s.length > 160 ? s.slice(0, 160) + '…' : s;
}

function computePlanAttrDiffs(change: RawPlanChange | undefined): AttrDiff[] {
  if (!change) return [];
  const before = change.before ?? {};
  const after = change.after ?? {};
  const unknown =
    change.after_unknown && typeof change.after_unknown === 'object' && !Array.isArray(change.after_unknown)
      ? (change.after_unknown as Record<string, unknown>)
      : {};

  const keys = [...new Set([...Object.keys(before), ...Object.keys(after), ...Object.keys(unknown)])].sort();
  const diffs: AttrDiff[] = [];

  for (const key of keys) {
    const bVal = before[key];
    const aVal = after[key];
    const isUnknown = unknown[key] === true;
    const hasB = bVal !== undefined && bVal !== null;
    const hasA = (aVal !== undefined && aVal !== null) || isUnknown;
    const aStr = isUnknown && (aVal === undefined || aVal === null) ? '(known after apply)' : formatPlanVal(aVal);
    const bStr = formatPlanVal(bVal);

    if (!hasB && hasA) {
      diffs.push({ key, kind: 'added', after: aStr });
    } else if (hasB && !hasA) {
      diffs.push({ key, kind: 'removed', before: bStr });
    } else if (hasB && hasA && (isUnknown || JSON.stringify(bVal) !== JSON.stringify(aVal))) {
      diffs.push({ key, kind: 'changed', before: bStr, after: aStr });
    }
    if (diffs.length >= 25) break;
  }
  return diffs;
}

function resolveModuleDir(byId: Map<string, GraphNode>, moduleAddress?: string): string | null {
  if (!moduleAddress) return '.';
  const parts = moduleAddress.split('.').filter((p) => p !== 'module');
  let curDir = '.';
  for (const rawPart of parts) {
    const modName = rawPart.replace(/\[.*\]$/, '');
    const modNode = byId.get(`${curDir}|module.${modName}`);
    if (!modNode) return null;
    const nextDir = resolveLocalModuleDir(curDir, modNode.source);
    if (!nextDir) return null;
    curDir = nextDir;
  }
  return curDir;
}

/**
 * Overlay a `terraform show -json <plan>` output onto an existing GraphData,
 * highlighting planned actions and downstream impacted nodes.
 */
export function applyPlanOverlay(graph: GraphData, rawJson: string, fileName: string): GraphData {
  let parsed: { resource_changes?: RawResourceChange[] };
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    throw new Error(`Could not parse ${fileName} as JSON.`);
  }
  if (!parsed || !Array.isArray(parsed.resource_changes)) {
    throw new Error(
      `Not a Terraform plan JSON file (missing resource_changes). Generate it with: terraform show -json tfplan > tfplan.json`,
    );
  }

  const byNodeId = new Map<string, PlanNodeInfo>();
  const graphById = new Map(graph.nodes.map((n) => [n.id, n]));

  for (const rc of parsed.resource_changes) {
    if (!rc.type || !rc.name) continue;
    const dir = resolveModuleDir(graphById, rc.module_address);
    if (!dir) continue;
    const addr = rc.mode === 'data' ? `data.${rc.type}.${rc.name}` : `${rc.type}.${rc.name}`;
    const nodeId = `${dir}|${addr}`;
    const action = mapActions(rc.change?.actions);
    const attrDiffs = action === 'no-op' ? [] : computePlanAttrDiffs(rc.change);

    const prev = byNodeId.get(nodeId);
    if (!prev) {
      byNodeId.set(nodeId, {
        action,
        instances: 1,
        attrDiffs: attrDiffs.length ? attrDiffs : undefined,
      });
    } else {
      prev.instances += 1;
      if (ACTION_PRIORITY[action] > ACTION_PRIORITY[prev.action]) prev.action = action;
      if (!prev.attrDiffs?.length && attrDiffs.length) prev.attrDiffs = attrDiffs;
    }
  }

  // Propagate downstream impact from any planned direct change.
  const downstream = new Map<string, string[]>();
  for (const e of graph.edges) {
    const list = downstream.get(e.from);
    if (list) list.push(e.to);
    else downstream.set(e.from, [e.to]);
  }

  const impactedBy = new Map<string, string[]>();
  const impactCount = new Map<string, number>();
  for (const [seedId, info] of byNodeId) {
    if (info.action === 'no-op') continue;
    const seen = new Set<string>([seedId]);
    const stack = [...(downstream.get(seedId) ?? [])];
    let reached = 0;
    while (stack.length) {
      const cur = stack.pop()!;
      if (seen.has(cur)) continue;
      seen.add(cur);
      reached++;
      const list = impactedBy.get(cur);
      if (list) list.push(seedId);
      else impactedBy.set(cur, [seedId]);
      for (const next of downstream.get(cur) ?? []) {
        if (!seen.has(next)) stack.push(next);
      }
    }
    if (reached > 0) impactCount.set(seedId, reached);
  }

  const counts: Record<PlanAction, number> = {
    create: 0,
    update: 0,
    replace: 0,
    delete: 0,
    impacted: 0,
    'no-op': 0,
  };

  const nodes: GraphNode[] = graph.nodes.map((n) => {
    const base = byNodeId.get(n.id);
    const sources = impactedBy.get(n.id);
    const count = impactCount.get(n.id);
    let plan: PlanNodeInfo;

    if (base && base.action !== 'no-op') {
      plan = {
        ...base,
        impactedBy: sources,
        impactCount: count,
      };
    } else if (sources?.length) {
      plan = {
        action: 'impacted',
        instances: base?.instances ?? 1,
        impactedBy: sources,
      };
    } else {
      plan = {
        action: 'no-op',
        instances: base?.instances ?? 1,
      };
    }
    counts[plan.action]++;
    return { ...n, plan };
  });

  return {
    ...graph,
    nodes,
    plan: { fileName, counts },
  };
}
