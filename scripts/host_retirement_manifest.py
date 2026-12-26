"""Build the exact path manifest for one retired generation, without mutation."""
import hashlib,json,os,re
import host_retirement_archive as archive
import host_hba_backup as backup
import host_media_quarantine as paths
DIRS=('cutover-release','fence-lifetime','fresh-media','fresh-pg','hba-backup','maintenance-journal','manual-old-reader-recovery','media-candidates','media-fence','network-fence','pg-container-fence','pg-fence','production-runner','reader-clone-input','reader-restart-window','runner-session','source-release','window-journal-v2')
ETC=('fence-holder-approval.json','fresh-media-approval.json','fresh-media.json','fresh-pg-approval.json','fresh-pg.json','media-fence-approval.json','media-fence.json','media-observation.json','network-fence-approval.json','network-fence.json','pg-container.json','pg-import-approval.json','postclone-observe-request.json','postgres-approval.json','production-runner.json','profile-candidate-request.json','quarantine.json','reader-freeze-approval.json','reader-freeze.json','restart-window-approval.json','restart-window.json','runner-binding.json','writer-approval.json','runner-approval.json','runner-service.json','production-runner-approval.json','runner-input-review.json','media-sign-request.json','topic-observe-request.json','topic-sign-request.json','cutover-release.json','cutover-release-approval.json','source-release.json','source-release-approval.json','host-attestation-request.json','network-fence.json','clone-gate.json','clone-gate-approval.json','reconcile-observation-request.json','restart-restore-approval.json','early-recovery.json','state-provision-approval.json')
def fail():raise RuntimeError('Retirement inventory unavailable or changed.')
def encode(value):return (json.dumps(value,sort_keys=True,separators=(',',':'),ensure_ascii=True)+'\n').encode('ascii')
def collect():
 root=paths._open_root_controlled_path('/var/lib/reader-workbench');etc=paths._open_root_controlled_path('/etc/reader-workbench')
 try:
  backup._dir(root);backup._dir(etc);root_id=backup._id(os.fstat(root));etc_id=backup._id(os.fstat(etc));names=sorted(os.listdir(root));etc_names=sorted(os.listdir(etc))
  directories=[archive.directory(root,name) for name in DIRS if name in names]
  known=set(ETC);retired=[n for n in etc_names if re.fullmatch(r'retired-[a-z-]+-[a-f0-9]{64}\.json',n)]
  files=[archive.file(etc,n) for n in sorted((known&set(etc_names))|set(retired))]
  if sorted(os.listdir(root))!=names or sorted(os.listdir(etc))!=etc_names or backup._id(os.fstat(root))!=root_id or backup._id(os.fstat(etc))!=etc_id:fail()
  return {'format':'reader-retirement-manifest/1','directories':directories,'policyFiles':files}
 finally:os.close(etc);os.close(root)
