import * as vscode from 'vscode';
import type { Logger } from '../host/logger.js';
import type { LanguageServerApi } from '../lsp/feature.js';
import { ZENWAVE_REQUESTS, type FlowWalk } from '../lsp/requests.js';
import { endHints, flowRanges, variantMarks, within, type EndHint, type VariantMarks } from './walk.js';

/** How long the hints wait after the last change before asking the server again. */
const REFRESH_DELAY_MS = 500;

export interface FlowWalkApi {
  /** Whether the connected server advertised `zenwave/flowWalk`. */
  readonly available: boolean;
  /** The walk of a flow of an open ZFL (the first one without `flow`); `undefined` when the server cannot say (not advertised, unreadable, or the answer is overtaken by a change). */
  walkOf(uri: string, flow?: string): Promise<FlowWalk | undefined>;
  /** The failing variants of the flow and their findings, by variant id (FV-R8). */
  marksOf(uri: string): Promise<VariantMarks | undefined>;
  /** The hints the `end` lines of a document show now (FV-R9), one request per flow of `text`. */
  hintsOf(uri: string, text?: string): Promise<readonly EndHint[]>;
  /** A walk is stale (a ZFL, a ZDL or the server changed): the uri of the ZFL, or `undefined` for all. Fired after the cache is cleared. */
  readonly onDidInvalidate: vscode.Event<string | undefined>;
}

/**
 * The lifecycle walk of a flow in the editor (FV-R8, FV-R9): marks for the variant dropdown and the Sequence Diagrams
 * selector, and inlay hints on the `end` lines. The server walks; this asks, keeps the answer until the document, a
 * diagnostic or the server changes, and shows it. It is asked only when the server advertised the request.
 */
export function registerFlowWalk(context: vscode.ExtensionContext, server: LanguageServerApi, logger: Logger): FlowWalkApi {
  const walks = new Map<string, Map<string, Promise<FlowWalk | undefined>>>();
  /** Bumped by every change; an answer that was asked before one is not kept nor shown. */
  const generations = new Map<string, number>();
  let everything = 0;
  const generationOf = (uri: string): number => everything + (generations.get(uri) ?? 0);
  const changed = new vscode.EventEmitter<void>();
  const invalidated = new vscode.EventEmitter<string | undefined>();
  const pending = new Set<string | undefined>();
  let timer: ReturnType<typeof setTimeout> | undefined;

  const available = (): boolean => server.advertisedRequests.includes(ZENWAVE_REQUESTS.flowWalk);

  function walkOf(uri: string, flow?: string): Promise<FlowWalk | undefined> {
    if (!available()) return Promise.resolve(undefined);
    const key = flow ?? '';
    let byFlow = walks.get(uri);
    if (!byFlow) walks.set(uri, byFlow = new Map());
    let walk = byFlow.get(key);
    if (!walk) {
      const generation = generationOf(uri);
      const mine: Promise<FlowWalk | undefined> = server.requests.flowWalk(uri, flow).then((result) => {
        // Asked before the document, a ZDL or the server changed: neither kept nor shown; the refresh that change schedules asks again.
        if (generation !== generationOf(uri)) return undefined;
        if (result.kind === 'ok') return result.value;
        logger.debug(`Flow walk of ${uri}: ${result.kind}`);
        return undefined;
      }, () => undefined);
      walk = mine;
      byFlow.set(key, mine);
    }
    return walk;
  }

  const isZfl = (uri: vscode.Uri): boolean => /\.zfl$/i.test(uri.path) || vscode.workspace.textDocuments.some((document) => document.uri.toString() === uri.toString() && document.languageId === 'zfl');

  const isZdl = (document: vscode.TextDocument): boolean => /\.zdl$/i.test(document.uri.path) || document.languageId === 'zdl';

  /** The answers for a document (all, when none is given) are stale now; the hints and the marks ask again after a pause. */
  function invalidate(uri?: string): void {
    if (uri === undefined) { everything++; walks.clear(); }
    else { generations.set(uri, (generations.get(uri) ?? 0) + 1); walks.delete(uri); }
    pending.add(uri);
    if (timer !== undefined) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = undefined;
      const uris = [...pending];
      pending.clear();
      for (const stale of uris) {
        // Asked again while waiting: those answers predate the settled state too.
        if (stale === undefined) walks.clear(); else walks.delete(stale);
      }
      for (const stale of uris) invalidated.fire(stale);
      changed.fire();
    }, REFRESH_DELAY_MS);
  }

  const provider: vscode.InlayHintsProvider = {
    onDidChangeInlayHints: changed.event,
    async provideInlayHints(document, range, token) {
      if (document.languageId !== 'zfl') return [];
      if (token.isCancellationRequested) return [];
      const hints = await api.hintsOf(document.uri.toString(), document.getText());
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
    async hintsOf(uri, text) {
      const first = await walkOf(uri);
      if (!first) return [];
      const flows = text === undefined ? [] : flowRanges(text);
      if (flows.length <= 1) return endHints(first);
      // The first flow is the answer without `flow` (the one the marks use); every other flow is asked for by name, once.
      const hints = await Promise.all(flows.map(async (range) => {
        const walk = range.name === first.flow ? first : await walkOf(uri, range.name);
        return walk ? within(endHints(walk), range) : [];
      }));
      return hints.flat();
    },
    onDidInvalidate: invalidated.event,
  };

  context.subscriptions.push(
    changed,
    invalidated,
    vscode.languages.registerInlayHintsProvider({ language: 'zfl' }, provider),
    vscode.workspace.onDidChangeTextDocument((event) => { if (event.contentChanges.length > 0 && isZfl(event.document.uri)) invalidate(event.document.uri.toString()); }),
    vscode.workspace.onDidCloseTextDocument((document) => {
      const uri = document.uri.toString();
      walks.delete(uri);
      pending.delete(uri);
      // The URI's count goes, folded into the shared one so that no generation is ever seen twice: an answer still in flight is dropped.
      const own = generations.get(uri);
      if (own !== undefined) { generations.delete(uri); everything += own + 1; }
    }),
    // A ZDL a flow links changes what its walk says, and which flows link it is the server's to know: every walk is stale.
    vscode.workspace.onDidChangeTextDocument((event) => { if (event.contentChanges.length > 0 && isZdl(event.document)) invalidate(); }),
    vscode.workspace.onDidSaveTextDocument((document) => { if (isZdl(document)) invalidate(); }),
    // The diagnostics the server republishes for a flow also tell us.
    vscode.languages.onDidChangeDiagnostics((event) => { for (const uri of event.uris) if (isZfl(uri)) invalidate(uri.toString()); }),
    server.onDidChange(() => invalidate()),
    new vscode.Disposable(() => { if (timer !== undefined) clearTimeout(timer); }),
  );
  return api;
}
