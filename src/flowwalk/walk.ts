/**
 * What the extension shows of the lifecycle walk of a flow (FV-R8, FV-R9). Pure: no editor API, so the marks and the hints
 * are unit-tested. The server walks; this only chooses the words.
 */
import type { FlowWalk, FlowWalkEndLine, FlowWalkEndMember } from '../lsp/requests.js';

/** The findings of each failing variant by variant id, for the variant tree and the Sequence Diagrams selector (FV-R8). */
export type VariantMarks = Readonly<Record<string, readonly string[]>>;

export const FAILING = '✗';
export const PASSING = '✓';

/** A variant is marked when the server says it fails; its marks are the messages of its warnings. */
export function variantMarks(walk: FlowWalk): VariantMarks {
  const marks: Record<string, string[]> = {};
  for (const variant of walk.variants) {
    if (!variant.failing) continue;
    const messages = [...new Set(variant.findings.filter((finding) => finding.severity === 'warning').map((finding) => finding.message))];
    marks[variant.variantId] = messages.length > 0 ? messages : [variant.title];
  }
  return marks;
}

/** One inlay hint on an `end` line: its 1-based line, the text, and what hovering shows (FV-R9). */
export interface EndHint {
  readonly line: number;
  readonly member: string;
  readonly label: string;
  readonly ok: boolean;
  /** Markdown: the expectation, and the failing variants' titles. */
  readonly tooltip: string;
}

const list = (states: readonly string[]): string => (states.length === 0 ? 'none' : states.join(' | '));

function hintOf(line: FlowWalkEndLine, member: FlowWalkEndMember, titles: ReadonlyMap<string, string>): EndHint {
  const ok = member.reachesExpected;
  const failing = member.failingVariants;
  const label = ok
    ? `${member.member}: ${list(member.atRest)} ${PASSING}`
    : `${member.member}: expected ${list(member.expected)}, reaches ${list(member.atRest)} ${FAILING} (${failing.length} variant${failing.length === 1 ? '' : 's'})`;
  const lines = [`**${member.member}** at rest on \`${line.outcome}\`: ${list(member.atRest)}`, `Expected: ${list(member.expected)}`];
  if (!ok) lines.push('', 'Failing variants:', ...failing.map((id) => `- ${titles.get(id) ?? id}`));
  return { line: line.line, member: member.member, label, ok, tooltip: lines.join('\n') };
}

/** One hint per member of each `end` line that expects states. A member with nothing expected has no hint. */
export function endHints(walk: FlowWalk): EndHint[] {
  const titles = new Map(walk.variants.map((variant) => [variant.variantId, variant.title] as const));
  return walk.endLines.flatMap((line) => line.members.filter((member) => member.expected.length > 0).map((member) => hintOf(line, member, titles)));
}
