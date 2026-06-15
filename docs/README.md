# Kora Documentation

Welcome to the Kora documentation. Kora is an **open-source, self-hosted AI agent platform** built in TypeScript/Node.js. It connects to multiple LLM providers, communicates through Telegram and Email, executes real tasks with sandboxed tools, and maintains adaptive memory across sessions.

Think of it as your own AI assistant that actually *does things* — browses the web in isolated containers, runs sandboxed shell commands, sends emails, manages scheduled tasks, and learns your preferences over time.

## Features

- **Multi-Provider LLM** — OpenAI, Anthropic, and any OpenAI-compatible endpoint (Ollama, LM Studio, Qwen, vLLM)
- **Multi-Channel** — Telegram bot and Email (IMAP/SMTP & Gmail API) with extensible channel architecture
- **Adaptive Memory** — Importance-scored long-term memory, user profiling (KYU), self-evolving identity, context compaction
- **Sandboxed Execution** — Shell commands in Docker, Firejail, or macOS Seatbelt with network/filesystem restrictions
- **Browser Isolation** — Per-workspace headless browser containers with full session isolation
- **MCP Compatible** — Install and manage Model Context Protocol servers (global and per-workspace)
- **Skills** — Instruction-based skills following the [AgentSkills spec](https://agentskills.io/specification)
- **Multi-Tenant SaaS** — Per-user workspaces, Stripe billing, gift codes, usage tracking
- **Dual Architecture** — Single-process monolith for personal use, microservices for production
- **Local-First** — All data stored locally. No cloud backend required
- **Web Admin + User Portal** — Administration dashboard and self-service user portal
- **Sub-Agents** — Specialized child agents with custom tools and webhook triggers

## Quick Start

```bash
git clone https://github.com/acalatrava/kora.git
cd kora && npm install && npm run build && npm link

# Run the setup wizard
kora setup

# Start the agent
kora start
```

## Documentation Index

| Page                                  | Description                                                  |
| ------------------------------------- | ------------------------------------------------------------ |
| [Getting Started](getting-started.md) | Installation, setup wizard, first run                        |
| [Architecture](architecture.md)       | System design, components, data flow                         |
| [Configuration](configuration.md)     | settings.yml, providers.yml, channels.yml, AGENT.md          |
| [Deployment](deployment.md)           | Single-user vs multi-user, Docker Compose, scaling           |
| [Security](security.md)               | Sandboxing, browser isolation, tool approval, authentication |
| [Built-in Tools](tools.md)            | Complete tool reference with parameters and examples         |
| [Channels](channels.md)               | Telegram and Email channel setup                             |
| [MCP](mcp.md)                         | Model Context Protocol server management                     |
| [Memory System](MEMORY.md)            | Long-term memory with importance scoring                     |
| [KYU (Know Your User)](kyu.md)        | Automatic user profiling and personalization                 |
| [Agent Identity](identity.md)         | Identity system: personality and evolution                   |
| [Skills](skills.md)                   | Creating and managing skill plugins                          |
| [Scheduled Tasks](tasks.md)           | Cron-based task scheduling                                   |
| [Heartbeat](heartbeat.md)             | Periodic autonomous agent check-ins                          |
| [Sub-Agents](sub-agents.md)           | Sub-agent creation and management                            |
| [Models](models.md)                   | Model roles, fallback, per-model config                      |
| [Web Admin](web-admin.md)             | Admin dashboard at `/admin`                                  |
| [User Portal](user-portal.md)         | Self-service user portal                                     |
| [Client API](client-api.md)           | REST + WebSocket API for external clients                    |
| [Desktop Client](desktop-client.md)   | Electrobun desktop client                                    |
| [Telegram Groups](telegram-groups.md) | Groups and forum topics                                      |
| [Plugins](plugins.md)                 | Channel and knowledge connector plugins                      |
| [Troubleshooting](troubleshooting.md) | Common issues and FAQ                                        |

## Requirements

- **Node.js** >= 20
- An LLM provider API key (OpenAI, Anthropic) or a local model (Ollama, LM Studio)
- **Docker** (optional, recommended for sandboxing and browser isolation)

## License

[MIT](../LICENSE)
