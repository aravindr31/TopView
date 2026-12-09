export type BlockKind = 'resource' | 'data' | 'module' | 'variable' | 'output' | 'local';

/** One declared Terraform object, as found by the parser. */
export interface TfBlock {
  /** Address within its directory, e.g. `dynatrace_alerting.main`, `var.env`, `module.x` */
  id: string;
  kind: BlockKind;
  type?: string;
  name: string;
  /** Workspace-relative directory (a Terraform module = one directory). '.' for the root. */
  dir: string;
  /** Workspace-relative file path (posix separators). */
  file: string;
  line: number; // 1-based
  endLine: number;
  /** Top-level attributes, whitespace-collapsed and truncated for display. */
  attrs: Record<string, string>;
  /** Addresses referenced from expressions (unfiltered; resolved in buildGraph). */
  refs: string[];
  /** Addresses referenced from `depends_on`. */
  dependsOn: string[];
  multi?: 'for_each' | 'count';
  /** Module `source`, for module blocks. */
  source?: string;
}

export interface GraphNode {
  id: string; // `${dir}|${address}`
  label: string;
  sub: string;
  kind: BlockKind;
  group: string;
  dir: string;
  file: string;
  line: number;
  endLine: number;
  attrs: Record<string, string>;
  multi?: 'for_each' | 'count';
  source?: string;
}

/** `from` is the dependency (upstream); `to` is the thing that references it. */
export interface GraphEdge {
  id: string;
  from: string;
  to: string;
  kind: 'ref' | 'depends_on';
}

export interface GroupInfo {
  name: string;
  color: string;
}

export interface GraphData {
  nodes: GraphNode[];
  edges: GraphEdge[];
  groups: GroupInfo[];
  dirs: string[];
}
