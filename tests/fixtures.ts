/**
 * Realistic zwave-js-server state-dump fixtures (schema 49 shapes), modeled on
 * what zwave-js-ui 11.19.1 (zwave-js 15.24.2) serves: a controller, a secure
 * door lock with user codes, and a mains dimmer.
 */

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyRecord = Record<string, any>;

export const SECRET_CODE_1 = '1234';
export const SECRET_CODE_2 = '987654';

export const CONTROLLER: AnyRecord = {
  homeId: 3735928559, // 0xDEADBEEF
  ownNodeId: 1,
  isPrimary: true,
  isSUC: true,
  nodeType: 0,
  sdkVersion: '7.19.4',
  type: 7,
  firmwareVersion: '7.19',
  rfRegion: 1, // USA
  status: 0, // ready
  isRebuildingRoutes: false,
  inclusionState: 0,
  supportsLongRange: false,
  statistics: {
    messagesTX: 1240,
    messagesRX: 1531,
    messagesDroppedTX: 2,
    messagesDroppedRX: 5,
    NAK: 1,
    CAN: 3,
    timeoutACK: 4,
    timeoutResponse: 2,
    timeoutCallback: 1,
  },
};

export const CONTROLLER_NODE: AnyRecord = {
  nodeId: 1,
  name: 'Z-Stick',
  location: 'Rack',
  status: 4, // alive
  ready: true,
  interviewStage: 'Complete',
  isListening: true,
  isFrequentListening: false,
  isRouting: true,
  highestSecurityClass: -1,
  isControllerNode: true,
  endpoints: [{ nodeId: 1, index: 0 }],
  values: [],
};

export const LOCK_NODE: AnyRecord = {
  nodeId: 2,
  name: 'Front Door Lock',
  location: 'Entryway',
  status: 4, // alive (FLiRS)
  ready: true,
  interviewStage: 'Complete',
  isListening: false,
  isFrequentListening: '1000ms',
  isRouting: true,
  manufacturerId: 0x90,
  productId: 0x0001,
  productType: 0x0003,
  firmwareVersion: '3.3',
  protocolVersion: 3,
  highestSecurityClass: 7, // S0_Legacy
  isSecure: true,
  lastSeen: '2026-06-11T08:00:00.000Z',
  deviceConfig: {
    manufacturer: 'Kwikset',
    label: '914',
    description: 'SmartCode Touchpad Electronic Deadbolt',
  },
  statistics: {
    commandsTX: 121,
    commandsRX: 134,
    commandsDroppedRX: 0,
    commandsDroppedTX: 1,
    timeoutResponse: 2,
    rtt: 47.3,
    rssi: -61,
    lastSeen: '2026-06-11T08:00:00.000Z',
  },
  endpoints: [
    {
      nodeId: 2,
      index: 0,
      deviceClass: {
        basic: { key: 4, label: 'Routing End Node' },
        generic: { key: 64, label: 'Entry Control' },
        specific: { key: 3, label: 'Secure Keypad Door Lock' },
      },
      commandClasses: [
        { id: 98, name: 'Door Lock', version: 2, isSecure: true },
        { id: 99, name: 'User Code', version: 1, isSecure: true },
        { id: 112, name: 'Configuration', version: 1, isSecure: true },
        { id: 128, name: 'Battery', version: 1, isSecure: true },
      ],
    },
  ],
  values: [
    {
      commandClass: 98,
      commandClassName: 'Door Lock',
      endpoint: 0,
      property: 'currentMode',
      propertyName: 'currentMode',
      ccVersion: 2,
      metadata: {
        type: 'number',
        label: 'Current lock mode',
        writeable: false,
        readable: true,
        states: { 0: 'Unsecured', 255: 'Secured' },
      },
      value: 255, // locked — reading this is ALLOWED
    },
    {
      commandClass: 98,
      commandClassName: 'Door Lock',
      endpoint: 0,
      property: 'targetMode',
      propertyName: 'targetMode',
      ccVersion: 2,
      metadata: {
        type: 'number',
        label: 'Target lock mode',
        writeable: true,
        readable: true,
        states: { 0: 'Unsecured', 255: 'Secured' },
      },
      value: 255,
    },
    {
      commandClass: 99,
      commandClassName: 'User Code',
      endpoint: 0,
      property: 'userCode',
      propertyKey: 1,
      propertyName: 'userCode',
      propertyKeyName: '1',
      ccVersion: 1,
      metadata: { type: 'string', label: 'User code (1)', writeable: true, readable: true },
      value: SECRET_CODE_1, // MUST be redacted on every read path
    },
    {
      commandClass: 99,
      commandClassName: 'User Code',
      endpoint: 0,
      property: 'userIdStatus',
      propertyKey: 1,
      propertyName: 'userIdStatus',
      propertyKeyName: '1',
      ccVersion: 1,
      metadata: {
        type: 'number',
        label: 'User ID status (1)',
        writeable: true,
        readable: true,
        states: { 0: 'Available', 1: 'Enabled', 2: 'Disabled' },
      },
      value: 1, // slot occupied — passes through
    },
    {
      commandClass: 99,
      commandClassName: 'User Code',
      endpoint: 0,
      property: 'userCode',
      propertyKey: 2,
      propertyName: 'userCode',
      propertyKeyName: '2',
      ccVersion: 1,
      metadata: { type: 'string', label: 'User code (2)', writeable: true, readable: true },
      value: SECRET_CODE_2,
    },
    {
      commandClass: 99,
      commandClassName: 'User Code',
      endpoint: 0,
      property: 'userIdStatus',
      propertyKey: 2,
      propertyName: 'userIdStatus',
      propertyKeyName: '2',
      ccVersion: 1,
      metadata: {
        type: 'number',
        label: 'User ID status (2)',
        writeable: true,
        readable: true,
        states: { 0: 'Available', 1: 'Enabled', 2: 'Disabled' },
      },
      value: 0, // slot available — passes through
    },
    {
      commandClass: 112,
      commandClassName: 'Configuration',
      endpoint: 0,
      property: 31,
      propertyName: 'Auto Relock',
      ccVersion: 1,
      metadata: {
        type: 'number',
        label: 'Auto Relock',
        writeable: true,
        readable: true,
        default: 0,
        states: { 0: 'Disabled', 255: 'Enabled' },
      },
      value: 0,
    },
    {
      commandClass: 128,
      commandClassName: 'Battery',
      endpoint: 0,
      property: 'level',
      propertyName: 'level',
      ccVersion: 1,
      metadata: {
        type: 'number',
        label: 'Battery level',
        unit: '%',
        min: 0,
        max: 100,
        writeable: false,
        readable: true,
      },
      value: 87,
    },
  ],
};

export const DIMMER_NODE: AnyRecord = {
  nodeId: 3,
  name: 'Office Dimmer',
  location: 'Office',
  status: 4, // alive
  ready: true,
  interviewStage: 'Complete',
  isListening: true,
  isFrequentListening: false,
  isRouting: true,
  manufacturerId: 0x031e,
  productId: 0x0001,
  productType: 0x0001,
  firmwareVersion: '1.61',
  highestSecurityClass: -1, // None
  lastSeen: '2026-06-11T08:05:00.000Z',
  deviceConfig: {
    manufacturer: 'Inovelli',
    label: 'LZW31-SN',
    description: 'Red Series Dimmer',
  },
  statistics: {
    commandsTX: 412,
    commandsRX: 398,
    commandsDroppedRX: 1,
    commandsDroppedTX: 0,
    timeoutResponse: 0,
    rtt: 18.5,
    rssi: -48,
    lastSeen: '2026-06-11T08:05:00.000Z',
  },
  endpoints: [
    {
      nodeId: 3,
      index: 0,
      deviceClass: {
        basic: { key: 4, label: 'Routing End Node' },
        generic: { key: 17, label: 'Multilevel Switch' },
        specific: { key: 1, label: 'Multilevel Power Switch' },
      },
      commandClasses: [
        { id: 38, name: 'Multilevel Switch', version: 4, isSecure: false },
        { id: 112, name: 'Configuration', version: 1, isSecure: false },
      ],
    },
  ],
  values: [
    {
      commandClass: 38,
      commandClassName: 'Multilevel Switch',
      endpoint: 0,
      property: 'currentValue',
      propertyName: 'currentValue',
      ccVersion: 4,
      metadata: { type: 'number', label: 'Current value', min: 0, max: 99, writeable: false, readable: true },
      value: 55,
    },
    {
      commandClass: 38,
      commandClassName: 'Multilevel Switch',
      endpoint: 0,
      property: 'targetValue',
      propertyName: 'targetValue',
      ccVersion: 4,
      metadata: { type: 'number', label: 'Target value', min: 0, max: 99, writeable: true, readable: true },
      value: 55,
    },
  ],
};

export const STATE: AnyRecord = {
  driver: {
    logConfig: { enabled: true, level: 'info' },
    statisticsEnabled: false,
  },
  controller: CONTROLLER,
  nodes: [CONTROLLER_NODE, LOCK_NODE, DIMMER_NODE],
};

/** Look up a value record in a state dump by nodeId + valueId (mock get_value). */
export function findValue(
  state: AnyRecord,
  nodeId: number,
  valueId: AnyRecord,
): AnyRecord | undefined {
  const node = (state.nodes as AnyRecord[]).find((n) => n.nodeId === nodeId);
  return ((node?.values ?? []) as AnyRecord[]).find(
    (v) =>
      v.commandClass === valueId.commandClass &&
      (v.endpoint ?? 0) === (valueId.endpoint ?? 0) &&
      String(v.property) === String(valueId.property) &&
      String(v.propertyKey ?? '') === String(valueId.propertyKey ?? ''),
  );
}
