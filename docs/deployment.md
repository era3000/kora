# Deployment Architecture

Kora is designed to run in two modes: a zero-config single-user setup and a horizontally scalable multi-user deployment. This document covers both modes, the service topology, and how to operate the system in production.

---

## Deployment Modes

### Single-User Mode (Default)

Everything runs in a single Node.js process with no external dependencies:

- **Database**: SQLite (file-based, stored under `KORA_STORAGE_PATH`)
- **Session / Rate-limit state**: In-memory
- **Event bus**: In-process `EventEmitter`
- **Startup**: Just run `kora start`

This is the recommended mode for personal use, local development, and self-hosting for a single user.

### Multi-User Mode (Microservices)

For teams or multi-tenant deployments, Kora decomposes into independently scalable services:

- **Database**: PostgreSQL (shared, durable)
- **Message bus / Session store / Rate limiting**: Redis
- **Worker processes**: Horizontally scalable agent workers
- **Channel services**: Independent long-running processes per channel

Each service is packaged in a Docker container and orchestrated via Docker Compose (or any container runtime).

---

## Architecture Diagram

```mermaid
graph TB
  subgraph gateway [API Gateway / Reverse Proxy]
    Nginx[nginx]
  end

  subgraph web [Web Tier]
    WebServer["Web Server (stateless)\nAdmin + Portal + API"]
  end

  subgraph workers [Worker Tier]
    Worker1["Agent Worker 1"]
    Worker2["Agent Worker 2"]
    WorkerN["Agent Worker N"]
  end

  subgraph mcpservice [MCP Service]
    MCP["MCP Service\nstdio servers over HTTP"]
  end

  subgraph services [Services]
    Telegram["Telegram Channel"]
    Scheduler["Scheduler + Heartbeat"]
    MailIndexer["Mail Indexer"]
  end

  subgraph data [Data Layer]
    PostgreSQL[(PostgreSQL)]
    Redis[(Redis)]
  end

  Nginx --> WebServer
  WebServer -->|"job queue"| Redis
  Redis -->|"pick job"| Worker1
  Redis -->|"pick job"| Worker2
  Redis -->|"pick job"| WorkerN
  Telegram -->|"enqueue event"| Redis
  Scheduler -->|"enqueue event"| Redis
  Worker1 -->|"HTTP tool calls"| MCP
  Worker2 -->|"HTTP tool calls"| MCP
  WorkerN -->|"HTTP tool calls"| MCP
  Worker1 --> PostgreSQL
  Worker2 --> PostgreSQL
  WorkerN --> PostgreSQL
  WebServer --> PostgreSQL
  WebServer --> Redis
  MailIndexer --> PostgreSQL
```

The **Web Server** is fully stateless: session data lives in Redis, so multiple replicas can sit behind a load balancer. **Agent Workers** pull jobs from a Redis queue and run the dispatcher and LLM pipeline independently. **Channel services** (Telegram, Scheduler, Mail Indexer) are long-running singletons that enqueue events into Redis for workers to process. The **MCP Service** runs global/admin stdio MCP servers in an isolated Docker container, exposing them over HTTP so workers can make tool calls without managing local processes.

---

## Quick Start (Docker Compose)

A ready-to-use Compose file is provided at the repository root:

```
docker-compose.multiuser.yml
```

### Required environment variables

| Variable            | Example                    |
| ------------------- | -------------------------- |
| `POSTGRES_PASSWORD` | `mysecretpassword`         |
| `KORA_BASE_URL`     | `https://kora.example.com` |

### Optional variables

| Variable                 | Default                       | Description                                                    |
| ------------------------ | ----------------------------- | -------------------------------------------------------------- |
| `WEB_REPLICAS`           | `1`                           | Number of web server replicas                                  |
| `WORKER_REPLICAS`        | `2`                           | Number of agent worker replicas                                |
| `CLOAKBROWSER_ISOLATION` | —                             | Set to `container` for per-workspace browser isolation         |
| `CLOAKBROWSER_NETWORK`   | —                             | Docker network for browser containers (e.g., `myproject_kora`) |
| `CLOAKBROWSER_IMAGE`     | `cloakhq/cloakbrowser:latest` | Browser container image                                        |

### Start the stack

```bash
docker compose -f docker-compose.multiuser.yml up -d
```

### Scale workers on the fly

```bash
docker compose -f docker-compose.multiuser.yml up -d --scale worker=4
```

---

## Environment Variables

| Variable            | Required    | Default           | Description                                                             |
| ------------------- | ----------- | ----------------- | ----------------------------------------------------------------------- |
| `DATABASE_URL`      | Multi-user  | -                 | PostgreSQL connection string (e.g. `postgres://user:pass@host:5432/db`) |
| `REDIS_URL`         | Multi-user  | -                 | Redis connection URL (e.g. `redis://host:6379`)                         |
| `MCP_SERVICE_URL`   | Multi-user  | `http://mcp:3130` | URL of the dedicated MCP service for stdio servers                      |
| `KORA_STORAGE_PATH` | No          | `~/.kora`         | Base path for config, skills, and workspace files                       |
| `KORA_BASE_URL`     | Recommended | -                 | Public URL for the web server (used for links and callbacks)            |

In single-user mode, `DATABASE_URL` and `REDIS_URL` are not required. The system automatically falls back to SQLite and in-process primitives.

---

## Services Reference

Each service maps to a CLI command and can be run as an independent container or process.

| Service      | CLI Command             | Description                                               | Depends On                     |
| ------------ | ----------------------- | --------------------------------------------------------- | ------------------------------ |
| Web Server   | `kora web`              | HTTP/WS server, admin panel, user portal, client API      | PostgreSQL, Redis              |
| MCP Service  | `kora mcp-service`      | Runs global/admin stdio MCP servers, exposes via HTTP API | —                              |
| Agent Worker | `kora worker`           | Picks jobs from Redis queue, runs dispatcher + LLM        | PostgreSQL, Redis, MCP Service |
| Telegram     | `kora channel telegram` | Polls Telegram API, enqueues events to Redis              | PostgreSQL, Redis              |
| Scheduler    | `kora scheduler`        | Runs cron jobs and heartbeat, enqueues to Redis           | PostgreSQL, Redis              |
| Mail Indexer | `kora mail-indexer`     | Background email indexing for RAG                         | PostgreSQL                     |

---

## MCP Service

The MCP Service is a dedicated Docker container that runs global and admin-configured stdio MCP servers, exposing them to workers via an HTTP API. This isolates long-running stdio processes from the worker containers and allows horizontal scaling of workers without duplicating MCP server instances.

- **Dockerfile**: `Dockerfile.mcp` (at the repository root)
- **Default URL**: `http://mcp:3130` (configurable via `MCP_SERVICE_URL`)
- **Protocol**: Workers send tool-call requests over HTTP; the MCP Service translates them into stdio communication with the underlying MCP server processes
- **Scope**: Only global/admin stdio MCP servers run here. User/workspace SSE MCP servers connect directly from workers.

In Docker Compose, the `mcp` service is built from `Dockerfile.mcp` and workers depend on it:

```yaml
mcp:
  build:
    context: .
    dockerfile: Dockerfile.mcp
  restart: unless-stopped
```

---

## Scaling Guide

- **Web servers** -- Stateless by design. Run N replicas behind a load balancer (nginx, Traefik, cloud LB). Session and rate-limit state is stored in Redis, so any replica can handle any request.

- **Agent workers** -- Each worker picks one job at a time from the Redis queue. Add more workers to increase throughput:

```bash
docker compose -f docker-compose.multiuser.yml up -d --scale worker=N
```

- **Telegram** -- Only one instance should run at a time. Telegram's long-polling API does not support concurrent consumers for the same bot token.

- **Scheduler** -- Only one instance should run to avoid duplicate cron executions.

- **Mail Indexer** -- Only one instance per workspace to prevent duplicate indexing.

---

## Database Migration

To migrate from SQLite (single-user) to PostgreSQL (multi-user), use the provided migration script:

```
scripts/migrate-sqlite-to-pg.ts
```

The script reads all tables from the existing SQLite database and inserts the data into a PostgreSQL instance.

### Prerequisites

- A running PostgreSQL instance with the target database created.
- The `DATABASE_URL` environment variable pointing to the target PostgreSQL.

### Run the migration

```bash
npx tsx scripts/migrate-sqlite-to-pg.ts
```

---

## Phase 0 Optimizations

These optimizations are active in both deployment modes, including single-user:

- **SQLite Worker Thread** -- All database operations run in a dedicated worker thread, preventing I/O from blocking the main event loop.

- **Embedding Worker Thread** -- Local ML inference (vector embeddings) is offloaded to a separate worker thread so it does not interfere with request handling.

- **HTTP Request Timeout** -- Incoming HTTP requests are subject to a timeout (default 30 seconds) to prevent hanging connections from consuming resources.

- **LLM Concurrency Limiter** -- Limits the number of parallel outbound LLM API calls. Configurable via `llmConcurrency` in `settings.yml`. Defaults to 10 in multi-user mode.
