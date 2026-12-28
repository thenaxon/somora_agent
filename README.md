<p align="center">
  <img src="docs/images/somora-hero.png" alt="somora.ai: Build your own AI team. Local-first agents that never forget. A glass koala in green light." />
</p>

# somora 🐨

> **Your AI team. Shared memory. Your choice of models.**
>
> Run personal AI agents on your own machine, switch between Claude, ChatGPT,
> Grok, Gemini and local models in the middle of a conversation, and let the agents
> turn what they learn into a shared long-term wiki while they sleep.
> Run. Rest. Dream.

<p align="center">
  <a href="https://somora.ai"><img src="https://img.shields.io/badge/Website-2ea44f?style=for-the-badge&logo=googlechrome&logoColor=white" alt="Website: somora.ai" /></a>
  <a href="https://docs.somora.ai"><img src="https://img.shields.io/badge/Docs-0a7ea4?style=for-the-badge&logo=readthedocs&logoColor=white" alt="Documentation: docs.somora.ai" /></a>
  <a href="https://www.npmjs.com/package/somora"><img src="https://img.shields.io/npm/v/somora?style=for-the-badge&logo=npm&label=npm&color=cb3837" alt="npm: somora" /></a>
  <a href="https://somora.ai/discord"><img src="https://img.shields.io/badge/Discord-5865F2?style=for-the-badge&logo=discord&logoColor=white" alt="Discord" /></a>
  <a href="https://x.com/somora_ai"><img src="https://img.shields.io/badge/@somora__ai-000000?style=for-the-badge&logo=x&logoColor=white" alt="X: @somora_ai" /></a>
</p>

<p align="center">
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-MIT-blue.svg" alt="License: MIT" /></a>
  <a href="https://github.com/thenaxon/somora_agent/releases"><img src="https://img.shields.io/badge/status-active%20dev-green.svg" alt="Status: active development" /></a>
  <a href="docs/setup.md#install-it"><img src="https://img.shields.io/badge/node-%E2%89%A522.22-brightgreen.svg" alt="Node 22.22 or newer" /></a>
</p>

## Install

```bash
curl -fsSL https://somora.ai/install.sh | bash
```

Linux (glibc 2.34 or newer) or macOS, as a normal user. The installer
brings what is missing, Node.js 22.22.2 or newer included, registers the
background service and starts the setup assistant:

```text
somora setup
  1  Models        connect a Claude, ChatGPT, Grok or Google AI subscription, or your own model server
  2  Web search    a Brave Search API key or your own SearXNG, so agents can search
  3  Browser       optional: a browser the agents can use (checks Chromium or Chrome)
  4  First agent   name, language, model and a backup model, then optionally a builder
  5  Memory        REM, Deep and Lucid — and where the shared wiki lives
  6  Team          who is who, once there is more than one agent
  7  Access        HTTPS through Tailscale, so phone and laptop can reach it
  8  Start + test  starts the service, sends your agent a real message, signs in the phone
```

Each step first looks at what is already there, so `somora setup` is
safe to run again, whole or one step (`somora setup access`).
`somora update` updates later. On Windows, somora runs inside WSL2
([Setup → Windows](docs/setup.md#on-windows)).

You need at least one model: a Claude, ChatGPT, SuperGrok or Google AI
subscription, or any OpenAI-compatible server such as Ollama, LM Studio,
vLLM or OpenRouter. [Setup](docs/setup.md) covers every step, installing
with npm by hand and the system requirements;
[Models](docs/models.md) has tested blocks for `config.yaml`.

Once a day somora asks somora.ai whether a newer version exists. The
request names somora's version, the system, Node and the CPU, and how
many Macs and PCs are paired through the app; `DO_NOT_TRACK=1` turns it off
([details](docs/setup.md#the-daily-update-check)).

<details>
<summary><b>Already using a coding agent?</b> Let it set up somora.</summary>

If Claude Code, Codex CLI or another agent with a terminal runs on your
machine, hand it the setup. It reads the docs, installs somora and
configures a complete instance: models, agents, a team, memory, skills
and resources. Copy this into your agent:

```text
Set up somora for me from the official repository:
https://github.com/thenaxon/somora_agent

Read the current README, then docs/setup.md, docs/models.md,
docs/agents.md, docs/team.md, docs/resources.md and docs/skills.md.
Inspect my environment, then install somora with the installer from the
README (`curl -fsSL https://somora.ai/install.sh | bash -s -- --no-setup`)
and configure it yourself instead of the interactive `somora setup`.

Aim for a complete, useful setup, not just a running server:
- Help me choose model providers and connect the CLI logins or API
  access I already have. Use the documented model configurations
  (engine, reasoning mapping, context window, capabilities, sampling,
  fallback) from docs/models.md — don't guess model IDs.
- Set up my agents and a coherent team with clear roles and
  delegation rules (docs/agents.md, docs/team.md), including one
  builder agent for coding work if I have a repository to work in
  (docs/builder.md).
- Configure the features that fit me: memory and the dream phases,
  skills, projects, scheduled tasks (sentinel), the shared browser, and
  image, video or voice generation where I have a backend for it. Explain
  optional features and what they need rather than silently skipping them.
- Connect the machines and services I want as resources
  (docs/resources.md).
- Ask concise questions for missing preferences, credentials or
  decisions.
- Verify: the server is healthy, a chat turn answers on the
  configured model, tools run, and every integration you set up
  works. Summarise what works and what still needs my input.

Preserve unrelated services and configuration. Ask before making
disruptive changes. Never invent model IDs, credentials, resources or
configuration options that the docs don't describe.
```

</details>

## See it

<a href="docs/images/somora-web-dark-2026-12-28.png"><img src="docs/images/somora-web-dark-2026-12-28.png" alt="somora web client, dark theme: chat windows of an assistant and a researcher, a builder with its task panel, and a tmux terminal on the desktop, with the taskbar below" /></a>

<a href="docs/images/somora-web-light-2026-12-28.png"><img src="docs/images/somora-web-light-2026-12-28.png" alt="somora web client, light theme: the same desktop" /></a>

<table>
  <tr>
    <td width="66%" valign="top">
      <a href="docs/images/somora-tui-2026-12-28.png"><img src="docs/images/somora-tui-2026-12-28.png" alt="somora TUI: a conversation with a tool call, a table in the answer and the status line" /></a>
    </td>
    <td width="34%" valign="top">
      <a href="docs/images/somora-mobile-2026-12-28.png"><img src="docs/images/somora-mobile-2026-12-28.png" alt="somora phone app: the agent row at the top, an agent's reply, attachment, microphone and send at the bottom" /></a>
    </td>
  </tr>
</table>

The desktop in the browser, dark and light, the terminal client and the phone app: all talk to
the same server, the same agents, the same memory.

## Why somora

- **A personal agent team.** As many agents as you want, each with its
  own character, private memory, models and tool permissions. They
  delegate to each other: one starts a sub-agent, another asks a
  colleague mid-turn, and a late answer still reaches whoever asked.
  A **builder** agent takes a repository and plans, edits, runs and tests
  for hours ([Builders](docs/builder.md)).
- **Knowledge that compounds.** Agents note facts while you chat, and
  background dream phases turn lasting ones into a shared wiki in your
  Obsidian vault. What one agent learns today, another uses next week.
- **Any model, one conversation.** Switch between Claude, ChatGPT, Grok,
  Gemini and any OpenAI-compatible model with a slash command. History
  and tools carry over: one tool set feeds all five engines.
- **Yours.** Config, memory, sessions and attachments are plain files in
  `~/.somora/`; the wiki lives in your vault. Which models and services
  your agents use is your configuration, not a default.

## What agents can do

Files, shell, tmux, the web and memory on every engine, plus, each
optional and off until configured:

- **[Skills](docs/skills.md)**: Markdown how-tos an agent loads when it needs them.
- **[Images](docs/imagegen.md) and [video](docs/videogen.md)**: made by you or your agents, in one gallery.
- **[A shared browser](docs/browser.md)**: a Chromium per agent that you can watch and take over, for a login or a 2FA prompt.
- **[Voice calls](docs/realtime-voice.md)** with an agent, and [dictation and spoken replies](docs/voice.md).
- **[Other machines](docs/resources.md)** over SSH, Linux, macOS or Windows, or a Mac or PC paired through the app, up to its screen.
- **[Projects](docs/projects.md)**: a set of paths and notes pinned to a session.
- **[Sentinel](docs/sentinel.md)**: triggers that wake an agent on a schedule or when a check script sees something happen.
- **[External agents](docs/external-agents.md)**: OpenClaw or Hermes agents in their own window, work handed over with [A2A](docs/a2a.md); editors connect through [ACP](docs/acp.md).
- **[MCP servers](docs/mcp.md)**, **[language servers](docs/lsp.md)** and **[decision models](docs/decisions.md)**.
- **[Steering](docs/api.md#steering)**: type into a running turn, and the model changes course at its next step.

Everything an agent is asked to do, by you, another agent, a timer or a
call, goes through one queue per session that every client shows.
[How it fits together](docs/index.md#how-it-fits-together).

## Clients

| Client | Open | |
|---|---|---|
| **Web** | `https://<your-host>:18737/web/` | A desktop in the browser: agent windows, terminals, wiki, media, sessions, projects, the agent's browser, an inbox; dark, light or your own theme. [Web client](docs/web.md) |
| **Phone** | `…/mobile/`, then "Add to Home Screen" | Chat, sessions, the builder's panel, voice and calls. [Mobile app](docs/mobile.md) |
| **Terminal** | `somora tui` | Multi-agent chat with full keyboard control. [TUI](docs/display.md) |

`somora key link` signs a browser or phone in, with a QR code.

Optional apps show the same desktop with chats in windows of their own,
terminals in the system's terminal and notifications, and can make the
computer a machine your agents may use:
**[Mac app](docs/mac-app.md)** (`https://somora.ai/download/mac`) and
**[Windows app](docs/windows-app.md)** (`https://somora.ai/download/windows`).
You do not need them.

Anything else talks to the server like the clients do:
[API](docs/api.md) is the HTTP, SSE and WebSocket reference.

## Documentation

Start at [docs/index.md](docs/index.md): what somora is, which page to read
for which goal, and every concept in one sentence. The same pages, rendered
and searchable: [docs.somora.ai](https://docs.somora.ai).

- **Get running:** [setup](docs/setup.md) · [models](docs/models.md) · [agents](docs/agents.md) · [team](docs/team.md) · [security](docs/security.md)
- **Memory and knowledge:** [memory](docs/memory.md) · [wiki](docs/wiki.md) · [dream phases](docs/dream-phases.md) · [compaction](docs/compaction.md) · [cache strategy](docs/cache-strategy.md)
- **What agents can do:** [tools](docs/tools.md) · [builders](docs/builder.md) · [language servers](docs/lsp.md) · [files](docs/files.md) · [tmux](docs/tmux.md) · [resources](docs/resources.md) · [skills](docs/skills.md) · [MCP servers](docs/mcp.md) · [projects](docs/projects.md) · [sentinel](docs/sentinel.md) · [browser](docs/browser.md) · [image generation](docs/imagegen.md) · [video generation](docs/videogen.md) · [decision models](docs/decisions.md) · [image handling](docs/image-handling.md) · [external agents](docs/external-agents.md) · [A2A](docs/a2a.md)
- **Clients and API:** [web](docs/web.md) · [mobile](docs/mobile.md) · [Mac app](docs/mac-app.md) · [Windows app](docs/windows-app.md) · [TUI display](docs/display.md) · [voice](docs/voice.md) · [realtime voice](docs/realtime-voice.md) · [editors (ACP)](docs/acp.md) · [API](docs/api.md)
- **Models in detail:** [thinking](docs/thinking.md) · [sampling](docs/sampling.md)

## Contributing

Contributions are welcome. [CONTRIBUTING.md](CONTRIBUTING.md) says how to
report bugs, propose ideas and send pull requests. Security problems are
reported privately: [SECURITY.md](.github/SECURITY.md). What changed in
each version is in the
[release notes](https://github.com/thenaxon/somora_agent/releases).

## License

[MIT](LICENSE).

---

🐨 *somora — patient, slow, with very good memory.*
