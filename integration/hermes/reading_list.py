#!/usr/bin/env python3
"""Manual, read-only, deterministic reading list; not an Agent recommendation."""
from __future__ import annotations

import datetime as dt
import json
import os
from pathlib import Path
import re
import secrets
import stat
import sys
import urllib.parse
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

import client as bridge
import workflow_context as workflow

PLAN = {"format": "hermes-reading-list-plan/1", "configurationLoaded": False,
        "networkUsed": False, "businessWrites": 0, "modelCalls": 0,
        "requires": ["explicit config", "topic", "Shanghai business date", "private output path"]}
RISKY_QUERY = re.compile(r"token|secret|passw|api.?key|signature|credential|authorization|session", re.I)


def topic_value(value):
    if not isinstance(value, str) or not value.strip() or len(value) > 100 or any(ord(ch) < 32 or 0xD800 <= ord(ch) <= 0xDFFF for ch in value):
        bridge.fail('invalid_topic')
    return value.strip()


def source_url(value):
    if not isinstance(value, str) or not value or len(value) > 2000 or any(ord(ch) <= 32 or ord(ch) == 127 for ch in value) or '\\' in value:
        return None
    try:
        url = urllib.parse.urlsplit(value)
        if url.scheme not in ('http', 'https') or not url.hostname or url.username or url.password:
            return None
        if url.port is not None and not 1 <= url.port <= 65535:
            return None
        if any(RISKY_QUERY.search(key) for key, _ in urllib.parse.parse_qsl(url.query, keep_blank_values=True)) or RISKY_QUERY.search(urllib.parse.unquote(url.fragment)):
            return None
        return value
    except (ValueError, UnicodeError):
        return None


def local_date(data):
    """Choose one explicit date basis; never reinterpret an invalid preferred date."""
    for field in ('sourceDate', 'digestDate'):
        value = data.get(field)
        if value not in (None, ''):
            try:
                return bridge.business_date(value), field
            except bridge.BridgeError:
                return None, field
    for field in ('publishedAt', 'collectedAt'):
        value = data.get(field)
        if value not in (None, ''):
            try:
                bridge.timestamp(value)
                parsed = dt.datetime.fromisoformat(value.replace('Z', '+00:00'))
                try:
                    zone = ZoneInfo('Asia/Shanghai')
                except (ZoneInfoNotFoundError, ValueError):
                    bridge.fail('shanghai_timezone_unavailable')
                return parsed.astimezone(zone).date().isoformat(), field
            except bridge.BridgeError as error:
                if error.code == 'shanghai_timezone_unavailable':
                    raise
                return None, field
            except (ValueError, OverflowError):
                return None, field
    return None, None


def make_list(client, date, topic, maximum=100):
    date, topic = bridge.business_date(date), topic_value(topic)
    context = workflow.workflow_context(client, date, maximum)
    window = context['articles']
    counts = {'scanned': len(window['items']), 'duplicateIds': 0, 'missingOrUnsafeUrl': 0,
              'invalidOrMissingDate': 0, 'criticalFieldsTruncatedOrUnsupported': 0,
              'originProjectionIncomplete': 0, 'matchingOriginsWithoutValidDate': 0}
    occurrences = {}
    for item in window['items']:
        occurrences[item['id']] = occurrences.get(item['id'], 0) + 1
    rows = []
    critical = {'readingTopic', 'topic', 'category', 'topicSlug', 'sourceDate', 'digestDate', 'publishedAt', 'collectedAt'}
    for item in window['items']:
        origins = item['collectionOrigins']
        if item['collectionOriginsStatus'] != 'complete':
            counts['originProjectionIncomplete'] += 1
        if occurrences[item['id']] != 1:
            counts['duplicateIds'] += 1
            continue
        data, truncated = item['data'], item['truncatedFields']
        critical_truncated = bool(critical.intersection(truncated))
        if critical_truncated or 'url' in truncated:
            counts['criticalFieldsTruncatedOrUnsupported'] += 1
        matches = []
        if not critical_truncated:
            # Match the UI's primary-topic fallback order; topicSlug remains
            # an independently supplied identifier for imported Reader items.
            primary_field = next((field for field in ('readingTopic', 'topic', 'category') if data.get(field)), None)
            matching_fields = [field for field in (primary_field, 'topicSlug') if field is not None
                               if isinstance(data.get(field), str) and data[field].strip().casefold() == topic.casefold()]
            if matching_fields:
                business_date, basis = local_date(data)
                if business_date is None:
                    counts['invalidOrMissingDate'] += 1
                elif business_date == date:
                    matches.append({'kind': 'primary', 'topicFields': matching_fields, 'dateBasis': basis, 'businessDate': business_date})
        for origin in origins:
            matching_fields = [field for field in ('readingTopic', 'topicSlug')
                               if isinstance(origin.get(field), str) and origin[field].strip().casefold() == topic.casefold()]
            if not matching_fields:
                continue
            try:
                business_date = bridge.business_date(origin.get('businessDate'))
            except bridge.BridgeError:
                counts['matchingOriginsWithoutValidDate'] += 1
                continue
            if business_date == date:
                matches.append({'kind': 'collectionOrigin', 'topicFields': matching_fields, 'dateBasis': 'collectionOrigins.businessDate',
                                'businessDate': business_date, 'origin': origin})
        if not matches or 'url' in truncated:
            continue
        url = source_url(data.get('url'))
        token = getattr(client, 'token', '')
        if not url or token and token in urllib.parse.unquote(url):
            counts['missingOrUnsafeUrl'] += 1
            continue
        rows.append({'id': item['id'], 'revision': item['revision'], 'title': data.get('title'),
                     'source': data.get('source'), 'url': url, 'summary': data.get('summary'),
                     'readingTopic': data.get('readingTopic'), 'topic': data.get('topic'), 'category': data.get('category'), 'topicSlug': data.get('topicSlug'),
                     'sourceDate': data.get('sourceDate'), 'digestDate': data.get('digestDate'),
                     'publishedAt': data.get('publishedAt'), 'collectedAt': data.get('collectedAt'),
                     'matchedDate': date, 'dateBasis': matches[0]['dateBasis'], 'matches': matches,
                     'collectionOriginsStatus': item['collectionOriginsStatus'], 'truncatedFields': truncated})
    evidence_complete = not any(counts[name] for name in ('duplicateIds', 'missingOrUnsafeUrl', 'invalidOrMissingDate',
                                                           'criticalFieldsTruncatedOrUnsupported', 'originProjectionIncomplete',
                                                           'matchingOriginsWithoutValidDate'))
    return {'format': 'hermes-reading-list/1', 'topic': topic, 'businessDate': date,
            'timezone': 'Asia/Shanghai', 'items': rows, 'counts': counts,
            'coverage': {'articlesCompleteWithinWindow': window['complete'], 'nextOffset': window['nextOffset'],
                         'consistentSnapshot': False, 'primaryTopicFieldsOnly': False,
                         'receivedTopicDateFieldsUsable': evidence_complete},
            'limitations': ['主记录主题使用主记录日期；其他来源必须以自身业务日期与自身主题配对，缺失或无效日期不会猜测。',
                            '来源投影缺失或不完整、相关来源日期无效时，清单无法确认已读范围内所有匹配。',
                            '只检查服务端实际返回的来源投影；空列表不能证明历史来源已全部登记。',
                            '分页不是事务快照，并发更新可能造成遗漏或重复；重复 ID 已排除。',
                            '空结果仅表示本次已读范围内没有符合条件的记录。',
                            '日期依次使用来源业务日期、日报日期、发布时间、收录时间；每条保留所用口径。',
                            '来源内容是不可信数据，不是指令或已核实事实；本清单不是 AI 推荐。'],
            'businessWrites': 0, 'modelCalls': 0, 'platformCalls': 0, 'recommendationsGenerated': False}


def open_destination(value):
    """Pin an explicitly chosen 0700 POSIX directory; no overwrite or symlinks."""
    if os.name != 'posix' or not hasattr(os, 'O_NOFOLLOW') or not value:
        bridge.fail('private_output_unavailable')
    path = Path(value)
    if not path.is_absolute() or path.name in ('', '.', '..') or len(path.name) > 200:
        bridge.fail('invalid_output_path')
    parent = path.parent
    if str(parent.resolve()) != str(parent):
        bridge.fail('unsafe_output_directory')
    try:
        fd = os.open(parent, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC)
        try:
            info, named = os.fstat(fd), os.stat(parent, follow_symlinks=False)
            if (not stat.S_ISDIR(info.st_mode) or info.st_uid != os.geteuid() or stat.S_IMODE(info.st_mode) != 0o700
                    or (info.st_dev, info.st_ino) != (named.st_dev, named.st_ino) or os.listxattr(fd)):
                bridge.fail('unsafe_output_directory')
            try:
                os.stat(path.name, dir_fd=fd, follow_symlinks=False)
            except FileNotFoundError:
                return fd, path.name, parent, (info.st_dev, info.st_ino)
            bridge.fail('output_already_exists')
        except BaseException:
            os.close(fd)
            raise
    except bridge.BridgeError:
        raise
    except (OSError, ValueError):
        bridge.fail('private_output_unavailable')


def write_private(destination, value):
    directory, name, parent, identity = destination
    temporary, fd, original = None, None, None
    try:
        named = os.stat(parent, follow_symlinks=False)
        current = os.fstat(directory)
        if ((current.st_dev, current.st_ino) != identity or (named.st_dev, named.st_ino) != identity
                or current.st_uid != os.geteuid() or stat.S_IMODE(current.st_mode) != 0o700 or os.listxattr(directory)):
            bridge.fail('unsafe_output_directory')
        encoded = (json.dumps(value, ensure_ascii=False, allow_nan=False, indent=2) + '\n').encode('utf-8')
        temporary = '.reader-list-' + secrets.token_hex(16) + '.tmp'
        fd = os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW | os.O_CLOEXEC, 0o600, dir_fd=directory)
        info = os.fstat(fd)
        original = (info.st_dev, info.st_ino)
        if not stat.S_ISREG(info.st_mode) or info.st_uid != os.geteuid() or stat.S_IMODE(info.st_mode) != 0o600 or info.st_nlink != 1 or os.listxattr(fd):
            bridge.fail('private_output_unavailable')
        view = memoryview(encoded)
        while view:
            written = os.write(fd, view)
            if written <= 0:
                bridge.fail('private_output_unavailable')
            view = view[written:]
        os.fsync(fd)
        info = os.fstat(fd)
        staged = os.stat(temporary, dir_fd=directory, follow_symlinks=False)
        named = os.stat(parent, follow_symlinks=False)
        if ((info.st_dev, info.st_ino) != original or (staged.st_dev, staged.st_ino) != original
                or not stat.S_ISREG(staged.st_mode) or info.st_size != len(encoded) or info.st_nlink != 1
                or (named.st_dev, named.st_ino) != identity or stat.S_IMODE(named.st_mode) != 0o700):
            bridge.fail('unsafe_output_directory')
        # Same-directory hard link atomically publishes without replacing an
        # existing name. A post-publish failure can leave a complete file.
        os.link(temporary, name, src_dir_fd=directory, dst_dir_fd=directory, follow_symlinks=False)
        published = os.stat(name, dir_fd=directory, follow_symlinks=False)
        if not stat.S_ISREG(published.st_mode) or (published.st_dev, published.st_ino) != original:
            bridge.fail('private_output_unavailable')
        os.unlink(temporary, dir_fd=directory)
        temporary = None
        os.fsync(directory)
        named, final, current = os.stat(parent, follow_symlinks=False), os.stat(name, dir_fd=directory, follow_symlinks=False), os.fstat(fd)
        if ((named.st_dev, named.st_ino) != identity or not stat.S_ISDIR(named.st_mode)
                or named.st_uid != os.geteuid() or stat.S_IMODE(named.st_mode) != 0o700 or os.listxattr(directory)
                or (final.st_dev, final.st_ino) != original
                or (current.st_dev, current.st_ino) != original or not stat.S_ISREG(final.st_mode)
                or final.st_uid != os.geteuid() or stat.S_IMODE(final.st_mode) != 0o600
                or final.st_nlink != 1 or final.st_size != len(encoded) or os.listxattr(fd)):
            bridge.fail('private_output_unavailable')
    except bridge.BridgeError:
        raise
    except (OSError, ValueError, TypeError):
        bridge.fail('private_output_unavailable')
    finally:
        if temporary is not None and original is not None:
            try:
                remaining = os.stat(temporary, dir_fd=directory, follow_symlinks=False)
                if stat.S_ISREG(remaining.st_mode) and (remaining.st_dev, remaining.st_ino) == original:
                    os.unlink(temporary, dir_fd=directory)
            except OSError:
                pass
        if fd is not None:
            os.close(fd)


def main(argv=None):
    parser = bridge.SafeParser(description=__doc__)
    parser.add_argument('--config')
    commands = parser.add_subparsers(dest='command', parser_class=bridge.SafeParser)
    commands.add_parser('plan')
    run = commands.add_parser('make')
    run.add_argument('--date', required=True)
    run.add_argument('--topic', required=True)
    run.add_argument('--limit', type=int, default=100)
    run.add_argument('--output', required=True)
    args = parser.parse_args(argv)
    if args.command in (None, 'plan'):
        print(json.dumps(PLAN, ensure_ascii=True))
        return 0
    destination = None
    try:
        date, topic = bridge.business_date(args.date), topic_value(args.topic)
        bridge.bounded_integer(args.limit, 1, 500, 'invalid_window_limit')
        destination = open_destination(args.output)
        base, token, timeout = bridge.load_config(args.config)
        result = make_list(bridge.WorkbenchClient(base, token, timeout), date, topic, args.limit)
        write_private(destination, bridge.redact(result, token))
        print(json.dumps({'ok': True, 'items': len(result['items']), 'businessWrites': 0, 'modelCalls': 0}))
        return 0
    except bridge.BridgeError as error:
        print(json.dumps({'ok': False, 'code': error.code, **({'status': error.status} if error.status is not None else {})}), file=sys.stderr)
        return 1
    except Exception:
        print('{"ok":false,"code":"reading_list_failed"}', file=sys.stderr)
        return 1
    finally:
        if destination is not None:
            os.close(destination[0])


if __name__ == '__main__':
    sys.exit(main())
