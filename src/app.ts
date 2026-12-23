import express, { type Request, type Response, type NextFunction } from "express";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import type { Db } from "./db.ts";
import * as auth from "./auth.ts";
import * as shop from "./commerce.ts";
import { CommerceError } from "./errors.ts";
import { ALLERGENS, DIETS } from "./safety.ts";
import { buildMcpServer } from "./mcp.ts";
import { resetSession, runTurn, type GenieEvent } from "./agent/genie.ts";
import type { Llm } from "./agent/llm.ts";

const cookie = (req: Request) => /(?:^|;\s*)twg=([^;]+)/.exec(req.headers.cookie ?? "")?.[1];
const bearer = (req: Request) => /^Bearer\s+(.+)$/i.exec(req.headers.authorization ?? "")?.[1]?.trim();

function limiter(max: number, windowMs: number) {
  const hits = new Map<string, { n: number; reset: number }>();
  return (key: string) => {
    const now = Date.now();
    if (hits.size > 10_000) hits.clear();
    let h = hits.get(key);
    if (!h || h.reset < now) hits.set(key, (h = { n: 0, reset: now + windowMs }));
    if (++h.n > max) throw new CommerceError("RATE_LIMITED", "Too many requests. Please wait a minute.");
  };
}

const HTTP_STATUS: Record<string, number> = { NOT_FOUND: 404, BAD_LOGIN: 401, UNAUTHENTICATED: 401, EMAIL_TAKEN: 409, RATE_LIMITED: 429 };

export function createApp(db: Db, llm: Llm | null) {
  const app = express();
  app.set("trust proxy", 1);
  app.disable("x-powered-by");
  app.use(express.json({ limit: "100kb" }));
  app.use((_req, res, next) => {
    res.set({ "X-Content-Type-Options": "nosniff", "X-Frame-Options": "DENY", "Referrer-Policy": "no-referrer",
      "Content-Security-Policy": "default-src 'self'; style-src 'self'; script-src 'self'; frame-ancestors 'none'" });
    next();
  });
  const authLimit = limiter(30, 60_000);
  const evalLimit = limiter(120, 60_000);
  const chatLimit = limiter(15, 60_000);
  const chatDaily = limiter(Number(process.env.CHAT_DAILY_LIMIT ?? 500), 86_400_000);

  app.get("/healthz", (_req, res) => { res.json({ ok: true, genie: !!llm }); });

  // ---- MCP (Streamable HTTP, stateless, bearer token per user) ----
  app.post("/mcp", async (req, res) => {
    const user = await auth.userForToken(db, bearer(req));
    if (!user) {
      res.status(401).set("WWW-Authenticate", 'Bearer realm="twiggy"')
        .json({ jsonrpc: "2.0", error: { code: -32001, message: "Missing or invalid bearer token" }, id: null });
      return;
    }
    const server = buildMcpServer(db, user);
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    res.on("close", () => { void transport.close(); void server.close(); });
    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);
  });
  app.all("/mcp", (_req, res) => { res.status(405).set("Allow", "POST").json({ error: "Stateless server: use POST" }); });

  // ---- Auth ----
  const credentials = z.object({ email: z.email().max(200), password: z.string().min(8).max(200) });
  const startSession = async (req: Request, res: Response, userId: string) => {
    const token = await auth.issueToken(db, userId);
    res.cookie("twg", token, { httpOnly: true, sameSite: "strict", secure: req.secure, maxAge: 30 * 86_400_000 });
  };
  app.post("/api/signup", async (req, res) => {
    authLimit(req.ip!);
    const body = credentials.extend({ profile: auth.profileSchema }).parse(req.body);
    await startSession(req, res, await auth.createUser(db, body.profile, body));
    res.status(201).json({ ok: true });
  });
  app.post("/api/login", async (req, res) => {
    authLimit(req.ip!);
    const body = credentials.parse(req.body);
    await startSession(req, res, await auth.login(db, body.email, body.password));
    res.json({ ok: true });
  });
  app.post("/api/eval/token", async (req, res) => {
    evalLimit(req.ip!);
    const id = await auth.createUser(db, auth.profileSchema.parse(req.body));
    res.json({ token: await auth.issueToken(db, id) });
  });
  app.get("/api/meta", (_req, res) => { res.json({ cities: Object.keys(auth.CITY_CENTRES), allergens: ALLERGENS, diets: DIETS }); });

  // ---- Commerce API (cookie or bearer) ----
  const api = express.Router();
  api.use(async (req: Request, res: Response, next: NextFunction) => {
    const token = bearer(req) ?? cookie(req);
    const user = await auth.userForToken(db, token);
    if (!user) throw new CommerceError("UNAUTHENTICATED", "Please log in.");
    res.locals.user = user;
    res.locals.token = token;
    next();
  });
  const me = (res: Response) => res.locals.user as auth.User;
  const num = z.coerce.number().optional();

  api.get("/me", (_req, res) => { res.json(me(res)); });
  api.put("/me", async (req, res) => {
    await auth.updateProfile(db, me(res).id, auth.profileSchema.parse(req.body));
    await resetSession(db, me(res).id);
    res.json({ ok: true });
  });
  api.post("/logout", async (_req, res) => { await auth.revokeToken(db, res.locals.token); res.clearCookie("twg").json({ ok: true }); });
  api.post("/mcp-token", async (_req, res) => { res.json({ token: await auth.issueToken(db, me(res).id) }); });
  api.get("/restaurants", async (req, res) => {
    const f = z.object({
      city: z.string().optional(), query: z.string().optional(), cuisine: z.string().optional(),
      veg_only: z.stringbool().optional(), max_price: num, min_rating: num, max_eta_minutes: num, limit: num,
    }).parse(req.query);
    res.json(await shop.searchRestaurants(db, me(res), f));
  });
  api.get("/restaurants/:id/menu", async (req, res) => { res.json(await shop.getMenu(db, me(res), req.params.id)); });
  api.get("/cart", async (_req, res) => { res.json(await shop.viewCart(db, me(res))); });
  api.post("/cart/items", async (req, res) => {
    const body = z.object({
      dish_id: z.string(), quantity: z.number().int().min(0).max(50).optional(),
      mode: z.enum(["add", "set"]).optional(), replace_cart: z.boolean().optional(),
    }).parse(req.body);
    res.json(await shop.addToCart(db, me(res), body));
  });
  api.delete("/cart", async (_req, res) => { await shop.clearCart(db, me(res).id); res.json({ ok: true }); });
  api.post("/orders/preview", async (req, res) => {
    res.json(await shop.previewOrder(db, me(res), z.object({ max_total: z.number().positive().optional() }).parse(req.body ?? {})));
  });
  api.post("/orders", async (req, res) => {
    const body = z.object({ confirmation_id: z.string(), confirm_high_value: z.boolean().optional() }).parse(req.body);
    res.status(201).json(await shop.placeOrder(db, me(res), body));
  });
  api.get("/orders", async (_req, res) => { res.json(await shop.orderHistory(db, me(res), 20)); });
  api.get("/orders/:id", async (req, res) => { res.json(await shop.trackOrder(db, me(res), req.params.id)); });
  api.post("/orders/:id/cancel", async (req, res) => { res.json(await shop.cancelOrder(db, me(res), req.params.id)); });

  const sse = (res: Response) => {
    res.set({ "Content-Type": "text/event-stream", "Cache-Control": "no-cache, no-transform", "X-Accel-Buffering": "no" });
    res.flushHeaders();
    return (data: object) => { res.write(`data: ${JSON.stringify(data)}\n\n`); };
  };

  api.get("/orders/:id/events", async (req, res) => {
    const user = me(res);
    let order = await shop.trackOrder(db, user, req.params.id);
    const send = sse(res);
    send(order);
    const done = () => order.status === "DELIVERED" || order.status === "CANCELLED";
    if (done()) { res.end(); return; }
    const timer = setInterval(async () => {
      try {
        const next = await shop.trackOrder(db, user, order.order_id);
        if (next.status !== order.status) send((order = next));
        else res.write(": ping\n\n");
        if (done()) { clearInterval(timer); res.end(); }
      } catch { clearInterval(timer); res.end(); }
    }, 3000);
    res.on("close", () => clearInterval(timer));
  });

  // ---- Genie ----
  const busy = new Set<string>();
  api.post("/chat", async (req, res) => {
    const user = me(res);
    const { message } = z.object({ message: z.string().trim().min(1).max(1000) }).parse(req.body);
    if (!llm) throw new CommerceError("NO_LLM", "Genie is not configured: set LLM_API_KEY and LLM_MODEL.");
    chatLimit(user.id);
    chatDaily("all");
    if (busy.has(user.id)) throw new CommerceError("BUSY", "Genie is still working on your last message.");
    busy.add(user.id);
    const send = sse(res);
    // Genie is an ordinary MCP client of the same /mcp endpoint that outside assistants use.
    const mcp = new Client({ name: "genie", version: "1.0.0" });
    try {
      const token = await auth.issueToken(db, user.id, 1 / 144);
      const port = (req.socket.localPort ?? Number(process.env.PORT)) as number;
      try {
        await mcp.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`),
          { requestInit: { headers: { authorization: `Bearer ${token}` } } }));
        await runTurn({ db, user, mcp, llm }, message, (e: GenieEvent) => send(e));
      } finally {
        await mcp.close();
        await auth.revokeToken(db, token);
      }
    } catch (e) {
      console.error("chat failed:", e);
      send({ type: "error", message: "Genie hit a problem. Please try again." });
    } finally {
      busy.delete(user.id);
      send({ type: "done" });
      res.end();
    }
  });
  api.delete("/chat", async (_req, res) => { await resetSession(db, me(res).id); await shop.clearCart(db, me(res).id); res.json({ ok: true }); });

  app.use("/api", api);
  app.use(express.static(fileURLToPath(new URL("../public", import.meta.url))));

  app.use((err: any, _req: Request, res: Response, _next: NextFunction) => {
    if (err instanceof z.ZodError) { res.status(400).json({ error: { code: "BAD_REQUEST", message: z.prettifyError(err) } }); return; }
    if (err instanceof CommerceError) { res.status(HTTP_STATUS[err.code] ?? 422).json({ error: { code: err.code, message: err.message } }); return; }
    if (err?.type === "entity.parse.failed") { res.status(400).json({ error: { code: "BAD_REQUEST", message: "Invalid JSON." } }); return; }
    console.error(err);
    res.status(500).json({ error: { code: "INTERNAL", message: "Something went wrong." } });
  });
  return app;
}
