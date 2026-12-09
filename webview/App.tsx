import { Component, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import {
  Background,
  Controls,
  Handle,
  MarkerType,
  MiniMap,
  Position,
  ReactFlow,
  ReactFlowProvider,
  useReactFlow,
  type Edge,
  type Node,
  type NodeProps,
} from '@xyflow/react';
import { toMermaid, toPrImpactMarkdown, toSvg } from '../src/graph/export';
import type { GraphData, GraphNode, NodeDiffStatus, PlanAction } from '../src/graph/types';
import { NODE_H, NODE_W, filterGraph, layoutGraph, relatedTo } from './graph';

declare function acquireVsCodeApi(): {
  postMessage(message: unknown): void;
  getState(): any;
  setState(state: unknown): void;
};
const vscode = acquireVsCodeApi();

const WORKING_TREE_REF = '__WORKING__';

type BranchInfo = { name: string; kind: 'local' | 'remote'; isCurrent: boolean };
type BranchesInfo = { isRepo: boolean; currentBranch: string | null; branches: BranchInfo[] };

type NodeState = 'normal' | 'selected' | 'related' | 'dim';
type TfData = { n: GraphNode; color: string; state: NodeState; inCompare: boolean; inPlan: boolean };
type LabelData = { text: string; color: string };
type TfFlowNode = Node<TfData, 'tf'>;
type LabelFlowNode = Node<LabelData, 'label'>;

const DIFF_LABELS: Record<Exclude<NodeDiffStatus, 'unchanged'>, string> = {
  added: '+ Added',
  modified: '~ Modified',
  removed: '- Removed',
  impacted: '* Impacted',
};

const PLAN_LABELS: Record<Exclude<PlanAction, 'no-op'>, string> = {
  create: '+ Create',
  update: '~ Update',
  replace: '↻ Replace',
  delete: '- Delete',
  impacted: '* Impacted',
};

const refLabel = (ref: string) => (ref === WORKING_TREE_REF ? 'Working Tree' : ref);

function resolveModuleDir(callerDir: string, source?: string): string | null {
  if (!source || (!source.startsWith('./') && !source.startsWith('../'))) return null;
  const parts = (callerDir === '.' ? source : `${callerDir}/${source}`).split('/');
  const out: string[] = [];
  for (const p of parts) {
    if (!p || p === '.') continue;
    if (p === '..') out.pop();
    else out.push(p);
  }
  return out.length ? out.join('/') : '.';
}

function TfNodeView({ data }: NodeProps<TfFlowNode>) {
  const { n, color, state, inCompare, inPlan } = data;
  const diffStatus = n.diff?.status;
  const planAction = n.plan?.action;
  const diffClass = inCompare && diffStatus ? `diff-${diffStatus}` : '';
  const planClass = !inCompare && inPlan && planAction ? `plan-${planAction}` : '';
  const hasErrorDiag = n.diagnostics?.some((d) => d.kind === 'brokenRef' || d.kind === 'cycle');
  const hasDiag = !!n.diagnostics?.length;

  return (
    <div
      className={`tf-node ${state} ${diffClass} ${planClass}`.trim()}
      style={{ ['--accent' as string]: color }}
      title={`${n.file}:${n.line}`}
    >
      <Handle type="target" position={Position.Left} isConnectable={false} />
      <div className="tf-accent" />
      <div className="tf-body">
        <div className="tf-label">{n.label}</div>
        <div className="tf-sub">{n.sub}</div>
      </div>
      {(n.multi ||
        hasDiag ||
        (inCompare && diffStatus && diffStatus !== 'unchanged') ||
        (inPlan && planAction && planAction !== 'no-op')) && (
        <div className="tf-badges">
          {hasDiag && (
            <span
              className={`diag-pill ${hasErrorDiag ? 'error' : 'warn'}`}
              title={n.diagnostics!.map((d) => d.message).join('\n')}
            >
              ⚠
            </span>
          )}
          {inCompare && diffStatus && diffStatus !== 'unchanged' && (
            <span className={`diff-pill ${diffStatus}`}>{DIFF_LABELS[diffStatus]}</span>
          )}
          {!inCompare && inPlan && planAction && planAction !== 'no-op' && (
            <span className={`plan-pill ${planAction}`}>
              {PLAN_LABELS[planAction]}
              {n.plan && n.plan.instances > 1 ? ` ×${n.plan.instances}` : ''}
            </span>
          )}
          {n.multi && <span className="tf-badge">{n.multi}</span>}
        </div>
      )}
      <Handle type="source" position={Position.Right} isConnectable={false} />
    </div>
  );
}

function GroupLabel({ data }: NodeProps<LabelFlowNode>) {
  return (
    <div className="group-label" style={{ ['--accent' as string]: data.color }}>
      <span className="dot" />
      {data.text}
    </div>
  );
}

const nodeTypes = { tf: TfNodeView, label: GroupLabel };

const isLightTheme = () =>
  document.body.classList.contains('vscode-light') || document.body.classList.contains('vscode-high-contrast-light');

function useColorMode() {
  const [mode, setMode] = useState<'light' | 'dark'>(isLightTheme() ? 'light' : 'dark');
  useEffect(() => {
    const obs = new MutationObserver(() => setMode(isLightTheme() ? 'light' : 'dark'));
    obs.observe(document.body, { attributes: true, attributeFilter: ['class'] });
    return () => obs.disconnect();
  }, []);
  return mode;
}

const matches = (n: GraphNode, q: string) =>
  n.label.toLowerCase().includes(q) ||
  n.sub.toLowerCase().includes(q) ||
  Object.values(n.attrs).some((v) => v.toLowerCase().includes(q)) ||
  Object.values(n.nestedAttrs ?? {}).some((v) => v.toLowerCase().includes(q));

function pickDefaultBase(info: BranchesInfo): string {
  const preferred = ['main', 'master', 'develop'];
  for (const p of preferred) {
    if (info.branches.some((b) => b.name === p)) return p;
  }
  return info.currentBranch ?? info.branches[0]?.name ?? '';
}

function Shell() {
  const rf = useReactFlow();
  const colorMode = useColorMode();
  const saved = useMemo(() => vscode.getState() ?? {}, []);

  const [graph, setGraph] = useState<GraphData | null>(null);
  const [hidden, setHidden] = useState<string[]>(saved.hidden ?? ['Variables & locals']);
  const [dir, setDir] = useState<string>(saved.dir ?? '*');
  const [query, setQuery] = useState('');
  const [selected, setSelected] = useState<string | null>(null);
  const [focusId, setFocusId] = useState<string | null>(null);

  const [branchesInfo, setBranchesInfo] = useState<BranchesInfo | null>(null);
  const [compareOpen, setCompareOpen] = useState(false);
  const [baseRef, setBaseRef] = useState('');
  const [targetRef, setTargetRef] = useState(WORKING_TREE_REF);
  const [onlyChanged, setOnlyChanged] = useState(false);
  const [onlyIssues, setOnlyIssues] = useState(false);
  const [compareError, setCompareError] = useState<string | null>(null);
  const [exportOpen, setExportOpen] = useState(false);

  useEffect(() => {
    const onMessage = (ev: MessageEvent) => {
      const m = ev.data;
      if (m?.type === 'graph') {
        setGraph(m.graph as GraphData);
        setCompareError(null);
      } else if (m?.type === 'highlight') {
        setSelected(m.id);
        setFocusId(m.id);
      } else if (m?.type === 'branches') {
        const info: BranchesInfo = {
          isRepo: !!m.isRepo,
          currentBranch: m.currentBranch ?? null,
          branches: Array.isArray(m.branches) ? m.branches : [],
        };
        setBranchesInfo(info);
        if (info.isRepo && info.branches.length) {
          setBaseRef((prev) =>
            prev && info.branches.some((b) => b.name === prev) ? prev : pickDefaultBase(info),
          );
          setTargetRef((prev) =>
            prev === WORKING_TREE_REF || (prev && info.branches.some((b) => b.name === prev))
              ? prev
              : WORKING_TREE_REF,
          );
        }
      } else if (m?.type === 'compareError') {
        setCompareError(String(m.message ?? 'Could not compare branches'));
      }
    };
    window.addEventListener('message', onMessage);
    vscode.postMessage({ type: 'ready' });
    return () => window.removeEventListener('message', onMessage);
  }, []);

  // Braces matter: the real setState() returns the state object, and React would treat a returned
  // value as a cleanup function and throw when the deps change.
  useEffect(() => {
    vscode.setState({ hidden, dir });
  }, [hidden, dir]);
  useEffect(() => {
    if (graph && dir !== '*' && !graph.dirs.includes(dir)) setDir('*');
  }, [graph, dir]);

  const inCompare = !!graph?.compare;
  const inPlan = !!graph?.plan;
  const colors = useMemo(() => new Map((graph?.groups ?? []).map((g) => [g.name, g.color])), [graph]);
  const nodeById = useMemo(() => new Map((graph?.nodes ?? []).map((n) => [n.id, n])), [graph]);
  const visible = useMemo(
    () => (graph ? filterGraph(graph, new Set(hidden), dir, onlyChanged, onlyIssues) : null),
    [graph, hidden, dir, onlyChanged, onlyIssues],
  );
  const layout = useMemo(
    () => (visible && graph ? layoutGraph(visible, graph.groups.map((g) => g.name)) : null),
    [visible, graph],
  );
  const related = useMemo(
    () => (visible && selected && visible.nodes.some((n) => n.id === selected) ? relatedTo(visible, selected) : null),
    [visible, selected],
  );

  // Fit the view when the *shape* of the graph changes, not on every re-parse.
  const lastKey = useRef('');
  useEffect(() => {
    if (!layout || layout.key === lastKey.current) return;
    lastKey.current = layout.key;
    const t = setTimeout(() => rf.fitView({ padding: 0.15, duration: 200 }), 50);
    return () => clearTimeout(t);
  }, [layout, rf]);

  useEffect(() => {
    if (!focusId || !layout) return;
    const p = layout.pos.get(focusId);
    if (p) rf.setCenter(p.x + NODE_W / 2, p.y + NODE_H / 2, { zoom: Math.max(rf.getZoom(), 0.8), duration: 250 });
    setFocusId(null);
  }, [focusId, layout, rf]);

  const q = query.trim().toLowerCase();

  const flowNodes = useMemo(() => {
    if (!visible || !layout) return [] as (TfFlowNode | LabelFlowNode)[];
    const tf: TfFlowNode[] = visible.nodes.map((n) => {
      let state: NodeState = 'normal';
      if (related) state = n.id === selected ? 'selected' : related.nodes.has(n.id) ? 'related' : 'dim';
      else if (q && !matches(n, q)) state = 'dim';
      return {
        id: n.id,
        type: 'tf',
        position: layout.pos.get(n.id) ?? { x: 0, y: 0 },
        data: { n, color: colors.get(n.group) ?? '#888', state, inCompare, inPlan },
      };
    });
    const labels: LabelFlowNode[] = layout.labels.map((l) => ({
      id: l.id,
      type: 'label',
      position: { x: l.x, y: l.y },
      selectable: false,
      draggable: false,
      data: { text: `${l.group} (${l.count} not linked)`, color: colors.get(l.group) ?? '#888' },
    }));
    return [...labels, ...tf];
  }, [visible, layout, related, selected, q, colors, inCompare, inPlan]);

  const flowEdges = useMemo<Edge[]>(() => {
    if (!visible) return [];
    return visible.edges.map((e) => {
      const active = related?.edges.has(e.id) ?? false;
      const fromNode = nodeById.get(e.from);
      const fromChanged =
        (inCompare && (fromNode?.diff?.status ?? 'unchanged') !== 'unchanged') ||
        (inPlan && (fromNode?.plan?.action ?? 'no-op') !== 'no-op');
      let stroke: string | undefined;
      let strokeDasharray: string | undefined = e.kind === 'depends_on' || e.bridged ? '5 4' : undefined;
      let strokeWidth = active ? 2.2 : 1.4;
      let opacity = related && !active ? 0.12 : 1;

      if (inCompare) {
        if (e.diffStatus === 'added') {
          stroke = '#4ec970';
          strokeWidth = active ? 2.6 : 1.9;
        } else if (e.diffStatus === 'removed') {
          stroke = '#f16c6c';
          strokeDasharray = '5 4';
          strokeWidth = active ? 2.6 : 1.8;
        } else if (fromChanged) {
          stroke = '#4aa8e0';
          strokeWidth = active ? 2.4 : 1.7;
        } else if (!related) {
          opacity = 0.35;
        }
      } else if (inPlan) {
        if (fromChanged) {
          stroke = '#4aa8e0';
          strokeWidth = active ? 2.4 : 1.7;
        } else if (!related) {
          opacity = 0.35;
        }
      } else if (e.kind === 'module') {
        stroke = '#c58f5a';
      }
      if (active) stroke = 'var(--vscode-focusBorder, #4aa8e0)';

      return {
        id: e.id,
        source: e.from,
        target: e.to,
        type: 'smoothstep',
        markerEnd: { type: MarkerType.ArrowClosed, width: 14, height: 14, color: stroke },
        style: {
          strokeDasharray,
          strokeWidth,
          opacity,
          stroke,
        },
      };
    });
  }, [visible, related, inCompare, inPlan, nodeById]);

  const dirNodes = useMemo(() => (graph?.nodes ?? []).filter((n) => dir === '*' || n.dir === dir), [graph, dir]);
  const selectedNode = useMemo(() => graph?.nodes.find((n) => n.id === selected) ?? null, [graph, selected]);

  const toggleGroup = (name: string) =>
    setHidden((h) => (h.includes(name) ? h.filter((x) => x !== name) : [...h, name]));

  const runCompare = (nextBase: string, nextTarget: string) => {
    if (!nextBase || !nextTarget) return;
    setCompareError(null);
    vscode.postMessage({ type: 'compare', baseRef: nextBase, targetRef: nextTarget });
  };

  const toggleCompareBar = () => {
    if (compareOpen) {
      setCompareOpen(false);
      setCompareError(null);
      if (!inPlan) setOnlyChanged(false);
      if (graph?.compare) vscode.postMessage({ type: 'exitCompare' });
    } else {
      setCompareOpen(true);
      vscode.postMessage({ type: 'listBranches' });
      if (branchesInfo?.isRepo && baseRef && targetRef) {
        runCompare(baseRef, targetRef);
      }
    }
  };

  const pickNode = (id: string) => {
    const target = nodeById.get(id);
    if (target) {
      if (hidden.includes(target.group)) {
        setHidden((h) => h.filter((x) => x !== target.group));
      }
      if (dir !== '*' && target.dir !== dir) {
        setDir('*');
      }
    }
    setSelected(id);
    setFocusId(id);
  };

  if (!graph) return <div className="empty">Reading Terraform files…</div>;

  const counts = graph.compare?.counts;
  const affectedCount = counts ? counts.added + counts.modified + counts.removed + counts.impacted : 0;
  const planCounts = graph.plan?.counts;
  const planAffectedCount = planCounts
    ? planCounts.create + planCounts.update + planCounts.replace + planCounts.delete + planCounts.impacted
    : 0;
  const diagSummary = graph.diagnosticsSummary;
  const totalIssues = diagSummary ? diagSummary.brokenRef + diagSummary.cycle + diagSummary.unused : 0;
  const selectedModDir =
    selectedNode?.kind === 'module' ? resolveModuleDir(selectedNode.dir, selectedNode.source) : null;
  const selectedTfvars = selectedNode ? graph.tfvars?.[selectedNode.id] : undefined;

  return (
    <div className="shell">
      <header className="bar">
        <strong className="brand">Teraview</strong>
        <select value={dir} onChange={(e) => setDir(e.target.value)} aria-label="Directory">
          <option value="*">All directories</option>
          {graph.dirs.map((d) => (
            <option key={d} value={d}>
              {d}
            </option>
          ))}
        </select>
        <input
          type="search"
          placeholder="Filter by name, type or attribute"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          aria-label="Filter"
        />
        <button onClick={() => vscode.postMessage({ type: 'refresh' })}>Refresh</button>
        <button
          className={`compare-toggle ${compareOpen || inCompare ? 'active' : ''}`}
          aria-pressed={compareOpen || inCompare}
          onClick={toggleCompareBar}
        >
          {inCompare ? 'Exit compare' : 'Compare branches'}
        </button>
        <button
          className={inPlan ? 'active' : ''}
          onClick={() => vscode.postMessage({ type: inPlan ? 'clearPlan' : 'loadPlan' })}
          title="Load output from terraform show -json tfplan"
        >
          {inPlan ? 'Clear plan' : 'Load plan'}
        </button>
        {totalIssues > 0 && (
          <button
            className={`issues-btn ${onlyIssues ? 'active' : ''}`}
            aria-pressed={onlyIssues}
            title={`Broken refs: ${diagSummary!.brokenRef}, Cycles: ${diagSummary!.cycle}, Unused: ${diagSummary!.unused}`}
            onClick={() => setOnlyIssues((v) => !v)}
          >
            ⚠ {totalIssues} issue{totalIssues === 1 ? '' : 's'}
          </button>
        )}
        <div className="export-wrap">
          <button
            className="export-btn"
            aria-expanded={exportOpen}
            onClick={() => setExportOpen((v) => !v)}
          >
            Export ▾
          </button>
          {exportOpen && (
            <div className="export-menu" role="menu">
              {(inCompare || inPlan) && (
                <button
                  role="menuitem"
                  onClick={() => {
                    setExportOpen(false);
                    vscode.postMessage({
                      type: 'copyText',
                      text: toPrImpactMarkdown(graph),
                      notice: 'PR impact summary copied to clipboard.',
                    });
                  }}
                >
                  Copy PR impact summary
                </button>
              )}
              <button
                role="menuitem"
                onClick={() => {
                  setExportOpen(false);
                  if (!visible) return;
                  vscode.postMessage({
                    type: 'copyText',
                    text: toMermaid(visible.nodes, visible.edges),
                    notice: 'Mermaid diagram copied to clipboard.',
                  });
                }}
              >
                Copy Mermaid diagram
              </button>
              <button
                role="menuitem"
                onClick={() => {
                  setExportOpen(false);
                  if (!visible || !layout) return;
                  vscode.postMessage({
                    type: 'saveFile',
                    content: toSvg(visible, layout, colors, inCompare, inPlan),
                    defaultName: 'teraview-graph.svg',
                    filters: { 'SVG Image': ['svg'] },
                  });
                }}
              >
                Save SVG…
              </button>
            </div>
          )}
        </div>
        <span className="count">
          {visible?.nodes.length ?? 0} shown, {visible?.edges.length ?? 0} links
        </span>
      </header>

      {(compareOpen || inCompare) && (
        <section className="compare-bar" aria-label="Branch comparison">
          {!branchesInfo?.isRepo ? (
            <span className="compare-note">Open a Git repository folder to compare branches.</span>
          ) : branchesInfo.branches.length === 0 ? (
            <span className="compare-note">No Git branches found in this repository yet.</span>
          ) : (
            <>
              <label className="compare-field">
                <span>Base</span>
                <select
                  aria-label="Base branch"
                  value={baseRef}
                  onChange={(e) => {
                    const next = e.target.value;
                    setBaseRef(next);
                    runCompare(next, targetRef);
                  }}
                >
                  {branchesInfo.branches.map((b) => (
                    <option key={b.name} value={b.name}>
                      {b.name}
                      {b.isCurrent ? ' (current)' : ''}
                    </option>
                  ))}
                </select>
              </label>

              <button
                className="swap-btn"
                title="Swap base and target"
                aria-label="Swap base and target"
                disabled={targetRef === WORKING_TREE_REF}
                onClick={() => {
                  if (targetRef === WORKING_TREE_REF) return;
                  const nextBase = targetRef;
                  const nextTarget = baseRef;
                  setBaseRef(nextBase);
                  setTargetRef(nextTarget);
                  runCompare(nextBase, nextTarget);
                }}
              >
                ⇄
              </button>

              <label className="compare-field">
                <span>Target</span>
                <select
                  aria-label="Target branch"
                  value={targetRef}
                  onChange={(e) => {
                    const next = e.target.value;
                    setTargetRef(next);
                    runCompare(baseRef, next);
                  }}
                >
                  <option value={WORKING_TREE_REF}>Working Tree (local files)</option>
                  {branchesInfo.branches.map((b) => (
                    <option key={b.name} value={b.name}>
                      {b.name}
                      {b.isCurrent ? ' (current)' : ''}
                    </option>
                  ))}
                </select>
              </label>

              <button
                className={`filter-diff-btn ${onlyChanged ? 'active' : ''}`}
                aria-pressed={onlyChanged}
                onClick={() => setOnlyChanged((v) => !v)}
              >
                {onlyChanged ? 'Showing changes & impact' : `Changes & impact only (${affectedCount})`}
              </button>

              {counts && (
                <div className="diff-summary" aria-label="Change summary">
                  <span className="sum-pill added">
                    <span className="sum-count">+{counts.added}</span> added
                  </span>
                  <span className="sum-pill modified">
                    <span className="sum-count">~{counts.modified}</span> modified
                  </span>
                  <span className="sum-pill removed">
                    <span className="sum-count">-{counts.removed}</span> removed
                  </span>
                  <span className="sum-pill impacted">
                    <span className="sum-count">*{counts.impacted}</span> impacted
                  </span>
                </div>
              )}

              {compareError && <span className="compare-error">{compareError}</span>}
            </>
          )}
        </section>
      )}

      {inPlan && planCounts && (
        <section className="compare-bar plan-bar" aria-label="Terraform plan overlay">
          <span className="compare-note">
            Plan: <strong>{graph.plan!.fileName}</strong>
          </span>
          {!inCompare && (
            <button
              className={`filter-diff-btn ${onlyChanged ? 'active' : ''}`}
              aria-pressed={onlyChanged}
              onClick={() => setOnlyChanged((v) => !v)}
            >
              {onlyChanged ? 'Showing planned & impact' : `Planned & impact only (${planAffectedCount})`}
            </button>
          )}
          <div className="diff-summary">
            <span className="sum-pill added">
              <span className="sum-count">+{planCounts.create}</span> create
            </span>
            <span className="sum-pill modified">
              <span className="sum-count">~{planCounts.update}</span> update
            </span>
            <span className="sum-pill replace">
              <span className="sum-count">↻{planCounts.replace}</span> replace
            </span>
            <span className="sum-pill removed">
              <span className="sum-count">-{planCounts.delete}</span> delete
            </span>
            <span className="sum-pill impacted">
              <span className="sum-count">*{planCounts.impacted}</span> impacted
            </span>
          </div>
        </section>
      )}

      <nav className="chips" aria-label="Groups">
        {graph.groups.map((g) => {
          const groupNodes = dirNodes.filter((n) => n.group === g.name);
          const count = groupNodes.length;
          if (!count) return null;
          const off = hidden.includes(g.name);
          const directChanges = inCompare
            ? groupNodes.filter(
                (n) => n.diff && (n.diff.status === 'added' || n.diff.status === 'modified' || n.diff.status === 'removed'),
              ).length
            : 0;
          return (
            <button
              key={g.name}
              className={`chip ${off ? 'off' : ''}`}
              style={{ ['--accent' as string]: g.color }}
              aria-pressed={!off}
              onClick={() => toggleGroup(g.name)}
            >
              <span className="dot" />
              {g.name} <span className="chip-count">{count}</span>
              {directChanges > 0 && (
                <span className="chip-changed" title={`${directChanges} direct change(s)`}>
                  {directChanges}Δ
                </span>
              )}
            </button>
          );
        })}
      </nav>

      <main className="canvas">
        {graph.nodes.length === 0 ? (
          <div className="empty">
            No Terraform files found in this workspace. Open a folder that contains .tf files and choose Refresh.
          </div>
        ) : visible && visible.nodes.length === 0 && (onlyChanged || onlyIssues) ? (
          <div className="empty">
            {onlyIssues
              ? 'No unused blocks, broken references, or dependency cycles in this view.'
              : graph.compare
                ? `No changes or downstream impact found between ${refLabel(graph.compare.baseRef)} and ${refLabel(graph.compare.targetRef)}.`
                : 'No planned changes or downstream impact in this view.'}
          </div>
        ) : (
          <ReactFlow
            nodes={flowNodes}
            edges={flowEdges}
            nodeTypes={nodeTypes}
            colorMode={colorMode}
            nodesDraggable={false}
            nodesConnectable={false}
            minZoom={0.05}
            onNodeClick={(_, n) => n.type === 'tf' && setSelected(n.id)}
            onNodeDoubleClick={(_, n) => {
              const g = graph.nodes.find((x) => x.id === n.id);
              if (!g) return;
              if (graph.compare && g.diff && g.diff.status !== 'unchanged' && g.diff.status !== 'impacted') {
                vscode.postMessage({
                  type: 'diffFile',
                  baseFile: g.diff.baseFile,
                  targetFile: g.file,
                  line: g.line,
                  baseRef: graph.compare.baseRef,
                  targetRef: graph.compare.targetRef,
                });
              } else {
                vscode.postMessage({ type: 'reveal', file: g.file, line: g.line });
              }
            }}
            onPaneClick={() => {
              setSelected(null);
              setExportOpen(false);
            }}
          >
            <Background gap={24} />
            <Controls showInteractive={false} />
            <MiniMap pannable zoomable nodeColor={(n) => (n.data as Partial<TfData>)?.color ?? 'transparent'} />
          </ReactFlow>
        )}

        {selectedNode && (
          <aside className="details">
            <button className="close" onClick={() => setSelected(null)} aria-label="Close details">
              ×
            </button>
            {selectedNode.diff && selectedNode.diff.status !== 'unchanged' && (
              <div className="details-diff-head">
                <span className={`diff-pill ${selectedNode.diff.status}`}>
                  {DIFF_LABELS[selectedNode.diff.status]}
                </span>
                {selectedNode.diff.impactCount ? (
                  <span className="meta">Impacts {selectedNode.diff.impactCount} downstream</span>
                ) : null}
              </div>
            )}
            {selectedNode.plan && selectedNode.plan.action !== 'no-op' && (
              <div className="details-diff-head">
                <span className={`plan-pill ${selectedNode.plan.action}`}>
                  {PLAN_LABELS[selectedNode.plan.action]}
                </span>
                {selectedNode.plan.instances > 1 && (
                  <span className="meta">{selectedNode.plan.instances} instances</span>
                )}
                {selectedNode.plan.impactCount ? (
                  <span className="meta">Impacts {selectedNode.plan.impactCount} downstream</span>
                ) : null}
              </div>
            )}
            <h2>{selectedNode.label}</h2>
            <p className="meta">{selectedNode.sub}</p>
            <div className="details-actions">
              <button
                className="primary"
                onClick={() =>
                  vscode.postMessage({ type: 'reveal', file: selectedNode.file, line: selectedNode.line })
                }
              >
                Open {selectedNode.file.split('/').pop()}:{selectedNode.line}
              </button>
              {graph.compare && (
                <button
                  className="secondary"
                  onClick={() =>
                    vscode.postMessage({
                      type: 'diffFile',
                      baseFile: selectedNode.diff?.baseFile,
                      targetFile: selectedNode.file,
                      line: selectedNode.line,
                      baseRef: graph.compare!.baseRef,
                      targetRef: graph.compare!.targetRef,
                    })
                  }
                >
                  View file diff
                </button>
              )}
              {selectedModDir && graph.dirs.includes(selectedModDir) && (
                <button className="secondary" onClick={() => setDir(selectedModDir)}>
                  Focus module
                </button>
              )}
            </div>

            {selectedNode.diagnostics?.length ? (
              <div className="diff-section">
                <h3>Health Diagnostics</h3>
                <ul className="diag-list">
                  {selectedNode.diagnostics.map((d, i) => (
                    <li key={i} className={d.kind}>
                      ⚠ {d.message}
                    </li>
                  ))}
                </ul>
              </div>
            ) : null}

            {selectedTfvars?.length ? (
              <div className="diff-section">
                <h3>.tfvars values</h3>
                <dl>
                  {selectedTfvars.map((tv) => (
                    <div key={tv.file}>
                      <dt>{tv.file}</dt>
                      <dd>{tv.value}</dd>
                    </div>
                  ))}
                </dl>
              </div>
            ) : null}

            {selectedNode.diff?.status === 'modified' && (
              <div className="diff-section">
                <h3>Changes</h3>
                <ul className="attr-diffs">
                  {selectedNode.diff.fileChanged && (
                    <li className="changed">
                      <code>file</code>: {selectedNode.diff.fileChanged.before} →{' '}
                      {selectedNode.diff.fileChanged.after}
                    </li>
                  )}
                  {selectedNode.diff.multiChanged && (
                    <li className="changed">
                      <code>multi</code>: {selectedNode.diff.multiChanged.before ?? 'none'} →{' '}
                      {selectedNode.diff.multiChanged.after ?? 'none'}
                    </li>
                  )}
                  {selectedNode.diff.sourceChanged && (
                    <li className="changed">
                      <code>source</code>: {selectedNode.diff.sourceChanged.before ?? 'none'} →{' '}
                      {selectedNode.diff.sourceChanged.after ?? 'none'}
                    </li>
                  )}
                  {selectedNode.diff.attrDiffs?.map((d) => (
                    <li key={d.key} className={d.kind}>
                      <code>{d.key}</code>
                      {d.kind === 'added' && <span className="diff-val"> = {d.after}</span>}
                      {d.kind === 'removed' && <span className="diff-val"> (was {d.before})</span>}
                      {d.kind === 'changed' && (
                        <div className="diff-before-after">
                          <div className="before">- {d.before}</div>
                          <div className="after">+ {d.after}</div>
                        </div>
                      )}
                    </li>
                  ))}
                  {selectedNode.diff.nestedChanged && (
                    <li className="changed">Nested block structure changed</li>
                  )}
                </ul>
              </div>
            )}

            {selectedNode.plan?.attrDiffs?.length ? (
              <div className="diff-section">
                <h3>Planned attribute changes</h3>
                <ul className="attr-diffs">
                  {selectedNode.plan.attrDiffs.map((d) => (
                    <li key={d.key} className={d.kind}>
                      <code>{d.key}</code>
                      {d.kind === 'added' && <span className="diff-val"> = {d.after}</span>}
                      {d.kind === 'removed' && <span className="diff-val"> (was {d.before})</span>}
                      {d.kind === 'changed' && (
                        <div className="diff-before-after">
                          <div className="before">- {d.before}</div>
                          <div className="after">+ {d.after}</div>
                        </div>
                      )}
                    </li>
                  ))}
                </ul>
              </div>
            ) : null}

            {(selectedNode.diff?.impactedBy?.length || selectedNode.plan?.impactedBy?.length) ? (
              <div className="diff-section">
                <h3>Impacted by</h3>
                <ul className="links">
                  {[...new Set([...(selectedNode.diff?.impactedBy ?? []), ...(selectedNode.plan?.impactedBy ?? [])])]
                    .map((id) => nodeById.get(id))
                    .filter((n): n is GraphNode => !!n)
                    .map((n) => (
                      <li key={n.id}>
                        <button onClick={() => pickNode(n.id)}>
                          {n.label}{' '}
                          <span className="meta">
                            {n.sub}
                            {n.diff && n.diff.status !== 'unchanged' ? ` · ${n.diff.status}` : ''}
                            {!inCompare && n.plan && n.plan.action !== 'no-op' ? ` · ${n.plan.action}` : ''}
                          </span>
                        </button>
                      </li>
                    ))}
                </ul>
              </div>
            ) : null}

            <Links title="Depends on" node={selectedNode} graph={graph} dir="up" onPick={pickNode} />
            <Links title="Used by" node={selectedNode} graph={graph} dir="down" onPick={pickNode} />

            <h3>Attributes</h3>
            <dl>
              {Object.entries(selectedNode.attrs).map(([k, v]) => (
                <div key={k}>
                  <dt>{k}</dt>
                  <dd>{v}</dd>
                </div>
              ))}
            </dl>

            {selectedNode.nestedAttrs && Object.keys(selectedNode.nestedAttrs).length > 0 && (
              <>
                <h3>Nested attributes</h3>
                <dl>
                  {Object.entries(selectedNode.nestedAttrs).map(([k, v]) => (
                    <div key={k}>
                      <dt>{k}</dt>
                      <dd>{v}</dd>
                    </div>
                  ))}
                </dl>
              </>
            )}
          </aside>
        )}
      </main>
    </div>
  );
}

function Links(props: {
  title: string;
  node: GraphNode;
  graph: GraphData;
  dir: 'up' | 'down';
  onPick: (id: string) => void;
}) {
  const ids = props.graph.edges
    .filter((e) => (props.dir === 'up' ? e.to === props.node.id : e.from === props.node.id))
    .map((e) => (props.dir === 'up' ? e.from : e.to));
  const nodes = ids.map((id) => props.graph.nodes.find((n) => n.id === id)).filter((n): n is GraphNode => !!n);
  if (!nodes.length) return null;
  return (
    <>
      <h3>{props.title}</h3>
      <ul className="links">
        {nodes.map((n) => (
          <li key={n.id}>
            <button onClick={() => props.onPick(n.id)}>
              {n.label}{' '}
              <span className="meta">
                {n.sub}
                {n.diff && n.diff.status !== 'unchanged' ? ` · ${n.diff.status}` : ''}
              </span>
            </button>
          </li>
        ))}
      </ul>
    </>
  );
}

/** Shows the error instead of a blank panel, and lets the person recover without reloading. */
class ErrorBoundary extends Component<{ children: ReactNode }, { error: Error | null }> {
  state = { error: null as Error | null };
  static getDerivedStateFromError(error: Error) {
    return { error };
  }
  render() {
    if (!this.state.error) return this.props.children;
    return (
      <div className="empty">
        <div>
          <p>Teraview hit an unexpected error.</p>
          <pre className="err">{String(this.state.error.stack ?? this.state.error.message)}</pre>
          <button
            className="primary"
            onClick={() => {
              vscode.setState({});
              this.setState({ error: null });
              vscode.postMessage({ type: 'refresh' });
            }}
          >
            Reset and reload
          </button>
        </div>
      </div>
    );
  }
}

export function App() {
  return (
    <ErrorBoundary>
      <ReactFlowProvider>
        <Shell />
      </ReactFlowProvider>
    </ErrorBoundary>
  );
}
