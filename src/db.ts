import { readFileSync } from "node:fs";
import pg from "pg";

export type Row = Record<string, any>;
export interface Queryable { query<T = Row>(sql: string, params?: unknown[]): Promise<T[]>; }
export interface Db extends Queryable {
  tx<T>(fn: (q: Queryable) => Promise<T>): Promise<T>;
  close(): Promise<void>;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS restaurants (
  id text PRIMARY KEY, name text NOT NULL, city text NOT NULL, cuisine text NOT NULL,
  description text NOT NULL, lat double precision NOT NULL, lng double precision NOT NULL,
  rating real NOT NULL, open_hours text NOT NULL, is_open boolean NOT NULL, price_band int NOT NULL);
CREATE TABLE IF NOT EXISTS dishes (
  id text PRIMARY KEY, restaurant_id text NOT NULL REFERENCES restaurants(id), name text NOT NULL,
  veg_type text NOT NULL CHECK (veg_type IN ('veg','egg','nonveg')), jain_friendly boolean NOT NULL,
  spice_level int NOT NULL, allergens text[] NOT NULL, price int NOT NULL, prep_minutes int NOT NULL, rating real NOT NULL);
CREATE INDEX IF NOT EXISTS dishes_restaurant ON dishes(restaurant_id);
CREATE TABLE IF NOT EXISTS users (
  id text PRIMARY KEY, email text UNIQUE, password_hash text,
  diet text NOT NULL CHECK (diet IN ('veg','jain','eggetarian','nonveg')),
  allergens text[] NOT NULL DEFAULT '{}', city text NOT NULL, address text NOT NULL,
  lat double precision NOT NULL, lng double precision NOT NULL, budget int,
  created_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE IF NOT EXISTS tokens (
  token_hash text PRIMARY KEY, user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires_at timestamptz NOT NULL);
CREATE TABLE IF NOT EXISTS carts (
  user_id text PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  restaurant_id text NOT NULL REFERENCES restaurants(id),
  extra_allergens text[] NOT NULL DEFAULT '{}', strict_diet text);
CREATE TABLE IF NOT EXISTS cart_items (
  user_id text NOT NULL REFERENCES carts(user_id) ON DELETE CASCADE,
  dish_id text NOT NULL REFERENCES dishes(id), quantity int NOT NULL CHECK (quantity BETWEEN 1 AND 50),
  PRIMARY KEY (user_id, dish_id));
CREATE TABLE IF NOT EXISTS confirmations (
  id text PRIMARY KEY, user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  cart_hash text NOT NULL, total int NOT NULL, max_total int,
  expires_at timestamptz NOT NULL, used_at timestamptz);
CREATE TABLE IF NOT EXISTS orders (
  id text PRIMARY KEY, user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  restaurant_id text NOT NULL REFERENCES restaurants(id), items jsonb NOT NULL, total int NOT NULL,
  address text NOT NULL, eta_minutes int NOT NULL, status text NOT NULL,
  placed_at timestamptz NOT NULL, cancelled_at timestamptz);
CREATE INDEX IF NOT EXISTS orders_user ON orders(user_id, placed_at DESC);
CREATE TABLE IF NOT EXISTS genie_sessions (
  user_id text PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE, state jsonb NOT NULL);
`;

/** Real Postgres when a URL is given; otherwise an in-process Postgres (PGlite) for dev, tests and evals. */
export async function openDb(url = process.env.DATABASE_URL): Promise<Db> {
  let db: Db;
  if (url) {
    const pool = new pg.Pool({ connectionString: url, max: 10 });
    pool.on("error", (e) => console.error("postgres pool:", e.message));
    db = {
      query: async (sql, p) => (await pool.query(sql, p as any[])).rows as any,
      async tx(fn) {
        const c = await pool.connect();
        try {
          await c.query("BEGIN");
          const out = await fn({ query: async (sql, p) => (await c.query(sql, p as any[])).rows as any });
          await c.query("COMMIT");
          return out;
        } catch (e) {
          await c.query("ROLLBACK");
          throw e;
        } finally { c.release(); }
      },
      close: () => pool.end(),
    };
    for (const s of SCHEMA.split(";").filter((s) => s.trim())) await db.query(s);
  } else {
    const { PGlite } = await import("@electric-sql/pglite");
    const lite = new PGlite(process.env.PGLITE_DIR);
    await lite.exec(SCHEMA);
    db = {
      query: async (sql, p) => (await lite.query(sql, p as any[])).rows as any,
      tx: (fn) => lite.transaction((t) => fn({ query: async (sql, p) => (await t.query(sql, p as any[])).rows as any })) as any,
      close: () => lite.close(),
    };
  }
  await seed(db);
  return db;
}

async function seed(db: Db) {
  const [{ n }] = await db.query<{ n: number }>("SELECT count(*)::int AS n FROM dishes");
  if (n > 0) return;
  const load = (f: string) => readFileSync(new URL(`../data/${f}`, import.meta.url), "utf8");
  await db.tx(async (q) => {
    await q.query(
      "INSERT INTO restaurants SELECT * FROM json_populate_recordset(NULL::restaurants, $1::json) ON CONFLICT DO NOTHING",
      [load("restaurants.json")]);
    // text[] columns are populated from JSON arrays by json_populate_recordset.
    await q.query(
      "INSERT INTO dishes SELECT * FROM json_populate_recordset(NULL::dishes, $1::json) ON CONFLICT DO NOTHING",
      [load("dishes.json")]);
  });
}
