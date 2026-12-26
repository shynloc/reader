import copy,json,sys,unittest
sys.path.insert(0,'scripts')
from host_retirement_nft import verify
class FirewallEvidenceTest(unittest.TestCase):
 def test_exact_rules_and_unrelated_rule_refused(self):
  p={'postgresIPv4':'172.30.241.2','runnerIPv4':'172.30.241.200','runnerIngressInterface':'br-f92ee91af0ce'};n='reader_wb_pg_quarantine'
  def m(left,right):return {'match':{'op':'==','left':left,'right':right}}
  dst=m({'payload':{'protocol':'ip','field':'daddr'}},p['postgresIPv4']);port=m({'payload':{'protocol':'tcp','field':'dport'}},5432);interface=m({'meta':{'key':'iifname'}},p['runnerIngressInterface']);src=m({'payload':{'protocol':'ip','field':'saddr'}},p['runnerIPv4'])
  def chain(name,hook,i):return {'chain':{'family':'inet','table':n,'name':name,'handle':i,'type':'filter','hook':hook,'prio':-200,'policy':'accept'}}
  def rule(name,expr,i):return {'rule':{'family':'inet','table':n,'chain':name,'handle':i,'expr':expr}}
  rows=[{'metainfo':{'json_schema_version':1}},{'table':{'family':'inet','name':n,'handle':10}},chain('forward_guard','forward',1),chain('output_guard','output',2),rule('forward_guard',[dst,port,interface,src,{'accept':None}],3),rule('forward_guard',[dst,port,{'drop':None}],4),rule('output_guard',[dst,port,{'drop':None}],5)]
  verify(json.dumps({'nftables':rows}),p)
  changed=copy.deepcopy(rows);changed[6]['rule']['expr'][0]['match']['right']='172.26.0.2'
  with self.assertRaises(ValueError):verify(json.dumps({'nftables':changed}),p)
  with self.assertRaises(ValueError):verify(json.dumps({'nftables':rows+[rows[6]]}),p)
if __name__=='__main__':unittest.main()
