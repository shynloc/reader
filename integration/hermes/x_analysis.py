#!/usr/bin/env python3
"""Analyze verified X profile observations without publishing or model tools."""
import contextlib
import datetime as dt
import fcntl
import hashlib
import json
import os
import re
import sys
import uuid
from pathlib import Path
from zoneinfo import ZoneInfo

sys.path.insert(0, '/root/.local/share/reader-workbench/hermes-unified-20261031')
import client as bridge

CONFIG = '/root/.config/reader-workbench/production.json'
LOCK = '/root/.config/reader-workbench/x-analysis.lock'
FIELDS = ('followers', 'following', 'posts')
SUGGESTIONS = {
    'observe': '继续按相同口径积累账号快照，观察变化是否持续。',
    'review_content': '结合实际发布记录，人工复盘近期内容主题与表达方式；现有数据不能证明因果。',
    'collect_post_metrics': '补充单帖曝光、互动和发布时间后，再比较内容表现。',
    'review_cadence': '结合发布记录人工检查更新节奏，避免仅凭累计帖数推断原因。',
    'check_audience': '通过其他可靠渠道了解受众，当前账号资料不含受众画像。',
}

def stamp():
    return dt.datetime.now(dt.timezone.utc).isoformat(timespec='seconds')

class AlreadyAnalyzed(Exception):
    pass

def all_items(client, kind):
    result, offset = [], 0
    while True:
        page = client.list(kind, limit=500, offset=offset)
        result.extend(page['items'])
        next_offset = page.get('nextOffset')
        if next_offset is None:
            return result
        if not isinstance(next_offset, int) or next_offset <= offset or next_offset > 10000:
            raise RuntimeError('incomplete_scan')
        offset = next_offset

def select(metrics, account):
    result = []
    for row in metrics:
        d = row.get('data') or {}
        raw = d.get('rawSource') or {}
        proof = row.get('metricInputVerification') or {}
        values = d.get('values') or {}
        identity = raw.get('identity') or {}
        if d.get('accountId') != account['id'] or d.get('origin') != 'platform-read' or raw.get('type') != 'x-mcp-get-me':
            continue
        if not isinstance(identity, dict) or not isinstance(identity.get('id'), str) or not identity['id']:
            continue
        if not isinstance(d.get('asOf'), str) or not re.fullmatch(r'\d{4}-\d{2}-\d{2}', d['asOf']):
            continue
        try:
            dt.date.fromisoformat(d['asOf'])
        except ValueError:
            continue
        if any(not isinstance(values.get(k), int) or isinstance(values[k], bool) or values[k] < 0
               or not isinstance(proof.get(k), dict) or proof[k].get('status') != 'verified'
               or proof[k].get('accountRevision') != account['revision']
               or proof[k].get('decimalText') != str(values[k]) for k in FIELDS):
            continue
        result.append(row)
    result.sort(key=lambda r: (r['data']['asOf'], r['data'].get('observedAt', ''), r['id']))
    if len(result) < 2:
        return []
    last = result[-1]
    return [r for r in result if r['data']['rawSource']['identity']['id'] == last['data']['rawSource']['identity']['id']
            and r['data'].get('timezone') == last['data'].get('timezone')
            and r['data']['asOf'] <= last['data']['asOf']][-30:]

def recommend(first, last):
    sys.path.insert(0, '/root/.hermes/hermes-agent')
    from hermes_cli.config import load_config_readonly
    from hermes_cli.runtime_provider import resolve_runtime_provider
    from openai import OpenAI
    cfg = load_config_readonly().get('model') or {}
    model = cfg if isinstance(cfg, str) else cfg.get('default') or cfg.get('model') or cfg.get('name')
    if not model:
        raise RuntimeError('model_not_configured')
    runtime = resolve_runtime_provider(requested=None if isinstance(cfg, str) else cfg.get('provider'), target_model=model)
    if runtime.get('api_mode') != 'chat_completions':
        raise RuntimeError('unsupported_model_api')
    instruction = ('Select 1 to 3 useful IDs from the following fixed recommendations. '
                   'Return only JSON {"ids":[...]}; do not invent extra IDs. '
                   'No other facts, causal claims, publishing, or tools. Options: '+json.dumps(SUGGESTIONS, ensure_ascii=False))
    inp = {'first_date': first['data']['asOf'], 'last_date': last['data']['asOf'],
           'differences': {k:last['data']['values'][k]-first['data']['values'][k] for k in FIELDS}}
    with open(os.devnull, 'w') as null, contextlib.redirect_stdout(null), contextlib.redirect_stderr(null):
        response = OpenAI(api_key=runtime.get('api_key'), base_url=runtime.get('base_url'), timeout=90, max_retries=0).chat.completions.create(
            model=model, messages=[{'role':'system','content':instruction}, {'role':'user','content':json.dumps(inp)}], max_tokens=1200)
    raw = response.choices[0].message.content.strip()
    raw = re.sub(r'^```(?:json)?\s*|\s*```$', '', raw, flags=re.I)
    obj = json.loads(raw)
    ids = obj.get('ids') if isinstance(obj, dict) and set(obj) == {'ids'} else None
    if not isinstance(ids, list) or not 1 <= len(ids) <= 3 or any(not isinstance(x, str) or x not in SUGGESTIONS for x in ids) or len(set(ids)) != len(ids):
        raise RuntimeError('model_invalid_response')
    return ids

def run():
    base, token, timeout = bridge.load_config(CONFIG)
    client = bridge.WorkbenchClient(base, token, timeout)
    run_id, started = uuid.uuid4().hex, stamp()
    report = client.report('x-ops', {'title':'X 账号定期分析', 'status':'running', 'captureMode':'live',
        'observedAt':started, 'startedAt':started, 'message':'检查同源账号快照。', 'trigger':'hermes-x-analysis:'+run_id}, key='x-analysis:'+run_id)['item']
    status, message, outputs = 'failed', 'X 账号分析未完成。', []
    try:
        accounts = all_items(client, 'accounts')
        metrics = all_items(client, 'metrics')
        candidates = [a for a in accounts if (a.get('data') or {}).get('platform') == 'x']
        if len(candidates) != 1:
            raise RuntimeError('x_account_not_unique')
        account = candidates[0]
        rows = select(metrics, account)
        if len(rows) < 2 or rows[0]['data']['asOf'] == rows[-1]['data']['asOf']:
            status, message = 'no_new_content', '同一 X 账号的已核对自动快照不足两个不同日期；继续积累，暂不计算增长或生成分析。'
        else:
            first, last = rows[0], rows[-1]
            today = dt.datetime.now(ZoneInfo(last['data']['timezone'])).date()
            age = (today-dt.date.fromisoformat(last['data']['asOf'])).days
            if age < 0 or age > 2:
                raise RuntimeError('latest_observation_stale')
            target = [(first['id'], first['revision']), (last['id'], last['revision'])]
            for old in all_items(client, 'analyses'):
                d = old.get('data') or {}
                evidence = d.get('metricEvidence') or {}
                prior = [(m.get('id'), m.get('revision')) for m in evidence.get('metrics', []) if isinstance(m, dict)]
                if d.get('origin') == 'hermes-x-profile' and d.get('accountId') == account['id'] and prior == target:
                    raise AlreadyAnalyzed()
            ids = recommend(first, last)
            labels = {'followers':'粉丝','following':'关注','posts':'累计帖数'}
            lines = ['数据范围：X MCP 账号资料，'+first['data']['asOf']+' 至 '+last['data']['asOf']+'。']
            for field in FIELDS:
                a, b = first['data']['values'][field], last['data']['values'][field]
                lines.append(labels[field]+'：'+str(a)+' → '+str(b)+'，差值 '+str(b-a)+'。')
            lines += ['这些是两个观测点的差值，不代表逐帖归因；账号关注、取消关注和删帖均可能影响累计数。',
                      '当前资料不含单帖曝光、互动、内容表现或受众画像，不能推断表现原因。', '建议（待人工判断）：']
            lines += ['- '+SUGGESTIONS[x] for x in ids]
            snapshots = []
            for row in (first, last):
                data = dict(row['data'])
                data['inputPrecisionSnapshot'] = row.get('metricInputVerification')
                snapshots.append({'id':row['id'], 'revision':row['revision'], 'data':data})
            identity = ':'.join(r['id']+':'+str(r['revision']) for r in (first,last))
            key = 'hermes-x-analysis:'+hashlib.sha256(identity.encode()).hexdigest()
            data = {'title':'X 账号数据观察 · '+last['data']['asOf'], 'accountId':account['id'], 'body':'\n'.join(lines),
                    'sourceDate':last['data']['asOf'], 'origin':'hermes-x-profile', 'metricIds':[first['id'],last['id']],
                    'metricEvidence':{'version':1, 'basis':'analysis-input', 'modelContextTruncated':True,
                                      'modelContextInputCount':2, 'modelContextIncludedCount':0,
                                      'modelInputBasis':'模型只接收日期与程序计算的差值，用于选择固定建议；未接收完整快照。', 'metrics':snapshots}}
            saved = client.create('analyses', data, key)['item']
            outputs = [{'kind':'analyses','id':saved['id'],'revision':saved['revision']}]
            status, message = 'completed', '已依据两个同源账号快照保存分析，未推断内容归因。'
    except AlreadyAnalyzed:
        status, message = 'no_new_content', '所选快照已有自动分析，本轮不重复创建。'
    except Exception as error:
        message = 'X 账号分析受阻：'+(error.code if isinstance(error, bridge.BridgeError) else type(error).__name__)
    finished = stamp()
    final = {'title':'X 账号定期分析', 'status':status, 'captureMode':'live', 'observedAt':finished,
             'startedAt':started, 'finishedAt':finished, 'message':message, 'outputs':outputs}
    if status in ('completed','no_new_content'):
        final['lastSuccessAt'] = finished
    client.report('x-ops', final, record_id=report['id'], revision=report['revision'])
    print(json.dumps({'status':status,'created':len(outputs)},separators=(',',':')))
    return 0 if status in ('completed','no_new_content') else 1

def main():
    fd = os.open(LOCK, os.O_RDWR|os.O_CREAT|os.O_CLOEXEC|os.O_NOFOLLOW, 0o600)
    try:
        fcntl.flock(fd, fcntl.LOCK_EX|fcntl.LOCK_NB)
        return run()
    finally:
        os.close(fd)

if __name__ == '__main__':
    try:
        sys.exit(main())
    except Exception as error:
        print(json.dumps({'status':'failed','reason':type(error).__name__},separators=(',',':')))
        sys.exit(1)
