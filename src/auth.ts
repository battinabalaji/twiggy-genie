import { createHash, randomBytes, randomUUID, scrypt, timingSafeEqual } from "node:crypto";
import { promisify } from "node:util";
import { z } from "zod";
import type { Db } from "./db.ts";
import { ALLERGENS, DIETS, type Allergen, type Diet } from "./safety.ts";
import { CommerceError } from "./errors.ts";

const kdf = promisify(scrypt) as (p: string, s: Buffer, n: number) => Promise<Buffer>;
const sha = (s: string) => createHash("sha256").update(s).digest("hex");

export const CITY_CENTRES: Record<string, [number, number]> = {
  Bengaluru: [12.9716, 77.5946], Mumbai: [19.076, 72.8777], Delhi: [28.6139, 77.209],
  Hyderabad: [17.385, 78.4867], Chennai: [13.0827, 80.2707], Pune: [18.5204, 73.8567],
};

const city = z.string().transform((c, ctx) => {
  const found = Object.keys(CITY_CENTRES).find((k) => k.toLowerCase() === c.trim().toLowerCase());
  if (!found) { ctx.addIssue({ code: "custom", message: `city must be one of ${Object.keys(CITY_CENTRES).join(", ")}` }); return z.NEVER; }
  return found;
});

export const profileSchema = z.object({
  diet: z.enum(DIETS),
  allergens: z.array(z.enum(ALLERGENS)).default([]),
  city,
  budget: z.number().int().positive().max(1_000_000).nullish(),
  address: z.string().trim().max(200).optional(),
  lat: z.number().min(-90).max(90).optional(),
  lng: z.number().min(-180).max(180).optional(),
});
export type ProfileInput = z.infer<typeof profileSchema>;

export interface User {
  id: string; email: string | null; diet: Diet; allergens: Allergen[]; city: string;
  address: string; lat: number; lng: number; budget: number | null;
}
const USER_COLS = "u.id,u.email,u.diet,u.allergens,u.city,u.address,u.lat,u.lng,u.budget";

function location(p: ProfileInput) {
  const [lat, lng] = CITY_CENTRES[p.city];
  return { address: p.address || `${p.city} city centre`, lat: p.lat ?? lat, lng: p.lng ?? lng };
}

export async function createUser(db: Db, p: ProfileInput, login?: { email: string; password: string }): Promise<string> {
  const id = randomUUID();
  let hash: string | null = null;
  if (login) {
    const salt = randomBytes(16);
    hash = `${salt.toString("hex")}:${(await kdf(login.password, salt, 64)).toString("hex")}`;
  }
  const l = location(p);
  const rows = await db.query(
    `INSERT INTO users(id,email,password_hash,diet,allergens,city,address,lat,lng,budget)
     VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) ON CONFLICT (email) DO NOTHING RETURNING id`,
    [id, login?.email.toLowerCase() ?? null, hash, p.diet, p.allergens, p.city, l.address, l.lat, l.lng, p.budget ?? null]);
  if (!rows.length) throw new CommerceError("EMAIL_TAKEN", "That email is already registered.");
  return id;
}

export async function updateProfile(db: Db, userId: string, p: ProfileInput) {
  const l = location(p);
  await db.query("UPDATE users SET diet=$2,allergens=$3,city=$4,address=$5,lat=$6,lng=$7,budget=$8 WHERE id=$1",
    [userId, p.diet, p.allergens, p.city, l.address, l.lat, l.lng, p.budget ?? null]);
  // Anything previewed under the old profile must be previewed again.
  await db.query("DELETE FROM confirmations WHERE user_id=$1", [userId]);
}

export async function login(db: Db, email: string, password: string): Promise<string> {
  const [u] = await db.query("SELECT id,password_hash FROM users WHERE email=$1", [email.toLowerCase()]);
  const [salt, hash] = (u?.password_hash ?? `${"0".repeat(32)}:${"0".repeat(128)}`).split(":");
  const got = await kdf(password, Buffer.from(salt, "hex"), 64);
  if (!u || !timingSafeEqual(got, Buffer.from(hash, "hex"))) throw new CommerceError("BAD_LOGIN", "Wrong email or password.");
  return u.id;
}

export async function issueToken(db: Db, userId: string, days = 30): Promise<string> {
  const token = `twg_${randomBytes(32).toString("base64url")}`;
  await db.query("INSERT INTO tokens(token_hash,user_id,expires_at) VALUES($1,$2,$3)",
    [sha(token), userId, new Date(Date.now() + days * 86_400_000)]);
  return token;
}
export const revokeToken = (db: Db, token: string) => db.query("DELETE FROM tokens WHERE token_hash=$1", [sha(token)]);

export async function userForToken(db: Db, token: string | undefined): Promise<User | null> {
  if (!token) return null;
  const [u] = await db.query<User>(
    `SELECT ${USER_COLS} FROM tokens t JOIN users u ON u.id=t.user_id WHERE t.token_hash=$1 AND t.expires_at>now()`,
    [sha(token)]);
  return u ?? null;
}
