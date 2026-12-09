import type { Layout, Visible } from '../../webview/graph';
import type { GraphData, GraphNode } from './types';

const escapeMermaid = (s: string) => s.replace(/"/g, "'").replace(/[\r\n]+/g, ' ');
const escapeXml = (s: string) =>
  s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

const clipLabel = (s: string, max = 32) => (s.length > max ? s.slice(0, max - 1) + '…' : s);

export function toMermaid(
  nodes: GraphNode[],
  edges: { from: string; to: string; kind: string; bridged?: boolean }[],
): string {
  const idMap = new Map<string, string>();
  nodes.forEach((n, i) => idMap.set(n.id, `n${i}`));

  const lines: string[] = ['flowchart LR'];
  for (const n of nodes) {
    const mid = idMap.get(n.id)!;
    const text = escapeMermaid(`${n.label}\\n${n.sub}`);
    lines.push(`  ${mid}["${text}"]`);
  }

  for (const e of edges) {
    const a = idMap.get(e.from);
    const b = idMap.get(e.to);
    if (!a || !b) continue;
    const arrow = e.kind === 'depends_on' || e.bridged ? '-.->' : '-->';
    lines.push(`  ${a} ${arrow} ${b}`);
  }

  const classes: Record<string, string[]> = {
    added: [],
    modified: [],
    removed: [],
    impacted: [],
  };
  for (const n of nodes) {
    const mid = idMap.get(n.id)!;
    const st = n.diff?.status;
    if (st && st !== 'unchanged') classes[st]?.push(mid);
    else if (n.plan && n.plan.action !== 'no-op') {
      if (n.plan.action === 'create') classes.added.push(mid);
      else if (n.plan.action === 'update' || n.plan.action === 'replace') classes.modified.push(mid);
      else if (n.plan.action === 'delete') classes.removed.push(mid);
      else if (n.plan.action === 'impacted') classes.impacted.push(mid);
    }
  }

  if (classes.added.length) {
    lines.push('  classDef added stroke:#4ec970,stroke-width:2px');
    lines.push(`  class ${classes.added.join(',')} added`);
  }
  if (classes.modified.length) {
    lines.push('  classDef modified stroke:#e5a13a,stroke-width:2px');
    lines.push(`  class ${classes.modified.join(',')} modified`);
  }
  if (classes.removed.length) {
    lines.push('  classDef removed stroke:#f16c6c,stroke-dasharray:5 4,stroke-width:2px');
    lines.push(`  class ${classes.removed.join(',')} removed`);
  }
  if (classes.impacted.length) {
    lines.push('  classDef impacted stroke:#4aa8e0,stroke-width:2px');
    lines.push(`  class ${classes.impacted.join(',')} impacted`);
  }

  return lines.join('\n');
}

export function toPrImpactMarkdown(graph: GraphData): string {
  const byId = new Map(graph.nodes.map((n) => [n.id, n]));
  const lines: string[] = [];

  if (graph.compare) {
    const base = graph.compare.baseRef === '__WORKING__' ? 'Working Tree' : graph.compare.baseRef;
    const target = graph.compare.targetRef === '__WORKING__' ? 'Working Tree' : graph.compare.targetRef;
    const c = graph.compare.counts;
    lines.push(`## Terraform Impact Summary (\`${base}\` ↔ \`${target}\`)`, '');
    lines.push(
      `- **Added:** ${c.added}  |  **Modified:** ${c.modified}  |  **Removed:** ${c.removed}  |  **Impacted downstream:** ${c.impacted}`,
      '',
    );

    const direct = graph.nodes.filter((n) => n.diff && n.diff.status !== 'unchanged' && n.diff.status !== 'impacted');
    const impacted = graph.nodes.filter((n) => n.diff?.status === 'impacted');

    if (direct.length) {
      lines.push('### Direct Changes');
      for (const n of direct) {
        const tag = n.diff!.status.toUpperCase();
        const blast = n.diff!.impactCount ? ` — impacts ${n.diff!.impactCount} downstream` : '';
        lines.push(`- **[${tag}]** \`${n.id}\` (\`${n.file}:${n.line}\`)${blast}`);
        for (const a of n.diff!.attrDiffs ?? []) {
          if (a.kind === 'changed') lines.push(`  - \`${a.key}\`: \`${a.before}\` → \`${a.after}\``);
          else if (a.kind === 'added') lines.push(`  - + \`${a.key}\` = \`${a.after}\``);
          else lines.push(`  - - \`${a.key}\` (was \`${a.before}\`)`);
        }
        if (n.diff!.nestedChanged) lines.push('  - Nested block configuration changed');
      }
      lines.push('');
    }

    if (impacted.length) {
      lines.push('### Downstream Blast Radius');
      for (const n of impacted) {
        const sources = (n.diff?.impactedBy ?? [])
          .map((id) => byId.get(id))
          .filter((x): x is GraphNode => !!x)
          .map((x) => `\`${x.label}\``)
          .join(', ');
        lines.push(`- \`${n.id}\` (\`${n.file}:${n.line}\`) ← impacted by ${sources}`);
      }
      lines.push('');
    }

    const affected = graph.nodes.filter((n) => n.diff && n.diff.status !== 'unchanged');
    const affectedIds = new Set(affected.map((n) => n.id));
    const affectedEdges = graph.edges.filter((e) => affectedIds.has(e.from) && affectedIds.has(e.to));
    if (affected.length) {
      lines.push('### Impact Graph', '```mermaid', toMermaid(affected, affectedEdges), '```');
    }
    return lines.join('\n');
  }

  if (graph.plan) {
    const c = graph.plan.counts;
    lines.push(`## Terraform Plan Impact (\`${graph.plan.fileName}\`)`, '');
    lines.push(
      `- **Create:** ${c.create}  |  **Update:** ${c.update}  |  **Replace:** ${c.replace}  |  **Delete:** ${c.delete}  |  **Impacted downstream:** ${c.impacted}`,
      '',
    );
    const affected = graph.nodes.filter((n) => n.plan && n.plan.action !== 'no-op');
    for (const n of affected) {
      lines.push(`- **[${n.plan!.action.toUpperCase()}]** \`${n.id}\` (\`${n.file}:${n.line}\`)`);
    }
    const affectedIds = new Set(affected.map((n) => n.id));
    const affectedEdges = graph.edges.filter((e) => affectedIds.has(e.from) && affectedIds.has(e.to));
    if (affected.length) {
      lines.push('', '```mermaid', toMermaid(affected, affectedEdges), '```');
    }
    return lines.join('\n');
  }

  lines.push('## Terraform Dependency Graph', '', '```mermaid', toMermaid(graph.nodes, graph.edges), '```');
  return lines.join('\n');
}

const DIFF_BORDER: Record<string, string> = {
  added: '#4ec970',
  modified: '#e5a13a',
  removed: '#f16c6c',
  impacted: '#4aa8e0',
};

const PLAN_BORDER: Record<string, string> = {
  create: '#4ec970',
  update: '#e5a13a',
  replace: '#e5783a',
  delete: '#f16c6c',
  impacted: '#4aa8e0',
};

export function toSvg(
  visible: Visible,
  layout: Layout,
  colors: Map<string, string>,
  inCompare: boolean,
  inPlan: boolean,
): string {
  const W = 232;
  const H = 60;
  const pad = 24;

  let minX = 0;
  let minY = 0;
  let maxX = 400;
  let maxY = 200;

  if (visible.nodes.length || layout.labels.length) {
    minX = Infinity;
    minY = Infinity;
    maxX = -Infinity;
    maxY = -Infinity;
    for (const n of visible.nodes) {
      const p = layout.pos.get(n.id);
      if (!p) continue;
      minX = Math.min(minX, p.x);
      minY = Math.min(minY, p.y);
      maxX = Math.max(maxX, p.x + W);
      maxY = Math.max(maxY, p.y + H);
    }
    for (const l of layout.labels) {
      minX = Math.min(minX, l.x);
      minY = Math.min(minY, l.y);
      maxX = Math.max(maxX, l.x + 260);
      maxY = Math.max(maxY, l.y + 24);
    }
  }

  const width = Math.max(200, Math.ceil(maxX - minX + pad * 2));
  const height = Math.max(120, Math.ceil(maxY - minY + pad * 2));
  const ox = pad - minX;
  const oy = pad - minY;

  const out: string[] = [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">`,
    `<defs><marker id="arrow" markerWidth="10" markerHeight="10" refX="8" refY="3" orient="auto" markerUnits="strokeWidth"><path d="M0,0 L0,6 L9,3 z" fill="#888"/></marker></defs>`,
    `<rect width="100%" height="100%" fill="#1e1e1e"/>`,
  ];

  for (const e of visible.edges) {
    const fp = layout.pos.get(e.from);
    const tp = layout.pos.get(e.to);
    if (!fp || !tp) continue;
    const x1 = fp.x + ox + W;
    const y1 = fp.y + oy + H / 2;
    const x2 = tp.x + ox;
    const y2 = tp.y + oy + H / 2;
    const mx = (x1 + x2) / 2;
    const stroke =
      e.diffStatus === 'added' ? '#4ec970' : e.diffStatus === 'removed' ? '#f16c6c' : '#7b8491';
    const dash = e.kind === 'depends_on' || e.bridged || e.diffStatus === 'removed' ? ' stroke-dasharray="5 4"' : '';
    out.push(
      `<path d="M ${x1} ${y1} C ${mx} ${y1}, ${mx} ${y2}, ${x2} ${y2}" fill="none" stroke="${stroke}" stroke-width="1.5"${dash} marker-end="url(#arrow)"/>`,
    );
  }

  for (const l of layout.labels) {
    const color = colors.get(l.group) ?? '#888';
    const x = l.x + ox;
    const y = l.y + oy + 14;
    out.push(
      `<circle cx="${x + 4}" cy="${y - 4}" r="4" fill="${color}"/>`,
      `<text x="${x + 14}" y="${y}" fill="#e0e0e0" font-family="sans-serif" font-size="12" font-weight="600">${escapeXml(`${l.group} (${l.count} not linked)`)}</text>`,
    );
  }

  for (const n of visible.nodes) {
    const p = layout.pos.get(n.id);
    if (!p) continue;
    const x = p.x + ox;
    const y = p.y + oy;
    const accent = colors.get(n.group) ?? '#888';
    let border = '#3c3c3c';
    if (inCompare && n.diff && n.diff.status !== 'unchanged') border = DIFF_BORDER[n.diff.status] ?? border;
    else if (inPlan && n.plan && n.plan.action !== 'no-op') border = PLAN_BORDER[n.plan.action] ?? border;
    const dash = n.diff?.status === 'removed' || n.plan?.action === 'delete' ? ' stroke-dasharray="5 4"' : '';

    out.push(
      `<g transform="translate(${x},${y})">`,
      `<rect width="${W}" height="${H}" rx="4" fill="#252526" stroke="${border}" stroke-width="1.4"${dash}/>`,
      `<rect width="5" height="${H}" rx="2" fill="${accent}"/>`,
      `<text x="14" y="25" fill="#f0f0f0" font-family="sans-serif" font-size="13" font-weight="600">${escapeXml(clipLabel(n.label, 25))}</text>`,
      `<text x="14" y="43" fill="#9da5b4" font-family="monospace" font-size="11">${escapeXml(clipLabel(n.sub, 30))}</text>`,
      `</g>`,
    );
  }

  out.push('</svg>');
  return out.join('\n');
}
