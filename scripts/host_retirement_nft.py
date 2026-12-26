"""Reject any kernel table beyond the three reviewed old-clone rules."""
import json
def verify(raw,policy):
 def fail():raise ValueError('Unexpected old clone firewall table')
 def unique(pairs):
  result={}
  for k,v in pairs:
   if k in result:fail()
   result[k]=v
  return result
 try:data=json.loads(raw,object_pairs_hook=unique)
 except Exception:fail()
 if type(data) is not dict or set(data)!={'nftables'} or type(data['nftables']) is not list or len(data['nftables'])!=7:fail()
 items=data['nftables'];name='reader_wb_pg_quarantine'
 if type(items[0]) is not dict or set(items[0])!={'metainfo'} or type(items[0]['metainfo']) is not dict:fail()
 def obj(entry,key,expected):
  if type(entry) is not dict or set(entry)!={key} or type(entry[key]) is not dict:fail()
  value=dict(entry[key]);handle=value.pop('handle',None)
  if type(handle) is not int or handle<1 or value!=expected:fail()
 obj(items[1],'table',{'family':'inet','name':name})
 for index,chain,hook in ((2,'forward_guard','forward'),(3,'output_guard','output')):
  obj(items[index],'chain',{'family':'inet','table':name,'name':chain,'type':'filter','hook':hook,'prio':-200,'policy':'accept'})
 def match(left,right):return {'match':{'op':'==','left':left,'right':right}}
 dst=match({'payload':{'protocol':'ip','field':'daddr'}},policy['postgresIPv4'])
 port=match({'payload':{'protocol':'tcp','field':'dport'}},5432)
 interface=match({'meta':{'key':'iifname'}},policy['runnerIngressInterface'])
 src=match({'payload':{'protocol':'ip','field':'saddr'}},policy['runnerIPv4'])
 def rule(chain,expr):return {'family':'inet','table':name,'chain':chain,'expr':expr}
 obj(items[4],'rule',rule('forward_guard',[dst,port,interface,src,{'accept':None}]))
 obj(items[5],'rule',rule('forward_guard',[dst,port,{'drop':None}]))
 obj(items[6],'rule',rule('output_guard',[dst,port,{'drop':None}]))
