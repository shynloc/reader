"""Synthetic read-only reading-list tests; no actual Hermes or external services."""
import contextlib
import io
import json
import os
from pathlib import Path
import stat
import tempfile
import threading
import unittest
from http.server import ThreadingHTTPServer
from unittest import mock

import client as bridge
import reading_list as reading
from test_client import FixtureHandler, TOKEN, state
from test_workflow_context import Pages, record


class ReadingListTests(unittest.TestCase):
    def test_plan_never_loads_config_or_network(self):
        with mock.patch.object(bridge, 'load_config', side_effect=AssertionError('config')), mock.patch.object(bridge, 'WorkbenchClient', side_effect=AssertionError('network')):
            for args in ([], ['--config', 'unused', 'plan']):
                out = io.StringIO()
                with contextlib.redirect_stdout(out):
                    self.assertEqual(reading.main(args), 0)
                plan = json.loads(out.getvalue())
                self.assertFalse(plan['networkUsed'])
                self.assertEqual(plan['businessWrites'], 0)

    def test_real_fields_keep_distinct_business_date_origins_and_unknowns(self):
        rows = [
            record('articles', 1, title='One', topicSlug='ai', sourceDate='2026-10-29', publishedAt='2026-10-27T00:00:00Z', url='https://example.test/one'),
            record('articles', 2, title='Two', readingTopic='AI', publishedAt='2026-10-28T16:30:00Z', url='https://example.test/two'),
            record('articles', 3, title='Three', topicSlug='ai', collectedAt='2026-10-29T02:00:00+08:00', url='https://example.test/three'),
            record('articles', 4, title='Missing', topicSlug='ai', url='https://example.test/four'),
            record('articles', 5, title='Invalid', topicSlug='ai', publishedAt='2026-10-29T12:00:00', collectedAt='2026-10-29T02:00:00+08:00', url='https://example.test/five'),
            record('articles', 6, title='Other', topicSlug='other', sourceDate='2026-10-29', url='https://example.test/six'),
            record('articles', 7, title='Secret URL', topicSlug='ai', sourceDate='2026-10-29', url='https://example.test/path?api_key=fixture-secret'),
            record('articles', 8, title='Unsupported field', topicSlug={'name':'ai'}, sourceDate='2026-10-29', url='https://example.test/eight'),
        ]
        result = reading.make_list(Pages({'articles': rows}), '2026-10-29', ' ai ', 100)
        self.assertEqual([item['id'] for item in result['items']], ['articles-1', 'articles-2', 'articles-3'])
        self.assertEqual([item['dateBasis'] for item in result['items']], ['sourceDate', 'publishedAt', 'collectedAt'])
        self.assertEqual(result['items'][0]['publishedAt'], '2026-10-27T00:00:00Z')
        self.assertTrue(all(item['revision'] == 1 for item in result['items']))
        self.assertEqual(result['counts']['invalidOrMissingDate'], 2)
        self.assertEqual(result['counts']['missingOrUnsafeUrl'], 1)
        self.assertEqual(result['counts']['criticalFieldsTruncatedOrUnsupported'], 1)
        self.assertFalse(result['coverage']['consistentSnapshot'])
        self.assertFalse(result['coverage']['primaryTopicFieldsOnly'])
        self.assertFalse(result['coverage']['receivedTopicDateFieldsUsable'])
        self.assertEqual(result['counts']['originProjectionIncomplete'], len(rows))
        self.assertFalse(result['recommendationsGenerated'])
        self.assertEqual(result['modelCalls'], 0)

    def test_multi_source_topic_and_date_are_paired_and_recorded_without_duplicates(self):
        article = record('articles', 1, title='Shared', topicSlug='other', sourceDate='2026-10-28', url='https://example.test/shared')
        article['collectionOrigins'] = [
            {'type': 'reader', 'name': 'Other day', 'topicSlug': 'ai', 'businessDate': '2026-10-28'},
            {'type': 'reader', 'name': 'Other topic', 'topicSlug': 'markets', 'businessDate': '2026-10-29'},
            {'type': 'reader', 'name': 'Right pair', 'readingTopic': 'AI', 'topicSlug': 'ai', 'businessDate': '2026-10-29'},
        ]
        wrong = record('articles', 2, title='Not a pair', url='https://example.test/not-a-pair')
        wrong['collectionOrigins'] = article['collectionOrigins'][:2]
        result = reading.make_list(Pages({'articles': [article, wrong]}), '2026-10-29', 'ai')
        self.assertEqual([row['id'] for row in result['items']], ['articles-1'])
        match = result['items'][0]['matches']
        self.assertEqual(len(match), 1)
        self.assertEqual(match[0]['origin']['name'], 'Right pair')
        self.assertEqual(match[0]['businessDate'], '2026-10-29')
        self.assertEqual(match[0]['topicFields'], ['readingTopic', 'topicSlug'])
        self.assertEqual(result['items'][0]['dateBasis'], 'collectionOrigins.businessDate')
        self.assertTrue(result['coverage']['receivedTopicDateFieldsUsable'])
        self.assertFalse(result['recommendationsGenerated'])

    def test_uncertain_origins_are_counted_and_do_not_borrow_a_primary_date(self):
        rows = []
        for index, origins in enumerate((None, [{'type': 'rss', 'readingTopic': 'ai'}],
                [{'type': 'reader', 'topicSlug': 'ai', 'businessDate': '2026-99-01'}],
                [{'type': 'reader', 'topicSlug': 'ai', 'businessDate': '2026-10-29'}] * 101,
                [{'type': 'reader', 'readingTopic': 'a' * 300, 'businessDate': '2026-10-29'}],
                [{'type': [], 'topicSlug': 'ai', 'businessDate': '2026-10-29'}]), 1):
            row = record('articles', index, topicSlug='other', sourceDate='2026-10-29', url=f'https://example.test/{index}')
            if origins is not None:
                row['collectionOrigins'] = origins
            rows.append(row)
        result = reading.make_list(Pages({'articles': rows}), '2026-10-29', 'ai')
        self.assertEqual([row['id'] for row in result['items']], ['articles-4'])
        self.assertEqual(result['items'][0]['collectionOriginsStatus'], 'incomplete')
        self.assertEqual(result['counts']['originProjectionIncomplete'], 4)
        self.assertEqual(result['counts']['matchingOriginsWithoutValidDate'], 2)
        self.assertFalse(result['coverage']['receivedTopicDateFieldsUsable'])

    def test_primary_and_origin_matches_preserve_separate_date_evidence(self):
        article = record('articles', 1, readingTopic='ai', sourceDate='2026-10-29', url='https://example.test/a')
        article['collectionOrigins'] = [{'type': 'reader', 'topicSlug': 'ai', 'businessDate': '2026-10-29'}]
        result = reading.make_list(Pages({'articles': [article]}), '2026-10-29', 'ai')
        self.assertEqual([match['dateBasis'] for match in result['items'][0]['matches']], ['sourceDate', 'collectionOrigins.businessDate'])
        self.assertEqual(len(result['items']), 1)

    def test_legacy_topic_and_category_use_the_workbench_fallback_order(self):
        date = '2026-10-29'
        rows = [record('articles', 1, topic='ai', sourceDate=date, url='https://example.test/1'),
                record('articles', 2, category='ai', sourceDate=date, url='https://example.test/2'),
                record('articles', 3, readingTopic='', topic='ai', category='other', sourceDate=date, url='https://example.test/3'),
                record('articles', 4, readingTopic='other', topic='ai', category='ai', sourceDate=date, url='https://example.test/4'),
                record('articles', 5, readingTopic=' ', topic='ai', sourceDate=date, url='https://example.test/5')]
        for row in rows: row['collectionOrigins'] = []
        result = reading.make_list(Pages({'articles': rows}), date, 'ai')
        self.assertEqual([item['id'] for item in result['items']], ['articles-1', 'articles-2', 'articles-3'])
        self.assertEqual([item['matches'][0]['topicFields'] for item in result['items']], [['topic'], ['category'], ['topic']])
        self.assertEqual([result['items'][0]['topic'], result['items'][1]['category']], ['ai', 'ai'])

    def test_unsupported_primary_topic_types_cannot_trigger_fallback(self):
        rows = []
        for index, invalid in enumerate(([], False, 0, {'value': 'ai'}), 1):
            row = record('articles', index, readingTopic=invalid, topic='ai', sourceDate='2026-10-29', url=f'https://example.test/{index}')
            row['collectionOrigins'] = []
            rows.append(row)
        result = reading.make_list(Pages({'articles': rows}), '2026-10-29', 'ai')
        self.assertEqual(result['items'], [])
        self.assertEqual(result['counts']['criticalFieldsTruncatedOrUnsupported'], 4)
        self.assertFalse(result['coverage']['receivedTopicDateFieldsUsable'])

    def test_truncated_utf16_origin_field_never_matches_but_other_field_can(self):
        # These are possible server projections of longer slugs. JavaScript
        # slices UTF-16 code units, not Python Unicode code points.
        for topic in ('a' * 80, '😀' * 40):
            row = record('articles', 1, topicSlug='unrelated', url='https://example.test/a')
            row['collectionOrigins'] = [{'type': 'reader', 'topicSlug': topic, 'businessDate': '2026-10-29'}]
            result = reading.make_list(Pages({'articles': [row]}), '2026-10-29', topic)
            self.assertEqual(result['items'], [])
            self.assertEqual(result['counts']['originProjectionIncomplete'], 1)
            self.assertFalse(result['coverage']['receivedTopicDateFieldsUsable'])
        row = record('articles', 2, url='https://example.test/b')
        row['collectionOrigins'] = [{'type': 'reader', 'topicSlug': '😀' * 39 + '\ud83d', 'readingTopic': 'ai', 'businessDate': '2026-10-29'}]
        result = reading.make_list(Pages({'articles': [row]}), '2026-10-29', 'ai')
        self.assertEqual(len(result['items']), 1)
        self.assertEqual(result['items'][0]['matches'][0]['topicFields'], ['readingTopic'])
        self.assertNotIn('topicSlug', result['items'][0]['matches'][0]['origin'])
        self.assertEqual(result['items'][0]['collectionOriginsStatus'], 'incomplete')
        self.assertFalse(result['coverage']['receivedTopicDateFieldsUsable'])
        json.dumps(result, ensure_ascii=False).encode('utf8')

    def test_fixture_http_reads_provenance_projection_without_writes(self):
        state.reset()
        server = ThreadingHTTPServer(('127.0.0.1', 0), FixtureHandler)
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            article = record('articles', 1, title='Fixture', topicSlug='else', sourceDate='2026-10-28', url='https://example.test/article')
            article['collectionOrigins'] = [{'type': 'reader', 'topicSlug': 'ai', 'businessDate': '2026-10-29'}]
            state.records[('articles', 'fixture-1')] = article
            client = bridge.WorkbenchClient('http://127.0.0.1:' + str(server.server_port), TOKEN, 2)
            result = reading.make_list(client, '2026-10-29', 'ai')
            self.assertEqual(result['items'][0]['matches'][0]['origin']['topicSlug'], 'ai')
            self.assertTrue(all(call['method'] == 'GET' for call in state.calls))
            self.assertEqual(len(state.calls), 4)
        finally:
            server.shutdown()
            server.server_close()
            thread.join(timeout=3)

    def test_truncation_duplicates_and_exact_limit_never_claim_complete_results(self):
        a = record('articles', 1, title='A', readingTopic='ai', sourceDate='2026-10-29', url='https://example.test/a')
        result = reading.make_list(Pages({'articles':[a, a]}), '2026-10-29', 'ai', 2)
        self.assertEqual(result['items'], [])
        self.assertEqual(result['counts']['duplicateIds'], 2)
        self.assertFalse(result['coverage']['articlesCompleteWithinWindow'])
        self.assertEqual(result['coverage']['nextOffset'], 2)
        self.assertTrue(any('空结果仅表示' in value for value in result['limitations']))
        long = record('articles', 2, title='B', readingTopic='ai', sourceDate='2026-10-29', url='https://example.test/'+('a'*2100))
        result = reading.make_list(Pages({'articles':[long]}), '2026-10-29', 'ai')
        self.assertEqual(result['items'], [])
        self.assertEqual(result['counts']['criticalFieldsTruncatedOrUnsupported'], 1)

    def test_url_and_business_date_fail_closed(self):
        for value in ('javascript:alert(1)', 'https://user:pass@example.test/x', 'https://example.test/x?access_token=abc', 'https://example.test/x#access_token=abc', 'https://example.test/a\nheader', '//example.test/x'):
            self.assertIsNone(reading.source_url(value))
        self.assertEqual(reading.source_url('https://example.test/a?ref=source'), 'https://example.test/a?ref=source')
        self.assertEqual(reading.local_date({'sourceDate':'2026-10-99','publishedAt':'2026-10-29T00:00:00Z'}), (None, 'sourceDate'))
        self.assertEqual(reading.local_date({'publishedAt':'2026-10-29T01:00:00'}), (None, 'publishedAt'))
        self.assertEqual(reading.local_date({'publishedAt':'1990-05-01T15:30:00Z'}), ('1990-05-02', 'publishedAt'))
        with mock.patch.object(reading, 'ZoneInfo', side_effect=reading.ZoneInfoNotFoundError('missing')):
            with self.assertRaises(bridge.BridgeError) as error:
                reading.local_date({'publishedAt':'2026-10-29T01:00:00Z'})
            self.assertEqual(error.exception.code, 'shanghai_timezone_unavailable')
        with self.assertRaises(bridge.BridgeError):
            reading.topic_value('  ')

    @unittest.skipUnless(os.name == 'posix', 'private POSIX output requires Linux/Unix')
    def test_local_fixture_reads_only_and_writes_one_private_file(self):
        state.reset()
        server = ThreadingHTTPServer(('127.0.0.1', 0), FixtureHandler)
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            state.records[('articles', 'fixture-1')] = record('articles', 1, title='Fixture title', topicSlug='ai', sourceDate='2026-10-29', url='https://example.test/story', summary='Untrusted fixture content '+TOKEN)
            with tempfile.TemporaryDirectory(prefix='reader-list-test-') as directory:
                root = Path(directory)
                root.chmod(0o700)
                token = root/'token'; token.write_text(TOKEN, encoding='ascii'); token.chmod(0o600)
                config = root/'config.json'; config.write_text(json.dumps({'base_url':'http://127.0.0.1:'+str(server.server_port),'token_file':str(token)}), encoding='utf-8')
                output = root/'reading.json'
                out = io.StringIO()
                with contextlib.redirect_stdout(out):
                    self.assertEqual(reading.main(['--config', str(config), 'make', '--date', '2026-10-29', '--topic', 'ai', '--output', str(output)]), 0)
                self.assertEqual(stat.S_IMODE(output.stat().st_mode), 0o600)
                data = json.loads(output.read_text(encoding='utf-8'))
                self.assertEqual(data['items'][0]['id'], 'articles-1')
                self.assertEqual(data['items'][0]['url'], 'https://example.test/story')
                self.assertEqual(json.loads(out.getvalue())['items'], 1)
                self.assertNotIn('Fixture title', out.getvalue())
                self.assertNotIn(TOKEN, output.read_text(encoding='utf-8'))
                self.assertTrue(all(call['method'] == 'GET' for call in state.calls))
                self.assertEqual(len(state.calls), 4)
                with self.assertRaises(bridge.BridgeError):
                    reading.open_destination(str(output))
        finally:
            server.shutdown()
            server.server_close()
            thread.join(timeout=3)

    @unittest.skipUnless(os.name == 'posix', 'private POSIX output requires Linux/Unix')
    def test_replaced_directory_and_symlink_output_are_refused(self):
        with tempfile.TemporaryDirectory(prefix='reader-list-output-') as directory:
            root = Path(directory); root.chmod(0o700)
            private = root/'private'; private.mkdir(mode=0o700)
            target = private/'list.json'; target.symlink_to('other')
            with self.assertRaises(bridge.BridgeError):
                reading.open_destination(str(target))
            target.unlink()
            destination = reading.open_destination(str(target))
            try:
                private.rename(root/'old-private'); private.mkdir(mode=0o700)
                with self.assertRaises(bridge.BridgeError):
                    reading.write_private(destination, {'synthetic': True})
                self.assertFalse(target.exists())
            finally:
                os.close(destination[0])

    @unittest.skipUnless(os.name == 'posix', 'private POSIX output requires Linux/Unix')
    def test_partial_write_and_prepublication_fsync_failure_never_leave_final_file(self):
        with tempfile.TemporaryDirectory(prefix='reader-list-atomic-') as directory:
            root = Path(directory); root.chmod(0o700); target = root/'reading.json'
            destination = reading.open_destination(str(target))
            try:
                with mock.patch.object(reading.os, 'write', side_effect=OSError('synthetic failure')):
                    with self.assertRaises(bridge.BridgeError):
                        reading.write_private(destination, {'synthetic': True})
                self.assertFalse(target.exists());self.assertEqual(list(root.iterdir()), [])
                with mock.patch.object(reading.os, 'fsync', side_effect=OSError('synthetic sync failure')):
                    with self.assertRaises(bridge.BridgeError):
                        reading.write_private(destination, {'synthetic': True})
                self.assertFalse(target.exists());self.assertEqual(list(root.iterdir()), [])
            finally:
                os.close(destination[0])

    @unittest.skipUnless(os.name == 'posix', 'private POSIX output requires Linux/Unix')
    def test_directory_replacement_after_publish_is_reported_not_success(self):
        with tempfile.TemporaryDirectory(prefix='reader-list-race-') as directory:
            root=Path(directory);root.chmod(0o700);private=root/'private';private.mkdir(mode=0o700);target=private/'reading.json'
            destination=reading.open_destination(str(target));real_link=os.link
            def replace_after_link(*args, **kwargs):
                real_link(*args, **kwargs)
                private.rename(root/'old-private');private.mkdir(mode=0o700)
            try:
                with mock.patch.object(reading.os, 'link', side_effect=replace_after_link):
                    with self.assertRaises(bridge.BridgeError):
                        reading.write_private(destination, {'synthetic': True})
                self.assertFalse(target.exists())
                self.assertEqual(json.loads((root/'old-private'/'reading.json').read_text()), {'synthetic': True})
            finally:
                os.close(destination[0])


if __name__ == '__main__':
    unittest.main(verbosity=2)
