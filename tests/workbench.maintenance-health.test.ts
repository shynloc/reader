import {test} from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {projectMaintenanceReport,type MaintenanceReportRow} from '../src/lib/workbench/maintenance-health';
import {MaintenanceHealthRow} from '../src/components/workbench/MaintenanceHealthRow';

const now=Date.parse('2026-10-28T10:00:00Z'),at=(offset=0)=>new Date(now+offset).toISOString();
const row=(patch:Record<string,unknown>={}):MaintenanceReportRow=>({id:'private-fixture-run',actor_id:'registered-fixture-actor',actor_name:'Registered maintenance actor',updated_at:at(),data:{title:'Fixture maintenance report',type:'agent-run',role:'content-ops',status:'completed',observedAt:at(),...patch}});
(globalThis as unknown as {React:typeof React}).React=React;

test('maintenance evidence preserves supplied execution facts and private, bounded result references',()=>{
 const report=projectMaintenanceReport(row({message:'A source requires renewed authorisation.',lastAttemptAt:at(-600000),lastSuccessAt:at(-3600000),startedAt:at(-600000),finishedAt:at(-300000),nextRunAt:at(3600000),retryCount:2,failureStreak:0,range:'2026-10-28 / selected accounts',trigger:'scheduled job',outputSummary:'Two reviewed topics',outputs:[{kind:'topics',id:'topic-fixture',body:'NEVER_PROJECT_BODY'},{kind:'projects',id:'project-fixture'},{kind:'topics',id:'topic-fixture'},{kind:'models',id:'NEVER_PROJECT_MODEL'},{kind:'topics',id:'../bad'}],apiKey:'NEVER_PROJECT_KEY',reportedBy:'forged-id',reportedByName:'forged-name'}),now);
 assert.equal(report.status,'completed');assert.equal(report.freshness,'fresh');assert.equal(report.message,'A source requires renewed authorisation.');assert.equal(report.lastSuccessAt,at(-3600000));assert.equal(report.lastAttemptAt,at(-600000));assert.equal(report.startedAt,at(-600000));assert.equal(report.finishedAt,at(-300000));assert.equal(report.nextRunAt,at(3600000));assert.equal(report.retryCount,2);assert.equal(report.failureStreak,0);assert.equal(report.range,'2026-10-28 / selected accounts');assert.equal(report.trigger,'scheduled job');assert.equal(report.outputSummary,'Two reviewed topics');assert.equal(report.actorId,'registered-fixture-actor');assert.equal(report.actorName,'Registered maintenance actor');assert.deepEqual(report.outputs,[{kind:'topics',id:'topic-fixture'},{kind:'projects',id:'project-fixture'}]);assert.doesNotMatch(JSON.stringify(report),/NEVER_PROJECT|forged/);
});

test('completed and recently edited reports never invent a last success or observation',()=>{
 const completed=projectMaintenanceReport(row(),now);assert.equal(completed.status,'completed');assert.equal(completed.lastSuccessAt,null);assert.equal(completed.nextRunAt,null);assert.equal(completed.retryCount,null);
 const missing=projectMaintenanceReport(row({observedAt:undefined,nextRunAt:at(3600000)}),now);assert.equal(missing.status,'invalid');assert.equal(missing.observedAt,null);assert.equal(missing.recordUpdatedAt,at());assert.equal(missing.nextRunAt,null);assert.ok(missing.invalidFields.includes('observedAt'));
});

test('stale, historical and paused reports retain observed plans as history but not actionable next runs',()=>{
 for(const patch of [{observedAt:at(-901000)},{captureMode:'historical'},{hermesHealth:{captureMode:'historical'}},{captureMode:'live',hermesHealth:{captureMode:'historical'}},{status:'paused'},{status:'disabled'},{state:'paused'},{enabled:false}]){
  const report=projectMaintenanceReport(row({...patch,nextRunAt:at(3600000),lastSuccessAt:at(-3600000)}),now);assert.equal(report.nextRunAt,null);assert.equal(report.observedNextRunAt,at(3600000));assert.equal(report.lastSuccessAt,at(-3600000));assert.ok(['stale','paused'].includes(report.status));
 }
 assert.match(projectMaintenanceReport(row({captureMode:'historical'}),now).reason,/历史/);
});

test('explicit failure, retry, waiting and no-new-content states stay distinct from current normal operation',()=>{
 for(const [status,expected]of [['failed','failed'],['error','failed'],['blocked','failed'],['waiting','waiting'],['queued','queued'],['no_new_content','no_new_content'],['idle','idle'],['running','running'],['unrecognised','unknown']])assert.equal(projectMaintenanceReport(row({status}),now).status,expected);
 const blocked=projectMaintenanceReport(row({status:'blocked',reasonCode:'authentication_required',message:'Renew connection for this account',failureStreak:3,retryCount:2}),now);assert.equal(blocked.reasonCode,'authentication_required');assert.match(blocked.reason,/授权/);assert.equal(blocked.retryCount,2);assert.equal(projectMaintenanceReport(row({failureStreak:2}),now).status,'failed');
 assert.equal(projectMaintenanceReport(row({status:'failed',state:'running',failureStreak:2}),now).status,'running');assert.equal(projectMaintenanceReport(row({status:'blocked',state:'scheduled'}),now).status,'failed');
});

test('an overdue plan remains the actual past time and an absent plan is never guessed',()=>{
 const overdue=projectMaintenanceReport(row({status:'scheduled',nextRunAt:at(-60000)}),now);assert.equal(overdue.status,'overdue');assert.equal(overdue.nextRunAt,at(-60000));assert.match(overdue.reason,/已过去/);
 const absent=projectMaintenanceReport(row({status:'scheduled'}),now);assert.equal(absent.status,'scheduled');assert.equal(absent.nextRunAt,null);
 const separate=projectMaintenanceReport(row({status:'completed',state:'scheduled',nextRunAt:at(-60000)}),now);assert.equal(separate.status,'overdue');assert.equal(separate.reportedStatus,'completed');assert.equal(separate.state,'scheduled');
});

test('malformed or contradictory optional execution fields invalidate the report and suppress the plan',()=>{
 for(const patch of [{observedAt:at(301000)},{observedAt:'2026-10-28'},{lastSuccessAt:'yesterday'},{lastSuccessAt:at(301000)},{startedAt:at(-1000),finishedAt:at(-2000)},{retryCount:-1},{failureStreak:'2'},{maxAgeSeconds:1},{captureMode:'unrecognised'},{nextRunAt:'tomorrow'}]){
  const report=projectMaintenanceReport(row({nextRunAt:at(3600000),...patch}),now);assert.equal(report.status,'invalid',JSON.stringify(patch));assert.equal(report.nextRunAt,null);assert.ok(report.invalidFields.length>0);
 }
 assert.equal(projectMaintenanceReport(row({observedAt:at(86400000),lastSuccessAt:at(86400000)}),now).lastSuccessAt,null);
});

test('only bounded summary strings and known outputs enter the health projection',()=>{
 const report=projectMaintenanceReport(row({message:'x'.repeat(4000)+'\u0000',range:{private:'not a summary'},trigger:['not a trigger'],outputSummary:'o'.repeat(3000),outputs:Array.from({length:25},(_,index)=>({kind:'topics',id:'topic-'+index,private:'not projected'})),prompt:'NEVER_PROJECT_PROMPT',rawError:'NEVER_PROJECT_ERROR'}),now);
 assert.equal(report.message.length,3000);assert.equal(report.range,'');assert.equal(report.trigger,'');assert.equal(report.outputSummary.length,2000);assert.equal(report.outputs.length,20);assert.doesNotMatch(JSON.stringify(report),/NEVER_PROJECT|not projected/);
});

test('maintenance card exposes actionable evidence and result navigation without treating arbitrary text as markup',()=>{
 const report=projectMaintenanceReport(row({status:'blocked',reasonCode:'source_unavailable',message:'<script>PRIVATE_DETAIL</script>',lastSuccessAt:at(-3600000),startedAt:at(-600000),finishedAt:at(-300000),range:'Fixture account coverage',trigger:'scheduled job',retryCount:2,outputSummary:'One retained draft',outputs:[{kind:'projects',id:'project-fixture'}]}),now);
 const html=renderToStaticMarkup(React.createElement(MaintenanceHealthRow,{role:{id:'content-ops',name:'内容运营维护',status:report.status,report},navigate:()=>{}}));
 assert.match(html,/最近成功/);assert.match(html,/下次运行/);assert.match(html,/数据来源不可用/);assert.match(html,/Fixture account coverage/);assert.match(html,/scheduled job/);assert.match(html,/One retained draft/);assert.match(html,/查看创作项目 1/);assert.match(html,/核对 Agent 接入/);assert.match(html,/&lt;script&gt;PRIVATE_DETAIL&lt;\/script&gt;/);assert.doesNotMatch(html,/<script>/);
});

test('maintenance card visibly distinguishes no connection and a historical observation',()=>{
 const empty=renderToStaticMarkup(React.createElement(MaintenanceHealthRow,{role:{id:'content-ops',name:'内容运营维护',status:'not_connected',report:null},navigate:()=>{}}));assert.match(empty,/尚未收到维护者的实际运行报告/);assert.match(empty,/待接入/);assert.doesNotMatch(empty,/最近成功/);
 const report=projectMaintenanceReport(row({captureMode:'historical',nextRunAt:at(3600000)}),now),html=renderToStaticMarkup(React.createElement(MaintenanceHealthRow,{role:{id:'content-ops',name:'内容运营维护',status:report.status,report},navigate:()=>{}}));assert.match(html,/历史记录/);assert.match(html,/上报已过期/);assert.match(html,/当前不作为有效执行计划/);assert.match(html,/编辑时间不作为成功或心跳证据/);
});
