// Admin team: Super Admins create named roles from menus and invite staff by email. Staff sign in with
// a temporary password, must complete their profile within 24 hours, and only reach their role's menus.
const mysql = require("mysql2/promise");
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
    const admin = (await patient("POST", "/auth/login", { email: "admin@test.local", password: "AdminTest-2026x", portal: "admin" })).data;
    ok(admin.token && admin.user.isSuperAdmin === true && admin.user.permissions.includes("team"), "the Super Admin signs in with full access", admin.user);
    const sa = admin.token;

    // ===== Roles =====
    let r = await call("POST", "/admin/team/roles", { name: "Support team", permissions: [] }, sa);
    ok(r.status === 400, "a role needs at least one menu", r.data);
    r = await call("POST", "/admin/team/roles", { name: "", permissions: ["support"] }, sa);
    ok(r.status === 400, "a role needs a name", r.data);
    r = await call("POST", "/admin/team/roles", { name: "Support team", permissions: ["support", "customers", "team", "made-up"] }, sa);
    ok(r.status === 201 && r.data.permissions.join(",") === "support,customers", "role saved with only real menus (never Team)", r.data);
    const supportRole = r.data.id;
    const team = (await call("GET", "/admin/team", null, sa)).data;
    ok(team.menus.length >= 15 && team.roles.some((x) => x.id === supportRole), "the team page lists menus and roles", team.menus.length);

    // ===== Invite a staff member =====
    r = await call("POST", "/admin/team/staff", { name: "Tolu Staff", email: "admin@test.local", roleId: supportRole }, sa);
    ok(r.status === 409, "an email already in use is refused", r.data);
    r = await call("POST", "/admin/team/staff", { name: "Tolu Staff", email: "tolu.staff@test.local", roleId: 999999 }, sa);
    ok(r.status === 400, "an unknown role is refused", r.data);
    r = await call("POST", "/admin/team/staff", { name: "Tolu Staff", email: "Tolu.Staff@test.local", roleId: supportRole }, sa);
    ok(r.status === 201 && r.data.emailed === false && /^[A-Za-z0-9]{4}-[A-Za-z0-9]{4}-[A-Za-z0-9]{4}$/.test(r.data.temporaryPassword ?? "") && r.data.dueAt, "staff created; with no email service the temporary password is shown once", r.data);
    const staffId = r.data.id;
    const temp = r.data.temporaryPassword;

    // ===== First sign-in =====
    ok((await call("POST", "/auth/login", { email: "tolu.staff@test.local", password: temp, portal: "customer" })).status === 403, "staff can't use the customer sign-in");
    let login = await call("POST", "/auth/login", { email: "tolu.staff@test.local", password: temp, portal: "admin" });
    ok(login.status === 200 && login.data.user.mustCompleteProfile === true && login.data.user.isSuperAdmin === false && login.data.user.adminRoleName === "Support team" && login.data.user.permissions.join(",") === "support,customers", "staff sign in with the temporary password and must complete their profile", login.data.user);
    let staff = login.data.token;

    // ===== Only their menus =====
    ok((await call("GET", "/contact/admin", null, staff)).status === 200, "support inbox: allowed");
    ok((await call("GET", "/users", null, staff)).status === 200, "customers: allowed");
    for (const [m, p] of [["GET", "/orders"], ["GET", "/orders/stats"], ["GET", "/admin/team"], ["GET", "/wallet/admin/summary"], ["GET", "/health/metrics"], ["GET", "/admin/integrations"], ["GET", "/chefs/admin/all"], ["GET", "/discounts"], ["POST", "/settings"]]) {
        const res = await call(m, p, m === "POST" ? { key: "store_info", value: {} } : null, staff);
        ok(res.status === 403, `${m} ${p}: blocked`, res.status);
    }
    const settings = (await call("GET", "/settings", null, staff)).data;
    ok(!("company_bank_details" in settings) && !("admin_alert_email" in settings), "private settings stay hidden from staff without Settings");
    ok((await call("POST", "/users", { name: "Sneaky", email: "sneaky@test.local", role: "admin" }, staff)).status === 400, "staff can't create admins from Customers");
    ok((await call("PUT", `/users/${admin.user.id}`, { name: "Changed" }, staff)).status === 403, "staff can't edit an admin account from Customers");

    // ===== Complete the profile =====
    ok((await call("POST", "/auth/complete-profile", { name: "Tolu Staff", phone: "07700900123", newPassword: temp }, staff)).status === 400, "the temporary password can't be kept");
    ok((await call("POST", "/auth/complete-profile", { name: "Tolu Staff", phone: "123", newPassword: "NewStaffPass-2026" }, staff)).status === 400, "a real phone number is needed");
    r = await call("POST", "/auth/complete-profile", { name: "Tolu Adebayo", phone: "07700900123", jobTitle: "Customer support", newPassword: "NewStaffPass-2026" }, staff);
    ok(r.status === 200 && r.data.user.mustCompleteProfile === false && r.data.user.name === "Tolu Adebayo", "profile completed", r.data);
    ok((await call("POST", "/auth/login", { email: "tolu.staff@test.local", password: temp, portal: "admin" })).status === 401, "the temporary password no longer works");
    login = await patient("POST", "/auth/login", { email: "tolu.staff@test.local", password: "NewStaffPass-2026", portal: "admin" });
    ok(login.status === 200 && login.data.user.mustCompleteProfile === false, "signs in with their own password", login.data);
    staff = login.data.token;
    const listed = (await call("GET", "/admin/team", null, sa)).data.staff.find((s) => s.id === staffId);
    ok(listed?.status === "active" && listed.phone === "07700900123" && listed.jobTitle === "Customer support", "the Super Admin sees them as active, with their details", listed);

    // ===== Changing the role takes effect at once =====
    await call("PUT", `/admin/team/roles/${supportRole}`, { permissions: ["support", "customers", "orders"] }, sa);
    ok((await call("GET", "/orders", null, staff)).status === 200, "after adding Orders to the role: orders allowed");
    const dashRole = (await call("POST", "/admin/team/roles", { name: "Viewer", permissions: ["dashboard"] }, sa)).data.id;
    await call("PUT", `/admin/team/staff/${staffId}`, { roleId: dashRole }, sa);
    ok((await call("GET", "/orders/stats", null, staff)).status === 200 && (await call("GET", "/chefs/admin/all", null, staff)).status === 200, "dashboard role: dashboard summaries allowed");
    ok((await call("GET", "/orders", null, staff)).status === 403 && (await call("GET", "/contact/admin", null, staff)).status === 403, "but not the full Orders or Support pages");
    ok((await call("DELETE", `/admin/team/roles/${dashRole}`, null, sa)).status === 409, "a role in use can't be deleted");

    // ===== Suspend =====
    await call("PUT", `/admin/team/staff/${staffId}`, { suspended: true }, sa);
    ok((await call("GET", "/orders/stats", null, staff)).status === 403, "suspended: no access at once");
    ok((await patient("POST", "/auth/login", { email: "tolu.staff@test.local", password: "NewStaffPass-2026", portal: "admin" })).status === 403, "suspended: can't sign in");
    await call("PUT", `/admin/team/staff/${staffId}`, { suspended: false }, sa);
    ok((await call("GET", "/orders/stats", null, staff)).status === 200, "reactivated");

    // ===== Expired invite and resend =====
    r = await call("POST", "/admin/team/staff", { name: "Late Lara", email: "late.lara@test.local", roleId: supportRole }, sa);
    const lara = r.data;
    await db.query("UPDATE users SET profile_due_at = DATE_SUB(NOW(), INTERVAL 1 HOUR) WHERE id = ?", [lara.id]);
    r = await patient("POST", "/auth/login", { email: "late.lara@test.local", password: lara.temporaryPassword, portal: "admin" });
    ok(r.status === 403 && /expired/.test(r.data.error), "after 24 hours the invite has expired", r.data);
    ok((await call("GET", "/admin/team", null, sa)).data.staff.find((s) => s.id === lara.id)?.status === "expired", "the Super Admin sees it as expired");
    r = await call("POST", `/admin/team/staff/${lara.id}/resend`, {}, sa);
    ok(r.status === 200 && r.data.temporaryPassword && r.data.temporaryPassword !== lara.temporaryPassword, "resend: a new temporary password and another 24 hours", r.data);
    ok((await patient("POST", "/auth/login", { email: "late.lara@test.local", password: r.data.temporaryPassword, portal: "admin" })).status === 200, "the new invite works");

    // ===== Safety =====
    const me = admin.user.id;
    ok((await call("PUT", `/admin/team/staff/${me}`, { roleId: supportRole }, sa)).status === 400, "a Super Admin can't demote themselves");
    ok((await call("DELETE", `/admin/team/staff/${me}`, null, sa)).status === 400, "or remove themselves");
    ok((await call("POST", "/admin/team/staff", { name: "X", email: "x.team@test.local", roleId: supportRole }, staff)).status === 403, "staff can't add staff");
    ok((await call("DELETE", `/admin/team/staff/${lara.id}`, null, sa)).status === 200, "a staff account can be removed");

    await db.end();
    console.log(`team: ${pass} passed, ${fail} failed`);
    process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
