#!/usr/bin/env python3
"""Create unsigned clone policy candidates from explicit, observed facts.

This offline tool neither authenticates observations nor grants authorization.
It reads no credentials, contacts no hosts, and only creates a new qa directory.
"""
import argparse
import hashlib
import ipaddress
import json
import os
from pathlib import Path
import re
import sys

ROOT = Path(__file__).resolve().parent.parent
HASH = re.compile(r'^[a-f0-9]{64}$')
NAME = re.compile(r'^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$')
UUID = re.compile(r'^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$')

def fail(message):
    raise ValueError(message)

def unique(pairs):
    result = {}
    for key, value in pairs:
        if key in result: fail('duplicate JSON field')
        result[key] = value
    return result

def read_json(path):
    path = Path(path)
    if not path.is_file() or path.is_symlink() or path.stat().st_size > 262144: fail('invalid input file')
    value = json.loads(path.read_text(encoding='utf8'), object_pairs_hook=unique)
    if type(value) is not dict: fail('input must be an object')
    return value

def exact(value, keys):
    if type(value) is not dict or set(value) != set(keys): fail('missing or unexpected fields: ' + ', '.join(sorted(set(value) ^ set(keys))))

def digest(value):
    if type(value) is not str or not HASH.fullmatch(value) or value == '0' * 64: fail('missing or invalid digest')
    return value

def name(value):
    if type(value) is not str or not NAME.fullmatch(value): fail('missing or invalid name')
    return value

def address(value):
    if type(value) is not str: fail('missing address')
    try: ip = ipaddress.IPv4Address(value)
    except ValueError: fail('invalid address')
    if str(ip) != value or ip.is_unspecified or ip.is_loopback or ip.is_multicast or ip.is_link_local: fail('invalid address')
    return value

def encoded(value):
    return (json.dumps(value,separators=(',',':'),ensure_ascii=True)+'\n').encode('ascii')

def image(value):
    if type(value) is not str or not value.startswith('sha256:'): fail('missing image identity')
    digest(value[7:]); return value

def fingerprint_file(path):
    p = Path(path)
    if not p.is_file() or p.is_symlink(): fail('source package unavailable')
    with p.open('rb') as f:
        before = os.fstat(f.fileno()); h = hashlib.sha256(); count = 0
        while True:
            chunk = f.read(1048576)
            if not chunk: break
            count += len(chunk)
            if count > 16 * 1024**3: fail('source package too large')
            h.update(chunk)
        after = os.fstat(f.fileno())
    if not count or (before.st_dev,before.st_ino,before.st_size,before.st_mtime_ns)!=(after.st_dev,after.st_ino,after.st_size,after.st_mtime_ns) or count != before.st_size: fail('source package changed')
    return h.hexdigest()

def freeze_policy(path):
    value = read_json(path)
    exact(value, ('format','generation','windowGeneration','sourceContainerId','sourceContainerName','sourceImage','sourceVolumeName','databaseOid','systemIdentifier','ownerPublicKeySha256'))
    if value['format'] != 'reader-source-freeze-policy/1' or type(value['windowGeneration']) is not str or not UUID.fullmatch(value['windowGeneration']): fail('invalid freeze policy')
    for field in ('generation','sourceContainerId','ownerPublicKeySha256'): digest(value[field])
    for field in ('sourceContainerName','sourceVolumeName'): name(value[field])
    image(value['sourceImage'])
    for field in ('databaseOid','systemIdentifier'):
        if type(value[field]) is not str or not re.fullmatch(r'[1-9][0-9]{0,19}',value[field]): fail('invalid database identity')
    return value

def runner_policy(path, freeze):
    value = read_json(path)
    exact(value, ('format','generation','runnerId','runnerName','runnerImage','networkName','mediaVolume','stateVolume','stageVolume','sourceSha256','interaction'))
    if value['format'] != 'reader-production-runner/4' or value['generation'] != freeze['generation'] or value['interaction'] != 'topic-write-review': fail('runner policy mismatch')
    for field in ('runnerId','sourceSha256'): digest(value[field])
    image(value['runnerImage'])
    for field in ('runnerName','networkName','mediaVolume','stateVolume','stageVolume'): name(value[field])
    if len({value['mediaVolume'],value['stateVolume'],value['stageVolume']}) != 3: fail('volumes must differ')
    return value, hashlib.sha256(Path(path).read_bytes()).hexdigest()

def candidates(stage, freeze, facts, runner_path=None, source_path=None, observation_path=None, fresh_pg_path=None):
    gen=freeze['generation']; owner=freeze['ownerPublicKeySha256']
    if stage == 'base':
        exact(facts, ('runnerId','runnerName','runnerImage','networkName','mediaVolume','stateVolume','stageVolume'))
        if not source_path: fail('actual source package required')
        runner={'format':'reader-production-runner/4','generation':gen,'runnerId':digest(facts['runnerId']),
                'runnerName':name(facts['runnerName']),'runnerImage':image(facts['runnerImage']),
                'networkName':name(facts['networkName']),'mediaVolume':name(facts['mediaVolume']),
                'stateVolume':name(facts['stateVolume']),'stageVolume':name(facts['stageVolume']),
                'sourceSha256':fingerprint_file(source_path),'interaction':'topic-write-review'}
        if len({runner['mediaVolume'],runner['stateVolume'],runner['stageVolume']}) != 3: fail('volumes must differ')
        # Signed capacity is explicit: the sparse image grows on demand but
        # the contained filesystem has a fixed, reviewable upper bound.
        media={'format':'reader-fresh-media-policy/2','generation':gen,'volumeName':runner['mediaVolume'],'sourceSha256':runner['sourceSha256'],'ownerPublicKeySha256':owner,'capacityBytes':8*1024**3}
        return {'production-runner.json':runner,'fresh-media.json':media}
    if not runner_path: fail('actual runner policy required')
    runner, runner_sha=runner_policy(runner_path,freeze)
    if stage == 'fresh-pg':
        exact(facts, ('volumeName','containerName','networkId','imageId'))
        if not observation_path: fail('actual source freeze observation required')
        observation=read_json(observation_path)
        for k in ('generation','windowGeneration','sourceContainerId','databaseOid','systemIdentifier'):
            if observation.get(k)!=freeze[k]: fail('source observation does not match freeze policy')
        if observation.get('format')!='reader-source-writes-frozen/1' or observation.get('lockHeld') is not True or observation.get('sourceWritesFrozen') is not True: fail('source lock not observed')
        volume=name(facts['volumeName']); container=name(facts['containerName']); network=runner['networkName']
        if not volume.startswith('readerwb-pg-') or not container.startswith('readerwb-pg-') or not network.startswith('readerwb-pgnet-') or volume == container: fail('invalid fresh target names')
        size=observation.get('sourceDumpBytes')
        if type(size) is not int or not 5<=size<=16*1024**3: fail('source dump size unavailable')
        return {'fresh-pg.json':{'format':'reader-fresh-pg-policy/1','generation':gen,'volumeName':volume,'containerName':container,'networkName':network,'networkId':digest(facts['networkId']),'imageId':image(facts['imageId']),'sourceDumpSha256':digest(observation.get('sourceDumpSha256')),'sourceDumpBytes':size,'ownerPublicKeySha256':owner,'runnerPolicySha256':runner_sha}}
    if stage == 'binding':
        exact(facts, ('postgresId','networkId','runnerIPv4','hostUid','hostGid'))
        for k in ('hostUid','hostGid'):
            if type(facts[k]) is not int or facts[k] <= 0: fail('actual mapped uid/gid required')
        pg=digest(facts['postgresId'])
        if pg==runner['runnerId']: fail('runner and database identities must differ')
        return {'runner-binding.json':{'runnerId':runner['runnerId'],'runnerName':runner['runnerName'],'runnerImage':runner['runnerImage'],'postgresId':pg,'networkId':digest(facts['networkId']),'networkName':runner['networkName'],'runnerIPv4':address(facts['runnerIPv4']),'hostUid':facts['hostUid'],'hostGid':facts['hostGid']}}
    if stage == 'media-fence':
        exact(facts, ('mediaPath','mediaDevice','mediaInode','mediaUid','mediaGid'))
        media_path=facts['mediaPath']
        if type(media_path) is not str or media_path != '/var/lib/docker/volumes/'+runner['mediaVolume']+'/_data': fail('observed media path does not match volume')
        for k in ('mediaDevice','mediaInode'):
            if type(facts[k]) is not str or not re.fullmatch(r'[1-9][0-9]{0,19}',facts[k]): fail('actual media device and inode required')
        for k in ('mediaUid','mediaGid'):
            if type(facts[k]) is not int or facts[k]<1: fail('actual media ownership required')
        return {'media-fence.json':{'format':'reader-host-media-fence-policy/1','generation':gen,'runnerPolicySha256':runner_sha,'volumeName':runner['mediaVolume'],**facts}}
    if stage == 'network-fence':
        exact(facts, ('postgresPolicySha256','postgresIPv4','runnerIPv4','runnerIngressInterface','bootProtectedUnits','postgresUnit','containerRuntimeUnit'))
        pg_ip=address(facts['postgresIPv4']);runner_ip=address(facts['runnerIPv4']);interface=facts['runnerIngressInterface'];units=facts['bootProtectedUnits']
        if pg_ip==runner_ip or type(interface) is not str or not re.fullmatch(r'[A-Za-z0-9_.-]{1,15}',interface): fail('invalid observed network topology')
        if type(units) is not list or not 1<=len(units)<=64 or any(type(x) is not str or not re.fullmatch(r'[A-Za-z0-9_.@:-]{1,180}\.service',x) for x in units) or len(set(units))!=len(units): fail('invalid protected units')
        if any(facts[k] is not None and facts[k] not in units for k in ('postgresUnit','containerRuntimeUnit')) or facts['postgresUnit'] is None and facts['containerRuntimeUnit'] is None: fail('missing protected database or runtime unit')
        digest(facts['postgresPolicySha256'])
        return {'network-fence.json':{'format':'reader-host-network-fence-policy/1','generation':gen,**facts,'postgresPort':5432}}
    if stage == 'postclone':
        exact(facts, ('postgres','binding','media','network','writers'))
        if not fresh_pg_path: fail('actual provisioned PG policy required')
        fresh=read_json(fresh_pg_path)
        if fresh.get('format')!='reader-fresh-pg-policy/1' or fresh.get('generation')!=gen or fresh.get('runnerPolicySha256')!=runner_sha: fail('fresh PG policy mismatch')
        pg=facts['postgres'];exact(pg,('containerId','imageId','volumeName','serverPid','serverStartTicks','pidNamespace','mountNamespace','hbaSha256','hbaUid','hbaGid','hbaMode','systemIdentifier','databaseOid','runnerIPv4'))
        digest(pg['containerId']);digest(pg['hbaSha256']);image(pg['imageId']);name(pg['volumeName']);address(pg['runnerIPv4'])
        if pg['imageId']!=fresh.get('imageId') or pg['volumeName']!=fresh.get('volumeName') or pg['containerId']==runner['runnerId']: fail('observed PG differs from provisioned target')
        if type(pg['serverPid']) is not int or pg['serverPid']<=1 or type(pg['serverStartTicks']) is not str or not re.fullmatch(r'[1-9][0-9]*',pg['serverStartTicks']): fail('actual PG process identity required')
        for k,prefix in (('pidNamespace','pid'),('mountNamespace','mnt')):
            if type(pg[k]) is not str or not re.fullmatch(prefix+r':\[[0-9]+\]',pg[k]): fail('actual PG namespace required')
        for k,limit in (('systemIdentifier',18446744073709551615),('databaseOid',4294967295)):
            if type(pg[k]) is not str or not re.fullmatch(r'[1-9][0-9]{0,19}',pg[k]) or int(pg[k])>limit: fail('actual PG database identity required')
        if any(type(pg[k]) is not int or not 0<pg[k]<2**32-1 for k in ('hbaUid','hbaGid')) or type(pg['hbaMode']) is not int or pg['hbaMode']!=0o600: fail('actual PG HBA ownership required')
        binding=facts['binding'];exact(binding,('networkId','runnerIPv4','hostUid','hostGid'))
        digest(binding['networkId']);address(binding['runnerIPv4'])
        if binding['networkId']!=fresh.get('networkId') or binding['runnerIPv4']!=pg['runnerIPv4'] or any(type(binding[k]) is not int or binding[k]<=0 for k in ('hostUid','hostGid')): fail('actual runner binding mismatch')
        media=facts['media'];exact(media,('mediaPath','mediaDevice','mediaInode','mediaUid','mediaGid'))
        if media['mediaPath']!='/var/lib/docker/volumes/'+runner['mediaVolume']+'/_data': fail('actual media volume path required')
        if any(type(media[k]) is not str or not re.fullmatch(r'[1-9][0-9]{0,19}',media[k]) for k in ('mediaDevice','mediaInode')) or any(type(media[k]) is not int or media[k]<1 for k in ('mediaUid','mediaGid')): fail('actual media identity required')
        net=facts['network'];exact(net,('postgresIPv4','runnerIngressInterface','bootProtectedUnits','postgresUnit','containerRuntimeUnit'))
        if address(net['postgresIPv4'])==binding['runnerIPv4'] or type(net['runnerIngressInterface']) is not str or not re.fullmatch(r'[A-Za-z0-9_.-]{1,15}',net['runnerIngressInterface']): fail('actual network topology required')
        units=net['bootProtectedUnits']
        if type(units) is not list or not 1<=len(units)<=64 or any(type(x) is not str or not re.fullmatch(r'[A-Za-z0-9_.@:-]{1,180}\.service',x) for x in units) or len(set(units))!=len(units): fail('actual boot units required')
        if any(net[k] is not None and net[k] not in units for k in ('postgresUnit','containerRuntimeUnit')) or net['postgresUnit'] is None and net['containerRuntimeUnit'] is None: fail('database runtime unit required')
        writers=facts['writers'];exact(writers,('services','containers'))
        if type(writers['services']) is not list or len(writers['services'])>64 or any(type(x) is not str or not re.fullmatch(r'[A-Za-z0-9][A-Za-z0-9_.@:-]{0,127}\.service',x) or x.startswith('postgresql@') or x in ('docker.service','containerd.service','postgresql.service','sshd.service','ssh.service') for x in writers['services']) or len(set(writers['services']))!=len(writers['services']): fail('invalid reviewed writer units')
        if type(writers['containers']) is not list or not 1<=len(writers['containers'])<=64: fail('reviewed writer containers required')
        ids=set();names=set()
        for item in writers['containers']:
            exact(item,('id','image','name'));digest(item['id']);image(item['image']);name(item['name'])
            if item['id'] in ids or item['name'] in names or item['id'] in (runner['runnerId'],pg['containerId']): fail('invalid reviewed writer identities')
            ids.add(item['id']);names.add(item['name'])
        pg_policy={'format':'reader-container-pg-hba/1','generation':gen,**pg}
        runner_binding={'runnerId':runner['runnerId'],'runnerName':runner['runnerName'],'runnerImage':runner['runnerImage'],'postgresId':pg['containerId'],'networkId':binding['networkId'],'networkName':runner['networkName'],'runnerIPv4':binding['runnerIPv4'],'hostUid':binding['hostUid'],'hostGid':binding['hostGid']}
        media_policy={'format':'reader-host-media-fence-policy/1','generation':gen,'runnerPolicySha256':runner_sha,'volumeName':runner['mediaVolume'],**media}
        media_observation={'format':'reader-host-media-observation/1','generation':gen,'windowGeneration':freeze['windowGeneration'],
            'volumeName':runner['mediaVolume'],'mediaPath':media['mediaPath'],'mediaDevice':media['mediaDevice'],'mediaInode':media['mediaInode'],
            'mediaMode':0o700,'sourceOperationId':''}
        network_policy={'format':'reader-host-network-fence-policy/1','generation':gen,'postgresPolicySha256':hashlib.sha256(encoded(pg_policy)).hexdigest(),'postgresIPv4':net['postgresIPv4'],'runnerIPv4':binding['runnerIPv4'],'runnerIngressInterface':net['runnerIngressInterface'],'postgresPort':5432,'bootProtectedUnits':units,'postgresUnit':net['postgresUnit'],'containerRuntimeUnit':net['containerRuntimeUnit']}
        quarantine={'version':2,'generation':gen,'services':writers['services'],'containers':writers['containers'],'pgFencePolicySha256':hashlib.sha256(encoded(pg_policy)).hexdigest(),'ownerPublicKeySha256':owner,'runnerPolicySha256':hashlib.sha256(encoded(runner_binding)).hexdigest(),'runnerServicePolicySha256':None,'productionRunnerPolicySha256':runner_sha}
        return {'pg-container.json':pg_policy,'runner-binding.json':runner_binding,'media-fence.json':media_policy,'media-observation.json':media_observation,'network-fence.json':network_policy,'quarantine.json':quarantine}
    fail('unknown stage')

def main():
    p=argparse.ArgumentParser(description=__doc__)
    p.add_argument('stage',choices=('base','fresh-pg','binding','media-fence','network-fence','postclone'))
    p.add_argument('--freeze',required=True); p.add_argument('--facts',required=True)
    p.add_argument('--runner'); p.add_argument('--source-package'); p.add_argument('--source-observation')
    p.add_argument('--fresh-pg')
    p.add_argument('--output',required=True,help='new direct child directory of workspace qa/')
    a=p.parse_args(); freeze=freeze_policy(a.freeze); facts=read_json(a.facts)
    files=candidates(a.stage,freeze,facts,a.runner,a.source_package,a.source_observation,a.fresh_pg)
    root=(ROOT/'qa').resolve(); output=Path(a.output).absolute()
    if output.parent.resolve()!=root or not NAME.fullmatch(output.name): fail('output must be a new directory directly under qa/')
    output.mkdir(mode=0o700,exist_ok=False)
    result={}
    for filename,value in files.items():
        data=encoded(value)
        with (output/filename).open('xb') as f: f.write(data)
        result[filename]=hashlib.sha256(data).hexdigest()
    print(json.dumps({'format':'reader-unsigned-policy-candidates/1','directory':str(output),'sha256':result,'authorized':False},separators=(',',':')))

if __name__=='__main__':
    try: main()
    except (ValueError,OSError,UnicodeError,json.JSONDecodeError) as error:
        print('Candidate generation refused: '+str(error),file=sys.stderr); sys.exit(1)
