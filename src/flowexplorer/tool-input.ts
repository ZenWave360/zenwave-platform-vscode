/**
 * The inputs and results of the flow explorer's language model tools (FX-R14). Pure: no editor API, so what an agent is
 * given and how a document is named are testable. The tools' schemas and descriptions are in package.json
 * (`contributes.languageModelTools`); a test keeps the two in step.
 */
import type { FlowExplorerParams } from '../lsp/requests.js';
import type { FlowRequestSupport } from './explore.js';

/** What an agent passes. The three tools share it; each reads the fields it documents. */
export interface FlowToolInput {
  readonly uri: string;
  readonly flow?: string;
  readonly semantics?: Readonly<Record<string, string | number | boolean>>;
  readonly checks?: readonly string[];
  readonly start?: string;
  readonly finding?: { readonly check: string; readonly line: number; readonly subject?: string };
  readonly stateId?: string;
}

/** The tools by name, and the server request each needs advertised. */
export const FLOW_TOOLS = {
  explore: { name: 'zenwave_exploreFlow', support: 'exploration', invocation: 'Exploring the flow' },
  stateGraph: { name: 'zenwave_flowStateGraph', support: 'stateGraph', invocation: 'Getting the state graph of the flow' },
  explain: { name: 'zenwave_explainFlowFinding', support: 'trace', invocation: 'Explaining the flow finding' },
} as const satisfies Record<string, { readonly name: string; readonly support: keyof FlowRequestSupport; readonly invocation: string }>;

/** The parameters the server's explorer requests share, from what an agent passed. */
export function flowToolParams(input: FlowToolInput): FlowExplorerParams {
  return {
    ...(input.flow === undefined ? {} : { flow: input.flow }),
    ...(input.semantics === undefined ? {} : { semantics: input.semantics }),
    ...(input.checks === undefined ? {} : { checks: input.checks }),
    ...(input.start === undefined ? {} : { start: input.start }),
  };
}

/**
 * How a document is named: a URI (`file:///…`, `vscode-vfs://…`), an absolute path, or a path relative to the first workspace
 * folder. A drive letter is not a scheme.
 */
export function classifyDocumentReference(reference: string): 'uri' | 'absolute' | 'relative' {
  if (/^[a-zA-Z][a-zA-Z0-9+.-]+:/.test(reference)) return 'uri';
  if (reference.startsWith('/') || reference.startsWith('\\\\') || /^[a-zA-Z]:[\\/]/.test(reference)) return 'absolute';
  return 'relative';
}

/** An agent's context is not unlimited: a result over `limit` characters is cut, and says so and how to ask for less. */
export const RESULT_LIMIT = 60000;

export function cappedText(value: string, limit = RESULT_LIMIT): string {
  if (value.length <= limit) return value;
  return `${value.slice(0, limit)}\n… ${value.length - limit} more characters were left out; ask for one flow, fewer checks or one start to get less.`;
}

/**
 * The state graph as JSON, with its nodes and edges shortened until it fits (`omitted` says how many were dropped), so the
 * text stays valid JSON. Ids are stable, so a node an agent saw in a trace can still be asked for.
 */
export function cappedGraph(graph: Readonly<Record<string, unknown>>, limit = RESULT_LIMIT): Record<string, unknown> {
  const nodes = Array.isArray(graph.nodes) ? graph.nodes as unknown[] : [];
  const edges = Array.isArray(graph.edges) ? graph.edges as unknown[] : [];
  let keep = Math.max(nodes.length, edges.length);
  const build = (count: number): Record<string, unknown> => ({
    ...graph,
    nodes: nodes.slice(0, count),
    edges: edges.slice(0, count),
    ...(count < nodes.length || count < edges.length ? { omitted: { nodes: Math.max(0, nodes.length - count), edges: Math.max(0, edges.length - count), note: 'the graph was shortened to fit; ask with a narrower flow or checks, or for a state by id with the trace tool' } } : {}),
  });
  let shown = build(keep);
  while (keep > 1 && JSON.stringify(shown).length > limit) {
    keep = Math.floor(keep / 2);
    shown = build(keep);
  }
  return shown;
}
