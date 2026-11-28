import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { documentFailure, ZENWAVE_REQUESTS, ZenwaveRequests } from '../../src/lsp/requests.js';
import type { RequestResult } from '../../src/lsp/supervisor.js';

/** Wire samples recorded from @zenwave360/lsp-js 0.1.0-SNAPSHOT (zenwave-lsp d7156e7). */
const samples = join(dirname(fileURLToPath(import.meta.url)), '../fixtures/lsp-samples');
const json = (name: string): unknown => JSON.parse(readFileSync(join(samples, name), 'utf8'));
const result = (name: string): unknown => (json(name) as { result: unknown }).result;
const error = (name: string) => (json(name) as { error: { code: number; message: string; data?: unknown } }).error;

function issuer(answer: (method: string) => RequestResult) {
  const sent: { method: string; params: unknown }[] = [];
  const requests = new ZenwaveRequests({
    request: async (method, params) => { sent.push({ method, params }); return answer(method); },
  });
  return { sent, requests };
}

test('every request the server advertises today has a wrapper sending the wire params', async () => {
  const { sent, requests } = issuer(() => ({ kind: 'ok', value: null }));
  await requests.hierarchy('file:///w/a.zfl');
  await requests.forwardReferences('file:///w/a.zfl', 'file:///w/a.zfl#x');
  await requests.organizeZflServices('file:///w/a.zfl');
  await requests.organizeZflServices('file:///w/a.zfl', 'full');
  await requests.organizeZflServices('file:///w/a.zfl', 'additive');
  await requests.eventFlowViews('file:///w/a.zfl');
  await requests.eventFlowViews('file:///w/a.zfl', 'happy');
  await requests.preview('file:///w/a.zfl');
  await requests.preview('file:///w/a.zfl', 'SEPARATE_VARIANTS');
  await requests.symbolAt('file:///w/a.zfl', { line: 14, character: 30 });
  assert.deepEqual(sent, [
    { method: 'zenwave/hierarchy', params: { uri: 'file:///w/a.zfl' } },
    { method: 'zenwave/forwardReferences', params: { uri: 'file:///w/a.zfl', semanticId: 'file:///w/a.zfl#x' } },
    { method: 'zenwave/organizeZflServices', params: { uri: 'file:///w/a.zfl' } },
    { method: 'zenwave/organizeZflServices', params: { uri: 'file:///w/a.zfl', mode: 'full' } },
    { method: 'zenwave/organizeZflServices', params: { uri: 'file:///w/a.zfl', mode: 'additive' } },
    { method: 'zenwave/eventFlowViews', params: { textDocument: { uri: 'file:///w/a.zfl' } } },
    { method: 'zenwave/eventFlowViews', params: { textDocument: { uri: 'file:///w/a.zfl' }, variant: 'happy' } },
    { method: 'zenwave/preview', params: { textDocument: { uri: 'file:///w/a.zfl' } } },
    { method: 'zenwave/preview', params: { textDocument: { uri: 'file:///w/a.zfl' }, sequenceRenderMode: 'SEPARATE_VARIANTS' } },
    { method: 'zenwave/symbolAt', params: { textDocument: { uri: 'file:///w/a.zfl' }, position: { line: 14, character: 30 } } },
  ]);
  const newer: string[] = [ZENWAVE_REQUESTS.conceptAt, ZENWAVE_REQUESTS.statResource, ZENWAVE_REQUESTS.readResource,
    ZENWAVE_REQUESTS.flowExploration, ZENWAVE_REQUESTS.flowStateGraph, ZENWAVE_REQUESTS.flowTrace, ZENWAVE_REQUESTS.flowWalk]; // not in the recorded list of that server
  assert.deepEqual(Object.values(ZENWAVE_REQUESTS).filter((method) => !newer.includes(method)),
    // The server still advertises reverseReferences; this client no longer calls it (Find References replaced it, NAV-R19).
    json('customRequests.json').filter((method) => method !== 'zenwave/reverseReferences'));
});

test('flowWalk sends the document, and the flow only when given (FV-R8, FV-R9)', async () => {
  const walk = { flow: 'OrderFlow', variants: [], endLines: [] };
  const { sent, requests } = issuer(() => ({ kind: 'ok', value: walk }));
  assert.deepEqual(await requests.flowWalk('file:///w/a.zfl'), { kind: 'ok', value: walk });
  await requests.flowWalk('file:///w/a.zfl', 'Second');
  assert.deepEqual(sent, [
    { method: 'zenwave/flowWalk', params: { textDocument: { uri: 'file:///w/a.zfl' } } },
    { method: 'zenwave/flowWalk', params: { textDocument: { uri: 'file:///w/a.zfl' }, flow: 'Second' } },
  ]);
  const bad = issuer(() => ({ kind: 'ok', value: { flow: 3 } }));
  assert.equal((await bad.requests.flowWalk('file:///w/a.zfl')).kind, 'failed');
});

test('flowWalk skips malformed entries and treats line, member and command as optional (FV-R8, FV-R9)', async () => {
  const good = { check: 'end-state-not-expected', severity: 'warning', message: 'Payment ends CAPTURED', states: ['CAPTURED'] };
  const raw = {
    flow: 'OrderFlow',
    variants: [
      { variantId: 'v1', title: 'one', failing: true, boundReached: false, findings: [good, { ...good, line: 4, member: 'Payment', command: 'capture' }, { check: 1 }, 'x', null] },
      { variantId: 'v3', title: 'three', failing: true, boundReached: false, findings: [{ ...good, line: 2.5 }] },
      { variantId: 'v2', title: 'two', failing: false },
      { title: 'no id' },
      7,
    ],
    endLines: [
      { line: 5, outcome: 'completed', members: [
        { member: 'Payment', expected: ['A'], atRest: ['B', 3], reachesExpected: false, failingVariants: ['v1'] },
        { member: 'Order', expected: 'CONFIRMED', atRest: [], reachesExpected: true, failingVariants: [] },
        { member: 'Shipment', expected: [], atRest: [], failingVariants: [] },
        null,
      ] },
      { line: 'six', outcome: 'x', members: [] },
      { line: 1.5, outcome: 'x', members: [] },
      { line: 0, outcome: 'x', members: [] },
      { line: 7, outcome: 'cancelled', members: 'none' },
      [],
    ],
  };
  const { requests } = issuer(() => ({ kind: 'ok', value: raw }));
  const result = await requests.flowWalk('file:///w/a.zfl');
  assert.equal(result.kind, 'ok');
  if (result.kind !== 'ok') return;
  assert.deepEqual(result.value.variants.map((variant) => [variant.variantId, variant.findings.length]), [['v1', 2], ['v3', 1], ['v2', 0]]);
  assert.equal('line' in result.value.variants[1]!.findings[0]!, false, 'a line that is not a whole number is dropped');
  assert.deepEqual(result.value.variants[0]!.findings[0], { ...good });
  assert.equal('line' in result.value.variants[0]!.findings[0]!, false, 'an unknown line is absent');
  assert.deepEqual(result.value.variants[0]!.findings[1], { ...good, line: 4, member: 'Payment', command: 'capture' });
  assert.deepEqual(result.value.endLines, [{ line: 5, outcome: 'completed', members: [{ member: 'Payment', expected: ['A'], atRest: ['B'], reachesExpected: false, failingVariants: ['v1'] }] }]);
});

test('conceptAt sends the cursor position and normalizes several, truncated, empty, and no-architecture answers', async () => {
  const first = { id: 'architecture://orders', kind: 'service', name: 'Orders', identityOrigin: 'manifest' };
  const second = { id: 'architecture://orders/create', kind: 'command', name: 'Create Order', identityOrigin: 'model' };
  const answers: unknown[] = [
    { elements: [first, second], truncated: true },
    { concepts: [], truncated: false },
    [], // The current server's no-architecture result is its legacy empty list.
  ];
  const { sent, requests } = issuer(() => ({ kind: 'ok', value: answers.shift() }));
  assert.deepEqual(await requests.conceptAt('file:///w/orders.zdl', { line: 8, character: 4 }),
    { kind: 'ok', value: { concepts: [first, second], truncated: true } });
  assert.deepEqual(await requests.conceptAt('file:///w/orders.zdl', { line: 9, character: 0 }),
    { kind: 'ok', value: { concepts: [], truncated: false } });
  assert.deepEqual(await requests.conceptAt('file:///w/no-architecture.zdl', { line: 0, character: 0 }),
    { kind: 'ok', value: { concepts: [], truncated: false } });
  assert.deepEqual(sent, [
    { method: 'zenwave/conceptAt', params: { uri: 'file:///w/orders.zdl', position: { line: 8, character: 4 } } },
    { method: 'zenwave/conceptAt', params: { uri: 'file:///w/orders.zdl', position: { line: 9, character: 0 } } },
    { method: 'zenwave/conceptAt', params: { uri: 'file:///w/no-architecture.zdl', position: { line: 0, character: 0 } } },
  ]);
});

test('recorded server answers pass through unchanged and unexpected shapes fail', async () => {
  const answers: Record<string, unknown> = {
    'zenwave/hierarchy': result('hierarchy-unopened-manifest.json'),
    'zenwave/eventFlowViews': result('eventFlowViews.json'),
    'zenwave/preview': result('preview-zdl.json'),
    'zenwave/symbolAt': result('symbolAt-command.json'),
    'zenwave/forwardReferences': result('forwardReferences-from-symbolAt-command.json'),
  };
  const { requests } = issuer((method) => ({ kind: 'ok', value: answers[method] }));
  const hierarchy = await requests.hierarchy('file:///workspace/zenwave-architecture.yml');
  assert.equal(hierarchy.kind === 'ok' && hierarchy.value[0]?.children[0]?.label, 'orders');
  const views = await requests.eventFlowViews('file:///workspace/checkout.zfl');
  assert.equal(views.kind === 'ok' && views.value.flowGraph.schema, 'zfl.eventflow.view@1');
  assert.equal(views.kind === 'ok' && views.value, answers['zenwave/eventFlowViews'], 'forwarded unchanged');
  const preview = await requests.preview('file:///workspace/model.zdl');
  assert.equal(preview.kind === 'ok' && preview.value.defaultRepresentationId, 'domain');
  const symbol = await requests.symbolAt('file:///workspace/checkout.zfl', { line: 14, character: 30 });
  assert.equal(symbol.kind === 'ok' && symbol.value?.semanticId, 'file:///workspace/checkout.zfl#flows.CheckoutFlow.commands.createOrder');
  const references = await requests.forwardReferences('file:///workspace/checkout.zfl', 'x');
  assert.equal(references.kind === 'ok' && references.value[0]?.relationType, 'uses');
  assert.deepEqual(await issuer(() => ({ kind: 'ok', value: null })).requests.symbolAt('file:///w', { line: 8, character: 0 }),
    { kind: 'ok', value: null });
  assert.equal((await issuer(() => ({ kind: 'ok', value: { nodes: [] } })).requests.eventFlowViews('file:///w')).kind, 'failed');
  assert.deepEqual(await issuer(() => ({ kind: 'unsupported', method: 'zenwave/preview' })).requests.preview('file:///w'),
    { kind: 'unsupported', method: 'zenwave/preview' });
});

test('document failures are read from the -32803 error data', () => {
  const unreadable = error('error-unreadable.json');
  const failure = documentFailure({ kind: 'failed', reason: unreadable.message, code: unreadable.code, data: unreadable.data });
  assert.equal(failure?.kind, 'documentUnreadable');
  assert.equal(failure?.diagnostics.length, 2);
  const notFound = error('error-hierarchy-notFound.json');
  assert.deepEqual(documentFailure({ kind: 'failed', reason: notFound.message, code: notFound.code, data: notFound.data }),
    { kind: 'documentNotFound', diagnostics: [] });
  const invalid = error('error-hierarchy-invalidParams.json');
  assert.equal(documentFailure({ kind: 'failed', reason: invalid.message, code: invalid.code }), undefined);
  assert.equal(documentFailure({ kind: 'failed', reason: 'timeout' }), undefined);
  assert.equal(documentFailure({ kind: 'no-server', reason: 'x' }), undefined);
});
