import * as vscode from 'vscode';
import { TeraviewPanel } from './panel';

export function activate(ctx: vscode.ExtensionContext) {
  ctx.subscriptions.push(
    vscode.commands.registerCommand('teraview.open', () => TeraviewPanel.createOrShow(ctx.extensionUri)),
    vscode.commands.registerCommand('teraview.refresh', () => TeraviewPanel.current?.refresh()),
  );
}

export function deactivate() {}
