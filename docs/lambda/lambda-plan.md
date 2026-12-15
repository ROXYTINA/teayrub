# TeayRub gallery writer — Week 10 Lambda report

**Status** — The upload changes and [Python handler](../../lambda/gallery-writer/lambda_function.py) are implemented and tested locally. AWS deployment and end-to-end cloud testing are pending. The server still writes gallery records by default.

## 1. Events in our app

| Event | Source | Decision |
| :--- | :--- | :--- |
| A player uploads a drawing | S3 artwork bucket | **Selected.** Index the drawing in the gallery. |
| A match ends | Game server and DynamoDB | Consider a DynamoDB Streams consumer later. |
| A room becomes idle | Redis and game server | Consider scheduled cleanup later. |
| A solo player waits in the queue | Redis | Keep the existing server polling logic. |
| CPU or connections per task increase | CloudWatch | Keep ECS Auto Scaling. |

Players can continue to the next turn while the gallery updates. S3 confirms that an object arrived, so the browser can close after uploading. The game server still handles timing, scoring and WebSockets.

## 2. The first function — `gallery-writer`

![Browser upload, S3 notification, selected gallery writer and planned recovery](images/gallery-writer-flow.svg)

### Upload and ownership

The server stores a new UUID in the Redis room hash when a match starts. Redis rechecks the match, turn and upload eligibility atomically with `SET art:once:<code>:<matchId>:<turn> 1 EX 3600 NX`. This limits each turn to one upload link even when several ECS tasks receive requests. Returning to the lobby clears the UUID. The next match can reuse turn zero while earlier reservations expire naturally. Separately, the DynamoDB marker prevents repeated S3 events for one object from creating duplicate gallery records.

[Express](../../server/src/api.js) checks the drawer, ended round, successful guess and one-link-per-turn rule in Redis. It signs a five-minute S3 PUT with `image/png`, `If-None-Match: *` to prevent replacement, and these metadata headers.

| S3 metadata | Signed value |
| :--- | :--- |
| `word`, `drawer`, `code` | Server-side game values encoded as UTF-8 then Base64 for Khmer and other Unicode text |
| `gallery-writer` | Plain `server` or `lambda`, selected at presign time |

The [browser](../../web/app.js) sends the returned headers unchanged. Redis retains the owner with the upload metadata for 600 seconds, so a flag change cannot redirect a pending confirmation.

- **Default AWS flow** — The browser confirms after PUT. The [server writer](../../server/src/store.js) commits the transaction before deleting Redis metadata. A failed write can be retried within the remaining TTL. Legacy Redis entries without an owner follow this path.
- **Lambda flow** — Requires `S3_BUCKET`, `USE_DYNAMO=true` and `GALLERY_LAMBDA_ENABLED=true`. The browser receives `confirmRequired: false`. Confirmation from an older browser returns success without writing.
- **Local development** — Disk upload and confirmation stay enabled. Redis adds the item and consumes the pending metadata in one Lua script.

### Trigger and processing

1. Configure `s3:ObjectCreated:Put` for prefix `artwork/` and suffix `.png`. Ignore S3 test notifications. For each record, verify the source, PUT event, expected bucket and timezone-aware event time.
2. URL-decode the key and check the server filename format, for example `artwork/ABCDE-0-abcd1234.png`.
3. Use `HeadObject`. Only explicit `gallery-writer=lambda` uploads qualify. Require `image/png`, more than eight bytes and at most 2 MiB. Decode and validate all three fields and match the room code to the filename.
4. Read bytes 0–7 with `GetObject` to check the PNG signature. This check cannot detect all corrupt images.
5. Commit the transaction and report counts for written, duplicate and skipped records. Log reasons without words, names, signed URLs or raw events.

### DynamoDB design and retries

Both AWS writers use `TransactWriteItems` with two conditional puts in the [existing gallery table](../../infra/data.tf). Each put requires `attribute_not_exists(pk)` at its full primary key.

| Item | `pk` (String) | `ts` (Number) | Other attributes |
| :--- | :--- | :--- | :--- |
| Deduplication marker | `artwork#<decoded object key>` | 0 | `galleryTs` |
| Gallery record | `gallery` | Unix milliseconds | `key`, `url`, `word`, `drawer`, `code` |

Lambda starts with S3 `eventTime`, so a delayed notification keeps its upload time. The fallback uses confirmation time. The newest-first `listArtworks()` query reads only `pk = gallery`. The [CloudFront route](../../infra/cdn.tf) serves `/artwork/*`.

- An existing marker makes a replay a successful no-op. Atomic writes prevent concurrent invocations from committing two rows for one key.
- An occupied gallery timestamp advances the candidate by one millisecond. A transaction conflict retries the same candidate with randomized backoff. Each write has ten attempts.
- With incomplete cancellation details, strongly consistent `GetItem` reads check the marker and, if needed, the timestamp. Reads only diagnose a failed transaction. Every retry still checks both conditions.
- Invalid input is skipped. Exhausted attempts, temporary service failures and unexplained cancellations raise errors. Replaying a partially completed batch preserves earlier successes.

### Planned AWS permissions and settings

Use Python 3.12, 128 MB and a 10-second initial timeout. Set `ARTWORK_BUCKET`, `GALLERY_TABLE` and `PUBLIC_PREFIX=/`. Measure duration before tuning.

| Permission | Scope |
| :--- | :--- |
| `s3:GetObject` | `arn:aws:s3:::<artwork-bucket>/artwork/*` for HEAD and ranged GET. No bucket listing. |
| `dynamodb:PutItem` | Gallery table ARN only, conditioned on `dynamodb:EnclosingOperation = TransactWriteItems` |
| `dynamodb:GetItem` | Same table for cancellation diagnosis |
| `logs:CreateLogStream`, `logs:PutLogEvents` | Streams in the function's pre-created CloudWatch log group |

The [transaction permissions](https://docs.aws.amazon.com/amazondynamodb/latest/developerguide/transaction-apis-iam.html) cover both puts. Separately, the [function policy](https://docs.aws.amazon.com/lambda/latest/dg/permissions-function-services.html) grants `lambda:InvokeFunction` to `s3.amazonaws.com` only for the exact bucket ARN (`AWS:SourceArn`) and owning account ID (`AWS:SourceAccount`).

### Local test results

Run from the repository root with the server dependencies installed.

| Command | Result |
| :--- | :--- |
| `python -B -m unittest discover -s lambda/gallery-writer/tests -v` | 17 passed on Python 3.13 |
| `node --test server/tests/artwork.test.js` | 13 passed on Node 24 |
| `node --test server/tests/match.test.js` | 1 passed on Node 24 with simulated Redis |

For a live lifecycle and reservation check, set `TEST_REDIS_PORT` to the port of an empty, disposable local Redis instance before running the match test. It writes test rooms, reservations and match history.

The tests use simulated AWS storage and Redis, real Express routes and offline AWS signing with dummy credentials. They cover concurrent duplicates, collisions, missing cancellation reasons, partial replay, invalid uploads, Khmer text, authorization, confirmation failures and rollback. Edge also passed three mocked browser upload checks for server, Lambda and legacy responses.

## 3. Open points

### Deployment and rollback

For the reservation change, pause new match starts across all tasks, including existing WebSocket connections. Drain and replace old tasks before resuming starts. Matches already in progress without a UUID keep using `art:once:<code>:<turn>` until they finish. Before reverting to older server code, pause starts and let UUID matches finish. Mixing key formats within a match could issue two links. Changing the gallery flag alone needs no pause.

1. Release the updated frontend and all ECS tasks with `GALLERY_LAMBDA_ENABLED=false`. Retire old server code before enabling Lambda ownership.
2. Provision the Lambda package, execution role, log group and invocation permission in Terraform. Keep the S3 notification and ECS flag off.
3. Configure the SQS on-failure destination and queue permissions below. Set up CloudWatch monitoring for Lambda errors, throttles, duration and logged outcomes, plus alarms for failed deliveries and queued events.
4. In a test environment, verify that a failed invocation reaches SQS after retries, triggers an alarm and can be replayed safely. Test the filtered S3 notification, CORS, signed PUTs, overwrite rejection, metadata round trips, concurrent writes and CloudFront gallery reads. No live AWS tests have run.
5. Once monitoring and recovery are verified in production, enable the filtered S3 notification, then set `GALLERY_LAMBDA_ENABLED=true` on ECS. To roll back, disable the flag for new uploads and keep Lambda and recovery active until pending uploads, retries and replays finish.

### Planned failed-event recovery

By default, [asynchronous Lambda invocation](https://docs.aws.amazon.com/lambda/latest/dg/invocation-async-error-handling.html) retries function errors twice, after one and two minutes. Throttling and system errors use backoff for up to six hours by default.

Plan an [on-failure destination](https://docs.aws.amazon.com/lambda/latest/dg/invocation-async-retain-records.html) using a standard SQS queue. Grant `sqs:SendMessage` only on that queue. Alarm on `DestinationDeliveryFailures`, visible messages and the age of the oldest message.

For manual recovery, investigate and fix the cause, then invoke the handler with the original S3 event from the message's `requestPayload`. Verify the gallery records and logs before deleting the SQS message. Keep the original keys and event times so existing markers safely absorb repeated deliveries. Recover promptly because S3 expires artwork after 60 days.
