import {test} from 'node:test';
import assert from 'node:assert/strict';
import {normalizeMetricNumber,parseMetricJSONLossless} from '../src/lib/workbench/metric-import-numbers';

test('metric decimal text converts only when a safe decimal value round-trips',()=>{
  for(const [raw,value] of [['0',0],['+0',0],['00001.2500',1.25],['.5',0.5],['5.',5],['0.3',0.3],['1e-7',1e-7],['9.007199254740991e15',9007199254740991]] as const)assert.deepEqual(normalizeMetricNumber(raw),{value,preserved:false},raw);
  for(const raw of ['-0','-0.0','9007199254740992','9007199254740993','-9007199254740993','0.1234567890123456789','1e-4000','1e4000','Infinity','-Infinity','NaN'])assert.deepEqual(normalizeMetricNumber(raw),{value:raw,preserved:true},raw);
  for(const raw of ['24.6K','1,200','≈75%','未提供','not-a-number'])assert.deepEqual(normalizeMetricNumber(raw),{value:raw,preserved:false},raw);
  assert.deepEqual(normalizeMetricNumber(Infinity),{value:'Infinity',preserved:true});assert.equal(normalizeMetricNumber(Number.MAX_SAFE_INTEGER+1).preserved,true);
});

test('JSON keeps unsafe numeric token provenance distinct from original text and marker-shaped data',()=>{
  const input=String.raw`{"num":9007199254740993,"str":"9007199254740993","arr":[1,1e400,-0,0.1234567890123456789],"safe":1.25e2,"escaped":"quote \" and backslash \\ and digits 9999999999999999","__reader_preserved_number__":{"x":"keep"},"\u005f_reader_preserved_number_1__":"keep too"}`;
  const result=parseMetricJSONLossless(input),value=result.value as Record<string,any>;
  assert.equal(value.num,'9007199254740993');assert.equal(value.str,'9007199254740993');assert.equal(value.safe,125);
  assert.deepEqual(value.arr,[1,'1e400','-0','0.1234567890123456789']);
  assert.equal(value.__reader_preserved_number__.x,'keep');assert.equal(value.__reader_preserved_number_1__,'keep too');
  assert.deepEqual(result.preservedNumbers,[{path:['num'],token:'9007199254740993'},{path:['arr',1],token:'1e400'},{path:['arr',2],token:'-0'},{path:['arr',3],token:'0.1234567890123456789'}]);
  assert.equal(result.preservedNumbers.some(item=>item.path[0]==='str'),false);
});

test('JSON validation rejects malformed grammar and preserves nested token paths',()=>{
  for(const invalid of ['{"x":01}','{"x":+12}','{"x":NaN}','{"x":Infinity}','{"x":1e}','{"x":"unterminated}','[1,,2]','{"x":9007199254740993,}'])assert.throws(()=>parseMetricJSONLossless(invalid),SyntaxError,invalid);
  const input='\uFEFF'+String.raw`[{"x":"0123","nested":[{"safe":9007199254740993}]}]`;
  const result=parseMetricJSONLossless(input);assert.deepEqual(result.preservedNumbers,[{path:[0,'nested',0,'safe'],token:'9007199254740993'}]);
  assert.equal(((result.value as any[])[0]).x,'0123');
  assert.throws(()=>parseMetricJSONLossless('['.repeat(258)+'0'+']'.repeat(258)),/嵌套/);
});

test('JSON token replacement preserves quoted strings and rejects duplicate decoded keys',()=>{
  const input=String.raw`{"escapedKey\"9999999999999999":9007199254740993,"dup":"kept","numeric":"1e4000","array":[-9007199254740993,1e-4000,2e3,0.0000001]}`;
  const parsed=parseMetricJSONLossless(input),value=parsed.value as Record<string,any>;
  assert.equal(value['escapedKey"9999999999999999'],'9007199254740993');assert.equal(value.dup,'kept');assert.equal(value.numeric,'1e4000');
  assert.deepEqual(value.array,['-9007199254740993','1e-4000',2000,0.0000001]);
  assert.deepEqual(parsed.preservedNumbers,[{path:['escapedKey"9999999999999999'],token:'9007199254740993'},{path:['array',0],token:'-9007199254740993'},{path:['array',1],token:'1e-4000'}]);
  const special=parseMetricJSONLossless('{"__proto__":9007199254740993,"nested":{"constructor":9007199254740993}}');
  assert.equal(Object.hasOwn(special.value as object,'__proto__'),true);assert.equal((special.value as Record<string,any>).__proto__,'9007199254740993');assert.equal(({} as Record<string,unknown>).polluted,undefined);
  for(const invalid of [String.raw`{"dup":1,"dup":2}`,String.raw`{"nested":{"views":1,"\u0076iews":2}}`])assert.throws(()=>parseMetricJSONLossless(invalid),/重复字段/);
  assert.deepEqual(parseMetricJSONLossless('{"a":{"x":1},"b":{"x":2}}').value,{a:{x:1},b:{x:2}});
});


test('all JSON numeric tokens retain exact spelling and path without treating strings as tokens',()=>{
  const input=String.raw`{"a":1.00,"b":1e+2,"quoted":"1.00","nested":[{"\u0063":-2.500},9007199254740993,{"__reader_preserved_number__":5}]}`;
  const result=parseMetricJSONLossless(input);
  assert.deepEqual(result.value,{a:1,b:100,quoted:'1.00',nested:[{c:-2.5},'9007199254740993',{__reader_preserved_number__:5}]});
  assert.deepEqual(result.numberTokens,[{path:['a'],token:'1.00'},{path:['b'],token:'1e+2'},{path:['nested',0,'c'],token:'-2.500'},{path:['nested',1],token:'9007199254740993'},{path:['nested',2,'__reader_preserved_number__'],token:'5'}]);
  assert.deepEqual(result.preservedNumbers,[{path:['nested',1],token:'9007199254740993'}]);
});
