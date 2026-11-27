import type { FlowExplorerParams, FlowTrace, ZenwaveRequests } from '../lsp/requests.js';
import { ZENWAVE_REQUESTS } from '../lsp/requests.js';
import type { RequestResult } from '../lsp/supervisor.js';
import { startOfFinding, type FlowFindingRef } from './trace.js';

/** The requests the explorer features need, as the connected server advertised them (FX-R14). */
export interface FlowRequestSupport {
  readonly exploration: boolean;
  readonly stateGraph: boolean;
  readonly trace: boolean;
}

export function flowRequestSupport(advertised: readonly string[]): FlowRequestSupport {
  return {
    exploration: advertised.includes(ZENWAVE_REQUESTS.flowExploration),
    stateGraph: advertised.includes(ZENWAVE_REQUESTS.flowStateGraph),
    trace: advertised.includes(ZENWAVE_REQUESTS.flowTrace),
  };
}

/**
 * The trace of a finding the editor shows (FX-R12). A flow with several starts needs the start, which the diagnostic does not
 * carry, so the result of the exploration says which start holds the finding; a server without that request is asked without one.
 */
export async function traceOfFinding(
  requests: Pick<ZenwaveRequests, 'flowExploration' | 'flowTrace'>,
  finding: FlowFindingRef,
  support: FlowRequestSupport,
  params: FlowExplorerParams = {},
): Promise<RequestResult<FlowTrace>> {
  let start = params.start;
  const base: FlowExplorerParams = { ...params, ...(finding.flow === undefined ? {} : { flow: finding.flow }) };
  if (start === undefined && support.exploration) {
    const exploration = await requests.flowExploration(finding.uri, base);
    if (exploration.kind === 'ok') start = startOfFinding(exploration.value, finding);
    else if (exploration.kind !== 'failed') return exploration;
  }
  return requests.flowTrace(
    finding.uri,
    { finding: { check: finding.check, line: finding.line, ...(finding.subject === undefined ? {} : { subject: finding.subject }) } },
    { ...base, ...(start === undefined ? {} : { start }) },
  );
}
