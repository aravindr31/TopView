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
import type { GraphData, GraphNode } from '../src/graph/types';
import { NODE_H, NODE_W, filterGraph, layoutGraph, relatedTo } from './graph';

declare function acquireVsCodeApi(): {
  postMessage(message: unknown): void;
  getState(): any;
  setState(state: unknown): void;
};
const vscode = acquireVsCodeApi();

type NodeState = 'normal' | 'selected' | 'related' | 'dim';
type TfData = { n: GraphNode; color: string; state: NodeState };
type LabelData = { text: string; color: string };
type TfFlowNode = Node<TfData, 'tf'>;
type LabelFlowNode = Node<LabelData, 'label'>;

function TfNodeView({ data }: NodeProps<TfFlowNode>) {
  const { n, color, state } = data;
  return (
    <div className={`tf-node ${state}`} style={{ ['--accent' as string]: color }} title={`${n.file}:${n.line}`}>
      <Handle type="target" position={Position.Left} isConnectable={false} />
      <div className="tf-accent" />
      <div className="tf-body">
        <div className="tf-label">{n.label}</div>
        <div className="tf-sub">{n.sub}</div>
      </div>
      {n.multi && <span className="tf-badge">{n.multi}</span>}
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
  Object.values(n.attrs).some((v) => v.toLowerCase().includes(q));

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

  useEffect(() => {
    const onMessage = (ev: MessageEvent) => {
      const m = ev.data;
      if (m?.type === 'graph') setGraph(m.graph as GraphData);
      else if (m?.type === 'highlight') {
        setSelected(m.id);
        setFocusId(m.id);
      }
    };
    window.addEventListener('message', onMessage);
    vscode.postMessage({ type: 'ready' });
    return () => window.removeEventListener('message', onMessage);
  }, []);

  useEffect(() => {
    vscode.setState({ hidden, dir });
  }, [hidden, dir]);
  useEffect(() => {
    if (graph && dir !== '*' && !graph.dirs.includes(dir)) setDir('*');
  }, [graph, dir]);

  const colors = useMemo(() => new Map((graph?.groups ?? []).map((g) => [g.name, g.color])), [graph]);
  const visible = useMemo(() => (graph ? filterGraph(graph, new Set(hidden), dir) : null), [graph, hidden, dir]);
  const layout = useMemo(
    () => (visible && graph ? layoutGraph(visible, graph.groups.map((g) => g.name)) : null),
    [visible, graph],
  );
  const related = useMemo(
    () => (visible && selected && visible.nodes.some((n) => n.id === selected) ? relatedTo(visible, selected) : null),
    [visible, selected],
  );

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
        data: { n, color: colors.get(n.group) ?? '#888', state },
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
  }, [visible, layout, related, selected, q, colors]);

  const flowEdges = useMemo<Edge[]>(() => {
    if (!visible) return [];
    return visible.edges.map((e) => {
      const active = related?.edges.has(e.id) ?? false;
      return {
        id: e.id,
        source: e.from,
        target: e.to,
        type: 'smoothstep',
        markerEnd: { type: MarkerType.ArrowClosed, width: 14, height: 14 },
        style: {
          strokeDasharray: e.kind === 'depends_on' || e.bridged ? '5 4' : undefined,
          strokeWidth: active ? 2.2 : 1.4,
          opacity: related && !active ? 0.12 : 1,
          stroke: active ? 'var(--vscode-focusBorder, #4aa8e0)' : undefined,
        },
      };
    });
  }, [visible, related]);

  const dirNodes = useMemo(() => (graph?.nodes ?? []).filter((n) => dir === '*' || n.dir === dir), [graph, dir]);
  const selectedNode = useMemo(() => graph?.nodes.find((n) => n.id === selected) ?? null, [graph, selected]);

  const toggleGroup = (name: string) =>
    setHidden((h) => (h.includes(name) ? h.filter((x) => x !== name) : [...h, name]));

  if (!graph) return <div className="empty">Reading Terraform files…</div>;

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
        <span className="count">
          {visible?.nodes.length ?? 0} shown, {visible?.edges.length ?? 0} links
        </span>
      </header>

      <nav className="chips" aria-label="Groups">
        {graph.groups.map((g) => {
          const count = dirNodes.filter((n) => n.group === g.name).length;
          if (!count) return null;
          const off = hidden.includes(g.name);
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
            </button>
          );
        })}
      </nav>

      <main className="canvas">
        {graph.nodes.length === 0 ? (
          <div className="empty">
            No Terraform files found in this workspace. Open a folder that contains .tf files and choose Refresh.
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
              if (g) vscode.postMessage({ type: 'reveal', file: g.file, line: g.line });
            }}
            onPaneClick={() => setSelected(null)}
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
            <h2>{selectedNode.label}</h2>
            <p className="meta">{selectedNode.sub}</p>
            <button
              className="primary"
              onClick={() => vscode.postMessage({ type: 'reveal', file: selectedNode.file, line: selectedNode.line })}
            >
              Open {selectedNode.file.split('/').pop()}:{selectedNode.line}
            </button>

            <Links title="Depends on" node={selectedNode} graph={graph} dir="up" onPick={setSelected} />
            <Links title="Used by" node={selectedNode} graph={graph} dir="down" onPick={setSelected} />

            <h3>Attributes</h3>
            <dl>
              {Object.entries(selectedNode.attrs).map(([k, v]) => (
                <div key={k}>
                  <dt>{k}</dt>
                  <dd>{v}</dd>
                </div>
              ))}
            </dl>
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
              {n.label} <span className="meta">{n.sub}</span>
            </button>
          </li>
        ))}
      </ul>
    </>
  );
}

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
