/**
 * What the extension reads of an explorer finding and its trace (FX-R7, FX-R12, FX-R13). Pure: no editor API, so every
 * rule is testable. What a trace means belongs to the server; the extension only picks the steps apart for display.
 */
import type { StatePresentation } from '../eventflow/protocol.js';
import type { FlowExploration, FlowFindingResult, FlowTraceStep } from '../lsp/requests.js';
import type { RequestResult } from '../lsp/supervisor.js';

/** The code an explorer finding's diagnostic has: `zfl.explore.E3`. `zfl.explore.incomplete` is not a finding. */
const FINDING_CODE = /^zfl\.explore\.(E\d+)$/;
const FLOW_IN_MESSAGE = /\(E\d+, flow ([^,)]+)(?:, subject ([^)]*))?\)\s*$/;

/** A finding as `zenwave/flowTrace` names it (`finding` of its params) and the document and flow it is in. */
export interface FlowFindingRef {
  readonly uri: string;
  readonly flow?: string;
  readonly check: string;
  /** 1-based, as the server's finding range. */
  readonly line: number;
  readonly subject?: string;
  readonly message?: string;
}

/** The parts of a diagnostic this reads; the editor's `vscode.Diagnostic` has them. */
export interface DiagnosticLike {
  readonly code?: string | number | { readonly value: string | number } | undefined;
  readonly message: string;
  readonly range: { readonly start: { readonly line: number } };
  /** Set by the language client on the diagnostic it created. A copy that went through the editor loses it. */
  readonly data?: unknown;
}

function codeText(code: DiagnosticLike['code']): string | undefined {
  const value = typeof code === 'object' && code !== null ? code.value : code;
  return value === undefined ? undefined : String(value);
}

/**
 * The finding a diagnostic reports, or nothing when it is not an explorer finding. The check comes from the code, and the flow
 * from `data` when the diagnostic still has it, otherwise from the message the server ends with `(E3, flow PlaceOrderFlow)`. The subject, which tells two findings of one check on one line
 * apart, comes the same way from `(E3, flow PlaceOrderFlow, subject Payment)`.
 */
export function findingFromDiagnostic(uri: string, diagnostic: DiagnosticLike): FlowFindingRef | undefined {
  const check = FINDING_CODE.exec(codeText(diagnostic.code) ?? '')?.[1];
  if (check === undefined) return undefined;
  const data = typeof diagnostic.data === 'object' && diagnostic.data !== null ? diagnostic.data as { flow?: unknown; subject?: unknown } : {};
  const suffix = FLOW_IN_MESSAGE.exec(diagnostic.message);
  const flow = typeof data.flow === 'string' ? data.flow : suffix?.[1];
  const subject = typeof data.subject === 'string' ? data.subject : suffix?.[2];
  return { uri, ...(flow === undefined ? {} : { flow }), ...(subject === undefined ? {} : { subject }), check, line: diagnostic.range.start.line + 1, message: diagnostic.message };
}

function sameFinding(finding: FlowFindingResult, ref: FlowFindingRef): boolean {
  return finding.check === ref.check && finding.range?.line === ref.line && (ref.subject === undefined || finding.subject === ref.subject);
}

/**
 * The start whose exploration holds the finding, from `zenwave/flowExploration`. `flowTrace` needs it when the flow has several
 * starts. Nothing when no start lists it, and the caller asks without one.
 */
export function startOfFinding(exploration: FlowExploration, ref: FlowFindingRef): string | undefined {
  return exploration.starts.find((start) => start.findings?.some((finding) => sameFinding(finding, ref)))?.start;
}

/** What a step does: the command, the timer, or the next row of a command whose rows chain (spec:dsl-kotlin/flow-explorer#fx-g9). */
export function stepName(step: FlowTraceStep): string {
  if (step.timer !== undefined) return `${step.timer} (timer)`;
  if (step.kind === 'continuation' && step.command !== undefined) return `${step.command} (continuation)`;
  return step.command ?? step.trigger ?? step.kind ?? 'step';
}

/** The state changes of a step, `Payment: AUTHORIZED→CAPTURED`, in the order the server gave them. */
export function diffLines(step: FlowTraceStep): readonly string[] {
  return Object.entries(step.diff ?? {}).map(([member, change]) => `${member}: ${change}`);
}

/** `expireReservation (timer) → Payment: AUTHORIZED→CAPTURED`; the step's name alone when nothing changed state. */
export function stepSummary(step: FlowTraceStep): string {
  const diff = diffLines(step);
  return diff.length === 0 ? stepName(step) : `${stepName(step)} → ${diff.join(', ')}`;
}

/** The label vistas shows for the highlight: `Step 2/5: command → diff`. */
export function stepLabel(index: number, count: number, step: FlowTraceStep): string {
  return `Step ${index + 1}/${count}: ${stepSummary(step)}`;
}

/** The highlight message's payload (FX-R13, `setHighlight` of the EventFlow page). */
export interface TraceHighlight {
  readonly nodeIds: readonly string[];
  readonly edgeIds: readonly string[];
  readonly label?: string;
}

export const REPLAY_COMMANDS = {
  next: 'zenwave.flow.replayNext',
  previous: 'zenwave.flow.replayPrevious',
  close: 'zenwave.flow.replayClose',
} as const;

/**
 * A counterexample replayed one step at a time. It holds the trace and the step shown; the host sends
 * the highlight and the banner it computes to the diagram.
 */
export class Replay {
  private current = 0;

  /** `findingMessage` is shown with the last step: the check that breaks. */
  constructor(readonly check: string, readonly flow: string | undefined, readonly steps: readonly FlowTraceStep[], readonly findingMessage?: string) {
    if (steps.length === 0) throw new Error('A replay needs at least one step');
  }

  get index(): number {
    return this.current;
  }

  get step(): FlowTraceStep {
    return this.steps[this.current]!;
  }

  get isFirst(): boolean {
    return this.current === 0;
  }

  get isLast(): boolean {
    return this.current === this.steps.length - 1;
  }

  next(): boolean {
    if (this.isLast) return false;
    this.current++;
    return true;
  }

  previous(): boolean {
    if (this.isFirst) return false;
    this.current--;
    return true;
  }

  highlight(): TraceHighlight {
    return { nodeIds: this.step.flowNodes ?? [], edgeIds: this.step.flowEdges ?? [], label: stepLabel(this.current, this.steps.length, this.step) };
  }

  /** The state change and the assumptions of the step, and on the last one what the check found. */
  detail(): string {
    const lines = [...diffLines(this.step)];
    if ((this.step.emits ?? []).length > 0) lines.push(`Emits: ${this.step.emits!.join(', ')}`);
    for (const assumption of this.step.assumed ?? []) lines.push(`Assumed: ${assumption}`);
    if (this.isLast && this.findingMessage) lines.push(`${this.check}: ${this.findingMessage}`);
    return lines.join('\n');
  }

  /** The banner above the diagram: where the replay is, what the step changes, and the controls. */
  presentation(): StatePresentation {
    const actions = [
      ...(this.isFirst ? [] : [{ label: 'Previous', command: REPLAY_COMMANDS.previous }]),
      ...(this.isLast ? [] : [{ label: 'Next', command: REPLAY_COMMANDS.next }]),
      { label: 'Close', command: REPLAY_COMMANDS.close },
    ];
    const subject = this.flow === undefined ? this.check : `${this.check} in ${this.flow}`;
    const detail = this.detail();
    return {
      mode: 'banner',
      kind: 'trace-replay',
      title: `Counterexample ${subject}, step ${this.current + 1} of ${this.steps.length}: ${stepName(this.step)}`,
      ...(detail === '' ? {} : { detail }),
      actions,
    };
  }
}

/** What a failed request says to the user: the server's message, or why there was no answer. */
export function failureMessage(result: Exclude<RequestResult, { readonly kind: 'ok' }>): string {
  switch (result.kind) {
    case 'no-server': return `The ZenWave language server is not available: ${result.reason}`;
    case 'unsupported': return 'The connected ZenWave language server cannot explore flows. A newer version of the server does.';
    case 'failed': return result.reason;
  }
}
