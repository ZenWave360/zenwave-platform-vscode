import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { EVENTFLOW_PROTOCOL, type OutboundMessage } from '../../src/eventflow/protocol.js';
import { DiagramSession } from '../../src/eventflow/session.js';
import { flowRequestSupport, traceOfFinding } from '../../src/flowexplorer/explore.js';
import { cappedJson, classifyDocumentReference, documentAccess, flowToolParams, isInside, FLOW_TOOLS } from '../../src/flowexplorer/tool-input.js';
import {
  failureMessage, findingFromDiagnostic, Replay, REPLAY_COMMANDS, startOfFinding, stepLabel, stepSummary,
  type FlowFindingRef,
} from '../../src/flowexplorer/trace.js';
import { ZENWAVE_REQUESTS, ZenwaveRequests, type FlowExploration, type FlowTraceStep } from '../../src/lsp/requests.js';
import type { RequestResult } from '../../src/lsp/supervisor.js';

const manifest = JSON.parse(readFileSync(join(dirname(fileURLToPath(import.meta.url)), '../../package.json'), 'utf8'));

const URI = 'file:///workspace/place-order-flow.zfl';

const STEPS: FlowTraceStep[] = [
  { state: 's1', kind: 'command', command: 'startOrderCheckout', line: 100, emits: ['OrderCreated'], diff: { Order: 'none→CREATED' }, flowNodes: ['command:startOrderCheckout'], flowEdges: ['e1'] },
  { state: 's7', kind: 'timer', timer: 'expireReservation', line: 292, emits: ['StockReleased'], diff: {}, assumed: ['NoPaymentResult chosen without data'], flowNodes: ['command:expireReservation'], flowEdges: ['e2', 'e3'] },
  { state: 's9', kind: 'command', command: 'cancelOrder', line: 351, emits: [], diff: { Payment: 'CAPTURED→CAPTURED', Order: 'CREATED→CANCELLED' }, flowNodes: ['command:cancelOrder'], flowEdges: [] },
];

function issuer(answer: (method: string, params: unknown) => RequestResult) {
  const sent: { method: string; params: unknown }[] = [];
  const requests = new ZenwaveRequests({ request: async (method, params) => { sent.push({ method, params }); return answer(method, params); } });
  return { sent, requests };
}

test('the three explorer requests send the wire params and only the ones given', async () => {
  const { sent, requests } = issuer(() => ({ kind: 'ok', value: null }));
  await requests.flowExploration(URI);
  await requests.flowExploration(URI, { flow: 'PlaceOrder', semantics: { delivery: 'atLeastOnce', retryBound: 3 }, checks: [] });
  await requests.flowStateGraph(URI, { start: 'StartOrderCheckout', checks: ['E3'] });
  await requests.flowTrace(URI, { finding: { check: 'E3', line: 351 } }, { start: 'S', flow: 'F' });
  await requests.flowTrace(URI, { stateId: 's9' });
  assert.deepEqual(sent, [
    { method: 'zenwave/flowExploration', params: { textDocument: { uri: URI } } },
    { method: 'zenwave/flowExploration', params: { textDocument: { uri: URI }, flow: 'PlaceOrder', semantics: { delivery: 'atLeastOnce', retryBound: 3 }, checks: [] } },
    { method: 'zenwave/flowStateGraph', params: { textDocument: { uri: URI }, checks: ['E3'], start: 'StartOrderCheckout' } },
    { method: 'zenwave/flowTrace', params: { textDocument: { uri: URI }, flow: 'F', start: 'S', finding: { check: 'E3', line: 351 } } },
    { method: 'zenwave/flowTrace', params: { textDocument: { uri: URI }, stateId: 's9' } },
  ]);
  assert.equal(ZENWAVE_REQUESTS.flowTrace, 'zenwave/flowTrace');
});

test('an answer of another shape is a failure, a server error passes through', async () => {
  const wrong = issuer(() => ({ kind: 'ok', value: { nothing: true } }));
  for (const result of [await wrong.requests.flowExploration(URI), await wrong.requests.flowStateGraph(URI), await wrong.requests.flowTrace(URI, { stateId: 's' })]) {
    assert.equal(result.kind, 'failed');
  }
  const rejected = issuer(() => ({ kind: 'failed', reason: 'unknown start', code: -32602 }));
  assert.deepEqual(await rejected.requests.flowTrace(URI, { stateId: 's' }), { kind: 'failed', reason: 'unknown start', code: -32602 });
});

test('a finding is read from its diagnostic: the check from the code, the flow from the data or the message', () => {
  const diagnostic = { code: 'zfl.explore.E3', message: 'orderCancelled reached with Payment CAPTURED (E3, flow PlaceOrderFlow)', range: { start: { line: 350 } } };
  assert.deepEqual(findingFromDiagnostic(URI, diagnostic), { uri: URI, flow: 'PlaceOrderFlow', check: 'E3', line: 351, message: diagnostic.message });
  assert.equal(findingFromDiagnostic(URI, { ...diagnostic, data: { language: 'zfl', check: 'E3', flow: 'FromData' } })?.flow, 'FromData');
  assert.equal(findingFromDiagnostic(URI, { ...diagnostic, code: { value: 'zfl.explore.E12', target: {} } })?.check, 'E12');
  assert.equal(findingFromDiagnostic(URI, { ...diagnostic, message: 'no suffix' })?.flow, undefined);
  const withSubject = findingFromDiagnostic(URI, { ...diagnostic, message: 'm (E3, flow PlaceOrderFlow, subject Payment)' });
  assert.equal(withSubject?.flow, 'PlaceOrderFlow');
  assert.equal(withSubject?.subject, 'Payment');
  assert.equal(findingFromDiagnostic(URI, { ...diagnostic, data: { subject: 'Order' } })?.subject, 'Order');
  assert.equal(findingFromDiagnostic(URI, diagnostic)?.subject, undefined);
  for (const code of ['zfl.explore.incomplete', 'zfl.walk.x', undefined, 3]) {
    assert.equal(findingFromDiagnostic(URI, { ...diagnostic, code: code as string }), undefined, String(code));
  }
});

test('the start of a finding is the one whose exploration lists it', () => {
  const exploration: FlowExploration = {
    flow: 'PlaceOrderFlow',
    starts: [
      { start: 'Other', findings: [{ check: 'E3', message: 'm', range: { line: 12 } }] },
      { start: 'StartOrderCheckout', findings: [{ check: 'E3', message: 'm', range: { line: 351 }, subject: 'Payment' }] },
    ],
  };
  const ref: FlowFindingRef = { uri: URI, check: 'E3', line: 351 };
  assert.equal(startOfFinding(exploration, ref), 'StartOrderCheckout');
  assert.equal(startOfFinding(exploration, { ...ref, subject: 'Order' }), undefined);
  assert.equal(startOfFinding(exploration, { ...ref, line: 5 }), undefined);
  assert.equal(startOfFinding({ flow: 'F', starts: [{ start: 'A' }] }, ref), undefined);
});

test('a finding is explained with the start the exploration names, or without one when the server cannot say', async () => {
  const exploration: FlowExploration = { flow: 'PlaceOrderFlow', starts: [{ start: 'A' }, { start: 'B', findings: [{ check: 'E3', message: 'm', range: { line: 351 } }] }] };
  const trace = { mermaid: 'sequenceDiagram', start: 'B', trace: STEPS };
  const full = issuer((method) => ({ kind: 'ok', value: method === 'zenwave/flowExploration' ? exploration : trace }));
  const ref: FlowFindingRef = { uri: URI, flow: 'PlaceOrderFlow', check: 'E3', line: 351 };
  assert.deepEqual(await traceOfFinding(full.requests, ref, flowRequestSupport(['zenwave/flowExploration', 'zenwave/flowTrace'])), { kind: 'ok', value: trace });
  assert.deepEqual(full.sent.map((request) => request.method), ['zenwave/flowExploration', 'zenwave/flowTrace']);
  assert.deepEqual(full.sent[1]?.params, { textDocument: { uri: URI }, flow: 'PlaceOrderFlow', start: 'B', finding: { check: 'E3', line: 351 } });

  const traceOnly = issuer(() => ({ kind: 'ok', value: trace }));
  await traceOfFinding(traceOnly.requests, ref, flowRequestSupport(['zenwave/flowTrace']));
  assert.deepEqual(traceOnly.sent.map((request) => request.method), ['zenwave/flowTrace']);
  assert.equal('start' in (traceOnly.sent[0]?.params as object), false);

  const given = issuer(() => ({ kind: 'ok', value: trace }));
  await traceOfFinding(given.requests, ref, flowRequestSupport(['zenwave/flowExploration', 'zenwave/flowTrace']), { start: 'A' });
  assert.deepEqual(given.sent.map((request) => request.method), ['zenwave/flowTrace']);
  assert.equal((given.sent[0]?.params as { start: string }).start, 'A');
});

test('two findings of one check on one line are told apart by their subject', async () => {
  const exploration: FlowExploration = { flow: 'F', starts: [{ start: 'A', findings: [
    { check: 'E3', message: 'm', range: { line: 9 }, subject: 'Order' },
    { check: 'E3', message: 'm', range: { line: 9 }, subject: 'Payment' },
  ] }] };
  const trace = { mermaid: 'sequenceDiagram', start: 'A', trace: STEPS };
  const server = issuer((method) => ({ kind: 'ok', value: method === 'zenwave/flowExploration' ? exploration : trace }));
  const ref = findingFromDiagnostic(URI, { code: 'zfl.explore.E3', message: 'm (E3, flow F, subject Payment)', range: { start: { line: 8 } } })!;
  await traceOfFinding(server.requests, ref, flowRequestSupport(['zenwave/flowExploration', 'zenwave/flowTrace']));
  assert.deepEqual((server.sent[1]?.params as { finding: unknown }).finding, { check: 'E3', line: 9, subject: 'Payment' });
  assert.equal((server.sent[1]?.params as { start: string }).start, 'A');
});

test('a server that has none of the requests is told so in words', () => {
  assert.deepEqual(flowRequestSupport(['zenwave/preview']), { exploration: false, stateGraph: false, trace: false });
  assert.match(failureMessage({ kind: 'unsupported', method: 'zenwave/flowTrace' }), /newer version/);
  assert.match(failureMessage({ kind: 'no-server', reason: 'not started' }), /not started/);
  assert.equal(failureMessage({ kind: 'failed', reason: 'unknown state' }), 'unknown state');
});

test('a step reads as its command and what it changes', () => {
  assert.equal(stepSummary(STEPS[0]!), 'startOrderCheckout → Order: none→CREATED');
  assert.equal(stepSummary(STEPS[1]!), 'expireReservation (timer)');
  assert.equal(stepSummary({ kind: 'continuation', command: 'retryPayment', diff: { Payment: 'RETRYING→AUTHORIZED' } }), 'retryPayment (continuation) → Payment: RETRYING→AUTHORIZED');
  assert.equal(stepLabel(2, 3, STEPS[2]!), 'Step 3/3: cancelOrder → Payment: CAPTURED→CAPTURED, Order: CREATED→CANCELLED');
});

test('a replay steps through the trace, highlighting what each step crosses', () => {
  const replay = new Replay('E3', 'PlaceOrderFlow', STEPS, 'orderCancelled reached with Payment CAPTURED');
  assert.deepEqual(replay.highlight(), { nodeIds: ['command:startOrderCheckout'], edgeIds: ['e1'], label: 'Step 1/3: startOrderCheckout → Order: none→CREATED' });
  assert.equal(replay.previous(), false);
  assert.deepEqual(replay.presentation().actions.map((action) => action.command), [REPLAY_COMMANDS.next, REPLAY_COMMANDS.close]);
  assert.equal(replay.next(), true);
  assert.deepEqual(replay.highlight().edgeIds, ['e2', 'e3']);
  assert.match(replay.highlight().label!, /^Step 2\/3: expireReservation \(timer\)$/);
  const middle = replay.presentation();
  assert.equal(middle.mode, 'banner');
  assert.deepEqual(middle.actions.map((action) => action.command), [REPLAY_COMMANDS.previous, REPLAY_COMMANDS.next, REPLAY_COMMANDS.close]);
  assert.match(middle.detail!, /Emits: StockReleased/);
  assert.match(middle.detail!, /Assumed: NoPaymentResult chosen without data/);
  assert.equal(replay.next(), true);
  assert.equal(replay.next(), false);
  const last = replay.presentation();
  assert.deepEqual(last.actions.map((action) => action.command), [REPLAY_COMMANDS.previous, REPLAY_COMMANDS.close]);
  assert.match(last.title, /E3 in PlaceOrderFlow, step 3 of 3: cancelOrder/);
  assert.match(last.detail!, /Payment: CAPTURED→CAPTURED/);
  assert.match(last.detail!, /E3: orderCancelled reached with Payment CAPTURED$/);
  assert.equal(replay.index, 2);
  assert.throws(() => new Replay('E1', undefined, []), /at least one step/);
});

const GRAPHS = { flowGraph: { schema: 'zfl.eventflow.view@1' }, serviceGraph: { schema: 'zfl.services.view@1' } };

async function diagram() {
  const posted: OutboundMessage[] = [];
  const commands: string[] = [];
  const session = new DiagramSession({
    documentUri: URI,
    documentVersion: () => 1,
    fileName: 'place-order-flow.zfl',
    eventFlowViews: async (_uri, variant) => ({ kind: 'ok', value: { ...GRAPHS, variants: [{ id: 'v1', title: 'V1' }], ...(variant === undefined ? {} : { flowGraph: { schema: 'variant' } }) } }),
    flowLanes: () => false,
    flowVariants: () => true,
    savedPositions: () => false,
    positionsFile: { read: async () => ({ exists: false }), write: async () => 'written', remove: async () => undefined },
    post: async (message) => { posted.push(message); return true; },
    runCommand: (command) => { commands.push(command); },
    log: { info: () => undefined, warn: () => undefined, debug: () => undefined },
    warn: () => undefined,
    positionsExistChanged: () => undefined,
  }, { viewMode: 'flow', displaySettings: { humanizeLabels: true, lanes: 'none' } });
  session.receive({ type: 'webviewReady', payload: { protocol: EVENTFLOW_PROTOCOL, protocolVersion: 1 } });
  await session.refresh();
  const ofType = (type: OutboundMessage['type']) => posted.filter((message) => message.type === type);
  return { session, posted, commands, ofType };
}

test('a trace step is highlighted on the rendered diagram, with its banner, and cleared on close', async () => {
  const { session, posted, commands, ofType } = await diagram();
  const replay = new Replay('E3', 'PlaceOrderFlow', STEPS);
  session.setTrace({ highlight: replay.highlight(), presentation: replay.presentation() });
  assert.deepEqual((ofType('setHighlight').at(-1) as { payload: unknown }).payload, { highlight: replay.highlight() });
  assert.equal(session.state?.kind, 'trace-replay');
  assert.deepEqual(session.traceHighlight, replay.highlight());
  const banner = posted.filter((message) => message.type === 'zenwave.host.state').at(-1) as { payload: { kind: string } };
  assert.equal(banner.payload.kind, 'trace-replay');

  // The banner's buttons run the replay's commands, and only those.
  session.receive({ type: 'zenwave.host.action', payload: { command: REPLAY_COMMANDS.next } });
  session.receive({ type: 'zenwave.host.action', payload: { command: 'workbench.action.quit' } });
  assert.deepEqual(commands, [REPLAY_COMMANDS.next]);

  replay.next();
  session.setTrace({ highlight: replay.highlight(), presentation: replay.presentation() });
  assert.equal(ofType('setHighlight').length, 2);

  session.setTrace(null);
  assert.deepEqual((ofType('setHighlight').at(-1) as { payload: unknown }).payload, { highlight: null });
  assert.equal(session.state, null);
  assert.equal(session.traceHighlight, null);
});

test('a trace set before the diagram is rendered is sent after it, and again when the diagram is drawn again', async () => {
  const { session, posted, ofType } = await diagram();
  session.setTrace({ highlight: { nodeIds: ['a'], edgeIds: [] }, presentation: new Replay('E1', undefined, STEPS).presentation() });
  session.invalidateRefresh();
  await session.refresh();
  const types = posted.map((message) => message.type);
  assert.deepEqual(types.slice(types.lastIndexOf('renderBundle')), ['renderBundle', 'setHighlight']);
  assert.equal(ofType('setHighlight').length, 2);
});

test('a replay leaves a variant for the full diagram', async () => {
  const { session } = await diagram();
  session.receive({ type: 'variantChanged', payload: { variant: 'v1' } });
  await session.refresh();
  assert.equal(session.lastRenderBundle?.variant, 'v1');
  await session.showFullDiagram();
  assert.equal(session.lastRenderBundle?.variant, null);
  const before = session.requests;
  await session.showFullDiagram();
  assert.equal(session.requests, before);
});

test('documents are named by a URI, an absolute path or a workspace-relative path', () => {
  assert.equal(classifyDocumentReference('file:///w/a.zfl'), 'uri');
  assert.equal(classifyDocumentReference('vscode-vfs://github/o/r/a.zfl'), 'uri');
  assert.equal(classifyDocumentReference('C:\\w\\a.zfl'), 'absolute');
  assert.equal(classifyDocumentReference('C:/w/a.zfl'), 'absolute');
  assert.equal(classifyDocumentReference('/w/a.zfl'), 'absolute');
  assert.equal(classifyDocumentReference('flows/a.zfl'), 'relative');
  assert.equal(classifyDocumentReference('a.zfl'), 'relative');
});

test('the tools pass on what the agent gave and nothing else', () => {
  assert.deepEqual(flowToolParams({ uri: URI }), {});
  assert.deepEqual(flowToolParams({ uri: URI, flow: 'F', semantics: { delivery: 'atLeastOnce' }, checks: ['E3'], start: 'S', stateId: 's1' }), { flow: 'F', semantics: { delivery: 'atLeastOnce' }, checks: ['E3'], start: 'S' });
});

test('a long result is shortened structurally, so the text is always valid JSON', () => {
  const small = cappedJson({ flow: 'F' });
  assert.deepEqual(small, { text: '{"flow":"F"}', omitted: 0 });
  const graph = { flow: 'F', start: 'S', complete: true, nodes: Array.from({ length: 200 }, (_, index) => ({ id: `s${index}`, pad: 'x'.repeat(50) })), edges: Array.from({ length: 300 }, (_, index) => ({ id: `e${index}` })) };
  const capped = cappedJson(graph, 2000);
  assert.ok(capped.text.length <= 2000);
  const parsed = JSON.parse(capped.text) as { nodes: unknown[]; edges: unknown[]; omitted: { nodes: number; edges?: number } };
  assert.ok(parsed.nodes.length < 200);
  assert.equal(parsed.omitted.nodes, 200 - parsed.nodes.length);
  assert.equal(capped.omitted, 200 - parsed.nodes.length + 300 - parsed.edges.length);
  assert.equal(graph.nodes.length, 200, 'the input is not changed');
  assert.ok(!capped.text.includes('left out'), 'no prose inside the JSON');
  // Nested lists (the findings of a start) are shortened where they are, and say so beside them.
  const nested = JSON.parse(cappedJson({ starts: [{ start: 'A', findings: Array.from({ length: 50 }, (_, index) => ({ check: 'E1', pad: 'y'.repeat(40), index })) }] }, 800, 2).text) as { starts: { findings: unknown[]; omitted: { findings: number } }[] };
  assert.equal(nested.starts[0]!.omitted.findings, 50 - nested.starts[0]!.findings.length);
});

test('a tool opens only a ZFL inside a trusted workspace, or one already open', () => {
  const access = { trusted: true, folders: ['file:///c%3A/work/shop'], openFlows: ['file:///c%3A/elsewhere/open.zfl'] };
  assert.deepEqual(documentAccess('file:///c%3A/work/shop/flows/order.zfl', access), { allowed: true });
  assert.deepEqual(documentAccess('file:///C:/Work/Shop/flows/order.zfl', access), { allowed: true });
  assert.deepEqual(documentAccess('file:///c%3A/elsewhere/open.zfl', access), { allowed: true });
  for (const refused of ['file:///c%3A/work/shop-other/order.zfl', 'file:///c%3A/work/shop/../secrets/order.zfl', 'file:///etc/passwd', 'https://example.com/work/shop/order.zfl', 'file:///c%3A/work/shop/notes.txt', 'file:///c%3A/work/shop/key.zfl.pem']) {
    const decision = documentAccess(refused, access);
    assert.equal(decision.allowed, false, refused);
    assert.match((decision as { reason: string }).reason, /ZFL document|outside the workspace/);
  }
  assert.match((documentAccess('file:///c%3A/work/shop/a.zfl', { ...access, trusted: false }) as { reason: string }).reason, /not trusted/);
  assert.equal(documentAccess('vscode-vfs://github/o/r/a.zfl', { ...access, folders: ['vscode-vfs://github/o/r'] }).allowed, true);
  assert.equal(documentAccess('vscode-vfs://github/o/other/a.zfl', { ...access, folders: ['vscode-vfs://github/o/r'] }).allowed, false);
  assert.equal(isInside('file:///w', 'file:///w'), true);
  assert.equal(isInside('file:///w/', 'file:///w/a'), true);
  assert.equal(isInside('file:///w', 'file:///wx/a'), false);
});

test('the manifest declares the tools, the commands and the replay keys the code uses', () => {
  const tools = manifest.contributes.languageModelTools as { name: string; modelDescription: string; inputSchema: { type: string; properties: Record<string, unknown>; required: string[] }; when: string }[];
  assert.deepEqual(tools.map((tool) => tool.name).sort(), Object.values(FLOW_TOOLS).map((tool) => tool.name).sort());
  for (const tool of Object.values(FLOW_TOOLS)) {
    const declared = tools.find((candidate) => candidate.name === tool.name)!;
    assert.ok(declared.modelDescription.length > 200, `${tool.name} describes itself to the model`);
    assert.equal(declared.inputSchema.type, 'object');
    assert.deepEqual(declared.inputSchema.required, ['uri']);
    assert.ok('uri' in declared.inputSchema.properties);
    const request = { exploration: 'flowExploration', stateGraph: 'flowStateGraph', trace: 'flowTrace' }[tool.support];
    assert.ok(declared.when.includes(`'zenwave/${request}' in zenwave.languageServerRequests`), `${tool.name} is offered only for a server that advertises its request`);
  }
  const commands = manifest.contributes.commands.map((command: { command: string }) => command.command);
  const palette = manifest.contributes.menus.commandPalette as { command: string; when?: string }[];
  for (const command of ['showCounterexample', 'replayCounterexample', 'replayNext', 'replayPrevious', 'replayClose']) {
    assert.ok(commands.includes(`zenwave.flow.${command}`), command);
    assert.ok(palette.some((entry) => entry.command === `zenwave.flow.${command}` && entry.when), `${command} has a when in the palette`);
  }
  const keys = manifest.contributes.keybindings as { command: string; key: string; when: string }[];
  for (const command of Object.values(REPLAY_COMMANDS)) {
    const binding = keys.find((candidate) => candidate.command === command);
    assert.ok(binding, command);
    assert.match(binding.when, /zenwave\.flowReplayActive/);
  }
});
