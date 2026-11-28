import * as vscode from 'vscode';
import type { Logger } from '../host/logger.js';
import type { LanguageServerApi } from '../lsp/feature.js';
import { ZENWAVE_REQUESTS, type FlowWalk } from '../lsp/requests.js';
import { endHints, variantMarks, type EndHint, type VariantMarks } from './walk.js';

/** How long the hints wait after the last change before asking the server again. */
const REFRESH_DELAY_MS = 500;

export interface FlowWalkApi {
  /** Whether the connected server advertised `zenwave/flowWalk`. */
  readonly available: boolean;
  /** The walk of the flow of an open ZFL; `undefined` when the server cannot say (not advertised, several flows, unreadable). */
  walkOf(uri: string): Promise<FlowWalk | undefined>;
  /** The failing variants of the flow and their findings, by variant id (FV-R8). */
  marksOf(uri: string): Promise<VariantMarks | undefined>;
  /** The hints the `end` lines of a document show now (FV-R9). */
  hintsOf(uri: string): Promise<readonly EndHint[]>;
}

/**
 * The lifecycle walk of a flow in the editor (FV-R8, FV-R9): marks for the variant dropdown and the Sequence Diagrams
 * selector, and inlay hints on the `end` lines. The server walks; this asks, keeps the answer until the document, a
 * diagnostic or the server changes, and shows it. It is asked only when the server advertised the request.
 */
export function registerFlowWalk(context: vscode.ExtensionContext, server: LanguageServerApi, logger: Logger): FlowWalkApi {
  const walks = new Map<string, Promise<FlowWalk | undefined>>();
  const changed = new vscode.EventEmitter<void>();
  let timer: ReturnType<typeof setTimeout> | undefined;

  const available = (): boolean => server.advertisedRequests.includes(ZENWAVE_REQUESTS.flowWalk);

  function walkOf(uri: string): Promise<FlowWalk | undefined> {
    if (!available()) return Promise.resolve(undefined);
    let walk = walks.get(uri);
    if (!walk) {
      walk = server.requests.flowWalk(uri).then((result) => {
        if (result.kind === 'ok') return result.value;
        logger.debug(`Flow walk of ${uri}: ${result.kind}`);
        return undefined;
      }, () => undefined);
      walks.set(uri, walk);
    }
    return walk;
  }

  const isZfl = (uri: vscode.Uri): boolean => /\.zfl$/i.test(uri.path) || vscode.workspace.textDocuments.some((document) => document.uri.toString() === uri.toString() && document.languageId === 'zfl');

  /** The answer for a document is stale now; the hints ask again after a pause. */
  function invalidate(uri?: string): void {
    if (uri === undefined) walks.clear();
    else walks.delete(uri);
    if (timer !== undefined) clearTimeout(timer);
    timer = setTimeout(() => { timer = undefined; changed.fire(); }, REFRESH_DELAY_MS);
  }

  const provider: vscode.InlayHintsProvider = {
    onDidChangeInlayHints: changed.event,
    async provideInlayHints(document, range, token) {
      if (document.languageId !== 'zfl') return [];
      const hints = await api.hintsOf(document.uri.toString());
      if (token.isCancellationRequested) return [];
      const shown: vscode.InlayHint[] = [];
      for (const hint of hints) {
        const line = hint.line - 1;
        if (line < 0 || line >= document.lineCount || line < range.start.line || line > range.end.line) continue;
        const inlay = new vscode.InlayHint(new vscode.Position(line, document.lineAt(line).text.length), hint.label, vscode.InlayHintKind.Type);
        inlay.paddingLeft = true;
        inlay.tooltip = new vscode.MarkdownString(hint.tooltip);
        shown.push(inlay);
      }
      return shown;
    },
  };

  const api: FlowWalkApi = {
    get available() { return available(); },
    walkOf,
    async marksOf(uri) {
      const walk = await walkOf(uri);
      return walk ? variantMarks(walk) : undefined;
    },
    async hintsOf(uri) {
      const walk = await walkOf(uri);
      return walk ? endHints(walk) : [];
    },
  };

  context.subscriptions.push(
    changed,
    vscode.languages.registerInlayHintsProvider({ language: 'zfl' }, provider),
    vscode.workspace.onDidChangeTextDocument((event) => { if (event.contentChanges.length > 0 && isZfl(event.document.uri)) invalidate(event.document.uri.toString()); }),
    vscode.workspace.onDidCloseTextDocument((document) => walks.delete(document.uri.toString())),
    // A ZDL the flow links changes what the walk says; the server republishes the flow's diagnostics, which is what tells us.
    vscode.languages.onDidChangeDiagnostics((event) => { for (const uri of event.uris) if (isZfl(uri)) invalidate(uri.toString()); }),
    server.onDidChange(() => invalidate()),
    new vscode.Disposable(() => { if (timer !== undefined) clearTimeout(timer); }),
  );
  return api;
}
