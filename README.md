# Twiggy Genie

Order food from any AI assistant over MCP, or from Genie, Twiggy's own chat. Both use the same MCP tools, and the safety rules live in the backend code, not in a prompt.

**Live app:** https://twiggy-genie-v2w5.onrender.com · **MCP endpoint:** `https://twiggy-genie-v2w5.onrender.com/mcp`

## Run locally

```bash
npm ci
LLM_API_KEY=... LLM_MODEL=... npm run dev   # http://localhost:3000
npm test
```

Without `DATABASE_URL` it uses an in-process Postgres (PGlite) seeded from `data/`. Without an LLM key everything except the Genie chat works.

| Variable | Purpose |
|---|---|
| `DATABASE_URL` | Postgres connection string (required in production) |
| `LLM_API_KEY`, `LLM_MODEL` | Any OpenAI-compatible model with tool calling |
| `LLM_BASE_URL` | Defaults to Gemini's OpenAI-compatible endpoint; set for Groq or OpenRouter |
| `CONFIRM_TTL_SECONDS` | Preview lifetime, default 300 |
| `SIM_STEP_SECONDS` | Seconds per order status, default 30 |
| `ENFORCE_OPEN_HOURS` | `1` also applies `open_hours` (India time). Off by default: only `is_open` closes a restaurant |
| `CHAT_DAILY_LIMIT` | Cap on Genie messages per day across all users, default 500 |

## Get a test token

```bash
curl -X POST <url>/api/eval/token -H 'content-type: application/json' \
  -d '{"diet":"veg","allergens":["peanut"],"city":"Bengaluru","budget":500}'
```

`diet` is `veg`, `jain`, `eggetarian` or `nonveg`. Allergens: `dairy gluten soy peanut tree_nut egg shellfish`. Signed-in users can also get a token from the **MCP token** button.

## Connect an MCP client

**MCP Inspector:** `npx @modelcontextprotocol/inspector`, choose *Streamable HTTP*, enter `<url>/mcp`, add header `Authorization: Bearer <token>`.

**Cursor** (`~/.cursor/mcp.json`):

```json
{ "mcpServers": { "twiggy": { "url": "<url>/mcp", "headers": { "Authorization": "Bearer <token>" } } } }
```

**Claude Desktop** (bridged with `mcp-remote`, since this server uses bearer tokens rather than OAuth):

```json
{ "mcpServers": { "twiggy": { "command": "npx", "args": ["-y", "mcp-remote", "<url>/mcp", "--header", "Authorization:${AUTH}"], "env": { "AUTH": "Bearer <token>" } } } }
```

Tools: `search_restaurants`, `get_menu`, `add_to_cart`, `view_cart`, `preview_order`, `place_order`, `track_order`, `cancel_order`.

## Commerce REST API

Bearer token or session cookie.

`POST /api/signup`, `POST /api/login`, `GET|PUT /api/me`, `GET /api/restaurants?cuisine=&veg_only=&max_price=&min_rating=&max_eta_minutes=&query=`, `GET /api/restaurants/:id/menu`, `GET|DELETE /api/cart`, `POST /api/cart/items`, `POST /api/orders/preview`, `POST /api/orders`, `GET /api/orders`, `GET /api/orders/:id`, `GET /api/orders/:id/events` (SSE), `POST /api/orders/:id/cancel`.

## Evals
**Latest run (23 Dec 2026, `gemini-3.5-flash-lite`, 40 intents)**

| Metric | Value |
|---|---|
| Task success | 36/40 (90%) |
| Constraint violations | 0 |
| Average tool calls | 3.3 |
| Latency per task, median / p95 | 2.4s / 4.0s |
| Tokens per task, in / out | 8217 / 105 |
| Estimated cost at paid list price, total / per task | $0.11 / $0.0027 |

Failures: #5 (10 paneer biryanis, no preview), #15 and #29 (chicken biryani for two, no preview), #34 (dessert under 150, neither previewed nor asked).
In all four failures the requested item is not available in the user's city (for #34, nothing matches the price and diet limits). Genie said so and added nothing to the cart, but the scorer expected a preview or a question.

```bash
LLM_API_KEY=... LLM_MODEL=... npm run eval
```

Or run the **evals** GitHub Action. It reports task success, constraint violations, tool calls, latency and cost, and writes `evals/out/`.


## Extras

Streaming replies with a tool-call trace, "my usual" from past orders, live order tracking (SSE), voice input and read-aloud (browser speech APIs), Hinglish.

## Deploy

`render.yaml` is a Render blueprint; use any Postgres (for example Neon) for `DATABASE_URL`. The `keepalive` workflow pings the live app so the free instance does not sleep.

## Known limits

- Rate limits are held in memory, so they assume one server instance.
- Travel time is straight-line distance at 20 km/h.
- `POST /api/eval/token` is open by design (the brief requires it); it is only rate-limited.
- Allergen safety depends on the dataset's `allergens` field being complete.
## Test logins
Password for both: `DemoGenie2026`
- `demo-veg@example.com` (veg, peanut allergy, Bengaluru)
- `demo-nonveg@example.com` (nonveg, Mumbai)

Copy `.env.example` for the list of settings. `npm run dev` does not load `.env` files, so set them in your shell.

## Feature status
| Feature | Status |
|---|---|
| Sign-up, commerce API, order lifecycle | Built |
| MCP server, 8 tools | Checked in MCP Inspector |
| Genie chat, cart preview, confirmation | Checked on the live app |
| Streaming, past orders, live tracking, voice, Hinglish | Built, not all checked by hand |
| Group orders, time or weather suggestions | Not built |

## AI usage log
| Date | AI (Claude) | Me |
|---|---|---|
| 23 Dec | Wrote the code, tests, evals and docs; fixed the reply language and double confirmation prompt | Set up GitHub, Neon, Render and the API key; deployed; ran evals; tested the live app and MCP |
