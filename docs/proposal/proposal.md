# Proposal and Architecture Design

- **Team:** Team 2
- **App name:** TeayRub
- **Team repository URL:** <https://github.com/ROXYTINA/teayrub>
- **Report written by:** TEK CHANSETHA and TAK TOEK (proposed)
- **Date:** 23 December 2026

**Incomplete draft.** AWS Academy Learner Lab, `us-east-1`. Deployment and cloud tests pending.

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

### How a request moves through it

1. `team2-players` reach `team2-cdn` over HTTPS for the private `team2-web` site and `team2-artwork` images at `/artwork/*`.
2. `team2-cdn` forwards `/api/*` and `/ws` uncached to `team2-alb`. Game handles `POST /api/rooms`.
3. A player opens WSS `/ws` through `team2-alb` to `team2-game-b` and sends `join` with the code, ID and name.
4. `team2-game-b` subscribes and returns a snapshot via the shared Redis primary endpoint, initially `team2-redis-a`.
5. `team2-game-a` saves and publishes the drawer's `stroke` in Redis. `team2-game-b` relays it to the player's canvas.

**Event flow.** At `POST /api/artwork/presign`, Game checks the drawer, ended turn and correct guess. Redis reserves one link per room, match and turn. The browser uploads a PNG directly to `team2-artwork` via a five-minute signed PUT. Filtered `s3:ObjectCreated:Put` events (`artwork/` prefix, `.png` suffix) would invoke `team2-writer` asynchronously. It validates the object, PNG signature and metadata including `gallery-writer=lambda`, then conditionally writes one gallery row and object-key marker together in `team2-tables`. Exhausted retries send failure records to `team2-failures`.

**Proposed split.** `team2-alb` routes `GET /api/leaderboard` and `GET /api/gallery` to `team2-results` for reads from `team2-tables`. Game keeps other routes and score writes.

**Current code.** One service handles REST and WebSockets. Results UI reads are pending. With the Lambda flag off, Game writes gallery entries on `POST /api/artwork/confirm` by default. The [Lambda plan](../lambda/lambda-plan.md) reports simulated tests. After live recovery and monitoring checks, we would enable notifications before setting `GALLERY_LAMBDA_ENABLED=true` with `S3_BUCKET` and `USE_DYNAMO=true`. Signing selects one writer. Lambda uploads skip confirmation.

### Design decisions

| Decision | Why | What we give up |
|---|---|---|
| Two Availability Zones | One `team2-alb` spans `team2-public-a` and `team2-public-b` for reconnects to Game in `team2-app-a` or `team2-app-b`. | Extra task cost and reconnect delay. |
| Database choice and access | Both Game tasks share Redis for speed. Backend roles access DynamoDB for durable records. | Recovery may lose recent strokes. |
| One NAT gateway | All three tasks share `team2-nat` in `team2-public-a` to cut outbound internet costs. | Egress depends on zone A. |

### If one Availability Zone fails

Losing `us-east-1a` interrupts `team2-results` in `team2-app-a`, NAT egress and the Redis primary. The ALB still reaches `team2-game-b` in `us-east-1b`, but play may pause during Redis recovery and reconnects. Terraform requests automatic failover to `team2-redis-b` if permitted.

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

Our `us-east-1` month includes five four-hour sessions (60 task-hours, 40 Redis node-hours) and 730 network hours.

- **Shared link to the estimate:** [TeayRub demo in AWS Pricing Calculator](https://calculator.aws/#/estimate?id=56857dde686a19c077b07340d308033e9fe4e048)
- **Monthly total (USD):** **$64.49**, $0.00 upfront. This exceeds the $50 per Learner Lab account by $14.49.
- **The three most expensive items:** $62.10 combined.

| Item | Settings | Monthly cost (USD) |
|---|---|---|
| Amazon VPC | One zonal NAT gateway, 5 GB processed, three public IPv4 addresses, 730 hours | $44.03 |
| Elastic Load Balancing | One two-zone ALB, 730 hours, 20 GB processed | $16.59 |
| AWS Fargate | Two Game tasks and one Results task, each Linux/x86, 0.5 vCPU, 1 GB RAM, 20 hours | $1.48 |

![Pricing Calculator estimate summary](images/01-cost-estimate.png)

**With cleanup, we project $5.91 per month.** At 20 network hours with unchanged traffic and byte-based ALB usage, VPC drops to $1.43 and the ALB to $0.61. The remaining $3.87 includes Fargate, two `cache.t4g.micro` nodes, DynamoDB, S3, ECR, CloudWatch and CloudFront. Lambda and SQS round to $0.00. Actual spending is unmeasured.

We assume CloudFront covers 10 GB and 10,000 viewer requests. Exclusions include tax, support, domains, extra scaling, unplanned backups, cross-zone charges and excess transfers.

**Budget and cleanup.** Closing the browser leaves idle resources billable.

- [ ] Check credit before each session, including setup and teardown. Shorten or skip sessions if needed.
- [ ] Save data and evidence. Disable scaling, set project ECS services to zero and verify tasks stopped.
- [ ] Delete the project ALB, NAT gateway and unneeded Redis deployment. Release unused public IPs.
- [ ] Review remaining storage, logs, metrics and snapshots.

## 6. Team and roles

Roles match the portal. Proposed technical contributors are TANG NAKRY, SRENG SOPHEAKANHA and SOK SANA.

| Member | Student ID | Role | Owns in the diagram | Backup for |
|---|---|---|---|---|
| TEK CHANSETHA | e20220186 | Infrastructure | Lead, submission, `team2-vpc`, `team2-alb`, `team2-nat`, ECS, IAM, budget | TAK TOEK (docs, CI/CD, submission prep) |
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

Proposed internal dates are in December 2026.

| Task | Owner | Done when | Due |
|---|---|---|---|
| Lab and Terraform review | TEK CHANSETHA | Record roles, quotas and gaps for `us-east-1` and `team2-` names | 24 Dec |
| Game and Redis | TANG NAKRY | Two tasks share strokes and pass privacy and scoring checks | 25 Dec |
| Results and Lambda | SRENG SOPHEAKANHA | Both reads reach Results, scores survive replacement and replay yields one row | 26 Dec |
| Frontend integration | SOK SANA | Phone and laptop reconnect, replay strokes and show the PNG | 27 Dec |
| Smoke test | TAK TOEK | Record deployment evidence and results for all five stories | 28 Dec |
| Integration review | All members | Retest fixes and close outstanding demo issues | 29 Dec |

In Week 16 we aim to measure p95 stroke latency for up to 320 clients in 40 rooms.

## AI note (optional)

Codex helped draft this report and checked the cost calculations against the screenshot and service totals.

---

**Pending team approval.** The proposed authors, contributors, backups and internal dates await confirmation. Week 12 is due 23 December 2026 at 23:59 Cambodia time.

## Before the leader sends

- [ ] The read-only Archboard link opens in a private window without signing in and shows the same version as the SVG.
- [ ] The diagram was exported from the editor with **Export SVG picture** and is at `docs/architecture/architecture.svg`.
- [ ] The SVG reopens in Archboard with editable blocks. The network, compute, data and event paths match our report.
- [ ] GitHub shows the diagram and cost screenshot. Explore the diagram opens in the course workspace.
- [ ] **Check the repository** on the course website shows every file as **Ready**.
- [ ] Every member has read this report and agrees with it.
- [ ] The reviewed pull request is merged. The leader will send the latest commit.
