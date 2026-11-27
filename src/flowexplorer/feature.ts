import * as vscode from 'vscode';
import type { EventFlowApi, EventFlowEditorApi } from '../eventflow/feature.js';
import { EVENTFLOW_VIEW_TYPE } from '../eventflow/protocol.js';
import type { Logger } from '../host/logger.js';
import type { LanguageServerApi } from '../lsp/feature.js';
import { fileName } from '../model/editor-tabs.js';
import { openCounterexample, type CounterexamplePanel } from '../preview/counterexample.js';
import { flowRequestSupport, traceOfFinding } from './explore.js';
import { failureMessage, findingFromDiagnostic, REPLAY_COMMANDS, Replay, type FlowFindingRef } from './trace.js';
import { registerFlowTools } from './tools.js';

export const FLOW_COMMANDS = {
  showCounterexample: 'zenwave.flow.showCounterexample',
  replayCounterexample: 'zenwave.flow.replayCounterexample',
  ...REPLAY_COMMANDS,
} as const;

export const FLOW_CONTEXT_KEYS = {
  /** A counterexample is being replayed on an EventFlow diagram (FX-R13): the controls' `when`. */
  replayActive: 'zenwave.flowReplayActive',
} as const;

/** How long the replay waits for the diagram editor it asked VS Code to open. */
const EDITOR_WAIT_MS = 5000;

export type CounterexampleOutcome =
  | { readonly kind: 'shown' | 'replaying'; readonly check: string; readonly steps: number }
  | { readonly kind: 'none'; readonly reason: string };

export interface FlowExplorerApi {
  /** The counterexample sequence panel, if open. */
  readonly counterexample: CounterexamplePanel | undefined;
  /** The replay running now: the step shown and the diagram it is on. */
  readonly replay: { readonly replay: Replay; readonly editor: EventFlowEditorApi } | undefined;
  /** The names of the language model tools registered, for tests (FX-R14). */
  readonly tools: readonly string[];
}

/** What a command takes: the finding, as the code action passes it. */
function findingArgument(argument: unknown): FlowFindingRef | undefined {
  if (typeof argument !== 'object' || argument === null) return undefined;
  const { uri, check, line, flow, subject, message } = argument as Partial<Record<keyof FlowFindingRef, unknown>>;
  if (typeof uri !== 'string' || typeof check !== 'string' || typeof line !== 'number') return undefined;
  return {
    uri, check, line,
    ...(typeof flow === 'string' ? { flow } : {}),
    ...(typeof subject === 'string' ? { subject } : {}),
    ...(typeof message === 'string' ? { message } : {}),
  };
}

/** The explorer's findings the language server published for a document, as diagnostics. */
export function findingsOf(uri: vscode.Uri): FlowFindingRef[] {
  const result: FlowFindingRef[] = [];
  for (const diagnostic of vscode.languages.getDiagnostics(uri)) {
    const finding = findingFromDiagnostic(uri.toString(), diagnostic as unknown as Parameters<typeof findingFromDiagnostic>[1]);
    if (finding) result.push(finding);
  }
  return result;
}

export function registerFlowExplorer(
  context: vscode.ExtensionContext,
  server: LanguageServerApi,
  logger: Logger,
  eventflow: EventFlowApi,
): FlowExplorerApi {
  let counterexample: CounterexamplePanel | undefined;
  let replaying: { readonly replay: Replay; readonly editor: EventFlowEditorApi; readonly dispose: () => void } | undefined;

  const support = () => flowRequestSupport(server.advertisedRequests);

  /** The finding a command is about: its argument, or the one the active ZFL's diagnostics hold, asking when there are several. */
  async function chooseFinding(argument: unknown): Promise<FlowFindingRef | undefined> {
    const given = findingArgument(argument);
    if (given) return given;
    const document = vscode.window.activeTextEditor?.document;
    if (!document) return undefined;
    const findings = findingsOf(document.uri);
    if (findings.length <= 1) return findings[0];
    const choice = await vscode.window.showQuickPick(
      findings.map((finding) => ({ label: `${finding.check} at line ${finding.line}`, ...(finding.flow === undefined ? {} : { description: finding.flow }), ...(finding.message === undefined ? {} : { detail: finding.message }), finding })),
      { title: 'Counterexample', placeHolder: 'Choose a finding of the flow explorer' });
    return choice?.finding;
  }

  async function traceOf(finding: FlowFindingRef) {
    // The server has the document only when it is open.
    try { await vscode.workspace.openTextDocument(vscode.Uri.parse(finding.uri, true)); } catch { /* the server answers for what it has */ }
    const result = await traceOfFinding(server.requests, finding, support());
    if (result.kind !== 'ok') {
      const message = `Could not explain ${finding.check}: ${failureMessage(result)}`;
      logger.warn(message);
      void vscode.window.showWarningMessage(message);
      return undefined;
    }
    return result.value;
  }

  const none = (reason: string): CounterexampleOutcome => ({ kind: 'none', reason });

  async function showCounterexample(argument: unknown): Promise<CounterexampleOutcome> {
    const finding = await chooseFinding(argument);
    if (!finding) {
      void vscode.window.showInformationMessage('Put the cursor in a ZFL flow that has a finding of the flow explorer.');
      return none('no finding');
    }
    const trace = await traceOf(finding);
    if (!trace) return none('no trace');
    const uri = vscode.Uri.parse(finding.uri, true);
    counterexample = openCounterexample(context, logger, {
      documentUri: finding.uri,
      fileName: fileName(uri),
      title: finding.flow === undefined ? finding.check : `${finding.check} in ${finding.flow}`,
      mermaid: trace.mermaid,
    }, counterexample, () => { counterexample = undefined; });
    return { kind: 'shown', check: finding.check, steps: trace.trace.length };
  }

  /** Ends the replay; `why` is told to the user when the replay ends by itself, because what it showed no longer holds. */
  function endReplay(why?: string): void {
    const current = replaying;
    if (!current) return;
    replaying = undefined;
    current.dispose();
    if (why) {
      logger.info(`Counterexample replay closed: ${why}`);
      void vscode.window.setStatusBarMessage(`ZenWave: counterexample replay closed, ${why}`, 8000);
    }
    try { current.editor.session.setTrace(null); } catch { /* the diagram is gone with its panel */ }
    void vscode.commands.executeCommand('setContext', FLOW_CONTEXT_KEYS.replayActive, false);
  }

  function showStep(): void {
    if (!replaying) return;
    replaying.editor.session.setTrace({ highlight: replaying.replay.highlight(), presentation: replaying.replay.presentation() });
  }

  async function diagramFor(uri: string): Promise<EventFlowEditorApi | undefined> {
    let editors = eventflow.editorsFor(uri);
    if (editors.length === 0) {
      await vscode.commands.executeCommand('vscode.openWith', vscode.Uri.parse(uri, true), EVENTFLOW_VIEW_TYPE, { viewColumn: vscode.ViewColumn.Beside, preserveFocus: false });
      const deadline = Date.now() + EDITOR_WAIT_MS;
      while ((editors = eventflow.editorsFor(uri)).length === 0 && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 50));
    }
    const editor = editors.find((candidate) => candidate.panel.active) ?? editors[0];
    editor?.panel.reveal(undefined, false);
    return editor;
  }

  async function replayCounterexample(argument: unknown): Promise<CounterexampleOutcome> {
    const finding = await chooseFinding(argument);
    if (!finding) {
      void vscode.window.showInformationMessage('Put the cursor in a ZFL flow that has a finding of the flow explorer.');
      return none('no finding');
    }
    const trace = await traceOf(finding);
    if (!trace) return none('no trace');
    if (trace.trace.length === 0) {
      void vscode.window.showInformationMessage(`${finding.check} has no steps to replay.`);
      return none('no steps');
    }
    const editor = await diagramFor(finding.uri);
    if (!editor) {
      void vscode.window.showWarningMessage('The EventFlow diagram did not open, so the counterexample cannot be replayed.');
      return none('no diagram');
    }
    endReplay();
    const replay = new Replay(finding.check, finding.flow ?? trace.start, trace.trace, finding.message);
    // A trace holds for the text it was found in and the server that found it: an edit or a restart ends the replay.
    const uri = vscode.Uri.parse(finding.uri, true).toString();
    const subscriptions = [
      editor.panel.onDidDispose(() => { if (replaying?.editor === editor) endReplay(); }),
      vscode.workspace.onDidChangeTextDocument((event) => {
        if (event.document.uri.toString() === uri && event.contentChanges.length > 0 && replaying?.editor === editor) endReplay('the flow was edited, so the trace may no longer hold');
      }),
      server.onDidChange(() => { if (replaying?.editor === editor) endReplay('the language server changed, so the trace may no longer hold'); }),
    ];
    replaying = { replay, editor, dispose: () => { for (const subscription of subscriptions) subscription.dispose(); } };
    await vscode.commands.executeCommand('setContext', FLOW_CONTEXT_KEYS.replayActive, true);
    await editor.session.showFullDiagram();
    showStep();
    logger.info(`Replaying ${finding.check} on the EventFlow diagram of ${fileName(vscode.Uri.parse(finding.uri, true))}: ${trace.trace.length} steps`);
    return { kind: 'replaying', check: finding.check, steps: trace.trace.length };
  }

  function step(move: (replay: Replay) => boolean): () => boolean {
    return () => {
      if (!replaying || !move(replaying.replay)) return false;
      showStep();
      return true;
    };
  }

  const provider: vscode.CodeActionProvider = {
    provideCodeActions(document, _range, actionContext) {
      if (!support().trace) return [];
      const actions: vscode.CodeAction[] = [];
      for (const diagnostic of actionContext.diagnostics) {
        const finding = findingFromDiagnostic(document.uri.toString(), diagnostic as unknown as Parameters<typeof findingFromDiagnostic>[1]);
        if (!finding) continue;
        const sequence = new vscode.CodeAction(`Show counterexample as sequence (${finding.check})`, vscode.CodeActionKind.QuickFix);
        sequence.command = { command: FLOW_COMMANDS.showCounterexample, title: sequence.title, arguments: [finding] };
        sequence.diagnostics = [diagnostic];
        const replay = new vscode.CodeAction(`Replay counterexample on EventFlow (${finding.check})`, vscode.CodeActionKind.QuickFix);
        replay.command = { command: FLOW_COMMANDS.replayCounterexample, title: replay.title, arguments: [finding] };
        replay.diagnostics = [diagnostic];
        actions.push(sequence, replay);
      }
      return actions;
    },
  };

  context.subscriptions.push(
    vscode.commands.registerCommand(FLOW_COMMANDS.showCounterexample, showCounterexample),
    vscode.commands.registerCommand(FLOW_COMMANDS.replayCounterexample, replayCounterexample),
    vscode.commands.registerCommand(FLOW_COMMANDS.next, step((replay) => replay.next())),
    vscode.commands.registerCommand(FLOW_COMMANDS.previous, step((replay) => replay.previous())),
    vscode.commands.registerCommand(FLOW_COMMANDS.close, () => { const was = replaying !== undefined; endReplay(); return was; }),
    vscode.languages.registerCodeActionsProvider({ language: 'zfl' }, provider, { providedCodeActionKinds: [vscode.CodeActionKind.QuickFix] }),
    { dispose: () => { endReplay(); counterexample?.panel.dispose(); } },
  );
  const tools = registerFlowTools(context, server, logger);

  return {
    get counterexample() { return counterexample; },
    get replay() { return replaying; },
    get tools() { return tools.names; },
  };
}
