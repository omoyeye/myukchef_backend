// Every chef's operational status: open or close their kitchen to new orders, and set their own
// estimated preparation time, which customers see on the chef's page and dishes.
const mysql = require("mysql2/promise");
const bcrypt = require("bcrypt");
const API = process.env.TEST_API;
let pass = 0, fail = 0;
const ok = (cond, label, extra) => { if (cond) pass++; else { fail++; console.log("FAIL:", label, extra !== undefined ? JSON.stringify(extra).slice(0, 300) : ""); } };
const call = async (method, p, body, token) => {
    const res = await fetch(API + p, { signal: AbortSignal.timeout(60_000), method, headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: body == null ? undefined : JSON.stringify(body) });
    const text = await res.text();
    let data = null;
    try { data = JSON.parse(text); } catch { data = text; }
    return { status: res.status, data };
};
const patient = async (method, p, body) => {
    let r = await call(method, p, body);
    if (r.status === 429) { await new Promise((done) => setTimeout(done, 61_000)); r = await call(method, p, body); }
    return r;
};

(async () => {
    const u = new URL(process.env.DATABASE_URL);
    const db = await mysql.createConnection({ host: u.hostname, port: Number(u.port || 3306), user: decodeURIComponent(u.username), password: decodeURIComponent(u.password), database: process.env.TEST_DB_NAME });
    await db.query("UPDATE users SET password=? WHERE email LIKE 'demo.chef.%'", [await bcrypt.hash("ChefTest-2026x", 10)]);
    const [[chef]] = await db.query("SELECT c.id, u.email FROM chefs c JOIN users u ON u.id = c.user_id WHERE u.email LIKE 'demo.chef.%' AND c.status = 'approved' ORDER BY c.id LIMIT 1");
    const token = (await patient("POST", "/auth/login", { email: chef.email, password: "ChefTest-2026x", portal: "chef" })).data.token;
    ok(!!token, "chef signs in");
    const mine = async () => (await call("GET", "/chefs/me", null, token)).data;
    const dishOf = async () => (await call("GET", "/chefs/products/public")).data.find((d) => d.chef?.id === chef.id);

    // ===== Preparation time =====
    ok((await mine()).prepMinMinutes === null, "no preparation time to start with (MYUKCHEF's is used)");
    ok((await call("PUT", "/chefs/me", { prepMinMinutes: 20 }, token)).status === 400, "both times are needed");
    ok((await call("PUT", "/chefs/me", { prepMinMinutes: 50, prepMaxMinutes: 30 }, token)).status === 400, "the first can't be bigger than the second");
    ok((await call("PUT", "/chefs/me", { prepMinMinutes: 2, prepMaxMinutes: 30 }, token)).status === 400, "at least 5 minutes");
    ok((await call("PUT", "/chefs/me", { prepMinMinutes: 30, prepMaxMinutes: 900 }, token)).status === 400, "at most 10 hours");
    ok((await call("PUT", "/chefs/me", { prepMinMinutes: "abc", prepMaxMinutes: 30 }, token)).status === 400, "numbers only");
    let r = await call("PUT", "/chefs/me", { prepMinMinutes: 25, prepMaxMinutes: 45 }, token);
    ok(r.status === 200 && r.data.prepMinMinutes === 25 && r.data.prepMaxMinutes === 45, "the chef saves 25 to 45 minutes", r.data);
    r = await call("GET", `/chefs/${chef.id}`);
    ok(r.data.prepMinMinutes === 25 && r.data.prepMaxMinutes === 45, "customers see it on the chef's page", r.data);
    const dish = await dishOf();
    ok(dish && dish.chef.prepTime && dish.chef.prepTime.min === 25 && dish.chef.prepTime.max === 45, "and on the chef's dishes", dish?.chef);
    r = await call("PUT", "/chefs/me", { displayName: (await mine()).displayName }, token);
    ok(r.data.prepMinMinutes === 25, "saving other profile details keeps the time", r.data.prepMinMinutes);
    r = await call("PUT", "/chefs/me", { prepMinMinutes: null, prepMaxMinutes: null }, token);
    ok(r.status === 200 && r.data.prepMinMinutes === null && r.data.prepMaxMinutes === null, "clearing both goes back to MYUKCHEF's time", r.data);
    ok((await dishOf())?.chef.prepTime === null, "and dishes stop showing the chef's own time");

    // ===== Kitchen open or closed =====
    r = await call("PUT", "/chefs/me", { ordersPaused: true }, token);
    ok(r.status === 200 && r.data.ordersPaused === true, "the chef closes the kitchen", r.data.ordersPaused);
    ok((await call("GET", `/chefs/${chef.id}`)).data.paused === true, "customers see the kitchen is closed");
    ok((await dishOf())?.chef.paused === true, "and so do the chef's dishes");
    r = await call("PUT", "/chefs/me", { ordersPaused: false }, token);
    ok(r.data.ordersPaused === false && (await call("GET", `/chefs/${chef.id}`)).data.paused === false, "and opens it again");

    // ===== Only the chef =====
    const someone = (await patient("POST", "/auth/register", { name: "Kit Customer", email: "kit.kitchen@test.local", password: "TestPass-2026x", acceptTerms: true })).data.token;
    ok((await call("PUT", "/chefs/me", { ordersPaused: true }, someone)).status === 404, "a customer has no kitchen to close");
    ok((await call("PUT", "/chefs/me", { ordersPaused: true })).status === 401, "must be signed in");

    await db.end();
    console.log(`kitchen status: ${pass} passed, ${fail} failed`);
    process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
