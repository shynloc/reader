import {test} from 'node:test';
import assert from 'node:assert/strict';
import {publicAddress} from '../src/lib/workbench/network';

test('public feed addresses are not confused with adjacent special-use IPv4 ranges',()=>{
  for(const address of ['192.0.66.184','198.51.99.7','198.51.101.7'])assert.equal(publicAddress(address),true,address);
  for(const address of ['0.0.0.0','10.0.0.1','127.0.0.1','169.254.169.254','172.16.0.1','192.168.1.1','192.0.0.1','192.0.2.1','100.64.0.1','198.18.0.1','198.51.100.1','203.0.113.1','224.0.0.1','240.0.0.1','::1','fe80::1','fc00::1','::ffff:127.0.0.1','2001:db8::1'])assert.equal(publicAddress(address),false,address);
});
