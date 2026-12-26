"""Pure policy checks; no Docker, PostgreSQL, actual dumps or secrets."""
import json
import hashlib
import pathlib
import sys
import types
import unittest
from unittest.mock import patch

if sys.platform == 'win32':
    sys.modules.setdefault('fcntl', types.ModuleType('fcntl'))
sys.path.insert(0, str(pathlib.Path(__file__).resolve().parents[1] / 'scripts'))
import host_clone_pg_import as clone


class CloneNetworkTest(unittest.TestCase):
    def setUp(self):
        self.pg = '1' * 64
        self.runner = '2' * 64
        self.other = '3' * 64
        self.policy = {'networkId':'4' * 64, 'networkName':'readerwb-pgnet-' + 'a' * 32}

    def network(self, members):
        return json.dumps({'Id':self.policy['networkId'], 'Name':self.policy['networkName'],
                           'Driver':'bridge', 'Internal':True, 'Containers':{key:{} for key in members}})

    def docker_response(self, members, runner_aliases=None):
        def invoke(args):
            if args[0] == 'network': return self.network(members)
            return json.dumps({self.policy['networkName']:{'NetworkID':self.policy['networkId'],
                              'Aliases':runner_aliases if runner_aliases is not None else ['reviewed-runner']}})
        return invoke

    def test_allows_only_reviewed_pg_and_optional_runner(self):
        for members in ([self.pg], [self.pg,self.runner]):
            with patch.object(clone.docker,'_exec',side_effect=self.docker_response(members)):
                clone._network(self.policy,{self.pg,self.runner},{self.pg})

    def test_refuses_missing_pg_and_unreviewed_member(self):
        for members in ([], [self.runner], [self.pg,self.other]):
            with patch.object(clone.docker,'_exec',return_value=self.network(members)):
                with self.assertRaises(clone.ClonePgError):
                    clone._network(self.policy,{self.pg,self.runner},{self.pg})

    def test_refuses_non_internal_network(self):
        value = json.loads(self.network([self.pg])); value['Internal'] = False
        with patch.object(clone.docker,'_exec',return_value=json.dumps(value)):
            with self.assertRaises(clone.ClonePgError):
                clone._network(self.policy,{self.pg},{self.pg})

    def test_refuses_runner_claiming_postgres_alias(self):
        with patch.object(clone.docker,'_exec',side_effect=self.docker_response([self.pg,self.runner],['postgres'])):
            with self.assertRaises(clone.ClonePgError):
                clone._network(self.policy,{self.pg,self.runner},{self.pg})

    def test_requires_live_source_freeze_and_exact_archive(self):
        names = ('generation','windowGeneration','sourceContainerId','databaseOid','systemIdentifier','snapshotId',
                 'freezeStartedAt','sourceDumpSha256','sourceDumpBytes','sourceLockSetSha256','liveBackendPid',
                 'liveBackendStart','liveBackendStartEpochMicros','holderPid','holderStartTicks')
        source = {name:'sample' for name in names}
        source.update(format='reader-source-writes-frozen/1',generation='a'*64,sourceDumpSha256='b'*64,
                      sourceDumpBytes=42,lockHeld=True,sourceWritesFrozen=True,observedAt='changing')
        policy = {'generation':'a'*64,'sourceDumpSha256':'b'*64,'sourceDumpBytes':42}
        with patch.object(clone.source_freeze,'require_reader_source_frozen',return_value=source):
            self.assertEqual(clone._source_freeze(policy)['sourceDumpSha256'],'b'*64)
        for bad in ({**source,'sourceWritesFrozen':False}, {**source,'sourceDumpSha256':'c'*64}, {**source,'lockHeld':False}):
            with patch.object(clone.source_freeze,'require_reader_source_frozen',return_value=bad):
                with self.assertRaises(clone.ClonePgError): clone._source_freeze(policy)

    def test_empty_or_incomplete_restore_is_not_accepted(self):
        with patch.object(clone,'_query',return_value='6:6:6:6'): clone._reader_relations(self.pg)
        for counts in ('0:0:0:0','6:5:6:6','7:6:6:6'):
            with patch.object(clone,'_query',return_value=counts):
                with self.assertRaises(clone.ClonePgError): clone._reader_relations(self.pg)

    def test_refuses_clone_volume_on_another_container(self):
        policy = {'volumeName':'readerwb-pg-'+'a'*32}
        def invoke(args):
            if args[:2] == ['container','ls']: return self.pg+'\n'+self.other+'\n'
            ident=args[-1]
            return json.dumps([{'Type':'volume','Name':policy['volumeName']}]) if ident==self.other else '[]'
        with patch.object(clone.docker,'_exec',side_effect=invoke):
            with self.assertRaises(clone.ClonePgError): clone._volume_mounts(policy,{self.pg})

    def test_restore_preserves_owner_and_acl_or_fails_atomically(self):
        command = clone._restore_command(self.pg)
        self.assertIn('--exit-on-error',command)
        self.assertIn('--single-transaction',command)
        self.assertNotIn('--no-owner',command)
        self.assertNotIn('--no-acl',command)
        self.assertNotIn('--no-privileges',command)

    def test_password_probe_rejects_trust_authentication(self):
        identity={'systemIdentifier':'123456789','databaseOid':'16384'}
        good=types.SimpleNamespace(returncode=0,stdout=b'123456789:16384\n',stderr=b'')
        denied=types.SimpleNamespace(returncode=2,stdout=b'',stderr=b'FATAL:  password authentication failed for user "reader"')
        with patch.object(clone.docker,'_socket'),patch.object(clone,'_password_host',return_value='172.19.0.2'),patch.object(clone.subprocess,'run',side_effect=[good,denied]) as run:
            clone._password_probe(self.pg,bytearray(b'fixture-password'),identity,'172.19.0.2')
            for call in run.call_args_list:
                self.assertNotIn('fixture-password',' '.join(call.args[0]))
                self.assertNotIn('fixture-password',str(call.kwargs['env']))
        with patch.object(clone.docker,'_socket'),patch.object(clone,'_password_host',return_value='172.19.0.2'),patch.object(clone.subprocess,'run',side_effect=[good,good]):
            with self.assertRaises(clone.ClonePgError):
                clone._password_probe(self.pg,bytearray(b'fixture-password'),identity,'172.19.0.2')

    def test_password_probe_refuses_wrong_database_identity(self):
        reply=types.SimpleNamespace(returncode=0,stdout=b'999:16384\n',stderr=b'')
        with patch.object(clone.docker,'_socket'),patch.object(clone,'_password_host',return_value='172.19.0.2'),patch.object(clone.subprocess,'run',return_value=reply):
            with self.assertRaises(clone.ClonePgError):
                clone._password_probe(self.pg,bytearray(b'fixture-password'),{'systemIdentifier':'123456789','databaseOid':'16384'},'172.19.0.2')

    def test_password_host_rejects_loopback_and_changing_network(self):
        def response(ip):
            return json.dumps({'network':{'NetworkID':'a'*64,'IPAddress':ip}})
        with patch.object(clone.docker,'_exec',return_value=response('172.19.0.2')):
            self.assertEqual(clone._password_host(self.pg),'172.19.0.2')
        with patch.object(clone.docker,'_exec',return_value=response('127.0.0.1')):
            with self.assertRaises(clone.ClonePgError): clone._password_host(self.pg)
        with patch.object(clone.docker,'_exec',side_effect=[response('172.19.0.2'),response('172.19.0.3')]):
            with self.assertRaises(clone.ClonePgError): clone._password_host(self.pg)

    def test_clone_policy_can_be_reviewed_before_runner_binding_exists(self):
        value={'format':'reader-fresh-pg-policy/1','generation':'a'*64,
               'volumeName':'readerwb-pg-'+'1'*32,'containerName':'readerwb-pg-'+'2'*32,
               'networkName':'readerwb-pgnet-'+'3'*32,'networkId':'b'*64,
               'imageId':'sha256:'+'c'*64,'sourceDumpSha256':'d'*64,'sourceDumpBytes':10,
               'ownerPublicKeySha256':'e'*64,'runnerPolicySha256':'f'*64}
        raw=json.dumps(value).encode('utf8')
        with patch.object(clone.approval,'_read_file',return_value=raw),patch.object(clone.runner,'_config',side_effect=AssertionError('runner not ready')):
            policy,digest=clone._policy()
            self.assertEqual(policy,value)
            self.assertEqual(len(digest),64)

    def test_inventory_observer_must_match_reviewed_identity(self):
        observer='5'*64; nonce='6'*32; raw=b'{}'; image='sha256:'+'7'*64
        config={'runnerId':self.runner,'runnerImage':image,'networkName':self.policy['networkName']}
        binding={'runnerId':self.runner,'postgresId':self.pg,'networkId':self.policy['networkId'],
                 'networkName':self.policy['networkName'],'runnerIPv4':'172.19.0.3'}
        item={'Id':observer,'Name':'/readerwb-inventory-'+nonce,'Image':image,'State':{'Running':False},
              'Config':{'Labels':{'reader.clone-inventory':nonce},'User':'100:101','Entrypoint':['/usr/local/bin/node'],
                        'Cmd':['/app/release/scripts/production-inventory-observer.js'],'OpenStdin':True,'Tty':False},
              'HostConfig':{'ReadonlyRootfs':True,'Privileged':False,'CapDrop':['ALL'],'CapAdd':[],
                            'RestartPolicy':{'Name':'no'},'NetworkMode':config['networkName'],'PidMode':'','IpcMode':'',
                            'PortBindings':{},'Devices':[],'SecurityOpt':['no-new-privileges']},
              'Mounts':[{'Type':'bind','Source':clone._PASSWORD,'Destination':'/run/reader-production-secrets/database','RW':False}],
              'NetworkSettings':{'Networks':{}}}
        def run():
            with patch.object(clone.approval,'_read_file',return_value=raw),patch.object(clone.docker,'_policy',return_value=binding),\
                 patch.object(clone.writer,'_policy',return_value=({'runnerPolicySha256':hashlib.sha256(raw).hexdigest()},'unused')),\
                 patch.object(clone.docker,'_exec',return_value=json.dumps(item)):
                return clone._inventory_observer(self.policy,config,self.pg,observer)
        self.assertFalse(run())
        item['State']['Running']=True
        item['NetworkSettings']['Networks']={config['networkName']:{'NetworkID':self.policy['networkId'],'IPAddress':'172.19.0.3','Aliases':['observer']}}
        self.assertTrue(run())
        item['NetworkSettings']['Networks'][config['networkName']]['Aliases']=['postgres']
        with self.assertRaises(clone.ClonePgError): run()


if __name__ == '__main__':
    unittest.main()
