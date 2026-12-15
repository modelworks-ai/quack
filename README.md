# @modelworks/quack

Launch AI coding agents with [ModelWorks](https://modelworks.ai) circuits as model providers — with OAuth login, a local auth-injecting proxy, a bundled model catalog, family routing, and run history.

## What it does

quack connects [ModelWorks](https://modelworks.ai) circuits to AI coding agents like [OpenCode](https://opencode.ai). It:

- **Authenticates** via OAuth (browser-based login to your ModelWorks account)
- **Bundles a catalog** of models and circuits — no per-project setup required
- **Routes** a model family (e.g. `deepseek-v4.1-flash`) to the best circuit using a strategy, or pins a specific circuit
- **Proxies** all requests through a local HTTP server that injects your auth token — so it never appears in config files or `--print` output
- **Appends** a `modelworks` provider and the ModelWorks x.MCP server to OpenCode without removing your existing providers or plugins
- **Records** every circuit run to the global config home `runs/` — status, cost, tokens, timing

## Install

**npm:**

```bash
npm i -g @modelworks/quack
```

Requires Node 18+.

**curl (no npm required):**

```bash
curl -fsSL https://raw.githubusercontent.com/modelworks-ai/quack/main/install/install.sh | bash
```

Downloads quack to `~/.quack/`. If Node 18+ isn't installed, the script automatically downloads a bundled Node binary.

## Quick start

```bash
# 1. Log in (opens browser for OAuth)
quack auth login

# 2. Launch OpenCode (auto-creates the global config home on first run)
cd my-project
quack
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
quack models describe c-v9aqpu1yzmqyc99yuuhfb7d4
```

## First-run setup

`quack init` runs the setup wizard:

1. **Log in** to your ModelWorks account (inline OAuth, skipped when already logged in)
2. **Default model** — a fuzzy-searchable picker over the live catalog: type to filter by family, vendor, or circuit name, then pick a specific circuit or the recommended **Auto Route** router
3. **Default agent** — set to `opencode` (the only supported agent for now)

Each step is asked only once (tracked internally, so re-running `quack init` is always safe; `quack init --force` resets and re-asks). To change a default directly:

```bash
quack agent set [name]                   # defaults to opencode
quack models set gpt                      # exact UID, unique fuzzy match, or interactive pick
```

## Commands

```
quack                                    Launch the default agent (opencode)
quack init [--force]                     Run the setup wizard (login + wallet check + defaults); --force resets

quack models list [--long] [--refresh]   Models, pricing, latency, speed
quack models search <query>              Search the bundled manifest
quack models describe <circuit_uid>      Show details for a circuit
quack models set [query]                 Set the default model (no arg → interactive picker)

quack agent list                         List available agents
quack agent describe <name>              Show agent details
quack agent set [name]                   Set the default agent (no arg → interactive pick)
quack agent opencode [args]              Start proxy + launch OpenCode
quack agent opencode --print             Show injected config, don't launch
quack agent opencode-desktop             Launch OpenCode Desktop with models
quack agent opencode-desktop --print     Show injected config, don't launch
quack agent history [run-uid]            Show run history
quack agent history --user <name>        Filter by caller username
quack agent history --circuit <uid>      Filter by circuit UID

quack auth login                         OAuth flow → store credentials
quack auth logout                        Revoke + delete credentials
quack auth status                        Show current user

quack wallet [balance]                   Wallet balance (credits, overage, earnings)
quack wallet transactions [list]         Transaction history (date, txn id, type, credits)
         [--page N] [--limit N] [--type CREDIT|DEBIT]
quack wallet transactions describe <id>  Full detail for one transaction, including the
                                         circuit and run behind a deduction
quack wallet reload [product_id]         Buy a credit pack — saved card, or Stripe
                                         checkout in your browser

quack --help | -h
quack --version | -v
quack --debug                            Verbose proxy logging to the config home's debug.log
quack --verbose                          Proxy request logging to stderr
```

## How it works

### The catalog

quack ships a bundled manifest of model families and their ModelWorks circuits. At launch it resolves each circuit's **primary (RUNNING) version**, public SSE adaptor, pricing, and stats from the ModelWorks API, then caches the result in `~/.config/quack/catalog-cache.json` (15 minutes).

Family metadata (context window, capabilities, description) lives in the manifest. Pricing and latency come from the API, so `quack models list` reflects current circuit versions without a quack release.

### The proxy

When you run `quack`, it:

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

The injected config contains **no secrets** — only `localhost` URLs with ephemeral ports. `quack agent opencode --print` output is safe to share.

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

One `modelworks` provider is added to your OpenCode config, alongside the global **ModelWorks x.MCP** server. Existing providers, plugins, and settings are left alone — quack appends, it does not replace.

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
        "headers": { "Authorization": "Bearer quack" }
      }
    }
  },
  "providers": {
    "modelworks": {
      "name": "ModelWorks",
      "package": "@opencode/ai/providers/openai-compatible",
      "settings": {
        "baseURL": "http://localhost:<port>/router/query",
        "apiKey": "quack"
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

The `Bearer quack` and `apiKey: "quack"` are dummies — the proxy overrides them with the real token on every request.

### Config home

quack keeps everything in a single global config home — `~/.config/quack/` (XDG-aware; override the whole directory with `QUACK_CONFIG_DIR`):

```
~/.config/quack/
├── config.json      # default_agent, routing_strategy, input_optimizer, default_circuit
├── state.json       # last_agent
├── runs/            # circuit run records (metadata only)
├── debug.log        # verbose proxy logging (quack --debug)
├── credentials.json # OAuth tokens (auth login)
└── client.json      # OAuth client registration
```

Nothing is written to the current working directory — run `quack` from anywhere. `config.json` holds the default agent, `routing_strategy` (default `fastest`), `input_optimizer` (default `none`), and an optional `default_circuit` (circuit UID) for advanced users who want a specific starting model. If `default_circuit` is unset, `quack` starts the manifest's default family router (`Auto Route`). `runs/` contains one JSON file per circuit run — metadata only (run UID, circuit, caller, status, cost, tokens, timing), no request or response bodies.

Bare `quack` auto-creates the config home on first run and works with defaults, but `quack init` is the way to log in and pick your defaults. Use `quack init --force` to reset config and state and re-run the wizard.

## Configuration

### API host

Default: `https://modelworks.ai`. Override with:

```bash
QUACK_API_BASE=http://localhost:8080 quack auth login
# or
quack auth login --api-base http://localhost:8080
```

### Input optimizer

Set `input_optimizer` in the global `config.json` to optimize request bodies before they are sent to the selected circuit:

```jsonc
{
  "input_optimizer": "none"     // default: disabled
  // "input_optimizer": "llmtrim"
}
```

`llmtrim` runs locally through its WebAssembly build; no separate install, daemon, or network call is needed. It uses llmtrim's `safe` preset, which is **input-only**: it performs deterministic, lossless transforms (for example compacting JSON into TOON format) without injecting output-shaping instructions. The WASM asset is bundled with quack, so the curl installer remains self-contained.

Optimization is applied only to circuit/adaptor query requests, after model routing. Any optimizer failure leaves the original request untouched.

### Credentials

Stored globally at `~/.config/quack/` (not per-project):

```
~/.config/quack/
├── client.json          # OAuth client (DCR) — created once
├── credentials.json     # access_token, refresh_token, expires_at — chmod 0600
└── catalog-cache.json   # resolved manifest + pricing/stats
```

### Agents

quack supports multiple agents via a plugin system. Currently built-in:

- **opencode** — [OpenCode](https://opencode.ai) CLI (V2 with MCP 2.0 support)
- **opencode-desktop** — [OpenCode Desktop](https://opencode.ai/desktop) (macOS, Windows, Linux)

`quack agent opencode-desktop` looks for `~/Applications/OpenCode.app` or `/Applications/OpenCode.app` on macOS, the standard per-user/system install locations on Windows, and `~/Applications/OpenCode.AppImage` or `opencode-desktop` on Linux. It configures the desktop background service with the generated config and restores the previous service environment when the app exits.

Bare `quack` launches the default agent (set in `config.json` or picked interactively). Adding a new agent is a single file in `src/agents/`.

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

CLI design rules live in [STYLEGUIDE.md](STYLEGUIDE.md) — a quack-specific
distillation of [clig.dev](https://clig.dev/) and the gh/gcloud conventions,
with an audit of the rules quack doesn't follow yet.

## License

MIT