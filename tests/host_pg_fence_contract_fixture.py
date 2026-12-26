"""Run against an explicitly isolated Linux directory, never a real journal."""
import sys,os,tempfile,types,hashlib,json,stat,base64,traceback

sys.path.insert(0,'/usr/local/lib/reader-workbench')
fixture=types.ModuleType('isolated_pg_fence')
exec(base64.b64decode(SOURCE),fixture.__dict__)  # SOURCE is supplied by the test driver.
base=tempfile.mkdtemp(prefix='reader-pg-contract-',dir='/var/lib/reader-workbench')
hba=base+'/pg_hba.conf'
result={'format':'reader-pg-fence-contract-fixture/1'}
try:
    original=b'local all all trust\n'
    with open(hba,'xb') as f: f.write(original)
    os.chmod(hba,0o600)
    hsha=hashlib.sha256(original).hexdigest();binding=b'fixture-binding';bsha=hashlib.sha256(binding).hexdigest()
    gen='1'*64;ph='2'*64;wh='3'*64;pid=os.getpid()
    policy={'generation':gen,'containerId':'4'*64,'runnerIPv4':'10.5.0.2','serverPid':pid,
            'hbaUid':os.getuid(),'hbaGid':os.getgid(),'hbaMode':0o600,'databaseOid':'16384',
            'systemIdentifier':'123','hbaSha256':hsha}
    wp={'runnerPolicySha256':bsha,'ownerPublicKeySha256':'5'*64}
    oldstamp=fixture.snapshot._stamp
    fixture.snapshot=types.SimpleNamespace(_policy=lambda:(policy,ph,wh),
        inspect_reviewed_container_hba=lambda:{'policySha256':ph,'writerPolicySha256':wh,'hbaSha256':hsha},
        _container=lambda p:base,_stamp=oldstamp)
    fixture.writer=types.SimpleNamespace(_policy=lambda:(wp,wh),_unique=lambda pairs:dict(pairs))
    calls=[]
    fixture.approval=types.SimpleNamespace(_read_file=lambda *args:binding,consume_host_approval=lambda *args:calls.append(args))
    fixture.docker=types.SimpleNamespace(_policy=lambda x:{'postgresId':policy['containerId'],'runnerIPv4':policy['runnerIPv4'],'runnerId':'6'*64},_exec=lambda args:'false')
    fixture.json=types.SimpleNamespace(loads=lambda x,**k:False if x=='false' else {})
    fixture.backup=types.SimpleNamespace(_mount=lambda *args:1)
    fixture.peer=types.SimpleNamespace(_host_namespace=lambda:None)
    fixture._alive=lambda *args:None
    class OsProxy:
        def __getattr__(self,k): return getattr(os,k)
        def stat(self,path,*args,**kwargs):
            if isinstance(path,str) and path.startswith('/proc/') and path.endswith('/root/var/lib/postgresql/data/pg_hba.conf'): path=hba
            return os.stat(path,*args,**kwargs)
    fixture.os=OsProxy();records=[]
    class Journal:
        def put(self,n,x): records.append(n)
        def json(self,n,x): records.append(n)
        def close(self): pass
    fixture._Journal=Journal
    def sql(p,q):
        if q.startswith('SELECT current_database()'): return 'reader|reader|16384|123|160014|/var/lib/postgresql/data/pg_hba.conf|t|0|1'
        if q=='SELECT pg_catalog.pg_reload_conf()': return 't'
        if q.startswith('SELECT extract(epoch'): return '2'
        if q.startswith('SELECT pid FROM'): return ''
        return '0'
    fixture._psql=sql
    reply=fixture.install_reviewed_container_postgres_quarantine()
    assert reply['ownerApprovalVerified'] is True and reply['hbaInstalled'] is True
    assert reply['reloadAcknowledged'] is True and reply['sessionsDrained'] is True
    assert len(calls)==1 and 'drained.json' in records
    with open(hba,'rb') as f: replaced=f.read().startswith(b'# reader-maintenance-container/1')
    assert replaced
    result.update({'actualInstallerReturnedExpectedContract':True,'isolatedHbaReplaced':True,'approvalCalledOnce':True})
except Exception as e:
    frames=traceback.extract_tb(e.__traceback__)
    result['error']={'type':type(e).__name__,'frames':[{'function':x.name,'line':x.lineno} for x in frames[-4:]]}
finally:
    for name in os.listdir(base):
        target=base+'/'+name
        if not os.path.isfile(target) or os.path.islink(target): raise RuntimeError('fixture cleanup refused')
        os.unlink(target)
    os.rmdir(base);result['cleaned']=True
print(json.dumps(result))
if 'error' in result: sys.exit(1)
