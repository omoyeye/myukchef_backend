// Chefs' addresses stay private, collecting is off by default, the chef contract (three company
// signatures, checks, sending, signing, approval), event contracts, and AI writing (with a stand-in
// for Claude running here, so nothing leaves this computer).
const path = require("path");
const backend = path.resolve(__dirname, "../..");
require(path.join(backend, "node_modules/dotenv")).config({ path: path.join(backend, ".env"), quiet: true });
const mysql = require(path.join(backend, "node_modules/mysql2/promise"));
const bcrypt = require(path.join(backend, "node_modules/bcrypt"));

const API = process.env.TEST_API;
let pass = 0, fail = 0;
const ok = (cond, label, extra) => { if (cond) pass++; else { fail++; console.log("FAIL:", label, extra !== undefined ? JSON.stringify(extra).slice(0, 400) : ""); } };
const call = async (method, p, body, token) => {
    const res = await fetch(API + p, { signal: AbortSignal.timeout(60_000), method, headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: body == null ? undefined : JSON.stringify(body) });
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
const http = require("http");

(async () => {
    const u = new URL(process.env.DATABASE_URL);
    const db = await mysql.createConnection({ host: u.hostname, port: Number(u.port || 3306), user: decodeURIComponent(u.username), password: decodeURIComponent(u.password), database: process.env.TEST_DB_NAME });
    await db.query("UPDATE users SET password=? WHERE email LIKE 'demo.chef.%'", [await bcrypt.hash("ChefTest-2026x", 10)]);
    const login = async (email, password, portal) => (await patient("POST", "/auth/login", { email, password, portal })).data.token;
    const admin = await login("admin@test.local", "AdminTest-2026x", "admin");
    const [[adminUser]] = await db.query("SELECT id, name FROM users WHERE email='admin@test.local'");
    let r;

    // ===== A chef's address =====
    const dish = (await call("GET", "/chefs/products/public")).data.find((d) => d.chef && !d.chef.paused);
    const [[cook]] = await db.query("SELECT c.id, c.user_id, c.display_name, u.email FROM chef_products p JOIN chefs c ON c.id = p.chef_id JOIN users u ON u.id = c.user_id WHERE p.id = ?", [dish.id]);
    await db.query("UPDATE chefs SET latitude=51.51553, longitude=-0.07224, location='12 Fieldgate Street, London E1 1JU', public_area=NULL WHERE id=?", [cook.id]);
    const chef = await login(cook.email, "ChefTest-2026x", "chef");
    const leak = (d) => /Fieldgate|1JU|51\.5155|0\.0722/.test(JSON.stringify(d));
    const publicPlaces = [`/chefs/${cook.id}`, "/chefs", "/chefs?lat=51.52&lng=-0.08", "/chefs/products/public", "/products", `/products/${dish.id}`, "/events/menu", `/events/menu?chef=${cook.id}`, "/search?q=fieldgate"];
    for (const p of publicPlaces) ok(!leak((await call("GET", p)).data), `no address in ${p}`);
    ok((await call("GET", `/chefs/${cook.id}`)).data.location === "London", "customers see the town instead", (await call("GET", `/chefs/${cook.id}`)).data.location);
    r = await call("GET", "/chefs?lat=51.52&lng=-0.08");
    ok(r.data.find((c) => c.id === cook.id)?.distanceMiles >= 0, "and roughly how far away");
    r = await call("PUT", "/chefs/me", { publicArea: "Whitechapel, London" }, chef);
    ok(r.status === 200 && r.data.location.startsWith("12 Fieldgate"), "a chef sees their own full address", r.data);
    ok((await call("GET", `/chefs/${cook.id}`)).data.location === "Whitechapel, London", "customers see the area the chef chose");
    ok((await call("PUT", "/chefs/me", { publicArea: "12 Fieldgate Street" }, chef)).status === 400, "an address can't be used as the area");
    ok((await call("PUT", "/chefs/me", { bio: "Come to 12 Fieldgate Street for a taste" }, chef)).status === 400, "a chef can't put their address in their bio");
    await db.query("UPDATE chefs SET bio='Find me at 12 Fieldgate Street, E1 1JU' WHERE id=?", [cook.id]);
    ok(!leak((await call("GET", `/chefs/${cook.id}`)).data), "an address already in a bio is hidden too");
    await db.query("UPDATE chefs SET bio='I love cooking' WHERE id=?", [cook.id]);

    const sam = (await patient("POST", "/auth/register", { name: "Sam Sample", email: "sam.contracts@test.local", password: "TestPass-2026x", acceptTerms: true })).data.token;
    const order = (method) => call("POST", "/orders", {
        items: [{ menuItem: { id: dish.id, name: dish.name }, quantity: 1, selectedModifiers: [] }], deliveryMethod: method,
        deliveryAddress: { firstName: "Sam", lastName: "Sample", email: "sam.contracts@test.local", phone: "07123456711", line1: "9 Drop Road", city: "London", postcode: "E1 6AN" },
    }, sam);
    await db.query("DELETE FROM site_settings WHERE `key`='collection_config'");
    r = await order("pickup");
    ok(r.status === 400 && /Collection isn't available/.test(r.data.error), "collecting is off unless an admin turns it on", r.data);
    r = await order("delivery");
    const orderId = r.data.id;
    ok(r.status === 201 || r.status === 200, "delivery works", r.data);
    await db.query("UPDATE orders SET delivery_lat=51.5605, delivery_lng=-0.0750, status='delivery', courier_lat=51.51560, courier_lng=-0.07230, courier_updated_at=NOW() WHERE id=?", [orderId]);
    r = await call("GET", `/orders/${orderId}`, null, sam);
    ok(r.data.courier && r.data.courier.lat === 51.52 && r.data.courier.lng === -0.07, "at the kitchen, the map shows only the rough area", r.data.courier);
    ok(!leak(r.data), "no address anywhere in the customer's order");
    await db.query("UPDATE orders SET courier_lat=51.54123, courier_lng=-0.07333 WHERE id=?", [orderId]);
    r = await call("GET", `/orders/${orderId}`, null, sam);
    ok(Math.abs(r.data.courier.lat - 51.54123) < 1e-4, "once on the road, the customer sees the driver's real position", r.data.courier);
    r = await call("POST", `/orders/${orderId}/messages`, { body: "Pop round to 12 Fieldgate Street next time" }, chef);
    ok(r.status < 300 && !leak((await call("GET", `/orders/${orderId}/messages`, null, sam)).data), "an address in a chef's message is taken out", r.data);

    // A phone's GPS position is blanked inside kitchen videos.
    {
        const box = (type, body) => { const h = Buffer.alloc(8); h.writeUInt32BE(body.length + 8, 0); h.write(type, 4, "latin1"); return Buffer.concat([h, body]); };
        const mvhd = Buffer.alloc(100); mvhd.writeUInt32BE(1000, 12); mvhd.writeUInt32BE(10_000, 16);
        const movie = Buffer.concat([box("ftyp", Buffer.from("isom0000isom")), box("moov", Buffer.concat([box("mvhd", mvhd), box("udta", box("\xa9xyz", Buffer.from("+51.5155-000.0722+012.345/")))])), box("mdat", Buffer.alloc(500, 7))]);
        const form = new FormData();
        form.append("video", new Blob([movie], { type: "video/mp4" }), "kitchen.mp4");
        const up = await fetch(`${API}/upload/video`, { method: "POST", headers: { Authorization: `Bearer ${chef}` }, body: form });
        const saved = await up.json();
        ok(up.status === 200, "a kitchen video uploads", saved);
        if (saved.url) {
            const back = Buffer.from(await (await fetch(API.replace(/\/api$/, "") + saved.url)).arrayBuffer());
            ok(back.length === movie.length && !back.toString("latin1").includes("51.5155") && back.toString("latin1").includes("+00.0000+000.0000"), "its location is gone and the rest is untouched");
        }
    }

    // ===== The chef contract =====
    r = await call("POST", "/contracts", {}, admin);
    ok(r.status === 201 && r.data.clauses.length > 15, "a starter contract is made", r.data);
    const contractId = r.data.id;
    ok((await call("GET", "/contracts", null, chef)).status === 403, "chefs can't manage contracts");
    ok((await call("GET", "/contracts", null, null)).status === 401 || (await call("GET", "/contracts")).status === 403, "nor can visitors");
    const people = (lawyer = "lawyer@test.local") => ({ signatories: [{ role: "admin", name: adminUser.name, jobTitle: "Admin", email: "admin@test.local" }, { role: "ceo", name: "Casey Chief", jobTitle: "CEO", email: "ceo@test.local" }, { role: "lawyer", name: "Lee Law", jobTitle: "Solicitor", email: lawyer }] });
    ok((await call("PUT", `/contracts/${contractId}/signatories`, people("ceo@test.local"), admin)).status === 400, "the lawyer must be someone else");
    ok((await call("PUT", `/contracts/${contractId}/signatories`, people(), admin)).status === 200, "signatories saved");
    const signAdmin = (body = { name: adminUser.name, agree: true }) => call("POST", `/contracts/${contractId}/signatories/admin/sign`, body, admin);
    const [[oldCompany]] = await db.query("SELECT `value` v FROM site_settings WHERE `key`='company_info'").then(([x]) => [[x[0]]]);
    await db.query("DELETE FROM site_settings WHERE `key`='company_info'");
    ok((await signAdmin()).status === 400, "can't sign until the company's legal name is in Settings");
    await call("POST", "/settings", { key: "company_info", value: { ...(oldCompany?.v ?? {}), legalName: "MYUKCHEF Test Ltd", companyNumber: "12345678" } }, admin);
    ok((await signAdmin({ name: "Someone Else", agree: true })).status === 400, "the typed name must match");
    ok((await signAdmin({ name: adminUser.name })).status === 400, "they must agree");
    ok((await signAdmin()).status === 200, "the admin signs", (await signAdmin()).data);
    ok((await call("POST", `/contracts/${contractId}/signatories/ceo/sign`, { name: "Casey Chief", agree: true }, admin)).status === 403, "an admin can't sign for the CEO");
    ok((await call("POST", `/contracts/${contractId}/signatories/ceo/ask`, {}, admin)).status === 400, "without email set up, asking says so");
    // The emailed link, with a token we know.
    const crypto = require("crypto");
    const link = async (role) => { const token = crypto.randomBytes(32).toString("hex"); await db.query("UPDATE contract_signatories SET token_hash=?, token_expires_at=DATE_ADD(NOW(), INTERVAL 5 DAY), asked_at=NOW() WHERE contract_id=? AND role=?", [crypto.createHash("sha256").update(token).digest("hex"), contractId, role]); return token; };
    const ceo = await link("ceo");
    r = await call("GET", `/contracts/sign/${ceo}`);
    ok(r.status === 200 && r.data.you.name === "Casey Chief" && r.data.clauses.length > 15, "the CEO opens their link", r.data);
    ok((await call("GET", `/contracts/sign/${"0".repeat(64)}`)).status === 404, "a made-up link doesn't open");
    ok((await call("POST", `/contracts/sign/${ceo}`, { name: "Casey Chief", agree: true })).status === 200, "the CEO signs");
    ok((await call("GET", `/contracts/sign/${ceo}`)).status === 404, "a used link stops working");

    // Changing the wording takes the signatures off.
    const got = (await call("GET", "/contracts", null, admin)).data.contracts.find((c) => c.id === contractId);
    r = await call("PUT", `/contracts/${contractId}`, { title: got.title, clauses: got.clauses }, admin);
    ok(r.data.signaturesRemoved === false, "saving with no change keeps the signatures", r.data);
    r = await call("PUT", `/contracts/${contractId}`, { title: "Chef contract 2026", clauses: got.clauses }, admin);
    ok(r.data.signaturesRemoved === true, "a real change needs everyone to sign again", r.data);

    // A new chef applies.
    r = await patient("POST", "/chefs/register", { name: "Nora New", email: "nora.new@test.local", password: "ChefTest-2026x", displayName: "Nora's Kitchen", bio: "Home cook", specialty: "Vegan", phone: "07700900555", location: "4 Hidden Close, Salford M3 4AB", yearsExperience: 3, acceptTerms: true, agreeTerms: true, acceptAgreement: true });
    ok(r.status < 300, "a chef applies", r.data);
    const nora = r.data.token ?? await login("nora.new@test.local", "ChefTest-2026x", "chef");
    const [[n]] = await db.query("SELECT c.id FROM chefs c JOIN users u ON u.id=c.user_id WHERE u.email='nora.new@test.local'");
    const approve = () => call("PATCH", `/chefs/${n.id}/status`, { status: "approved" }, admin);
    r = await approve();
    ok(r.status === 400 && /checks/i.test(r.data.error), "she can't be approved before her checks", r.data);
    ok((await call("POST", `/contracts/chefs/${n.id}/send`, {}, admin)).status === 400, "nothing to send until all three have signed");
    ok((await signAdmin()).status === 200, "admin signs again");
    for (const [role, name] of [["ceo", "Casey Chief"], ["lawyer", "Lee Law"]]) ok((await call("POST", `/contracts/sign/${await link(role)}`, { name, agree: true })).status === 200, `${role} signs`);
    ok((await call("GET", "/contracts", null, admin)).data.contracts.find((c) => c.id === contractId).state === "in_use", "the contract is ready");
    r = await call("POST", `/contracts/chefs/${n.id}/send`, {}, admin);
    ok(r.status === 400 && /check/.test(r.data.error), "but not sent until her checks are done", r.data);
    await db.query("INSERT INTO chef_compliance (chef_id, legal_name, date_of_birth, address_line, city, postcode, verified_at) VALUES (?, 'Nora Newton', '1990-01-01', '4 Hidden Close', 'Salford', 'M3 4AB', NOW()) ON DUPLICATE KEY UPDATE legal_name='Nora Newton', date_of_birth='1990-01-01', verified_at=NOW()", [n.id]);
    await db.query("INSERT INTO chef_credentials (chef_id, type, title, status, verified_at) VALUES (?, 'food_hygiene', 'Level 2', 'verified', NOW())", [n.id]);
    for (const key of ["identity", "right_to_work", "council"]) ok((await call("PUT", `/contracts/chefs/${n.id}/checks`, { key, done: true }, admin)).status === 200, `check: ${key}`);
    ok((await call("PUT", `/contracts/chefs/${n.id}/checks`, { key: "identity", done: true }, nora)).status === 403, "a chef can't tick her own checks");
    r = await approve();
    ok(r.status === 400 && /contract/i.test(r.data.error), "checks done, but she must sign first", r.data);
    ok((await call("GET", "/contracts/me", null, nora)).data.contract === null, "nothing for her to sign yet");
    r = await call("POST", `/contracts/chefs/${n.id}/send`, {}, admin);
    ok(r.status === 200, "the admin sends the contract", r.data);
    r = await call("GET", "/contracts/me", null, nora);
    const copy = r.data.contract;
    ok(copy?.status === "sent" && copy.signatures.length === 3 && copy.chef.legalName === "Nora Newton", "she gets it with all three signatures", copy);
    ok((await call("GET", `/contracts/chefs/${n.id}`, null, admin)).data.contract.viewedAt === null, "looking at the dashboard doesn't count as opening it");
    await call("GET", "/contracts/me?reading=1", null, nora);
    ok((await call("GET", `/contracts/chefs/${n.id}`, null, admin)).data.contract.viewedAt, "opening it does");
    ok((await call("POST", `/contracts/me/${copy.id}/sign`, { name: "Nora Newton", agree: true }, chef)).status === 404, "another chef can't sign hers");
    ok((await call("POST", `/contracts/me/${copy.id}/sign`, { name: "Nora New", agree: true }, nora)).status === 400, "her legal name is needed");
    ok((await call("PUT", `/contracts/${contractId}`, { title: "Changed", clauses: got.clauses }, admin)).status === 400, "a version chefs have can't be changed");
    ok((await call("DELETE", `/contracts/${contractId}`, null, admin)).status === 400, "or deleted");
    ok((await call("POST", `/contracts/me/${copy.id}/sign`, { name: "nora newton", agree: true }, nora)).status === 200, "she signs");
    ok((await call("POST", `/contracts/me/${copy.id}/sign`, { name: "Nora Newton", agree: true }, nora)).status === 400, "only once");
    const pdf = async (p, token) => { const x = await fetch(`${API}/documents/${p}`, { headers: { Authorization: `Bearer ${token}` } }); const b = Buffer.from(await x.arrayBuffer()); return { status: x.status, pdf: b.subarray(0, 5).toString() === "%PDF-", size: b.length }; };
    ok((await pdf(`contracts/${copy.id}`, nora)).pdf && (await pdf(`contracts/${copy.id}`, admin)).pdf, "she and the admin can download it");
    ok((await pdf(`contracts/${copy.id}`, chef)).status >= 400 && (await pdf(`contracts/${copy.id}`, sam)).status >= 400, "nobody else can");
    ok((await approve()).status === 200, "now she can be approved");
    ok(!/Hidden|4AB/.test(JSON.stringify((await call("GET", `/chefs/${n.id}`)).data)), "and her address isn't public");
    r = await call("GET", `/chefs/${n.id}`);
    ok(r.data.location === "Salford", "customers see Salford", r.data.location);
    r = await call("DELETE", `/chefs/${n.id}`, null, admin);
    const r2 = r.status === 404 ? await call("DELETE", `/chefs/admin/${n.id}`, null, admin) : r;
    ok(r2.status === 400, "a chef with a signed contract can't be deleted", r2);

    // ===== Contracts for events =====
    await db.query("UPDATE chefs SET is_available_for_events=1 WHERE id=?", [cook.id]);
    const day = (k) => new Date(Date.now() + k * 86_400_000).toISOString().slice(0, 10);
    const forEvents = (await call("GET", `/events/menu?chef=${cook.id}`)).data[0];
    r = await call("POST", "/events", { eventName: "Sam's party", venue: "Secret Hall, 5 Venue Road", eventTime: "17:00", contactPhone: "07700900444", eventDate: day(40), adults: 25, kids: 5, chefRequests: [{ chefId: cook.id, preferences: "Mild please", items: [{ id: forEvents.id, quantity: Math.max(5, forEvents.minQuantity ?? 1) }] }] }, sam);
    ok(r.status === 201, "an event is requested", r.data);
    const eventId = r.data.id;
    const mine = async () => (await call("GET", "/chef-portal/quotes", null, chef)).data.quotes.find((q) => q.event.id === eventId);
    let q = await mine();
    ok((await call("POST", `/event-contracts/quotes/${q.id}/send`, { name: "Amara Cook", agree: true, clauses: [{ heading: "A", text: "B" }] }, chef)).status === 400, "no contract before the quote is accepted");
    r = await call("POST", `/chef-portal/quotes/${q.id}/submit`, { items: q.items.map((i) => ({ id: i.id, unitPrice: 10 })), serviceFee: 50, willAttend: "yes", note: "" }, chef);
    ok(r.status === 200, "the chef quotes", r.data);
    ok((await call("POST", `/events/quotes/${q.id}/messages`, { body: "Meet me at 12 Fieldgate Street" }, chef)).status === 400, "a chef can't give their address in an event chat");
    r = await call("POST", `/events/${eventId}/confirm`, { acceptedQuoteIds: [q.id] }, sam);
    ok(r.status === 200, "the customer accepts", r.data);
    r = await call("GET", `/event-contracts/quotes/${q.id}`, null, chef);
    ok(r.data.canWrite && r.data.starter.length === 8 && !/Secret Hall|Sample/.test(JSON.stringify(r.data)), "the chef gets a starting version, without the venue or surname", r.data);
    ok((await call("GET", `/event-contracts/quotes/${q.id}`, null, nora)).status === 404, "another chef can't see it");
    const starter = r.data.starter;

    // AI, with a stand-in for Claude.
    const asked = [];
    let answer = {};
    const claude = http.createServer((req, res) => { let b = ""; req.on("data", (d) => (b += d)); req.on("end", () => { asked.push(b); res.writeHead(200, { "Content-Type": "application/json" }); res.end(JSON.stringify({ id: "msg_1", type: "message", role: "assistant", model: "claude-opus-5-5", content: [{ type: "text", text: JSON.stringify(answer) }], stop_reason: "end_turn", stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } })); }); });
    await new Promise((done) => claude.listen(Number(process.env.TEST_CLAUDE_PORT), "127.0.0.1", done));
    await call("DELETE", "/admin/integrations/claude", null, admin);
    r = await call("POST", "/ai/write", { kind: "message", text: "Hi", request: "Warmer" }, admin);
    ok(r.status === 400 && /key/.test(r.data.error), "without a key, AI says what to do", r.data);
    await call("PUT", "/admin/integrations/claude", { apiKey: "sk-ant-test-0000000000000000abcd" }, admin);
    answer = { text: "Hello {{name}}, your food is on its way.", notes: "" };
    r = await call("POST", "/ai/write", { kind: "message", text: "Hi {{name}}", request: "Warmer", vars: ["name"] }, admin);
    ok(r.status === 200 && r.data.text.startsWith("Hello {{name}}"), "an admin rewrites a message", r.data);
    answer = { text: "Hello {{surname}}", notes: "" };
    ok((await call("POST", "/ai/write", { kind: "message", text: "Hi {{name}}", request: "x", vars: ["name"] }, admin)).status === 502, "a detail that doesn't exist is refused");
    answer = { text: "Sorry about that.", notes: "" };
    asked.length = 0;
    await call("POST", "/ai/write", { kind: "support", text: "", request: "Say sorry", background: "From jo@example.com, 07700 900123, E1 6AN" }, admin);
    ok(asked.length && !/jo@example|900123|6AN/.test(asked[0]), "contact details are taken out first", asked[0]);
    for (const [who, token] of [["chef", chef], ["customer", sam]]) ok((await call("POST", "/ai/write", { kind: "message", text: "x", request: "y" }, token)).status === 403, `a ${who} can't use the admin's AI`);
    answer = { clauses: [{ heading: "Food", text: "I'll cook for everyone." }, { heading: "Kitchen", text: "I need the kitchen 3 hours before." }], notes: "Check the time." };
    asked.length = 0;
    r = await call("POST", `/event-contracts/quotes/${q.id}/ai`, { clauses: starter, request: "I need the kitchen 3 hours before" }, chef);
    ok(r.status === 200 && r.data.clauses.length === 2 && r.data.notes, "AI helps the chef write", r.data);
    ok(!/Secret Hall|Venue Road|Sam Sample|07700900444|Fieldgate/.test(asked[0]), "it never sees the customer's name, phone or venue", asked[0]);
    claude.close();

    const clauses = r.data.clauses;
    ok((await call("POST", `/event-contracts/quotes/${q.id}/send`, { name: "Amara Cook", agree: true, clauses: [{ heading: "Call me", text: "Ring 07700 900123" }] }, chef)).status === 400, "contact details can't go in the contract");
    ok((await call("POST", `/event-contracts/quotes/${q.id}/send`, { name: "Amara Cook", agree: true, clauses }, chef)).status === 200, "the chef signs and sends");
    const theirs = async () => (await call("GET", `/event-contracts/events/${eventId}`, null, sam)).data[0];
    let ec = await theirs();
    ok(ec.status === "sent" && ec.clauses.length === 3 && ec.facts.venue.includes("Secret Hall"), "the customer sees it, with our section added", ec);
    ok((await mine()).contractStatus === "sent", "the chef's list shows it's sent");
    ok((await call("POST", `/event-contracts/${ec.id}/changes`, { note: "We open at 2pm" }, sam)).status === 200, "the customer asks for a change");
    ok((await call("POST", `/event-contracts/${ec.id}/sign`, { name: "Sam Sample", agree: true }, sam)).status === 400, "and can't sign the old one");
    ok((await call("POST", `/event-contracts/quotes/${q.id}/send`, { name: "Amara Cook", agree: true, clauses }, chef)).status === 200, "the chef sends a new version");
    ec = await theirs();
    ok((await call("POST", `/event-contracts/${ec.id}/sign`, { name: "Sam Sample", agree: true }, chef)).status === 404, "the chef can't sign for the customer");
    ok((await call("POST", `/event-contracts/${ec.id}/sign`, { name: "Sam Sample", agree: true }, sam)).status === 200, "the customer signs");
    ok((await theirs()).status === "signed" && (await mine()).contractStatus === "signed", "signed by both");
    ok((await pdf(`event-contracts/${ec.id}`, sam)).pdf && (await pdf(`event-contracts/${ec.id}`, chef)).pdf, "both can download it");
    ok((await pdf(`event-contracts/${ec.id}`, nora)).status >= 400, "another chef can't");
    r = await call("DELETE", `/events/admin/${eventId}`, null, admin);
    ok(r.status === 400 && /signed contract/.test(r.data.error), "a booking with a signed contract stays on record", r.data);

    await db.end();
    console.log(`contracts and privacy: ${pass} passed, ${fail} failed`);
    process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
