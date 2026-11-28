import assert from 'node:assert/strict';
import test from 'node:test';
import type { FlowWalk, FlowWalkFinding } from '../../src/lsp/requests.js';
import { endHints, flowRanges, variantMarks, within } from '../../src/flowwalk/walk.js';

const finding = (message: string, severity = 'warning'): FlowWalkFinding => ({ check: 'end-state-not-expected', severity, message, line: 3, member: 'Payment', states: [] });

const walk: FlowWalk = {
  flow: 'OrderFlow',
  variants: [
    { variantId: 'sequence:completed:0', title: 'from Start → authorized to completed', failing: true, findings: [finding('Payment ends CAPTURED'), finding('Payment ends CAPTURED'), finding('note', 'information')], boundReached: false },
    { variantId: 'sequence:cancelled:1', title: 'from Start → declined to cancelled', failing: false, findings: [finding('a terminal state', 'information')], boundReached: false },
    { variantId: 'sequence:completed:2', title: 'from Start → authorized → retried to completed', failing: true, findings: [], boundReached: false },
  ],
  endLines: [
    {
      line: 52, outcome: 'completed',
      members: [
        { member: 'Order', expected: ['CONFIRMED'], atRest: ['CONFIRMED'], reachesExpected: true, failingVariants: [] },
        { member: 'Payment', expected: ['AUTHORIZED'], atRest: ['CAPTURED'], reachesExpected: false, failingVariants: ['sequence:completed:0', 'sequence:completed:2'] },
        { member: 'Shipment', expected: [], atRest: ['none'], reachesExpected: true, failingVariants: [] },
      ],
    },
    { line: 53, outcome: 'cancelled', members: [{ member: 'Payment', expected: ['VOIDED'], atRest: ['VOIDED'], reachesExpected: true, failingVariants: [] }] },
  ],
};

test('only the variants the server says fail are marked, with their distinct warnings (FV-R8)', () => {
  const marks = variantMarks(walk);
  assert.deepEqual(Object.keys(marks), ['sequence:completed:0', 'sequence:completed:2']);
  assert.deepEqual(marks['sequence:completed:0'], ['Payment ends CAPTURED'], 'a repeat and an information are not listed');
  assert.deepEqual(marks['sequence:completed:2'], ['from Start → authorized → retried to completed'], 'a failing variant with no message is still marked, by its title');
  assert.deepEqual(variantMarks({ flow: 'F', variants: [], endLines: [] }), {});
});

test('an end line shows one hint per member that expects states, ✓ when it reaches them and ✗ with the count when it does not (FV-R9)', () => {
  const hints = endHints(walk);
  assert.deepEqual(hints.map((hint) => [hint.line, hint.label]), [
    [52, 'Order: CONFIRMED ✓'],
    [52, 'Payment: expected AUTHORIZED, reaches CAPTURED ✗ (2 variants)'],
    [53, 'Payment: VOIDED ✓'],
  ]);
  assert.deepEqual(hints.map((hint) => hint.ok), [true, false, true]);
});

test('hovering a failing hint lists the titles of the failing variants (FV-R9)', () => {
  const [, failing, passing] = endHints(walk);
  assert.ok(failing!.tooltip.includes('- from Start → authorized to completed') && failing!.tooltip.includes('- from Start → authorized → retried to completed'), failing!.tooltip);
  assert.ok(!passing!.tooltip.includes('Failing variants'));
  const one = endHints({ ...walk, endLines: [{ line: 5, outcome: 'completed', members: [{ member: 'Payment', expected: ['A', 'B'], atRest: ['C', 'D'], reachesExpected: false, failingVariants: ['sequence:completed:0'] }] }] });
  assert.equal(one[0]!.label, 'Payment: expected A | B, reaches C | D ✗ (1 variant)');
});

test('a flow with no view has nothing to show', () => {
  assert.deepEqual(endHints({ flow: 'F', variants: [], endLines: [] }), []);
});

test('the flows of a document are found by their flow lines, and a flow keeps only the hints on its own lines (FV-R9)', () => {
  const text = ['systems {}', 'flow First {', '  end a', '}', '', '  flow Second {', '  end b', '}'].join('\r\n');
  const ranges = flowRanges(text);
  assert.deepEqual(ranges.map((range) => [range.name, range.from]), [['First', 2], ['Second', 6]]);
  assert.deepEqual(flowRanges('systems {}'), []);
  const hints = endHints({ ...walk, endLines: [
    { line: 3, outcome: 'a', members: [{ member: 'Order', expected: ['X'], atRest: ['X'], reachesExpected: true, failingVariants: [] }] },
    { line: 7, outcome: 'b', members: [{ member: 'Order', expected: ['Y'], atRest: ['Y'], reachesExpected: true, failingVariants: [] }] },
  ] });
  assert.deepEqual(within(hints, ranges[0]!).map((hint) => hint.line), [3]);
  assert.deepEqual(within(hints, ranges[1]!).map((hint) => hint.line), [7]);
});
