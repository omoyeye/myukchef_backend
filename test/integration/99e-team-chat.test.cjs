// Team chat: admins message each other one-to-one or in named groups; Super Admins can watch every
// conversation and reply in any of them. Customers and chefs can't reach it.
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
    const sa = admin.token;
    const saId = admin.user.id;

    // Three staff with a small role each.
    const role = (await call("POST", "/admin/team/roles", { name: "Chat test role", permissions: ["support"] }, sa)).data.id;
    const staff = async (name, email) => {
        const made = (await call("POST", "/admin/team/staff", { name, email, roleId: role }, sa)).data;
        const login = (await patient("POST", "/auth/login", { email, password: made.temporaryPassword, portal: "admin" })).data;
        return { id: made.id, token: login.token, name };
    };
    const ada = await staff("Ada Chat", "ada.chat@test.local");
    const ben = await staff("Ben Chat", "ben.chat@test.local");
    const cy = await staff("Cy Chat", "cy.chat@test.local");
    const customer = (await patient("POST", "/auth/register", { name: "Cal Customer", email: "cal.chat@test.local", password: "TestPass-2026x", acceptTerms: true })).data;

    // ===== Who can use it =====
    ok((await call("GET", "/admin/chat", null, customer.token)).status === 403, "customers can't open team chat");
    ok((await call("GET", "/admin/chat")).status === 401, "must be signed in");
    let r = await call("GET", "/admin/chat", null, ada.token);
    ok(r.status === 200 && r.data.threads.length === 0 && r.data.me.isSuper === false, "any staff member can open team chat, whatever their role", r.data);
    const names = r.data.people.map((p) => p.id);
    ok(names.includes(saId) && names.includes(ben.id) && !names.includes(customer.user.id), "the people list is the admin team only", r.data.people);

    // ===== One-to-one =====
    ok((await call("POST", "/admin/chat/threads", { memberIds: [ben.id], body: "   " }, ada.token)).status === 400, "an empty message is refused");
    ok((await call("POST", "/admin/chat/threads", { memberIds: [customer.user.id], body: "Hi" }, ada.token)).status === 400, "you can't message a customer");
    r = await call("POST", "/admin/chat/threads", { memberIds: [ben.id], body: "Hi Ben, can you check order 12?" }, ada.token);
    ok(r.status === 201 && r.data.id, "Ada messages Ben", r.data);
    const direct = r.data.id;
    r = await call("POST", "/admin/chat/threads", { memberIds: [ben.id], body: "And order 13 too" }, ada.token);
    ok(r.data.id === direct, "messaging Ben again carries on the same conversation", r.data);
    ok((await call("GET", "/admin/chat/unread", null, ben.token)).data.count === 2, "Ben has 2 unread");
    let list = (await call("GET", "/admin/chat", null, ben.token)).data;
    const seen = list.threads.find((t) => t.id === direct);
    ok(seen && seen.unread === 2 && seen.lastMessage.body === "And order 13 too" && seen.members.length === 2, "Ben sees the conversation with the latest message", seen);
    const [notes] = await db.query("select title, link from notifications where user_id = ? order by id desc", [ben.id]);
    ok(notes.some((n) => n.link === `/admin/team-chat?thread=${direct}` && /Ada Chat/.test(n.title)), "Ben gets a notification that links to the chat", notes);
    r = await call("GET", `/admin/chat/threads/${direct}`, null, ben.token);
    ok(r.status === 200 && r.data.messages.length === 2 && r.data.messages[0].senderName === "Ada Chat", "Ben reads the conversation, oldest first", r.data);
    ok((await call("GET", "/admin/chat/unread", null, ben.token)).data.count === 0, "reading clears Ben's unread count");
    const lastId = r.data.messages[1].id;
    await call("POST", `/admin/chat/threads/${direct}/messages`, { body: "On it" }, ben.token);
    r = await call("GET", `/admin/chat/threads/${direct}?after=${lastId}`, null, ada.token);
    ok(r.data.messages.length === 1 && r.data.messages[0].body === "On it", "polling with ?after only returns new messages", r.data.messages);

    // ===== Privacy between staff =====
    ok((await call("GET", `/admin/chat/threads/${direct}`, null, cy.token)).status === 403, "Cy can't read Ada and Ben's chat");
    ok((await call("POST", `/admin/chat/threads/${direct}/messages`, { body: "hello" }, cy.token)).status === 403, "or post in it");
    ok((await call("GET", "/admin/chat?all=1", null, cy.token)).data.threads.length === 0, "staff can't use the Super Admin's watch-all list");

    // ===== Groups =====
    ok((await call("POST", "/admin/chat/threads", { memberIds: [ben.id, cy.id], body: "Morning" }, ada.token)).status === 400, "a group needs a name");
    r = await call("POST", "/admin/chat/threads", { memberIds: [ben.id, cy.id], title: "Support rota", body: "Morning all" }, ada.token);
    ok(r.status === 201, "Ada starts a group", r.data);
    const group = r.data.id;
    r = await call("GET", `/admin/chat/threads/${group}`, null, cy.token);
    ok(r.data.thread.isGroup && r.data.thread.title === "Support rota" && r.data.members.length === 3, "the group has a name and three people", r.data);
    ok((await call("POST", `/admin/chat/threads/${group}/leave`, null, cy.token)).status === 200, "Cy leaves the group");
    ok((await call("GET", `/admin/chat/threads/${group}`, null, cy.token)).status === 403, "and can't read it any more");
    ok((await call("POST", `/admin/chat/threads/${group}/members`, { userIds: [cy.id] }, ada.token)).data.added === 1, "Ada adds Cy back");
    ok((await call("POST", `/admin/chat/threads/${direct}/leave`, null, ben.token)).status === 400, "you can't leave a one-to-one chat");

    // ===== The Super Admin watches =====
    ok((await call("GET", "/admin/chat", null, sa)).data.threads.length === 0, "the Super Admin's own list starts empty");
    list = (await call("GET", "/admin/chat?all=1", null, sa)).data;
    const watched = list.threads.find((t) => t.id === direct);
    ok(list.me.isSuper && watched && watched.isMember === false && list.threads.some((t) => t.id === group), "with ?all=1 the Super Admin sees every conversation", list.threads);
    const [[before]] = await db.query("select last_read_at from staff_thread_members where thread_id = ? and user_id = ?", [direct, ada.id]);
    r = await call("GET", `/admin/chat/threads/${direct}`, null, sa);
    ok(r.status === 200 && r.data.thread.isMember === false && r.data.messages.length === 3, "the Super Admin can read Ada and Ben's chat", r.data);
    const [[after]] = await db.query("select last_read_at from staff_thread_members where thread_id = ? and user_id = ?", [direct, ada.id]);
    ok(String(before.last_read_at) === String(after.last_read_at), "watching doesn't change anyone's read status");
    ok(r.data.members.length === 2, "and watching doesn't add them to the chat");
    ok((await call("POST", `/admin/chat/threads/${direct}/messages`, { body: "Thanks both" }, sa)).status === 201, "the Super Admin replies in it");
    r = await call("GET", `/admin/chat/threads/${direct}`, null, ada.token);
    ok(r.data.members.length === 3 && r.data.messages.at(-1).body === "Thanks both", "and joins the conversation", r.data.members);
    r = await call("POST", "/admin/chat/threads", { memberIds: [cy.id], body: "Welcome to the team" }, sa);
    ok(r.status === 201, "the Super Admin can message anyone", r.data);

    // ===== Suspended staff drop out =====
    await call("PUT", `/admin/team/staff/${cy.id}`, { suspended: true }, sa);
    ok(!(await call("GET", "/admin/chat", null, ada.token)).data.people.some((p) => p.id === cy.id), "suspended staff leave the people list");
    ok((await call("GET", "/admin/chat", null, cy.token)).status === 403, "and can't open team chat");

    await db.end();
    console.log(`team chat: ${pass} passed, ${fail} failed`);
    process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
