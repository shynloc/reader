import unittest
from unittest.mock import patch
import x_analysis as x

def metric(mid, date, followers, identity='x1', status='verified'):
    values={'followers':followers,'following':12,'posts':100}
    return {'id':mid,'revision':2,'data':{'accountId':'a','asOf':date,'origin':'platform-read',
            'timezone':'Asia/Shanghai','rawSource':{'type':'x-mcp-get-me','identity':{'id':identity}},'values':values},
            'metricInputVerification':{k:{'status':status,'accountRevision':1,'decimalText':str(v)} for k,v in values.items()}}

class SelectionTests(unittest.TestCase):
    def test_requires_valid_verified_same_identity(self):
        account={'id':'a','revision':1}
        a,b=metric('m1','2026-10-30',10),metric('m2','2026-10-31',13)
        self.assertEqual([r['id'] for r in x.select([b,a],account)],['m1','m2'])
        self.assertEqual(x.select([a,metric('m2','2026-10-31',13,status='unverified')],account),[])
        self.assertEqual(len(x.select([a,metric('m3','2026-10-31',13,identity='other')],account)),1)

class RunTests(unittest.TestCase):
    def test_stores_exact_evidence_and_computed_difference(self):
        class Fake:
            def __init__(self): self.created=[]; self.reports=[]
            def report(self,role,data,**kwargs):
                self.reports.append(data)
                return {'item':{'id':'r','revision':1}}
            def list(self,kind,limit,offset):
                objects={'accounts':[{'id':'a','revision':1,'data':{'platform':'x'}}],
                         'metrics':[metric('m1','2026-10-30',10),metric('m2','2026-10-31',13)],'analyses':[]}
                return {'items':objects[kind],'nextOffset':None}
            def create(self,kind,data,key):
                self.created.append((kind,data,key))
                return {'item':{'id':'analysis1','revision':1}}
        fake=Fake()
        class Frozen(dt.datetime):
            @classmethod
            def now(cls,tz=None): return cls(2026,10,31,9,tzinfo=tz)
        with patch.object(x.bridge,'load_config',return_value=('http://localhost','rwb_fake',20)), \
             patch.object(x.bridge,'WorkbenchClient',return_value=fake), patch.object(x,'recommend',return_value=['observe']), \
             patch.object(x.dt,'datetime',Frozen):
            self.assertEqual(x.run(),0)
        data=fake.created[0][1]
        self.assertIn('粉丝：10 → 13，差值 3',data['body'])
        self.assertEqual(data['metricIds'],['m1','m2'])
        self.assertEqual([v['revision'] for v in data['metricEvidence']['metrics']],[2,2])
        self.assertEqual(fake.reports[-1]['status'],'completed')

import datetime as dt
if __name__=='__main__': unittest.main()
