# TopView

**TopView** is a Visual Studio Code extension that turns Terraform repositories into an interactive dependency graph—with first-class grouping for the Dynatrace Terraform provider, Git branch impact comparison, and `terraform plan` overlays.

No `terraform init`, remote state, or credentials are required: TopView builds the topology directly from your HCL files.

---

## Features

- **Zero-setup HCL dependency graph**: Parses `resource`, `data`, `module`, `variable`, `output`, and `local` blocks, including references inside `${...}` string interpolations, heredocs, and `depends_on`.
- **Dynatrace-aware grouping**: Automatically categorizes resources into *Alerting*, *Detection*, *Segmentation*, *Visualization*, *Synthetic*, *Cloud & Kubernetes*, and standard Terraform block groups.
- **Git branch comparison & blast-radius analysis**: Compare any two branches (or a base branch against your local Working Tree) to see `+ added`, `~ modified`, `- removed`, and downstream `* impacted` resources, complete with top-level and nested attribute diffs and side-by-side VS Code file diffs.
- **Cross-module wiring**: Connects local `module` inputs and `module.<name>.<output>` references across directories, with one-click **Focus module** navigation.
- **Terraform Plan overlay**: Load JSON from `terraform show -json tfplan` to visualize `create`, `update`, `replace`, `delete`, instance counts, and downstream planned impact.
- **`.tfvars` preview & health diagnostics**: Inspect `*.tfvars` / `*.tfvars.json` values on variables, and filter for unused blocks, unresolved references, and dependency cycles.
- **PR summaries & diagram export**: Copy a Markdown PR impact report (with a Mermaid blast-radius subgraph), copy a Mermaid `flowchart LR`, or export a standalone SVG.
- **Editor sync**: Double-click any node to open its definition, or move your cursor inside a `.tf` block to highlight it in the graph.

---

## Getting Started

### Install from VSIX

1. Download the `.vsix` package from [GitHub Releases](https://github.com/aravindr31/TopView/releases) (or build it locally with `npm run package`).
2. In VS Code, open the Command Palette (`Cmd+Shift+P` / `Ctrl+Shift+P`) and run **Extensions: Install from VSIX...**.
3. Open a folder containing `.tf` files and run **TopView: Open Graph** (or click the graph icon in the editor title bar of any `.tf` file).

---

## Usage

### Reading the Graph

- **Direction**: Arrows point left-to-right from a dependency to the block that uses it.
- **Edge styles**: Solid edges represent attribute/interpolation references; dashed edges represent explicit `depends_on` or links bridged across hidden groups.
- **Group chips**: Toggle groups on or off (`Variables & locals` is hidden by default). Hiding a group keeps downstream connections intact via bridged dashed edges.
- **Unlinked resources**: Blocks without edges are arranged in labelled sections below the main graph.
- **Directory picker**: Filter by a single module directory or view **All directories** together.

### Comparing Git Branches

1. Click **Compare branches** in the toolbar.
2. Select a **Base** branch and a **Target** branch (or **Working Tree** for uncommitted local changes).
3. Toggle **Changes & impact only** to isolate modified blocks and their downstream blast radius.
4. Select any node to inspect top-level and nested attribute changes, trace **Impacted by** upstream causes, or click **View file diff** to open a side-by-side diff in VS Code.

### Overlaying a Terraform Plan

1. Generate a JSON plan:
   ```bash
   terraform plan -out=tfplan
   terraform show -json tfplan > tfplan.json
   ```
2. Click **Load plan** in TopView and select `tfplan.json` to inspect planned actions and downstream impact.

### Exporting

Use **Export ▾** in the toolbar to:
- **Copy PR impact summary** (when comparing branches or viewing a plan)
- **Copy Mermaid diagram**
- **Save SVG…**

---

## Customizing Resource Groups

Resource categories and accent colors are configured in [`src/graph/dynatraceRules.json`](src/graph/dynatraceRules.json). Add or edit regex patterns in `match` to customize how `dynatrace_*` (or other provider) resource types are grouped.

---

## Development

### Prerequisites

- Node.js `>= 20`
- VS Code `^1.90.0`

### Commands

| Command | Description |
|---|---|
| `npm install` | Install dependencies |
| `npm run build` | Bundle extension and webview (`dist/`) |
| `npm run watch` | Rebuild automatically on changes |
| `npm run typecheck` | Run TypeScript type checking (`tsc --noEmit`) |
| `npm test` | Run parser, graph, diff, release, and webview smoke tests |
| `npm run package` | Build production bundle and package `topview-<version>.vsix` |

Press `F5` in VS Code (**Run TopView (sample repo)**) to launch an Extension Development Host preloaded with [`fixtures/sample/`](fixtures/sample/).

---

## Project Structure

```text
.
├── src/
│   ├── extension.ts          # Extension entry point & virtual git diff provider
│   ├── panel.ts              # Webview panel host, file watcher, cursor sync
│   ├── git/repo.ts           # Git branch discovery & batch file reading
│   ├── parser/
│   │   ├── hcl.ts            # Dependency-free HCL scanner & nested attribute extractor
│   │   └── tfvars.ts         # .tfvars / .tfvars.json parser
│   └── graph/
│       ├── build.ts          # Graph construction & cross-module wiring
│       ├── diagnostics.ts    # Unused block, broken ref, and cycle checks
│       ├── diff.ts           # Branch diffing & blast-radius propagation
│       ├── plan.ts           # terraform show -json overlay
│       ├── export.ts         # Markdown PR summary, Mermaid, and SVG exporters
│       ├── dynatraceRules.json
│       └── types.ts
├── webview/                  # React Flow + dagre webview UI
├── fixtures/sample/          # Sample Dynatrace Terraform repository
├── test/                     # Automated test suite & jsdom webview smoke test
└── scripts/release.mjs       # Conventional-commit version bump & changelog generator
```

---

## CI/CD & Releases

- **CI** (`.github/workflows/ci.yml`): Runs typecheck, build, unit/smoke tests, and VSIX packaging verification on pull requests and pushes to `main` (skipping docs-only and workflow-only edits).
- **CD** (`.github/workflows/cd.yml`): Runs on changes to packaged extension files on `main`, automatically bumps `package.json` based on commit messages (`feat:` / `feat/` → minor, `fix:` / `chore:` → patch, `BREAKING CHANGE` / `!:` → major), updates `CHANGELOG.md`, tags the release, and publishes a GitHub Release with the `.vsix` attached.

---

## Current Scope & Limitations

- `for_each` / `count` blocks are represented as a single node (with a multi-instance badge, plus instance counts when a plan JSON is loaded).
- Cross-module linking resolves local module paths (`./` and `../`); remote registry/Git module internals are not fetched.
- Cross-resource references embedded inside plain strings without `${...}` interpolation are not detected.

---

## License

MIT
