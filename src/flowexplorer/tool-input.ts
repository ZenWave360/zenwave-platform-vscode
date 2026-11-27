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

/** An agent's context is not unlimited: a result over this many characters is shortened. */
export const RESULT_LIMIT = 60000;

function arrays(value: unknown, parent: Record<string, unknown> | undefined, key: string, found: { array: unknown[]; parent: Record<string, unknown> | undefined; key: string }[]): void {
  if (Array.isArray(value)) {
    found.push({ array: value, parent, key });
    value.forEach((item) => arrays(item, undefined, '', found));
  } else if (typeof value === 'object' && value !== null) {
    for (const [name, item] of Object.entries(value)) arrays(item, value as Record<string, unknown>, name, found);
  }
}

/**
 * A result as JSON text that fits `limit` characters and is always valid JSON: the longest list in it is halved until it fits,
 * and the object holding it says how many entries it lost in `omitted`. Ids are stable, so what was left out can be asked for
 * again with a narrower request. The prose that explains it is the caller's, in a part of its own.
 */
export function cappedJson(value: unknown, limit = RESULT_LIMIT, space?: number): { readonly text: string; readonly omitted: number } {
  const copy = JSON.parse(JSON.stringify(value)) as unknown;
  let omitted = 0;
  let text = JSON.stringify(copy, null, space);
  while (text.length > limit) {
    const found: { array: unknown[]; parent: Record<string, unknown> | undefined; key: string }[] = [];
    arrays(copy, undefined, '', found);
    const longest = found.filter((entry) => entry.array.length > 1).sort((a, b) => JSON.stringify(b.array).length - JSON.stringify(a.array).length)[0];
    if (!longest) break;
    const keep = Math.floor(longest.array.length / 2);
    const dropped = longest.array.length - keep;
    longest.array.length = keep;
    omitted += dropped;
    if (longest.parent) {
      const lost = (longest.parent.omitted ?? {}) as Record<string, number>;
      lost[longest.key] = (lost[longest.key] ?? 0) + dropped;
      longest.parent.omitted = lost;
    }
    text = JSON.stringify(copy, null, space);
  }
  return { text, omitted };
}

export const OMITTED_NOTE = 'Some list entries were left out to fit (`omitted` says how many, by list); ask for one flow, fewer checks, or one start to get less.';

/** The directories a tool may read documents from, as URI strings, and how a candidate document is judged against them. */
export interface DocumentAccess {
  readonly trusted: boolean;
  /** The workspace folders, as URI strings. */
  readonly folders: readonly string[];
  /** ZFL documents already open in the editor, as URI strings: they are the user's own. */
  readonly openFlows: readonly string[];
}

function pathOf(uri: string): { scheme: string; authority: string; path: string } | undefined {
  const match = /^([a-zA-Z][a-zA-Z0-9+.-]*):(?:\/\/([^/?#]*))?([^?#]*)/.exec(uri);
  if (!match) return undefined;
  let path: string;
  try { path = decodeURIComponent(match[3] ?? ''); } catch { return undefined; }
  return { scheme: match[1]!.toLowerCase(), authority: (match[2] ?? '').toLowerCase(), path: path.toLowerCase() };
}

/** Whether `uri` is `folder` or below it. A `..` segment never counts as inside. */
export function isInside(folder: string, uri: string): boolean {
  const base = pathOf(folder);
  const target = pathOf(uri);
  if (!base || !target || base.scheme !== target.scheme || base.authority !== target.authority) return false;
  if (target.path.split('/').includes('..')) return false;
  const root = base.path.endsWith('/') ? base.path : `${base.path}/`;
  return target.path === base.path || target.path.startsWith(root);
}

/**
 * Whether a tool may open `uri` (FX-R14): the workspace is trusted (as for the server), and the document is a `.zfl` file below a
 * workspace folder, or a ZFL already open in the editor. The reason is the text the model is given.
 */
export function documentAccess(uri: string, access: DocumentAccess): { readonly allowed: true } | { readonly allowed: false; readonly reason: string } {
  if (!access.trusted) return { allowed: false, reason: 'The workspace is not trusted, so the ZenWave flow explorer is switched off. Trust the workspace to use it.' };
  if (!/\.zfl$/i.test(pathOf(uri)?.path ?? '')) return { allowed: false, reason: `${uri} is not a ZFL document (.zfl); the flow explorer reads ZFL flows only.` };
  if (access.openFlows.includes(uri) || access.folders.some((folder) => isInside(folder, uri))) return { allowed: true };
  return { allowed: false, reason: `${uri} is outside the workspace folders. Give a .zfl file inside the workspace, as a path relative to the workspace folder or a file URI.` };
}
