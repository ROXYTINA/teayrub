"""Index Lambda-owned artwork after an S3 PUT. No game server or Redis access."""

import base64
import logging
import os
import random
import re
import time
from datetime import datetime, timezone
from urllib.parse import unquote_plus

import boto3
from botocore.exceptions import ClientError

logger = logging.getLogger(__name__)
logger.setLevel(logging.INFO)

ARTWORK_BUCKET = os.environ["ARTWORK_BUCKET"]
GALLERY_TABLE = os.environ.get("GALLERY_TABLE", "teayrub-gallery")
PUBLIC_PREFIX = os.environ.get("PUBLIC_PREFIX", "/").rstrip("/") + "/"
KEY = re.compile(r"artwork/([A-Z2-9]{5})-(?:0|[1-9][0-9]*)-[0-9a-f]{8}\.png")
PNG = b"\x89PNG\r\n\x1a\n"
MAX_ATTEMPTS = 10

s3 = boto3.client("s3")
ddb = boto3.client("dynamodb")


def parse_record(record):
    if record["eventSource"] != "aws:s3" or record["eventName"] != "ObjectCreated:Put":
        raise ValueError
    source = record["s3"]
    if source["bucket"]["name"] != ARTWORK_BUCKET:
        raise ValueError
    key = unquote_plus(source["object"]["key"], errors="strict")
    match = KEY.fullmatch(key)
    if not match:
        raise ValueError
    event_time = datetime.fromisoformat(record["eventTime"])
    if event_time.tzinfo is None:
        raise ValueError
    delta = event_time - datetime(1970, 1, 1, tzinfo=timezone.utc)
    ts = (delta.days * 86400 + delta.seconds) * 1000 + delta.microseconds // 1000
    return key, match[1], ts


def read_artwork(key, code):
    head = s3.head_object(Bucket=ARTWORK_BUCKET, Key=key)
    meta = head.get("Metadata", {})
    if meta.get("gallery-writer") != "lambda":
        logger.info("Skipped upload without Lambda ownership")
        return None
    if (head.get("ContentType") != "image/png"
            or not len(PNG) < head.get("ContentLength", 0) <= 2 * 1024 * 1024):
        logger.warning("Skipped invalid content type or size")
        return None
    try:
        fields = {name: base64.b64decode(meta[name], validate=True).decode("utf-8")
                  for name in ("word", "drawer", "code")}
        if fields["code"] != code or any(not v.strip() for v in fields.values()):
            raise ValueError
    except (KeyError, ValueError, TypeError):
        logger.warning("Skipped invalid artwork metadata")
        return None

    response = s3.get_object(Bucket=ARTWORK_BUCKET, Key=key, Range="bytes=0-7")
    body = response["Body"]
    try:
        if body.read() != PNG:
            logger.warning("Skipped invalid PNG signature")
            return None
    finally:
        body.close()
    return fields


def cancellation_reason(error, marker, slot):
    # The order matches TransactItems. Some SDK responses omit one or both reasons.
    reasons = error.response.get("CancellationReasons") or []
    codes = [r.get("Code") if isinstance(r, dict) else None for r in reasons]
    if len(codes) == 2 and all(codes) and codes != ["None", "None"]:
        if codes[0] == "ConditionalCheckFailed":
            return "duplicate"
        if "TransactionConflict" in codes:
            return "conflict"
        if codes == ["None", "ConditionalCheckFailed"]:
            return "collision"
        return "unknown"

    # Diagnose a cancellation only. A read never authorizes an unconditional write.
    if ddb.get_item(TableName=GALLERY_TABLE, Key=marker, ConsistentRead=True).get("Item"):
        return "duplicate"
    if "TransactionConflict" in codes:
        return "conflict"
    if any(c not in (None, "None", "ConditionalCheckFailed") for c in codes):
        return "unknown"
    if ddb.get_item(TableName=GALLERY_TABLE, Key=slot, ConsistentRead=True).get("Item"):
        return "collision"
    return "unknown"


def write_artwork(key, ts, fields):
    marker = {"pk": {"S": f"artwork#{key}"}, "ts": {"N": "0"}}
    values = {name: {"S": value} for name, value in fields.items()}
    values.update(key={"S": key}, url={"S": PUBLIC_PREFIX + key})

    for attempt in range(MAX_ATTEMPTS):
        slot = {"pk": {"S": "gallery"}, "ts": {"N": str(ts)}}
        items = [{**marker, "galleryTs": slot["ts"]}, {**slot, **values}]
        try:
            ddb.transact_write_items(TransactItems=[
                {"Put": {"TableName": GALLERY_TABLE, "Item": item,
                         "ConditionExpression": "attribute_not_exists(pk)"}}
                for item in items
            ])
            return "written"
        except ClientError as error:
            code = error.response["Error"]["Code"]
            if code == "TransactionCanceledException":
                reason = cancellation_reason(error, marker, slot)
            elif code == "TransactionConflictException":
                reason = "conflict"
            else:
                raise
            if reason == "duplicate":
                return reason
            if reason == "collision":
                ts += 1
            elif reason == "conflict":
                time.sleep(random.uniform(0, min(0.2, 0.01 * 2**attempt)))
            else:
                raise
    raise RuntimeError(f"Gallery transaction exhausted {MAX_ATTEMPTS} attempts ({reason})")


def lambda_handler(event, context):
    counts = {"written": 0, "duplicate": 0, "skipped": 0}
    if isinstance(event, dict) and event.get("Event") == "s3:TestEvent":
        logger.info("Received S3 test notification")
        return counts
    if not isinstance(event, dict) or not isinstance(event.get("Records"), list):
        logger.warning("Skipped invalid event")
        return {**counts, "skipped": 1}

    for record in event["Records"]:
        try:
            key, code, ts = parse_record(record)
        except (KeyError, TypeError, ValueError, AttributeError, OverflowError):
            logger.warning("Skipped malformed or unexpected S3 record")
            counts["skipped"] += 1
            continue
        # Let service errors escape. A retry can safely replay the whole batch.
        fields = read_artwork(key, code)
        outcome = write_artwork(key, ts, fields) if fields else "skipped"
        counts[outcome] += 1
    logger.info("Gallery batch %s", counts)
    return counts
