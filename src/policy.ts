/**
 * Lock-safety policy — the reason this server exists instead of raw WS access.
 *
 * Two server-side choke points:
 *
 * 1. REDACTION (reads): `sanitize()` is applied to EVERY tool response before
 *    it leaves the server. Any value belonging to the User Code CC (99/0x63)
 *    has its value replaced with a redaction marker — in node dumps, value
 *    lists, single-value reads, and event-derived data. Slot metadata (the
 *    `userIdStatus` property and capability flags) passes through; the code
 *    digits never do. Belt-and-suspenders: anything whose property or key
 *    looks like a user/admin/master code is redacted regardless of CC.
 *
 * 2. WRITE DENYLIST: `assertWriteAllowed()` rejects any write touching the
 *    lock-actuation / credential command classes with a structured policy
 *    error. Reading Door Lock state is allowed — visibility is fine,
 *    actuation is not.
 */

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyRecord = Record<string, any>;

export const REDACTED_VALUE = '[REDACTED: user code]';

/** User Code CC — its code values are redacted on every read path. */
export const USER_CODE_CC = 99; // 0x63

/** Command classes that no write tool may ever touch. */
export const FORBIDDEN_WRITE_CCS: ReadonlyMap<number, string> = new Map([
  [98, 'Door Lock'], // 0x62 — lock/unlock actuation
  [99, 'User Code'], // 0x63 — PIN code create/change/delete
  [118, 'Lock'], // 0x76 — legacy lock actuation
  [78, 'Schedule Entry Lock'], // 0x4E — lock access schedules
]);

/**
 * User Code CC properties that are slot/capability METADATA, not secrets.
 * `userIdStatus` (per-slot occupied/available/disabled) is the headline one;
 * the rest are device capability flags. Everything else on CC 99 is redacted
 * (default-deny).
 */
const SAFE_USER_CODE_PROPERTIES =
  /^(userIdStatus|supportedUsers|supportedUserIDStatuses|supportedKeypadModes|keypadMode|supportedASCIIChars|supports[A-Z].*)$/;

/**
 * Property/key names that are secret on ANY command class. Matches the
 * camelCase/snake_case names zwave-js uses (userCode, adminCode, masterCode)
 * but NOT prose like the "User Code (99)" command-class label, which appears
 * in legitimate aggregate keys.
 */
const SECRET_PROPERTY_PATTERN = /user_?code|admin_?code|master_?code/i;

/** Keys on value-record-shaped objects that can carry a (secret) value. */
const VALUE_BEARING_KEYS = ['value', 'newValue', 'prevValue'] as const;

/** Thrown by write tools when a forbidden command class is targeted. */
export class PolicyViolationError extends Error {
  public readonly policy = 'lock-safety';

  constructor(
    public readonly commandClass: number,
    public readonly commandClassName: string,
  ) {
    super(
      `This server's policy forbids lock actuation and user-code changes. ` +
        `Writes to command class "${commandClassName}" (${commandClass}/0x${commandClass
          .toString(16)
          .padStart(2, '0')}) are denied. Forbidden command classes: ` +
        `Door Lock (98/0x62), User Code (99/0x63), Lock (118/0x76), Schedule Entry Lock (78/0x4E). ` +
        `Reading lock state (e.g. Door Lock currentMode) is allowed via the read tools.`,
    );
    this.name = 'PolicyViolationError';
  }
}

/**
 * Gate every write path. Throws PolicyViolationError when the command class
 * is on the lock-safety denylist; otherwise a no-op.
 */
export function assertWriteAllowed(commandClass: number): void {
  const forbidden = FORBIDDEN_WRITE_CCS.get(commandClass);
  if (forbidden !== undefined) {
    throw new PolicyViolationError(commandClass, forbidden);
  }
}

/**
 * Does this value-record-shaped object (anything with a numeric commandClass)
 * hold a secret that must be redacted?
 */
function shouldRedactRecord(record: AnyRecord): boolean {
  const candidates = [record.property, record.propertyName]
    .filter((p) => p !== undefined && p !== null)
    .map(String);

  if (record.commandClass === USER_CODE_CC) {
    // User Code CC: default-deny — only known slot/capability metadata passes.
    // (The safe list wins here: e.g. `supportsAdminCode` is a boolean
    // capability flag despite containing "adminCode".)
    const isSafe = candidates.length > 0 && candidates.some((p) => SAFE_USER_CODE_PROPERTIES.test(p));
    return !isSafe;
  }

  // Any other CC: a property named like a user/admin/master code is secret.
  return candidates.some((p) => SECRET_PROPERTY_PATTERN.test(p));
}

/**
 * Deep-copying sanitizer applied to every tool response. Walks arrays and
 * plain objects, redacting:
 *  - `value` / `newValue` / `prevValue` on any object with a numeric
 *    `commandClass` that matches the redaction rules above, and
 *  - any object KEY that itself looks like a user code (belt-and-suspenders
 *    for shapes we did not anticipate).
 *
 * Returns a new structure — never mutates its input (tool handlers pass
 * references into the live in-memory network state).
 */
export function sanitize<T>(data: T): T {
  return walk(data) as T;
}

function walk(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => walk(item));
  }
  if (value !== null && typeof value === 'object') {
    const record = value as AnyRecord;
    const redactValues = typeof record.commandClass === 'number' && shouldRedactRecord(record);
    const out: AnyRecord = {};
    for (const [key, val] of Object.entries(record)) {
      if (redactValues && (VALUE_BEARING_KEYS as readonly string[]).includes(key) && val !== undefined) {
        out[key] = REDACTED_VALUE;
        continue;
      }
      // Belt-and-suspenders: keys literally named like a code are redacted
      // wholesale, whatever their shape, on any command class. Known
      // capability-flag names (supports*) are exempt.
      if (
        SECRET_PROPERTY_PATTERN.test(key) &&
        !SAFE_USER_CODE_PROPERTIES.test(key) &&
        val !== undefined &&
        val !== null
      ) {
        out[key] = REDACTED_VALUE;
        continue;
      }
      out[key] = walk(val);
    }
    return out;
  }
  return value;
}
