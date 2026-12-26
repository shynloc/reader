/**
 * Linux HBA fixture: offline plan and an isolated execution path.
 *
 * The network/HBA policy is in linux-hba-fixture-policy.mjs. This entry point
 * A plan is a design, never evidence that any step ran.
 */
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createHash, randomBytes } from 'node:crypto';
import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, lstat, realpath, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { linuxFixtureMaintenanceHba, assertLinuxFixtureNetworkSnapshot, assertLinuxFixtureNetworkUnchanged } from './linux-hba-fixture-policy.mjs';

export const linuxHbaFixturePlan = Object.freeze({
  format: 'reader-linux-hba-fixture-plan/1',
  mode: 'plan',
  environmentRead: false,
  filesRead: false,
  networkUsed: false,
  resourcesStarted: false,
  productionContacted: false,
  productionFenceVerified: false,
  productionReleaseReady: false,
  unixSocketVerified: false,
  linuxReloadVerified: false,
  executorImplemented: true,
  fixedDockerEndpoint: 'npipe:////./pipe/dockerDesktopLinuxEngine',
  fixedPostgresImageId: 'sha256:57c72fd2a128e416c7fcc499958864df5301e940bca0a56f58fddf30ffc07777',
  databaseVersion: '16.14',
  expectedScenario: 'one synthetic reader superuser, two client containers with distinct source IPv4 addresses, and a separate synthetic Unix admin',
  phases: Object.freeze([
    'Confirm fixed local Docker endpoint, exact cached image ID and version without pulling; create a fresh nonce-labelled internal IPv4 bridge and local volume, never adopt existing names.',
    'Create one PostgreSQL and two client containers on that bridge. Inspect complete IDs, labels, image, unique endpoints, IPs, mounts, published ports, capabilities, and privilege settings. Override image-declared client volumes with tmpfs; no Docker socket, bind mounts, host network or extra networks.',
    'Initialize an empty synthetic database volume and record database system identifier, postmaster start, data_directory, hba_file, verified socket directory, network and resource identities; recheck before each mutation. Keep generated credentials out of command arguments, logs and inherited environment.',
    'Using the same valid reader credentials from both client IPs, prove connectivity and server-observed inet_client_addr; prove reader and fixture_admin Unix connections with explicit socket path and inet_client_addr IS NULL.',
    'Prepare a fixture-only transaction and capture the old session backend PID and backend_start. Save exact original HBA bytes within the verified fixture before applying any rule.',
    'After rechecking identities and endpoints, atomically replace HBA with fixed admin Unix allow, runner /32 allow and explicit other local, IPv4 and IPv6 rejects. Check parser errors, signal Linux reload and finitely poll real new connection behavior; parser view alone does not prove loaded rules.',
    'Verify runner remains accepted, old TCP and reader Unix are rejected specifically by HBA with valid credentials. Inspect error details privately without printing credentials; show the old connection can still use a sequence, and verify the prepared transaction persists.',
    'Terminate only the captured old backend and confirm PID and backend_start are absent. Resolve only the fixture GID and verify its outcome. Treat sequence effects separately.',
    'Recheck all identities and exact expected HBA bytes, restore the original HBA atomically, reload and verify original valid TCP and Unix connections. Preserve resources and evidence on any uncertain identity, state or failure.',
  ]),
  limitations: Object.freeze([
    'The executable has not yet been tested against Docker; a failed or uncertain run leaves its fixture resources intact.',
    'Docker internal bridge does not exclude the Docker host or daemon administrator.',
    'Source IP is not a durable client identity; a PostgreSQL superuser can change database settings. This exercise is not a continuous or production write fence.',
    'A Windows Docker Desktop Linux container test would not establish every native Linux host or production network configuration.',
  ]),
});

export function parseLinuxHbaFixtureOptions(args) {
  if (!Array.isArray(args) || !(args.length === 0 || (args.length === 1 && (args[0] === '--plan' || args[0] === '--execute')))) {
    throw Object.assign(new Error('Only --plan or --execute is accepted.'), { code: 'invalid_options' });
  }
  return Object.freeze({ mode: args[0] === '--execute' ? 'execute' : 'plan' });
}

// psql may not apply VERBOSITY until after its initial connection attempt;
// require the server's explicit HBA rejection, with SQLSTATE only if present.
export function isExplicitHbaRejection(error) {
  return error?.code === 'command_failed' && /FATAL:\s+(?:28000:\s+)?pg_hba\.conf rejects connection/i.test(error.stderr || '');
}

const assert = (condition, code) => { if (!condition) throw Object.assign(new Error(code), { code }); };
const image = linuxHbaFixturePlan.fixedPostgresImageId;
const docker = 'C:\\Program Files\\Docker\\Docker\\resources\\bin\\docker.exe';
const pgData = '/var/lib/postgresql/data';
const pgSocket = '/var/run/postgresql';
const pgHba = `${pgData}/pg_hba.conf`;
const validId = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const digest = value => createHash('sha256').update(value).digest('hex');

// All subprocess errors are intentionally redacted: their streams may contain
// synthetic credentials or SQL. Explicit input is never placed in argv or env.
function child(file, args, { input = '', env, cwd, timeout = 120000 } = {}) {
  return new Promise((done, fail) => {
    const proc = spawn(file, args, { env, cwd, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '', stderr = '', settled = false;
    const timer = setTimeout(() => { proc.kill(); finish({ code: 'command_timeout' }); }, timeout);
    const finish = err => { if (settled) return; settled = true; clearTimeout(timer); err ? fail(Object.assign(new Error(err.code), err)) : done({ stdout, stderr }); };
    proc.stdout.on('data', chunk => { stdout += chunk; if (stdout.length > 1024 * 1024) { proc.kill(); finish({ code: 'output_limit' }); } });
    proc.stderr.on('data', chunk => { stderr += chunk; if (stderr.length > 1024 * 1024) { proc.kill(); finish({ code: 'output_limit' }); } });
    proc.on('error', () => finish({ code: 'command_spawn_failed' }));
    proc.on('close', exit => exit === 0 ? finish() : finish({ code: 'command_failed', exit, stdout, stderr }));
    proc.stdin.on('error', () => {});
    proc.stdin.end(input);
  });
}

// Resources are retained for inspection; only captured, revalidated fixture
// containers are stopped, whether the experiment succeeds or fails.
export async function executeLinuxHbaFixture() {
  assert(process.platform === 'win32', 'desktop_windows_required');
  const rootBase = resolve(dirname(fileURLToPath(import.meta.url)), '..', 'var');
  const st = await lstat(rootBase); assert(st.isDirectory() && !st.isSymbolicLink() && (await realpath(rootBase)).toLowerCase() === rootBase.toLowerCase(), 'invalid_fixture_parent');
  const binary = await lstat(docker); assert(binary.isFile() && !binary.isSymbolicLink() && (await realpath(docker)).toLowerCase() === docker.toLowerCase(), 'docker_binary_invalid');
  const token = randomBytes(16).toString('hex'), prefix = `reader-linux-hba-${token}`;
  const root = await mkdtemp(join(rootBase, prefix + '-'));
  const config = join(root, 'docker-config'); await mkdir(config); await writeFile(join(config, 'config.json'), '{"auths":{},"proxies":{}}\n', { flag: 'wx' });
  const env = { SystemRoot: 'C:\\Windows', PATH: 'C:\\Windows\\System32', TEMP: root, TMP: root };
  const run = (args, input = '', timeout = 120000) => child(docker, ['--config', config, '--host', linuxHbaFixturePlan.fixedDockerEndpoint, ...args], { env, cwd: root, input, timeout });
  const out = async (args, input = '') => (await run(args, input)).stdout.trim();
  const inspect = async (kind, id) => { const x = JSON.parse(await out([kind, 'inspect', id])); assert(Array.isArray(x) && x.length === 1, 'inspect_invalid'); return x[0]; };
  const report = { format: 'reader-linux-hba-fixture/1', fixtureId: token, root, productionContacted: false, productionFenceVerified: false, productionReleaseReady: false, verified: false, resourcesRetained: true, phases: [], failurePhase: 'preflight' };
  const names = { network: `${prefix}-net`, volume: `${prefix}-data`, pg: `${prefix}-pg`, old: `${prefix}-old`, runner: `${prefix}-runner` };
  const resources = {}; const password = randomBytes(32).toString('hex');
  const label = `reader.hba.fixture=${token}`;
  try {
    const img = await inspect('image', image);
    assert(img.Id === image && img.Os === 'linux' && img.Architecture === 'amd64', 'image_invalid');
    const vols = Object.keys(img.Config?.Volumes || {});
    assert(vols.every(x => x === pgData || x === pgSocket), 'image_volumes_unsupported');
    const existingNetworks = (await out(['network', 'ls', '--format', '{{.Name}}'])).split(/\r?\n/);
    const existingVolumes = (await out(['volume', 'ls', '--format', '{{.Name}}'])).split(/\r?\n/);
    const existingContainers = (await out(['ps', '-a', '--no-trunc', '--format', '{{.Names}}'])).split(/\r?\n/);
    assert(!existingNetworks.includes(names.network) && !existingVolumes.includes(names.volume) && ['pg', 'old', 'runner'].every(role => !existingContainers.includes(names[role])), 'resource_name_collision');
    report.failurePhase = 'resource_creation';
    const networkId = await out(['network', 'create', '--driver', 'bridge', '--internal', '--label', label, names.network]); assert(validId(networkId), 'network_create_uncertain'); resources.network = networkId;
    const volumeName = await out(['volume', 'create', '--driver', 'local', '--label', label, names.volume]); assert(volumeName === names.volume, 'volume_create_uncertain'); resources.volume = volumeName;
    const volume = await inspect('volume', volumeName); assert(volume.Name === volumeName && volume.Driver === 'local' && volume.Scope === 'local' && volume.Labels?.['reader.hba.fixture'] === token && !Object.keys(volume.Options || {}).length, 'volume_invalid');
    assert(!(await out(['ps', '-a', '-q', '--no-trunc', '--filter', `volume=${volumeName}`])), 'volume_in_use');
    const checkLimits = (c, role) => {
      const h = c.HostConfig, tmpfs = Object.keys(h.Tmpfs || {}).sort();
      const expectedTmpfs = (role === 'pg' ? ['/tmp', pgSocket] : ['/tmp', pgData, pgSocket]).sort();
      assert(JSON.stringify(tmpfs) === JSON.stringify(expectedTmpfs) && h.ReadonlyRootfs === (role !== 'pg') && h.Memory === 268435456 && h.MemorySwap === 268435456 && h.NanoCpus === 500000000 && h.PidsLimit === 128 && h.RestartPolicy?.Name === 'no' && (h.SecurityOpt || []).includes('no-new-privileges') && (h.CapDrop || []).includes('ALL') && JSON.stringify(h.CapAdd || []) === JSON.stringify(role === 'pg' ? ['CAP_CHOWN'] : []) && !(h.Devices || []).length && !(h.DeviceRequests || []).length, 'container_limits_changed');
    };
    for (const role of ['pg', 'old', 'runner']) {
      const mountArgs = role === 'pg' ? ['--mount', `type=volume,src=${volumeName},dst=${pgData}`, '--tmpfs', `${pgSocket}:rw,noexec,nosuid,mode=1777,size=8m`] : ['--read-only', '--tmpfs', `${pgData}:rw,noexec,nosuid,size=8m`, '--tmpfs', `${pgSocket}:rw,noexec,nosuid,mode=1777,size=8m`];
      const id = await out(['create', '--name', names[role], '--label', label, '--network', networkId, '--pull', 'never', '--cap-drop', 'ALL', ...(role === 'pg' ? ['--cap-add', 'CHOWN'] : []), '--security-opt', 'no-new-privileges', '--memory', '256m', '--memory-swap', '256m', '--cpus', '0.5', '--pids-limit', '128', '--restart', 'no', '--tmpfs', '/tmp:rw,noexec,nosuid,mode=1777,size=8m', ...mountArgs, '--entrypoint', '/bin/sh', image, '-c', 'exec sleep infinity']);
      assert(validId(id), 'container_create_uncertain'); resources[role] = id;
      const c = await inspect('container', id);
      assert(c.Id === id && c.Image === image && c.Config?.Labels?.['reader.hba.fixture'] === token && !c.HostConfig?.Privileged && !c.HostConfig?.PublishAllPorts && !Object.keys(c.HostConfig?.PortBindings || {}).length && !Object.keys(c.NetworkSettings?.Ports || {}).length && c.HostConfig?.NetworkMode === networkId && (c.HostConfig?.Binds || []).length === 0, 'container_invalid');
      checkLimits(c, role);
      const mounts = c.Mounts || [];
      assert(mounts.every(m => (m.Type === 'tmpfs' && [pgData, pgSocket, '/tmp'].includes(m.Destination)) || (role === 'pg' && m.Type === 'volume' && m.Name === volumeName && m.Destination === pgData)) && (role !== 'pg' || mounts.some(m => m.Type === 'volume' && m.Name === volumeName && m.Destination === pgData)), 'container_mount_invalid');
      const volumeUsers = (await out(['ps', '-a', '-q', '--no-trunc', '--filter', `volume=${volumeName}`])).split(/\r?\n/).filter(Boolean);
      assert(volumeUsers.length === 1 && volumeUsers[0] === resources.pg, 'volume_users_changed');
      await out(['start', id]);
    }
    const networkSnapshot = async () => {
      const n = await inspect('network', networkId);
      assert(n.Id === networkId && n.Labels?.['reader.hba.fixture'] === token && Object.keys(n.Containers || {}).length === 3, 'network_invalid');
      const endpoints = [];
      for (const role of ['pg', 'old', 'runner']) {
        const c = await inspect('container', resources[role]);
        assert(c.Id === resources[role] && c.Image === image && c.Config?.Labels?.['reader.hba.fixture'] === token && c.State?.Running === true && Object.keys(c.NetworkSettings?.Networks || {}).length === 1 && !c.HostConfig?.Privileged && !c.HostConfig?.PublishAllPorts && !Object.keys(c.HostConfig?.PortBindings || {}).length && (c.HostConfig?.Binds || []).length === 0 && c.HostConfig?.NetworkMode === networkId, 'container_identity_changed');
        assert((c.Mounts || []).every(m => (m.Type === 'tmpfs' && [pgData, pgSocket, '/tmp'].includes(m.Destination)) || (role === 'pg' && m.Type === 'volume' && m.Name === volumeName && m.Destination === pgData)) && (role !== 'pg' || (c.Mounts || []).some(m => m.Type === 'volume' && m.Name === volumeName && m.Destination === pgData)), 'container_mount_changed');
        checkLimits(c, role);
        const attached = Object.values(c.NetworkSettings.Networks)[0]; const ne = n.Containers[resources[role]];
        assert(attached?.NetworkID === networkId && ne && ne.EndpointID === attached.EndpointID && ne.IPv4Address === `${attached.IPAddress}/${ne.IPv4Address?.split('/')[1]}`, 'endpoint_invalid');
        endpoints.push({ role, containerId: resources[role], endpointId: attached.EndpointID, ipv4: attached.IPAddress });
      }
      const v = await inspect('volume', volumeName);
      assert(v.Name === volumeName && v.Driver === 'local' && v.Scope === 'local' && v.Labels?.['reader.hba.fixture'] === token && !Object.keys(v.Options || {}).length, 'volume_changed');
      const users = (await out(['ps', '-a', '-q', '--no-trunc', '--filter', `volume=${volumeName}`])).split(/\r?\n/).filter(Boolean);
      assert(users.length === 1 && users[0] === resources.pg, 'volume_users_changed');
      return { networkId, driver: n.Driver, internal: n.Internal, enableIPv6: n.EnableIPv6, endpoints };
    };
    const first = await networkSnapshot(), net = assertLinuxFixtureNetworkSnapshot(first);
    const recheck = async () => assertLinuxFixtureNetworkUnchanged(first, await networkSnapshot());
    report.phases.push('isolated_resources_checked'); report.failurePhase = 'database_initialization';
    const exec = (role, args, input = '') => run(['exec', '-i', '--user', 'postgres', resources[role], ...args], input);
    await recheck();
    // Volume starts empty. Ownership change is limited to the mounted data path.
    await run(['exec', resources.pg, '/bin/sh', '-c', 'test -d /var/lib/postgresql/data && test -z "$(ls -A /var/lib/postgresql/data)" && chown postgres:postgres /var/lib/postgresql/data && chown postgres:postgres /var/run/postgresql']);
    const authDir = '/tmp/reader-fixture-auth';
    for (const role of ['pg', 'old', 'runner']) {
      await exec(role, ['/bin/sh', '-c', 'set -e; umask 077; IFS= read -r p; mkdir "$1"; printf "*:5432:*:*:%s\\n" "$p" > "$1/pgpass"; printf "%s\\n" "$p" > "$1/password"; unset p', 'fixture', authDir], password + '\n');
    }
    const setup = `initdb -D ${pgData} -U fixture_admin --auth=scram-sha-256 --pwfile=${authDir}/password >/dev/null && printf "\\nlisten_addresses = '0.0.0.0'\\nunix_socket_directories = '${pgSocket}'\\nmax_prepared_transactions = 8\\n" >> ${pgData}/postgresql.conf && pg_ctl -D ${pgData} -l ${pgData}/fixture-postgres.log -w start >/dev/null`;
    await exec('pg', ['/bin/sh', '-c', setup]);
    const sql = async (role, host, user, db, query) => (await exec(role, ['/bin/sh', '-c', 'unset PGPASSWORD; export PGPASSFILE=/tmp/reader-fixture-auth/pgpass; exec psql -w -X -q -A -t -v ON_ERROR_STOP=1 -v VERBOSITY=verbose -h "$1" -U "$2" -d "$3"', 'fixture', host, user, db], query + '\n')).stdout.trim();
    const admin = query => sql('pg', pgSocket, 'fixture_admin', 'postgres', query);
    const identity = async () => {
      const raw = await admin("SELECT current_setting('server_version_num'),current_setting('data_directory'),current_setting('hba_file'),current_setting('unix_socket_directories'),(pg_control_system()).system_identifier::text,pg_postmaster_start_time()::text;");
      const v = raw.split('|'); assert(v.length === 6 && v[0] === '160014' && v[1] === pgData && v[2] === pgHba && v[3] === pgSocket && /^[1-9][0-9]{0,19}$/.test(v[4]) && BigInt(v[4]) <= 18446744073709551615n, 'database_identity_invalid'); return raw;
    };
    const firstIdentity = await identity();
    const fileShell = 'test -f "$1" && test ! -L "$1" && test "$(stat -c %h "$1")" = 1 && test "$(readlink -f "$1")" = "$1" && cat "$1"';
    const replace = async (before, after) => {
      await recheck(); assert(await identity() === firstIdentity, 'database_identity_changed');
      const sh = 'set -e; IFS= read -r expected; IFS= read -r contents; f="$1"; test -f "$f"; test ! -L "$f"; test "$(readlink -f "$f")" = "$f"; test "$(stat -c %h "$f")" = 1; test "$(sha256sum "$f" | cut -d " " -f 1)" = "$expected"; t="$(mktemp /var/lib/postgresql/data/.fixture-hba.XXXXXXXX)"; chmod 600 "$t"; printf %s "$contents" | base64 -d > "$t"; test "$(sha256sum "$f" | cut -d " " -f 1)" = "$expected"; mv -f "$t" "$f"';
      await exec('pg', ['/bin/sh', '-c', sh, 'fixture', pgHba], digest(before) + '\n' + Buffer.from(after).toString('base64') + '\n');
      assert((await exec('pg', ['/bin/sh', '-c', fileShell, 'fixture', pgHba])).stdout === after, 'hba_replacement_failed');
    };
    await admin(`CREATE ROLE reader SUPERUSER LOGIN PASSWORD '${password}';`);
    await admin('CREATE DATABASE reader OWNER reader;');
    // initdb's default TCP rules only admit loopback, so add a fixture-scoped
    // baseline rule before validating both clients and saving the baseline.
    const initial = (await exec('pg', ['/bin/sh', '-c', fileShell, 'fixture', pgHba])).stdout;
    assert(initial.length > 0 && !initial.includes('\0'), 'initial_hba_invalid');
    await replace(initial, initial + '\nhost reader reader 0.0.0.0/0 scram-sha-256\n');
    assert(await admin('SELECT pg_reload_conf();') === 't', 'baseline_reload_failed');
    const ip = net.pg.ipv4;
    const reader = role => sql(role, ip, 'reader', 'reader', "SELECT current_user, host(inet_client_addr());");
    let oldFirst, runnerFirst;
    for (let attempt = 0; attempt < 40; attempt++) {
      try { oldFirst = await reader('old'); runnerFirst = await reader('runner'); break; }
      catch { await new Promise(resolve => setTimeout(resolve, 100)); }
    }
    assert(oldFirst === `reader|${net.old.ipv4}` && runnerFirst === `reader|${net.runner.ipv4}`, 'observed_client_address_mismatch');
    const localBefore = await sql('pg', pgSocket, 'reader', 'reader', "SELECT current_user, inet_client_addr() IS NULL;");
    assert(localBefore === 'reader|t' && await admin('SELECT inet_client_addr() IS NULL;') === 't', 'unix_connection_invalid');
    await sql('pg', pgSocket, 'fixture_admin', 'reader', 'CREATE TABLE fixture_probe(id integer primary key); CREATE SEQUENCE fixture_sequence;');
    // Keep the legacy client inside its isolated container even if this process
    // fails; this preserves the connection and its FIFO/outputs for inspection.
    const clientDir = `${pgSocket}/fixture-${token}`, fifo = `${clientDir}/in`, output = `${clientDir}/out`;
    const launchOld = 'set -e; unset PGPASSWORD; export PGPASSFILE=/tmp/reader-fixture-auth/pgpass; mkdir "$1"; mkfifo "$1/in"; exec 3<>"$1/in"; psql -w -X -q -A -t -v ON_ERROR_STOP=1 -h "$2" -U reader -d reader <"$1/in" >"$1/out" 2>"$1/err" & echo $! >"$1/pid"';
    await exec('old', ['/bin/sh', '-c', launchOld, 'fixture', clientDir, ip]);
    const old = { async query(query) {
      const marker = 'reader_fixture_' + randomBytes(16).toString('hex');
      await exec('old', ['/bin/sh', '-c', 'test -p "$1" && cat > "$1"', 'fixture', fifo], query + '\n\\echo ' + marker + '\n');
      for (let attempt = 0; attempt < 200; attempt++) {
        const all = (await exec('old', ['/bin/sh', '-c', 'test -f "$1" && cat "$1"', 'fixture', output])).stdout;
        const end = all.indexOf(marker + '\n');
        if (end >= 0) { const priorMarker = all.lastIndexOf('reader_fixture_', end - 1); const start = priorMarker < 0 ? 0 : all.indexOf('\n', priorMarker) + 1; return all.slice(start, end).trim(); }
        await new Promise(resolve => setTimeout(resolve, 50));
      }
      throw Object.assign(new Error('persistent_session_timeout'), { code: 'persistent_session_timeout' });
    } };
    const backend = await old.query("SELECT pg_backend_pid(),(SELECT backend_start::text FROM pg_stat_activity WHERE pid=pg_backend_pid());");
    const [pid, started] = backend.split('|'); assert(/^[1-9][0-9]*$/.test(pid) && started && backend.split('|').length === 2, 'backend_identity_invalid');
    await old.query("BEGIN; INSERT INTO fixture_probe VALUES (1); PREPARE TRANSACTION 'reader_fixture_prepared';");
    assert(await admin("SELECT count(*) FROM pg_prepared_xacts WHERE gid='reader_fixture_prepared';") === '1', 'prepared_missing');
    await recheck(); assert(await identity() === firstIdentity, 'database_identity_changed');
    const original = (await exec('pg', ['/bin/sh', '-c', fileShell, 'fixture', pgHba])).stdout;
    assert(original.length > 0 && !original.includes('\0'), 'original_hba_invalid');
    const rules = linuxFixtureMaintenanceHba(net.runner.ipv4);
    const backupScript = 'set -e; test -f "$1"; test ! -L "$1"; test ! -e "$2"; (umask 077; set -C; cat "$1" > "$2"); test "$(sha256sum "$1" | cut -d " " -f 1)" = "$(sha256sum "$2" | cut -d " " -f 1)"';
    await exec('pg', ['/bin/sh', '-c', backupScript, 'fixture', pgHba, `${pgData}/.fixture-original-hba`]);
    const reject = async (role, host) => {
      try { await sql(role, host, 'reader', 'reader', 'SELECT 1;'); }
      catch (error) {
        assert(isExplicitHbaRejection(error), 'unexpected_rejection');
        return;
      }
      throw Object.assign(new Error('connection_unexpectedly_allowed'), { code: 'connection_unexpectedly_allowed' });
    };
    report.failurePhase = 'maintenance_gate'; await replace(original, rules);
    assert(await admin('SELECT count(*) FROM pg_hba_file_rules WHERE error IS NOT NULL;') === '0', 'hba_parse_error');
    assert(await admin('SELECT pg_reload_conf();') === 't', 'reload_failed');
    // pg_reload_conf only sends a signal: subsequent real connections provide
    // the evidence that the replacement has actually become effective.
    let gated = false;
    for (let attempt = 0; attempt < 40; attempt++) {
      try { await reject('old', ip); await reject('pg', pgSocket); gated = true; break; }
      catch (error) { if (error.code !== 'connection_unexpectedly_allowed') throw error; await new Promise(resolve => setTimeout(resolve, 100)); }
    }
    assert(gated, 'gate_not_observed');
    assert(await reader('runner') === runnerFirst, 'runner_rejected');
    assert(await old.query("SELECT nextval('fixture_sequence');") === '1', 'old_sequence_failed');
    assert(await sql('pg', pgSocket, 'fixture_admin', 'reader', 'SELECT last_value, is_called FROM fixture_sequence;') === '1|t', 'sequence_not_observed');
    assert(await admin("SELECT count(*) FROM pg_prepared_xacts WHERE gid='reader_fixture_prepared';") === '1', 'prepared_lost');
    report.phases.push('runner_allowed_old_new_tcp_and_unix_denied_existing_session_and_prepared_persist');
    await recheck(); assert(await identity() === firstIdentity, 'database_identity_changed');
    assert(await admin(`SELECT pg_terminate_backend(${pid}) FROM pg_stat_activity WHERE pid=${pid} AND backend_start::text='${started.replaceAll("'", "''")}';`) === 't', 'backend_termination_failed');
    let drained = false;
    for (let attempt = 0; attempt < 40; attempt++) {
      if (await admin(`SELECT count(*) FROM pg_stat_activity WHERE pid=${pid} AND backend_start::text='${started.replaceAll("'", "''")}';`) === '0') { drained = true; break; }
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    assert(drained, 'backend_not_drained');
    assert(await admin("SELECT count(*) FROM pg_prepared_xacts WHERE gid='reader_fixture_prepared';") === '1', 'prepared_lost');
    await sql('pg', pgSocket, 'fixture_admin', 'reader', "COMMIT PREPARED 'reader_fixture_prepared';");
    assert(await sql('pg', pgSocket, 'fixture_admin', 'reader', 'SELECT count(*) FROM fixture_probe;') === '1', 'prepared_commit_missing');
    report.failurePhase = 'restore'; await replace(rules, original); assert(await admin('SELECT pg_reload_conf();') === 't', 'restore_reload_failed');
    let restored = false;
    for (let attempt = 0; attempt < 40; attempt++) {
      try { assert(await reader('old') === oldFirst && await sql('pg', pgSocket, 'reader', 'reader', 'SELECT inet_client_addr() IS NULL;') === 't', 'restore_not_effective'); restored = true; break; }
      catch { await new Promise(resolve => setTimeout(resolve, 100)); }
    }
    assert(restored, 'restore_not_observed'); await recheck(); assert(await identity() === firstIdentity, 'database_identity_changed');
    report.phases.push('old_drained_prepared_resolved_original_hba_restored');
    report.verified = true; report.unixSocketVerified = true; report.linuxReloadVerified = true; report.failurePhase = null;
  } catch (error) {
    report.failureCode = /^[a-z_]{1,80}$/.test(error?.code || '') ? error.code : 'fixture_failed';
  }
  report.stopErrors = [];
  report.stoppedContainers = [];
  for (const role of ['runner', 'old', 'pg']) {
    if (!resources[role]) continue;
    try {
      const id = resources[role], c = await inspect('container', id);
      assert(validId(id) && c.Id === id && c.Name === `/${names[role]}` && c.Image === image && c.Config?.Labels?.['reader.hba.fixture'] === token, 'stop_identity_uncertain');
      if (c.State?.Running === true) await out(['stop', '--time', '10', id]);
      const stopped = await inspect('container', id);
      assert(stopped.Id === id && stopped.Name === `/${names[role]}` && stopped.Image === image && stopped.Config?.Labels?.['reader.hba.fixture'] === token && stopped.State?.Running === false, 'container_stop_failed');
      report.stoppedContainers.push(role);
    } catch { report.stopErrors.push(role); }
  }
  report.allCapturedContainersStopped = report.stopErrors.length === 0;
  if (!report.allCapturedContainersStopped) report.verified = false;
  report.resources = resources;
  return report;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  (async () => { try {
    const options = parseLinuxHbaFixtureOptions(process.argv.slice(2));
    if (options.mode === 'execute') { const result = await executeLinuxHbaFixture(); console.log(JSON.stringify(result, null, 2)); if (!result.verified) process.exitCode = 1; }
    else console.log(JSON.stringify(linuxHbaFixturePlan, null, 2));
  } catch (error) {
    console.error(JSON.stringify({ ok: false, code: /^[a-z_]{1,80}$/.test(error?.code || '') ? error.code : 'fixture_failed', productionFenceVerified: false }));
    process.exitCode = 1;
  } })();
}
