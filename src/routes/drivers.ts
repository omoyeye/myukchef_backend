import crypto from "crypto";
import bcrypt from "bcrypt";
import { Router, type Request } from "express";
import { and, eq } from "drizzle-orm";
import { db } from "../db";
import { chefs, drivers, orders, passwordResetTokens, users } from "../db/schema";
import { getUserId, isValidEmail, normaliseEmail, passwordProblem, requireAdmin, requireAuth, signToken } from "../lib/auth";
import { parseCoordinates } from "../lib/geo";
import { getStripe } from "../lib/integrations";
import { sendTemplateEmail } from "../lib/mail";
import { notify, notifyAdmins } from "../lib/notify";
import { endVouch, newVouch, samePhone, VOUCH_NEEDED, VOUCH_TERMS, VOUCH_VERSION } from "../lib/driverVouch";
import { withTemplate } from "../lib/templates";
import { rateLimit } from "../lib/rateLimit";
import { progressForOrder } from "../lib/orderProgress";
import { deliveryRecord, holdRecord, liveDeliveries, releaseRecord, routeOf, searchRecords } from "../lib/deliveryRecords";
import {
    acceptJob, allDrivers, cancelDelivery, candidatesFor, declineJob, deliverJob, earningsOf, getDriverPay,
    JOB_RADIUS, jobsForAdmin, jobsNearDriver, jobsOfDriver, jobSummary, markDriverJobPaid, markDriverPayoutsDue, payDriverJob, pickUpJob,
    requestDelivery, requireDriver, setDriverPay, setDriverStatus, setOnline, updateDriverLocation, VEHICLES,
} from "../lib/drivers";
import { chefArea } from "../lib/geo";

/**
 * Drivers: applying, the driver portal (jobs nearby, their deliveries, earnings), chefs asking for or
 * choosing a driver and inviting their own, and admins approving drivers and assigning them.
 */
const router = Router();
const fail = (status: number, message: string) => Object.assign(new Error(message), { status });
const SITE_URL = () => (process.env.SITE_URL || "https://myukchef.com").replace(/\/$/, "");
const applyLimit = rateLimit(5, 60_000, "Too many attempts. Please wait a minute and try again.");
const clean = (v: unknown, max: number) => (typeof v === "string" ? v.trim().slice(0, max) : "");
const vehicleOf = (v: unknown) => (VEHICLES.includes(v as never) ? (v as string) : null);
const UK_PHONE = /^\+?[\d\s()-]{10,20}$/;

async function currentChef(req: Request) {
    const [chef] = await db.select().from(chefs).where(eq(chefs.userId, getUserId(req))).limit(1);
    if (!chef) throw fail(403, "Chef account required");
    return chef;
}

// === Applying ===

// POST /drivers/apply { name, email, password, phone, vehicle, area, acceptTerms }: anyone can apply; an admin approves
router.post("/apply", applyLimit, async (req, res) => {
    const name = clean(req.body?.name, 100);
    const email = normaliseEmail(String(req.body?.email ?? ""));
    const password = String(req.body?.password ?? "");
    const phone = clean(req.body?.phone, 30);
    const vehicle = vehicleOf(req.body?.vehicle);
    const area = clean(req.body?.area, 120);
    if (req.body?.acceptTerms !== true) throw fail(400, "Please agree to the Terms and Privacy Policy");
    if (req.body?.rightToWork !== true) throw fail(400, "Please confirm you have the right to work in the UK and insurance for deliveries.");
    if (!name || !email || !password || !phone || !vehicle || !area) throw fail(400, "Please fill in every box.");
    if (!isValidEmail(email)) throw fail(400, "Invalid email format");
    if (!UK_PHONE.test(phone)) throw fail(400, "Please enter a phone number customers can call.");
    const problem = passwordProblem(password);
    if (problem) throw fail(400, problem);
    const [existing] = await db.select({ id: users.id }).from(users).where(eq(users.email, email)).limit(1);
    if (existing) throw fail(400, "That email already has a MYUKCHEF account. Please use a different email for driving.");

    const [{ id }] = await db.insert(users).values({ name, email, password: await bcrypt.hash(password, 10), role: "driver", phone, termsAcceptedAt: new Date() }).$returningId();
    await db.insert(drivers).values({ userId: id, phone, vehicle, area });
    await withTemplate("admin.driver_applied", { name, area }, () => notifyAdmins(`New driver application: ${name}`, `${name} (${area}) applied to deliver for MYUKCHEF. Check and approve them.`, "/admin/drivers"));
    res.status(201).json({ token: signToken(id), user: { id, name, email, role: "driver" } });
});

// === The driver ===

/** Brings the driver's Stripe payout status up to date. */
async function payoutAccount(driver: typeof drivers.$inferSelect) {
    const stripe = await getStripe();
    if (!driver.stripeAccountId) return { connected: false, payoutsEnabled: false, stripeReady: !!stripe };
    if (!stripe) return { connected: true, payoutsEnabled: driver.stripePayoutsEnabled, stripeReady: false };
    const account = await stripe.client.accounts.retrieve(driver.stripeAccountId).catch(() => null);
    const enabled = !!account && account.payouts_enabled === true && account.capabilities?.transfers === "active";
    if (enabled !== driver.stripePayoutsEnabled) await db.update(drivers).set({ stripePayoutsEnabled: enabled }).where(eq(drivers.id, driver.id));
    return { connected: true, payoutsEnabled: enabled, stripeReady: true, needsMoreInfo: !!account && !enabled && (account.requirements?.currently_due?.length ?? 0) > 0 };
}

// GET /drivers/me: the driver's profile and status
router.get("/me", requireAuth, async (req, res) => {
    const driver = await requireDriver(getUserId(req));
    const [user] = await db.select({ name: users.name, email: users.email }).from(users).where(eq(users.id, driver.userId)).limit(1);
    const [chef] = driver.referredByChefId ? await db.select({ name: chefs.displayName }).from(chefs).where(eq(chefs.id, driver.referredByChefId)).limit(1) : [];
    res.json({
        id: driver.id,
        name: user?.name,
        email: user?.email,
        phone: driver.phone,
        vehicle: driver.vehicle,
        area: driver.area,
        status: driver.status,
        statusNote: driver.statusNote,
        referredBy: chef?.name ?? null,
        vouched: !!driver.vouchedAt,
        radiusMiles: driver.radiusMiles,
        online: driver.online,
        payoutAccount: await payoutAccount(driver),
        rules: await getDriverPay(),
    });
});

// DELETE /drivers/me/chef: the driver leaves the chef who added them, who no longer answers for them
router.delete("/me/chef", requireAuth, async (req, res) => {
    const driver = await requireDriver(getUserId(req));
    if (!driver.referredByChefId) throw fail(400, "You're not on a chef's team.");
    await endVouch(driver, "driver");
    res.json({ ok: true });
});

// PUT /drivers/me { phone, vehicle, area, radiusMiles }
router.put("/me", requireAuth, async (req, res) => {
    const driver = await requireDriver(getUserId(req));
    const set: Partial<typeof drivers.$inferInsert> = {};
    if (req.body?.phone !== undefined) {
        const phone = clean(req.body.phone, 30);
        if (!UK_PHONE.test(phone)) throw fail(400, "Please enter a phone number customers can call.");
        set.phone = phone;
    }
    if (req.body?.vehicle !== undefined) {
        const vehicle = vehicleOf(req.body.vehicle);
        if (!vehicle) throw fail(400, "Choose bike, scooter, car, van or on foot.");
        set.vehicle = vehicle;
    }
    if (req.body?.area !== undefined) set.area = clean(req.body.area, 120) || null;
    if (req.body?.radiusMiles !== undefined) {
        const radius = Math.round(Number(req.body.radiusMiles));
        if (!Number.isFinite(radius) || radius < JOB_RADIUS.min || radius > JOB_RADIUS.max) throw fail(400, `Choose between ${JOB_RADIUS.min} and ${JOB_RADIUS.max} miles.`);
        set.radiusMiles = radius;
    }
    if (Object.keys(set).length) await db.update(drivers).set(set).where(eq(drivers.id, driver.id));
    res.json({ ok: true });
});

// POST /drivers/me/online { online }: going online shows jobs nearby; offline forgets their position
router.post("/me/online", requireAuth, async (req, res) => {
    res.json(await setOnline(await requireDriver(getUserId(req)), req.body?.online === true));
});

// PATCH /drivers/me/location { lat, lng }: about every 10 seconds while online or carrying an order
router.patch("/me/location", requireAuth, async (req, res) => {
    const driver = await requireDriver(getUserId(req));
    const at = parseCoordinates(req.body?.lat, req.body?.lng);
    if (!at) throw fail(400, "Invalid location");
    res.json(await updateDriverLocation(driver, at.lat, at.lng));
});

// GET /drivers/me/jobs: open jobs nearby, and the driver's own
router.get("/me/jobs", requireAuth, async (req, res) => {
    const driver = await requireDriver(getUserId(req));
    res.json({ nearby: await jobsNearDriver(driver), mine: await jobsOfDriver(driver) });
});

router.post("/me/jobs/:id/accept", requireAuth, async (req, res) => {
    res.json(await acceptJob(await requireDriver(getUserId(req)), Number(req.params.id)));
});
router.post("/me/jobs/:id/decline", requireAuth, async (req, res) => {
    res.json(await declineJob(await requireDriver(getUserId(req)), Number(req.params.id)));
});
router.post("/me/jobs/:id/pickup", requireAuth, async (req, res) => {
    res.json(await pickUpJob(await requireDriver(getUserId(req)), Number(req.params.id)));
});
// POST /drivers/me/jobs/:id/deliver { proof, code }
router.post("/me/jobs/:id/deliver", requireAuth, async (req, res) => {
    res.json(await deliverJob(await requireDriver(getUserId(req)), Number(req.params.id), req.body?.proof, req.body?.code));
});

// GET /drivers/me/earnings
router.get("/me/earnings", requireAuth, async (req, res) => {
    res.json(await earningsOf(await requireDriver(getUserId(req))));
});

// POST /drivers/me/connect: Stripe's sign-up, so MYUKCHEF can pay the driver automatically
router.post("/me/connect", requireAuth, async (req, res) => {
    const driver = await requireDriver(getUserId(req));
    const stripe = await getStripe();
    if (!stripe) throw fail(400, "Automatic payouts aren't available yet. MYUKCHEF will pay you by bank transfer.");
    let accountId = driver.stripeAccountId;
    if (!accountId) {
        const [user] = await db.select({ email: users.email }).from(users).where(eq(users.id, driver.userId)).limit(1);
        try {
            const account = await stripe.client.accounts.create({
                type: "express", country: "GB", email: user?.email, business_type: "individual",
                capabilities: { transfers: { requested: true } }, metadata: { driverId: String(driver.id) },
            });
            accountId = account.id;
        } catch (error) {
            console.error("Stripe Connect account failed:", (error as Error).message);
            throw fail(400, "Stripe payouts aren't set up on MYUKCHEF's side yet. You'll be paid by bank transfer for now.");
        }
        await db.update(drivers).set({ stripeAccountId: accountId, stripePayoutsEnabled: false }).where(eq(drivers.id, driver.id));
    }
    const back = `${SITE_URL()}/driver?tab=earnings`;
    const link = await stripe.client.accountLinks.create({ account: accountId, type: "account_onboarding", refresh_url: `${back}&stripe=retry`, return_url: `${back}&stripe=done` });
    res.json({ url: link.url });
});

// === Chefs ===

// GET /drivers/chef/team: drivers this chef invited
router.get("/chef/team", requireAuth, async (req, res) => {
    const chef = await currentChef(req);
    const rows = await db.select({ id: drivers.id, name: users.name, vehicle: drivers.vehicle, status: drivers.status, phone: drivers.phone, online: drivers.online, vouchedAt: drivers.vouchedAt })
        .from(drivers).innerJoin(users, eq(users.id, drivers.userId)).where(eq(drivers.referredByChefId, chef.id));
    res.json(rows);
});

// GET /drivers/chef/vouch-terms: what a chef agrees to when they add a driver
router.get("/chef/vouch-terms", requireAuth, async (_req, res) => {
    res.json({ version: VOUCH_VERSION, terms: VOUCH_TERMS[VOUCH_VERSION] });
});

const teamDriver = async (req: Request, chefId: number) => {
    const [driver] = await db.select().from(drivers).where(and(eq(drivers.id, Number(req.params.id) || 0), eq(drivers.referredByChefId, chefId))).limit(1);
    if (!driver) throw fail(404, "That driver isn't on your team.");
    return driver;
};

// PUT /drivers/chef/team/:id/vouch { agree: true }: for a driver added before chefs were asked to answer for them
router.put("/chef/team/:id/vouch", requireAuth, async (req, res) => {
    const chef = await currentChef(req);
    if (req.body?.agree !== true) throw fail(400, VOUCH_NEEDED);
    const driver = await teamDriver(req, chef.id);
    if (!driver.vouchedAt) await db.update(drivers).set(await newVouch(chef)).where(eq(drivers.id, driver.id));
    res.json({ ok: true });
});

// DELETE /drivers/chef/team/:id: the chef stops answering for them. Past deliveries keep their record.
router.delete("/chef/team/:id", requireAuth, async (req, res) => {
    const chef = await currentChef(req);
    await endVouch(await teamDriver(req, chef.id), "chef");
    res.json({ ok: true });
});

// POST /drivers/chef/invite { name, email, phone, vehicle, agree }: the chef's own driver, who sets a password from the email
router.post("/chef/invite", requireAuth, applyLimit, async (req, res) => {
    const chef = await currentChef(req);
    const name = clean(req.body?.name, 100);
    const email = normaliseEmail(String(req.body?.email ?? ""));
    const phone = clean(req.body?.phone, 30);
    const vehicle = vehicleOf(req.body?.vehicle) ?? "car";
    if (!name || !email || !phone) throw fail(400, "Add their name, email and phone number.");
    if (!isValidEmail(email)) throw fail(400, "Invalid email format");
    if (!UK_PHONE.test(phone)) throw fail(400, "Please enter a phone number customers can call.");
    if (req.body?.agree !== true) throw fail(400, VOUCH_NEEDED);

    const [existing] = await db.select().from(users).where(eq(users.email, email)).limit(1);
    if (existing) {
        if (existing.role !== "driver") throw fail(400, "That email already has a MYUKCHEF account. Ask them for another email to drive with.");
        const [driver] = await db.select().from(drivers).where(eq(drivers.userId, existing.id)).limit(1);
        // Knowing someone's email isn't enough to add them: the phone number must match, and they're told.
        if (!driver || !samePhone(driver.phone, phone)) throw fail(400, "They already drive with MYUKCHEF, but that isn't the phone number on their account. Check it with them.");
        if (driver.status === "suspended" || driver.status === "rejected") throw fail(400, "MYUKCHEF has stopped this person delivering, so they can't be added. Contact support if you think that's wrong.");
        if (driver.referredByChefId && driver.referredByChefId !== chef.id) throw fail(400, "Another chef already answers for this driver. They can leave that chef's team from their driver account.");
        if (!driver.vouchedAt) {
            await db.update(drivers).set({ referredByChefId: chef.id, ...(await newVouch(chef)) }).where(eq(drivers.id, driver.id));
            await withTemplate("driver.joined_team", { chefName: chef.displayName }, () => notify(driver.userId, `${chef.displayName} added you as their driver`, `${chef.displayName} now vouches for you. If you don't know them, leave their team from your driver account.`, "/driver?tab=profile", "status_update"));
        }
        return res.json({ ok: true, existing: true });
    }
    // A random password nobody knows; the email's link lets them set their own.
    const [{ id }] = await db.insert(users).values({ name, email, password: await bcrypt.hash(crypto.randomBytes(24).toString("hex"), 10), role: "driver", phone }).$returningId();
    await db.insert(drivers).values({ userId: id, phone, vehicle, referredByChefId: chef.id, area: chefArea(chef), ...(await newVouch(chef)) });
    const token = crypto.randomBytes(32).toString("hex");
    await db.insert(passwordResetTokens).values({ userId: id, token: crypto.createHash("sha256").update(token).digest("hex"), expiresAt: new Date(Date.now() + 7 * 86400_000) });
    await sendTemplateEmail("driver.invite", email, { firstName: name.split(/\s+/)[0], chefName: chef.displayName }, {
        button: { label: "Set my password", url: `${SITE_URL()}/driver/reset-password?token=${token}` },
    }).catch((e: unknown) => console.error("Driver invite email failed:", e));
    await withTemplate("admin.driver_applied", { name, area: chef.displayName }, () => notifyAdmins(`${chef.displayName} invited a driver`, `${name} can deliver ${chef.displayName}'s orders now, and ${chef.displayName} has agreed to answer for them. Approve them to take other chefs' jobs too.`, "/admin/drivers"));
    res.status(201).json({ ok: true });
});

// GET /drivers/chef/orders/:orderId: the chef's job for this order, and drivers they could choose
router.get("/chef/orders/:orderId", requireAuth, async (req, res) => {
    const chef = await currentChef(req);
    res.json(await candidatesFor(Number(req.params.orderId), chef.id));
});

// POST /drivers/chef/orders/:orderId/request { driverId? }: ask nearby drivers, or give it to one
router.post("/chef/orders/:orderId/request", requireAuth, async (req, res) => {
    const chef = await currentChef(req);
    const job = await requestDelivery(Number(req.params.orderId), chef.id, { driverId: req.body?.driverId ? Number(req.body.driverId) : null, by: "chef", userId: getUserId(req) });
    res.json(await jobSummary(job));
});

router.post("/chef/orders/:orderId/cancel", requireAuth, async (req, res) => {
    const chef = await currentChef(req);
    await cancelDelivery(Number(req.params.orderId), chef.id, undefined, { role: "chef", userId: getUserId(req) });
    res.json({ ok: true });
});

// GET /drivers/chef/orders/:orderId/map: the chef's own delivery as it happens, and the way it has come
router.get("/chef/orders/:orderId/map", requireAuth, async (req, res) => {
    const chef = await currentChef(req);
    const orderId = Number(req.params.orderId);
    const [live] = await liveDeliveries({ orderId, chefId: chef.id });
    // Nothing once it's handed over: the chef no longer needs to know where the customer lives.
    res.json(live ? { ...live, route: await routeOf(orderId, chef.id) } : null);
});

// === Admins: choosing a driver from the Orders page ===

// GET /drivers/admin/orders/:orderId: each chef's part, its job and the drivers who could take it
router.get("/admin/orders/:orderId", requireAdmin, async (req, res) => {
    const orderId = Number(req.params.orderId);
    const [order] = await db.select().from(orders).where(eq(orders.id, orderId)).limit(1);
    if (!order) throw fail(404, "Order not found");
    const pickup = (order.deliveryAddress as { method?: string } | null)?.method === "pickup";
    const parts = await progressForOrder(order);
    res.json({
        pickup,
        parts: await Promise.all(parts.map(async (p) => ({ chefId: p.chefId, chefName: p.chefName, status: p.status, ...(await candidatesFor(orderId, p.chefId)) }))),
    });
});

// GET /drivers/admin/orders/:orderId/candidates/:chefId: drivers who could take one chef's part
router.get("/admin/orders/:orderId/candidates/:chefId", requireAdmin, async (req, res) => {
    res.json(await candidatesFor(Number(req.params.orderId), Number(req.params.chefId)));
});

router.post("/admin/orders/:orderId/request", requireAdmin, async (req, res) => {
    const job = await requestDelivery(Number(req.params.orderId), Number(req.body?.chefId), { driverId: req.body?.driverId ? Number(req.body.driverId) : null, by: "admin", userId: getUserId(req) });
    res.json(await jobSummary(job));
});

router.post("/admin/orders/:orderId/cancel", requireAdmin, async (req, res) => {
    await cancelDelivery(Number(req.params.orderId), Number(req.body?.chefId), "MYUKCHEF has changed who is delivering it.", { role: "admin", userId: getUserId(req) });
    res.json({ ok: true });
});

// === Admins: drivers and their pay ===

// GET /drivers/admin: every driver, jobs to watch and payouts waiting
router.get("/admin", requireAdmin, async (_req, res) => {
    res.json({ drivers: await allDrivers(), jobs: await jobsForAdmin(), rules: await getDriverPay() });
});

// GET /drivers/admin/live: every delivery on the road, for the map
router.get("/admin/live", requireAdmin, async (_req, res) => {
    res.json(await liveDeliveries());
});

// GET /drivers/admin/records?q=&held=1&page=: the lasting record of deliveries, for complaints and claims
router.get("/admin/records", requireAdmin, async (req, res) => {
    res.json(await searchRecords({ q: clean(req.query.q, 100), heldOnly: req.query.held === "1", page: Math.max(1, Math.floor(Number(req.query.page)) || 1) }));
});
router.get("/admin/records/:orderId", requireAdmin, async (req, res) => {
    res.json(await deliveryRecord(Number(req.params.orderId) || 0));
});
// PUT { reason }: keep it for a dispute, so nothing on it is deleted. DELETE: let it go when that's over.
router.put("/admin/records/:orderId/hold", requireAdmin, async (req, res) => {
    await holdRecord(Number(req.params.orderId) || 0, req.body?.reason, getUserId(req)!);
    res.json({ ok: true });
});
router.delete("/admin/records/:orderId/hold", requireAdmin, async (req, res) => {
    await releaseRecord(Number(req.params.orderId) || 0, getUserId(req)!);
    res.json({ ok: true });
});

router.put("/admin/rules", requireAdmin, async (req, res) => {
    res.json(await setDriverPay(req.body ?? {}));
});

// PUT /drivers/admin/:id/status { status, note }
router.put("/admin/:id/status", requireAdmin, async (req, res) => {
    res.json(await setDriverStatus(Number(req.params.id), req.body?.status, req.body?.note, getUserId(req)));
});

// POST /drivers/admin/jobs/:id/pay: recorded after paying the driver by bank transfer
router.post("/admin/jobs/:id/pay", requireAdmin, async (req, res) => {
    await markDriverPayoutsDue();
    res.json(await markDriverJobPaid(Number(req.params.id), { method: "bank" }));
});

router.post("/admin/jobs/:id/retry", requireAdmin, async (req, res) => {
    await markDriverPayoutsDue();
    res.json(await payDriverJob(Number(req.params.id)));
});

export const driversRouter = router;
