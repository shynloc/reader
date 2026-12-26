"""Independent window/operation record store; never grants execution authority.

Fixed root path, pre-provisioned genesis, and flock. All runner data is an
untrusted report until a future authenticated reader is separately connected.
No HBA, PG, runner, signer, gate, initialization or release action is provided.
"""
import fcntl
import hashlib
import json
import os
import re
import sys

import host_maintenance_journal as base


class WindowJournalError(RuntimeError):
    pass


_HEX = re.compile(r'^[0-9a-f]{64}$')
_NAME = re.compile(r'^[0-9]{8}\.json$')
_OP = ('kind', 'operationId', 'approvalNonce', 'source', 'target', 'image',
       'runner', 'backend', 'plan', 'before', 'after')


def _fail():
    raise WindowJournalError('Window journal unavailable, invalid or uncertain.')


def _object(value, keys):
    if type(value) is not dict or set(value) != set(keys):
        _fail()
    return value


def _digest(value):
    if type(value) is not str or not _HEX.fullmatch(value):
        _fail()
    return value


def _hash(value):
    return hashlib.sha256(base._encoded(value)).hexdigest()


def _operation(value):
    _object(value, _OP)
    if value['kind'] not in ('prepare', 'apply'):
        _fail()
    for key in _OP[1:]:
        _digest(value[key])
    return dict(value)


def _reduce(records):
    window = None; operations = []; active = None; seen_ids = set(); seen_nonces = set(); reconcile_ids = set()
    previous = '0' * 64
    for number, event in enumerate(records, 1):
        _object(event, ('version', 'sequence', 'generation', 'previous', 'type', 'data'))
        if (type(event['version']) is not int or event['version'] != 2
                or type(event['sequence']) is not int or event['sequence'] != number
                or event['previous'] != previous):
            _fail()
        _digest(event['generation'])
        name = event['type']; data = event['data']
        if number == 1:
            if name != 'WINDOW_BEGIN':
                _fail()
            _object(data, ('source', 'target'))
            _digest(data['source']); _digest(data['target'])
            window = {'generation': event['generation'], 'source': data['source'],
                      'target': data['target'], 'fenceRecorded': False}
        else:
            if event['generation'] != window['generation']:
                _fail()
            if name == 'FENCE_RECORDED':
                _object(data, ('evidenceDigest',)); _digest(data['evidenceDigest'])
                if window['fenceRecorded'] or operations:
                    _fail()
                window['fenceRecorded'] = True
            elif name == 'OP_INTENT':
                op = _operation(data)
                if not window['fenceRecorded'] or active is not None or op['source'] != window['source'] or op['target'] != window['target']:
                    _fail()
                if op['operationId'] in seen_ids or op['operationId'] in reconcile_ids or op['approvalNonce'] in seen_nonces:
                    _fail()
                if not operations:
                    if op['kind'] != 'prepare':
                        _fail()
                elif (len(operations) != 1 or op['kind'] != 'apply'
                      or operations[0]['outcome'] not in ('reported_confirmed', 'reported_reconciled_applied')
                      or op['before'] != operations[0]['operation']['after']):
                    _fail()
                seen_ids.add(op['operationId']); seen_nonces.add(op['approvalNonce'])
                active = {'operation': op, 'stage': 'intent', 'lease': None, 'pending': None,
                          'hostPending': False, 'terminal': None, 'outcome': None, 'reconcileId': None}
                operations.append(active)
            elif name == 'RUNNER_PENDING_LINKED':
                _object(data, ('operationId', 'descriptorDigest', 'leaseDigest', 'pendingDigest'))
                for v in data.values(): _digest(v)
                if (active is None or active['stage'] != 'intent'
                        or data['operationId'] != active['operation']['operationId']
                        or data['descriptorDigest'] != _hash(active['operation'])):
                    _fail()
                active.update(stage='linked', lease=data['leaseDigest'], pending=data['pendingDigest'])
            elif name == 'HOST_PENDING_RECORDED':
                _object(data, ('operationId', 'leaseDigest', 'pendingDigest'))
                if (active is None or active['stage'] != 'linked'
                        or data['operationId'] != active['operation']['operationId']
                        or data['leaseDigest'] != active['lease'] or data['pendingDigest'] != active['pending']):
                    _fail()
                active['stage'] = 'pending'
                active['hostPending'] = True
            elif name == 'OUTCOME_LINKED':
                _object(data, ('operationId', 'pendingDigest', 'terminalDigest'))
                _digest(data['terminalDigest'])
                if (active is None or active['stage'] != 'pending'
                        or data['operationId'] != active['operation']['operationId']
                        or data['pendingDigest'] != active['pending']):
                    _fail()
                active.update(stage='terminal', terminal=data['terminalDigest'], outcome='reported_confirmed')
                active = None
            elif name == 'RECONCILIATION_REQUIRED':
                _object(data, ('operationId',))
                if (active is None or active['stage'] not in ('intent', 'linked', 'pending')
                        or data['operationId'] != active['operation']['operationId']):
                    _fail()
                active['stage'] = 'reconciliation_required'
            elif name == 'RECONCILE_LINKED':
                _object(data, ('operationId', 'reconcileId', 'receiptDigest', 'leaseDigest', 'pendingDigest', 'outcome'))
                _digest(data['reconcileId']); _digest(data['receiptDigest'])
                if (active is None or active['stage'] != 'reconciliation_required'
                        or data['operationId'] != active['operation']['operationId']
                        or data['leaseDigest'] != active['lease'] or data['pendingDigest'] != active['pending']
                        or data['reconcileId'] in seen_ids or data['reconcileId'] in reconcile_ids
                        or data['outcome'] not in ('applied', 'not_applied', 'diverged', 'unknown')):
                    _fail()
                if data['outcome'] in ('applied', 'not_applied') and (active['pending'] is None or active['lease'] is None or not active['hostPending']):
                    _fail()
                if data['outcome'] in ('applied', 'not_applied') and active['operation']['before'] == active['operation']['after']:
                    _fail()
                reconcile_ids.add(data['reconcileId'])
                active['reconcileId'] = data['reconcileId']
                if data['outcome'] == 'applied':
                    active.update(stage='terminal', terminal=data['receiptDigest'], outcome='reported_reconciled_applied')
                    active = None
                elif data['outcome'] == 'not_applied':
                    active.update(stage='held', terminal=data['receiptDigest'], outcome='reported_reconciled_not_applied')
                elif data['outcome'] == 'diverged':
                    active.update(stage='held', terminal=data['receiptDigest'], outcome='reported_diverged')
            else:
                _fail()
        previous = _hash(event)
    if not window:
        _fail()
    return {'window': window, 'operations': operations, 'evidenceAuthenticated': False,
            'fenceVerified': False, 'mayCommit': False, 'mayRetry': False, 'mayRelease': False}


def compare_report(snapshot, runner_records):
    """Compare all operations; reports are unauthenticated and never authority."""
    _object(snapshot, ('window', 'operations', 'evidenceAuthenticated', 'fenceVerified', 'mayCommit', 'mayRetry', 'mayRelease'))
    if any(snapshot[key] is not False for key in ('evidenceAuthenticated', 'fenceVerified', 'mayCommit', 'mayRetry', 'mayRelease')):
        _fail()
    operations = snapshot['operations']
    if runner_records is None:
        state = 'REVIEW_REQUIRED' if not operations else 'INCOMPLETE'
    else:
        if type(runner_records) is not list or len(runner_records) > 2:
            _fail()
        state = 'REVIEW_REQUIRED'
        if len(runner_records) > len(operations): state = 'CONFLICT'
        elif len(runner_records) < len(operations): state = 'INCOMPLETE'
        for host, runner in zip(operations, runner_records):
            _object(runner, ('generation', 'operation', 'lease', 'pending', 'terminal', 'outcome', 'reconcileId'))
            _digest(runner['generation']); op = _operation(runner['operation'])
            for key in ('lease', 'pending', 'terminal', 'reconcileId'):
                if runner[key] is not None: _digest(runner[key])
            if runner['outcome'] not in (None, 'reported_confirmed', 'reported_reconciled_applied', 'reported_reconciled_not_applied', 'reported_diverged', 'unknown'):
                _fail()
            if runner['generation'] != snapshot['window']['generation'] or op != host['operation']:
                state = 'CONFLICT'; break
            if ((runner['lease'] is not None and host['lease'] is not None and runner['lease'] != host['lease'])
                    or (runner['pending'] is not None and host['pending'] is not None and runner['pending'] != host['pending'])
                    or (runner['terminal'] is not None and host['terminal'] is not None and runner['terminal'] != host['terminal'])
                    or (host['outcome'] is not None and runner['outcome'] not in (None, 'unknown') and runner['reconcileId'] != host['reconcileId'])
                    or (runner['outcome'] not in (None, 'unknown') and host['outcome'] is not None and runner['outcome'] != host['outcome'])):
                state = 'CONFLICT'; break
            elif (state != 'CONFLICT' and (runner['lease'] is None or host['lease'] is None or runner['pending'] is None or host['pending'] is None or not host['hostPending'])):
                state = 'INCOMPLETE'
            elif (state not in ('INCOMPLETE', 'CONFLICT') and (runner['terminal'] is None or host['terminal'] is None
                  or runner['outcome'] in (None, 'unknown') or host['outcome'] is None)):
                state = 'RECONCILIATION_REQUIRED'
    return {'state': state, 'runnerReportAuthenticated': False, 'fenceVerified': False,
            'mayCommit': False, 'mayRetry': False, 'mayRelease': False}


class HostWindowJournal(base.HostMaintenanceJournal):
    """Open an already provisioned separate v2 store; no production wiring."""
    def __init__(self):
        if sys.platform != 'linux' or os.geteuid() != 0:
            _fail()
        self._fds = []; self._links = []; self._failed = False; self._pid = os.getpid()
        try:
            flags = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC
            root = os.open('/', flags); self._fds.append(root); self._root = root
            self._root_id = base._identity(base._directory(root)); parent = root
            for name in ('var', 'lib', 'reader-workbench', 'window-journal-v2'):
                child = os.open(name, flags, dir_fd=parent); self._fds.append(child)
                ident = base._identity(base._directory(child, name == 'window-journal-v2'))
                self._links.append((parent, name, child, ident)); parent = child
            self._dir = parent
            self._lock = os.open('.lock', os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC
                                 | os.O_NONBLOCK | os.O_NOCTTY, dir_fd=parent); self._fds.append(self._lock)
            self._lock_id = base._identity(base._file(self._lock, True))
            fcntl.flock(self._lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            self._check_paths(); self._records = self._read_records(); self._check_paths()
        except Exception as exc:
            self.close()
            raise WindowJournalError('Window journal unavailable, invalid or uncertain.') from exc

    def _check_paths(self):
        if self._pid != os.getpid() or self._failed or not self._fds:
            _fail()
        if (base._identity(base._directory(self._root)) != self._root_id
                or base._identity(os.stat('/', follow_symlinks=False)) != self._root_id):
            _fail()
        for parent, name, child, ident in self._links:
            if (base._identity(base._directory(child, name == 'window-journal-v2')) != ident
                    or base._identity(os.stat(name, dir_fd=parent, follow_symlinks=False)) != ident):
                _fail()
        if (base._identity(base._file(self._lock, True)) != self._lock_id
                or base._identity(os.stat('.lock', dir_fd=self._dir, follow_symlinks=False)) != self._lock_id):
            _fail()

    def _read_records(self):
        names = sorted(os.listdir(self._dir)); original = list(names)
        if '.lock' not in names or not 2 <= len(names) <= 10001:
            _fail()
        names.remove('.lock'); records = []
        for seq, name in enumerate(names, 1):
            if not _NAME.fullmatch(name) or name != f'{seq:08d}.json': _fail()
            fd = os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC | os.O_NONBLOCK, dir_fd=self._dir)
            try:
                before = base._file(fd); body = b''
                while len(body) < before.st_size:
                    part = os.read(fd, before.st_size - len(body))
                    if not part: _fail()
                    body += part
                if (os.read(fd, 1) or base._content_identity(base._file(fd)) != base._content_identity(before)
                        or base._content_identity(os.stat(name, dir_fd=self._dir, follow_symlinks=False)) != base._content_identity(before)):
                    _fail()
            finally:
                os.close(fd)
            record = json.loads(body.decode('ascii'), object_pairs_hook=base._unique)
            if base._encoded(record) != body: _fail()
            records.append(record)
        if sorted(os.listdir(self._dir)) != original: _fail()
        _reduce(records)
        return records

    def record(self, kind, data):
        """Append a structurally valid claim; does not authorize any action."""
        try:
            self._check_paths(); current = self._read_records()
            if current != self._records or len(current) >= 10000 or type(kind) is not str or type(data) is not dict:
                _fail()
            event = {'version': 2, 'sequence': len(current) + 1, 'generation': current[0]['generation'],
                     'previous': _hash(current[-1]), 'type': kind, 'data': data}
            _reduce([*current, event]); body = base._encoded(event)
            if len(body) > 4096: _fail()
            name = f'{len(current)+1:08d}.json'
            fd = os.open(name, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW | os.O_CLOEXEC,
                         0o600, dir_fd=self._dir)
            try:
                view = memoryview(body)
                while view:
                    count = os.write(fd, view)
                    if count <= 0: _fail()
                    view = view[count:]
                base._file(fd); os.fsync(fd)
            finally:
                os.close(fd)
            os.fsync(self._dir); self._check_paths(); records = self._read_records()
            if records != [*current, event]: _fail()
            self._records = records
            return {'recorded': True, 'mayCommit': False, 'mayRetry': False, 'mayRelease': False}
        except Exception as exc:
            self._failed = True
            raise WindowJournalError('Window journal unavailable, invalid or uncertain.') from exc

    def state(self):
        try:
            self._check_paths(); records = self._read_records()
            if records != self._records: _fail()
            self._check_paths()
            return _reduce(records)
        except Exception as exc:
            self._failed = True
            raise WindowJournalError('Window journal unavailable, invalid or uncertain.') from exc
