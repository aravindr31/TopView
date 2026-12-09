import rulesJson from './dynatraceRules.json';
import type { GraphData, GraphEdge, GraphNode, GroupInfo, TfBlock } from './types';

interface RuleGroup {
  name: string;
  color: string;
  match?: string[];
  kinds?: string[];
}
interface RuleFile {
  fallbackDynatrace: string;
  fallbackOther: string;
  groups: RuleGroup[];
}

const rules = rulesJson as RuleFile;
const compiled = rules.groups.map((g) => ({ ...g, res: (g.match ?? []).map((m) => new RegExp(m)) }));

export function groupFor(b: Pick<TfBlock, 'kind' | 'type'>): string {
  if (b.kind === 'resource' && b.type) {
    for (const g of compiled) if (g.res.some((r) => r.test(b.type!))) return g.name;
    return b.type.startsWith('dynatrace_') ? rules.fallbackDynatrace : rules.fallbackOther;
  }
  return compiled.find((g) => g.kinds?.includes(b.kind))?.name ?? rules.fallbackOther;
}

const nodeId = (dir: string, address: string) => `${dir}|${address}`;

function describe(b: TfBlock): { label: string; sub: string } {
  switch (b.kind) {
    case 'resource':
      return { label: b.name, sub: b.type ?? '' };
    case 'data':
      return { label: b.name, sub: `data.${b.type}` };
    case 'module':
      return { label: b.name, sub: `module ${b.source ?? ''}`.trim() };
    default:
      return { label: b.name, sub: b.kind };
  }
}

export function buildGraph(input: TfBlock[]): GraphData {
  const blocks = [...input].sort(
    (a, b) => a.dir.localeCompare(b.dir) || a.file.localeCompare(b.file) || a.line - b.line,
  );

  const byKey = new Map<string, TfBlock>();
  for (const b of blocks) byKey.set(nodeId(b.dir, b.id), b);

  const nodes: GraphNode[] = blocks.map((b) => ({
    id: nodeId(b.dir, b.id),
    ...describe(b),
    kind: b.kind,
    group: groupFor(b),
    dir: b.dir,
    file: b.file,
    line: b.line,
    endLine: b.endLine,
    attrs: b.attrs,
    multi: b.multi,
    source: b.source,
    bodyHash: b.bodyHash,
  }));

  const edges: GraphEdge[] = [];
  const seen = new Set<string>();
  for (const b of blocks) {
    const to = nodeId(b.dir, b.id);
    const explicit = new Set(b.dependsOn);
    for (const ref of new Set([...b.refs, ...b.dependsOn])) {
      const from = nodeId(b.dir, ref);
      if (from === to || !byKey.has(from)) continue;
      const key = `${from}>${to}`;
      if (seen.has(key)) continue;
      seen.add(key);
      edges.push({ id: key, from, to, kind: explicit.has(ref) && !b.refs.includes(ref) ? 'depends_on' : 'ref' });
    }
  }

  const groups: GroupInfo[] = rules.groups.map((g) => ({ name: g.name, color: g.color }));
  const dirs = [...new Set(blocks.map((b) => b.dir))].sort();
  return { nodes, edges, groups, dirs };
}
