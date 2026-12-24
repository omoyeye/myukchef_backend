import { Router } from "express";
import bcrypt from "bcrypt";
import crypto from "crypto";
import { and, asc, count, eq, isNull } from "drizzle-orm";
import { db } from "../db";
import { adminRoles, users } from "../db/schema";
import { ADMIN_MENUS, MENU_KEYS } from "../lib/adminAccess";
import { endSessions, getUserId, isValidEmail, normaliseEmail, requireAdmin } from "../lib/auth";
import { sendStaffInviteEmail } from "../lib/mail";

/**
 * The admin team (Super Admins only): named roles made of menus, and staff admins. New staff get an
 * email with the sign-in link, their username and a temporary password, and must set their own
 * password and complete their profile within 24 hours.
 */
const router = Router();
router.use(requireAdmin); // /api/admin/team is Super Admin only (see adminAccess)

const INVITE_HOURS = 24;
const bad = (message: string, status = 400) => Object.assign(new Error(message), { status });
const text = (v: unknown, max: number) => String(v ?? "").trim().slice(0, max);
const cleanPermissions = (v: unknown) => [...new Set((Array.isArray(v) ? v : []).map(String).filter((k) => MENU_KEYS.includes(k)))];

/** A temporary password that is easy to type: three words of letters and digits. */
function temporaryPassword() {
    const part = () => crypto.randomBytes(4).toString("base64url").replace(/[-_]/g, "x").slice(0, 4);
    return `${part()}-${part()}-${part()}`;
}

const staffColumns = {
    id: users.id, name: users.name, email: users.email, phone: users.phone, jobTitle: users.jobTitle,
    adminRoleId: users.adminRoleId, roleName: adminRoles.name, suspendedAt: users.adminSuspendedAt,
    mustChangePassword: users.mustChangePassword, profileDueAt: users.profileDueAt, profileCompletedAt: users.profileCompletedAt, createdAt: users.createdAt,
};
const statusOf = (s: { suspendedAt: Date | null; mustChangePassword: boolean; profileDueAt: Date | null }) =>
    s.suspendedAt ? "suspended" : s.mustChangePassword ? (s.profileDueAt && s.profileDueAt.getTime() < Date.now() ? "expired" : "invited") : "active";

async function superCount() {
    const [row] = await db.select({ n: count() }).from(users).where(and(eq(users.role, "admin"), isNull(users.adminRoleId), isNull(users.adminSuspendedAt)));
    return row.n;
}

/** Makes a fresh temporary password and 24 hour window, and emails it. Returns whether the email went. */
async function invite(userId: number, invitedBy: number) {
    const [person] = await db.select({ name: users.name, email: users.email, roleName: adminRoles.name, adminRoleId: users.adminRoleId })
        .from(users).leftJoin(adminRoles, eq(users.adminRoleId, adminRoles.id)).where(eq(users.id, userId)).limit(1);
    const password = temporaryPassword();
    const dueAt = new Date(Date.now() + INVITE_HOURS * 3600_000);
    await db.update(users).set({ password: await bcrypt.hash(password, 10), mustChangePassword: true, profileDueAt: dueAt, profileCompletedAt: null, invitedBy }).where(eq(users.id, userId));
    await endSessions(userId);
    let emailed = false;
    try {
        emailed = await sendStaffInviteEmail(person.email, { name: person.name, roleName: person.adminRoleId === null ? "Super Admin" : person.roleName ?? "Staff", password, dueAt });
    } catch (e) {
        console.error("Staff invite email failed:", (e as Error).message);
    }
    // If the email couldn't be sent, the Super Admin sees the temporary password once to pass on.
    return { emailed, dueAt, ...(emailed ? {} : { temporaryPassword: password }) };
}

// GET /api/admin/team: staff, roles and the menus roles can include
router.get("/", async (_req, res) => {
    const staff = await db.select(staffColumns).from(users).leftJoin(adminRoles, eq(users.adminRoleId, adminRoles.id)).where(eq(users.role, "admin")).orderBy(asc(users.name));
    const roles = await db.select().from(adminRoles).orderBy(asc(adminRoles.name));
    res.json({
        menus: ADMIN_MENUS,
        roles: roles.map((r) => ({ ...r, permissions: cleanPermissions(r.permissions), staffCount: staff.filter((s) => s.adminRoleId === r.id).length })),
        staff: staff.map((s) => ({ ...s, roleName: s.adminRoleId === null ? "Super Admin" : s.roleName, isSuper: s.adminRoleId === null, status: statusOf(s) })),
    });
});

// POST /api/admin/team/roles { name, description?, permissions: [] }
router.post("/roles", async (req, res) => {
    const name = text(req.body?.name, 80);
    const permissions = cleanPermissions(req.body?.permissions);
    if (!name) throw bad("Please give the role a name");
    if (!permissions.length) throw bad("Choose at least one menu for this role");
    const [{ id }] = await db.insert(adminRoles).values({ name, description: text(req.body?.description, 300) || null, permissions }).$returningId();
    res.status(201).json({ id, name, permissions });
});

// PUT /api/admin/team/roles/:id
router.put("/roles/:id", async (req, res) => {
    const id = Number(req.params.id);
    const [role] = await db.select().from(adminRoles).where(eq(adminRoles.id, id)).limit(1);
    if (!role) throw bad("Role not found", 404);
    const name = req.body?.name !== undefined ? text(req.body.name, 80) : role.name;
    const permissions = req.body?.permissions !== undefined ? cleanPermissions(req.body.permissions) : cleanPermissions(role.permissions);
    if (!name) throw bad("Please give the role a name");
    if (!permissions.length) throw bad("Choose at least one menu for this role");
    await db.update(adminRoles).set({ name, permissions, ...(req.body?.description !== undefined ? { description: text(req.body.description, 300) || null } : {}) }).where(eq(adminRoles.id, id));
    res.json({ id, name, permissions });
});

// DELETE /api/admin/team/roles/:id: only when nobody has it
router.delete("/roles/:id", async (req, res) => {
    const id = Number(req.params.id);
    const [inUse] = await db.select({ n: count() }).from(users).where(eq(users.adminRoleId, id));
    if (inUse.n > 0) throw bad("Move the staff in this role to another role first", 409);
    await db.delete(adminRoles).where(eq(adminRoles.id, id));
    res.json({ ok: true });
});

const roleIdFrom = async (value: unknown) => {
    if (value === "super") return null;
    const id = Number(value);
    const [role] = Number.isInteger(id) ? await db.select({ id: adminRoles.id }).from(adminRoles).where(eq(adminRoles.id, id)).limit(1) : [];
    if (!role) throw bad("Please choose a role");
    return role.id;
};

// POST /api/admin/team/staff { name, email, roleId | "super" }: creates the admin and emails their sign-in details
router.post("/staff", async (req, res) => {
    const name = text(req.body?.name, 100);
    const email = normaliseEmail(String(req.body?.email ?? ""));
    if (!name) throw bad("Please enter the staff member's name");
    if (!isValidEmail(email)) throw bad("Please enter a valid email address");
    const adminRoleId = await roleIdFrom(req.body?.roleId);
    const [taken] = await db.select({ id: users.id }).from(users).where(eq(users.email, email)).limit(1);
    if (taken) throw bad("Someone already uses this email. Use a different email for the staff account.", 409);
    const [{ id }] = await db.insert(users).values({
        name, email, role: "admin", adminRoleId, password: await bcrypt.hash(crypto.randomBytes(24).toString("hex"), 10),
        emailVerifiedAt: new Date(), termsAcceptedAt: new Date(),
    }).$returningId();
    const sent = await invite(id, getUserId(req));
    res.status(201).json({ id, name, email, ...sent });
});

// POST /api/admin/team/staff/:id/resend: a new temporary password and another 24 hours
router.post("/staff/:id/resend", async (req, res) => {
    const id = Number(req.params.id);
    const [person] = await db.select({ role: users.role }).from(users).where(eq(users.id, id)).limit(1);
    if (person?.role !== "admin") throw bad("Staff member not found", 404);
    if (id === getUserId(req)) throw bad("You can't send yourself an invite");
    res.json(await invite(id, getUserId(req)));
});

// PUT /api/admin/team/staff/:id { name?, roleId?, suspended? }
router.put("/staff/:id", async (req, res) => {
    const id = Number(req.params.id);
    const [person] = await db.select().from(users).where(eq(users.id, id)).limit(1);
    if (person?.role !== "admin") throw bad("Staff member not found", 404);
    const changes: Partial<typeof users.$inferInsert> = {};
    if (req.body?.name !== undefined) {
        const name = text(req.body.name, 100);
        if (!name) throw bad("Please enter a name");
        changes.name = name;
    }
    if (req.body?.roleId !== undefined) changes.adminRoleId = await roleIdFrom(req.body.roleId);
    if (req.body?.suspended !== undefined) changes.adminSuspendedAt = req.body.suspended ? new Date() : null;
    const losingSuper = person.adminRoleId === null && !person.adminSuspendedAt && ((changes.adminRoleId !== undefined && changes.adminRoleId !== null) || changes.adminSuspendedAt);
    if (losingSuper && id === getUserId(req)) throw bad("You can't take away your own Super Admin access");
    if (losingSuper && (await superCount()) <= 1) throw bad("There must always be at least one Super Admin");
    await db.update(users).set(changes).where(eq(users.id, id));
    res.json({ ok: true });
});

// DELETE /api/admin/team/staff/:id: removes the staff account (suspend instead to keep its history)
router.delete("/staff/:id", async (req, res) => {
    const id = Number(req.params.id);
    if (id === getUserId(req)) throw bad("You can't remove yourself");
    const [person] = await db.select().from(users).where(eq(users.id, id)).limit(1);
    if (person?.role !== "admin") throw bad("Staff member not found", 404);
    if (person.adminRoleId === null && !person.adminSuspendedAt && (await superCount()) <= 1) throw bad("There must always be at least one Super Admin");
    try {
        await db.delete(users).where(eq(users.id, id));
    } catch {
        throw bad("This account has records attached. Suspend it instead.", 409);
    }
    res.json({ ok: true });
});

export default router;
