<p align="center">
  <h1 align="center">Kora</h1>
  <p align="center">
    <strong>Self-hosted AI agent platform with multi-channel support</strong>
  </p>
  <p align="center">
    <a href="#quick-start">Quick Start</a> &middot;
    <a href="docs/">Documentation</a> &middot;
    <a href="#features">Features</a> &middot;
    <a href="#managed-kora">Managed Kora</a> &middot;
    <a href="#multi-user-deployment">Multi-User</a> &middot;
    <a href="#contributing">Contributing</a>
  </p>
  <p align="center">
    <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue.svg" alt="MIT License"></a>
    <img src="https://img.shields.io/badge/node-%3E%3D20-brightgreen.svg" alt="Node.js >= 20">
    <img src="https://img.shields.io/badge/TypeScript-5.x-blue.svg" alt="TypeScript">
  </p>
</p>

---

Run your own AI assistant — or offer it as a SaaS — that connects to Telegram, Email, and more. Kora is a fully self-hosted, privacy-first AI agent platform with adaptive memory, sandboxed tool execution, per-user workspace isolation, and support for multiple LLM providers.

## Features

- **Multi-Provider LLM** — OpenAI, Anthropic, and any OpenAI-compatible endpoint (Ollama, LM Studio, Qwen, vLLM)
- **Multi-Channel** — Telegram bot, Email (IMAP/SMTP & Gmail API). Architecture supports additional channels
- **Adaptive Memory** — Importance-scored long-term memory with recency weighting, user profiling (KYU), self-evolving identity, and automatic post-session consolidation. Designed to reduce context rot.
- **Sandboxed Execution** — Shell commands run in isolated containers (Docker, Firejail, or macOS Seatbelt) with network/filesystem restrictions
- **Browser Isolation** — Per-workspace headless browser containers with full cookie/session isolation between users
- **MCP Compatible** — Install and manage [Model Context Protocol](https://modelcontextprotocol.io/) servers. Global (admin) and per-workspace (user) scopes
- **Skills** — Extensible instruction-based skills following the [AgentSkills spec](https://agentskills.io/specification)
- **Multi-Tenant SaaS** — Per-user workspaces, Stripe billing, gift codes, usage tracking, self-service portal
- **Dual Architecture** — Single-process monolith for personal use, decomposable microservices for production scale
- **Local-First** — All data stored locally. SQLite for single-user, PostgreSQL for multi-user. No cloud backend required
- **Web Admin + User Portal** — Full administration dashboard and self-service user portal with real-time activity streaming
- **Task Scheduler** — Cron-based per-workspace task scheduling
- **Mail Delegation** — Agent reads/sends user email (Gmail OAuth or IMAP/SMTP) with configurable permissions
- **Calendar** — Connect Google Calendar (OAuth2) or CalDAV and manage events with approval-gated write actions
- **Home Assistant** — Optional MQTT integration to appear as a device in HA
- **Sub-Agents** — Create specialized sub-agents with custom tools, permissions, and webhook triggers

## How Kora is different

Kora is not just a chat assistant or a single-agent runtime.

It is a self-hosted agent workspace designed to run real tools safely: shell commands, browser sessions, email delegation, calendar actions, MCP servers, scheduled jobs, skills, and sub-agents — all scoped per workspace.

Where many agent projects focus on chat-first automation or self-improving behavior, Kora focuses on operational control:

- per-user workspace isolation
- sandboxed shell execution
- isolated browser containers
- approval-gated sensitive actions
- admin and user portals
- multi-user deployment
- local-first storage
- MCP and skills as first-class extensions

## Managed Kora

Kora is open source and can be fully self-hosted under the MIT license.

If you prefer not to manage servers, Docker, OAuth, email delivery, backups, browser isolation, updates, or security hardening yourself, we can host and operate Kora for you.

Managed Kora can include:

- Hosted multi-user instance
- Initial setup and configuration
- Telegram, Email and Calendar integration
- Browser and sandbox isolation
- Backups and updates
- Monitoring and basic incident response
- Security hardening
- Priority support
- Custom integrations

For teams or companies that need full control, we can also help deploy Kora on your own infrastructure.

## Quick Start

### Prerequisites

- **Node.js** >= 20
- An LLM provider API key (OpenAI, Anthropic) or a local model (Ollama, LM Studio)

### Install from source

```bash
git clone https://github.com/acalatrava/kora.git
cd kora
npm install
npm run build
npm link
```

### Run

```bash
# Interactive setup wizard
kora setup

# Start the agent
kora start
```

The setup wizard guides you through:

1. Choosing a storage path (default `~/.kora`)
2. Configuring LLM provider(s) and API keys
3. Setting up Telegram bot token (optional)
4. Configuring email channels (optional)
5. Enabling/disabling tools
6. Running diagnostics

```bash
# Check your environment
kora doctor
```

## Architecture

Kora runs in two modes:

### Single-User (default)

Everything in one Node.js process. SQLite, in-memory state, zero external dependencies. Just `kora start`.

### Multi-User (scalable)

Decomposes into microservices: stateless web servers, horizontally scalable agent workers, and independent channel/scheduler/indexer services. PostgreSQL + Redis for shared state and job queues.

```
                         ┌─────────┐
                         │  Nginx  │
                         └────┬────┘
                              │
                    ┌─────────┴─────────┐
                    │   Web Server(s)   │  ← stateless, scalable
                    └─────────┬─────────┘
                              │
               ┌──────────────┼──────────────┐
               │              │              │
         ┌─────┴─────┐   ┌────┴────┐   ┌─────┴─────┐
         │  Worker 1 │   │Worker 2 │   │ Worker N  │  ← horizontally scalable
         └─────┬─────┘   └────┬────┘   └─────┬─────┘
               │              │              │
         ┌─────┴──────────────┴──────────────┴─────┐
         │               Redis Queue               │
         └────────────────────┬────────────────────┘
                              │
         ┌────────┬───────────┼───────────┬──────────┐
         │        │           │           │          │
      Telegram   Email    Scheduler   MCP Service   Mail Indexer
```

### Storage Layout

```
~/.kora/
├── config/
│   ├── AGENT.md          # Agent personality & system prompt
│   ├── providers.yml     # LLM provider configs
│   ├── channels.yml      # Channel configs (Telegram, Email)
│   └── settings.yml      # General settings
├── skills/               # Installed skills
├── workspaces/
│   └── <workspace_id>/
│       ├── MEMORY.md     # Long-term memory (importance-scored)
│       ├── KYU.md        # User profile (preferences, goals)
│       ├── IDENTITY.md   # Agent identity (evolves over time)
│       ├── AGENT.md      # Per-workspace agent instructions
│       ├── work/         # Sandboxed working directory
│       ├── skills/       # User-created skills
│       └── agents/       # Sub-agent instances
└── logs/
```

### Project Structure

```
src/
├── core/               # Config, DB, workspace, identity, memory, dispatcher, router
├── providers/          # LLM providers (OpenAI, Anthropic, OpenAI-compatible)
├── channels/           # Communication channels (Telegram, Email, Gmail)
├── skills_runtime/     # Skill loader and registry
├── tasks/              # Scheduler, store, executor
├── tools/              # Built-in tools (browser, shell, mail, search, scheduler, HA)
├── mcp/                # MCP client/manager (global + workspace-scoped)
├── billing/            # Stripe integration, usage tracking, gift codes
├── web_admin/          # Admin panel (served at /admin)
├── web_portal/         # User portal (served at /)
├── worker/             # Microservice entry points (worker, telegram, scheduler, etc.)
└── cli/                # CLI commands + TUI setup wizard
```

## Memory & Context

Kora uses a multi-layered memory architecture that prevents context rot and maintains continuity across sessions:

| Layer                  | File          | Purpose                                        |
| ---------------------- | ------------- | ---------------------------------------------- |
| **Long-term Memory**   | `MEMORY.md`   | Facts, preferences, decisions, project context |
| **User Profile (KYU)** | `KYU.md`      | Personality, communication style, goals        |
| **Agent Identity**     | `IDENTITY.md` | Agent personality and behavioral traits        |
| **Agent Instructions** | `AGENT.md`    | Custom system prompt (admin-configured)        |

**How it prevents memory rot:**

- **Importance scoring** — Memory entries are scored by content type (preferences and configs score highest) and recency (90-day decay). Only top-scoring entries are injected into the prompt
- **Automatic consolidation** — Post-session cleanup agent merges duplicates, removes stale data, targets < 30 active entries
- **Context compaction** — When conversation history nears the token limit, older messages are summarized with explicit preservation of exact values (names, paths, versions, pending tasks)
- **Separated concerns** — User profile (KYU) is maintained separately from factual memory, preventing personality data from being diluted

See [Memory System](docs/MEMORY.md), [KYU](docs/kyu.md), and [Architecture](docs/architecture.md).

## Built-in Tools

| Tool                                    | Description                                                                       |
| --------------------------------------- | --------------------------------------------------------------------------------- |
| `scheduler_*`                           | Create, list, pause, resume, run, delete scheduled tasks                          |
| `mail_send` / `mail_list` / `mail_read` | Send/receive email via the bot's own channel                                      |
| `mail_delegation_*`                     | Read/send user email via delegated accounts (Gmail/IMAP)                          |
| `calendar_*`                            | List calendars/events and manage events (Google Calendar / CalDAV)                |
| `browser_*`                             | Navigate, screenshot, extract text, click, fill forms (isolated headless browser) |
| `web_search` / `web_fetch`              | Search the web (Brave API) and fetch page content                                 |
| `shell_exec`                            | Execute sandboxed shell commands                                                  |
| `file_*`                                | Read, write, list, edit, delete files (workspace-scoped)                          |
| `ha_*`                                  | Home Assistant integration via MQTT                                               |
| `mcp_*`                                 | Install and manage MCP servers                                                    |
| `subagent_*`                            | Create and manage sub-agents                                                      |
| `memory_*` / `settings_*`               | Store memories and update settings                                                |
| `skill_*`                               | List, read, install, create, remove skills                                        |

Tools are toggled per-workspace. When the total count exceeds 15, a dynamic **ToolCatalog** activates — the agent uses `find_tools` to discover and load tools on demand.

## Security

Kora is built with defense-in-depth:

- **Sandboxed shell** — Commands run in Docker containers, Firejail, or macOS Seatbelt with network/filesystem restrictions
- **Browser isolation** — Per-workspace headless browser containers (Docker) with full session isolation
- **Tool approval** — Sensitive tools (shell, settings, MCP install/remove, mail delegation send/reply, calendar write actions) require explicit user approval
- **Path traversal prevention** — All file operations validate against `allowedPaths` with symlink resolution
- **Workspace isolation** — Every DB query and file operation is scoped to the user's workspace
- **Rate limiting** — Per-IP, per-user, and per-endpoint rate limiting on all API surfaces
- **CSRF protection** — All state-changing portal requests are CSRF-protected
- **Security headers** — HSTS, CSP, X-Frame-Options DENY, X-Content-Type-Options, Permissions-Policy
- **2FA** — TOTP and WebAuthn/Passkey support for admin and portal
- **Environment isolation** — Sandboxed processes receive only whitelisted env vars; secrets are never leaked

See [Security](docs/security.md) for the full reference.

## Hosting & Professional Services

Kora can be deployed by you, or operated for you.

Available commercial services may include managed hosting, self-hosted installation, production hardening, private deployments, custom tools, MCP integrations, workflow automation, and support.

The open-source version remains fully available under the MIT license.

## Multi-User Deployment

### Docker Compose (recommended)

```bash
git clone https://github.com/acalatrava/kora.git
cd kora

# Set required variables
export POSTGRES_PASSWORD=mysecretpassword
export KORA_BASE_URL=https://kora.example.com

# Start the full stack
docker compose -f docker-compose.multiuser.yml up -d

# Scale agent workers
docker compose -f docker-compose.multiuser.yml up -d --scale worker=4
```

**Services:** PostgreSQL, Redis, Nginx, Web Server (stateless), MCP Service, Agent Workers (scalable), Telegram, Scheduler, Email, Mail Indexer.

### Key Environment Variables

| Variable                 | Required | Description                                            |
| ------------------------ | -------- | ------------------------------------------------------ |
| `POSTGRES_PASSWORD`      | Yes      | PostgreSQL password                                    |
| `KORA_BASE_URL`          | Yes      | Public URL for callbacks and links                     |
| `DATABASE_URL`           | Auto     | PostgreSQL connection string                           |
| `REDIS_URL`              | Auto     | Redis connection URL                                   |
| `CLOAKBROWSER_ISOLATION` | No       | Set to `container` for per-workspace browser isolation |
| `CLOAKBROWSER_NETWORK`   | No       | Docker network for browser containers                  |
| `SANDBOX_DOCKER_VOLUME`  | No       | Named volume for sandbox workspace mounts              |
| `MCP_SERVICE_URL`        | Auto     | URL of the dedicated MCP service                       |

### Stripe Billing (optional)

```bash
STRIPE_SECRET_KEY=sk_live_...
STRIPE_WEBHOOK_SECRET=whsec_...
STRIPE_PRICE_ID=price_...
```

### Gift Codes

Kora includes a gift code system for granting time-limited access without Stripe. Create codes in the admin panel (single-use or multi-use, with configurable duration). Users redeem via `/redeem CODE` in Telegram.

See [Deployment Guide](docs/deployment.md) for the full reference.

## Web Interfaces

| Interface       | URL      | Purpose                                                                               |
| --------------- | -------- | ------------------------------------------------------------------------------------- |
| **Admin Panel** | `/admin` | System administration, audit logs, tasks, configuration                               |
| **User Portal** | `/`      | Self-service: tools, MCP servers, skills, models, mail delegation, activity dashboard |

In single-user mode, `/` redirects to `/admin`.

## Skills

Skills follow the [AgentSkills spec](https://agentskills.io/specification) — a `SKILL.md` file with YAML frontmatter + markdown instructions, plus optional `scripts/`, `references/`, and `assets/` directories.

```markdown
---
name: my-skill
description: Does something useful. Use when the user asks about X.
metadata:
  author: your-name
  version: "1.0"
---

# My Skill

Instructions for the agent on how to use this skill.
```

The agent manages skills via built-in tools: `skill_list`, `skill_read`, `skill_create`, `skill_update`, `skill_remove`.

## CLI Reference

| Command                                     | Description                            |
| ------------------------------------------- | -------------------------------------- |
| `kora setup`                                | Interactive setup wizard               |
| `kora start`                                | Start the agent (single-user mode)     |
| `kora doctor`                               | Run diagnostic checks                  |
| `kora reset-admin`                          | Reset admin credentials                |
| `kora web`                                  | Web-only server (admin + portal + API) |
| `kora worker`                               | Agent worker process                   |
| `kora channel telegram`                     | Telegram channel service               |
| `kora channel email`                        | Email channel service                  |
| `kora scheduler`                            | Scheduler + heartbeat service          |
| `kora mcp-service`                          | Dedicated MCP service                  |
| `kora mail-indexer`                         | Mail indexer service                   |
| `kora service install\|start\|stop\|status` | System service management              |

## Development

```bash
npm run dev       # Run with tsx (hot reload)
npm run build     # Compile TypeScript
npm run lint      # Run ESLint
npm test          # Run tests
```

### Local multi-user development

```bash
# Start PostgreSQL and Redis
docker compose -f docker-compose.multiuser.yml up postgres redis -d

# Run with local DB
DATABASE_URL=postgres://kora:changeme@localhost:5432/kora \
REDIS_URL=redis://localhost:6379 \
npm run dev
```

## Documentation

Full documentation is available in the [`docs/`](docs/) directory:

- [Getting Started](docs/getting-started.md)
- [Configuration](docs/configuration.md)
- [Architecture](docs/architecture.md)
- [Deployment](docs/deployment.md)
- [Tools Reference](docs/tools.md)
- [Security](docs/security.md)
- [Memory System](docs/MEMORY.md)
- [Channels](docs/channels.md)
- [MCP](docs/mcp.md)
- [Skills](docs/skills.md)
- [Sub-Agents](docs/sub-agents.md)
- [Web Admin](docs/web-admin.md)
- [User Portal](docs/user-portal.md)
- [Tasks](docs/tasks.md)
- [Desktop Client](docs/desktop-client.md)
- [Troubleshooting](docs/troubleshooting.md)

## Contributing

Contributions are welcome. Please open an issue first to discuss what you'd like to change.

1. Fork the repository
2. Create your feature branch (`git checkout -b feature/my-feature`)
3. Commit your changes (`git commit -m 'Add my feature'`)
4. Push to the branch (`git push origin feature/my-feature`)
5. Open a Pull Request

## License

[MIT](LICENSE)
