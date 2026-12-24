# Agent Village

[![License: MIT](https://img.shields.io/badge/license-MIT-green.svg)](LICENSE)
![Python 3.11+](https://img.shields.io/badge/python-3.11%2B-blue.svg)
![Dependencies: none](https://img.shields.io/badge/dependencies-none-brightgreen.svg)

**A blocky, isometric pixel village that shows what your Claude Code sessions are doing.**

Each neighbourhood (`~/work`, `~/hobby`, …) is a street, each project folder is a house, each
live session is a villager, and each active subagent is a baby villager running around the
yard. When a session needs you, its villager starts hopping under a red `!`, so you can see it
in a glance instead of checking every terminal.

![Agent Village at night: one Claude Code session working at the furnace in front of its project's house, with its subagents gathered around it as baby villagers](docs/screenshot.png)

- **Zero dependencies:** the Python standard library and a browser. No build step, no `npm install`.
- **Read-only:** it reads files Claude Code already writes and never changes them.
- **Local-only:** it binds to `127.0.0.1`, sends nothing anywhere and loads nothing from a CDN.

> **Harness support:** Agent Village is currently built for [Claude Code](https://claude.com/claude-code)
> as its only harness. Support for [OpenCode](https://opencode.ai) is planned; see the [roadmap](#roadmap).

## Contents

- [Quick start](#quick-start)
- [Usage](#usage)
- [What the villagers are doing](#what-the-villagers-are-doing)
- [How it works](#how-it-works)
- [Privacy and security](#privacy-and-security)
- [Limitations](#limitations)
- [Development](#development)
- [Roadmap](#roadmap)
- [Contributing](#contributing)
- [License](#license)

## Quick start

Requirements: Python 3.11 or newer, a modern browser, and [Claude Code](https://claude.com/claude-code)
running on the same machine.

```sh
git clone https://github.com/magdapoppins/village.git
cd village
python3 server.py --open
```

The village opens at <http://127.0.0.1:4777>. Start a Claude Code session in any folder and a
villager will appear within a couple of seconds.

## Usage

```
python3 server.py [--port PORT] [--open]
```

| Option | Default | Description |
|---|---|---|
| `--port PORT` | `4777` | Port to listen on (always on `127.0.0.1`). |
| `--open` | off | Open the village in your default browser. |

| Environment variable | Default | Description |
|---|---|---|
| `CLAUDE_CONFIG_DIR` | `~/.claude` | Where to find Claude Code's session registry and transcripts. |

If the port is already taken, the server prints the address (where the village may already be
running) and exits; with `--open` it still opens that address in your browser.

**In the browser:** drag to move around, scroll or use `+`/`−` to zoom, and **Fit** to frame
the streets again. **Sky** cycles between following your clock (dusk from 18:00, night from
21:00 to 05:00, dawn until 08:00), always day and always night; your choice is remembered in
this browser. Click a villager for details. The tab title shows how many villagers need you or
have asked you something.

## What the villagers are doing

| Villager | Meaning |
|---|---|
| At a crafting table | editing files (Edit, Write) and any other tool |
| At a bookshelf, with glyphs floating off it | reading or searching (Read, Grep, Glob, LS) |
| At a lit furnace | running shell commands (Bash, PowerShell) |
| At a cartography table | web lookups (WebFetch, WebSearch) |
| At a barrel | calling an MCP tool (Notion, Slack, Chrome, …) |
| Hopping, red `!`, lantern glow | **needs you**: probably a permission prompt |
| Yellow `?` | its last reply ended with a question |
| Eyes closed, `z`s floating up | idle |

Lit windows mean someone is home; chimney smoke means someone in that house is working.
Projects you used in the last 7 days keep their house even when nobody is home. Speech
bubbles are drawn above houses and trees, so a villager who needs you is never hidden behind
scenery.

Each house has three workstations, so the first three villagers in a house get one and any
others just stand in the yard. Up to four subagents per session are drawn as babies.

## How it works

```
~/.claude/sessions/<pid>.json ──┐
                                ├─► server.py ──► GET /api/village ──► static/village.js ──► <canvas>
~/.claude/projects/**/*.jsonl ──┘   (stdlib HTTP)    (polled every 2s)    (isometric renderer)
```

`server.py` reads two things Claude Code already writes:

- **`~/.claude/sessions/<pid>.json`:** the live session registry (name, folder, busy/idle).
  Sessions whose process has exited are skipped. The `*.key` files next to the registry
  hold secrets and are never opened.
- **The last 256 KB of each session's transcript** in `~/.claude/projects/`: the session
  title, git branch, latest tool call, and whether a tool call is still waiting for a result.
  Transcripts are cached by modification time and size, so idle sessions cost almost nothing.

The page polls `/api/village` every 2 seconds and draws everything on a canvas. Block
textures are generated in code (8×8 per face, mapped onto isometric faces) and drawn back to
front, so nearer houses and trees correctly cover anything behind them. Neighbourhoods are
laid out as streets with low fields and ponds between them, which keeps every yard in view.

| File | Purpose |
|---|---|
| `server.py` | Reads the session data and serves the API and static files. |
| `static/index.html` | Page shell: canvas, controls and villager list. |
| `static/village.js` | Isometric renderer, animation and UI. |
| `static/style.css` | Styles. |
| `test_server.py` | Tests, using synthetic sessions only. |

## Privacy and security

Your session list can reveal what you are working on, so the server is deliberately narrow:

- Listens on `127.0.0.1` only, and rejects requests whose `Host` header isn't
  `127.0.0.1` or `localhost`. This stops a malicious web page from using DNS rebinding to
  read your session list through your browser.
- Serves a fixed allowlist of static files; there is no path from a URL to an arbitrary file.
- Sends nothing anywhere and loads nothing from CDNs
  (`Content-Security-Policy: default-src 'self'; frame-ancestors 'none'`).
- Never exposes your prompts, Claude's replies, shell commands or file contents. The local
  API returns session metadata only: names, titles, status, project paths, git branches,
  the current tool with a file name or the tool's own short description, and timestamps.
- Never writes inside `~/.claude`.

Found a security problem? Please report it privately through the repository's
[security advisories](https://docs.github.com/en/code-security/security-advisories/guidance-on-reporting-and-writing-information-about-vulnerabilities/privately-reporting-a-security-vulnerability)
rather than in a public issue.

## Limitations

- **"Needs you" is a guess:** a tool call that has been open for more than 30 seconds while
  the session is busy. A slow test run can trigger it falsely. Subagent and monitor calls,
  which legitimately run for minutes, are excluded.
- **Claude Code on this machine only.** claude.ai and desktop-app chats leave nothing local
  to read.
- It depends on Claude Code's on-disk formats, which are internal and may change between
  releases. If villagers stop appearing after an update, please open an issue.

## Development

There is nothing to install. Run the tests with:

```sh
python3 -m unittest -v
```

The tests build a fake `~/.claude` in a temporary directory with synthetic sessions and
transcripts. Please keep it that way: never add real transcripts or session files to the
repository, since they contain your prompts and file paths.

## Roadmap

- **OpenCode harness support,** through an OpenCode plugin that sends session events
  (status, tool calls, permission prompts, questions, subagents) to the server. OpenCode
  reports permission prompts directly, so its villagers would get an exact "needs you" signal.
- Optional Claude Code hooks (`Notification`, `Stop`, `PreToolUse`) posting to the server,
  for an exact "waiting for permission" signal and instant updates.
- Villagers walk between houses when a session changes folder.
- Click a villager to focus its terminal.

## Contributing

Issues and pull requests are welcome. For anything larger than a small fix, please open an
issue first so we can agree on the approach.

- Keep it dependency-free: standard library on the server, plain JavaScript in the browser.
- Add or update tests in `test_server.py` for server changes, using synthetic data.
- Keep the privacy guarantees above intact; changes that expose more of a session's
  content need a strong reason.

## License

[MIT](LICENSE)
