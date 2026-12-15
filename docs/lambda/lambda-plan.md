# Lambda plan: TeayRub

## 1. Events in our app

An event is something that happens in the system, such as a file arriving or a timer firing. A Lambda function runs in response to one event. Our app has these events:

| # | Event | Where it happens | Should Lambda handle it? |
| :-- | :--- | :--- | :--- |
| E1 | A drawing is uploaded to the artwork bucket | S3 artwork bucket | **Yes. Chosen for this plan.** |
| E2 | A match ends and its scores are saved | Game server, DynamoDB `matches` table | Possible later, with DynamoDB Streams |
| E3 | A room is left empty or idle | Redis, game server | Possible later, on an EventBridge timer |
| E4 | A solo player waits too long in the queue | Redis queue | No. The game server already handles this |
| E5 | CPU or connections per task go high | CloudWatch | No. ECS Auto Scaling already handles this |

**Why E1:** it is a real event, it happens once per drawing, and it is a self-contained job: write a gallery record. It also removes work from the game server, and it is a small enough function to build in one sitting.

## 2. The first function: `gallery-writer`

**Trigger:** S3 event `s3:ObjectCreated:Put` on the artwork bucket, filtered to the prefix `artwork/` and the suffix `.png`.

**Input:** the standard S3 event, which holds the bucket name and object key.

**Steps:**
1. Check that the key is a PNG under `artwork/`. Skip anything else.
2. Read the object's metadata with `head_object`. The game server sets three metadata values when it issues the upload link: `word`, `drawer` and `code`.
3. If a value is missing, skip the item and log a warning. Bad uploads are not retried forever.
4. Write one item to the DynamoDB table `teayrub-gallery`:
   - `pk` = `gallery` (partition key, so the newest items can be listed together)
   - `ts` = the time in milliseconds (sort key)
   - `key`, `url`, `word`, `drawer`, `code`
5. Return how many items were written.

**Data design:** the gallery table already exists in Terraform with partition key `pk` and sort key `ts`. The website reads the newest items with a query on `pk = gallery`.

**Permissions (least privilege):**
- Read-only access to the artwork bucket (`s3:GetObject`, `s3:ListBucket`) for `head_object`.
- `dynamodb:PutItem` on the `teayrub-gallery` table only.
- CloudWatch Logs write access.

**Settings:**
- Runtime: Python 3.12.
- Memory: 128 MB. Timeout: 10 seconds. The work is one metadata read and one write.
- Environment variables: `GALLERY_TABLE` and `PUBLIC_PREFIX`.

**Failure handling:**
- A transient AWS error raises an exception, so Lambda retries the event.
- A bad or incomplete upload is skipped, so it does not loop.
- Writes are keyed by the object key, so a retry does not create a second item for the same drawing.

**Tests:**
- A PNG upload with full metadata creates one gallery item.
- A non-PNG file is skipped.
- A PNG with missing metadata is skipped and logged.
- A second event for the same object does not write a duplicate.

**Monitoring:** CloudWatch Logs for each run, and an alarm on the function's `Errors` metric.

![gallery-writer flow](images/gallery-writer-flow.svg)

The function code is in `lambda/gallery-writer/lambda_function.py`.

## 3. Open points

- **Who writes the metadata:** the game server currently writes the gallery record after a separate "confirm" call. For this design the server must set the `word`, `drawer` and `code` metadata on the presigned upload link, and the confirm call can then be removed.
- **Deployment:** the function still needs its Terraform resources (the S3 trigger, the IAM role and the function itself).
- **Testing:** this plan describes the tests. They have not been run yet.
