import test from 'node:test';
import assert from 'node:assert/strict';
import {identifyPrivateAsset,wechatAmbiguousMedia,wechatPrivateMedia} from '../src/lib/wechat-media-reference';

test('private media references use deterministic sorting and cannot hide behind URL encoding or origin drift',()=>{
  const id='asset-12345678-1234-4123-8123-123456789abc',origin='https://reader.example.test',encoded=`${origin}/api/workbench/assets/%61sset-12345678-1234-4123-8123-123456789abc`;
  assert.equal(identifyPrivateAsset(encoded,origin),id);
  assert.equal(identifyPrivateAsset(`/api/workbench/assets/%61sset-12345678-1234-4123-8123-123456789abc?x=1`,origin),id);
  const html=`<img src="${encoded}"><img src="/api/workbench/assets/${id}">`,input={platform:'wechat',cover:id};
  const refs=wechatPrivateMedia(input,html,origin);assert.equal(refs.length,3);assert.deepEqual(refs.map(ref=>ref.kind),['content','content','thumb']);
  assert.equal(wechatAmbiguousMedia(input,html,origin).length,0);
  assert.equal(wechatAmbiguousMedia(input,html,'https://other.example.test').length,1);
  for(const path of [`/api/workbench/assets/%ZZ`,`/api%2Fworkbench/assets/${id}`,`${origin}/api/workbench/assets/${id}`]){
    const markup=`<img src="${path}">`;assert.equal(wechatAmbiguousMedia({platform:'wechat'},markup).length,1);
  }
});
