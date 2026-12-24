// Safety checks: sessions ending when a password changes or an account closes, reset links, order
// numbers giving nothing private away, refused prices and discounts, names on public reviews, closing
// driver and chef accounts, and chefs answering for the drivers they add.
const path = require("path");
const crypto = require("crypto");
const backend = path.resolve(__dirname, "../..");
require(path.join(backend, "node_modules/dotenv")).config({ path: path.join(backend, ".env"), quiet: true });
const mysql = require(path.join(backend, "node_modules/mysql2/promise"));
const bcrypt = require(path.join(backend, "node_modules/bcrypt"));

const API = process.env.TEST_API;
let pass = 0, fail = 0;
const ok = (cond, label, extra) => { if (cond) pass++; else { fail++; console.log("FAIL:", label, extra !== undefined ? JSON.stringify(extra).slice(0, 400) : ""); } };
const call = async (method, p, body, token) => {
    const res = await fetch(API + p, { signal: AbortSignal.timeout(60_000), method, headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: body ? JSON.stringify(body) : undefined });
    const text = await res.text();
    let data = null;
    try { data = JSON.parse(text); } catch { data = text; }
    return { status: res.status, data };
};
const patient = async (method, p, body, token) => {
    let r = await call(method, p, body, token);
    if (r.status === 429) { await new Promise((done) => setTimeout(done, 61_000)); r = await call(method, p, body, token); }
    return r;
};
const PASS = "SafeTest-2026x";

(async () => {
    const u = new URL(process.env.DATABASE_URL);
    const db = await mysql.createConnection({ host: u.hostname, port: Number(u.port || 3306), user: decodeURIComponent(u.username), password: decodeURIComponent(u.password), database: process.env.TEST_DB_NAME });
    // Accounts are made straight in the database, to stay clear of the sign-up limit.
    const hash = await bcrypt.hash(PASS, 10);
    const person = async (name, email, role = "customer") => (await db.query("INSERT INTO users (name, email, password, role) VALUES (?, ?, ?, ?)", [name, email, hash, role]))[0].insertId;
    await db.query("UPDATE users SET password = ? WHERE email LIKE 'demo.chef.%'", [hash]);
    const login = async (email, portal = "customer", password = PASS) => (await patient("POST", "/auth/login", { email, password, portal })).data.token;
    const resetLink = async (userId) => {
        const token = crypto.randomBytes(16).toString("hex");
        await db.query("INSERT INTO password_reset_tokens (user_id, token, expires_at) VALUES (?, ?, DATE_ADD(NOW(), INTERVAL 1 HOUR))", [userId, crypto.createHash("sha256").update(token).digest("hex")]);
        return token;
    };

    const admin = await login("admin@test.local", "admin", "AdminTest-2026x");
    const sid = await person("Sid Safety-Smith", "sid.safe@test.local");
    const sidToken = await login("sid.safe@test.local");
    ok(admin && sidToken, "sign in");

    // ===== Passwords and sessions =====
    const [one, two] = [await resetLink(sid), await resetLink(sid)];
    ok((await patient("POST", "/auth/reset-password", { token: one, newPassword: "short" })).status === 400, "a short password is refused");
    ok((await patient("POST", "/auth/reset-password", { token: one, newPassword: { length: 20 } })).status === 400, "a password that isn't text is refused");
    ok((await patient("POST", "/auth/reset-password", { token: one, newPassword: "x".repeat(80) })).status === 400, "and one longer than can be checked");
    let r = await patient("POST", "/auth/reset-password", { token: one, newPassword: PASS });
    ok(r.status === 200, "a reset link sets a new password", r.data);
    ok((await call("GET", "/auth/me", null, sidToken)).status === 401, "which signs out every device");
    ok((await patient("POST", "/auth/reset-password", { token: two, newPassword: PASS })).status === 400, "and stops other reset links working");
    const sidNow = await login("sid.safe@test.local");
    r = await call("GET", "/auth/me", null, sidNow);
    ok(r.status === 200 && !JSON.stringify(r.data).includes("sessionVersion"), "signing in again works", r.data);

    // ===== What an order number gives away =====
    const dish = (await call("GET", "/chefs/products/public")).data.find((d) => d.chef && !d.chef.paused);
    const body = (extra = {}) => ({
        items: [{ menuItem: { id: dish.id, name: dish.name }, quantity: 1, selectedModifiers: [], specialInstructions: "Allergic to nuts" }], deliveryMethod: "pickup",
        deliveryAddress: { firstName: "Sid", lastName: "Safety-Smith", email: "sid.safe@test.local", phone: "07123456789", injected: "x" }, ...extra,
    });
    r = await call("POST", "/orders", body(), sidNow);
    const orderId = r.data.id;
    ok(orderId && r.data.trackingToken, "an order is placed", r.data);
    const mine = (await call("GET", `/orders/${orderId}`, null, sidNow)).data;
    ok(mine.items?.length === 1 && !mine.limited && !("injected" in (mine.deliveryAddress ?? {})), "the customer sees all of it, and only known address parts are kept", mine.deliveryAddress);
    ok((await call("GET", `/orders/${orderId}?t=${r.data.trackingToken}`)).data.items?.length === 1, "so does the private link");
    const stranger = await call("GET", `/orders/${orderId}`);
    ok(stranger.status === 200 && stranger.data.limited === true && stranger.data.status, "the number alone shows only the stage", stranger.data);
    ok(!/nuts|Safety|total|userId|displayName/i.test(JSON.stringify(stranger.data)), "nothing about the food, price or person", stranger.data);

    // ===== Orders that make no sense =====
    ok((await call("POST", "/orders", { items: [{}], deliveryMethod: "pickup" })).status === 400, "an item with no dish is refused, not a crash");
    ok((await call("POST", "/orders", { items: "all", deliveryMethod: "pickup" })).status === 400, "so are items that aren't a list");
    ok((await call("POST", "/orders", body({ deliveryMethod: "delivery" }), sidNow)).status === 400, "a delivery needs an address");
    ok((await call("POST", "/addresses", {}, sidNow)).status === 400, "a saved address can't be empty");

    // ===== Prices and discounts =====
    const [[chefRow]] = await db.query("SELECT c.id, u.id AS userId, u.email, u.name FROM chef_products p JOIN chefs c ON c.id = p.chef_id JOIN users u ON u.id = c.user_id WHERE p.id = ?", [dish.id]);
    const chef = await login(chefRow.email, "chef");
    const plate = (price) => ({ name: "Test stew", description: "Slow cooked", category: "mains", image: "/uploads/x.jpg", price, allergens: [], allergensDeclared: true });
    for (const price of [-5, "abc", 0, null]) ok((await call("POST", "/chefs/me/products", plate(price), chef)).status === 400, `a dish can't cost ${price}`);
    ok((await call("PATCH", `/chefs/me/products/${dish.id}/sold-out`, { isSoldOut: true }, chef)).status === 200, "a chef marks a dish sold out");
    let [[row]] = await db.query("SELECT is_sold_out AS sold, approval_status AS status FROM chef_products WHERE id = ?", [dish.id]).catch(async () => db.query("SELECT * FROM chef_products WHERE id = ?", [dish.id]));
    ok(!JSON.stringify(row).includes("pending"), "without sending it back for checking", row);
    await call("PATCH", `/chefs/me/products/${dish.id}/sold-out`, { isSoldOut: false }, chef);
    ok((await call("PATCH", `/chefs/me/products/${dish.id}/sold-out`, { isSoldOut: true }, sidNow)).status === 404, "only the dish's chef can");
    const code = (extra) => call("POST", "/discounts", { code: "SAFE10", type: "percentage", value: 10, ...extra }, admin);
    for (const bad of [{ value: 150 }, { value: -5 }, { type: "free" }, { code: "a b" }, { minOrderAmount: -1 }]) ok((await code(bad)).status === 400, `a discount of ${JSON.stringify(bad)} is refused`);
    ok((await code({ isFirstOrderOnly: true })).status < 300, "a sensible one is saved");
    ok((await code({})).status === 400, "the same code twice is refused, not a crash");
    ok((await call("GET", "/discounts/validate/SAFE10?amount=50", null, sidNow)).status === 400, "not a first order any more");
    await call("PATCH", `/orders/${orderId}/status`, { status: "cancelled" }, admin);
    ok((await call("GET", "/discounts/validate/SAFE10?amount=50", null, sidNow)).status === 200, "a cancelled order doesn't use up the first-order discount");
    ok(!("delivery_code_config" in (await call("GET", "/settings")).data) && !("wallet_points_converted" in (await call("GET", "/settings")).data), "how delivery codes are checked isn't public");
    ok((await call("POST", "/settings", { key: "Bad Key!", value: {} }, admin)).status === 400, "odd setting names are refused");

    // ===== Names on public reviews =====
    const [[anyDish]] = await db.query("SELECT id FROM products LIMIT 1");
    await db.query("INSERT INTO reviews (user_id, product_id, rating, comment, status) VALUES (?, ?, 5, 'Lovely', 'approved')", [sid, anyDish.id]);
    const seen = JSON.stringify([(await call("GET", "/reviews/featured")).data, (await call("GET", `/reviews/product/${anyDish.id}`)).data]);
    ok(!seen.includes("Safety-Smith") && seen.includes("Sid S."), "reviews show a first name and initial", seen.slice(0, 300));

    // ===== Chefs answer for their drivers =====
    const vic = await person("Vic Vouched", "vic.driver@test.local", "driver");
    await db.query("INSERT INTO drivers (user_id, phone, vehicle, area, status) VALUES (?, '+44 7700 900333', 'car', 'London', 'pending')", [vic]);
    const vicToken = await login("vic.driver@test.local", "driver");
    const invite = (extra) => patient("POST", "/drivers/chef/invite", { name: "Vic", email: "vic.driver@test.local", phone: "07700900333", vehicle: "car", agree: true, ...extra }, chef);
    r = await invite({ phone: "07700900999" });
    ok(r.status === 400 && /phone number/.test(r.data.error), "an email alone doesn't let a chef claim a driver", r.data);
    ok((await invite({ agree: undefined })).status === 400, "nor without agreeing to answer for them");
    ok((await invite()).data.existing === true, "with the right number they join the team");
    ok((await call("GET", "/notifications", null, vicToken)).data.some((n) => /added you as their driver/.test(n.title)), "and the driver is told");
    r = await call("GET", "/drivers/me", null, vicToken);
    ok(r.data.vouched === true && r.data.referredBy, "the driver sees who vouches for them", r.data);
    const vicAdmin = (await call("GET", "/drivers/admin", null, admin)).data.drivers.find((d) => d.email === "vic.driver@test.local");
    ok(vicAdmin.vouch?.name === chefRow.name && vicAdmin.vouch.at && vicAdmin.vouch.version, "admins see who agreed and when", vicAdmin.vouch);

    await db.query("UPDATE chefs SET latitude = 51.5155, longitude = -0.0722 WHERE id = ?", [chefRow.id]);
    r = await call("POST", "/orders", body({ deliveryMethod: "delivery", deliveryAddress: { firstName: "Sid", lastName: "S", email: "sid.safe@test.local", phone: "07123456789", line1: "9 Drop Road", city: "London", postcode: "E1 6AN" } }), sidNow);
    const drop = r.data.id;
    ok(drop, "a delivery order", r.data);
    r = await call("GET", `/drivers/chef/orders/${drop}`, null, chef);
    ok(r.data.drivers?.some((d) => d.id === vicAdmin.id && d.mine && d.vouchedBy), "their trusted driver is in the chef's list", r.data);
    r = await call("POST", `/drivers/chef/orders/${drop}/request`, { driverId: vicAdmin.id }, chef);
    ok(r.status === 200 && r.data.vouchedBy, "the job shows who answers for the driver", r.data);
    ok((await call("DELETE", "/drivers/me/chef", null, vicToken)).status === 400, "a driver can't leave the team mid-job");
    ok((await call("DELETE", "/auth/me", { password: PASS }, vicToken)).status === 409, "or close their account");
    await call("POST", `/drivers/chef/orders/${drop}/cancel`, {}, chef);
    await call("POST", `/drivers/chef/orders/${drop}/request`, { driverId: vicAdmin.id }, chef);
    await db.query("UPDATE deliveries SET status = 'delivered', payout_status = 'paid' WHERE order_id = ?", [drop]);
    ok((await call("DELETE", `/drivers/chef/team/${vicAdmin.id}`, null, chef)).status === 200, "the chef stops vouching for them");
    ok((await call("POST", "/drivers/me/online", { online: true }, vicToken)).status === 403, "an unapproved driver with no chef behind them can't work");
    r = await call("GET", `/drivers/admin/records/${drop}`, null, admin);
    ok(r.data.parts?.[0].vouch?.name === chefRow.name && r.data.parts[0].vouch.terms.length >= 3, "the delivery's record still shows who answered for the driver, and the wording", r.data.parts?.[0].vouch);
    ok(r.data.events.some((e) => e.type === "assigned" && /accepts responsibility/.test(e.detail ?? "")), "and so does the step itself");
    const pdf = await fetch(`${API}/documents/delivery-records/${drop}`, { headers: { Authorization: `Bearer ${admin}` } });
    ok(pdf.status === 200 && (await pdf.arrayBuffer()).byteLength > 2000, "the PDF is made");

    // ===== Closing accounts =====
    r = await call("DELETE", "/auth/me", { password: PASS }, vicToken);
    ok(r.status === 200, "a driver with nothing outstanding closes their account", r.data);
    ok((await call("GET", "/auth/me", null, vicToken)).status === 401, "and is signed out");
    r = await call("DELETE", "/auth/me", { password: PASS }, chef);
    ok(r.status === 202 && r.data.requested, "a chef's request goes to the team", r.data);
    [[row]] = await db.query("SELECT orders_paused AS paused FROM chefs WHERE id = ?", [chefRow.id]);
    ok(row.paused === 1, "and their new orders are paused");
    const [msgs] = await db.query("SELECT id FROM support_messages WHERE email = ? AND message LIKE 'Account closure%'", [chefRow.email]);
    ok(msgs.length === 1, "with a message for the team");
    ok((await call("DELETE", "/auth/me", { password: "AdminTest-2026x" }, admin)).status === 400, "staff accounts are removed by a Super Admin");
    ok((await call("DELETE", "/auth/me", { password: PASS }, sidNow)).status !== 500, "a customer's request is answered");

    // ===== Guessing one account's password =====
    await person("Gus Guess", "gus.guess@test.local");
    let last = 0;
    for (let i = 0; i < 22; i++) { last = (await patient("POST", "/auth/login", { email: "gus.guess@test.local", password: `wrong-${i}`, portal: "customer" })); if (/15 minutes/.test(last.data.error ?? "")) break; }
    ok(last.status === 429 && /15 minutes/.test(last.data.error), "after 20 wrong passwords the account rests for 15 minutes", last);

    await db.end();
    console.log(`security: ${pass} passed, ${fail} failed`);
    process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
