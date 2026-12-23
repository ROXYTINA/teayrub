# Proposal and Architecture Design

- **Team:** Team 2
- **App name:** TeayRub
- **Team repository URL:** <https://github.com/ROXYTINA/teayrub>
- **Report written by:** TEK CHANSETHA and TAK TOEK (proposed)
- **Date:** 23 December 2026

## 1. The problem and the users

Classmates on phones and laptops race to guess what a friend draws. Players on different servers need the same strokes, timer and scores. Shared room state lets another server replay the drawing after a disconnect.

## 2. Features

### Minimum features (we commit to these)

| # | User story | How we will show it works in the demo |
|---|---|---|
| 1 | As a player, I want to join a room and see live strokes. | Three players join with one five-character code. Compare a line on a phone and laptop with different task IDs. |
| 2 | As a drawer, I want my word kept secret. | Rotate drawers. Only the new drawer receives the word at turn start. |
| 3 | As a guesser, I want fair scoring. | Repeat a correct guess. Verify one award each for guesser and drawer that turn. |
| 4 | As a player, I want to resume after disconnecting. | Stop one Game task. Check the new task ID, replayed strokes, timer and scores. |
| 5 | As a drawer, I want to save a winning sketch. | After a correct guess, open the matching PNG and check for one gallery entry. |

### Stretch goals (only after the minimum works)

- Add a score-ranked index for top-ten queries if leaderboard scans become slow.
- Run a managed Redis failover drill if the lab permits it.

## 3. Architecture

[Explore the architecture in Archboard](https://archboard.rathpisey.site/share/C3pzTmjXrpDf1bzZkY8r5Q)

![Architecture diagram](../architecture/architecture.svg)

The diagram shows the proposed AWS Academy Learner Lab deployment in `us-east-1`. The `team2-*` labels identify diagram blocks. [Terraform](../../infra/variables.tf) currently defaults to the `teayrub` project in `ap-southeast-1`. We have yet to deploy and test the design in AWS.

### How a request moves through it

1. `team2-players` reach `team2-cdn` over HTTPS for the private `team2-web` site and `team2-artwork` images at `/artwork/*`.
2. `team2-cdn` forwards `/api/*` and `/ws` uncached to `team2-alb`. Game handles `POST /api/rooms`.
3. A player opens WSS `/ws` through `team2-alb` to `team2-game-b` and sends `join` with the code, ID and name.
4. `team2-game-b` subscribes and returns a snapshot via the shared Redis primary endpoint, initially `team2-redis-a`.
5. `team2-game-a` saves and publishes the drawer's `stroke` in Redis. `team2-game-b` relays it to the player's canvas.

**Event flow.** At `POST /api/artwork/presign`, Game verifies that the drawer is uploading after a turn with a correct guess. Redis reserves one link per room, match and turn. The browser uploads a PNG directly to `team2-artwork` via a five-minute signed PUT.

In the proposed deployment, filtered `s3:ObjectCreated:Put` events (`artwork/` prefix, `.png` suffix) would invoke `team2-writer` asynchronously. The handler checks the object, PNG signature and metadata including `gallery-writer=lambda`, then conditionally writes one gallery row and object-key marker together in `team2-tables`. After retries run out, Lambda would send failure records to the planned SQS queue, `team2-failures`.

**Current implementation.** [Terraform](../../infra/app.tf) defines one ECS service for REST and WebSockets. Game writes gallery entries on `POST /api/artwork/confirm` by default. The [Lambda plan](../lambda/lambda-plan.md) reports local tests with simulated AWS services. We plan to configure and test S3 notifications, monitoring and failure recovery before enabling `GALLERY_LAMBDA_ENABLED=true` with `S3_BUCKET` and `USE_DYNAMO=true`. Uploads assigned to Lambda at signing skip confirmation.

**Proposed split.** The [Game API](../../server/src/api.js) already handles `GET /api/leaderboard` and `GET /api/gallery`. We plan to connect the UI to these endpoints and route both reads through `team2-alb` to a separate Results service, `team2-results`, backed by `team2-tables`. Game would keep the other routes and score writes.

### Design decisions

| Decision | Why | What we give up |
|---|---|---|
| Two Availability Zones | One `team2-alb` spans `team2-public-a` and `team2-public-b` for reconnects to Game in `team2-app-a` or `team2-app-b`. | Extra task cost and reconnect delay. |
| Database choice and access | Both Game tasks share Redis for speed. Backend roles access DynamoDB for durable records. | Recovery may lose recent strokes. |
| One NAT gateway | All three tasks share `team2-nat` in `team2-public-a` to cut outbound internet costs. | Egress depends on zone A. |

### If one Availability Zone fails

In the proposed layout, losing `us-east-1a` interrupts `team2-results` in `team2-app-a`, NAT egress and the Redis primary. The ALB still reaches `team2-game-b` in `us-east-1b`, but play may pause during Redis recovery and reconnects. [Terraform](../../infra/data.tf) requests automatic failover to the replica shown as `team2-redis-b` if the lab permits it.

## 4. AWS services

| Service | Block name(s) in the diagram | What it does in our app | Why this service (one line) |
|---|---|---|---|
| Amazon VPC | `team2-vpc`, `team2-nat` | Isolates app and data tiers | Tasks need no public IPs. |
| Amazon CloudFront | `team2-cdn` | Serves files and live traffic | One HTTPS/WSS address. |
| Amazon S3 | `team2-web`, `team2-artwork` | Stores site files and PNGs | Signed uploads bypass Game. |
| Elastic Load Balancing | `team2-alb` | Routes API and sockets | Checks task health. |
| Amazon ECS on AWS Fargate | `team2-game-a`, `team2-game-b`, `team2-results` | Runs Game and Results | Scale reads independently. |
| Amazon ElastiCache for Redis OSS | `team2-redis-a`, `team2-redis-b` | Rooms, strokes and Pub/Sub | Replicates from `team2-data-a` to `team2-data-b`. |
| Amazon DynamoDB | `team2-tables` | Words, scores, matches, gallery | Conditional writes prevent duplicates. |
| AWS Lambda | `team2-writer` | Validates and indexes uploads | Works after disconnects. |
| Amazon SQS | `team2-failures` | Holds failure records | Allows manual replay. |

`team2-players` represents users. ECR stores images. CloudWatch tracks logs, CPU and connections.

## 5. Cost estimate

We propose five four-hour sessions in `us-east-1` for a total of 60 Fargate task-hours and 40 Redis node-hours. The calculator shows what happens if the network stays up for all 730 hours of the month.

- **Shared link to the estimate:** [TeayRub demo in AWS Pricing Calculator](https://calculator.aws/#/estimate?id=56857dde686a19c077b07340d308033e9fe4e048)
- **Monthly total (USD):** **$64.49**, $0.00 upfront. This exceeds the $50 per Learner Lab account by $14.49.
- **The three most expensive items:** $62.10 combined.

| Item | Settings | Monthly cost (USD) |
|---|---|---|
| Amazon VPC | One zonal NAT gateway, 5 GB processed, three public IPv4 addresses, 730 hours | $44.03 |
| Elastic Load Balancing | One two-zone ALB, 730 hours, 20 GB processed | $16.59 |
| AWS Fargate | Two Game tasks and one Results task, each Linux/x86, 0.5 vCPU, 1 GB RAM, 20 hours | $1.48 |

![Pricing Calculator estimate summary](images/01-cost-estimate.png)

**Proposed session budget.** We estimate **$5.91 for the month** if we limit network runtime to 20 hours including setup and teardown. This manual estimate assumes the same traffic and byte-based ALB usage. VPC costs fall to $1.43 and the ALB to $0.61. The remaining $3.87 includes Fargate, two `cache.t4g.micro` nodes, DynamoDB, S3, ECR, CloudWatch and CloudFront. Lambda and SQS round to $0.00. We have yet to measure actual spending.

We assume CloudFront covers 10 GB and 10,000 viewer requests. Exclusions include tax, support, domains, extra scaling, unplanned backups, cross-zone charges and excess transfers.

**Session cleanup.** The infrastructure lead would check remaining credit before each session and shorten or skip the session if needed. Each four-hour window includes time to save evidence and required data, then complete these steps.

1. Disable scaling for the demo, set the desired count of each project ECS service to zero and verify that all tasks have stopped.
2. Delete the demo ALB, NAT gateway and Redis deployment. Release unused project Elastic IP addresses.
3. Verify that deletion is complete and review charges for retained storage, logs, metrics and snapshots before ending the lab.

## 6. Team and roles

TEK CHANSETHA leads Team 2 and submits the team’s work. The first three columns match the course portal. The last two show proposed component ownership and backup assignments.

| Member | Student ID | Role | Owns in the diagram | Backup for |
|---|---|---|---|---|
| TEK CHANSETHA | e20220186 | Infrastructure | `team2-vpc`, `team2-alb`, `team2-nat`, ECS, IAM, budget | TAK TOEK (docs, CI/CD, submission prep) |
| TANG NAKRY | e20220304 | Backend | Live gameplay on both Game tasks and Redis nodes | SRENG SOPHEAKANHA (Results, database, Lambda) |
| SRENG SOPHEAKANHA | e20220477 | Infrastructure | Results and storage, `team2-results`, `team2-tables`, `team2-artwork`, `team2-writer`, `team2-failures` | TANG NAKRY (Game, WebSockets, Redis) |
| SOK SANA | e20220671 | Frontend | Lobby, canvas and gallery on `team2-web` via `team2-cdn` | TEK CHANSETHA (frontend deployment, S3, CloudFront) |
| TAK TOEK | e20221669 | Quality and documents | Player tests, CI, evidence, diagram and report | SOK SANA (UI tests and demo prep) |

## 7. Risks

| Risk | What we will do if it happens |
|---|---|
| Service or IAM limits | Before deployment, verify lab services, zones, quotas, role use, role passing and S3 invoke permissions. |
| Idle charges | Cap runtime and verify cleanup. |
| Single Results task and NAT | Retry reads, restore Results and NAT, then check egress. |
| Redis recovery | Reconnect and check replay. If ElastiCache is blocked, seek instructor approval for one private self-managed Redis instance. Without managed failover, restarts risk room loss. |
| Duplicate or failed events | Skip marked keys. After repairs, replay from SQS and verify one row before deleting the message. |

Any redesign needs a matching SVG, read-only link and estimate.

## 8. Plan until the next milestone

The proposed milestones run from 24 to 29 December 2026.

| Task | Owner | Done when | Due |
|---|---|---|---|
| Lab and Terraform review | TEK CHANSETHA | Record roles, quotas and gaps for `us-east-1` and `team2-` names | 24 Dec |
| Game and Redis | TANG NAKRY | Two tasks share strokes and pass privacy and scoring checks | 25 Dec |
| Results and Lambda | SRENG SOPHEAKANHA | Both reads reach Results, scores survive replacement and replay yields one row | 26 Dec |
| Frontend integration | SOK SANA | Phone and laptop reconnect, replay strokes and show the PNG | 27 Dec |
| Smoke test | TAK TOEK | Record deployment evidence and results for all five stories | 28 Dec |
| Integration review | All members | Retest fixes and close outstanding demo issues | 29 Dec |

In Week 16 we aim to measure p95 stroke latency for up to 320 clients in 40 rooms.

## AI note

Codex helped draft this report and checked the cost calculations against the screenshot and service totals.
