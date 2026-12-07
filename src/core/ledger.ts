/**
 * Append-only ledger store: JSONL events + derived in-memory index.
 *
 * The ledger is the heart of DepLedger: every pin, reason, bump, rejection
 * and rollback is a durable event. The file format is newline-delimited JSON
 * (one event per line) so it can be appended to safely and replayed in order.
 *
 * This module is pure: no filesystem, no DOM, no editor APIs. Callers read
 * and write the JSONL text; the store parses, validates, indexes and
 * serializes it.
 */

import { compareSemver } from './semver.js';

/** Event kinds recorded in the ledger. */
export type LedgerEventType =
  | 'pin' // a package was pinned at a version, with a reason
  | 'bump' // a pin moved from one version to another
  | 'reject' // a proposed bump was rejected
  | 'rollback' // a previously applied bump was reverted
  | 'note'; // free-form annotation attached to a package

/** A validated ledger event. */
export interface LedgerEvent {
  readonly type: LedgerEventType;
  /** ISO-8601 timestamp of when the event happened. */
  readonly ts: string;
  /** Package name, e.g. "lodash" or "requests". */
  readonly pkg: string;
  /** Version the event refers to (required for pin/bump/rollback). */
  readonly version?: string;
  /** Previous version (required for bump/rollback). */
  readonly from?: string;
  /** Target version (required for bump/reject). */
  readonly to?: string;
  /** Why the pin exists (required for pin events). */
  readonly reason?: string;
  /** Ecosystem the package belongs to, e.g. "npm" or "pypi". */
  readonly ecosystem?: string;
  /** Plan digest tying a bump/rollback to an approved plan. */
  readonly planDigest?: string;
  /** Free-form text for note events, or extra context on any event. */
  readonly detail?: string;
}

/** A line that failed to parse or validate during replay. */
export interface CorruptLine {
  /** 1-based line number in the source text. */
  readonly line: number;
  /** The raw text of the line. */
  readonly text: string;
  /** Human-readable explanation of the failure. */
  readonly error: string;
}

/** Result of replaying a JSONL ledger. */
export interface ReplayResult {
  readonly events: readonly LedgerEvent[];
  readonly corrupt: readonly CorruptLine[];
}

/** What went wrong with an event. */
export class LedgerValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'LedgerValidationError';
  }
}

const EVENT_TYPES: readonly string[] = [
  'pin',
  'bump',
  'reject',
  'rollback',
  'note',
];

const OPTIONAL_STRING_FIELDS = [
  'version',
  'from',
  'to',
  'reason',
  'ecosystem',
  'planDigest',
  'detail',
] as const;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return (
    typeof value === 'object' &&
    value !== null &&
    !Array.isArray(value)
  );
}

function requireString(
  obj: Record<string, unknown>,
  field: string,
  ctx: string,
): string {
  const value = obj[field];
  if (typeof value !== 'string' || value.length === 0) {
    throw new LedgerValidationError(
      `${ctx}: field "${field}" must be a non-empty string`,
    );
  }
  return value;
}

function optionalString(
  obj: Record<string, unknown>,
  field: string,
  ctx: string,
): string | undefined {
  const value = obj[field];
  if (value === undefined) return undefined;
  if (typeof value !== 'string') {
    throw new LedgerValidationError(
      `${ctx}: field "${field}" must be a string when present`,
    );
  }
  return value;
}

/**
 * Validate an unknown value as a LedgerEvent, returning the typed event.
 * Throws LedgerValidationError with a precise message on any problem.
 */
export function validateEvent(input: unknown): LedgerEvent {
  if (!isPlainObject(input)) {
    throw new LedgerValidationError('event must be a JSON object');
  }
  const ctx = 'event';

  const type = requireString(input, 'type', ctx);
  if (!EVENT_TYPES.includes(type)) {
    throw new LedgerValidationError(
      `event: unknown type ${JSON.stringify(type)} (expected one of ${EVENT_TYPES.join(', ')})`,
    );
  }

  const ts = requireString(input, 'ts', ctx);
  if (Number.isNaN(Date.parse(ts))) {
    throw new LedgerValidationError(
      `event: field "ts" must be a parseable ISO-8601 timestamp, got ${JSON.stringify(ts)}`,
    );
  }

  const pkg = requireString(input, 'pkg', ctx);

  for (const field of OPTIONAL_STRING_FIELDS) {
    optionalString(input, field, ctx);
  }

  // Reject unknown fields so typos never silently enter the ledger.
  const known = new Set<string>(['type', 'ts', 'pkg', ...OPTIONAL_STRING_FIELDS]);
  for (const key of Object.keys(input)) {
    if (!known.has(key)) {
      throw new LedgerValidationError(
        `event: unknown field ${JSON.stringify(key)}`,
      );
    }
  }

  // Per-type required fields.
  // Note: `reason` is intentionally optional on pin events at the schema
  // level — the ledger must be able to record an unexplained pin so the
  // audit lint rule (step 7) can flag it.
  if (type === 'pin') {
    requireString(input, 'version', ctx);
  }
  if (type === 'bump' || type === 'rollback') {
    requireString(input, 'from', ctx);
    requireString(input, 'to', ctx);
  }
  if (type === 'reject') {
    requireString(input, 'to', ctx);
  }

  const event: LedgerEvent = {
    type: type as LedgerEventType,
    ts,
    pkg,
  };
  for (const field of OPTIONAL_STRING_FIELDS) {
    const value = optionalString(input, field, ctx);
    if (value !== undefined) {
      (event as unknown as Record<string, unknown>)[field] = value;
    }
  }
  return event;
}

/**
 * Parse and validate a JSONL ledger text.
 *
 * Corrupt handling modes:
 * - "throw" (default): the first corrupt line aborts replay with an error.
 * - "skip": corrupt lines are recorded in `corrupt` and replay continues.
 * - "collect": same as "skip" but also returns every corrupt line found.
 */
export function replayLedger(
  text: string,
  options: { onCorrupt?: 'throw' | 'skip' } = {},
): ReplayResult {
  const onCorrupt = options.onCorrupt ?? 'throw';
  const events: LedgerEvent[] = [];
  const corrupt: CorruptLine[] = [];

  const lines = text.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i];
    if (raw === undefined) continue;
    const trimmed = raw.trim();
    if (trimmed.length === 0) continue; // tolerate blank lines

    let event: LedgerEvent;
    try {
      event = validateEvent(JSON.parse(trimmed));
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (onCorrupt === 'throw') {
        throw new LedgerValidationError(
          `corrupt ledger at line ${i + 1}: ${message}`,
        );
      }
      corrupt.push({ line: i + 1, text: raw, error: message });
      continue;
    }
    events.push(event);
  }

  return { events, corrupt };
}

/**
 * Serialize events back to canonical JSONL (one event per line, trailing
 * newline). Field order is normalized so serialization is stable.
 */
export function serializeLedger(events: readonly LedgerEvent[]): string {
  const lines = events.map((event) => {
    const obj: Record<string, unknown> = {
      type: event.type,
      ts: event.ts,
      pkg: event.pkg,
    };
    for (const field of OPTIONAL_STRING_FIELDS) {
      const value = event[field];
      if (value !== undefined) obj[field] = value;
    }
    return JSON.stringify(obj);
  });
  return lines.length > 0 ? `${lines.join('\n')}\n` : '';
}

/** Derived per-package state computed by replaying the event stream. */
export interface PackageState {
  readonly pkg: string;
  /** Version currently pinned (from the latest pin/bump/rollback). */
  readonly currentVersion: string | null;
  /** Reason attached to the most recent pin event, if any. */
  readonly reason: string | null;
  /** Timestamp of the most recent event for this package. */
  readonly lastEventTs: string | null;
  /** Timestamp of the most recent bump event, if any. */
  readonly lastBumpTs: string | null;
  /**
   * True when the ledger shows this package has ever been pinned (a pin,
   * bump or rollback event, or any event carrying a `from` version).
   */
  readonly pinned: boolean;
  readonly eventCount: number;
  /** All events for this package, in ledger order. */
  readonly events: readonly LedgerEvent[];
}

/**
 * An append-only ledger with a derived in-memory index.
 *
 * Events are only ever appended; the index is rebuilt from the event stream
 * so replay is always the source of truth.
 */
export class Ledger {
  private readonly events: LedgerEvent[] = [];

  /** Append a validated event. Returns the stored event. */
  add(event: LedgerEvent): LedgerEvent {
    // Re-validate so hand-built objects cannot bypass the schema.
    const validated = validateEvent(event);
    this.events.push(validated);
    return validated;
  }

  /** Append an event described as plain data (validated + stored). */
  addRaw(input: unknown): LedgerEvent {
    return this.add(validateEvent(input));
  }

  /** All events in ledger order. */
  all(): readonly LedgerEvent[] {
    return this.events;
  }

  /** Number of events in the ledger. */
  get size(): number {
    return this.events.length;
  }

  /** Events for one package, in ledger order. */
  forPackage(pkg: string): readonly LedgerEvent[] {
    return this.events.filter((e) => e.pkg === pkg);
  }

  /**
   * Rebuild the derived index: per-package current version, latest reason,
   * last bump timestamp and event counts.
   */
  index(): Map<string, PackageState> {
    const byPkg = new Map<string, PackageState>();
    for (const event of this.events) {
      let state = byPkg.get(event.pkg);
      if (state === undefined) {
        state = {
          pkg: event.pkg,
          currentVersion: null,
          reason: null,
          lastEventTs: null,
          lastBumpTs: null,
          pinned: false,
          eventCount: 0,
          events: [],
        };
        byPkg.set(event.pkg, state);
      }

      const events = [...state.events, event];
      let currentVersion = state.currentVersion;
      if (
        (event.type === 'pin' || event.type === 'bump' || event.type === 'rollback') &&
        event.version !== undefined
      ) {
        currentVersion = event.version;
      }
      // A bump/rollback without an explicit version falls back to `to`.
      if (
        (event.type === 'bump' || event.type === 'rollback') &&
        event.version === undefined &&
        event.to !== undefined
      ) {
        currentVersion = event.to;
      }
      // A bump/rollback carries its `from` version: the package was already
      // pinned before the bump, so it is not an unexplained pin.
      const pinned =
        event.type === 'pin' ||
        event.type === 'bump' ||
        event.type === 'rollback' ||
        event.from !== undefined;

      const reason =
        (event.type === 'pin' && event.reason !== undefined) ||
        (event.type === 'note' && event.reason !== undefined)
          ? event.reason
          : state.reason;

      const lastBumpTs =
        event.type === 'bump' ? event.ts : state.lastBumpTs;

      byPkg.set(event.pkg, {
        pkg: event.pkg,
        currentVersion,
        reason,
        lastEventTs: event.ts,
        lastBumpTs,
        pinned: state.pinned || pinned,
        eventCount: state.eventCount + 1,
        events,
      });
    }
    return byPkg;
  }

  /** Packages whose current pin has no recorded reason. */
  unexplainedPins(): readonly string[] {
    const result: string[] = [];
    for (const state of this.index().values()) {
      if (state.pinned && state.reason === null) {
        result.push(state.pkg);
      }
    }
    return result;
  }

  /** Serialize the whole ledger to canonical JSONL. */
  toJSONL(): string {
    return serializeLedger(this.events);
  }

  /**
   * Replace the ledger contents by replaying JSONL text.
   * Corrupt lines follow `options.onCorrupt` (default "throw").
   */
  load(text: string, options: { onCorrupt?: 'throw' | 'skip' } = {}): ReplayResult {
    const result = replayLedger(text, options);
    this.events.length = 0;
    this.events.push(...result.events);
    return result;
  }

  /**
   * Build a Ledger from JSONL text in one call.
   */
  static fromJSONL(text: string, options: { onCorrupt?: 'throw' | 'skip' } = {}): Ledger {
    const ledger = new Ledger();
    ledger.load(text, options);
    return ledger;
  }
}

/**
 * Compare two versions using semver ordering; returns true when `a` is
 * strictly newer than `b`. Exposed for later steps (risk scoring, planner).
 */
export function isNewer(a: string, b: string): boolean {
  return compareSemver(a, b) > 0;
}