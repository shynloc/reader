import {test} from 'node:test';
import assert from 'node:assert/strict';
import {possibleInstants,zonedInputToUTC,zonedInput} from '../src/lib/workbench/zoned-time';
test('account scheduling uses its zone and preserves cross-day and fractional offsets',()=>{
 assert.equal(zonedInputToUTC('2026-10-29T00:20','Asia/Shanghai'),'2026-10-28T16:20:00.000Z');
 assert.equal(zonedInputToUTC('2026-10-29T00:20','Asia/Kathmandu'),'2026-10-28T18:35:00.000Z');
 assert.equal(zonedInput('2026-10-28T16:20:00Z','Asia/Shanghai'),'2026-10-29T00:20');
});
test('DST gaps reject and folds require explicit earlier/later choice',()=>{
 assert.deepEqual(possibleInstants('2027-03-14T02:30','America/New_York'),[]);
 assert.throws(()=>zonedInputToUTC('2027-03-14T02:30','America/New_York'),/不存在/);
 assert.deepEqual(possibleInstants('2026-11-01T01:30','America/New_York'),['2026-11-01T05:30:00.000Z','2026-11-01T06:30:00.000Z']);
 assert.throws(()=>zonedInputToUTC('2026-11-01T01:30','America/New_York'),/两次/);
 assert.equal(zonedInputToUTC('2026-11-01T01:30','America/New_York','later'),'2026-11-01T06:30:00.000Z');
 assert.equal(possibleInstants('2027-04-04T01:45','Australia/Lord_Howe').length,2);
});
test('invalid dates, nonexistent calendar dates and unknown zones do not normalize silently',()=>{
 for(const local of ['2026-02-30T12:00','2026-13-01T00:00','2026-01-01T24:00','2026-01-01T12:99','2026-1-1'])assert.throws(()=>possibleInstants(local,'UTC'));
 assert.throws(()=>possibleInstants('2026-10-29T12:00','invalid/zone'));
});
