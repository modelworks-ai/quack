<p align="center">
  <img src="assets/logo.png" alt="xrouter" width="480">
</p>

# xrouter

xrouter connects [ModelWorks](https://modelworks.ai) circuits to AI coding agents like [OpenCode](https://opencode.ai) — routing direct to high-performance datacenters, **on your own machine**.

## Why xrouter

- **Direct from the datacenter.** ModelWorks routes straight to the high-performance datacenters actually running the model — there's no aggregator in the middle marking up upstream prices. Routing is transparent: you see the exact circuit that served each request, and what it cost, at the datacenter's own price. When there are savings, they're passed on to you — not pocketed as a routing margin the way aggregator platforms like OpenRouter take a cut on top of provider pricing.
- **Private by architecture.** Everything runs on your computer. The proxy is a `localhost`-only process, OAuth credentials live in your global config home (`chmod 0600`), and your auth token is injected by the proxy at request time — it never appears in agent configs, project files, or `--print` output. Run history stays on your disk as metadata only; no request or response bodies are ever stored.
- **Cheaper by design.** An optional local input optimizer (`llmtrim`) compacts request bodies before they're sent — the same work for fewer billed tokens, executed locally in WebAssembly with no extra service or network call. Routing strategies (`cheapest`, `balanced`, …) pick the best-priced circuit in a family, and every run is recorded with its true cost, tokens, and timing, so savings are measured rather than guessed. The metrics classify every turn honestly — optimizer-served vs. passthrough — so a "saving" only counts when the optimizer actually served the turn.
- **Transparent, not a black box.** Open source. The model catalog is a bundled, inspectable manifest resolved against live public pricing and stats. The exact config injected into your agent can be printed and audited (`xrouter agent opencode --print`). And xrouter appends to your agent setup — it never silently replaces your existing providers, plugins, or settings.

## What it does

Under the hood, it:

- **Authenticates** via OAuth (browser-based login to your ModelWorks account)
- **Bundles a catalog** of models and circuits — no per-project setup required
- **Routes** a model family (e.g. `deepseek-v4.1-flash`) to the best circuit using a strategy — `cheapest`, `fastest`, `balanced`, … — or pins a specific circuit
- **Proxies** all requests through a local HTTP server that injects your auth token — so it never appears in config files or `--print` output
- **Appends** a `modelworks` provider and the ModelWorks x.MCP server to OpenCode without removing your existing providers or plugins
- **Records** every circuit run to the global config home `runs/` — status, cost in credits, tokens, timing — a per-run price ledger on your own disk, so what cheaper routing and the input optimizer save is measured per run, not guessed from a vendor's aggregate dashboard (`xrouter agent history`, `xrouter wallet`)

## Install

**npm:**

```bash
npm i -g @modelworks/xrouter
```

Requires Node 18+.

**curl (no npm required):**

```bash
curl -fsSL https://raw.githubusercontent.com/modelworks-ai/quack/main/install/install.sh | bash
```

Downloads xrouter to `~/.xrouter/`. If Node 18+ isn't installed, the script automatically downloads a bundled Node binary.

## Quick start

```bash
# 1. Log in (opens browser for OAuth)
xrouter auth login

# 2. Launch OpenCode (auto-creates the global config home on first run)
cd my-project
xrouter
```

In OpenCode, run `/models`. Under the **ModelWorks** provider you'll see:

```text
[DeepSeek V4.1 Flash] Auto Route
[DeepSeek V4.1 Flash] openscale/deepseek-v41-flash
[DeepSeek V4.1 Flash] novita/deepseek-v41-flash
```

`Auto Route` is a virtual model: when the proxy sees it, it routes to an available circuit in that family. Pinned circuits use `[Family] <repo_handle>/<repo_name>`.

To inspect a circuit:

```bash
xrouter models describe c-v9aqpu1yzmqyc99yuuhfb7d4
```

## First-run setup

`xrouter init` runs the setup wizard:

1. **Log in** to your ModelWorks account (inline OAuth, skipped when already logged in)
2. **Default model** — a fuzzy-searchable picker over the live catalog: type to filter by family, vendor, or circuit name, then pick a specific circuit or the recommended **Auto Route** router
3. **Default agent** — set to `opencode` (the only supported agent for now)

Each step is asked only once (tracked internally, so re-running `xrouter init` is always safe; `xrouter init --force` resets and re-asks). To change a default directly:

```bash
xrouter agent set [name]                   # defaults to opencode
xrouter models set gpt                      # exact UID, unique fuzzy match, or interactive pick
```

## Commands

```
xrouter                                    Launch the default agent (opencode)
xrouter init [--force]                     Run the setup wizard (login + wallet check + defaults); --force resets

xrouter models list [--long] [--refresh]   Models, pricing, latency, speed
xrouter models search <query> [--refresh]  Search the model catalog
xrouter models describe <circuit_uid>      Show details for a circuit
xrouter models set [query]                 Set the default model (no arg → interactive picker)

xrouter agent list                         List available agents
xrouter agent describe <name>              Show agent details
xrouter agent set [name]                   Set the default agent (no arg → interactive pick)
xrouter agent opencode [args]              Start proxy + launch OpenCode
xrouter agent opencode --print             Show injected config, don't launch
xrouter agent opencode-desktop             Launch OpenCode Desktop with models
xrouter agent opencode-desktop --print     Show injected config, don't launch
xrouter agent history [run-uid]            Show run history
xrouter agent history --user <name>        Filter by caller username
xrouter agent history --circuit <uid>      Filter by circuit UID

xrouter auth login                         OAuth flow → store credentials
xrouter auth logout                        Revoke + delete credentials
xrouter auth status                        Show current user

xrouter wallet [balance]                   Wallet balance (credits, overage, earnings)
xrouter wallet transactions [list]         Transaction history (date, txn id, type, credits)
         [--page N] [--limit N] [--type CREDIT|DEBIT]
xrouter wallet transactions describe <id>  Full detail for one transaction, including the
                                         circuit and run behind a deduction
xrouter wallet reload [product_id]         Buy a credit pack — saved card, or Stripe
                                         checkout in your browser

xrouter config list                        Every config key, its effective value, and the
                                          config file path
xrouter config get <key>                   Print one key's value
xrouter config set <key> <value>           Set a key (validated before writing)
xrouter config unset <key>                 Remove a key, returning to its default
xrouter config path                        Print the config directory

xrouter --help | -h
xrouter --version | -v
xrouter --debug                            Verbose proxy logging to the config home's debug.log
xrouter --verbose                          Proxy request logging to stderr
```

## How it works

### The catalog

xrouter ships a bundled manifest of model families and their ModelWorks circuits. At launch it resolves each circuit's **primary (RUNNING) version**, public SSE adaptor, pricing, and stats from the ModelWorks API, then caches the result in `~/.config/xrouter/catalog-cache.json` (15 minutes).

Family metadata (context window, capabilities, description) lives in the manifest. Pricing and latency come from the API, so `xrouter models list` reflects current circuit versions without a xrouter release.

### The proxy

When you run `xrouter`, it:

1. Starts a local HTTP proxy on a random port (`127.0.0.1` only)
2. Builds an OpenCode config where all ModelWorks URLs point to the proxy
3. Writes the config to a temp file and launches OpenCode via `OPENCODE_CONFIG`

The proxy:

- **Injects auth** — adds `Authorization: Bearer <token>` to every forwarded request, overriding any client-sent auth header
- **Routes** — reads the `model` field and rewrites the request to the selected circuit's adaptor
- **Streams** — passes SSE/NDJSON/JSON responses through without buffering
- **Refreshes on 401** — automatically refreshes the access token and retries
- **Fails over** — for family routes, tries the next circuit on connection errors, 429/5xx, or an error payload before the stream starts
- **Saves run history** — captures the `X-Circuit-Run-Uid` response header and fetches the run record after the stream completes
- **Shuts down** when OpenCode exits

The injected config contains **no secrets** — only `localhost` URLs with ephemeral ports. `xrouter agent opencode --print` output is safe to share.

### Routing strategies

Auto Route picks a running circuit in the family using `routing_strategy` from the global `config.json`:

- `fastest` (default) — lowest observed latency, then highest tokens/sec
- `balanced` — weighted blend of price, latency, and reliability
- `cheapest` — lowest token price
- `reliable` — prefer green availability, then lowest error rate and price
- `weighted` — weighted random by manifest weight
- `random` / `round-robin`

Only circuits with a RUNNING primary version are eligible. A circuit is temporarily benched after repeated failures.

### What gets injected

One `modelworks` provider is added to your OpenCode config, alongside the global **ModelWorks x.MCP** server. Existing providers, plugins, and settings are left alone — xrouter appends, it does not replace.

Family routers are virtual models named `[Family] Auto Route`; pinned circuits use `[Family] <repo_handle>/<repo_name>`:

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "model": "modelworks/deepseek-v4.1-flash",
  "mcp": {
    "servers": {
      "ModelWorks x.MCP": {
        "type": "remote",
        "url": "http://localhost:<port>/api/x.mcp",
        "oauth": false,
        "protocol": "2026-07-28",
        "headers": { "Authorization": "Bearer xrouter" }
      }
    }
  },
  "providers": {
    "modelworks": {
      "name": "ModelWorks",
      "package": "@opencode/ai/providers/openai-compatible",
      "settings": {
        "baseURL": "http://localhost:<port>/router/query",
        "apiKey": "xrouter"
      },
      "models": {
        "deepseek-v4.1-flash": { "name": "[DeepSeek V4.1 Flash] Auto Route" },
        "deepseek-v4.1-flash/openscale/deepseek-v41-flash": {
          "name": "[DeepSeek V4.1 Flash] openscale/deepseek-v41-flash"
        },
        "deepseek-v4.1-flash/novita/deepseek-v41-flash": {
          "name": "[DeepSeek V4.1 Flash] novita/deepseek-v41-flash"
        }
      }
    }
  }
}
```

The `Bearer xrouter` and `apiKey: "xrouter"` are dummies — the proxy overrides them with the real token on every request.

### Config home

xrouter keeps everything in a single global config home — `~/.config/xrouter/` (XDG-aware; override the whole directory with `XROUTER_CONFIG_DIR`):

```
~/.config/xrouter/
├── config.json      # default_agent, routing_strategy, input_optimizer, default_circuit
├── state.json       # last_agent
├── runs/            # circuit run records (metadata only)
├── debug.log        # verbose proxy logging (xrouter --debug)
├── credentials.json # OAuth tokens (auth login)
└── client.json      # OAuth client registration
```

Nothing is written to the current working directory — run `xrouter` from anywhere. `config.json` holds the default agent, `routing_strategy` (default `fastest`), `input_optimizer` (default `none`), and an optional `default_circuit` (circuit UID) for advanced users who want a specific starting model. If `default_circuit` is unset, `xrouter` starts the manifest's default family router (`Auto Route`). `runs/` contains one JSON file per circuit run — metadata only (run UID, circuit, caller, status, cost, tokens, timing), no request or response bodies.

Bare `xrouter` auto-creates the config home on first run and works with defaults, but `xrouter init` is the way to log in and pick your defaults. Use `xrouter init --force` to reset config and state and re-run the wizard.

**Upgrading from quack:** the config home moved from `~/.config/quack/` to `~/.config/xrouter/` in the xRouter rename. On first use after upgrading, `credentials.json` and `client.json` are copied over automatically — you stay logged in.

## Configuration

### API host

Default: `https://modelworks.ai`. Override with:

```bash
XROUTER_API_BASE=http://localhost:8080 xrouter auth login
# or
xrouter auth login --api-base http://localhost:8080
```

### Global flags

A few flags are program-level: they go **before** the subcommand (`xrouter --json models list`, not `xrouter models list --json`).

| Flag | Effect |
| --- | --- |
| `--json` | Machine output. Commands that list things (`models list`, `models search`, `agent list`, `history`, `wallet balance`, `wallet transactions`) print raw JSON payloads instead of tables and hints. |
| `--quiet` | Suppresses hint lines and the spinner. Data (tables, results) still prints. |
| `--yes` | Answers confirmation prompts with "yes" — for scripts. |
| `--api-base <url>` | Same as the `XROUTER_API_BASE` env var. |

Also: color is enabled only when stdout is a TTY and `NO_COLOR` is unset, and piped tables print at natural width (no truncation to 80 columns). Unknown commands get a did-you-mean suggestion.

### Config file

User settings live in the global `config.json` (path: `xrouter config path`, by default `~/.config/xrouter/config.json`). Edit them through the validated commands rather than by hand:

```bash
xrouter config list                        # every key + effective value
xrouter config get routing_strategy        # one key
xrouter config set default_agent opencode  # validated before writing
xrouter config unset default_circuit       # back to Auto Route
```

| Key | Values | Default |
| --- | --- | --- |
| `default_agent` | an installed agent (`xrouter agent list`) | picked interactively |
| `default_circuit` | a circuit UID (`xrouter models set`) | Auto Route |
| `routing_strategy` | `balanced` `cheapest` `fastest` `reliable` `weighted` `random` `round-robin` | `fastest` |
| `input_optimizer` | `none` `llmtrim` | `none` |

`xrouter config set` validates before writing — an unknown agent, circuit, or enum value is rejected with the valid choices (and a did-you-mean for typos) instead of corrupting the config. A hand-edited `config.json` that no longer parses produces an actionable error naming the file, not a stack trace; unknown keys are dropped with a warning.

### Input optimizer

Set `input_optimizer` in the global `config.json` (or run `xrouter config set input_optimizer llmtrim`) to optimize request bodies before they are sent to the selected circuit:

`llmtrim` runs locally through its WebAssembly build; no separate install, daemon, or network call is needed. It uses llmtrim's `safe` preset, which is **input-only**: it performs deterministic, lossless transforms (for example compacting JSON into TOON format) without injecting output-shaping instructions. The WASM asset is bundled with xrouter, so the curl installer remains self-contained.

Optimization is applied only to circuit/adaptor query requests, after model routing. Any optimizer failure leaves the original request untouched.

### Credentials

Stored globally at `~/.config/xrouter/` (not per-project):

```
~/.config/xrouter/
├── client.json          # OAuth client (DCR) — created once
├── credentials.json     # access_token, refresh_token, expires_at — chmod 0600
└── catalog-cache.json   # resolved manifest + pricing/stats
```

### Agents

xrouter supports multiple agents via a plugin system. Currently built-in:

- **opencode** — [OpenCode](https://opencode.ai) CLI (V2 with MCP 2.0 support)
- **opencode-desktop** — [OpenCode Desktop](https://opencode.ai/desktop) (macOS, Windows, Linux)

`xrouter agent opencode-desktop` looks for `~/Applications/OpenCode.app` or `/Applications/OpenCode.app` on macOS, the standard per-user/system install locations on Windows, and `~/Applications/OpenCode.AppImage` or `opencode-desktop` on Linux. It configures the desktop background service with the generated config and restores the previous service environment when the app exits.

Bare `xrouter` launches the default agent (set in `config.json` or picked interactively). In non-interactive shells (scripts, CI, piped stdin) it can't launch, so it prints the top-level help and exits 0 instead of hanging. Adding a new agent is a single file in `src/agents/`.

## Development

```bash
npm install
npm run build      # tsc + esbuild → dist/
npm run dev        # tsc --watch
npm test           # node:test + node:assert, zero deps
node dist/bin.js --help
```

Runtime dependencies are `commander` (CLI parsing), `ora` (login spinner), and
`@llmtrim/js` (optional input optimization). `dist/bin.js` and the llmtrim WASM
asset are bundled into `dist/`, so the curl installer is self-contained and
doesn't need `node_modules`. TypeScript strict mode. ESM.

CLI design rules live in [STYLEGUIDE.md](STYLEGUIDE.md) — a xrouter-specific
distillation of [clig.dev](https://clig.dev/) and the gh/gcloud conventions,
with an audit of the rules xrouter doesn't follow yet.

## License

MIT