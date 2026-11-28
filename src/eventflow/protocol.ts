/**
 * What the extension and the upstream EventFlow page (`@zenwave360/vistas-eventflow-webview`)
 * say to each other. Pure: no editor API, so every rule is testable.
 *
 * The page's messages are the vistas package's (`index.d.ts`). The `zenwave.host.*`
 * messages are this extension's own, exchanged with the small host script it adds
 * to the page (see `page.ts`); the upstream page ignores unknown message types.
 */

import type { VariantTreeGroup } from '../lsp/requests.js';
import { validatePositions, type Positions } from './positions.js';

/** The custom editor's view type. */
export const EVENTFLOW_VIEW_TYPE = 'zenwave.eventflow';

/** The page protocol this extension speaks; pinned with the package in package.json `zenwaveEventFlowWebview`. */
export const EVENTFLOW_PROTOCOL = 'zenwave.eventflow.webview';
export const EVENTFLOW_PROTOCOL_VERSION = 1;

export type ViewMode = 'flow' | 'services';

/** How the flow is drawn: no lanes, or one band per system or per service (EF-R24). */
export type Lanes = 'none' | 'systems' | 'services';
export const LANES: readonly Lanes[] = ['none', 'systems', 'services'];

export interface DisplaySettings {
  readonly humanizeLabels: boolean;
  /** The lanes the page shows. Always `none` when the server does not advertise `flowLanes`. */
  readonly lanes: Lanes;
}

/** Host → page, per the vistas protocol. `flowGraph` and `serviceGraph` are the server's, by reference. */
export type PageMessage =
  | {
    readonly type: 'renderBundle';
    readonly payload: {
      readonly flowGraph: unknown;
      readonly serviceGraph: unknown;
      readonly viewMode: ViewMode;
      readonly displaySettings: DisplaySettings;
      /** Whether the server draws lanes (advertises `flowLanes`); when false the page keeps its Lanes control at `none` (EF-R24). */
      readonly lanesSupported: boolean;
      /**
       * Stable for one diagram, so the page keeps pan and zoom across edits.
       * One editor shows one document, and the server answers one pair of graphs for it,
       * so this is the document URI.
       */
      readonly diagramId: string;
      /** Only when the server advertised `flowVariants`; the dropdown is absent otherwise (EF-R12). */
      readonly variants?: readonly { readonly id: string; readonly title: string; readonly outcome?: string; readonly steps?: readonly string[] }[];
      /** The variants as a tree grouped by outcome, when the server built one (EF-R25). Sent with `variants`. */
      readonly variantTree?: readonly VariantTreeGroup[];
      /** The variant `flowGraph` shows, or `null` for the full diagram. Sent with `variants`. */
      readonly variant?: string | null;
      /** Only for the full diagram, when the server advertised `savedPositions` (EF-R14). */
      readonly savedPositions?: { readonly exists: boolean; readonly applied: boolean; readonly missing?: readonly string[] };
    };
  }
  | { readonly type: 'setViewMode'; readonly payload: { readonly viewMode: ViewMode } }
  | { readonly type: 'setDisplaySettings'; readonly payload: { readonly displaySettings: DisplaySettings } }
  | { readonly type: 'highlightNode'; readonly payload: { readonly nodeId: string | null } }
  /** A trace step on the flow diagram (FX-R13): emphasises the ids and dims the rest; `null` clears it. Sent only after the host has such a highlight. */
  | { readonly type: 'setHighlight'; readonly payload: { readonly highlight: { readonly nodeIds: readonly string[]; readonly edgeIds: readonly string[]; readonly label?: string } | null } }
  /** The findings of each failing variant by variant id (FV-R8): the page marks them in the dropdown. `null` clears them. */
  | { readonly type: 'setVariantMarks'; readonly payload: { readonly marks: Readonly<Record<string, readonly string[]>> | null } }
  /** The positions could not be written; the toolbar page shows the message in its status bar (EF-R22). */
  | { readonly type: 'savePositionsFailed'; readonly payload: { readonly message: string } };

/** Host → host script. */
export type HostMessage =
  | { readonly type: 'zenwave.host.state'; readonly payload: StatePresentation | null }
  | { readonly type: 'zenwave.host.probe'; readonly payload: { readonly requestId: number } }
  /** Clicks the page's own view selector, as a user would. For tests. */
  | { readonly type: 'zenwave.host.selectView'; readonly payload: { readonly viewMode: ViewMode } };

export type OutboundMessage = PageMessage | HostMessage;

export interface StateAction {
  readonly label: string;
  readonly command: string;
}

/** What the host script shows over (or above) the diagram. */
export interface StatePresentation {
  /** `overlay` covers the page: nothing to show. `banner` sits above a diagram still on screen. */
  readonly mode: 'overlay' | 'banner';
  readonly kind: string;
  readonly title: string;
  readonly detail?: string;
  readonly actions: readonly StateAction[];
}

/** What the host script reports from the rendered page when probed. For tests and diagnostics. */
export interface PageProbe {
  /** `data-id` of every rendered diagram node. */
  readonly nodeIds: readonly string[];
  /** `data-id` of the nodes carrying the renderer's highlight class. */
  readonly highlightedNodeIds: readonly string[];
  /** A trace highlight (FX-R13) is on the page: the diagram dims what it does not highlight. */
  readonly traceActive: boolean;
  /** `data-id` of the nodes and edges the trace highlight emphasises. */
  readonly traceNodeIds: readonly string[];
  readonly traceEdgeIds: readonly string[];
  /** The rendered text of the diagram, for label checks. */
  readonly text: string;
  /** The `kind` of the state the host script is showing, if any. */
  readonly stateKind: string | undefined;
  readonly stateMode: string | undefined;
  /** The view the page's selector shows, or undefined when the page has no selector. */
  readonly viewSelector: string | undefined;
  /** The options of the variant dropdown with their tooltips, non-breaking spaces as spaces; empty when the page has none. */
  readonly variantOptions: readonly { readonly label: string; readonly title: string }[];
  /** Stylesheets loaded from a URL (the page's own CSS). */
  readonly stylesheets: number;
  /** Content security policy violations the page reported, as directive and blocked URI. */
  readonly cspViolations: readonly string[];
}

export type Readiness =
  | { readonly kind: 'ready'; readonly protocolVersion: number }
  | { readonly kind: 'mismatch'; readonly message: string };

/**
 * Reads a `webviewReady` message. A page that states no version predates
 * versioning; one that states another version speaks another protocol. Both are
 * load failures that say so, rather than a diagram that breaks silently.
 */
export function readiness(payload: unknown): Readiness {
  const stated = typeof payload === 'object' && payload !== null ? payload as { protocol?: unknown; protocolVersion?: unknown } : {};
  if (stated.protocolVersion === undefined) {
    return { kind: 'mismatch', message: `The EventFlow page states no protocol version; this extension needs ${EVENTFLOW_PROTOCOL} version ${EVENTFLOW_PROTOCOL_VERSION}.` };
  }
  if (stated.protocol !== EVENTFLOW_PROTOCOL || stated.protocolVersion !== EVENTFLOW_PROTOCOL_VERSION) {
    return {
      kind: 'mismatch',
      message: `The EventFlow page speaks ${String(stated.protocol)} version ${String(stated.protocolVersion)}; this extension needs ${EVENTFLOW_PROTOCOL} version ${EVENTFLOW_PROTOCOL_VERSION}.`,
    };
  }
  return { kind: 'ready', protocolVersion: stated.protocolVersion };
}

/** Inbound messages from the page and the host script, by type. Anything else is ignored. */
export type InboundMessage =
  | { readonly type: 'viewModeChanged'; readonly payload: { readonly viewMode: ViewMode } }
  | { readonly type: 'variantChanged'; readonly payload: { readonly variant: string | null } }
  | { readonly type: 'labelsChanged'; readonly payload: { readonly humanize: boolean } }
  | { readonly type: 'lanesChanged'; readonly payload: { readonly lanes: Lanes } }
  | { readonly type: 'savePositions'; readonly payload: { readonly positions: Positions } }
  | { readonly type: 'webviewReady'; readonly payload?: unknown }
  | { readonly type: 'zenwave.host.loadError'; readonly payload: { readonly message: string } }
  | { readonly type: 'zenwave.host.action'; readonly payload: { readonly command: string } }
  | { readonly type: 'zenwave.host.probeResult'; readonly payload: PageProbe & { readonly requestId: number } };

export function inboundMessage(message: unknown): InboundMessage | undefined {
  if (typeof message !== 'object' || message === null) return undefined;
  const { type, payload } = message as { type?: unknown; payload?: unknown };
  const object = typeof payload === 'object' && payload !== null ? payload as Record<string, unknown> : undefined;
  switch (type) {
    case 'webviewReady':
      return { type, payload };
    case 'viewModeChanged':
      // Only the two known views; anything else is ignored like an unknown message.
      return object?.viewMode === 'flow' || object?.viewMode === 'services' ? { type, payload: { viewMode: object.viewMode } } : undefined;
    case 'variantChanged':
      return typeof object?.variant === 'string' || object?.variant === null ? { type, payload: { variant: object.variant } } : undefined;
    case 'labelsChanged':
      return typeof object?.humanize === 'boolean' ? { type, payload: { humanize: object.humanize } } : undefined;
    case 'lanesChanged':
      return LANES.includes(object?.lanes as Lanes) ? { type, payload: { lanes: object?.lanes as Lanes } } : undefined;
    case 'savePositions': {
      const positions = validatePositions(object?.positions);
      return positions ? { type, payload: { positions } } : undefined;
    }
    case 'zenwave.host.loadError':
      return { type, payload: { message: typeof object?.message === 'string' ? object.message : 'unknown error' } };
    case 'zenwave.host.action':
      return typeof object?.command === 'string' ? { type, payload: { command: object.command } } : undefined;
    case 'zenwave.host.probeResult':
      return typeof object?.requestId === 'number' ? { type, payload: object as unknown as PageProbe & { requestId: number } } : undefined;
    default:
      return undefined;
  }
}
