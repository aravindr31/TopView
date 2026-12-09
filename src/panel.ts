import * as path from 'node:path';
import * as vscode from 'vscode';
import { buildGraph } from './graph/build';
import type { GraphData, TfBlock } from './graph/types';
import { parseTerraform } from './parser/hcl';

type FromWebview =
  | { type: 'ready' }
  | { type: 'refresh' }
  | { type: 'reveal'; file: string; line: number };

export class TeraviewPanel {
  static current: TeraviewPanel | undefined;

  private readonly disposables: vscode.Disposable[] = [];
  private graph: GraphData | undefined;
  private readonly files = new Map<string, vscode.Uri>();
  private refreshTimer: NodeJS.Timeout | undefined;
  private cursorTimer: NodeJS.Timeout | undefined;

  static createOrShow(extensionUri: vscode.Uri) {
    if (TeraviewPanel.current) {
      TeraviewPanel.current.panel.reveal(undefined, true);
      return;
    }
    const panel = vscode.window.createWebviewPanel(
      'teraview',
      'Teraview',
      { viewColumn: vscode.ViewColumn.Beside, preserveFocus: true },
      {
        enableScripts: true,
        retainContextWhenHidden: true,
        localResourceRoots: [vscode.Uri.joinPath(extensionUri, 'dist')],
      },
    );
    TeraviewPanel.current = new TeraviewPanel(panel, extensionUri);
  }

  private constructor(
    private readonly panel: vscode.WebviewPanel,
    private readonly extensionUri: vscode.Uri,
  ) {
    panel.webview.html = this.html();

    const watcher = vscode.workspace.createFileSystemWatcher('**/*.tf');
    this.disposables.push(
      watcher,
      watcher.onDidChange(() => this.scheduleRefresh()),
      watcher.onDidCreate(() => this.scheduleRefresh()),
      watcher.onDidDelete(() => this.scheduleRefresh()),
      vscode.workspace.onDidChangeWorkspaceFolders(() => this.scheduleRefresh()),
      vscode.window.onDidChangeTextEditorSelection((e) => this.onSelection(e)),
      panel.webview.onDidReceiveMessage((m: FromWebview) => this.onMessage(m)),
      panel.onDidDispose(() => this.dispose()),
    );
  }

  async refresh() {
    const uris = await vscode.workspace.findFiles('**/*.tf', '**/{.terraform,node_modules,.git}/**', 5000);
    const multiRoot = (vscode.workspace.workspaceFolders?.length ?? 0) > 1;
    const blocks: TfBlock[] = [];
    this.files.clear();

    await Promise.all(
      uris.map(async (uri) => {
        const rel = vscode.workspace.asRelativePath(uri, multiRoot).replace(/\\/g, '/');
        try {
          const text = Buffer.from(await vscode.workspace.fs.readFile(uri)).toString('utf8');
          blocks.push(...parseTerraform(text, rel, path.posix.dirname(rel)));
          this.files.set(rel, uri);
        } catch (err) {
          console.warn(`[teraview] could not read ${rel}:`, err);
        }
      }),
    );

    this.graph = buildGraph(blocks);
    void this.panel.webview.postMessage({ type: 'graph', graph: this.graph });
  }

  private scheduleRefresh() {
    clearTimeout(this.refreshTimer);
    this.refreshTimer = setTimeout(() => void this.refresh(), 400);
  }

  private onMessage(m: FromWebview) {
    switch (m.type) {
      case 'ready':
      case 'refresh':
        void this.refresh();
        break;
      case 'reveal': {
        const uri = this.files.get(m.file);
        if (!uri) return;
        const pos = new vscode.Position(Math.max(0, m.line - 1), 0);
        void vscode.window.showTextDocument(uri, {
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
      const hit = this.graph?.nodes.find((n) => n.file === rel && line >= n.line && line <= n.endLine);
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
<title>Teraview</title>
</head>
<body>
<div id="root"></div>
<script nonce="${nonce}" src="${script}"></script>
</body>
</html>`;
  }

  private dispose() {
    TeraviewPanel.current = undefined;
    clearTimeout(this.refreshTimer);
    clearTimeout(this.cursorTimer);
    while (this.disposables.length) this.disposables.pop()?.dispose();
  }
}
