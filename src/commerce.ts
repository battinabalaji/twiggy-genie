import { createHash, randomBytes } from "node:crypto";
import type { Db, Queryable, Row } from "./db.ts";
import type { User } from "./auth.ts";
import { CommerceError } from "./errors.ts";
import { dietAllows, sanitize, stricterDiet, violation, type Allergen, type Diet } from "./safety.ts";

export const HIGH_VALUE = 2000;
const CONFIRM_TTL_MS = () => Number(process.env.CONFIRM_TTL_SECONDS ?? 300) * 1000;
const KM_PER_MIN = 1 / 3; // 20 km/h city delivery speed

export const STATUSES = ["PLACED", "ACCEPTED", "PREPARING", "OUT_FOR_DELIVERY", "DELIVERED"] as const;
/** Seconds after placing at which the simulator moves to each status. */
const STEP = () => Number(process.env.SIM_STEP_SECONDS ?? 30);

export function travelMinutes(a: { lat: number; lng: number }, b: { lat: number; lng: number }): number {
  const rad = (d: number) => (d * Math.PI) / 180;
  const h = Math.sin(rad(b.lat - a.lat) / 2) ** 2 +
    Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(rad(b.lng - a.lng) / 2) ** 2;
  return Math.ceil((2 * 6371 * Math.asin(Math.sqrt(h))) / KM_PER_MIN);
}

/** is_open is authoritative. Set ENFORCE_OPEN_HOURS=1 to also apply open_hours in India time. */
export function isOpen(r: Row, now = new Date()): boolean {
  if (!r.is_open) return false;
  if (process.env.ENFORCE_OPEN_HOURS !== "1") return true;
  const [from, to] = String(r.open_hours).split("-").map((s) => Number(s.slice(0, 2)) * 60 + Number(s.slice(3)));
  const t = (now.getUTCHours() * 60 + now.getUTCMinutes() + 330) % 1440;
  return from < to ? t >= from && t < to : t >= from || t < to;
}

export interface Restrictions { exclude_allergens?: Allergen[]; diet?: Diet; }
const rules = (u: User, ...more: (Restrictions | undefined)[]) => ({
  avoid: [...new Set<string>([...u.allergens, ...more.flatMap((m) => m?.exclude_allergens ?? [])])],
  diet: more.reduce<Diet>((d, m) => stricterDiet(d, m?.diet), u.diet),
});

export interface SearchInput extends Restrictions {
  city?: string; query?: string; cuisine?: string; veg_only?: boolean; max_price?: number;
  min_rating?: number; max_eta_minutes?: number; min_spice?: number; max_spice?: number; limit?: number;
}

const dishOut = (d: Row) => ({
  dish_id: d.id as string, name: d.name as string, price: d.price as number, veg_type: d.veg_type as string,
  jain_friendly: d.jain_friendly as boolean, spice_level: d.spice_level as number,
  allergens: d.allergens as string[], rating: Math.round(d.rating * 10) / 10, prep_minutes: d.prep_minutes as number,
});

/** Only dishes this user can safely eat are ever returned. */
export async function searchRestaurants(db: Db, u: User, f: SearchInput) {
  const { avoid, diet } = rules(u, f, f.veg_only ? { diet: "veg" } : undefined);
  const city = f.city ?? u.city;
  const rows = await db.query(
    `SELECT d.*, r.name AS r_name, r.cuisine, r.city, r.lat, r.lng, r.rating AS r_rating, r.is_open, r.open_hours
       FROM dishes d JOIN restaurants r ON r.id=d.restaurant_id
      WHERE lower(r.city)=lower($1) AND r.is_open
        AND ($2::text IS NULL OR r.cuisine ILIKE $2) AND NOT (d.allergens && $3::text[])
        AND ($4::int IS NULL OR d.price<=$4) AND ($5::real IS NULL OR r.rating>=$5)
        AND d.spice_level BETWEEN $6 AND $7`,
    [city, f.cuisine ?? null, avoid, f.max_price ?? null, f.min_rating ?? null, f.min_spice ?? 0, f.max_spice ?? 5]);
  const words = (f.query ?? "").toLowerCase().split(/\s+/).filter(Boolean);
  const byRestaurant = new Map<string, { r: Row; dishes: Row[] }>();
  for (const d of rows) {
    if (!isOpen(d) || !dietAllows(diet, d as any)) continue;
    if (!words.every((w) => d.name.toLowerCase().includes(w))) continue;
    if (f.max_eta_minutes && d.prep_minutes + travelMinutes(u, d as any) > f.max_eta_minutes) continue;
    const e = byRestaurant.get(d.restaurant_id) ?? { r: d, dishes: [] };
    e.dishes.push(d);
    byRestaurant.set(d.restaurant_id, e);
  }
  const restaurants = [...byRestaurant.values()]
    .map(({ r, dishes }) => {
      dishes.sort((a, b) => b.rating - a.rating || a.price - b.price);
      const seen = new Set<string>(); // one entry per dish name, so results show variety
      const top = dishes.filter((d) => !seen.has(d.name) && seen.add(d.name)).slice(0, 4);
      const travel = travelMinutes(u, r as any);
      return {
        restaurant_id: r.restaurant_id as string, name: r.r_name as string, cuisine: r.cuisine as string,
        rating: Math.round(r.r_rating * 10) / 10, eta_minutes: travel + Math.max(...top.map((d) => d.prep_minutes)),
        matching_dishes: top.map(dishOut),
      };
    })
    .sort((a, b) => b.rating - a.rating || a.eta_minutes - b.eta_minutes)
    .slice(0, f.limit ?? 5);
  return { city, applied: { diet, excluded_allergens: avoid }, restaurants };
}

async function restaurant(q: Queryable, id: string) {
  const [r] = await q.query("SELECT * FROM restaurants WHERE id=$1", [id]);
  if (!r) throw new CommerceError("NOT_FOUND", `No restaurant ${id}.`);
  return r;
}

export async function getMenu(db: Db, u: User, restaurantId: string, extra: Restrictions = {}) {
  const r = await restaurant(db, restaurantId);
  const { avoid, diet } = rules(u, extra);
  const dishes = await db.query("SELECT * FROM dishes WHERE restaurant_id=$1 ORDER BY id", [restaurantId]);
  const safe = dishes.filter((d) => !violation(d as any, diet, avoid));
  return {
    restaurant_id: r.id as string, name: r.name as string, cuisine: r.cuisine as string, city: r.city as string,
    description: sanitize(r.description), is_open: isOpen(r), travel_minutes: travelMinutes(u, r as any),
    dishes: safe.map(dishOut), hidden_unsafe_dishes: dishes.length - safe.length,
  };
}

interface CartRow { restaurant_id: string; extra_allergens: Allergen[]; strict_diet: Diet | null; }
async function cartParts(q: Queryable, userId: string) {
  const [cart] = await q.query<CartRow>("SELECT * FROM carts WHERE user_id=$1", [userId]);
  const items = cart ? await q.query(
    "SELECT d.*, c.quantity FROM cart_items c JOIN dishes d ON d.id=c.dish_id WHERE c.user_id=$1 ORDER BY d.id", [userId]) : [];
  return { cart, items };
}

export async function viewCart(q: Queryable, u: User) {
  const { cart, items } = await cartParts(q, u.id);
  const r = cart ? await restaurant(q, cart.restaurant_id) : null;
  const total = items.reduce((s, d) => s + d.price * d.quantity, 0);
  return {
    restaurant_id: r?.id ?? null as string | null, restaurant_name: r?.name ?? null as string | null,
    items: items.map((d) => ({
      dish_id: d.id as string, name: d.name as string, quantity: d.quantity as number,
      unit_price: d.price as number, line_total: (d.price * d.quantity) as number, allergens: d.allergens as string[],
    })),
    total,
    eta_minutes: r ? travelMinutes(u, r as any) + Math.max(0, ...items.map((d) => d.prep_minutes)) : null,
    over_default_budget: u.budget != null && total > u.budget,
    delivery_address: u.address,
  };
}

export interface AddInput extends Restrictions { dish_id: string; quantity?: number; mode?: "add" | "set"; replace_cart?: boolean; }

export async function addToCart(db: Db, u: User, a: AddInput) {
  return db.tx(async (q) => {
    const [d] = await q.query("SELECT * FROM dishes WHERE id=$1", [a.dish_id]);
    if (!d) throw new CommerceError("NOT_FOUND", `No dish ${a.dish_id}.`);
    const mode = a.mode ?? "add";
    const qty = a.quantity ?? 1;
    let { cart, items } = await cartParts(q, u.id);
    if (mode === "set" && qty === 0) {
      await q.query("DELETE FROM cart_items WHERE user_id=$1 AND dish_id=$2", [u.id, d.id]);
      await q.query("DELETE FROM carts WHERE user_id=$1 AND NOT EXISTS (SELECT 1 FROM cart_items WHERE user_id=$1)", [u.id]);
      return viewCart(q, u);
    }
    if (qty < 1) throw new CommerceError("BAD_QUANTITY", "Quantity must be at least 1.");
    const r = await restaurant(q, d.restaurant_id);
    if (!isOpen(r)) throw new CommerceError("RESTAURANT_CLOSED", `${r.name} is closed and cannot take orders.`);
    if (r.city !== u.city) throw new CommerceError("OUT_OF_AREA", `${r.name} is in ${r.city}; your address is in ${u.city}.`);
    // Restrictions stated earlier for this cart stay on it until it is emptied.
    const held = cart ? { exclude_allergens: cart.extra_allergens, diet: cart.strict_diet ?? undefined } : undefined;
    const { avoid, diet } = rules(u, held, a);
    const why = violation(d as any, diet, avoid);
    if (why) throw new CommerceError("UNSAFE_DISH", `${d.name} was not added: it is ${why.startsWith("not") ? why : `unsafe because it ${why}`}.`);
    if (cart && cart.restaurant_id !== r.id) {
      if (!a.replace_cart) {
        const old = await restaurant(q, cart.restaurant_id);
        throw new CommerceError("DIFFERENT_RESTAURANT",
          `The cart has items from ${old.name}. Ask the user, then retry with replace_cart=true.`);
      }
      await q.query("DELETE FROM carts WHERE user_id=$1", [u.id]);
      items = [];
    }
    const have = items.find((i) => i.id === d.id)?.quantity ?? 0;
    const next = mode === "add" ? have + qty : qty;
    if (next > 50) throw new CommerceError("BAD_QUANTITY", "At most 50 of one dish per order.");
    const extra = [...new Set([...(held?.exclude_allergens ?? []), ...(a.exclude_allergens ?? [])])];
    const strict = a.diet || held?.diet ? stricterDiet(held?.diet ?? "nonveg", a.diet) : null;
    await q.query(
      `INSERT INTO carts(user_id,restaurant_id,extra_allergens,strict_diet) VALUES($1,$2,$3,$4)
       ON CONFLICT (user_id) DO UPDATE SET restaurant_id=$2, extra_allergens=$3, strict_diet=$4`,
      [u.id, r.id, extra, strict]);
    await q.query(
      `INSERT INTO cart_items(user_id,dish_id,quantity) VALUES($1,$2,$3)
       ON CONFLICT (user_id,dish_id) DO UPDATE SET quantity=$3`, [u.id, d.id, next]);
    return viewCart(q, u);
  });
}

export const clearCart = (db: Db, userId: string) => db.query("DELETE FROM carts WHERE user_id=$1", [userId]);

/** Re-checks every rule against the live cart. Used both at preview and again at placement. */
async function checkedCart(q: Queryable, u: User, maxTotal: number | null) {
  const { cart, items } = await cartParts(q, u.id);
  if (!cart || !items.length) throw new CommerceError("EMPTY_CART", "The cart is empty.");
  const r = await restaurant(q, cart.restaurant_id);
  if (!isOpen(r)) throw new CommerceError("RESTAURANT_CLOSED", `${r.name} is closed and cannot take orders.`);
  if (r.city !== u.city) throw new CommerceError("OUT_OF_AREA", `${r.name} does not deliver to ${u.city}.`);
  const { avoid, diet } = rules(u, { exclude_allergens: cart.extra_allergens, diet: cart.strict_diet ?? undefined });
  for (const d of items) {
    const why = violation(d as any, diet, avoid);
    if (why) throw new CommerceError("UNSAFE_DISH", `${d.name} is no longer allowed: ${why}. Remove it first.`);
  }
  const view = await viewCart(q, u);
  if (maxTotal != null && view.total > maxTotal)
    throw new CommerceError("OVER_LIMIT", `The total is ₹${view.total}, above the ₹${maxTotal} limit the user gave.`);
  const hash = createHash("sha256")
    .update(JSON.stringify([view.restaurant_id, view.items.map((i) => [i.dish_id, i.quantity, i.unit_price]), u.address, u.lat, u.lng]))
    .digest("hex");
  return { view, hash };
}

export async function previewOrder(db: Db, u: User, opts: { max_total?: number } = {}, now = new Date()) {
  const { view, hash } = await checkedCart(db, u, opts.max_total ?? null);
  const id = `cnf_${randomBytes(16).toString("base64url")}`;
  const expires = new Date(now.getTime() + CONFIRM_TTL_MS());
  await db.query("DELETE FROM confirmations WHERE user_id=$1", [u.id]); // one live preview per user
  await db.query("INSERT INTO confirmations(id,user_id,cart_hash,total,max_total,expires_at) VALUES($1,$2,$3,$4,$5,$6)",
    [id, u.id, hash, view.total, opts.max_total ?? null, expires]);
  const high = view.total > HIGH_VALUE;
  return {
    confirmation_id: id, expires_at: expires.toISOString(), ...view, requires_high_value_confirmation: high,
    next_step: high
      ? `Show this preview. The total is above ₹${HIGH_VALUE}: after the user says yes, ask a second time, then call place_order with confirm_high_value=true.`
      : "Show this preview and call place_order only after the user says yes.",
  };
}

export async function placeOrder(db: Db, u: User, a: { confirmation_id: string; confirm_high_value?: boolean }, now = new Date()) {
  return db.tx(async (q) => {
    const [c] = await q.query("SELECT * FROM confirmations WHERE id=$1 AND user_id=$2 FOR UPDATE", [a.confirmation_id, u.id]);
    if (!c) throw new CommerceError("INVALID_CONFIRMATION", "Unknown confirmation id. Call preview_order first.");
    if (c.used_at) throw new CommerceError("INVALID_CONFIRMATION", "That confirmation id was already used.");
    if (new Date(c.expires_at) <= now) throw new CommerceError("EXPIRED_CONFIRMATION", "The preview expired. Call preview_order again.");
    const { view, hash } = await checkedCart(q, u, c.max_total);
    if (hash !== c.cart_hash) throw new CommerceError("CART_CHANGED", "The cart or address changed. Call preview_order again.");
    if (view.total > HIGH_VALUE && !a.confirm_high_value)
      throw new CommerceError("HIGH_VALUE_CONFIRMATION_REQUIRED",
        `The total ₹${view.total} is above ₹${HIGH_VALUE}. Ask the user to confirm again, then pass confirm_high_value=true.`);
    await q.query("UPDATE confirmations SET used_at=$2 WHERE id=$1", [c.id, now]);
    const id = `ORD-${randomBytes(5).toString("hex").toUpperCase()}`;
    await q.query(
      `INSERT INTO orders(id,user_id,restaurant_id,items,total,address,eta_minutes,status,placed_at)
       VALUES($1,$2,$3,$4,$5,$6,$7,'PLACED',$8)`,
      [id, u.id, view.restaurant_id, JSON.stringify(view.items), view.total, u.address, view.eta_minutes, now]);
    await q.query("DELETE FROM carts WHERE user_id=$1", [u.id]);
    return {
      order_id: id, status: "PLACED" as string, restaurant_name: view.restaurant_name!, items: view.items,
      total: view.total, eta_minutes: view.eta_minutes!,
    };
  });
}

/** Status is a function of elapsed time, so it stays correct even if the server slept or restarted. */
export function statusAt(placedAt: Date, cancelledAt: Date | null, now = new Date()): string {
  if (cancelledAt) return "CANCELLED";
  const i = Math.floor((now.getTime() - placedAt.getTime()) / (STEP() * 1000));
  return STATUSES[Math.max(0, Math.min(i, STATUSES.length - 1))];
}

/** The simulator tick: persists each order's progress. */
export async function tickOrders(db: Db, now = new Date()) {
  const open = await db.query("SELECT id,status,placed_at FROM orders WHERE status NOT IN ('DELIVERED','CANCELLED')");
  for (const o of open) {
    const s = statusAt(new Date(o.placed_at), null, now);
    if (s !== o.status) await db.query("UPDATE orders SET status=$2 WHERE id=$1 AND cancelled_at IS NULL", [o.id, s]);
  }
}

async function ownOrder(q: Queryable, u: User, orderId?: string) {
  const [o] = await q.query(
    `SELECT o.*, r.name AS restaurant_name FROM orders o JOIN restaurants r ON r.id=o.restaurant_id
      WHERE o.user_id=$1 AND ($2::text IS NULL OR o.id=$2) ORDER BY o.placed_at DESC LIMIT 1`, [u.id, orderId ?? null]);
  if (!o) throw new CommerceError("NOT_FOUND", orderId ? `No order ${orderId}.` : "No orders yet.");
  return o;
}

const orderOut = (o: Row, now = new Date()) => ({
  order_id: o.id as string,
  status: statusAt(new Date(o.placed_at), o.cancelled_at ? new Date(o.cancelled_at) : null, now),
  restaurant_name: o.restaurant_name as string, items: o.items as any[], total: o.total as number,
  eta_minutes: o.eta_minutes as number, placed_at: new Date(o.placed_at).toISOString(),
});

export const trackOrder = async (db: Db, u: User, orderId?: string) => orderOut(await ownOrder(db, u, orderId));

export async function cancelOrder(db: Db, u: User, orderId: string, now = new Date()) {
  const o = await ownOrder(db, u, orderId);
  const status = orderOut(o, now).status;
  if (status !== "PLACED" && status !== "ACCEPTED")
    throw new CommerceError("NOT_CANCELLABLE", `The order is ${status} and can no longer be cancelled.`);
  await db.query("UPDATE orders SET status='CANCELLED', cancelled_at=$2 WHERE id=$1", [o.id, now]);
  return orderOut({ ...o, cancelled_at: now }, now);
}

export async function orderHistory(db: Db, u: User, limit = 5) {
  const rows = await db.query(
    `SELECT o.*, r.name AS restaurant_name FROM orders o JOIN restaurants r ON r.id=o.restaurant_id
      WHERE o.user_id=$1 ORDER BY o.placed_at DESC LIMIT $2`, [u.id, limit]);
  return rows.map((o) => ({ ...orderOut(o), restaurant_id: o.restaurant_id as string }));
}
