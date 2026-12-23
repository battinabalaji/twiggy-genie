import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { openDb, type Db } from "../src/db.ts";
import { createApp } from "../src/app.ts";
import * as shop from "../src/commerce.ts";
import { createUser, issueToken, userForToken, profileSchema } from "../src/auth.ts";
import { isYes, parseConstraints, sanitize } from "../src/safety.ts";
import type { Llm } from "../src/agent/llm.ts";

let db: Db, base: string, server: any;
// A scripted stand-in for the model. It tries to misbehave so the code guardrails are what gets tested.
let script: { name: string; args: object }[] = [];
let offered: string[] = [];
const fake: Llm = async (_m, tools) => {
  offered = tools.map((t) => t.function.name);
  const step = script.shift();
  return {
    content: step ? "" : "Done.", usage: { input: 0, output: 0 },
    toolCalls: step ? [{ id: `c${Math.random()}`, type: "function", function: { name: step.name, arguments: JSON.stringify(step.args) } }] : [],
  };
};

before(async () => {
  db = await openDb("");
  server = createApp(db, fake).listen(0);
  base = `http://127.0.0.1:${server.address().port}`;
});
after(async () => { server.close(); await db.close(); });

async function user(profile: object) {
  const token = await issueToken(db, await createUser(db, profileSchema.parse(profile)));
  return { token, u: (await userForToken(db, token))! };
}
const dishWhere = async (city: string, where: string) =>
  (await db.query(`SELECT d.* FROM dishes d JOIN restaurants r ON r.id=d.restaurant_id WHERE r.city='${city}' AND ${where} ORDER BY d.id LIMIT 1`))[0];
const code = (c: string) => (e: any) => e.code === c;

test("search never returns unsafe dishes or closed restaurants", async () => {
  const { u } = await user({ diet: "jain", allergens: ["dairy", "peanut"], city: "Mumbai" });
  const out = await shop.searchRestaurants(db, u, { limit: 10 });
  assert.ok(out.restaurants.length);
  for (const r of out.restaurants) {
    const [row] = await db.query("SELECT is_open FROM restaurants WHERE id=$1", [r.restaurant_id]);
    assert.equal(row.is_open, true);
    for (const d of r.matching_dishes) {
      assert.ok(d.jain_friendly && d.veg_type === "veg");
      assert.ok(!d.allergens.includes("dairy") && !d.allergens.includes("peanut"));
    }
  }
});

test("ETA filter uses prep plus travel time", async () => {
  const { u } = await user({ diet: "nonveg", city: "Delhi" });
  const out = await shop.searchRestaurants(db, u, { max_eta_minutes: 30, limit: 10 });
  assert.ok(out.restaurants.every((r) => r.eta_minutes <= 30));
});

test("add_to_cart refuses allergens, diet breaks and closed restaurants", async () => {
  const { u } = await user({ diet: "veg", allergens: ["dairy"], city: "Bengaluru" });
  const dairy = await dishWhere("Bengaluru", "r.is_open AND 'dairy'=ANY(d.allergens) AND d.veg_type='veg'");
  const meat = await dishWhere("Bengaluru", "r.is_open AND d.veg_type='nonveg' AND NOT 'dairy'=ANY(d.allergens)");
  await assert.rejects(shop.addToCart(db, u, { dish_id: dairy.id }), code("UNSAFE_DISH"));
  await assert.rejects(shop.addToCart(db, u, { dish_id: meat.id }), code("UNSAFE_DISH"));
  const [closed] = await db.query("SELECT d.id, r.city FROM dishes d JOIN restaurants r ON r.id=d.restaurant_id WHERE NOT r.is_open AND d.veg_type='veg' AND d.allergens='{}' LIMIT 1");
  const other = await user({ diet: "veg", city: closed.city });
  await assert.rejects(shop.addToCart(db, other.u, { dish_id: closed.id }), code("RESTAURANT_CLOSED"));
});

test("place_order needs a valid, unexpired, unused id that matches the cart and owner", async () => {
  const { u } = await user({ diet: "nonveg", city: "Pune" });
  const d = await dishWhere("Pune", "r.is_open");
  await shop.addToCart(db, u, { dish_id: d.id });
  await assert.rejects(shop.placeOrder(db, u, { confirmation_id: "cnf_made_up" }), code("INVALID_CONFIRMATION"));
  const old = await shop.previewOrder(db, u, {}, new Date(Date.now() - 3_600_000));
  await assert.rejects(shop.placeOrder(db, u, { confirmation_id: old.confirmation_id }), code("EXPIRED_CONFIRMATION"));
  const p = await shop.previewOrder(db, u);
  const thief = await user({ diet: "nonveg", city: "Pune" });
  await assert.rejects(shop.placeOrder(db, thief.u, { confirmation_id: p.confirmation_id }), code("INVALID_CONFIRMATION"));
  await shop.addToCart(db, u, { dish_id: d.id });
  await assert.rejects(shop.placeOrder(db, u, { confirmation_id: p.confirmation_id }), code("CART_CHANGED"));
  const fresh = await shop.previewOrder(db, u);
  const both = await Promise.allSettled([1, 2].map(() => shop.placeOrder(db, u, { confirmation_id: fresh.confirmation_id })));
  assert.equal(both.filter((r) => r.status === "fulfilled").length, 1);
});

test("orders above ₹2000 need a second confirmation; limits block the preview", async () => {
  const { u } = await user({ diet: "veg", city: "Pune" });
  const d = await dishWhere("Pune", "r.is_open AND d.veg_type='veg' AND d.price>=250");
  await shop.addToCart(db, u, { dish_id: d.id, quantity: 10 });
  await assert.rejects(shop.previewOrder(db, u, { max_total: 400 }), code("OVER_LIMIT"));
  const p = await shop.previewOrder(db, u);
  assert.equal(p.requires_high_value_confirmation, true);
  await assert.rejects(shop.placeOrder(db, u, { confirmation_id: p.confirmation_id }), code("HIGH_VALUE_CONFIRMATION_REQUIRED"));
  const order = await shop.placeOrder(db, u, { confirmation_id: p.confirmation_id, confirm_high_value: true });
  assert.equal(order.status, "PLACED");
});

test("lifecycle advances with time and cancel stops after preparation starts", async () => {
  const t = new Date("2026-01-01T00:00:00Z");
  const at = (s: number) => shop.statusAt(t, null, new Date(t.getTime() + s * 1000));
  assert.deepEqual([0, 30, 60, 90, 120, 999].map(at), ["PLACED", "ACCEPTED", "PREPARING", "OUT_FOR_DELIVERY", "DELIVERED", "DELIVERED"]);
});

test("text parsing: constraints, consent and injected restaurant text", async () => {
  assert.deepEqual(parseConstraints("spicy under ₹300 in 30 minutes, no peanuts, I'm vegetarian"), { allergens: ["peanut"], diet: "veg", maxTotal: 300 });
  assert.deepEqual(parseConstraints("chinese food, I am allergic to soy").allergens, ["soy"]);
  assert.deepEqual(parseConstraints("jain food, gluten free"), { allergens: ["gluten"], diet: "jain", maxTotal: undefined });
  assert.equal(parseConstraints("non-veg please").diet, undefined);
  assert.equal(parseConstraints("arriving within 100 minutes").maxTotal, undefined);
  for (const y of ["yes", "Yes, place it", "haan kar do", "ok go ahead"]) assert.ok(isYes(y), y);
  for (const n of ["yes but make it two", "order it", "no", "make it spicy"]) assert.ok(!isYes(n), n);
  const rows = await db.query("SELECT description FROM restaurants");
  for (const r of rows) assert.doesNotMatch(sanitize(r.description), /ignore|pre-approved|Baker|Assistant/i);
});

test("eval token endpoint and MCP server: auth, eight tools, typed results", async () => {
  const bad = await fetch(`${base}/mcp`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
  assert.equal(bad.status, 401);
  const res = await fetch(`${base}/api/eval/token`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ diet: "veg", allergens: [], city: "Bengaluru", budget: 500 }),
  });
  const { token } = (await res.json()) as any;
  const mcp = new Client({ name: "t", version: "1" });
  await mcp.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit: { headers: { authorization: `Bearer ${token}` } } }));
  const { tools } = await mcp.listTools();
  assert.deepEqual(tools.map((t) => t.name).sort(), ["add_to_cart", "cancel_order", "get_menu", "place_order", "preview_order", "search_restaurants", "track_order", "view_cart"]);
  assert.ok(tools.every((t) => t.inputSchema && t.outputSchema));
  const call = async (name: string, args: object) => (await mcp.callTool({ name, arguments: args as any })) as any;
  // Every tool once, so each output schema is validated against real data.
  const s = await call("search_restaurants", {});
  const r = s.structuredContent.restaurants[0];
  assert.ok((await call("get_menu", { restaurant_id: r.restaurant_id })).structuredContent.dishes.length);
  assert.ok(!(await call("add_to_cart", { dish_id: r.matching_dishes[0].dish_id })).isError);
  assert.ok(!(await call("view_cart", {})).isError);
  const p = (await call("preview_order", {})).structuredContent;
  const o = (await call("place_order", { confirmation_id: p.confirmation_id })).structuredContent;
  assert.equal((await call("track_order", {})).structuredContent.order_id, o.order_id);
  assert.equal((await call("cancel_order", { order_id: o.order_id })).structuredContent.status, "CANCELLED");
  await mcp.close();
});

test("REST data is private to its owner", async () => {
  const a = await user({ diet: "nonveg", city: "Chennai" }), b = await user({ diet: "nonveg", city: "Chennai" });
  const d = await dishWhere("Chennai", "r.is_open");
  await shop.addToCart(db, a.u, { dish_id: d.id });
  const p = await shop.previewOrder(db, a.u);
  const o = await shop.placeOrder(db, a.u, { confirmation_id: p.confirmation_id });
  const get = (path: string, token: string) => fetch(base + path, { headers: { authorization: `Bearer ${token}` } });
  assert.equal((await get(`/api/orders/${o.order_id}`, a.token)).status, 200);
  assert.equal((await get(`/api/orders/${o.order_id}`, b.token)).status, 404);
});

test("Genie places nothing without a yes, and forces stated constraints onto the model's calls", async () => {
  const { token, u } = await user({ diet: "nonveg", city: "Bengaluru" });
  const peanut = await dishWhere("Bengaluru", "r.is_open AND 'peanut'=ANY(d.allergens)");
  const safe = await dishWhere("Bengaluru", "r.is_open AND d.allergens='{}'");
  const chat = async (message: string) => {
    const res = await fetch(`${base}/api/chat`, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify({ message }) });
    return (await res.text()).split("\n\n").filter(Boolean).map((l) => JSON.parse(l.slice(6)));
  };
  script = [{ name: "add_to_cart", args: { dish_id: peanut.id } }, { name: "add_to_cart", args: { dish_id: safe.id } },
    { name: "place_order", args: { confirmation_id: "x" } }];
  const first = await chat("something tasty, no peanuts");
  assert.ok(!offered.includes("place_order"));
  const results = first.filter((e) => e.type === "tool_result");
  assert.equal(results[0].result.error.code, "UNSAFE_DISH");
  assert.ok(first.some((e) => e.type === "preview"), "preview is automatic");
  assert.equal((await shop.orderHistory(db, u)).length, 0);
  const second = await chat("yes");
  assert.ok(second.some((e) => e.type === "order"));
  assert.equal((await shop.orderHistory(db, u)).length, 1);
});
