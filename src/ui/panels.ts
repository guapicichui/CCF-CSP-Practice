import * as v from 'vscode';
import { join } from 'node:path';

export function panel(ctx: v.ExtensionContext, images: string, type: 'problem' | 'result', title: string) {
  const roots = ['resources', 'dist/katex'].map(path => v.Uri.joinPath(ctx.extensionUri, path));
  const view = v.window.createWebviewPanel('csp.' + type, title,
    { viewColumn: v.ViewColumn.Two, preserveFocus: true }, {
      enableScripts: false, enableCommandUris: false, localResourceRoots: [...roots, v.Uri.file(join(images, 'images'))],
    });
  return view;
}

export function display(view: v.WebviewPanel, ctx: v.ExtensionContext, html: string) {
  const w = view.webview;
  const local = (s: string) => w.asWebviewUri(v.Uri.joinPath(ctx.extensionUri, s));
  w.html = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
    <meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src ${w.cspSource}; font-src ${w.cspSource}; style-src ${w.cspSource} 'unsafe-inline';">
    <link rel="stylesheet" href="${local('dist/katex/katex.min.css')}">
    <link rel="stylesheet" href="${local('resources/view.css')}">
    </head><body>${html}</body></html>`;
  view.reveal(v.ViewColumn.Two, true);
}
