import * as vscode from 'vscode';
import type { Logger } from '../host/logger.js';
import type { LanguageServerApi } from '../lsp/feature.js';
import type { FlowExplorerParams } from '../lsp/requests.js';
import type { RequestResult } from '../lsp/supervisor.js';
import { flowRequestSupport, traceOfFinding } from './explore.js';
import { cappedJson, classifyDocumentReference, documentAccess, flowToolParams, FLOW_TOOLS, OMITTED_NOTE, type FlowToolInput } from './tool-input.js';
import { failureMessage } from './trace.js';

export interface FlowToolsApi {
  /** The tools registered now. */
  readonly names: readonly string[];
}

/** The part of the language model API this uses; it is absent from older VS Code and from hosts without it. */
function modelApi(): typeof vscode.lm | undefined {
  const lm = (vscode as { lm?: typeof vscode.lm }).lm;
  return typeof lm?.registerTool === 'function' ? lm : undefined;
}

/** The document an agent named, resolved against the workspace folders. Relative paths never leave a folder. */
async function documentUri(reference: string): Promise<vscode.Uri> {
  const kind = classifyDocumentReference(reference);
  if (kind === 'uri') return vscode.Uri.parse(reference, true);
  if (kind === 'absolute') return vscode.Uri.file(reference);
  const parts = reference.split(/[\\/]/).filter((part) => part !== '' && part !== '.');
  const folders = vscode.workspace.workspaceFolders ?? [];
  if (folders.length === 0) throw new Error(`"${reference}" is relative and no folder is open; open the workspace folder first`);
  if (parts.includes('..')) throw new Error(`"${reference}" leaves the workspace folder; give a path inside it`);
  const candidates = folders.map((folder) => vscode.Uri.joinPath(folder.uri, ...parts));
  for (const candidate of candidates) {
    try { await vscode.workspace.fs.stat(candidate); return candidate; } catch { /* the next folder */ }
  }
  return candidates[0]!;
}

/** The document the tools may open: inside the workspace, ZFL, and only in a trusted workspace (the server is not started otherwise). */
async function allowedDocument(reference: string): Promise<vscode.Uri> {
  const uri = await documentUri(reference);
  const decision = documentAccess(uri.toString(), {
    trusted: vscode.workspace.isTrusted,
    folders: (vscode.workspace.workspaceFolders ?? []).map((folder) => folder.uri.toString()),
    openFlows: vscode.workspace.textDocuments.filter((document) => document.languageId === 'zfl').map((document) => document.uri.toString()),
  });
  if (!decision.allowed) throw new Error(decision.reason);
  return uri;
}

/** The JSON of a result and, when it had to be shortened, the sentence that says so in a part of its own. */
function json(value: unknown, space?: number): string[] {
  const capped = cappedJson(value, undefined, space);
  return capped.omitted > 0 ? [capped.text, OMITTED_NOTE] : [capped.text];
}

function text(...parts: string[]): vscode.LanguageModelToolResult {
  return new vscode.LanguageModelToolResult(parts.map((part) => new vscode.LanguageModelTextPart(part)));
}

function ok<T>(result: RequestResult<T>): T {
  if (result.kind !== 'ok') throw new Error(failureMessage(result));
  return result.value;
}

/**
 * The flow explorer's tools for agents in the editor (FX-R14): one per language server request, read-only, so none asks to
 * confirm. A tool exists only while the connected server advertises its request; an editor without the language model API,
 * and a server that predates the requests, register none and nothing else changes.
 */
export function registerFlowTools(context: vscode.ExtensionContext, server: LanguageServerApi, logger: Logger): FlowToolsApi {
  const lm = modelApi();
  if (!lm) {
    logger.info('Language model tools: this editor has no language model API, so the flow explorer is not offered to agents');
    return { names: [] };
  }
  const registered = new Map<string, vscode.Disposable>();

  /** The server has a document only while it is open. */
  async function open(input: FlowToolInput): Promise<string> {
    const uri = await allowedDocument(input.uri);
    await vscode.workspace.openTextDocument(uri);
    return uri.toString();
  }

  const handlers: Record<string, (input: FlowToolInput) => Promise<vscode.LanguageModelToolResult>> = {
    async [FLOW_TOOLS.explore.name](input) {
      const uri = await open(input);
      const result = ok(await server.requests.flowExploration(uri, flowToolParams(input)));
      return text(...json(result, 2));
    },
    async [FLOW_TOOLS.stateGraph.name](input) {
      const uri = await open(input);
      const graph = ok(await server.requests.flowStateGraph(uri, flowToolParams(input)));
      return text(...json(graph));
    },
    async [FLOW_TOOLS.explain.name](input) {
      const uri = await open(input);
      const params: FlowExplorerParams = flowToolParams(input);
      if (input.stateId !== undefined) {
        const trace = ok(await server.requests.flowTrace(uri, { stateId: input.stateId }, params));
        return text(JSON.stringify({ start: trace.start, trace: trace.trace }, null, 2), '```mermaid\n' + trace.mermaid + '\n```');
      }
      const finding = input.finding;
      if (!finding) throw new Error('Give the finding to explain ({ check, line }, as the exploration reports it) or a stateId of the state graph');
      const trace = ok(await traceOfFinding(server.requests, {
        uri, check: finding.check, line: finding.line,
        ...(finding.subject === undefined ? {} : { subject: finding.subject }),
        ...(input.flow === undefined ? {} : { flow: input.flow }),
      }, flowRequestSupport(server.advertisedRequests), params));
      return text(JSON.stringify({ start: trace.start, trace: trace.trace }, null, 2), '```mermaid\n' + trace.mermaid + '\n```');
    },
  };

  function sync(): void {
    const support = flowRequestSupport(server.advertisedRequests);
    const connected = server.status.kind === 'connected';
    for (const tool of Object.values(FLOW_TOOLS)) {
      const wanted = connected && support[tool.support];
      const existing = registered.get(tool.name);
      if (wanted && !existing) {
        const handler = handlers[tool.name]!;
        registered.set(tool.name, lm!.registerTool<FlowToolInput>(tool.name, {
          prepareInvocation: (options) => ({ invocationMessage: `${tool.invocation}: ${options.input.uri ?? ''}`.trim() }),
          async invoke(options) {
            logger.info(`Language model tool ${tool.name} called for ${options.input.uri ?? 'no document'}`);
            try {
              return await handler(options.input);
            } catch (error) {
              logger.warn(`Language model tool ${tool.name} failed: ${error instanceof Error ? error.message : String(error)}`);
              throw error;
            }
          },
        }));
      } else if (!wanted && existing) {
        existing.dispose();
        registered.delete(tool.name);
      }
    }
  }

  context.subscriptions.push(server.onDidChange(sync), { dispose: () => { for (const registration of registered.values()) registration.dispose(); registered.clear(); } });
  sync();
  return { get names() { return [...registered.keys()]; } };
}
