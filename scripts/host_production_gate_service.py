#!/usr/bin/python3 -I
"""One reviewed production runner's native-gate connection.

Called only by the fixed launcher, in the same thread as its held maintenance
journal. This service cannot install isolation or create a native gate. It
requires the native gate on construction and on each request; currently that
gate rejects, so nothing here can start in the present configuration.
"""
import json
import os
import socket
import stat

import host_docker_runner_binding as binding
import host_production_authority as native
import host_production_diagnostics as diagnostics
import host_release_peer as peer
import host_release_service as service
import host_release_status_channel as channel_module
import host_writer_quarantine as writer


class ProductionGateServiceError(RuntimeError):
    pass


def _fail():
    raise ProductionGateServiceError('Reviewed production control channel unavailable.')


class ProductionGateService:
    def __init__(self, gate, config, store):
        self.server = None; self.channel = None; self.identity = None; self.finished = False
        self.gate = gate; self.config = config; self.store = store
        native.assert_native_production_gate(gate)
        self.control_identity = service._control_dir()
        fd = os.open(service._CONTROL + '/client.json', os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC | os.O_NONBLOCK)
        try:
            before = os.fstat(fd)
            if (not stat.S_ISREG(before.st_mode) or before.st_uid != 0 or before.st_gid != 0
                    or before.st_nlink != 1 or stat.S_IMODE(before.st_mode) != 0o644
                    or not 0 < before.st_size <= 1024):
                _fail()
            import host_hba_backup as backup
            if not backup._known_xattrs(fd): _fail()
            raw = backup._read(fd, before)
            if (backup._content_id(os.fstat(fd)) != backup._content_id(before)
                    or backup._content_id(os.lstat(service._CONTROL + '/client.json')) != backup._content_id(before)):
                _fail()
        finally:
            os.close(fd)
        client = json.loads(raw.decode('utf8'), object_pairs_hook=writer._unique)
        if (type(client) is not dict or set(client) != {'profileSha256', 'generation'}
                or client['generation'] != config['generation']): _fail()
        service._client_config(client)
        profile, _, _, _ = diagnostics._review(client['profileSha256'])
        if (profile.get('runnerContainerId') != config['runnerId']
                or profile.get('runnerContainerName') != config['runnerName']
                or profile.get('imageId') != config['runnerImage']): _fail()
        self.profile = client['profileSha256']; self.generation = client['generation']; self.reviewed_profile=profile
        native.assert_native_production_gate(gate)
        try: os.lstat(service._SOCKET)
        except FileNotFoundError: pass
        else: _fail()  # An old endpoint must be reviewed; never remove it here.
        if service._control_dir() != self.control_identity: _fail()
        try:
            self.server = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
            self.server.bind(service._SOCKET)
            os.chown(service._SOCKET, 0, 101); os.chmod(service._SOCKET, 0o660)
            item = os.lstat(service._SOCKET)
            if (not stat.S_ISSOCK(item.st_mode) or item.st_uid != 0 or item.st_gid != 101
                    or stat.S_IMODE(item.st_mode) != 0o660): _fail()
            self.identity = (item.st_dev, item.st_ino)
            self.server.listen(1); self.server.settimeout(5)
            native.assert_native_production_gate(gate)
        except Exception:
            self.close(); raise

    def accept(self):
        if self.channel is not None or self.server is None: _fail()
        native.assert_native_production_gate(self.gate)
        conn, _ = self.server.accept()
        try:
            raw = service.approval._read_file('runner-binding.json', 0o600, 4096)
            policy = binding._policy(json.loads(raw.decode('utf8'), object_pairs_hook=writer._unique))
            if (policy['runnerId'] != self.config['runnerId'] or policy['runnerName'] != self.config['runnerName']
                    or policy['runnerImage'] != self.config['runnerImage']): _fail()
            details = binding._runner(policy); process = details[4]
            ticks=peer._start_ticks(process)
            if (self.reviewed_profile.get('format')=='reader-production-host-profile/4'
                    and self.reviewed_profile.get('operationScope')=='reconcile'
                    and (str(process),str(ticks))==(self.reviewed_profile.get('priorRunnerHostPid'),self.reviewed_profile.get('priorRunnerStartTicks'))): _fail()
            bound_peer = peer.HostPeer(conn, policy['runnerId'], policy['hostUid'], policy['hostGid'], ticks)
            try:
                bound = binding.open_reviewed_runner_binding(bound_peer, self.store)
                self.channel = channel_module.ProductionGateChannel(conn, bound_peer, bound, self.profile, self.generation, self.gate)
            except Exception:
                bound_peer.close(); raise
        except Exception:
            conn.close(); raise
        native.assert_native_production_gate(self.gate)
        return conn

    def serve_one(self):
        if self.channel is None or self.finished: _fail()
        result = self.channel.serve_one()
        self.finished = self.channel.finished
        return result

    def close(self):
        if self.channel is not None:
            self.channel.close(); self.channel = None
        if self.server is not None:
            self.server.close(); self.server = None
        if self.identity is not None:
            try:
                item = os.lstat(service._SOCKET)
                if (item.st_dev, item.st_ino) == self.identity and service._control_dir() == self.control_identity:
                    os.unlink(service._SOCKET)
            except OSError:
                pass
            self.identity = None
