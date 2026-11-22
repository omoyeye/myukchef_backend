import { Router } from "express";
import { and, asc, desc, eq, gt, inArray, isNull, sql } from "drizzle-orm";
import { db } from "../db";
import { adminRoles, staffMessages, staffThreadMembers, staffThreads, users } from "../db/schema";
import { accessOf } from "../lib/adminAccess";
import { getUserId, requireAdmin } from "../lib/auth";
import { notify } from "../lib/notify";

/**
 * Team chat for the admin team. Any admin can message other admins one-to-one or in a named group.
 * Super Admins can also open every conversation to keep an eye on it, and reply in any of them.
 */
const router = Router();
router.use(requireAdmin); // /api/admin/chat is open to every admin (see adminAccess)

const MAX_BODY = 4000;
const PAGE = 200;
/** A clean list of user ids from the request. */
const idList = (v: unknown): number[] => [...new Set((Array.isArray(v) ? v : []).map(Number).filter((n) => Number.isInteger(n) && n > 0))];
const bad = (message: string, status = 400) => Object.assign(new Error(message), { status });
const link = (threadId: number) => `/admin/team-chat?thread=${threadId}`;

/** Active admins (not suspended), with their role, for the "new message" picker and names. */
async function team() {
    const rows = await db.select({ id: users.id, name: users.name, jobTitle: users.jobTitle, adminRoleId: users.adminRoleId, roleName: adminRoles.name })
        .from(users).leftJoin(adminRoles, eq(users.adminRoleId, adminRoles.id))
        .where(and(eq(users.role, "admin"), isNull(users.adminSuspendedAt))).orderBy(asc(users.name));
    return rows.map((r) => ({ id: r.id, name: r.name, jobTitle: r.jobTitle, isSuper: r.adminRoleId === null, roleName: r.adminRoleId === null ? "Super Admin" : r.roleName ?? "Staff" }));
}

async function membersOf(threadIds: number[]) {
    if (!threadIds.length) return [];
    return db.select({ threadId: staffThreadMembers.threadId, userId: staffThreadMembers.userId, lastReadAt: staffThreadMembers.lastReadAt, name: users.name })
        .from(staffThreadMembers).innerJoin(users, eq(staffThreadMembers.userId, users.id))
        .where(inArray(staffThreadMembers.threadId, threadIds));
}

/** The thread, if this person may see it: a member, or a Super Admin. */
async function threadFor(threadId: number, me: number, isSuper: boolean) {
    const [thread] = await db.select().from(staffThreads).where(eq(staffThreads.id, threadId)).limit(1);
    if (!thread) throw bad("Conversation not found", 404);
    const [member] = await db.select({ userId: staffThreadMembers.userId }).from(staffThreadMembers)
        .where(and(eq(staffThreadMembers.threadId, threadId), eq(staffThreadMembers.userId, me))).limit(1);
    if (!member && !isSuper) throw bad("You're not part of this conversation", 403);
    return { thread, isMember: !!member };
}

/** Adds a message, moves the thread to the top and tells everyone else in it. */
async function post(threadId: number, sender: { id: number; name: string }, body: string) {
    const [{ id }] = await db.insert(staffMessages).values({ threadId, senderId: sender.id, body }).$returningId();
    const now = new Date();
    await db.update(staffThreads).set({ lastMessageAt: now }).where(eq(staffThreads.id, threadId));
    await db.update(staffThreadMembers).set({ lastReadAt: now }).where(and(eq(staffThreadMembers.threadId, threadId), eq(staffThreadMembers.userId, sender.id)));
    const [thread] = await db.select({ title: staffThreads.title, isGroup: staffThreads.isGroup }).from(staffThreads).where(eq(staffThreads.id, threadId)).limit(1);
    const others = (await db.select({ userId: staffThreadMembers.userId }).from(staffThreadMembers).where(eq(staffThreadMembers.threadId, threadId)))
        .map((m) => m.userId).filter((u) => u !== sender.id);
    const where = thread?.isGroup && thread.title ? ` in ${thread.title}` : "";
    const preview = body.length > 140 ? `${body.slice(0, 137)}...` : body;
    for (const userId of others) {
        notify(userId, `${sender.name} messaged you${where}`, preview, link(threadId), "message").catch((e: Error) => console.error("Team chat notice failed:", e.message));
    }
    return id;
}

const cleanBody = (v: unknown) => {
    const body = String(v ?? "").trim().slice(0, MAX_BODY);
    if (!body) throw bad("Please write a message");
    return body;
};

async function me(req: Parameters<typeof getUserId>[0]) {
    const id = getUserId(req)!;
    const access = await accessOf(id);
    const [row] = await db.select({ name: users.name }).from(users).where(eq(users.id, id)).limit(1);
    return { id, name: row?.name ?? "A team member", isSuper: access.isSuper };
}

// GET /api/admin/chat?all=1 : my conversations (Super Admins: ?all=1 lists every conversation), plus the team.
router.get("/", async (req, res) => {
    const user = await me(req);
    const all = user.isSuper && req.query.all === "1";
    const mine = await db.select({ threadId: staffThreadMembers.threadId }).from(staffThreadMembers).where(eq(staffThreadMembers.userId, user.id));
    const myIds = new Set(mine.map((m) => m.threadId));
    const threads = all
        ? await db.select().from(staffThreads).orderBy(desc(staffThreads.lastMessageAt)).limit(300)
        : myIds.size ? await db.select().from(staffThreads).where(inArray(staffThreads.id, [...myIds])).orderBy(desc(staffThreads.lastMessageAt)) : [];
    const ids = threads.map((t) => t.id);
    const members = await membersOf(ids);
    // The latest message in each thread.
    const latest = ids.length
        ? await db.select({ threadId: staffMessages.threadId, body: staffMessages.body, senderId: staffMessages.senderId, createdAt: staffMessages.createdAt })
            .from(staffMessages)
            .where(inArray(staffMessages.id, db.select({ id: sql<number>`max(${staffMessages.id})` }).from(staffMessages).where(inArray(staffMessages.threadId, ids)).groupBy(staffMessages.threadId)))
        : [];
    // Unread: messages from others since I last read the thread.
    const unread = myIds.size
        ? await db.select({ threadId: staffMessages.threadId, n: sql<number>`count(*)` })
            .from(staffMessages)
            .innerJoin(staffThreadMembers, and(eq(staffThreadMembers.threadId, staffMessages.threadId), eq(staffThreadMembers.userId, user.id)))
            .where(and(sql`${staffMessages.senderId} <> ${user.id}`, sql`(${staffThreadMembers.lastReadAt} is null or ${staffMessages.createdAt} > ${staffThreadMembers.lastReadAt})`))
            .groupBy(staffMessages.threadId)
        : [];
    res.json({
        me: { id: user.id, isSuper: user.isSuper },
        people: await team(),
        threads: threads.map((t) => {
            const m = members.filter((x) => x.threadId === t.id);
            const last = latest.find((l) => l.threadId === t.id);
            return {
                id: t.id,
                title: t.title,
                isGroup: t.isGroup,
                isMember: myIds.has(t.id),
                lastMessageAt: t.lastMessageAt,
                members: m.map((x) => ({ id: x.userId, name: x.name })),
                lastMessage: last ? { body: last.body.slice(0, 160), senderId: last.senderId, createdAt: last.createdAt } : null,
                unread: Number(unread.find((u) => u.threadId === t.id)?.n ?? 0),
            };
        }),
    });
});

// GET /api/admin/chat/unread : how many unread team messages I have (for the menu badge)
router.get("/unread", async (req, res) => {
    const id = getUserId(req)!;
    const [row] = await db.select({ n: sql<number>`count(*)` })
        .from(staffMessages)
        .innerJoin(staffThreadMembers, and(eq(staffThreadMembers.threadId, staffMessages.threadId), eq(staffThreadMembers.userId, id)))
        .where(and(sql`${staffMessages.senderId} <> ${id}`, sql`(${staffThreadMembers.lastReadAt} is null or ${staffMessages.createdAt} > ${staffThreadMembers.lastReadAt})`));
    res.json({ count: Number(row?.n ?? 0) });
});

// POST /api/admin/chat/threads { memberIds: number[], title?, body }
// One other person and no title: reuses your existing one-to-one chat with them.
router.post("/threads", async (req, res) => {
    const user = await me(req);
    const body = cleanBody(req.body?.body);
    const title = String(req.body?.title ?? "").trim().slice(0, 120);
    const people = await team();
    const valid = new Set(people.map((p) => p.id));
    const memberIds = idList(req.body?.memberIds).filter((n) => n !== user.id && valid.has(n));
    if (!memberIds.length) throw bad("Choose who to message");
    const isGroup = memberIds.length > 1 || !!title;
    if (memberIds.length > 1 && !title) throw bad("Give the group a name");

    let threadId: number | null = null;
    if (!isGroup) {
        // An existing one-to-one between exactly these two people.
        const [existing] = await db.select({ id: staffThreads.id }).from(staffThreads)
            .where(and(
                eq(staffThreads.isGroup, false),
                sql`exists (select 1 from staff_thread_members m where m.thread_id = ${staffThreads.id} and m.user_id = ${user.id})`,
                sql`exists (select 1 from staff_thread_members m where m.thread_id = ${staffThreads.id} and m.user_id = ${memberIds[0]})`,
                sql`(select count(*) from staff_thread_members m where m.thread_id = ${staffThreads.id}) = 2`,
            )).limit(1);
        threadId = existing?.id ?? null;
    }
    if (!threadId) {
        const [{ id }] = await db.insert(staffThreads).values({ title: isGroup ? title : null, isGroup, createdBy: user.id }).$returningId();
        threadId = id;
        await db.insert(staffThreadMembers).values([user.id, ...memberIds].map((userId) => ({ threadId: id, userId })));
    }
    await post(threadId, user, body);
    res.status(201).json({ id: threadId });
});

// GET /api/admin/chat/threads/:id?after=<messageId> : the conversation (newest 200, or only newer ones when polling)
router.get("/threads/:id", async (req, res) => {
    const user = await me(req);
    const threadId = Number(req.params.id);
    const { thread, isMember } = await threadFor(threadId, user.id, user.isSuper);
    const after = Number(req.query.after) || 0;
    const rows = await db.select({ id: staffMessages.id, senderId: staffMessages.senderId, senderName: users.name, body: staffMessages.body, createdAt: staffMessages.createdAt })
        .from(staffMessages).innerJoin(users, eq(staffMessages.senderId, users.id))
        .where(after ? and(eq(staffMessages.threadId, threadId), gt(staffMessages.id, after)) : eq(staffMessages.threadId, threadId))
        .orderBy(desc(staffMessages.id)).limit(PAGE);
    // Reading as a member marks it read; a Super Admin looking in doesn't change anyone's unread count.
    if (isMember) await db.update(staffThreadMembers).set({ lastReadAt: new Date() }).where(and(eq(staffThreadMembers.threadId, threadId), eq(staffThreadMembers.userId, user.id)));
    const members = await membersOf([threadId]);
    res.json({
        thread: { id: thread.id, title: thread.title, isGroup: thread.isGroup, isMember, createdAt: thread.createdAt },
        members: members.map((m) => ({ id: m.userId, name: m.name, lastReadAt: m.lastReadAt })),
        messages: rows.reverse(),
    });
});

// POST /api/admin/chat/threads/:id/messages { body }
// A Super Admin replying in a conversation they were watching joins it.
router.post("/threads/:id/messages", async (req, res) => {
    const user = await me(req);
    const threadId = Number(req.params.id);
    const body = cleanBody(req.body?.body);
    const { isMember } = await threadFor(threadId, user.id, user.isSuper);
    if (!isMember) await db.insert(staffThreadMembers).values({ threadId, userId: user.id });
    const id = await post(threadId, user, body);
    res.status(201).json({ id });
});

// POST /api/admin/chat/threads/:id/members { userIds } : add people to a group
router.post("/threads/:id/members", async (req, res) => {
    const user = await me(req);
    const threadId = Number(req.params.id);
    const { thread, isMember } = await threadFor(threadId, user.id, user.isSuper);
    if (!thread.isGroup) throw bad("Start a group to add more people");
    if (!isMember && !user.isSuper) throw bad("You're not part of this conversation", 403);
    const valid = new Set((await team()).map((p) => p.id));
    const existing = new Set((await membersOf([threadId])).map((m) => m.userId));
    const add = idList(req.body?.userIds).filter((n) => valid.has(n) && !existing.has(n));
    if (!add.length) throw bad("Choose someone who isn't in the group yet");
    await db.insert(staffThreadMembers).values(add.map((userId) => ({ threadId, userId })));
    res.json({ added: add.length });
});

// POST /api/admin/chat/threads/:id/leave : leave a group
router.post("/threads/:id/leave", async (req, res) => {
    const id = getUserId(req)!;
    const threadId = Number(req.params.id);
    const [thread] = await db.select({ isGroup: staffThreads.isGroup }).from(staffThreads).where(eq(staffThreads.id, threadId)).limit(1);
    if (!thread) throw bad("Conversation not found", 404);
    if (!thread.isGroup) throw bad("You can only leave groups");
    await db.delete(staffThreadMembers).where(and(eq(staffThreadMembers.threadId, threadId), eq(staffThreadMembers.userId, id)));
    res.json({ ok: true });
});

export default router;
