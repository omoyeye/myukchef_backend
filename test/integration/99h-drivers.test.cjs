// Drivers: applying and approval, a chef asking nearby drivers, accepting, collecting, live location on
// the customer's map, delivering with a photo and code, and being paid. Also chef-invited drivers,
// choosing a driver directly, admins assigning, cancelled orders, and finding an order by email.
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

(async () => {
    const u = new URL(process.env.DATABASE_URL);
    const db = await mysql.createConnection({ host: u.hostname, port: Number(u.port || 3306), user: decodeURIComponent(u.username), password: decodeURIComponent(u.password), database: process.env.TEST_DB_NAME });
    await db.query("UPDATE users SET password=? WHERE email LIKE 'demo.chef.%'", [await bcrypt.hash("ChefTest-2026x", 10)]);
    const login = async (email, password, portal) => (await patient("POST", "/auth/login", { email, password, portal })).data.token;
    const admin = await login("admin@test.local", "AdminTest-2026x", "admin");

    // A chef with a dish and a kitchen location, and a customer.
    const dish = (await call("GET", "/chefs/products/public")).data.find((d) => d.chef && !d.chef.paused);
    const [[chefRow]] = await db.query("SELECT c.id, u.email FROM chef_products p JOIN chefs c ON c.id = p.chef_id JOIN users u ON u.id = c.user_id WHERE p.id = ?", [dish.id]);
    await db.query("UPDATE chefs SET latitude = 51.5155, longitude = -0.0722, location = '3 Mile Road, Whitechapel, London E1 6AN' WHERE id = ?", [chefRow.id]);
    const chef = await login(chefRow.email, "ChefTest-2026x", "chef");
    const dana = (await patient("POST", "/auth/register", { name: "Dana Diner", email: "dana.driver-test@test.local", password: "TestPass-2026x", acceptTerms: true })).data.token;
    ok(admin && chef && dana, "sign in");

    const placeOrder = async (token = dana, email = "dana.driver-test@test.local") => {
        const r = await call("POST", "/orders", {
            items: [{ menuItem: { id: dish.id, name: dish.name }, quantity: 1, selectedModifiers: [] }],
            deliveryMethod: "delivery",
            deliveryAddress: { firstName: "Dana", lastName: "Diner", email, phone: "07123456711", line1: "9 Drop Road", city: "London", postcode: "E1 6AN" },
        }, token);
        await db.query("UPDATE orders SET delivery_lat = 51.5205, delivery_lng = -0.0750 WHERE id = ?", [r.data.id]);
        return r.data.id;
    };

    // ===== Applying =====
    const apply = (body) => patient("POST", "/drivers/apply", { name: "Dan Driver", email: "dan.driver@test.local", password: "DriveTest-2026x", phone: "07700900111", vehicle: "bike", area: "East London", acceptTerms: true, rightToWork: true, ...body });
    ok((await apply({ rightToWork: false })).status === 400, "must confirm right to work and insurance");
    ok((await apply({ vehicle: "rocket" })).status === 400, "vehicle must be a real one");
    let r = await apply({});
    ok(r.status === 201 && r.data.token && r.data.user.role === "driver", "a driver applies and is signed in", r.data);
    const dan = r.data.token;
    ok((await apply({})).status === 400, "the same email can't apply twice");
    ok((await call("POST", "/auth/login", { email: "dan.driver@test.local", password: "DriveTest-2026x", portal: "customer" })).status === 403, "a driver can't use the customer sign-in");
    ok(!!(await login("dan.driver@test.local", "DriveTest-2026x", "driver")), "the driver sign-in works");
    ok((await call("POST", "/auth/login", { email: "dana.driver-test@test.local", password: "TestPass-2026x", portal: "driver" })).status === 403, "a customer can't use the driver sign-in");
    r = await call("GET", "/drivers/me", null, dan);
    ok(r.status === 200 && r.data.status === "pending" && r.data.vehicle === "bike", "their profile: waiting for approval", r.data);
    ok((await call("POST", "/drivers/me/online", { online: true }, dan)).status === 403, "can't go online before approval");
    ok((await call("GET", "/drivers/me", null, dana)).status === 403, "customers have no driver profile");

    // ===== An admin approves them =====
    r = await call("GET", "/drivers/admin", null, admin);
    const danRow = r.data.drivers?.find((d) => d.email === "dan.driver@test.local");
    ok(r.status === 200 && danRow?.status === "pending", "admins see the application", r.data);
    ok((await call("GET", "/drivers/admin", null, dana)).status === 403, "customers can't");
    ok((await call("PUT", `/drivers/admin/${danRow.id}/status`, { status: "suspended" }, admin)).status === 400, "pausing a driver needs a reason");
    r = await call("PUT", `/drivers/admin/${danRow.id}/status`, { status: "approved" }, admin);
    ok(r.status === 200 && r.data.status === "approved", "approved", r.data);
    ok((await call("GET", "/notifications", null, dan)).data.some((n) => n.title === "You're approved to deliver"), "the driver is told");

    // ===== Online, near the kitchen =====
    ok((await call("POST", "/drivers/me/online", { online: true }, dan)).status === 200, "goes online");
    ok((await call("PATCH", "/drivers/me/location", { lat: 999, lng: 0 }, dan)).status === 400, "a bad position is refused");
    ok((await call("PATCH", "/drivers/me/location", { lat: 51.517, lng: -0.07 }, dan)).status === 200, "shares where they are");

    // ===== A chef asks nearby drivers =====
    const orderId = await placeOrder();
    ok(orderId, "an order is placed");
    r = await call("GET", `/drivers/chef/orders/${orderId}`, null, chef);
    const seen = r.data.drivers?.find((d) => d.id === danRow.id);
    ok(r.status === 200 && seen?.online && seen.milesAway !== null && seen.milesAway < 1, "the chef sees the driver nearby, with how far", r.data);
    ok(!("userId" in (seen ?? {})), "without their account number");
    r = await call("POST", `/drivers/chef/orders/${orderId}/request`, {}, chef);
    ok(r.status === 200 && r.data.status === "requested" && r.data.fee >= 3.5, "the job is open to nearby drivers, at least the minimum fee", r.data);
    ok((await call("GET", "/notifications", null, dan)).data.some((n) => /Job nearby/.test(n.title)), "nearby drivers are told");

    r = await call("GET", "/drivers/me/jobs", null, dan);
    const open = r.data.nearby?.jobs?.find((j) => j.orderId === orderId);
    ok(open && open.fee >= 3.5 && open.milesToKitchen < 1, "the driver sees the job and the fee", r.data.nearby);
    ok(open && !JSON.stringify(open).includes("Drop Road") && !JSON.stringify(open).includes("07123456711"), "but not the customer's address or phone yet", open);
    ok(open && open.pickupArea === "London", "and only the kitchen's area, not its street", open?.pickupArea);

    ok((await call("POST", `/drivers/me/jobs/${open.id}/pickup`, null, dan)).status === 404, "can't collect a job that isn't theirs");
    r = await call("POST", `/drivers/me/jobs/${open.id}/accept`, null, dan);
    ok(r.status === 200 && r.data.status === "assigned", "accepts it", r.data);
    ok((await call("POST", `/drivers/me/jobs/${open.id}/accept`, null, dan)).status === 409, "a job can't be taken twice");
    ok((await call("GET", "/notifications", null, chef)).data.some((n) => /is collecting order/.test(n.title)), "the chef is told who is coming");

    let chefOrders = (await call("GET", "/chef-portal/orders", null, chef)).data;
    let mineForChef = chefOrders.find((o) => o.id === orderId);
    ok(mineForChef?.delivery?.status === "assigned" && mineForChef.delivery.driver?.name === "Dan Driver", "the chef's order shows the driver", mineForChef?.delivery);
    ok((await call("PATCH", `/chef-portal/orders/${orderId}/status`, { status: "preparing" }, chef)).status === 200, "the chef starts cooking");
    r = await call("PATCH", `/chef-portal/orders/${orderId}/status`, { status: "delivery" }, chef);
    ok(r.status === 400 && /driver/i.test(r.data.error), "the chef can't send it out themselves while a driver has it", r.data);

    // Their job, now theirs: where to collect, who it's for and how to call them.
    r = await call("GET", "/drivers/me/jobs", null, dan);
    let job = r.data.mine.find((j) => j.orderId === orderId);
    ok(job?.status === "assigned" && /Drop Road/.test(job.customer.address) && job.customer.phone === "07123456711" && job.chef.lat === 51.5155 && /Mile Road/.test(job.chef.address), "the driver sees the pickup and drop-off and can call the customer", job);

    ok((await call("POST", `/drivers/me/jobs/${job.id}/deliver`, { proof: "/uploads/x.jpg" }, dan)).status === 400, "must collect before delivering");
    r = await call("POST", `/drivers/me/jobs/${job.id}/pickup`, null, dan);
    ok(r.status === 200, "collects it", r.data);
    chefOrders = (await call("GET", "/chef-portal/orders", null, chef)).data;
    ok(chefOrders.find((o) => o.id === orderId)?.myStatus === "delivery", "the chef's part is out for delivery");

    // ===== The customer's map =====
    ok((await call("PATCH", "/drivers/me/location", { lat: 51.519, lng: -0.074 }, dan)).status === 200, "the driver moves");
    let tracked = (await call("GET", `/orders/${orderId}`, null, dana)).data;
    ok(tracked.courier?.lat === 51.52 && tracked.courier.lng === -0.07, "beside the kitchen, the customer sees only the rough area", tracked.courier);
    await db.query("UPDATE orders SET courier_lat = 51.5203, courier_lng = -0.0749 WHERE id = ?", [orderId]);
    tracked = (await call("GET", `/orders/${orderId}`, null, dana)).data;
    ok(tracked.courier && Math.abs(tracked.courier.lat - 51.5203) < 0.0001, "the customer sees the driver arriving", tracked.courier);
    ok(tracked.driver?.name === "Dan" && tracked.driver.vehicle === "bike" && tracked.driver.collected, "and who is bringing it (first name only)", tracked.driver);
    ok(tracked.kitchens?.length === 1 && tracked.kitchens[0].lat === 51.52 && tracked.kitchens[0].lng === -0.07, "and roughly where the kitchen is, not the exact address", tracked.kitchens);
    const anon = (await call("GET", `/orders/${orderId}`)).data;
    ok(!anon.driver && !anon.kitchens && !anon.courier, "strangers with just the number see none of it", anon);

    // ===== The chef's and admin's maps =====
    r = await call("GET", `/drivers/chef/orders/${orderId}/map`, null, chef);
    ok(r.status === 200 && r.data?.collected && r.data.driverName === "Dan Driver" && Math.abs(r.data.courier.lat - 51.519) < 0.0001 && r.data.route.length >= 1, "the chef sees the driver and route on their map", r.data);
    r = await call("GET", "/drivers/admin/live", null, admin);
    ok(r.status === 200 && r.data.some((d) => d.orderId === orderId && d.courier && d.kitchen && d.destination), "admins see it on the live map", r.data);
    ok((await call("GET", "/drivers/admin/live", null, chef)).status === 403 && (await call("GET", "/drivers/admin/live", null, dan)).status === 403, "chefs and drivers can't open the admin map");

    // ===== Finding it by number and email =====
    ok((await call("POST", "/orders/lookup", { orderId, email: "wrong@test.local" })).status === 404, "wrong email: not found");
    ok((await call("POST", "/orders/lookup", { orderId: 999999, email: "dana.driver-test@test.local" })).status === 404, "wrong number: not found");
    r = await call("POST", "/orders/lookup", { orderId: `#${orderId}`, email: " Dana.Driver-Test@test.local " });
    ok(r.status === 200 && r.data.id === orderId && r.data.token, "right number and email give the private link", r.data);
    ok((await call("GET", `/orders/${orderId}?t=${r.data.token}`)).data.deliveryAddress?.line1 === "9 Drop Road", "which opens the full tracking page");

    // ===== Handing it over =====
    ok((await call("POST", `/drivers/me/jobs/${job.id}/deliver`, {}, dan)).status === 400, "needs a photo");
    const [[codeRow]] = await db.query("SELECT delivery_code FROM orders WHERE id = ?", [orderId]);
    if (codeRow.delivery_code) ok((await call("POST", `/drivers/me/jobs/${job.id}/deliver`, { proof: "/uploads/handover.jpg", code: "0000" === codeRow.delivery_code ? "1111" : "0000" }, dan)).status === 400, "a wrong code is refused");
    r = await call("POST", `/drivers/me/jobs/${job.id}/deliver`, { proof: "/uploads/handover.jpg", code: codeRow.delivery_code ?? undefined }, dan);
    ok(r.status === 200, "delivered with a photo (and the code)", r.data);
    chefOrders = (await call("GET", "/chef-portal/orders", null, chef)).data;
    ok(chefOrders.find((o) => o.id === orderId)?.myStatus === "completed", "the chef's part is delivered");
    tracked = (await call("GET", `/orders/${orderId}`, null, dana)).data;
    ok(!tracked.courier && !tracked.driver, "the map stops showing the driver");

    ok((await call("GET", `/drivers/chef/orders/${orderId}/map`, null, chef)).data === null, "the chef's map closes once it's delivered");

    // ===== Being paid =====
    let earnings = (await call("GET", "/drivers/me/earnings", null, dan)).data;
    ok(earnings.waiting >= 3.5 && earnings.paid === 0, "the fee waits for the customer to confirm", earnings);
    ok((await call("POST", `/drivers/admin/jobs/${job.id}/pay`, null, admin)).status === 400, "can't pay before the customer confirms");
    ok((await call("POST", `/orders/${orderId}/confirm-delivery`, { received: true }, dana)).status === 200, "the customer confirms");
    r = await call("POST", `/drivers/admin/jobs/${job.id}/pay`, null, admin);
    ok(r.status === 200 && r.data.payoutStatus === "paid" && r.data.payMethod === "bank", "an admin records paying by bank", r.data);
    earnings = (await call("GET", "/drivers/me/earnings", null, dan)).data;
    ok(earnings.paid >= 3.5 && earnings.waiting === 0, "the driver's earnings show it paid", earnings);
    ok((await call("GET", "/notifications", null, dan)).data.some((n) => /You've been paid/.test(n.title)), "the driver is told they were paid");
    const pdf = async (token) => {
        const res = await fetch(`${API}/documents/deliveries/${job.id}`, { headers: { Authorization: `Bearer ${token}` } });
        const bytes = Buffer.from(await res.arrayBuffer());
        return { status: res.status, isPdf: bytes.subarray(0, 5).toString() === "%PDF-", name: /filename="([^"]+)"/.exec(res.headers.get("content-disposition") ?? "")?.[1] };
    };
    let doc = await pdf(dan);
    ok(doc.isPdf && /^MYUKCHEF-receipt-RCT-D-\d{6}\.pdf$/.test(doc.name), "the driver downloads a branded receipt", doc);
    ok((await pdf(chef)).status === 404, "the chef can't");
    ok((await pdf(admin)).isPdf, "admins can");

    // ===== A chef's own driver, chosen directly =====
    const kemiForm = { name: "Kemi Kitchen", email: "kemi.driver@test.local", phone: "07700900222", vehicle: "car" };
    r = await patient("POST", "/drivers/chef/invite", kemiForm, chef);
    ok(r.status === 400 && /responsibility/.test(r.data.error), "the chef must agree to answer for the driver", r.data);
    ok((await call("GET", "/drivers/chef/vouch-terms", null, chef)).data.terms?.length >= 3, "and can read what they agree to");
    r = await patient("POST", "/drivers/chef/invite", { ...kemiForm, agree: true }, chef);
    ok(r.status === 201, "a chef invites their own driver", r.data);
    const [[kemi]] = await db.query("SELECT d.id, d.status, d.referred_by_chef_id AS chef FROM drivers d JOIN users u ON u.id = d.user_id WHERE u.email = 'kemi.driver@test.local'");
    ok(kemi?.status === "pending" && kemi.chef === chefRow.id, "they wait for approval, linked to the chef", kemi);
    ok((await call("GET", "/drivers/chef/team", null, chef)).data.some((d) => d.id === kemi.id), "the chef sees their team");
    const second = await placeOrder();
    const cand = (await call("GET", `/drivers/chef/orders/${second}`, null, chef)).data;
    ok(cand.drivers.some((d) => d.id === kemi.id && d.mine), "the chef's own driver is offered even when offline", cand.drivers);
    // Someone pending who the chef didn't invite can't be chosen.
    await patient("POST", "/drivers/apply", { name: "Pat Pending", email: "pat.pending@test.local", password: "DriveTest-2026x", phone: "07700900333", vehicle: "car", area: "Leeds", acceptTerms: true, rightToWork: true });
    const [[pat]] = await db.query("SELECT d.id FROM drivers d JOIN users u ON u.id = d.user_id WHERE u.email = 'pat.pending@test.local'");
    ok((await call("POST", `/drivers/chef/orders/${second}/request`, { driverId: pat.id }, chef)).status === 400, "an unapproved stranger can't be chosen");
    r = await call("POST", `/drivers/chef/orders/${second}/request`, { driverId: kemi.id }, chef);
    ok(r.status === 200 && r.data.status === "assigned" && r.data.driver?.name === "Kemi Kitchen", "the chef gives the job to their own driver", r.data);
    ok((await call("POST", `/drivers/chef/orders/${second}/request`, {}, chef)).status === 400, "can't ask again while a driver has it");

    // ===== Admins choose from the Orders page; cancelling tells the driver =====
    r = await call("GET", `/drivers/admin/orders/${second}`, null, admin);
    ok(r.status === 200 && r.data.parts?.[0]?.job?.driver?.name === "Kemi Kitchen", "admins see each part's driver", r.data);
    ok((await call("POST", `/drivers/admin/orders/${second}/cancel`, { chefId: chefRow.id }, admin)).status === 200, "an admin takes the job back");
    r = await call("POST", `/drivers/admin/orders/${second}/request`, { chefId: chefRow.id, driverId: danRow.id }, admin);
    ok(r.status === 200 && r.data.driver?.name === "Dan Driver" && r.data.requestedBy === "admin", "and gives it to another driver", r.data);
    const secondJob = (await call("GET", "/drivers/me/jobs", null, dan)).data.mine.find((j) => j.orderId === second);
    ok(secondJob?.status === "assigned", "it's in that driver's jobs");
    ok((await call("PATCH", `/orders/${second}/status`, { status: "cancelled" }, admin)).status === 200, "the order is cancelled");
    ok((await call("GET", "/drivers/me/jobs", null, dan)).data.mine.find((j) => j.orderId === second)?.status === "cancelled", "the job is cancelled");
    ok((await call("GET", "/notifications", null, dan)).data.some((n) => n.title === `Order #${second} cancelled`), "and the driver is told");

    // ===== Turning down a job =====
    const third = await placeOrder();
    await call("POST", `/drivers/chef/orders/${third}/request`, { driverId: danRow.id }, chef);
    const thirdJob = (await call("GET", "/drivers/me/jobs", null, dan)).data.mine.find((j) => j.orderId === third);
    ok((await call("POST", `/drivers/me/jobs/${thirdJob.id}/decline`, null, dan)).status === 200, "a driver turns down a job they were given");
    const reopened = (await call("GET", `/drivers/chef/orders/${third}`, null, chef)).data.job;
    ok(reopened?.status === "requested" && !reopened.driver, "it's open to others again", reopened);

    // ===== The lasting record =====
    const record = async (id) => (await call("GET", `/drivers/admin/records/${id}`, null, admin)).data;
    let rec = await record(orderId);
    const types = rec.events.map((e) => e.type);
    const inOrder = ["requested", "accepted", "collected", ...(codeRow.delivery_code ? ["wrong_code", "code_checked"] : []), "delivered", "confirmed"];
    ok(JSON.stringify(types) === JSON.stringify(inOrder), "every step is on record, in order", types);
    ok(rec.events.find((e) => e.type === "accepted")?.name === "Dan Driver" && rec.events.find((e) => e.type === "confirmed")?.by === "customer", "with who did it", rec.events);
    ok(rec.events.filter((e) => ["wrong_code", "code_checked"].includes(e.type)).every((e) => e.by === "driver" && e.name === "Dan Driver"), "including who typed the delivery code", rec.events);
    ok(rec.events.find((e) => e.type === "delivered")?.place, "and where it was handed over");
    ok(rec.parts[0].route.length >= 2 && rec.parts[0].proof === "/uploads/handover.jpg" && /Drop Road/.test(rec.customer.address), "with the route, photo and address", rec.parts);
    const swapped = (await record(second)).events.map((e) => `${e.type}:${e.driverName ?? ""}`);
    ok(swapped[0] === "assigned:Kemi Kitchen" && swapped[1] === "driver_cancelled:Kemi Kitchen" && swapped[2] === "assigned:Dan Driver" && swapped[3] === "order_cancelled:Dan Driver", "a changed driver doesn't wipe the first one from the record", swapped);
    for (const t of [chef, dan, dana]) ok((await call("GET", `/drivers/admin/records/${orderId}`, null, t)).status === 403, "only admins open records");
    r = await call("GET", "/drivers/admin/records?q=Dan%20Driver", null, admin);
    ok(r.data.records.some((x) => x.orderId === orderId && x.status === "delivered" && x.confirmed), "records are found by driver", r.data);
    ok((await call("GET", `/drivers/admin/records?q=%23${orderId}`, null, admin)).data.records.length === 1, "and by order number");

    // The PDF, and keeping a record for a dispute.
    const recordPdf = async (t) => { const res = await fetch(`${API}/documents/delivery-records/${orderId}`, { headers: { Authorization: `Bearer ${t}` } }); return { status: res.status, start: Buffer.from(await res.arrayBuffer()).subarray(0, 5).toString() }; };
    ok((await recordPdf(admin)).start === "%PDF-", "admins download the record as a PDF");
    ok((await recordPdf(chef)).status === 403, "nobody else can");
    ok((await record(orderId)).events.at(-1).type === "downloaded", "and the download is on record");
    ok((await call("PUT", `/drivers/admin/records/${orderId}/hold`, {}, admin)).status === 400, "keeping a record needs a reason");
    ok((await call("PUT", `/drivers/admin/records/${orderId}/hold`, { reason: "Claim 123" }, admin)).status === 200, "an admin keeps it for a claim");
    ok((await record(orderId)).hold?.reason === "Claim 123", "with the reason");
    ok((await call("GET", "/drivers/admin/records?held=1", null, admin)).data.records.length === 1, "kept records can be listed");

    // Deleting an account clears records, except the one being kept.
    const other = await placeOrder();
    await call("POST", `/drivers/chef/orders/${other}/request`, { driverId: danRow.id }, chef);
    const otherJob = (await call("GET", "/drivers/me/jobs", null, dan)).data.mine.find((j) => j.orderId === other);
    await call("PATCH", "/drivers/me/location", { lat: 51.516, lng: -0.073 }, dan);
    await call("POST", `/drivers/me/jobs/${otherJob.id}/pickup`, null, dan);
    await call("PATCH", "/drivers/me/location", { lat: 51.518, lng: -0.074 }, dan);
    ok((await record(other)).parts[0].route.length === 2, "another delivery has a route");
    await call("PATCH", `/orders/${other}/status`, { status: "cancelled" }, admin);
    r = await call("DELETE", `/orders/${other}`, null, admin);
    ok(r.status === 400 && /left the kitchen/.test(r.data.error), "an order whose food left the kitchen can't be deleted", r.data);
    r = await call("DELETE", "/auth/me", { password: "TestPass-2026x" }, dana);
    ok(r.status === 200, "the customer deletes their account", r.data);
    rec = await record(orderId);
    ok(/Drop Road/.test(rec.customer.address ?? "") && rec.parts[0].route.length >= 2, "the kept record still has the address and route", rec.customer);
    rec = await record(other);
    ok(!rec.customer.address && rec.parts[0].route.length === 0, "the other one's address and route are gone", rec.customer);
    ok((await call("DELETE", `/drivers/admin/records/${orderId}/hold`, null, admin)).status === 200 && (await record(orderId)).hold === null, "the hold is lifted when the claim ends");

    // ===== Offline =====
    ok((await call("POST", "/drivers/me/online", { online: false }, dan)).status === 200, "goes offline");
    const [[gone]] = await db.query("SELECT lat, lng FROM drivers WHERE id = ?", [danRow.id]);
    ok(gone.lat === null && gone.lng === null, "their position is forgotten");
    ok((await call("GET", "/drivers/me/jobs", null, dan)).data.nearby.jobs.length === 0, "and they see no jobs while offline");
    ok((await call("PUT", `/drivers/admin/${danRow.id}/status`, { status: "suspended", note: "Late deliveries" }, admin)).status === 200, "an admin pauses a driver");
    r = await call("GET", "/drivers/me/jobs", null, dan);
    ok(r.status === 403 && /paused/.test(r.data.error), "a paused driver can't take jobs", r.data);

    await db.end();
    console.log(`drivers: ${pass} passed, ${fail} failed`);
    process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
