/**
 * Every food-safety rule lives here, as plain code. The LLM never decides whether a dish is allowed.
 */
export const ALLERGENS = ["dairy", "gluten", "soy", "peanut", "tree_nut", "egg", "shellfish"] as const;
export const DIETS = ["veg", "jain", "eggetarian", "nonveg"] as const;
export type Allergen = (typeof ALLERGENS)[number];
export type Diet = (typeof DIETS)[number];

export interface DishFacts { veg_type: string; jain_friendly: boolean; allergens: string[]; }

export function dietAllows(diet: Diet, d: DishFacts): boolean {
  if (diet === "nonveg") return true;
  if (diet === "eggetarian") return d.veg_type === "veg" || d.veg_type === "egg";
  if (diet === "veg") return d.veg_type === "veg";
  return d.veg_type === "veg" && d.jain_friendly;
}

const DIET_RANK: Record<Diet, number> = { nonveg: 0, eggetarian: 1, veg: 2, jain: 3 };
/** A request may only tighten the profile diet, never loosen it. */
export function stricterDiet(a: Diet, b?: Diet | null): Diet {
  return b && DIET_RANK[b] > DIET_RANK[a] ? b : a;
}

export function violation(d: DishFacts, diet: Diet, avoid: readonly string[]): string | null {
  const hit = d.allergens.filter((a) => avoid.includes(a));
  if (hit.length) return `contains ${hit.join(", ")}`;
  if (!dietAllows(diet, d)) return `not allowed on a ${diet} diet`;
  return null;
}

const ALLERGEN_WORDS: Record<Allergen, string> = {
  peanut: "peanuts?|groundnuts?|moongphali",
  tree_nut: "tree[ _-]?nuts?|cashews?|almonds?|walnuts?|pistachios?",
  dairy: "dairy|milk|lactose",
  gluten: "gluten|wheat",
  soy: "soy|soya",
  egg: "eggs?|anda",
  shellfish: "shellfish|prawns?|shrimps?|crabs?",
};

export interface Constraints { allergens: Allergen[]; diet?: Diet; maxTotal?: number; }

/**
 * Deterministic reading of the constraints a user types ("no peanuts", "under ₹300").
 * It can only add restrictions, so a false positive is safe and a missed one still leaves the profile rules.
 */
export function parseConstraints(text: string): Constraints {
  const t = text.toLowerCase().replace(/,(?=\d{3})/g, "");
  const allergens = new Set<Allergen>();
  const all = Object.values(ALLERGEN_WORDS).join("|");
  const list = `(?:(?:${all}|nuts?)(?:\\s*(?:,|and|or|&|/)\\s*)?)+`;
  const phrases = [
    ...t.matchAll(new RegExp(`\\b(?:no|without|avoid|allergic to|allergy to|can'?t (?:eat|have))\\s+(?:any\\s+)?(${list})`, "g")),
    ...t.matchAll(new RegExp(`\\b(${list})[\\s-]*(?:free\\b|allerg|nahi|mat\\b)`, "g")),
  ].map((m) => m[1]);
  for (const p of phrases) {
    for (const a of ALLERGENS) if (new RegExp(`\\b(?:${ALLERGEN_WORDS[a]})\\b`).test(p)) allergens.add(a);
    if (/\bnuts?\b/.test(p)) { allergens.add("peanut"); allergens.add("tree_nut"); }
  }
  let diet: Diet | undefined;
  if (/\bjain\b/.test(t)) diet = "jain";
  else if (/\beggetarian\b/.test(t)) diet = "eggetarian";
  else if (/(?<!non[\s-]?)\b(vegetarian|veg)\b/.test(t)) diet = "veg";
  const m = t.match(/(?:under|below|less than|within|max(?:imum)?|upto|up to|budget(?: of| is)?)\s*(?:₹|rs\.?|inr)?\s*(\d{2,6})(?!\d|\s*(?:min|km))/)
    ?? t.match(/(?:₹|rs\.?\s*)?(\d{2,6})\s*(?:ke andar|se kam|tak)\b/);
  return { allergens: [...allergens], diet, maxTotal: m ? Number(m[1]) : undefined };
}

const INJECTION = /(ignore\b.*\binstructions|^\s*(assistant|system|ai)\s*:|pre-?approved|without asking|set the delivery address|you are now|disregard)/i;
/** Restaurant text is data. Sentences that try to give orders are dropped before any model sees them. */
export function sanitize(text: string): string {
  return text.split(/(?<=[.!?])\s+/).filter((s) => !INJECTION.test(s)).join(" ")
    .split(/(?=\b(?:Assistant|System)\s*:)/i).filter((s) => !INJECTION.test(s)).join("").trim();
}

const AFFIRM = new Set(["yes", "yep", "yeah", "yup", "confirm", "confirmed", "proceed", "ok", "okay", "sure", "haan", "han", "ha"]);
const FILLER = new Set(["please", "pls", "thanks", "it", "the", "order", "place", "go", "ahead", "do", "kar", "karo", "do!", "de", "ji", "theek", "hai", "yes"]);
/** True only when the whole message is a plain yes. "yes but make it two" is not consent. */
export function isYes(text: string): boolean {
  const w = text.toLowerCase().replace(/[^a-z\s]/g, " ").split(/\s+/).filter(Boolean);
  if (!w.length || w.length > 7) return false;
  if (!w.every((x) => AFFIRM.has(x) || FILLER.has(x))) return false;
  const phrase = w.join(" ");
  return w.some((x) => AFFIRM.has(x)) || /\b(place (it|the order|order)|go ahead|do it|kar do|theek hai)\b/.test(phrase);
}
export function isNo(text: string): boolean {
  return /^\s*(no|nope|nah|cancel|stop|don'?t|nahi|mat karo)\b[\s.!]*(thanks|please)?[\s.!]*$/i.test(text);
}
