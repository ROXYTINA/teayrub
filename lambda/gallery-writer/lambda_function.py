"""Gallery writer: an event-driven function for TeayRub.

Trigger: an S3 "object created" event on the artwork bucket (a player uploaded a drawing).
Action:  read the drawing's metadata and write one gallery record to DynamoDB.

The game server uploads a drawing with a presigned PUT URL that carries the word, drawer
and room code as S3 user metadata (x-amz-meta-word, x-amz-meta-drawer, x-amz-meta-code).
This function reads that metadata, so it never has to call the game servers or Redis.
"""

import logging
import os
import time
from urllib.parse import unquote_plus

import boto3
from botocore.exceptions import ClientError

logger = logging.getLogger()
logger.setLevel(logging.INFO)

GALLERY_TABLE = os.environ.get("GALLERY_TABLE", "teayrub-gallery")
PUBLIC_PREFIX = os.environ.get("PUBLIC_PREFIX", "/")  # CloudFront serves the artwork bucket at this path

s3 = boto3.client("s3")
dynamodb = boto3.resource("dynamodb")
table = dynamodb.Table(GALLERY_TABLE)


def lambda_handler(event, context):
    """Handle one or more S3 records and return how many gallery items were written."""
    written = 0
    for record in event.get("Records", []):
        bucket = record["s3"]["bucket"]["name"]
        key = unquote_plus(record["s3"]["object"]["key"])

        if not key.startswith("artwork/") or not key.lower().endswith(".png"):
            logger.info("Skipping %s: not a PNG drawing", key)
            continue

        metadata = read_metadata(bucket, key)
        if metadata is None:
            continue

        item = {
            "pk": "gallery",  # the table's partition key, used to list the newest first
            "ts": int(time.time() * 1000),
            "key": key,
            "url": f"{PUBLIC_PREFIX}{key}",
            "word": metadata["word"],
            "drawer": metadata["drawer"],
            "code": metadata["code"],
        }
        table.put_item(Item=item)
        written += 1
        logger.info("Gallery item written for %s (word=%s)", key, metadata["word"])

    return {"written": written}


def read_metadata(bucket, key):
    """Return the word, drawer and room code stored with the object, or None if they are missing."""
    try:
        head = s3.head_object(Bucket=bucket, Key=key)
    except ClientError as err:
        # Re-raise so Lambda retries the event (for example on a throttling error).
        logger.error("Could not read metadata for %s: %s", key, err)
        raise

    meta = head.get("Metadata", {})
    required = ("word", "drawer", "code")
    missing = [name for name in required if not meta.get(name)]
    if missing:
        # Bad or incomplete uploads are skipped, not retried forever.
        logger.warning("Skipping %s: missing metadata %s", key, ", ".join(missing))
        return None
    return {name: meta[name][:100] for name in required}
