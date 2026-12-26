#!/usr/bin/python3 -I
"""Fixed, manually started host quarantine holder; never a production gate.

The independent approvals and pre-provisioned journals belong to the four
individual steps. This process neither installs itself nor runs on import.
Its exit never clears intent, restores a writer, or resolves a COMMIT.
"""
import os
import json
import signal
import stat
import sys


def _trusted_path():
    def label_ok(path):
        names = set(os.listxattr(path))
        if not names <= {'security.selinux'}:
            return False
        if names:
            label = os.getxattr(path, 'security.selinux')
            body = label[:-1] if label.endswith(b'\x00') else label
            if not body or len(label) > 4096 or any(byte < 0x20 or byte > 0x7e for byte in body):
                return False
        return True
    for path in ('/', '/usr', '/usr/local', '/usr/local/lib', '/usr/local/lib/reader-workbench'):
        item = os.lstat(path)
        if (not stat.S_ISDIR(item.st_mode) or stat.S_ISLNK(item.st_mode) or item.st_uid != 0
                or item.st_gid != 0 or item.st_mode & 0o7022 or not label_ok(path)):
            raise RuntimeError('untrusted installation')
    sys.path.insert(0, '/usr/local/lib/reader-workbench')


def main():
    if sys.argv[1:] not in (['--hold'], ['--operate-clone'], ['--stop-runner']):
        raise RuntimeError('invalid command')
    _trusted_path()
    import host_quarantine_coordinator
    if sys.argv[1:] == ['--stop-runner']:
        host_quarantine_coordinator.stop_reviewed_runner_after_holder_loss()
        return
    # A termination during construction may leave completed quarantine steps
    # in place. Their journals are deliberately retained for manual review.
    try:
        with host_quarantine_coordinator.HostQuarantineSession() as session:
            if sys.argv[1:] == ['--operate-clone']:
                # One process owns the session, gate, native attestation and
                # fixed runner. No RPC can manufacture the capability. The
                # input contains commands/signatures only, never private keys.
                import host_production_authority as native
                import host_media_attestation as attestation
                import host_production_runner as runner
                import host_production_bootstrap as bootstrap
                import host_production_diagnostics as diagnostics
                import host_cutover_release as cutover
                import host_topic_signing as topic
                gate = native.open_inventory_candidate(session)
                activated = False
                proof = None
                try:
                    while True:
                        line = bytearray()
                        while len(line) <= 64:
                            part = os.read(0, 1)
                            if not part: raise RuntimeError('operator input closed')
                            if part == b'\n': break
                            line.extend(part)
                        if len(line) > 64: raise RuntimeError('operator command too long')
                        command = line.decode('ascii')
                        native.assert_native_production_gate(gate)
                        if command == 'status':
                            print(json.dumps({'status':'clone-fence-held' if activated else 'inventory-candidate-held','mayRelease':False},separators=(',',':')),flush=True)
                        elif command == 'observe-inventory':
                            if activated: raise RuntimeError('inventory candidate already closed')
                            print(json.dumps(diagnostics.collect_clone_inventory_candidate(gate),separators=(',',':')),flush=True)
                        elif command == 'observe-prepared-inventory':
                            if activated: raise RuntimeError('inventory candidate already closed')
                            print(json.dumps(diagnostics.collect_clone_inventory_candidate(gate,'workbench22'),separators=(',',':')),flush=True)
                        elif command == 'observe-profile':
                            if activated: raise RuntimeError('profile candidate already closed')
                            print(json.dumps(diagnostics.collect_clone_profile_candidate(gate),separators=(',',':')),flush=True)
                        elif command == 'observe-state-provision':
                            if activated: raise RuntimeError('state provisioning requires candidate')
                            import host_state_provision
                            print(json.dumps(host_state_provision.observe(gate),separators=(',',':')),flush=True)
                        elif command == 'provision-state':
                            if activated: raise RuntimeError('state provisioning requires candidate')
                            import host_state_provision
                            print(json.dumps(host_state_provision.provision(gate),separators=(',',':')),flush=True)
                        elif command == 'observe-reconcile':
                            if activated: raise RuntimeError('profile candidate already closed')
                            import host_reconcile_observer
                            print(json.dumps(host_reconcile_observer.observe(gate),separators=(',',':')),flush=True)
                        elif command == 'activate-gate':
                            if activated: raise RuntimeError('gate already active')
                            native.close_inventory_candidate(gate)
                            gate = native.activate_reviewed_clone_gate(session)
                            activated = True
                            bootstrap.ensure_client_config(gate)
                            print(json.dumps({'status':'clone-fence-held','mayRelease':False},separators=(',',':')),flush=True)
                        elif command == 'sign-attestation':
                            if not activated: raise RuntimeError('reviewed gate required')
                            if proof is not None: raise RuntimeError('attestation already issued')
                            proof = attestation.sign_reviewed_media_attestation()
                            gate.current_proof = proof
                            print(json.dumps(proof,separators=(',',':')),flush=True)
                        elif command == 'sign-media-review':
                            if not activated or proof is None: raise RuntimeError('live attestation required')
                            print(json.dumps(bootstrap.sign_reviewed_media_claim(gate,proof),separators=(',',':')),flush=True)
                        elif command == 'observe-topic-review':
                            if not activated or proof is None: raise RuntimeError('live attestation required')
                            print(json.dumps(topic.observe(gate),separators=(',',':')),flush=True)
                        elif command == 'sign-topic-review':
                            if not activated or proof is None: raise RuntimeError('live attestation required')
                            print(json.dumps(topic.sign(gate),separators=(',',':')),flush=True)
                        elif command == 'assemble-bootstrap':
                            if proof is None: raise RuntimeError('live attestation required')
                            print(json.dumps(bootstrap.assemble_reviewed_bootstrap(gate,proof),separators=(',',':')),flush=True)
                        elif command == 'launch':
                            if not activated: raise RuntimeError('reviewed gate required')
                            print(json.dumps(runner.launch_fixed_production_runner(),separators=(',',':')),flush=True)
                        elif command == 'next-stage':
                            if not activated: raise RuntimeError('reviewed stage required')
                            original_source=gate.source_identity
                            result=bootstrap.archive_completed_stage(gate)
                            activated=False;gate=native.open_inventory_candidate(session);proof=None
                            if gate.source_identity!=original_source: raise RuntimeError('source lock changed between stages')
                            print(json.dumps(result,separators=(',',':')),flush=True)
                        elif command == 'observe-terminal':
                            if not activated: raise RuntimeError('reviewed gate required')
                            print(json.dumps(cutover.observe_reviewed_release_terminal(gate),separators=(',',':')),flush=True)
                        elif command == 'prepare-release':
                            if not activated: raise RuntimeError('reviewed gate required')
                            print(json.dumps(cutover.prepare_reviewed_release_policy(gate),separators=(',',':')),flush=True)
                        elif command == 'release-clone':
                            if not activated: raise RuntimeError('reviewed gate required')
                            print(json.dumps(cutover.execute_reviewed_clone_release(gate),separators=(',',':')),flush=True)
                            return
                        elif command == 'exit':
                            break
                        else:
                            raise RuntimeError('unsupported operator command')
                finally:
                    if activated: native.close_native_production_gate(gate)
                    elif gate is native._CANDIDATE: native.close_inventory_candidate(gate)
                return
            # Polling detects drift; it does not establish a continuous fence.
            signals = {signal.SIGTERM, signal.SIGINT}
            signal.pthread_sigmask(signal.SIG_BLOCK, signals)
            while True:
                session.status()
                if signal.sigtimedwait(signals, 3) is not None:
                    break
    finally:
        # This cannot resolve a COMMIT or guarantee termination if Docker or
        # systemd is unavailable. All persistent intents are retained.
        failed = sys.exc_info()[0] is not None
        try:
            host_quarantine_coordinator.stop_reviewed_runner_after_holder_loss()
        except Exception:
            if not failed: raise
            print('runner stop-only recovery requires independent review', file=sys.stderr)


if __name__ == '__main__':
    try:
        _trusted_path()
        import host_retirement_control
        with host_retirement_control.Guard(): main()
    except Exception as error:
        phase = getattr(error,'phase',None)
        if error.__class__.__module__ == 'host_quarantine_coordinator' and phase in ('holder','writers','network','postgres-policy','postgres-fence','media-fence'):
            print('host quarantine holder unavailable at '+phase+'; durable state requires review', file=sys.stderr)
        else:
            print('host quarantine holder unavailable; durable state requires review', file=sys.stderr)
        sys.exit(1)
