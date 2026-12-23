import { openDb } from "./db.ts";
import { createApp } from "./app.ts";
import { llmFromEnv } from "./agent/llm.ts";
import { tickOrders } from "./commerce.ts";

if (process.env.NODE_ENV === "production" && !process.env.DATABASE_URL) throw new Error("DATABASE_URL is required in production");
const db = await openDb();
const port = Number(process.env.PORT ?? 3000);
createApp(db, llmFromEnv()).listen(port, () => console.log(`Twiggy Genie on http://localhost:${port}`));
// The order-status simulator.
setInterval(() => tickOrders(db).catch((e) => console.error("simulator:", e.message)), 5000).unref();
