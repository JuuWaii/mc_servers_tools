import { parseJavaPropertiesDetailed } from './java-properties.js';

export const DEFAULT_ONLINE_MODE = 'true';

const NETWORK = {
  'server-ip': '127.0.0.1',
  'enable-query': 'false',
  'enable-rcon': 'false',
  'enable-jmx-monitoring': 'false',
};

export function managedServerPropertyValues(port) {
  return Number.isInteger(port) ? { ...NETWORK, 'server-port': String(port) } : { ...NETWORK };
}

export function managedServerProperties(port, existing = '') {
  // This initializer serves a new instance or marketplace import. The source
  // pack cannot choose the new instance's player authentication policy.
  const overrides = { ...managedServerPropertyValues(port), 'online-mode': DEFAULT_ONLINE_MODE };
  const blocks = existing ? parseJavaPropertiesDetailed(existing).blocks : [];
  const keys = new Set(blocks.filter(block => block.kind === 'prop').map(block => block.keyCanon));
  if (!keys.has('level-name')) overrides['level-name'] = 'world';
  if (!keys.has('world-container')) overrides['world-container'] = '.';
  const managed = Object.entries(overrides).map(([key, value]) => `${key}=${value}`);
  const retained = blocks.filter(block => block.kind !== 'prop' || !Object.hasOwn(overrides, block.keyCanon))
    .flatMap(block => block.kind === 'prop' ? block.rawLines : block.lines);
  return [...managed, ...retained, ''].join('\n');
}
