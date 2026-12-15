"""Offline tests. The fake table evaluates both conditions under a single lock."""
import base64
import io
import os
import runpy
import sys
import threading
import unittest
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock, patch


class ClientError(Exception):
    def __init__(self, code, reasons=None):
        super().__init__(code)
        self.response = {"Error": {"Code": code}}
        if reasons is not None:
            self.response["CancellationReasons"] = [{"Code": c} for c in reasons]


BUCKET = "test-artwork"
KEY = "artwork/ABCDE-0-abcd1234.png"
OTHER = "artwork/ABCDE-1-1234abcd.png"
TS = 1704067200123
PNG = base64.b64decode("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=")


def record(key=KEY):
    return {"eventSource": "aws:s3", "eventName": "ObjectCreated:Put",
            "eventTime": "2024-01-01T00:00:00.123999Z",
            "s3": {"bucket": {"name": BUCKET}, "object": {"key": key, "size": len(PNG)}}}


def encode(text):
    return base64.b64encode(text.encode()).decode()


def identity(item):
    return item["pk"]["S"], int(item["ts"]["N"])


class GalleryTest(unittest.TestCase):
    def setUp(self):
        self.meta = {"gallery-writer": "lambda", "code": encode("ABCDE"),
                     "drawer": encode("សុខា 🌟"), "word": encode("ផ្ទះ")}
        self.head = {"ContentLength": len(PNG), "ContentType": "image/png", "Metadata": self.meta}
        self.s3 = Mock()
        self.s3.head_object.return_value = self.head
        self.s3.get_object.side_effect = lambda **kw: {"Body": io.BytesIO(PNG[:8])}
        self.rows = {}
        self.lock = threading.Lock()
        self.ddb = Mock()
        self.ddb.transact_write_items.side_effect = self.transact
        self.ddb.get_item.side_effect = self.get
        clients = {"s3": self.s3, "dynamodb": self.ddb}
        modules = {"boto3": SimpleNamespace(client=clients.get),
                   "botocore.exceptions": SimpleNamespace(ClientError=ClientError)}
        env = {"ARTWORK_BUCKET": BUCKET, "GALLERY_TABLE": "gallery-test", "PUBLIC_PREFIX": "/"}
        with patch.dict(sys.modules, modules), patch.dict(os.environ, env):
            self.handler = runpy.run_path(str(Path(__file__).parents[1] / "lambda_function.py"))["lambda_handler"]

    def get(self, *, TableName, Key, ConsistentRead):
        self.assertEqual(TableName, "gallery-test")
        self.assertTrue(ConsistentRead)
        return {"Item": self.rows.get(identity(Key))}

    def transact(self, *, TransactItems):
        self.assertEqual(len(TransactItems), 2)
        writes = {}
        for action in TransactItems:
            put = action["Put"]
            self.assertEqual(put["TableName"], "gallery-test")
            self.assertEqual(put["ConditionExpression"], "attribute_not_exists(pk)")
            writes[identity(put["Item"])] = put["Item"]
        with self.lock:
            reasons = ["ConditionalCheckFailed" if k in self.rows else "None" for k in writes]
            if "ConditionalCheckFailed" in reasons:
                raise ClientError("TransactionCanceledException", reasons)
            self.rows.update(writes)

    def batch(self, *records):
        return self.handler({"Records": list(records)}, None)

    def test_valid_unicode_and_event_time(self):
        self.assertEqual(self.batch(record()), {"written": 1, "duplicate": 0, "skipped": 0})
        item = self.rows["gallery", TS]
        self.assertEqual(item["drawer"]["S"], "សុខា 🌟")
        self.assertEqual(item["word"]["S"], "ផ្ទះ")
        self.assertEqual(item["code"]["S"], "ABCDE")
        self.assertEqual(item["url"]["S"], "/" + KEY)
        self.assertEqual(self.rows["artwork#" + KEY, 0]["galleryTs"], {"N": str(TS)})
        self.s3.get_object.assert_called_once_with(Bucket=BUCKET, Key=KEY, Range="bytes=0-7")

    def test_duplicate_with_different_event_time(self):
        self.batch(record())
        replay = dict(record(), eventTime="2026-01-02T01:02:03Z")
        self.assertEqual(self.batch(replay)["duplicate"], 1)
        self.assertEqual(len(self.rows), 2)
        self.assertIn(("gallery", TS), self.rows)

    def test_concurrent_duplicates(self):
        barrier = threading.Barrier(6, timeout=5)

        def simultaneous(**kwargs):
            barrier.wait()
            self.transact(**kwargs)

        self.ddb.transact_write_items.side_effect = simultaneous
        with ThreadPoolExecutor(6) as pool:
            results = list(pool.map(self.batch, [record() for _ in range(6)]))
        self.assertEqual(sum(r["written"] for r in results), 1)
        self.assertEqual(sum(r["duplicate"] for r in results), 5)
        self.assertEqual(len(self.rows), 2)

    def test_same_millisecond_multi_record(self):
        result = self.batch(record(), record(OTHER), record(OTHER))
        self.assertEqual(result, {"written": 2, "duplicate": 1, "skipped": 0})
        self.assertEqual(self.rows["gallery", TS]["key"]["S"], KEY)
        self.assertEqual(self.rows["gallery", TS + 1]["key"]["S"], OTHER)

    def test_collision_limit(self):
        self.rows.update({("gallery", TS + i): {"existing": True} for i in range(10)})
        with self.assertRaisesRegex(RuntimeError, "exhausted"):
            self.batch(record())
        self.assertEqual(self.ddb.transact_write_items.call_count, 10)
        self.assertEqual(len(self.rows), 10)

    def test_invalid_keys(self):
        for key in ("other/ABCDE-0-abcd1234.png", KEY + ".jpg", "artwork/.png",
                    "artwork/ABCDE--1-abcd1234.png", "artwork/../" + KEY, "artwork/%FF.png"):
            with self.subTest(key=key):
                self.assertEqual(self.batch(record(key))["skipped"], 1)
        self.s3.head_object.assert_not_called()

    def test_encoded_key(self):
        self.batch(record(KEY.replace("/", "%2F").replace("-", "%2D")))
        self.s3.head_object.assert_called_once_with(Bucket=BUCKET, Key=KEY)
        self.assertIn(("artwork#" + KEY, 0), self.rows)

    def test_bucket_source_type_time_and_malformed_records(self):
        bad = record()
        bad["s3"]["bucket"]["name"] = "other"
        result = self.batch(bad, {}, None, dict(record(), eventSource="aws:sns"),
                            dict(record(), eventName="ObjectCreated:Copy"),
                            dict(record(), eventTime="invalid"), dict(record(), eventTime="2024-01-01"))
        self.assertEqual(result["skipped"], 7)
        self.s3.head_object.assert_not_called()
        self.assertEqual(self.handler({"Event": "s3:TestEvent"}, None)["written"], 0)
        self.assertEqual(self.handler({"Records": None}, None)["skipped"], 1)

    def test_metadata_and_ownership(self):
        for name in self.meta:
            self.head["Metadata"] = {k: v for k, v in self.meta.items() if k != name}
            self.assertEqual(self.batch(record())["skipped"], 1)
        for name, value in [("gallery-writer", "server"), ("gallery-writer", "unknown"),
                            ("word", "!!!"), ("word", "/w=="), ("drawer", encode(" ")),
                            ("code", encode("BCDEF"))]:
            self.head["Metadata"] = {**self.meta, name: value}
            self.assertEqual(self.batch(record())["skipped"], 1)
        self.s3.get_object.assert_not_called()
        self.assertFalse(self.rows)

    def test_empty_oversize_and_type(self):
        for size in (0, 8, 2097153):
            self.head["ContentLength"] = size
            self.assertEqual(self.batch(record())["skipped"], 1)
        self.head.update(ContentLength=100, ContentType="text/plain")
        self.assertEqual(self.batch(record())["skipped"], 1)
        self.s3.get_object.assert_not_called()

    def test_invalid_signature_and_private_logs(self):
        self.s3.get_object.side_effect = lambda **kw: {"Body": io.BytesIO(b"notapng!")}
        with self.assertLogs(level="INFO") as logs:
            self.assertEqual(self.batch(record(), record("https://secret-url"))["skipped"], 2)
            self.s3.get_object.side_effect = lambda **kw: {"Body": io.BytesIO(PNG[:8])}
            self.batch(record())
        for secret in ["សុខា", "ផ្ទះ", "secret-url", self.meta["word"], KEY]:
            self.assertNotIn(secret, str(logs.output))

    def test_partial_batch_s3_retry(self):
        self.s3.head_object.side_effect = [self.head, ClientError("SlowDown")]
        with self.assertRaises(ClientError):
            self.batch(record(), record(OTHER))
        self.assertEqual(len(self.rows), 2)
        self.s3.head_object.side_effect = None
        self.assertEqual(self.batch(record(), record(OTHER)), {"written": 1, "duplicate": 1, "skipped": 0})
        self.assertEqual(len(self.rows), 4)

    def test_service_and_unknown_errors_propagate(self):
        for error in [ClientError("ProvisionedThroughputExceededException"),
                      ClientError("TransactionCanceledException", ["None", "ThrottlingError"]),
                      ClientError("TransactionCanceledException"), ClientError("AccessDeniedException")]:
            self.ddb.transact_write_items.side_effect = error
            with self.assertRaises(ClientError):
                self.batch(record())
        self.assertFalse(self.rows)

    def test_missing_reasons_duplicate(self):
        self.batch(record())
        for reasons in (None, [], ["None", "None"]):
            self.ddb.transact_write_items.side_effect = ClientError("TransactionCanceledException", reasons)
            self.assertEqual(self.batch(record())["duplicate"], 1)
        self.assertEqual(self.ddb.get_item.call_count, 3)

    def test_failed_consistent_read_retries_batch(self):
        self.ddb.transact_write_items.side_effect = ClientError("TransactionCanceledException")
        self.ddb.get_item.side_effect = ClientError("ThrottlingException")
        with self.assertRaisesRegex(ClientError, "ThrottlingException"):
            self.batch(record())
        self.assertFalse(self.rows)

    def test_incomplete_reasons_collision(self):
        self.batch(record())
        def cancel_once(**kwargs):
            self.ddb.transact_write_items.side_effect = self.transact
            raise ClientError("TransactionCanceledException", ["None"])
        self.ddb.transact_write_items.side_effect = cancel_once
        self.assertEqual(self.batch(record(OTHER))["written"], 1)
        self.assertEqual(self.ddb.get_item.call_count, 2)
        self.assertIn(("gallery", TS + 1), self.rows)

    @patch("time.sleep")
    def test_conflict_retries_original_slot(self, sleep):
        def conflict(**kwargs):
            self.ddb.transact_write_items.side_effect = self.transact
            raise ClientError("TransactionCanceledException", ["TransactionConflict", "None"])
        self.ddb.transact_write_items.side_effect = conflict
        self.batch(record())
        sleep.assert_called_once()
        self.assertIn(("gallery", TS), self.rows)
