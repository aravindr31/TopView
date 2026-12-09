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
  /** Flattened nested block attributes (`rules.rule.delay_in_minutes`), used for search & exact diffs. */
  nestedAttrs?: Record<string, string>;
  /** Addresses referenced from expressions (unfiltered; resolved in buildGraph). */
  refs: string[];
  /** Module output references (`module.<name>.<output>`), used for cross-module wiring. */
  moduleOutputRefs?: string[];
  /** Addresses referenced from `depends_on`. */
  dependsOn: string[];
  multi?: 'for_each' | 'count';
  /** Module `source`, for module blocks. */
  source?: string;
  /** Content hash of the block body (comments/outer whitespace normalized) for diffing. */
  bodyHash?: string;
}

export type NodeDiffStatus = 'added' | 'removed' | 'modified' | 'impacted' | 'unchanged';
export type EdgeDiffStatus = 'added' | 'removed' | 'unchanged';

export interface AttrDiff {
  key: string;
  kind: 'added' | 'removed' | 'changed';
  before?: string;
  after?: string;
}

export interface NodeDiff {
  status: NodeDiffStatus;
  attrDiffs?: AttrDiff[];
  nestedChanged?: boolean;
  fileChanged?: { before: string; after: string };
  multiChanged?: { before?: string; after?: string };
  sourceChanged?: { before?: string; after?: string };
  /** Direct changed node IDs upstream of this node. */
  impactedBy?: string[];
  /** Number of downstream nodes affected by this direct change. */
  impactCount?: number;
  baseFile?: string;
  baseLine?: number;
}

export type DiagnosticKind = 'unused' | 'brokenRef' | 'cycle';

export interface NodeDiagnostic {
  kind: DiagnosticKind;
  message: string;
  ref?: string;
}

export type PlanAction = 'create' | 'update' | 'replace' | 'delete' | 'impacted' | 'no-op';

export interface PlanNodeInfo {
  action: PlanAction;
  instances: number;
  attrDiffs?: AttrDiff[];
  impactedBy?: string[];
  impactCount?: number;
}

export interface PlanMeta {
  fileName: string;
  counts: Record<PlanAction, number>;
}

export interface TfvarValue {
  file: string;
  value: string;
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
  nestedAttrs?: Record<string, string>;
  multi?: 'for_each' | 'count';
  source?: string;
  bodyHash?: string;
  diff?: NodeDiff;
  diagnostics?: NodeDiagnostic[];
  plan?: PlanNodeInfo;
}

/** `from` is the dependency (upstream); `to` is the thing that references it. */
export interface GraphEdge {
  id: string;
  from: string;
  to: string;
  kind: 'ref' | 'depends_on' | 'module';
  diffStatus?: EdgeDiffStatus;
}

export interface GroupInfo {
  name: string;
  color: string;
}

export interface CompareMeta {
  baseRef: string;
  targetRef: string;
  counts: Record<NodeDiffStatus, number>;
}

export interface GraphData {
  nodes: GraphNode[];
  edges: GraphEdge[];
  groups: GroupInfo[];
  dirs: string[];
  compare?: CompareMeta;
  tfvars?: Record<string, TfvarValue[]>;
  diagnosticsSummary?: Record<DiagnosticKind, number>;
  plan?: PlanMeta;
}
