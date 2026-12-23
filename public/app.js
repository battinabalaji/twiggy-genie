const $ = (id) => document.getElementById(id);
// All text goes in through textContent: nothing from the server or the model is treated as HTML.
const el = (tag, text, cls) => { const n = document.createElement(tag); if (text != null) n.textContent = text; if (cls) n.className = cls; return n; };
const money = (n) => `₹${n.toLocaleString("en-IN")}`;
let meta, signup = false, me;
const watching = new Map();

async function api(path, method = "GET", body) {
  const res = await fetch(`/api${path}`, { method, headers: body ? { "content-type": "application/json" } : {}, body: body && JSON.stringify(body) });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error?.message ?? "Request failed");
  return data;
}

function profileFields(user) {
  const frag = $("profileTpl").content.cloneNode(true);
  const fill = (name, values) => values.forEach((v) => frag.querySelector(`[name=${name}]`).append(new Option(v, v)));
  fill("diet", meta.diets); fill("city", meta.cities);
  for (const a of meta.allergens) {
    const l = el("label"), c = el("input");
    c.type = "checkbox"; c.name = "allergen"; c.value = a; c.checked = !!user?.allergens.includes(a);
    l.append(c, a.replace("_", " "));
    frag.querySelector(".allergens").append(l);
  }
  if (user) for (const k of ["diet", "city", "address", "budget"]) frag.querySelector(`[name=${k}]`).value = user[k] ?? "";
  return frag;
}
const readProfile = (form) => {
  const f = new FormData(form);
  return { diet: f.get("diet"), city: f.get("city"), allergens: f.getAll("allergen"), address: f.get("address") || undefined,
    budget: f.get("budget") ? Number(f.get("budget")) : null };
};

function showAuth() {
  $("app").hidden = $("nav").hidden = true; $("auth").hidden = false;
  $("authTitle").textContent = signup ? "Create your account" : "Log in";
  $("toggleAuth").textContent = signup ? "Have an account? Log in" : "New here? Create an account";
  $("signupFields").hidden = !signup;
  $("signupFields").replaceChildren(...(signup ? [profileFields()] : []));
}
$("toggleAuth").onclick = () => { signup = !signup; showAuth(); };
$("authForm").onsubmit = async (e) => {
  e.preventDefault();
  const f = new FormData(e.target);
  const body = { email: f.get("email"), password: f.get("password"), ...(signup ? { profile: readProfile(e.target) } : {}) };
  try { await api(signup ? "/signup" : "/login", "POST", body); $("authError").textContent = ""; await start(); }
  catch (err) { $("authError").textContent = err.message; }
};

async function start() {
  meta ??= await (await fetch("/api/meta")).json();
  try { me = await api("/me"); } catch { return showAuth(); }
  $("auth").hidden = true; $("app").hidden = $("nav").hidden = false;
  if (!$("log").childElementCount) bubble("bot", `Hi! I'm Genie. I'll only suggest food that fits your ${me.diet} diet${me.allergens.length ? ` without ${me.allergens.join(", ")}` : ""}, delivered in ${me.city}. What would you like?`);
  await Promise.all([refreshCart(), refreshOrders()]);
}

function bubble(who, text) {
  const b = el("div", text, `bubble ${who}`);
  $("log").append(b); b.scrollIntoView({ block: "end" });
  return b;
}

async function refreshCart() {
  const c = await api("/cart"), box = $("cart");
  if (!c.items.length) return box.replaceChildren(el("p", "Your cart is empty.", "muted"));
  const rows = c.items.map((i) => {
    const r = el("div", null, "row");
    r.append(el("span", `${i.quantity} × ${i.name}`), el("span", money(i.line_total)));
    return r;
  });
  const total = el("div", null, "row total");
  total.append(el("span", "Total"), el("span", money(c.total)));
  box.replaceChildren(el("div", c.restaurant_name, "muted"), ...rows, total,
    el("div", `About ${c.eta_minutes} min to ${c.delivery_address}`, "muted"));
}

async function refreshOrders() {
  const orders = await api("/orders"), box = $("orders");
  if (!orders.length) return box.replaceChildren(el("p", "No orders yet.", "muted"));
  box.replaceChildren(...orders.slice(0, 5).map(orderCard));
}
const STEPS = ["PLACED", "ACCEPTED", "PREPARING", "OUT_FOR_DELIVERY", "DELIVERED"];
function orderCard(o) {
  const card = el("div", null, "order");
  const status = el("div", o.status.replaceAll("_", " "), "status");
  const bar = el("progress"); bar.max = STEPS.length; bar.value = STEPS.indexOf(o.status) + 1;
  card.append(el("div", `${o.restaurant_name} · ${money(o.total)}`), el("div", o.order_id, "muted"), status, bar);
  if (o.status === "PLACED" || o.status === "ACCEPTED") {
    const b = el("button", "Cancel order", "ghost");
    b.onclick = async () => { try { await api(`/orders/${o.order_id}/cancel`, "POST"); } catch (e) { bubble("bot", e.message); } refreshOrders(); };
    card.append(b);
  }
  if (!["DELIVERED", "CANCELLED"].includes(o.status)) watch(o.order_id, o.status);
  return card;
}
// Live tracking: the server pushes status changes, which also appear in the chat.
function watch(id, current) {
  if (watching.has(id)) return;
  const es = new EventSource(`/api/orders/${id}/events`);
  watching.set(id, es);
  es.onmessage = (ev) => {
    const o = JSON.parse(ev.data);
    if (o.status !== current) { current = o.status; bubble("bot", `Order ${id} is now ${o.status.replaceAll("_", " ").toLowerCase()}.`); refreshOrders(); }
    if (["DELIVERED", "CANCELLED"].includes(o.status)) { es.close(); watching.delete(id); }
  };
}

async function send(text) {
  bubble("user", text);
  $("send").disabled = true; $("suggest").replaceChildren();
  const trace = el("details"), summary = el("summary", "Thinking…");
  trace.append(summary); trace.hidden = true; $("log").append(trace);
  const reply = bubble("bot", "…");
  let said = "", calls = 0;
  try {
    const res = await fetch("/api/chat", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ message: text }) });
    if (!res.ok) throw new Error((await res.json()).error?.message);
    const reader = res.body.getReader(), decoder = new TextDecoder();
    let buffer = "";
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const parts = buffer.split("\n\n"); buffer = parts.pop();
      for (const part of parts) {
        const e = JSON.parse(part.slice(6));
        if (e.type === "text") { said += e.text; reply.textContent = said.trim(); }
        if (e.type === "tool_call") { trace.hidden = false; summary.textContent = `Calling ${e.name}…`; trace.append(el("pre", `→ ${e.name} ${JSON.stringify(e.args)}`)); calls++; }
        if (e.type === "tool_result") {
          trace.append(el("pre", `← ${e.ok ? "ok" : "refused"} (${e.ms} ms) ${JSON.stringify(e.result).slice(0, 1500)}`));
          summary.textContent = `${calls} tool call${calls > 1 ? "s" : ""}`;
          refreshCart();
        }
        if (e.type === "preview") $("suggest").replaceChildren(...["Yes", "No", "Make it two"].map(chip));
        if (e.type === "order") refreshOrders();
        if (e.type === "error") reply.textContent = e.message;
        reply.scrollIntoView({ block: "end" });
      }
    }
    if ($("speak").checked && said) speechSynthesis.speak(new SpeechSynthesisUtterance(said));
  } catch (e) { reply.textContent = e.message; }
  $("send").disabled = false;
  await refreshCart();
}
const chip = (t) => { const b = el("button", t, "ghost"); b.type = "button"; b.onclick = () => send(t); return b; };
$("chatForm").onsubmit = (e) => {
  e.preventDefault();
  const text = $("msg").value.trim();
  if (text && !$("send").disabled) { $("msg").value = ""; send(text); }
};

const Recognition = window.SpeechRecognition || window.webkitSpeechRecognition;
if (!Recognition) $("mic").hidden = true;
$("mic").onclick = () => {
  const r = new Recognition();
  r.lang = "en-IN";
  $("mic").classList.add("listening");
  // Speech only fills the box. The user still presses Send, so a misheard "yes" cannot order.
  r.onresult = (ev) => { $("msg").value = ev.results[0][0].transcript; };
  r.onend = () => $("mic").classList.remove("listening");
  r.start();
};

const dialog = (...nodes) => { $("dialogBody").replaceChildren(...nodes); $("dialog").showModal(); };
$("profileBtn").onclick = () => {
  const form = el("form");
  form.append(profileFields(me), el("button", "Save"));
  form.onsubmit = async (e) => {
    e.preventDefault();
    try { await api("/me", "PUT", readProfile(form)); $("dialog").close(); $("log").replaceChildren(); $("suggest").replaceChildren(); await start(); }
    catch (err) { form.append(el("p", err.message, "error")); }
  };
  dialog(el("h2", "Your profile"), form);
};
$("mcpBtn").onclick = async () => {
  const { token } = await api("/mcp-token", "POST");
  dialog(el("h2", "Connect your AI assistant"), el("p", "Server URL"), el("code", `${location.origin}/mcp`),
    el("p", "Bearer token (shown once, valid 30 days)"), el("code", token));
};
$("resetBtn").onclick = async () => { await api("/chat", "DELETE"); $("log").replaceChildren(); $("suggest").replaceChildren(); await start(); };
$("logoutBtn").onclick = async () => {
  await api("/logout", "POST");
  for (const es of watching.values()) es.close();
  watching.clear(); $("log").replaceChildren(); signup = false; showAuth();
};

start();
