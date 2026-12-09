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
- **Compare branches**: click **Compare branches** in the toolbar to diff any two Git branches (or a base branch against your local Working Tree). Directly changed resources (`+ added`, `~ modified`, `- removed`) and all downstream `* impacted` resources are highlighted, with a **Changes & impact only** filter, top-level + nested attribute diffs, and side-by-side **View file diff** in VS Code.
- **Cross-module wiring**: local `module` inputs and outputs (`module.<name>.<output>`) connect across directories, and you can jump into a module directory from the side panel.
- **Plan overlay**: click **Load plan** to overlay output from `terraform show -json tfplan` onto the graph (`create`, `update`, `replace`, `delete`, and downstream `impacted`).
- **`.tfvars` & health diagnostics**: variable details show values from `*.tfvars` / `*.tfvars.json`, and an **issues** filter surfaces unused variables/locals/data sources, unresolved references, and dependency cycles.
- **Export**: use **Export ▾** to copy a Markdown PR impact summary, copy a Mermaid diagram, or save a standalone SVG.

## Layout

| Path | Role |
|---|---|
| `src/parser/hcl.ts` | Dependency-free HCL scanner: blocks, top-level & nested attributes, references |
| `src/parser/tfvars.ts` | `.tfvars` and `.tfvars.json` parser |
| `src/graph/build.ts` | Blocks → nodes/edges, cross-module wiring, group assignment |
| `src/graph/diagnostics.ts` | Unused, broken-reference, and cycle detection |
| `src/graph/diff.ts` | Graph diffing and downstream blast-radius impact propagation |
| `src/graph/plan.ts` | `terraform show -json` plan overlay |
| `src/graph/export.ts` | Markdown PR summary, Mermaid, and SVG exporters |
| `src/git/repo.ts` | Git branch discovery and batch `.tf`/`.tfvars` file reading at any ref |
| `src/graph/dynatraceRules.json` | **Edit this** to map `dynatrace_*` resource types to groups/colors |
| `src/panel.ts` | Webview host: file discovery, watcher, cursor sync |
| `webview/` | React Flow UI, dagre layout, filtering |
| `fixtures/sample/` | Example Dynatrace repo used for tests and F5 |

## Known limits (MVP)

- `for_each` / `count` resources show as one node with a badge, not one node per instance.
- Only local module structure is understood by directory; module calls are nodes, not expanded.
- References are matched by name within a directory. Remote module internals are not visible.
- Cross-resource links that exist only as embedded IDs inside strings (not via `${}`) are not detected.
- No state/plan overlay yet.
