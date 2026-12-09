import * as vscode from 'vscode';
import { readFileAtRef } from './git/repo';
import { TeraviewPanel } from './panel';

export const GIT_CONTENT_SCHEME = 'teraview-git';

export function activate(ctx: vscode.ExtensionContext) {
  const gitContentProvider: vscode.TextDocumentContentProvider = {
    async provideTextDocumentContent(uri: vscode.Uri): Promise<string> {
      try {
        const params = JSON.parse(uri.query) as { root?: string; ref?: string; empty?: boolean };
        if (params.empty || !params.root || !params.ref) return '';
        const gitPath = uri.path.replace(/^\/+/, '');
        return (await readFileAtRef(params.root, gitPath, params.ref)) ?? '';
      } catch {
        return '';
      }
    },
  };

  ctx.subscriptions.push(
    vscode.workspace.registerTextDocumentContentProvider(GIT_CONTENT_SCHEME, gitContentProvider),
    vscode.commands.registerCommand('teraview.open', () => TeraviewPanel.createOrShow(ctx.extensionUri)),
    vscode.commands.registerCommand('teraview.refresh', () => TeraviewPanel.current?.refresh()),
  );
}

export function deactivate() {}
