/**
 * Unit tests for the lock-safety policy module: the sanitize() redaction
 * walker and the write denylist.
 */
import { describe, it, expect } from 'vitest';
import {
  sanitize,
  assertWriteAllowed,
  PolicyViolationError,
  REDACTED_VALUE,
  FORBIDDEN_WRITE_CCS,
} from '../src/policy.js';

describe('sanitize()', () => {
  it('redacts the value of a User Code CC userCode record', () => {
    const out = sanitize({
      commandClass: 99,
      property: 'userCode',
      propertyKey: 1,
      value: '1234',
    });
    expect(out.value).toBe(REDACTED_VALUE);
  });

  it('passes userIdStatus (slot metadata) through untouched', () => {
    const out = sanitize({
      commandClass: 99,
      property: 'userIdStatus',
      propertyKey: 1,
      value: 1,
    });
    expect(out.value).toBe(1);
  });

  it('passes User Code capability flags through (supports*)', () => {
    const out = sanitize({
      commandClass: 99,
      property: 'supportsAdminCode',
      value: true,
    });
    expect(out.value).toBe(true);
  });

  it('default-denies unknown User Code CC properties', () => {
    const out = sanitize({
      commandClass: 99,
      property: 'someFutureProperty',
      value: '0000',
    });
    expect(out.value).toBe(REDACTED_VALUE);
  });

  it('redacts newValue/prevValue on event-shaped records', () => {
    const out = sanitize({
      source: 'node',
      event: 'value updated',
      nodeId: 2,
      args: {
        commandClass: 99,
        commandClassName: 'User Code',
        endpoint: 0,
        property: 'userCode',
        propertyKey: 1,
        newValue: '4321',
        prevValue: '1234',
      },
    });
    expect(out.args.newValue).toBe(REDACTED_VALUE);
    expect(out.args.prevValue).toBe(REDACTED_VALUE);
  });

  it('redacts /userCode/i-style properties on ANY command class (belt-and-suspenders)', () => {
    const out = sanitize({
      commandClass: 42,
      property: 'userCode',
      value: 'sneaky',
    });
    expect(out.value).toBe(REDACTED_VALUE);

    const admin = sanitize({ commandClass: 42, property: 'adminCode', value: '9999' });
    expect(admin.value).toBe(REDACTED_VALUE);
  });

  it('redacts object KEYS named like a user code, at any depth', () => {
    const out = sanitize({
      deeply: { nested: [{ userCode: '13371337', other: 'fine' }] },
    });
    expect(out.deeply.nested[0].userCode).toBe(REDACTED_VALUE);
    expect(out.deeply.nested[0].other).toBe('fine');
  });

  it('does not touch Door Lock CC reads (visibility is allowed)', () => {
    const out = sanitize({
      commandClass: 98,
      property: 'currentMode',
      value: 255,
    });
    expect(out.value).toBe(255);
  });

  it('walks nested arrays/objects and leaves ordinary data untouched', () => {
    const input = {
      nodes: [
        {
          nodeId: 3,
          values: [{ commandClass: 38, property: 'targetValue', value: 55 }],
        },
      ],
      count: 1,
      label: null,
    };
    expect(sanitize(input)).toEqual(input);
  });

  it('never mutates its input (state safety)', () => {
    const record = { commandClass: 99, property: 'userCode', propertyKey: 1, value: '1234' };
    const input = { values: [record] };
    sanitize(input);
    expect(record.value).toBe('1234');
  });
});

describe('assertWriteAllowed()', () => {
  it.each([...FORBIDDEN_WRITE_CCS.entries()])(
    'rejects CC %i (%s) with a structured policy error',
    (cc, name) => {
      let caught: unknown;
      try {
        assertWriteAllowed(cc);
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(PolicyViolationError);
      const policyErr = caught as PolicyViolationError;
      expect(policyErr.policy).toBe('lock-safety');
      expect(policyErr.commandClass).toBe(cc);
      expect(policyErr.commandClassName).toBe(name);
      expect(policyErr.message).toMatch(/forbids lock actuation and user-code changes/);
    },
  );

  it('allows Configuration (112) and Multilevel Switch (38) writes', () => {
    expect(() => assertWriteAllowed(112)).not.toThrow();
    expect(() => assertWriteAllowed(38)).not.toThrow();
  });
});
