/** Offline-only policy primitives. This module does not invoke Docker or PostgreSQL.
 * A valid snapshot is not a continuous production write fence. */
const fail = code => { throw Object.assign(new Error(code), { code }); };
const requireValue = (value, code) => { if (!value) fail(code); };
const fullId = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);

// Reject alternate or non-canonical spellings before inserting an address into HBA.
export function canonicalFixtureIPv4(value) {
  requireValue(typeof value === 'string' && /^(?:0|[1-9][0-9]{0,2})(?:\.(?:0|[1-9][0-9]{0,2})){3}$/.test(value), 'invalid_ipv4');
  const octets = value.split('.').map(Number);
  requireValue(octets.every(x => x <= 255) && octets[0] !== 0 && octets[0] !== 127 && octets[0] < 224 && octets[3] !== 0 && octets[3] !== 255, 'invalid_ipv4');
  return value;
}

/** Produce fixed fixture-only rules; roles and database cannot be supplied by caller. */
export function linuxFixtureMaintenanceHba(runnerIPv4) {
  const ip = canonicalFixtureIPv4(runnerIPv4);
  return [
    '# synthetic fixture only; not a production write fence',
    'local all fixture_admin scram-sha-256',
    'local all all reject',
    `host reader reader ${ip}/32 scram-sha-256`,
    'host all all 0.0.0.0/0 reject',
    'host all all ::0/0 reject',
    '',
  ].join('\n');
}

/** Validate a normalized single-time snapshot captured by an eventual runner.
 * The runner must independently prove its Docker endpoint, resource ownership,
 * image, mounts, privileges and database identity before using this function. */
export function assertLinuxFixtureNetworkSnapshot(snapshot) {
  requireValue(snapshot && typeof snapshot === 'object' && fullId(snapshot.networkId), 'invalid_network');
  requireValue(snapshot.driver === 'bridge' && snapshot.internal === true && snapshot.enableIPv6 === false, 'invalid_network');
  requireValue(Array.isArray(snapshot.endpoints) && snapshot.endpoints.length === 3, 'invalid_endpoints');
  const roles = new Set(), ids = new Set(), endpointIds = new Set(), ips = new Set();
  for (const endpoint of snapshot.endpoints) {
    requireValue(endpoint && ['pg', 'old', 'runner'].includes(endpoint.role) && fullId(endpoint.containerId) && fullId(endpoint.endpointId), 'invalid_endpoint');
    const ip = canonicalFixtureIPv4(endpoint.ipv4);
    requireValue(!roles.has(endpoint.role) && !ids.has(endpoint.containerId) && !endpointIds.has(endpoint.endpointId) && !ips.has(ip), 'duplicate_endpoint');
    roles.add(endpoint.role); ids.add(endpoint.containerId); endpointIds.add(endpoint.endpointId); ips.add(ip);
  }
  requireValue(roles.size === 3, 'invalid_endpoints');
  return Object.freeze(Object.fromEntries(snapshot.endpoints.map(e => [e.role, Object.freeze({ containerId: e.containerId, endpointId: e.endpointId, ipv4: e.ipv4 })])));
}

/** Reject any membership, endpoint or address change between discrete snapshots. */
export function assertLinuxFixtureNetworkUnchanged(before, after) {
  const prior = assertLinuxFixtureNetworkSnapshot(before), current = assertLinuxFixtureNetworkSnapshot(after);
  requireValue(before.networkId === after.networkId, 'network_changed');
  for (const role of ['pg', 'old', 'runner']) {
    for (const key of ['containerId', 'endpointId', 'ipv4']) requireValue(prior[role][key] === current[role][key], 'network_changed');
  }
  return current;
}
