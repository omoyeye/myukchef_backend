// Branded PDF invoices and receipts: customers get one for each order, event booking and meal plan
// delivery; chefs get one for each payout. Each is only for the person it belongs to and admins.
const path = require("path");
const backend = path.resolve(__dirname, "../..");
require(path.join(backend, "node_modules/dotenv")).config({ path: path.join(backend, ".env"), quiet: true });
const mysql = require(path.join(backend, "node_modules/mysql2/promise"));
const bcrypt = require(path.join(backend, "node_modules/bcrypt"));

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
/** Fetches a document and reports whether it's a real PDF. */
const pdf = async (p, token) => {
    const res = await fetch(API + p, { signal: AbortSignal.timeout(60_000), headers: token ? { Authorization: `Bearer ${token}` } : {} });
    const bytes = Buffer.from(await res.arrayBuffer());
    return {
        status: res.status,
        isPdf: res.headers.get("content-type") === "application/pdf" && bytes.subarray(0, 5).toString() === "%PDF-",
        name: /filename="([^"]+)"/.exec(res.headers.get("content-disposition") ?? "")?.[1] ?? "",
        inline: (res.headers.get("content-disposition") ?? "").startsWith("inline"),
        size: bytes.length,
    };
};

(async () => {
    const u = new URL(process.env.DATABASE_URL);
    const db = await mysql.createConnection({ host: u.hostname, port: Number(u.port || 3306), user: decodeURIComponent(u.username), password: decodeURIComponent(u.password), database: process.env.TEST_DB_NAME });
    await db.query("UPDATE users SET password=? WHERE email LIKE 'demo.chef.%'", [await bcrypt.hash("ChefTest-2026x", 10)]);
    const login = async (email, password, portal) => (await call("POST", "/auth/login", { email, password, portal })).data.token;
    const admin = await login("admin@test.local", "AdminTest-2026x", "admin");
    const register = async (name, email) => (await call("POST", "/auth/register", { name, email, password: "TestPass-2026x", acceptTerms: true })).data?.token ?? await login(email, "TestPass-2026x");
    const dana = await register("Dana Docs", "dana.docs@test.local");
    const eli = await register("Eli Other", "eli.docs@test.local");
    ok(admin && dana && eli, "sign in");

    // ===== A customer's order =====
    const dish = (await call("GET", "/chefs/products/public")).data.find((d) => d.chef && !d.chef.paused);
    const placed = await call("POST", "/orders", {
        items: [{ menuItem: { id: dish.id, name: dish.name }, quantity: 2, selectedModifiers: [] }],
        deliveryMethod: "delivery",
        tip: 3,
        deliveryAddress: { firstName: "Dana", lastName: "Docs", email: "dana.docs@test.local", phone: "07123456780", line1: "9 Receipt Road", city: "London", postcode: "E1 6AN" },
    }, dana);
    ok(placed.status === 201 || placed.status === 200, "order placed", placed.data);
    const orderId = placed.data.id;
    const [[row]] = await db.query("SELECT charges, tracking_token FROM orders WHERE id=?", [orderId]);
    const charges = typeof row.charges === "string" ? JSON.parse(row.charges) : row.charges;
    ok(charges && charges.subtotal === Math.round(dish.price * 2 * 100) / 100 && charges.tip === 3, "the order keeps what its total was made of, for the receipt", charges);

    let d = await pdf(`/documents/orders/${orderId}`, dana);
    ok(d.status === 200 && d.isPdf && d.size > 2000, "customer downloads their order's PDF", d);
    ok(/^MYUKCHEF-(invoice|receipt)-order-\d+\.pdf$/.test(d.name), "with a clear file name", d.name);
    ok((await pdf(`/documents/orders/${orderId}?view=1`, dana)).inline, "or opens it in the browser");
    ok((await pdf(`/documents/orders/${orderId}`, eli)).status === 404, "another customer can't");
    ok((await pdf(`/documents/orders/${orderId}`)).status === 401, "must be signed in");
    ok((await pdf(`/documents/orders/${orderId}?t=${row.tracking_token}`)).isPdf, "a guest can with their tracking code");
    ok((await pdf(`/documents/orders/${orderId}?t=wrong-code`)).status === 404, "but not with a wrong code");
    ok((await pdf(`/documents/orders/${orderId}`, admin)).isPdf, "admins can");
    ok((await pdf(`/documents/orders/abc`, dana)).status === 404, "a bad number is just not found");

    // ===== Event bookings and meal plan deliveries =====
    const [[event]] = await db.query("SELECT e.id, e.user_id FROM events e ORDER BY e.id LIMIT 1");
    if (event) {
        await db.query("UPDATE users SET password=? WHERE id=?", [await bcrypt.hash("TestPass-2026x", 10), event.user_id]);
        const [[owner]] = await db.query("SELECT email FROM users WHERE id=?", [event.user_id]);
        const ownerToken = await login(owner.email, "TestPass-2026x");
        ok((await pdf(`/documents/events/${event.id}`, ownerToken)).isPdf, "a customer downloads their event booking's PDF");
        ok((await pdf(`/documents/events/${event.id}`, eli)).status === 404, "nobody else can");
        ok((await pdf(`/documents/events/${event.id}`, admin)).isPdf, "admins can");
    }
    const [[week]] = await db.query("SELECT w.id, p.user_id FROM meal_plan_weeks w JOIN meal_plans p ON p.id = w.plan_id ORDER BY w.id LIMIT 1");
    if (week) {
        await db.query("UPDATE users SET password=? WHERE id=?", [await bcrypt.hash("TestPass-2026x", 10), week.user_id]);
        const [[owner]] = await db.query("SELECT email FROM users WHERE id=?", [week.user_id]);
        const ownerToken = await login(owner.email, "TestPass-2026x");
        ok((await pdf(`/documents/plan-weeks/${week.id}`, ownerToken)).isPdf, "a customer downloads a meal plan delivery's PDF");
        ok((await pdf(`/documents/plan-weeks/${week.id}`, eli)).status === 404, "nobody else can");
        ok((await pdf(`/documents/plan-weeks/${week.id}`, admin)).isPdf, "admins can");
    }

    // ===== Chef payouts =====
    const [[inv]] = await db.query("SELECT i.id, u.email FROM chef_invoices i JOIN chefs c ON c.id = i.chef_id JOIN users u ON u.id = c.user_id ORDER BY i.id LIMIT 1");
    if (inv) {
        const chef = await login(inv.email, "ChefTest-2026x", "chef");
        d = await pdf(`/documents/payouts/${inv.id}`, chef);
        ok(d.isPdf && /^MYUKCHEF-(invoice|receipt)-(INV|RCT)-\d{4}-\d{6}\.pdf$/.test(d.name), "a chef downloads their payout invoice or receipt", d);
        const [[other]] = await db.query("SELECT u.email FROM chefs c JOIN users u ON u.id = c.user_id WHERE u.email LIKE 'demo.chef.%' AND u.email <> ? LIMIT 1", [inv.email]);
        if (other) ok((await pdf(`/documents/payouts/${inv.id}`, await login(other.email, "ChefTest-2026x", "chef"))).status === 404, "another chef can't");
        ok((await pdf(`/documents/payouts/${inv.id}`, dana)).status === 404, "customers can't");
        ok((await pdf(`/documents/payouts/${inv.id}`, admin)).isPdf, "admins can");
    } else {
        console.log("(no payout invoices in the test data; skipped the chef checks)");
    }

    await db.end();
    console.log(`documents: ${pass} passed, ${fail} failed`);
    process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
