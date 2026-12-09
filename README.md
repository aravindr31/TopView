# Teraview

Visualise a Terraform repo as a dependency graph inside VS Code, with resources grouped by what they
do in Dynatrace (alerting, detection, segmentation, visualization, synthetic, cloud).

Open a folder containing `.tf` files and run **Teraview: Open Graph** (or use the graph button in the
editor title bar of any `.tf` file). **No state file, plan, or `terraform init` is needed**: the graph is
built straight from the HCL.

## Run it

```bash
npm install
npm run build
# then press F5 in VS Code ("Run Teraview (sample repo)") — opens fixtures/sample in a dev host
npm test          # parser + layout tests
npm run package   # builds teraview-0.0.1.vsix
```

## Using the graph

- Arrows point from a dependency to the thing that uses it.
- Click a node to highlight everything upstream and downstream; the side panel lists both and the attributes.
- Double-click a node (or "Open …" in the panel) to jump to the block in the editor.
- Moving the cursor inside a resource in a `.tf` file highlights it in the graph.
- Group chips show/hide a group. Hiding one keeps the graph connected: links that passed through it are
  drawn dashed. Variables and locals are hidden by default.
- Resources with no links to anything are grouped in labelled sections below the graph.
- Dashed edges are explicit `depends_on` (or bridged across a hidden group).
- Directory picker: each directory is treated as its own Terraform module.

## Layout

| Path | Role |
|---|---|
| `src/parser/hcl.ts` | Dependency-free HCL scanner: blocks, attributes, references |
| `src/graph/build.ts` | Blocks → nodes/edges, group assignment |
| `src/graph/dynatraceRules.json` | **Edit this** to map `dynatrace_*` resource types to groups/colors |
| `src/panel.ts` | Webview host: file discovery, watcher, cursor sync |
| `webview/` | React Flow UI, dagre layout, filtering |
| `fixtures/sample/` | Example Dynatrace repo used for tests and F5 |
