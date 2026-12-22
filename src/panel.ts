import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { GIT_CONTENT_SCHEME } from './extension';
import {
  WORKING_TREE_REF,
  discoverGitRepo,
  listGitRefs,
  readTfFilesAtRef,
  setGitBinary,
  type GitRepoInfo,
} from './git/repo';
import { buildGraph } from './graph/build';
import { diffGraphs } from './graph/diff';
import { applyPlanOverlay } from './graph/plan';
import type { GraphData, GraphNode, TfBlock, TfvarValue } from './graph/types';
import { parseTerraformFile } from './parser/hcl';
import { parseTfvars } from './parser/tfvars';

const IGNORED_SEGMENT = /(^|\/)(\.terraform|\.terragrunt-cache|node_modules|\.git)(\/|$)/;
const READ_CONCURRENCY = 64;
const FIND_EXCLUDE_GLOB = '**/{.terraform,.terragrunt-cache,node_modules,.git}/**';

interface CachedFile {
  rel: string;
  dir: string;
  uri: vscode.Uri;
  blocks: TfBlock[];
  configRefs: string[];
  tfvars?: Record<string, string>;
}

async function runBatched<T>(items: T[], limit: number, fn: (item: T) => Promise<void>): Promise<void> {
  for (let i = 0; i < items.length; i += limit) {
    await Promise.all(items.slice(i, i + limit).map(fn));
  }
}

async function hasGitEntry(dir: string): Promise<boolean> {
  try {
    await fs.stat(path.join(dir, '.git'));
    return true;
  } catch {
    return false;
  }
}

function parseEntry(rel: string, content: string, uri: vscode.Uri): CachedFile {
  const dir = path.posix.dirname(rel);
  if (rel.endsWith('.tf')) {
    const parsed = parseTerraformFile(content, rel, dir);
    return { rel, dir, uri, blocks: parsed.blocks, configRefs: parsed.configRefs };
  }
  if (rel.endsWith('.tfvars') || rel.endsWith('.tfvars.json')) {
    return { rel, dir, uri, blocks: [], configRefs: [], tfvars: parseTfvars(content, rel) };
  }
  return { rel, dir, uri, blocks: [], configRefs: [] };
}

function buildGraphFromCached(cached: Iterable<CachedFile>): GraphData {
  const sorted = [...cached].sort((a, b) => a.rel.localeCompare(b.rel));
  const blocks: TfBlock[] = [];
  const configRefsByDir = new Map<string, string[]>();
  const tfvars: Record<string, TfvarValue[]> = {};

  for (const entry of sorted) {
    if (entry.blocks.length) blocks.push(...entry.blocks);
    if (entry.configRefs.length) {
      const prev = configRefsByDir.get(entry.dir);
      if (prev) prev.push(...entry.configRefs);
      else configRefsByDir.set(entry.dir, [...entry.configRefs]);
    }
    if (entry.tfvars) {
      for (const [k, value] of Object.entries(entry.tfvars)) {
        const key = `${entry.dir}|var.${k}`;
        (tfvars[key] ??= []).push({ file: entry.rel, value });
      }
    }
  }

  return buildGraph(blocks, { configRefsByDir, tfvars });
}

type FromWebview =
  | { type: 'ready' }
  | { type: 'refresh' }
  | { type: 'reveal'; file: string; line: number }
  | { type: 'listBranches' }
  | { type: 'compare'; baseRef: string; targetRef: string }
  | { type: 'exitCompare' }
  | { type: 'diffFile'; baseFile?: string; targetFile: string; line: number; baseRef: string; targetRef: string }
  | { type: 'loadPlan' }
  | { type: 'clearPlan' }
  | { type: 'copyText'; text: string; notice?: string }
  | { type: 'saveFile'; content: string; defaultName: string; filters: Record<string, string[]> };

function buildGraphFromEntries(entries: { rel: string; content: string }[]): GraphData {
  const blocks: TfBlock[] = [];
  const configRefsByDir = new Map<string, string[]>();
  const tfvars: Record<string, TfvarValue[]> = {};

  const sorted = [...entries].sort((a, b) => a.rel.localeCompare(b.rel));
  for (const entry of sorted) {
    const dir = path.posix.dirname(entry.rel);
    if (entry.rel.endsWith('.tf')) {
      const parsed = parseTerraformFile(entry.content, entry.rel, dir);
      blocks.push(...parsed.blocks);
      if (parsed.configRefs.length) {
        const prev = configRefsByDir.get(dir);
        if (prev) prev.push(...parsed.configRefs);
        else configRefsByDir.set(dir, [...parsed.configRefs]);
      }
    } else if (entry.rel.endsWith('.tfvars') || entry.rel.endsWith('.tfvars.json')) {
      const vars = parseTfvars(entry.content, entry.rel);
      for (const [k, value] of Object.entries(vars)) {
        const key = `${dir}|var.${k}`;
        (tfvars[key] ??= []).push({ file: entry.rel, value });
      }
    }
  }

  return buildGraph(blocks, { configRefsByDir, tfvars });
}

export class TopViewPanel {
  static current: TopViewPanel | undefined;

  private readonly disposables: vscode.Disposable[] = [];
  private graph: GraphData | undefined;
  private nodesByFile = new Map<string, GraphNode[]>();
  private readonly files = new Map<string, vscode.Uri>();
  private readonly fileCache = new Map<string, CachedFile>();
  private readonly dirtyUris = new Map<string, vscode.Uri>();
  private readonly deletedUris = new Set<string>();
  private hasInitialScan = false;
  private needsFullScan = true;
  private needsBranches = true;
  private refreshInFlight = false;
  private pendingRefresh: { force: boolean; scan: boolean; branches: boolean } | null = null;
  private disposed = false;
  private repo: GitRepoInfo | null = null;
  private compareRefs: { baseRef: string; targetRef: string } | null = null;
  private planOverlay: { fileName: string; rawJson: string } | null = null;
  private refreshTimer: NodeJS.Timeout | undefined;
  private cursorTimer: NodeJS.Timeout | undefined;

  static createOrShow(extensionUri: vscode.Uri) {
    if (TopViewPanel.current) {
      TopViewPanel.current.panel.reveal(undefined, true);
      return;
    }
    const panel = vscode.window.createWebviewPanel(
      'topview',
      'TopView',
      { viewColumn: vscode.ViewColumn.Beside, preserveFocus: true },
      {
        enableScripts: true,
        retainContextWhenHidden: true,
        localResourceRoots: [vscode.Uri.joinPath(extensionUri, 'dist')],
      },
    );
    TopViewPanel.current = new TopViewPanel(panel, extensionUri);
  }

  private constructor(
    private readonly panel: vscode.WebviewPanel,
    private readonly extensionUri: vscode.Uri,
  ) {
    panel.webview.html = this.html();

    const watcher = vscode.workspace.createFileSystemWatcher('**/*.{tf,tfvars,tfvars.json}');
    const isIgnored = (uri: vscode.Uri) => {
      const rel = vscode.workspace.asRelativePath(uri, true).replace(/\\/g, '/');
      return IGNORED_SEGMENT.test(rel);
    };
    const onFileDirty = (uri: vscode.Uri) => {
      if (isIgnored(uri)) return;
      const key = uri.toString();
      this.dirtyUris.set(key, uri);
      this.deletedUris.delete(key);
      this.scheduleRefresh();
    };
    const onFileDeleted = (uri: vscode.Uri) => {
      if (isIgnored(uri)) return;
      const key = uri.toString();
      this.deletedUris.add(key);
      this.dirtyUris.delete(key);
      this.scheduleRefresh();
    };

    this.disposables.push(
      watcher,
      watcher.onDidChange(onFileDirty),
      watcher.onDidCreate(onFileDirty),
      watcher.onDidDelete(onFileDeleted),
      vscode.workspace.onDidChangeWorkspaceFolders(() => {
        this.needsFullScan = true;
        this.needsBranches = true;
        this.scheduleRefresh();
      }),
      vscode.window.onDidChangeTextEditorSelection((e) => this.onSelection(e)),
      panel.webview.onDidReceiveMessage((m: FromWebview) => this.onMessage(m)),
      panel.onDidDispose(() => this.dispose()),
    );
  }

  private setGraph(next: GraphData) {
    this.graph = next;
    const byFile = new Map<string, GraphNode[]>();
    for (const n of next.nodes) {
      const list = byFile.get(n.file);
      if (list) list.push(n);
      else byFile.set(n.file, [n]);
    }
    this.nodesByFile = byFile;
  }

  private async readWorkingGraph(force = false, scan = false): Promise<GraphData> {
    const multiRoot = (vscode.workspace.workspaceFolders?.length ?? 0) > 1;
    const doFullScan = force || scan || this.needsFullScan || !this.hasInitialScan;

    if (force) {
      this.fileCache.clear();
      this.dirtyUris.clear();
      this.deletedUris.clear();
    }

    const toRead: vscode.Uri[] = [];
    if (doFullScan) {
      const uris = await vscode.workspace.findFiles('**/*.{tf,tfvars,tfvars.json}', FIND_EXCLUDE_GLOB, 5000);
      const presentKeys = new Set<string>();
      for (const uri of uris) {
        const key = uri.toString();
        presentKeys.add(key);
        if (force || !this.fileCache.has(key) || this.dirtyUris.has(key)) {
          toRead.push(uri);
        }
      }
      for (const key of this.fileCache.keys()) {
        if (!presentKeys.has(key)) this.fileCache.delete(key);
      }
      this.dirtyUris.clear();
      this.deletedUris.clear();
      this.hasInitialScan = true;
      this.needsFullScan = false;
    } else {
      for (const key of this.deletedUris) {
        this.fileCache.delete(key);
      }
      this.deletedUris.clear();
      for (const uri of this.dirtyUris.values()) {
        toRead.push(uri);
      }
      this.dirtyUris.clear();
    }

    if (toRead.length) {
      await runBatched(toRead, READ_CONCURRENCY, async (uri) => {
        const key = uri.toString();
        const rel = vscode.workspace.asRelativePath(uri, multiRoot).replace(/\\/g, '/');
        if (IGNORED_SEGMENT.test(rel)) return;
        try {
          const content = Buffer.from(await vscode.workspace.fs.readFile(uri)).toString('utf8');
          this.fileCache.set(key, parseEntry(rel, content, uri));
        } catch (err) {
          this.fileCache.delete(key);
          console.warn(`[topview] could not read ${rel}:`, err);
        }
      });
    }

    this.files.clear();
    for (const entry of this.fileCache.values()) {
      this.files.set(entry.rel, entry.uri);
    }

    return buildGraphFromCached(this.fileCache.values());
  }

  private async buildGraphForRef(ref: string, workingGraph?: GraphData): Promise<GraphData> {
    if (ref === WORKING_TREE_REF) {
      const full = workingGraph ?? (await this.readWorkingGraph());
      if (!this.repo?.wsPrefix) return full;
      const prefix = `${this.repo.wsPrefix}/`;
      const nodes = full.nodes.filter((n) => n.file.startsWith(prefix));
      const ids = new Set(nodes.map((n) => n.id));
      const edges = full.edges.filter((e) => ids.has(e.from) && ids.has(e.to));
      const dirs = [...new Set(nodes.map((n) => n.dir))].sort();
      return { ...full, nodes, edges, dirs };
    }
    if (!this.repo) {
      throw new Error('This workspace is not inside a Git repository.');
    }
    const tfFiles = await readTfFilesAtRef(this.repo.gitRoot, this.repo.scopePrefix, ref, this.repo.wsPrefix, true);
    return buildGraphFromEntries(tfFiles.map((f) => ({ rel: f.rel, content: f.content })));
  }

  private async sendBranches() {
    setGitBinary(vscode.workspace.getConfiguration('git').get<string>('path'));
    const folders = vscode.workspace.workspaceFolders ?? [];
    let repo: GitRepoInfo | null = null;
    for (const folder of folders) {
      repo = await discoverGitRepo(folder.uri.fsPath);
      if (repo) break;
    }

    // Also probe subdirectories that actually contain a .git entry (for workspaces wrapping nested git repos).
    if (!repo && folders.length > 0 && this.files.size > 0) {
      const wsRoot = folders[0].uri.fsPath;
      const seenDirs = new Set<string>();
      for (const uri of this.files.values()) {
        let dir = path.dirname(uri.fsPath);
        while (dir.startsWith(wsRoot) && dir !== wsRoot && !seenDirs.has(dir)) {
          seenDirs.add(dir);
          if (await hasGitEntry(dir)) {
            repo = await discoverGitRepo(dir, wsRoot);
            if (repo) break;
          }
          const parent = path.dirname(dir);
          if (parent === dir) break;
          dir = parent;
        }
        if (repo) break;
      }
    }
    this.repo = repo;
    if (this.disposed) return;

    if (!repo) {
      void this.panel.webview.postMessage({
        type: 'branches',
        isRepo: false,
        currentBranch: null,
        branches: [],
      });
      return;
    }

    try {
      const { currentBranch, branches } = await listGitRefs(repo.gitRoot);
      void this.panel.webview.postMessage({
        type: 'branches',
        isRepo: true,
        currentBranch,
        branches,
      });
    } catch (err) {
      console.warn('[topview] could not list git branches:', err);
      void this.panel.webview.postMessage({
        type: 'branches',
        isRepo: true,
        currentBranch: null,
        branches: [],
      });
    }
  }

  async refresh(opts: { force?: boolean; scan?: boolean; branches?: boolean } = {}) {
    const req = {
      force: !!opts.force,
      scan: !!opts.scan,
      branches: opts.branches ?? false,
    };
    if (this.refreshInFlight) {
      if (this.pendingRefresh) {
        this.pendingRefresh.force ||= req.force;
        this.pendingRefresh.scan ||= req.scan;
        this.pendingRefresh.branches ||= req.branches;
      } else {
        this.pendingRefresh = req;
      }
      return;
    }

    this.refreshInFlight = true;
    try {
      await this.runRefresh(req);
      while (this.pendingRefresh && !this.disposed) {
        const next = this.pendingRefresh;
        this.pendingRefresh = null;
        await this.runRefresh(next);
      }
    } finally {
      this.refreshInFlight = false;
    }
  }

  private async runRefresh(req: { force: boolean; scan: boolean; branches: boolean }) {
    if (this.disposed) return;
    const workingGraph = await this.readWorkingGraph(req.force, req.scan);
    if (this.disposed) return;

    const shouldLoadBranches = req.branches || req.force || this.needsBranches || (!!this.compareRefs && !this.repo);

    // Send working graph right away when no overlays are active so git CLI calls don't block initial paint.
    if (!this.compareRefs && !this.planOverlay) {
      this.setGraph(workingGraph);
      void this.panel.webview.postMessage({ type: 'graph', graph: this.graph });
      if (shouldLoadBranches) {
        this.needsBranches = false;
        void this.sendBranches();
      }
      return;
    }

    if (shouldLoadBranches) {
      this.needsBranches = false;
      await this.sendBranches();
      if (this.disposed) return;
    }

    let nextGraph = workingGraph;
    if (this.compareRefs && this.repo) {
      try {
        const { baseRef, targetRef } = this.compareRefs;
        const [baseGraph, targetGraph] = await Promise.all([
          this.buildGraphForRef(baseRef, workingGraph),
          this.buildGraphForRef(targetRef, workingGraph),
        ]);
        nextGraph = diffGraphs(baseGraph, targetGraph, baseRef, targetRef);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        void this.panel.webview.postMessage({ type: 'compareError', message });
        this.compareRefs = null;
      }
    }

    if (this.planOverlay) {
      try {
        nextGraph = applyPlanOverlay(nextGraph, this.planOverlay.rawJson, this.planOverlay.fileName);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        void vscode.window.showErrorMessage(`TopView plan overlay error: ${message}`);
        this.planOverlay = null;
      }
    }

    if (this.disposed) return;
    this.setGraph(nextGraph);
    void this.panel.webview.postMessage({ type: 'graph', graph: this.graph });
  }

  private scheduleRefresh() {
    clearTimeout(this.refreshTimer);
    this.refreshTimer = setTimeout(() => void this.refresh(), 400);
  }

  private makeGitUri(relFile: string, ref: string, empty = false): vscode.Uri {
    let gitPath = relFile;
    if (this.repo?.scopePrefix) {
      gitPath = `${this.repo.scopePrefix}/${relFile}`;
    } else if (this.repo?.wsPrefix && relFile.startsWith(`${this.repo.wsPrefix}/`)) {
      gitPath = relFile.slice(this.repo.wsPrefix.length + 1);
    }
    return vscode.Uri.from({
      scheme: GIT_CONTENT_SCHEME,
      path: `/${gitPath}`,
      query: JSON.stringify({ root: this.repo?.gitRoot ?? '', ref, empty }),
    });
  }

  private resolveCompareUri(relFile: string, ref: string): vscode.Uri {
    if (ref === WORKING_TREE_REF) {
      return this.files.get(relFile) ?? this.makeGitUri(relFile, WORKING_TREE_REF, true);
    }
    return this.makeGitUri(relFile, ref, false);
  }

  private async onMessage(m: FromWebview) {
    switch (m.type) {
      case 'ready':
        void this.refresh();
        break;
      case 'refresh':
        void this.refresh({ force: true, branches: true });
        break;
      case 'listBranches':
        void this.sendBranches();
        break;
      case 'compare':
        this.compareRefs = { baseRef: m.baseRef, targetRef: m.targetRef };
        await this.refresh();
        break;
      case 'exitCompare':
        this.compareRefs = null;
        await this.refresh();
        break;
      case 'loadPlan': {
        const picked = await vscode.window.showOpenDialog({
          canSelectMany: false,
          filters: { 'Terraform Plan JSON': ['json'] },
          openLabel: 'Load Plan JSON',
        });
        if (!picked?.length) return;
        const uri = picked[0];
        try {
          const rawJson = Buffer.from(await vscode.workspace.fs.readFile(uri)).toString('utf8');
          const fileName = path.basename(uri.fsPath);
          if (this.graph) applyPlanOverlay(this.graph, rawJson, fileName);
          this.planOverlay = { fileName, rawJson };
          await this.refresh();
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          void vscode.window.showErrorMessage(message);
        }
        break;
      }
      case 'clearPlan':
        this.planOverlay = null;
        await this.refresh();
        break;
      case 'copyText':
        await vscode.env.clipboard.writeText(m.text);
        void vscode.window.showInformationMessage(m.notice ?? 'Copied to clipboard.');
        break;
      case 'saveFile': {
        const defaultFolder = vscode.workspace.workspaceFolders?.[0]?.uri;
        const defaultUri = defaultFolder ? vscode.Uri.joinPath(defaultFolder, m.defaultName) : undefined;
        const target = await vscode.window.showSaveDialog({
          defaultUri,
          filters: m.filters,
        });
        if (!target) return;
        await vscode.workspace.fs.writeFile(target, Buffer.from(m.content, 'utf8'));
        void vscode.window.showInformationMessage(`Saved ${path.basename(target.fsPath)}`);
        break;
      }
      case 'reveal': {
        const pos = new vscode.Position(Math.max(0, m.line - 1), 0);
        const diskUri = this.files.get(m.file);
        const targetUri =
          diskUri ??
          (this.compareRefs && this.repo ? this.makeGitUri(m.file, this.compareRefs.baseRef) : undefined);
        if (!targetUri) return;
        void vscode.window.showTextDocument(targetUri, {
          viewColumn: vscode.ViewColumn.One,
          selection: new vscode.Range(pos, pos),
        });
        break;
      }
      case 'diffFile': {
        if (!this.repo) return;
        const basePath = m.baseFile ?? m.targetFile;
        const leftUri = this.resolveCompareUri(basePath, m.baseRef);
        const rightUri = this.resolveCompareUri(m.targetFile, m.targetRef);
        const baseLabel = m.baseRef === WORKING_TREE_REF ? 'Working Tree' : m.baseRef;
        const targetLabel = m.targetRef === WORKING_TREE_REF ? 'Working Tree' : m.targetRef;
        const pos = new vscode.Position(Math.max(0, m.line - 1), 0);
        const title = `${path.posix.basename(m.targetFile)} (${baseLabel} ↔ ${targetLabel})`;
        void vscode.commands.executeCommand('vscode.diff', leftUri, rightUri, title, {
          viewColumn: vscode.ViewColumn.One,
          selection: new vscode.Range(pos, pos),
        });
        break;
      }
    }
  }

  /** Cursor in a .tf file → highlight the block under it in the graph. */
  private onSelection(e: vscode.TextEditorSelectionChangeEvent) {
    const doc = e.textEditor.document;
    if (!this.graph || !doc.fileName.endsWith('.tf')) return;
    const multiRoot = (vscode.workspace.workspaceFolders?.length ?? 0) > 1;
    const rel = vscode.workspace.asRelativePath(doc.uri, multiRoot).replace(/\\/g, '/');
    const line = e.selections[0].active.line + 1;
    clearTimeout(this.cursorTimer);
    this.cursorTimer = setTimeout(() => {
      const candidates = this.nodesByFile.get(rel);
      const hit = candidates?.find((n) => line >= n.line && line <= n.endLine);
      if (hit) void this.panel.webview.postMessage({ type: 'highlight', id: hit.id });
    }, 200);
  }

  private html(): string {
    const web = this.panel.webview;
    const script = web.asWebviewUri(vscode.Uri.joinPath(this.extensionUri, 'dist', 'webview.js'));
    const style = web.asWebviewUri(vscode.Uri.joinPath(this.extensionUri, 'dist', 'webview.css'));
    const nonce = Array.from({ length: 24 }, () => Math.floor(Math.random() * 36).toString(36)).join('');
    const csp = [
      `default-src 'none'`,
      `style-src ${web.cspSource} 'unsafe-inline'`,
      `script-src 'nonce-${nonce}'`,
      `font-src ${web.cspSource}`,
      `img-src ${web.cspSource} data:`,
    ].join('; ');
    return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="${csp}">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<link rel="stylesheet" href="${style}">
<title>TopView</title>
</head>
<body>
<div id="root"></div>
<script nonce="${nonce}" src="${script}"></script>
</body>
</html>`;
  }

  private dispose() {
    this.disposed = true;
    TopViewPanel.current = undefined;
    clearTimeout(this.refreshTimer);
    clearTimeout(this.cursorTimer);
    while (this.disposables.length) this.disposables.pop()?.dispose();
  }
}
