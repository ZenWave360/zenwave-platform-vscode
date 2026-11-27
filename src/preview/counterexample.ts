import * as vscode from 'vscode';
import type { Logger } from '../host/logger.js';
import { createNonce } from '../eventflow/page.js';
import type { Preview } from '../lsp/requests.js';
import { buildFailedHtml, buildPreviewHtml } from './page.js';
import { PreviewSession } from './session.js';

/** The counterexample panel's view type (FX-R12). */
export const COUNTEREXAMPLE_VIEW_TYPE = 'zenwave.flowCounterexample';

const PAGE_DIRECTORY = ['dist', 'preview-webview'] as const;
const PAGE_LOAD_SECONDS = 30;

/** What the panel shows: one finding's trace as the server drew it (FX-R12). */
export interface Counterexample {
  readonly documentUri: string;
  readonly fileName: string;
  /** `E3 in PlaceOrderFlow`. */
  readonly title: string;
  readonly mermaid: string;
}

export interface CounterexamplePanel {
  readonly panel: vscode.WebviewPanel;
  readonly session: PreviewSession;
  /** The trace shown now. */
  counterexample: Counterexample;
}

/**
 * A sequence diagram of a counterexample in the ZFL preview's own page (FX-R12): the page and its Mermaid bundle are the
 * preview's, and the session is a preview session whose one representation is the trace, so the theme, the failure states
 * and Copy as Mermaid are the preview's. It is a panel of its own and not a representation of the document's preview,
 * because the preview shows what the server says about the document, and a trace is the answer to a request about a finding.
 */
export function openCounterexample(
  context: vscode.ExtensionContext,
  logger: Logger,
  counterexample: Counterexample,
  existing: CounterexamplePanel | undefined,
  onDispose: () => void,
): CounterexamplePanel {
  const preview = (shown: Counterexample): Preview => ({
    representations: [{ id: 'counterexample', title: `Counterexample ${shown.title}`, format: 'MERMAID', content: shown.mermaid }],
    defaultRepresentationId: 'counterexample',
  });
  if (existing) {
    existing.panel.title = `Counterexample ${counterexample.title}`;
    existing.counterexample = counterexample;
    existing.panel.reveal(undefined, true);
    void existing.session.refresh();
    return existing;
  }
  const panel = vscode.window.createWebviewPanel(COUNTEREXAMPLE_VIEW_TYPE, `Counterexample ${counterexample.title}`,
    { viewColumn: vscode.ViewColumn.Beside, preserveFocus: true }, { enableScripts: true, enableCommandUris: false, retainContextWhenHidden: true });
  const webview = panel.webview;
  const pageDirectory = vscode.Uri.joinPath(context.extensionUri, ...PAGE_DIRECTORY);
  webview.options = { enableScripts: true, enableCommandUris: false, localResourceRoots: [pageDirectory] };
  const handle: { panel: vscode.WebviewPanel; session: PreviewSession; counterexample: Counterexample } = {
    panel,
    counterexample,
    session: undefined as unknown as PreviewSession,
  };
  let disposed = false;
  handle.session = new PreviewSession({
    documentUri: counterexample.documentUri,
    fileName: counterexample.fileName,
    hasRenderMode: false,
    preview: () => Promise.resolve({ kind: 'ok', value: preview(handle.counterexample) }),
    post: (message) => disposed ? Promise.resolve(false) : webview.postMessage(message),
    runCommand: (command) => { void vscode.commands.executeCommand(command); },
    setContext: () => undefined,
    log: logger,
  });
  const asset = (name: string): string => webview.asWebviewUri(vscode.Uri.joinPath(pageDirectory, name)).toString();
  const resources = { cspSource: webview.cspSource, nonce: createNonce(), scriptUri: asset('preview.js'), styleUri: asset('preview.css'), mermaidUri: asset('mermaid.min.js'), contentUri: asset('content.js') };
  webview.html = buildPreviewHtml(resources);
  let failedShown = false;
  const loadTimer = setTimeout(() => {
    if (handle.session.page.kind === 'loading' && panel.visible) handle.session.pageTimedOut(PAGE_LOAD_SECONDS);
    showFailed();
  }, PAGE_LOAD_SECONDS * 1000);
  function showFailed(): void {
    const page = handle.session.page;
    if (page.kind !== 'failed' || failedShown || disposed) return;
    failedShown = true;
    webview.html = buildFailedHtml(resources, page.message);
  }
  const subscriptions = [
    webview.onDidReceiveMessage((message: unknown) => {
      if (typeof message === 'object' && message !== null && (message as { type?: unknown }).type === 'zenwave.preview.copyMermaid') {
        const content = (message as { payload?: { content?: unknown } }).payload?.content;
        if (typeof content === 'string') void Promise.resolve(vscode.env.clipboard.writeText(content)).catch(() => undefined);
      }
      handle.session.receive(message);
      showFailed();
    }),
    panel.onDidDispose(() => {
      disposed = true;
      clearTimeout(loadTimer);
      handle.session.dispose();
      for (const subscription of subscriptions) subscription.dispose();
      onDispose();
    }),
  ];
  void handle.session.refresh();
  return handle;
}
