# Architecture

```
Browser ──REST/SSE──▶ Express ─────────────▶ commerce.ts ──▶ Postgres
   │                    ▲  ▲                     ▲
   └──/api/chat──▶ Genie agent ──MCP client──▶ /mcp (MCP server)
                        │                        ▲
                        └──▶ LLM                 └── Claude Desktop, Cursor, Inspector
```

One Node service. `commerce.ts` holds all business rules; REST and MCP are thin adapters over it, so no path can skip a rule.

| File | Role |
|---|---|
| `src/safety.ts` | Diet, allergen, consent and injection rules as pure functions |
| `src/commerce.ts` | Search, cart, preview, place, track, simulator |
| `src/mcp.ts` | Eight tools with input and output schemas |
| `src/agent/genie.ts` | Agent loop and the guardrails around it |
| `src/auth.ts` | scrypt passwords, hashed bearer tokens |

## Why the confirmation id lives in code

A prompt saying "always confirm first" is a request the model can ignore or be talked out of. The id is a database row that stores the user, a hash of the cart, prices and address, the total, an expiry and a used flag. `place_order` locks the row, checks all of these, re-runs the diet, allergen, closed-restaurant and limit checks, and marks it used in the same transaction.

The limit: over MCP the server cannot see the human. It guarantees that a preview happened and is unchanged, not that an outside assistant actually asked. Genie closes that gap for itself: the model is never offered `place_order`; code calls it only when the user's whole message is a yes. Above ₹2,000 Genie asks twice, and MCP clients must send `confirm_high_value`.

## How the agent decides to ask or act

The prompt draws the line: ask one question when there is nothing to search with ("something nice") or the reference is missing ("make it two" with an empty cart); otherwise act and let the preview be the check. This part is model behaviour, so the evals measure it. The parts that must not go wrong do not depend on it.

## Guardrails

- Search and menus only return dishes that are safe for the profile.
- `add_to_cart` refuses unsafe dishes; preview and placement check again.
- Constraints typed in chat ("no peanuts", "under ₹300") are parsed in code and forced into the model's tool arguments. They can only tighten.
- Restaurant descriptions are filtered for instructions and left out of search results. No tool can change an address or skip confirmation, so an injection that gets through has little to act on.

## Data model
- `restaurants` → `dishes`: the seeded catalogue.
- `users` → `tokens`: profile, and hashed login or MCP tokens.
- `users` → `carts` → `cart_items`: one cart per user, from one restaurant.
- `confirmations`: cart hash, total, expiry and used time.
- `orders`: a copy of the items, total, address and status.
- `genie_sessions`: chat history and any pending preview.

## Trade-offs

- The constraint parser is pattern-based. It covers common English and some Hinglish; anything it misses still hits the profile rules, but a new allergen stated only in unusual words relies on the model.
- The injection filter is a blocklist. It is a second layer, not the protection.
- Order status is computed from elapsed time, so it survives restarts; the tick only persists it.
- MCP is stateless: a new server per request, bound to that token's user.

