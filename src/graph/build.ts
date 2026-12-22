import * as path from 'node:path';
import { annotateDiagnostics } from './diagnostics';
import rulesJson from './dynatraceRules.json';
import type { GraphData, GraphEdge, GraphNode, GroupInfo, TfBlock, TfvarValue } from './types';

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

const MODULE_META_ATTRS = new Set(['source', 'version', 'providers', 'depends_on', 'count', 'for_each']);

export function groupFor(b: Pick<TfBlock, 'kind' | 'type'>): string {
  if (b.kind === 'resource' && b.type) {
    for (const g of compiled) if (g.res.some((r) => r.test(b.type!))) return g.name;
    return b.type.startsWith('dynatrace_') ? rules.fallbackDynatrace : rules.fallbackOther;
  }
  return compiled.find((g) => g.kinds?.includes(b.kind))?.name ?? rules.fallbackOther;
}

const nodeId = (dir: string, address: string) => `${dir}|${address}`;

export function resolveLocalModuleDir(callerDir: string, source?: string): string | null {
  if (!source || (!source.startsWith('./') && !source.startsWith('../'))) return null;
  const joined = callerDir === '.' ? source : path.posix.join(callerDir, source);
  const norm = path.posix.normalize(joined).replace(/\/+$/, '');
  return norm === '' ? '.' : norm;
}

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

export interface BuildGraphOptions {
  configRefsByDir?: Map<string, string[]>;
  tfvars?: Record<string, TfvarValue[]>;
}

export function buildGraph(input: TfBlock[], options?: BuildGraphOptions): GraphData {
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
    nestedAttrs: b.nestedAttrs,
    multi: b.multi,
    source: b.source,
    bodyHash: b.bodyHash,
  }));

  const edges: GraphEdge[] = [];
  const seen = new Set<string>();
  const addEdge = (from: string, to: string, kind: GraphEdge['kind']) => {
    if (from === to) return;
    const key = `${from}>${to}`;
    if (seen.has(key)) return;
    seen.add(key);
    edges.push({ id: key, from, to, kind });
  };

  for (const b of blocks) {
    const to = nodeId(b.dir, b.id);
    const refSet = new Set(b.refs);
    for (const ref of refSet) {
      const from = nodeId(b.dir, ref);
      if (!byKey.has(from)) continue; // only edges between declared objects in the same module
      addEdge(from, to, 'ref');
    }
    for (const ref of b.dependsOn) {
      if (refSet.has(ref)) continue;
      const from = nodeId(b.dir, ref);
      if (!byKey.has(from)) continue;
      addEdge(from, to, 'depends_on');
    }

    // Wire local module inputs: module.<x> -> <targetDir>|var.<input>
    if (b.kind === 'module') {
      const targetDir = resolveLocalModuleDir(b.dir, b.source);
      if (targetDir) {
        for (const attrKey of Object.keys(b.attrs)) {
          if (MODULE_META_ATTRS.has(attrKey)) continue;
          const varId = nodeId(targetDir, `var.${attrKey}`);
          if (byKey.has(varId)) addEdge(to, varId, 'module');
        }
      }
    }

    // Wire module output references: <targetDir>|output.<out> -> consumer
    if (b.moduleOutputRefs?.length) {
      for (const outRef of b.moduleOutputRefs) {
        const [, modName, outName] = outRef.split('.');
        const modBlock = byKey.get(nodeId(b.dir, `module.${modName}`));
        const targetDir = resolveLocalModuleDir(b.dir, modBlock?.source);
        if (!targetDir) continue;
        const outId = nodeId(targetDir, `output.${outName}`);
        if (byKey.has(outId)) addEdge(outId, to, 'module');
      }
    }
  }

  const diagnosticsSummary = annotateDiagnostics(blocks, nodes, edges, options?.configRefsByDir);
  const groups: GroupInfo[] = rules.groups.map((g) => ({ name: g.name, color: g.color }));
  const dirs = [...new Set(blocks.map((b) => b.dir))].sort();
  return {
    nodes,
    edges,
    groups,
    dirs,
    diagnosticsSummary,
    tfvars: options?.tfvars && Object.keys(options.tfvars).length ? options.tfvars : undefined,
  };
}
