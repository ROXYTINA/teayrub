<div align="center">
  <img src="web/logo.png" alt="TeayRub" width="300">
  <p><strong>Real-time multiplayer draw-and-guess, running on AWS</strong></p>
  <p>
    <a href="#how-to-play">How to play</a> •
    <a href="#architecture">Architecture</a> •
    <a href="#run-locally">Run locally</a> •
    <a href="#deploy-to-aws">Deploy</a>
  </p>
</div>

---

**TeayRub** is a low-latency multiplayer draw-and-guess game. Players join a room with a 5-character code, take turns sketching a secret word on a shared canvas, and race to guess it in chat. Correct guesses earn points, and the best drawings are saved to the **Hall of Fame**.

## Features

- **Rooms with codes:** create a private room and share its code, or join a friend's room.
- **Play alone:** join a queue and get matched with other solo players.
- **Real-time drawing:** strokes sync across every player in the room within milliseconds.
- **Fair guessing:** the secret word is only ever sent to the drawer, and chat messages that reveal it are blocked.
- **Characters:** pick a face, mouth and colour for your avatar.
- **Hall of Fame:** drawings that were guessed correctly are saved as images in S3.
- **Survives failures:** if a server crashes or an Availability Zone goes down, players reconnect and the game carries on.

## How to play

1. Enter a name and pick a character.
2. Click **Create a room**, or enter a room code and click **Join**. Click **Play alone** to be matched with other players.
3. When it's your turn, choose a word and draw it. You can't use letters or numbers.
4. Everyone else guesses in chat. Faster guesses score more points.
5. The player with the most points at the end wins.

## Architecture

![TeayRub architecture on AWS](assets/architecture.webp)

### How a game flows

1. **Open the site.** The browser calls CloudFront, which serves the website from the S3 web bucket.
2. **Create or join a room.** The browser calls `/api` through CloudFront. The Application Load Balancer sends the request to any ECS Fargate task. The task claims a room code in Redis, so no two rooms can share one.
3. **Play live.** The browser opens a WebSocket to `/ws`. Strokes and guesses go through the task, into Redis, and out to every task holding players in that room (Redis Pub/Sub).
4. **Save a drawing.** When a round ends with a correct guess, the browser asks the API for a presigned S3 URL and uploads the PNG straight to the artwork bucket. The scores and gallery records go to DynamoDB.

### Components

| Layer | Technology | Purpose |
| :--- | :--- | :--- |
| **Edge** | CloudFront + S3 | One HTTPS domain for the website, saved drawings, API and WebSocket |
| **Network** | VPC, public and private subnets, Internet Gateway, NAT Gateway | Players reach only the load balancer. Game servers and Redis stay private |
| **Load balancing** | Application Load Balancer | Spreads traffic across both Availability Zones |
| **Compute** | Node.js 20 (Express + `ws`) on ECS Fargate | Stateless game servers that scale from 2 to 10 tasks |
| **Live state** | ElastiCache Redis (Multi-AZ) | Rooms, players, scores, strokes, solo queue, timer locks, Pub/Sub |
| **Database** | DynamoDB (on-demand) | Word bank, leaderboard, match history, gallery |
| **Storage** | S3 | Website files and saved drawings |
| **Monitoring** | CloudWatch | Logs, dashboard, and the connections-per-task metric used for scaling |
| **Infrastructure** | Terraform | Builds the whole setup from code |

### Design decisions

- **Stateless servers.** Nothing about a game lives in server memory, so any task can serve any player. Tasks can be added, removed or replaced without losing a game.
- **Two Availability Zones.** The game keeps running if one zone fails.
- **Private by default.** Only the load balancer is reachable from the internet. Redis has no internet route, and each security group accepts traffic only from the layer in front of it.
- **One domain through CloudFront.** The page, the API and the live connection share one HTTPS address, which avoids cross-site request problems.
- **Direct uploads.** Drawings go straight from the browser to S3, so game servers don't handle large files.
- **Scaling on connections.** Tasks scale on CPU (60%) and on connections per task (150), because a WebSocket server can hold many connections at low CPU.

## Run locally

You need [Docker](https://www.docker.com/) installed.

```powershell
docker compose up --build
```

Open **http://localhost:8080** in two browser tabs. Strokes sync between them, because both tabs can reach the same Redis through different game servers.

To run the game server without Docker, you need Node.js 20 and a Redis server on port 6379:

```powershell
cd server
npm install
npm start
```

## Deploy to AWS

You need the AWS CLI, Terraform and Docker, plus an AWS account.

```powershell
cd infra
terraform init
terraform plan
terraform apply
```

Terraform creates the VPC, subnets, security groups, the load balancer, ECS Fargate service, ElastiCache Redis, DynamoDB tables, S3 buckets, CloudFront, and the CloudWatch dashboard. The deploy scripts in `scripts/` build and push the server image and upload the website files.

> **Cost tip:** run `terraform destroy` when you're not using the project. The load balancer, NAT Gateway, Fargate tasks and Redis cost money while they run.

## Testing

- **Smoke test:** `loadtest/smoke.js` runs two bots through room creation, drawing and guessing.
- **Load test:** `loadtest/bots.js` simulates many rooms and bots to measure stroke latency under load.
- **Failover drill:** `scripts/simulate-az-failure.sh` stops every task in one zone and checks that the game recovers.

## Project structure

```
web/        Website: index.html, style.css, app.js, logo and icons
server/     Game server: Express + ws, Redis state, DynamoDB and S3 access
infra/      Terraform: network, compute, data, CDN, monitoring
loadtest/   Smoke test and load-test bots
scripts/    Deploy and failover scripts
assets/     Images used in this README
```

## Status

- The local setup and the AWS design are complete.
- The random matching queue has not yet been tested against a live Redis with three players.
- Redis Pub/Sub doesn't store messages. A player who disconnects for a moment gets the full room state from Redis when they reconnect.
