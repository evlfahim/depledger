import { describe, expect, it } from 'vitest';
import {
  Ledger,
  LedgerValidationError,
  isNewer,
  replayLedger,
  serializeLedger,
  validateEvent,
  type LedgerEvent,
} from '../src/core/ledger.js';

const TS1 = '2026-01-01T00:00:00.000Z';
const TS2 = '2026-02-01T00:00:00.000Z';
const TS3 = '2026-03-01T00:00:00.000Z';

function pinEvent(overrides: Partial<LedgerEvent> = {}): LedgerEvent {
  return {
    type: 'pin',
    ts: TS1,
    pkg: 'lodash',
    version: '4.17.21',
    reason: 'transitive dep of express; must stay on 4.x',
    ...overrides,
  };
}

describe('validateEvent', () => {
  it('accepts a valid pin event', () => {
    const event = validateEvent({
      type: 'pin',
      ts: TS1,
      pkg: 'lodash',
      version: '4.17.21',
      reason: 'needed for express',
    });
    expect(event.type).toBe('pin');
    expect(event.pkg).toBe('lodash');
    expect(event.reason).toBe('needed for express');
  });

  it('rejects unknown event types', () => {
    expect(() =>
      validateEvent({ type: 'shrug', ts: TS1, pkg: 'x' }),
    ).toThrow(LedgerValidationError);
  });

  it('rejects missing required fields', () => {
    expect(() => validateEvent({ type: 'pin', ts: TS1 })).toThrow(
      /pkg/,
    );
    expect(() => validateEvent({ type: 'pin', ts: TS1, pkg: 'x' })).toThrow(
      /version/,
    );
  });

  it('allows a pin without a reason (flagged later by the audit lint rule)', () => {
    const event = validateEvent({
      type: 'pin',
      ts: TS1,
      pkg: 'left-pad',
      version: '1.3.0',
    });
    expect(event.reason).toBeUndefined();
  });

  it('rejects invalid timestamps', () => {
    expect(() =>
      validateEvent({ type: 'note', ts: 'not-a-date', pkg: 'x' }),
    ).toThrow(/ts/);
  });

  it('rejects unknown fields', () => {
    expect(() =>
      validateEvent({ type: 'note', ts: TS1, pkg: 'x', bogus: 1 }),
    ).toThrow(/unknown field/);
  });

  it('requires from/to on bump and rollback, to on reject', () => {
    expect(() =>
      validateEvent({ type: 'bump', ts: TS1, pkg: 'x' }),
    ).toThrow(/from/);
    expect(() =>
      validateEvent({ type: 'rollback', ts: TS1, pkg: 'x', from: '1.0.0' }),
    ).toThrow(/to/);
    expect(() =>
      validateEvent({ type: 'reject', ts: TS1, pkg: 'x' }),
    ).toThrow(/to/);
  });

  it('accepts bump/rollback/reject/note with their fields', () => {
    expect(
      validateEvent({
        type: 'bump',
        ts: TS1,
        pkg: 'x',
        from: '1.0.0',
        to: '1.1.0',
        planDigest: 'abc123',
      }).type,
    ).toBe('bump');
    expect(
      validateEvent({ type: 'note', ts: TS1, pkg: 'x', detail: 'hi' }).type,
    ).toBe('note');
  });
});

describe('replayLedger', () => {
  it('replays a well-formed JSONL ledger in order', () => {
    const text = [
      JSON.stringify(pinEvent()),
      JSON.stringify({
        type: 'bump',
        ts: TS2,
        pkg: 'lodash',
        from: '4.17.20',
        to: '4.17.21',
      }),
    ].join('\n');
    const result = replayLedger(text);
    expect(result.events).toHaveLength(2);
    expect(result.events[0]?.type).toBe('pin');
    expect(result.events[1]?.type).toBe('bump');
    expect(result.corrupt).toHaveLength(0);
  });

  it('throws on a corrupt line by default', () => {
    const text = `${JSON.stringify(pinEvent())}\n{not json}\n`;
    expect(() => replayLedger(text)).toThrow(/corrupt ledger at line 2/);
  });

  it('records corrupt lines in skip mode and keeps valid events', () => {
    const text = [
      JSON.stringify(pinEvent()),
      '{broken json',
      JSON.stringify({ type: 'pin', ts: TS1 }), // missing pkg/version/reason
      JSON.stringify({
        type: 'bump',
        ts: TS2,
        pkg: 'lodash',
        from: '4.17.20',
        to: '4.17.21',
      }),
    ].join('\n');
    const result = replayLedger(text, { onCorrupt: 'skip' });
    expect(result.events).toHaveLength(2);
    expect(result.corrupt).toHaveLength(2);
    expect(result.corrupt[0]?.line).toBe(2);
    expect(result.corrupt[1]?.line).toBe(3);
    expect(result.corrupt[0]?.error).toBeTruthy();
  });

  it('tolerates blank lines and trailing newline', () => {
    const text = `\n${JSON.stringify(pinEvent())}\n\n`;
    expect(replayLedger(text).events).toHaveLength(1);
  });
});

describe('serializeLedger', () => {
  it('round-trips events through JSONL', () => {
    const events = [
      pinEvent(),
      {
        type: 'bump',
        ts: TS2,
        pkg: 'lodash',
        from: '4.17.20',
        to: '4.17.21',
        planDigest: 'sha256:deadbeef',
      } satisfies LedgerEvent,
    ];
    const text = serializeLedger(events);
    expect(text.endsWith('\n')).toBe(true);
    const replayed = replayLedger(text);
    expect(replayed.events).toEqual(events);
    // Serialization is stable: serializing again yields identical text.
    expect(serializeLedger(replayed.events)).toBe(text);
  });

  it('serializes an empty ledger as empty string', () => {
    expect(serializeLedger([])).toBe('');
  });
});

describe('Ledger', () => {
  it('appends events and derives a per-package index', () => {
    const ledger = new Ledger();
    ledger.add(pinEvent());
    ledger.add({
      type: 'bump',
      ts: TS2,
      pkg: 'lodash',
      from: '4.17.20',
      to: '4.17.21',
    });
    ledger.add({
      type: 'pin',
      ts: TS3,
      pkg: 'express',
      version: '4.19.0',
      reason: 'web framework',
    });

    const index = ledger.index();
    expect(index.size).toBe(2);

    const lodash = index.get('lodash');
    expect(lodash?.currentVersion).toBe('4.17.21');
    expect(lodash?.reason).toBe('transitive dep of express; must stay on 4.x');
    expect(lodash?.lastBumpTs).toBe(TS2);
    expect(lodash?.eventCount).toBe(2);

    const express = index.get('express');
    expect(express?.currentVersion).toBe('4.19.0');
    expect(express?.lastBumpTs).toBeNull();
    expect(express?.eventCount).toBe(1);
  });

  it('tracks rollback restoring the previous version', () => {
    const ledger = new Ledger();
    ledger.add(pinEvent());
    ledger.add({
      type: 'bump',
      ts: TS2,
      pkg: 'lodash',
      from: '4.17.20',
      to: '4.17.21',
    });
    ledger.add({
      type: 'rollback',
      ts: TS3,
      pkg: 'lodash',
      from: '4.17.21',
      to: '4.17.20',
      detail: 'tests failed after bump',
    });
    const state = ledger.index().get('lodash');
    expect(state?.currentVersion).toBe('4.17.20');
    expect(state?.lastBumpTs).toBe(TS2);
  });

  it('flags unexplained pins', () => {
    const clean = new Ledger();
    clean.add(pinEvent());
    clean.addRaw({
      type: 'pin',
      ts: TS2,
      pkg: 'left-pad',
      version: '1.3.0',
    });
    expect(clean.unexplainedPins()).toEqual(['left-pad']);
  });

  it('rejects invalid events on add', () => {
    const ledger = new Ledger();
    expect(() =>
      ledger.add({ type: 'pin', ts: TS1 } as unknown as LedgerEvent),
    ).toThrow(LedgerValidationError);
    expect(ledger.size).toBe(0);
  });

  it('loads from JSONL and re-serializes identically', () => {
    const ledger = new Ledger();
    ledger.add(pinEvent());
    ledger.add({
      type: 'note',
      ts: TS2,
      pkg: 'lodash',
      detail: 'watching for CVEs',
    });
    const text = ledger.toJSONL();

    const reloaded = Ledger.fromJSONL(text);
    expect(reloaded.toJSONL()).toBe(text);
    expect(reloaded.size).toBe(2);
  });

  it('load with onCorrupt skip keeps valid events and reports corrupt lines', () => {
    const ledger = new Ledger();
    const text = `${JSON.stringify(pinEvent())}\nGARBAGE\n`;
    const result = ledger.load(text, { onCorrupt: 'skip' });
    expect(ledger.size).toBe(1);
    expect(result.corrupt).toHaveLength(1);
    expect(result.corrupt[0]?.line).toBe(2);
  });
});

describe('isNewer', () => {
  it('orders versions by semver', () => {
    expect(isNewer('1.0.1', '1.0.0')).toBe(true);
    expect(isNewer('1.0.0', '1.0.1')).toBe(false);
    expect(isNewer('2.0.0', '1.99.99')).toBe(true);
    expect(isNewer('1.0.0', '1.0.0')).toBe(false);
  });
});