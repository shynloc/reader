import contextlib
import io
import json
import threading
import unittest
from http.server import ThreadingHTTPServer
from unittest import mock

import client as bridge
import workflow_context as workflow
from test_client import FixtureHandler, TOKEN, state


def record(kind, number, **data):
    return {"id": f"{kind}-{number}", "kind": kind, "revision": 1, "data": data}


class Pages:
    def __init__(self, rows):
        self.rows = rows
        self.calls = []

    def list(self, kind, limit, offset):
        self.calls.append((kind, limit, offset))
        page = self.rows.get(kind, [])[offset:offset + limit]
        return {"items": page, "nextOffset": offset + limit if len(page) == limit else None}

    def collection_plan(self, date):
        return {"date": date, "timezone": "Asia/Shanghai", "force": False, "topics": [], "plan": []}


class WorkflowContextTests(unittest.TestCase):
    def test_default_and_plan_do_not_read_configuration_or_network(self):
        with mock.patch.object(bridge, "load_config", side_effect=AssertionError("config")), mock.patch.object(bridge, "WorkbenchClient", side_effect=AssertionError("network")):
            for args in ([], ["--config", "never-read", "plan"]):
                out = io.StringIO()
                with contextlib.redirect_stdout(out):
                    self.assertEqual(workflow.main(args), 0)
                result = json.loads(out.getvalue())
                self.assertFalse(result["networkUsed"])
                self.assertEqual(result["writes"], 0)

    def test_real_local_http_contract_reads_collection_plan_and_records_without_writes(self):
        state.reset()
        server = ThreadingHTTPServer(("127.0.0.1", 0), FixtureHandler)
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            client = bridge.WorkbenchClient("http://127.0.0.1:" + str(server.server_port), TOKEN, 2)
            client.create("articles", {"title": "Fixture article", "url": "https://news.example.test/a", "summary": "fixture only"}, "fixture-article-01")
            client.create("topics", {"title": "Fixture topic", "articleIds": ["fixture-1"]}, "fixture-topic-001")
            state.calls.clear()
            result = workflow.workflow_context(client, "2026-10-29", 100)
            self.assertEqual(len(result["collectionPlan"]["topics"]), 1)
            self.assertEqual(result["articles"]["items"][0]["data"]["title"], "Fixture article")
            self.assertEqual(result["topics"]["items"][0]["data"]["articleIds"], ["fixture-1"])
            self.assertFalse(result["recommendationsGenerated"])
            self.assertTrue(all(call["method"] == "GET" for call in state.calls))
            self.assertEqual(len(state.calls), 4)
            self.assertNotIn(TOKEN, json.dumps(bridge.redact(result, TOKEN)))
        finally:
            server.shutdown()
            server.server_close()
            thread.join(timeout=3)

    def test_window_paginates_with_explicit_limit_and_does_not_claim_exhaustion(self):
        rows = [record("articles", i, title=f"title {i}") for i in range(205)]
        client = Pages({"articles": rows})
        window = workflow.read_window(client, "articles", 150)
        self.assertEqual(len(window["items"]), 150)
        self.assertFalse(window["complete"])
        self.assertEqual(window["nextOffset"], 150)
        self.assertEqual(client.calls, [("articles", 100, 0), ("articles", 50, 100)])
        self.assertTrue(workflow.read_window(Pages({"articles": rows}), "articles", 300)["complete"])

    def test_fields_are_allowlisted_truncation_is_marked_and_invalid_pagination_fails(self):
        row = record("articles", 1, title="safe", content="a" * 2001, apiKey="secret", nested={"token": "secret"})
        value = workflow.project("articles", row)
        self.assertEqual(value["truncatedFields"], ["content"])
        self.assertEqual(len(value["data"]["content"]), 2000)
        self.assertNotIn("apiKey", value["data"])
        self.assertNotIn("nested", value["data"])
        for page in ({"items": [row], "nextOffset": 99}, {"items": [], "nextOffset": 0}, {"items": [row]}):
            with self.assertRaises(bridge.BridgeError):
                workflow.read_window(mock.Mock(list=mock.Mock(return_value=page)), "articles", 2)

    def test_article_origin_projection_is_bounded_and_unknown_is_explicit(self):
        row = record('articles', 1, title='fixture')
        self.assertEqual(workflow.project('articles', row)['collectionOriginsStatus'], 'missing')
        row['collectionOrigins'] = [{'type': 'reader', 'topicSlug': 'ai', 'businessDate': '2026-10-29', 'sourceUrl': 'must-not-copy'}]
        projected = workflow.project('articles', row)
        self.assertEqual(projected['collectionOriginsStatus'], 'complete')
        self.assertNotIn('sourceUrl', projected['collectionOrigins'][0])
        row['collectionOrigins'] = [{'type': 'reader', 'topicSlug': 'a' * 80, 'businessDate': '2026-10-29'}]
        self.assertEqual(workflow.project('articles', row)['collectionOriginsStatus'], 'incomplete')
        row['collectionOrigins'] = 'unexpected'
        self.assertEqual(workflow.project('articles', row)['collectionOriginsStatus'], 'invalid')


if __name__ == "__main__":
    unittest.main()
