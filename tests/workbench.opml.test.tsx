import {test} from 'node:test';
import assert from 'node:assert/strict';
import {JSDOM} from 'jsdom';
import {parseOpml,serializeOpml,normalizedFeedUrl,sourceToOpmlFeed} from '../src/lib/workbench/opml';
const dom=new JSDOM('');const Parser=dom.window.DOMParser as unknown as typeof DOMParser;
const xml=(body:string)=>`<?xml version="1.0"?><opml version="2.0"><body>${body}</body></opml>`;
test('imports nested groups, escaped names and invalid addresses for review',()=>{
 const result=parseOpml(xml('<outline text="AI &amp; 科技"><outline text="Tools"><outline text="A &amp; B" xmlUrl="https://example.com/feed?a=1&amp;b=2"/><outline text="Bad" xmlUrl="javascript:alert(1)"/><outline text="Empty" xmlUrl=""/><outline text="Missing" type="rss"/></outline></outline>'),Parser);
 assert.equal(result.length,4);assert.deepEqual(result[0],{index:1,name:'A & B',url:'https://example.com/feed?a=1&b=2',readingTopic:'AI & 科技 / Tools'});assert.ok(result[1].error);assert.ok(result[2].error);assert.ok(result[3].error);
 assert.equal(normalizedFeedUrl('https://u:p@example.com/feed'),null);assert.equal(normalizedFeedUrl('HTTP://EXAMPLE.COM:80'), 'http://example.com/');
});
test('refuses entities, malformed or excessively large XML and bounded feeds',()=>{
 assert.throws(()=>parseOpml('<!DOCTYPE opml [<!ENTITY x SYSTEM "file:///etc/passwd">]><opml><body/></opml>',Parser),/DTD/);
 assert.throws(()=>parseOpml('<opml><body><outline></body></opml>',Parser),/格式/);
 assert.throws(()=>parseOpml(xml('x'.repeat(1024*1024)),Parser),/1 MB/);
 assert.throws(()=>parseOpml(xml('<outline xmlUrl="https://a.test/"/>'.repeat(501)),Parser),/500/);
 assert.throws(()=>parseOpml(xml('<outline text="x">'.repeat(21)+'<outline xmlUrl="https://a.test"/>'+'</outline>'.repeat(21)),Parser),/层级/);
});
test('export escapes XML and roundtrips actual names, topics and URL query',()=>{
 const feeds=[{name:'A & "B"',url:'https://example.com/f?a=1&b=2',readingTopic:'AI <tools>'},{name:'Plain',url:'https://example.org/',readingTopic:''}];const exported=serializeOpml(feeds);const parsed=parseOpml(exported,Parser);assert.deepEqual(parsed.map(({name,url,readingTopic})=>({name,url,readingTopic})),feeds);
 assert.throws(()=>serializeOpml([{name:'bad',url:'javascript:foo',readingTopic:''}]),/无效/);assert.throws(()=>serializeOpml([{name:'bad\0',url:'https://a.test/',readingTopic:''}]),/字符/);
 const old=sourceToOpmlFeed({name:'旧订阅',url:'https://old.test/',topic:'旧分类'});assert.equal(parseOpml(serializeOpml([old]),Parser)[0].readingTopic,'旧分类');assert.throws(()=>serializeOpml([{name:'\ud800',url:'https://a.test/',readingTopic:''}]),/字符/);
 const spaced={name:' first\nsecond\t ',url:'https://example.test/',readingTopic:' topic\tpart\r '};assert.deepEqual((( {name,url,readingTopic})=>({name,url,readingTopic}))(parseOpml(serializeOpml([spaced]),Parser)[0]),spaced);
 const spaceOnly={name:'Feed',url:'https://space.test/',readingTopic:'   '};assert.equal(parseOpml(serializeOpml([spaceOnly]),Parser)[0].readingTopic,'   ');
 const make=(count:number)=>Array.from({length:count},(_,i)=>({name:'汉'.repeat(300),url:'https://size.test/'+String(i)+'a'.repeat(980),readingTopic:''}));
 const valid=serializeOpml(make(300));assert.ok(new TextEncoder().encode(valid).length<1024*1024);assert.equal(parseOpml(valid,Parser).length,300);assert.throws(()=>serializeOpml(make(400)),/超过 1 MB/);
});
