import {test} from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {ReadingPage,TopicsPage} from '../src/components/workbench/ReadingTopics';
import {Dashboard} from '../src/components/workbench/Dashboard';
import type {WBRecord} from '../src/components/workbench/api';
(globalThis as unknown as {React:typeof React}).React=React;

const record=(id:string,kind:string,data:Record<string,unknown>):WBRecord=>({id,kind,data,revision:1,createdAt:'2026-01-01T00:00:00Z',updatedAt:'2026-01-01T00:00:00Z'});
test('reading, topic and dashboard views label incomplete ranges and offer continuation',()=>{
  const partial={loaded:20000,total:20001,hasMore:true,changed:false,cursor:'r0019999'},store={articles:[record('a','articles',{title:'素材'}),record('b','articles',{title:'未关联素材'})],topics:[record('t','topics',{title:'选题',status:'pending',articleIds:['a']})],projects:[],accounts:[],sources:[],metrics:[],tasks:[]},coverage={articles:partial,topics:partial,projects:partial,accounts:partial,metrics:partial,tasks:partial},props={store,coverage,refresh:async()=>{},notify:()=>{},navigate:()=>{},loadMore:async()=>{}};
  const reading=renderToStaticMarkup(React.createElement(ReadingPage,props));assert.match(reading,/已载入素材/);assert.match(reading,/继续载入更多素材/);assert.match(reading,/先载入全部选题/);
  const topics=renderToStaticMarkup(React.createElement(TopicsPage,props));assert.match(topics,/已载入范围内的选题/);assert.match(topics,/继续载入更多选题/);assert.match(topics,/先载入创作项目/);assert.match(topics,/已载入 1 \/ 1 条关联素材/);
  const dashboard=renderToStaticMarkup(React.createElement(Dashboard,{...props,counts:{articles:20001},health:null,serviceError:''}));assert.match(dashboard,/待筛选选题（已载入）/);assert.match(dashboard,/已载入范围的最近收录/);assert.match(dashboard,/已载入范围的账号快照与变化/);
});
