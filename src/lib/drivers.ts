import { and, desc, eq, gt, inArray, isNotNull, isNull, notInArray, or, sql } from "drizzle-orm";
import { db } from "../db";
import { chefs, deliveries, drivers, orderChefProgress, orders, siteSettings, users } from "../db/schema";
import { withTemplate } from "./templates";
import { notify, notifyAdmins, notifyChef } from "./notify";
import { blurCoordinate, chefArea, milesBetween, publicArea } from "./geo";

import { getStripe } from "./integrations";
import { redactContactDetails } from "./contactGuard";
import { codeStatusForChef } from "./deliveryCode";
import { moveChefStage, progressForOrder } from "./orderProgress";
import { vouchLine, vouchOf } from "./driverVouch";
import { logDelivery, recordPoint } from "./deliveryRecords";

/**
 * Drivers and their jobs. A chef (or an admin) asks nearby drivers to take their part of an order, or
 * picks one. The driver collects it from the kitchen, shares their location on the way, hands it over
 * with a photo (and the customer's code when needed), and is paid the job's fee once the customer
 * confirms, through Stripe where they've connected it, or by bank transfer.
 */

type Driver = typeof drivers.$inferSelect;
type Delivery = typeof deliveries.$inferSelect;
const fail = (status: number, message: string) => Object.assign(new Error(message), { status });
const round = (n: number) => Math.round(n * 100) / 100;
const affected = (result: unknown) => (result as { affectedRows?: number }).affectedRows ?? 0;

export const VEHICLES = ["bike", "scooter", "car", "van", "foot"] as const;
export const DRIVER_STATUSES = ["pending", "approved", "suspended", "rejected"] as const;
export const JOB_RADIUS = { min: 1, max: 30 };
/** A driver's position counts as current for this long; after that they drop out of "nearby". */
const LOCATION_FRESH_MS = 15 * 60 * 1000;
const ACTIVE = ["assigned", "picked_up"];

// === Rules ===

export const DRIVER_PAY_DEFAULTS = { minimumFee: 3.5 };

/** What a driver is paid at least for one job, set by the admin. The rest of a job's fee is the customer's delivery fee. */
export async function getDriverPay() {
    const [row] = await db.select().from(siteSettings).where(eq(siteSettings.key, "driver_pay")).limit(1);
    const value = Number((row?.value as { minimumFee?: unknown } | undefined)?.minimumFee ?? DRIVER_PAY_DEFAULTS.minimumFee);
    return { minimumFee: Number.isFinite(value) ? Math.min(Math.max(value, 0), 50) : DRIVER_PAY_DEFAULTS.minimumFee };
}

export async function setDriverPay(body: { minimumFee?: unknown }) {
    const minimumFee = Number(body.minimumFee);
    if (!Number.isFinite(minimumFee) || minimumFee < 0 || minimumFee > 50) throw fail(400, "The minimum fee must be between £0 and £50.");
    const value = { minimumFee: round(minimumFee) };
    const [existing] = await db.select({ id: siteSettings.id }).from(siteSettings).where(eq(siteSettings.key, "driver_pay")).limit(1);
    if (existing) await db.update(siteSettings).set({ value, updatedAt: new Date() }).where(eq(siteSettings.id, existing.id));
    else await db.insert(siteSettings).values({ key: "driver_pay", value });
    return value;
}

/**
 * Whether a driver may take this chef's jobs. Approved drivers can take anyone's; a driver a chef
 * answers for can deliver for that chef while they wait for approval.
 */
export const canDeliverFor = (driver: Pick<Driver, "status" | "referredByChefId" | "vouchedAt">, chefId: number) =>
    driver.status === "approved" || (driver.status === "pending" && driver.referredByChefId === chefId && !!driver.vouchedAt);

export async function driverForUser(userId: number) {
    const [driver] = await db.select().from(drivers).where(eq(drivers.userId, userId)).limit(1);
    return driver ?? null;
}

export async function requireDriver(userId: number) {
    const driver = await driverForUser(userId);
    if (!driver) throw fail(403, "Driver account required");
    if (driver.status === "suspended") throw fail(403, `Your driver account is paused.${driver.statusNote ? ` ${driver.statusNote}` : ""} Contact MYUKCHEF to sort it out.`);
    if (driver.status === "rejected") throw fail(403, "Your driver application wasn't accepted.");
    return driver;
}

const firstName = (name: string | null | undefined) => (name ?? "").trim().split(/\s+/)[0] || "Your driver";
const locationFresh = (d: Pick<Driver, "lat" | "lng" | "locationUpdatedAt">) =>
    d.lat !== null && d.lng !== null && !!d.locationUpdatedAt && Date.now() - new Date(d.locationUpdatedAt).getTime() < LOCATION_FRESH_MS;
const point = (lat: number | null, lng: number | null) => (lat !== null && lng !== null ? { lat, lng } : null);
const miles = (a: { lat: number; lng: number } | null, b: { lat: number; lng: number } | null) =>
    a && b ? Math.round(milesBetween(a, b) * 10) / 10 : null;

// === Asking for a driver ===

/** The job's fee: this chef's share of the customer's delivery fee, and never less than the minimum. */
async function feeFor(order: typeof orders.$inferSelect, parts: number) {
    const deliveryFee = order.charges?.deliveryFee ?? 0;
    const share = parts > 0 ? deliveryFee / parts : deliveryFee;
    return round(Math.max(share, (await getDriverPay()).minimumFee));
}

async function deliverablePart(orderId: number, chefId: number) {
    const [order] = await db.select().from(orders).where(eq(orders.id, orderId)).limit(1);
    if (!order) throw fail(404, "Order not found");
    if (order.status === "cancelled") throw fail(400, "This order was cancelled.");
    if (order.status === "awaiting_payment") throw fail(400, "This order hasn't been paid yet.");
    if ((order.deliveryAddress as { method?: string } | null)?.method === "pickup") throw fail(400, "The customer is collecting this order, so it doesn't need a driver.");
    const progress = await progressForOrder(order);
    const part = progress.find((p) => p.chefId === chefId);
    if (!part) throw fail(404, "This order has none of that chef's dishes.");
    if (part.status === "delivery" || part.status === "completed") throw fail(400, "This part of the order has already left the kitchen.");
    return { order, parts: progress.length };
}

export async function deliveryFor(orderId: number, chefId: number) {
    const [row] = await db.select().from(deliveries).where(and(eq(deliveries.orderId, orderId), eq(deliveries.chefId, chefId))).limit(1);
    return row ?? null;
}

/**
 * Asks for a driver for one chef's part of an order: either open to every eligible driver near the
 * kitchen, or given straight to the driver chosen. Asking again replaces an earlier open request.
 */
export async function requestDelivery(orderId: number, chefId: number, opts: { driverId?: number | null; by: "chef" | "admin"; userId?: number | null }) {
    const { order, parts } = await deliverablePart(orderId, chefId);
    const existing = await deliveryFor(orderId, chefId);
    if (existing && ACTIVE.includes(existing.status)) throw fail(400, "A driver already has this job. Cancel it first to choose someone else.");
    if (existing?.status === "delivered") throw fail(400, "This part of the order was already delivered.");

    const [chef] = await db.select().from(chefs).where(eq(chefs.id, chefId)).limit(1);
    if (!chef) throw fail(404, "Chef not found");
    let driver: Driver | null = null;
    if (opts.driverId) {
        [driver] = await db.select().from(drivers).where(eq(drivers.id, Number(opts.driverId))).limit(1);
        if (!driver) throw fail(404, "Driver not found");
        if (!canDeliverFor(driver, chefId)) throw fail(400, "That driver can't take this job yet. They need MYUKCHEF's approval first.");
    }

    const fee = await feeFor(order, parts);
    const values = {
        driverId: driver?.id ?? null,
        status: driver ? "assigned" : "requested",
        requestedBy: opts.by,
        fee,
        assignedAt: driver ? new Date() : null,
        pickedUpAt: null,
        deliveredAt: null,
        cancelledAt: null,
        payoutStatus: "pending",
        payoutError: null,
        vouch: driver ? await vouchOf(driver) : null,
    };
    if (existing) await db.update(deliveries).set(values).where(eq(deliveries.id, existing.id));
    else await db.insert(deliveries).values({ orderId, chefId, ...values });
    const job = (await deliveryFor(orderId, chefId))!;
    await logDelivery({ orderId, chefId, type: driver ? "assigned" : "requested", by: opts.by, userId: opts.userId, driverId: driver?.id, detail: vouchLine(values.vouch) });

    const kitchen = point(chef.latitude, chef.longitude);
    if (driver) {
        await withTemplate("driver.job_assigned", { orderId, chefName: chef.displayName, fee: fee.toFixed(2) }, () => notify(
            driver!.userId, `New job: order #${orderId}`, `${chef.displayName} has given you order #${orderId} to deliver, for £${fee.toFixed(2)}. Open it to see where to collect it.`, "/driver", "status_update",
        ));
    } else {
        // Every eligible driver online near the kitchen hears about it.
        for (const near of await driversNear(kitchen, chefId, { onlineOnly: true })) {
            await withTemplate("driver.job_nearby", { orderId, area: chefArea(chef) ?? "nearby", fee: fee.toFixed(2), miles: near.milesAway ?? "" }, () => notify(
                near.userId, `Job nearby: £${fee.toFixed(2)}`, `A delivery from ${chefArea(chef) ?? "a kitchen near you"} is ready to take. First to accept gets it.`, "/driver", "status_update",
            )).catch((e) => console.error("Driver notice failed:", e));
        }
    }
    return job;
}

/** A chef or admin takes a job back before it's collected. The driver, if any, is told. */
export async function cancelDelivery(orderId: number, chefId: number, reason = "The chef no longer needs a driver for it.", by: { role: "chef" | "admin"; userId?: number | null } = { role: "chef" }) {
    const job = await deliveryFor(orderId, chefId);
    if (!job || job.status === "cancelled") return job;
    if (job.status === "picked_up") throw fail(400, "The driver has already collected this order.");
    if (job.status === "delivered") throw fail(400, "This order was already delivered.");
    await db.update(deliveries).set({ status: "cancelled", cancelledAt: new Date(), payoutStatus: "void" }).where(eq(deliveries.id, job.id));
    await logDelivery({ orderId, chefId, type: "driver_cancelled", by: by.role, userId: by.userId, driverId: job.driverId, detail: reason });
    if (job.driverId) {
        const [driver] = await db.select({ userId: drivers.userId }).from(drivers).where(eq(drivers.id, job.driverId)).limit(1);
        if (driver) await withTemplate("driver.job_cancelled", { orderId, reason }, () => notify(driver.userId, `Order #${orderId} cancelled`, `You don't need to collect order #${orderId}. ${reason}`, "/driver", "status_update"));
    }
    return (await deliveryFor(orderId, chefId))!;
}

/** The chef delivers it themselves: an open request is withdrawn, but a driver's job stays theirs. */
export async function chefTakesOver(orderId: number, chefId: number) {
    const job = await deliveryFor(orderId, chefId);
    if (!job) return;
    if (ACTIVE.includes(job.status)) throw fail(400, "A driver has this job. Cancel the driver first if you're taking it yourself.");
    if (job.status === "requested") await cancelDelivery(orderId, chefId, "The chef is delivering it themselves.");
}

/** When an order is cancelled, its jobs are too, and drivers on them are told. */
export async function cancelDeliveriesForOrder(orderId: number) {
    const jobs = await db.select().from(deliveries).where(and(eq(deliveries.orderId, orderId), inArray(deliveries.status, ["requested", "assigned", "picked_up"])));
    for (const job of jobs) {
        await db.update(deliveries).set({ status: "cancelled", cancelledAt: new Date(), payoutStatus: job.status === "picked_up" ? "due" : "void" }).where(eq(deliveries.id, job.id));
        await logDelivery({ orderId, chefId: job.chefId, type: "order_cancelled", by: "system", driverId: job.driverId, detail: job.status === "picked_up" ? "The food had already been collected." : null });
        if (job.driverId) {
            const [driver] = await db.select({ userId: drivers.userId }).from(drivers).where(eq(drivers.id, job.driverId)).limit(1);
            const note = job.status === "picked_up" ? " You'll still be paid for this job. Please take the food back to the kitchen." : "";
            if (driver) await withTemplate("driver.job_cancelled", { orderId, reason: `The order was cancelled.${note}` }, () => notify(driver.userId, `Order #${orderId} cancelled`, `You don't need to deliver order #${orderId}. The order was cancelled.${note}`, "/driver", "status_update"));
        }
    }
}

// === Finding drivers ===

/**
 * Drivers who can deliver for this chef, nearest first: online ones close enough to the kitchen, and
 * the chef's own invited drivers whether online or not.
 */
export async function driversNear(kitchen: { lat: number; lng: number } | null, chefId: number, { onlineOnly = false } = {}) {
    const rows = await db.select({ driver: drivers, name: users.name, chefName: chefs.displayName }).from(drivers).innerJoin(users, eq(users.id, drivers.userId))
        .leftJoin(chefs, eq(chefs.id, drivers.referredByChefId))
        .where(or(eq(drivers.status, "approved"), and(eq(drivers.status, "pending"), eq(drivers.referredByChefId, chefId), isNotNull(drivers.vouchedAt))))
        .limit(500);
    return rows
        .map(({ driver, name, chefName }) => {
            const live = driver.online && locationFresh(driver);
            const milesAway = live ? miles(point(driver.lat, driver.lng), kitchen) : null;
            return {
                id: driver.id,
                userId: driver.userId,
                name,
                vehicle: driver.vehicle,
                online: live,
                milesAway,
                radiusMiles: driver.radiusMiles,
                mine: driver.referredByChefId === chefId,
                vouchedBy: driver.vouchedAt ? chefName : null,
                approved: driver.status === "approved",
            };
        })
        .filter((d) => (d.online && (d.milesAway === null || d.milesAway <= d.radiusMiles)) || (!onlineOnly && d.mine))
        // The chef's own trusted drivers who are online, then everyone else online, then their own who are offline.
        .sort((a, b) => turn(a) - turn(b) || (a.milesAway ?? 999) - (b.milesAway ?? 999) || Number(!!b.vouchedBy) - Number(!!a.vouchedBy))
        .slice(0, 30);
}

const turn = (d: { online: boolean; mine: boolean }) => (d.online ? (d.mine ? 0 : 1) : 2);

/** For a chef or admin choosing a driver for one part of an order. */
export async function candidatesFor(orderId: number, chefId: number) {
    const [chef] = await db.select().from(chefs).where(eq(chefs.id, chefId)).limit(1);
    if (!chef) throw fail(404, "Chef not found");
    const list = await driversNear(point(chef.latitude, chef.longitude), chefId);
    return { drivers: list.map(({ userId: _u, ...d }) => d), job: await jobSummary(await deliveryFor(orderId, chefId)) };
}

/** What a chef or admin sees about a job: its state and who has it. */
export async function jobSummary(job: Delivery | null) {
    if (!job || job.status === "cancelled") return null;
    let driver: { id: number; name: string; vehicle: string; phone: string | null } | null = null;
    if (job.driverId) {
        const [row] = await db.select({ id: drivers.id, name: users.name, vehicle: drivers.vehicle, phone: drivers.phone }).from(drivers).innerJoin(users, eq(users.id, drivers.userId)).where(eq(drivers.id, job.driverId)).limit(1);
        if (row) driver = { ...row, phone: ACTIVE.includes(job.status) ? row.phone : null };
    }
    return { id: job.id, status: job.status, fee: job.fee, requestedBy: job.requestedBy, driver, assignedAt: job.assignedAt, pickedUpAt: job.pickedUpAt, deliveredAt: job.deliveredAt, payoutStatus: job.payoutStatus, vouchedBy: job.driverId ? job.vouch?.chefName ?? null : null };
}

/** Jobs for these orders and this chef, for the chef's order list. */
export async function jobsForChef(orderIds: number[], chefId: number) {
    if (orderIds.length === 0) return new Map<number, Awaited<ReturnType<typeof jobSummary>>>();
    const rows = await db.select().from(deliveries).where(and(inArray(deliveries.orderId, orderIds), eq(deliveries.chefId, chefId)));
    const map = new Map<number, Awaited<ReturnType<typeof jobSummary>>>();
    for (const row of rows) map.set(row.orderId, await jobSummary(row));
    return map;
}

// === The driver's side ===

/** Open jobs near the driver. Only the kitchen's area and the drop-off district show until they accept. */
export async function jobsNearDriver(driver: Driver) {
    if (!driver.online) return { online: false, jobs: [] };
    const here = locationFresh(driver) ? point(driver.lat, driver.lng) : null;
    const rows = await db.select({ job: deliveries, order: orders, chef: chefs }).from(deliveries)
        .innerJoin(orders, eq(orders.id, deliveries.orderId))
        .innerJoin(chefs, eq(chefs.id, deliveries.chefId))
        .where(and(eq(deliveries.status, "requested"), notInArray(orders.status, ["cancelled", "awaiting_payment", "completed"])))
        .orderBy(desc(deliveries.createdAt))
        .limit(200);
    const jobs = rows
        .filter(({ job }) => canDeliverFor(driver, job.chefId))
        .map(({ job, order, chef }) => {
            const kitchen = point(chef.latitude, chef.longitude);
            const dropoff = point(order.deliveryLat, order.deliveryLng);
            const address = (order.deliveryAddress ?? {}) as { postcode?: string };
            return {
                id: job.id,
                orderId: order.id,
                fee: job.fee,
                chefName: chef.displayName,
                pickupArea: chefArea(chef),
                dropoffArea: publicArea(address.postcode ?? null),
                milesToKitchen: miles(here, kitchen),
                tripMiles: miles(kitchen, dropoff),
                scheduledFor: order.scheduledFor,
                createdAt: job.createdAt,
                mine: driver.referredByChefId === job.chefId,
            };
        })
        .filter((j) => j.mine || j.milesToKitchen === null || j.milesToKitchen <= driver.radiusMiles)
        .sort((a, b) => (a.milesToKitchen ?? 999) - (b.milesToKitchen ?? 999));
    return { online: true, located: !!here, jobs };
}

/** A driver's jobs in full: where to collect, who it's for and how to reach them while it's theirs. */
export async function jobsOfDriver(driver: Driver) {
    const rows = await db.select({ job: deliveries, order: orders, chef: chefs }).from(deliveries)
        .innerJoin(orders, eq(orders.id, deliveries.orderId))
        .innerJoin(chefs, eq(chefs.id, deliveries.chefId))
        .where(eq(deliveries.driverId, driver.id))
        .orderBy(desc(deliveries.createdAt))
        .limit(100);
    const progress = rows.length ? await db.select().from(orderChefProgress).where(inArray(orderChefProgress.orderId, rows.map((r) => r.order.id))) : [];
    return rows.map(({ job, order, chef }) => {
        const active = ACTIVE.includes(job.status);
        const address = (order.deliveryAddress ?? {}) as { firstName?: string; line1?: string; line2?: string; city?: string; postcode?: string; phone?: string; notes?: string };
        const part = progress.find((p) => p.orderId === order.id && p.chefId === job.chefId);
        return {
            id: job.id,
            orderId: order.id,
            status: job.status,
            fee: job.fee,
            payoutStatus: job.payoutStatus,
            paidAt: job.paidAt,
            assignedAt: job.assignedAt,
            pickedUpAt: job.pickedUpAt,
            deliveredAt: job.deliveredAt,
            scheduledFor: order.scheduledFor,
            chef: {
                name: chef.displayName,
                // Exact pickup point and phone only while the job is theirs.
                address: active ? chef.location : chefArea(chef),
                phone: active ? chef.phone : null,
                lat: active ? chef.latitude : blurCoordinate(chef.latitude),
                lng: active ? chef.longitude : blurCoordinate(chef.longitude),
            },
            customer: active ? {
                name: address.firstName ?? "Customer",
                address: [address.line1, address.line2, address.city, address.postcode].filter(Boolean).join(", "),
                phone: address.phone ?? null,
                notes: redactContactDetails(address.notes ?? null),
                lat: order.deliveryLat,
                lng: order.deliveryLng,
            } : { name: address.firstName ?? "Customer", address: publicArea(address.postcode ?? null), phone: null, notes: null, lat: null, lng: null },
            ...(active ? codeStatusForChef(order, part) : { codeRequired: false, codeLocked: false }),
            customerConfirmed: !!part?.customerConfirmedAt,
        };
    });
}

/** The first eligible driver to accept an open job gets it. */
export async function acceptJob(driver: Driver, jobId: number) {
    const [job] = await db.select().from(deliveries).where(eq(deliveries.id, jobId)).limit(1);
    if (!job || job.status !== "requested") throw fail(409, "Someone else took this job, or it was cancelled.");
    if (!canDeliverFor(driver, job.chefId)) throw fail(403, "You can take jobs from other chefs once MYUKCHEF approves you.");
    const [order] = await db.select({ status: orders.status }).from(orders).where(eq(orders.id, job.orderId)).limit(1);
    if (!order || order.status === "cancelled") throw fail(409, "This order was cancelled.");
    const vouch = await vouchOf(driver);
    const [result] = await db.update(deliveries).set({ status: "assigned", driverId: driver.id, assignedAt: new Date(), vouch })
        .where(and(eq(deliveries.id, jobId), eq(deliveries.status, "requested"), isNull(deliveries.driverId)));
    if (!affected(result)) throw fail(409, "Someone else took this job just now.");
    await logDelivery({ orderId: job.orderId, chefId: job.chefId, type: "accepted", by: "driver", userId: driver.userId, driverId: driver.id, detail: vouchLine(vouch) });
    const [name] = await db.select({ name: users.name }).from(users).where(eq(users.id, driver.userId)).limit(1);
    await withTemplate("chef.driver_accepted", { orderId: job.orderId, driverName: firstName(name?.name) }, () => notifyChef(
        job.chefId, `${firstName(name?.name)} is collecting order #${job.orderId}`, `${firstName(name?.name)} accepted the delivery and is on their way to your kitchen.`, "/chef/dashboard?tab=orders", "status_update",
    ));
    return (await db.select().from(deliveries).where(eq(deliveries.id, jobId)).limit(1))[0]!;
}

/** A driver turns down a job they were given; it goes back to the chef to choose again. */
export async function declineJob(driver: Driver, jobId: number) {
    const [job] = await db.select().from(deliveries).where(and(eq(deliveries.id, jobId), eq(deliveries.driverId, driver.id))).limit(1);
    if (!job) throw fail(404, "Job not found");
    if (job.status !== "assigned") throw fail(400, job.status === "picked_up" ? "You've collected this order, so please deliver it, or contact MYUKCHEF." : "This job isn't yours to turn down.");
    await db.update(deliveries).set({ status: "requested", driverId: null, assignedAt: null }).where(eq(deliveries.id, job.id));
    await logDelivery({ orderId: job.orderId, chefId: job.chefId, type: "declined", by: "driver", userId: driver.userId, driverId: driver.id });
    const [name] = await db.select({ name: users.name }).from(users).where(eq(users.id, driver.userId)).limit(1);
    await withTemplate("chef.driver_declined", { orderId: job.orderId, driverName: firstName(name?.name) }, () => notifyChef(
        job.chefId, `${firstName(name?.name)} can't take order #${job.orderId}`, "The job is open to other drivers nearby again. You can also choose someone else.", "/chef/dashboard?tab=orders", "status_update",
    ));
    return { ok: true };
}

async function ownActiveJob(driver: Driver, jobId: number, status: string) {
    const [job] = await db.select().from(deliveries).where(and(eq(deliveries.id, jobId), eq(deliveries.driverId, driver.id))).limit(1);
    if (!job) throw fail(404, "Job not found");
    if (job.status !== status) throw fail(400, job.status === "cancelled" ? "This job was cancelled." : status === "assigned" ? "You've already collected this order." : "Collect the order from the kitchen first.");
    return job;
}

/** The driver has the food: the chef's part goes out for delivery and the customer is told. */
export async function pickUpJob(driver: Driver, jobId: number) {
    const job = await ownActiveJob(driver, jobId, "assigned");
    const part = (await progressForOrder({ id: job.orderId, status: "received" })).find((p) => p.chefId === job.chefId);
    // The chef may not have pressed "Start cooking"; collecting moves it on through both steps.
    if (part?.status === "received") await moveChefStage(job.orderId, job.chefId, "preparing");
    if (part?.status !== "delivery") await moveChefStage(job.orderId, job.chefId, "delivery");
    await db.update(deliveries).set({ status: "picked_up", pickedUpAt: new Date() }).where(eq(deliveries.id, job.id));
    const here = locationFresh(driver) ? point(driver.lat, driver.lng) : null;
    await logDelivery({ orderId: job.orderId, chefId: job.chefId, type: "collected", by: "driver", userId: driver.userId, driverId: driver.id, at: here });
    if (here) await recordPoint(job.orderId, job.chefId, driver.id, here.lat, here.lng);
    return { ok: true };
}

/** Handed over: needs a photo, and the customer's code when the order has one. */
export async function deliverJob(driver: Driver, jobId: number, proof: unknown, code: unknown) {
    const job = await ownActiveJob(driver, jobId, "picked_up");
    const who = { by: "driver" as const, userId: driver.userId, driverId: driver.id, at: locationFresh(driver) ? point(driver.lat, driver.lng) : null };
    await moveChefStage(job.orderId, job.chefId, "completed", proof, code, who);
    await db.update(deliveries).set({ status: "delivered", deliveredAt: new Date() }).where(eq(deliveries.id, job.id));
    await logDelivery({ orderId: job.orderId, chefId: job.chefId, type: "delivered", ...who });
    await db.update(orders).set({ courierLat: null, courierLng: null, courierUpdatedAt: null }).where(eq(orders.id, job.orderId));
    await withTemplate("chef.driver_delivered", { orderId: job.orderId }, () => notifyChef(
        job.chefId, `Order #${job.orderId} delivered`, "Your driver handed the order over. We've asked the customer to confirm.", "/chef/dashboard?tab=orders", "status_update",
    ));
    return { ok: true };
}

/**
 * The driver's phone reports where they are. While online it finds them nearby jobs; while they carry
 * an order, the customer sees them moving on their tracking map.
 */
export async function updateDriverLocation(driver: Driver, lat: number, lng: number) {
    await db.update(drivers).set({ lat, lng, locationUpdatedAt: new Date() }).where(eq(drivers.id, driver.id));
    const carrying = await db.select({ orderId: deliveries.orderId, chefId: deliveries.chefId }).from(deliveries).where(and(eq(deliveries.driverId, driver.id), eq(deliveries.status, "picked_up")));
    if (carrying.length) {
        await db.update(orders).set({ courierLat: lat, courierLng: lng, courierUpdatedAt: new Date() })
            .where(and(inArray(orders.id, carrying.map((c) => c.orderId)), notInArray(orders.status, ["completed", "cancelled"])));
    }
    // The route is kept only while they carry someone's food.
    for (const c of carrying) await recordPoint(c.orderId, c.chefId, driver.id, lat, lng);
    return { ok: true, carrying: carrying.length };
}

/** Going offline forgets where they were. */
export async function setOnline(driver: Driver, online: boolean) {
    if (online && driver.status !== "approved" && !driver.referredByChefId) throw fail(403, "You can go online once MYUKCHEF approves your application.");
    await db.update(drivers).set(online ? { online: true } : { online: false, lat: null, lng: null, locationUpdatedAt: null }).where(eq(drivers.id, driver.id));
    return { online };
}

/** For the customer's tracking page: who is bringing their food. First name and vehicle only. */
export async function driverForTracking(orderId: number) {
    const [row] = await db.select({ name: users.name, vehicle: drivers.vehicle, status: deliveries.status })
        .from(deliveries).innerJoin(drivers, eq(drivers.id, deliveries.driverId)).innerJoin(users, eq(users.id, drivers.userId))
        .where(and(eq(deliveries.orderId, orderId), inArray(deliveries.status, ACTIVE)))
        .orderBy(desc(deliveries.assignedAt)).limit(1);
    return row ? { name: firstName(row.name), vehicle: row.vehicle, collected: row.status === "picked_up" } : null;
}

// === Paying drivers ===

/** Jobs become payable when the customer confirms (or is taken to have). Cancelled orders are not paid, unless the food was collected. */
export async function markDriverPayoutsDue() {
    await db.execute(sql`
        update deliveries d
        join order_chef_progress p on p.order_id = d.order_id and p.chef_id = d.chef_id
        set d.payout_status = 'due'
        where d.status = 'delivered' and d.payout_status = 'pending' and p.customer_confirmed_at is not null and p.customer_issue is null`);
}

/** Pays one job through Stripe Connect, or leaves it due for a bank transfer. */
export async function payDriverJob(jobId: number, { quiet = false } = {}) {
    const [claim] = await db.update(deliveries).set({ payoutStatus: "processing" }).where(and(eq(deliveries.id, jobId), eq(deliveries.payoutStatus, "due")));
    const [job] = await db.select().from(deliveries).where(eq(deliveries.id, jobId)).limit(1);
    if (!job) throw fail(404, "Job not found");
    if (!affected(claim)) return job;
    const [driver] = job.driverId ? await db.select().from(drivers).where(eq(drivers.id, job.driverId)).limit(1) : [];
    const waitForBank = async (reason: string) => {
        await db.update(deliveries).set({ payoutStatus: "due", payoutError: reason }).where(eq(deliveries.id, job.id));
        if (!quiet) await withTemplate("admin.pay_driver_by_bank", { orderId: job.orderId, amount: job.fee.toFixed(2), reason }, () => notifyAdmins(`Pay a driver by bank transfer`, `Order #${job.orderId}, £${job.fee.toFixed(2)}: ${reason}`, "/admin/drivers"));
        return (await db.select().from(deliveries).where(eq(deliveries.id, job.id)).limit(1))[0]!;
    };
    if (!driver) return waitForBank("The driver's account no longer exists.");
    const stripe = await getStripe();
    if (!stripe) return waitForBank("Card payments (Stripe) aren't switched on, so this needs paying by bank transfer.");
    if (!driver.stripeAccountId || !driver.stripePayoutsEnabled) return waitForBank("The driver hasn't finished connecting a Stripe account for payouts.");
    try {
        const transfer = await stripe.client.transfers.create({
            amount: Math.round(job.fee * 100),
            currency: "gbp",
            destination: driver.stripeAccountId,
            description: `Delivery of order #${job.orderId}`,
            metadata: { deliveryId: String(job.id), driverId: String(driver.id) },
            transfer_group: `order-${job.orderId}`,
        }, { idempotencyKey: `delivery-${job.id}` });
        return markDriverJobPaid(job.id, { method: "stripe", transferId: transfer.id, fromStatus: "processing" });
    } catch (error) {
        const message = (error as { message?: string }).message ?? "unknown error";
        console.error(`Driver payout for delivery ${job.id} failed:`, message);
        return waitForBank(`Stripe couldn't send the payout (${message}).`);
    }
}

export async function markDriverJobPaid(jobId: number, opts: { method: "stripe" | "bank"; transferId?: string; fromStatus?: string }) {
    const [result] = await db.update(deliveries)
        .set({ payoutStatus: "paid", paidAt: new Date(), payMethod: opts.method, stripeTransferId: opts.transferId ?? null, payoutError: null })
        .where(and(eq(deliveries.id, jobId), eq(deliveries.payoutStatus, opts.fromStatus ?? "due")));
    const [job] = await db.select().from(deliveries).where(eq(deliveries.id, jobId)).limit(1);
    if (!job) throw fail(404, "Job not found");
    if (!affected(result)) {
        if (job.payoutStatus === "paid") return job;
        throw fail(400, job.payoutStatus === "pending" ? "The customer hasn't confirmed this delivery yet." : `This job's payout is ${job.payoutStatus}.`);
    }
    const [driver] = job.driverId ? await db.select({ userId: drivers.userId }).from(drivers).where(eq(drivers.id, job.driverId)).limit(1) : [];
    const how = opts.method === "stripe" ? "to your Stripe account" : "by bank transfer";
    if (driver) await withTemplate("driver.paid", { amount: job.fee.toFixed(2), orderId: job.orderId, method: how }, () => notify(driver.userId, `You've been paid £${job.fee.toFixed(2)}`, `MYUKCHEF has paid you for delivering order #${job.orderId} ${how}. Your receipt is ready.`, "/driver?tab=earnings", "status_update"));
    return (await db.select().from(deliveries).where(eq(deliveries.id, jobId)).limit(1))[0]!;
}

/** Runs with the payout job: marks confirmed jobs due and pays drivers who can be paid through Stripe. */
export async function payDrivers() {
    await markDriverPayoutsDue();
    if (!(await getStripe())) return;
    const ready = await db.select({ id: deliveries.id }).from(deliveries).innerJoin(drivers, eq(drivers.id, deliveries.driverId))
        .where(and(eq(deliveries.payoutStatus, "due"), eq(drivers.stripePayoutsEnabled, true))).limit(200);
    for (const row of ready) await payDriverJob(row.id, { quiet: true }).catch((e) => console.error(`Paying delivery ${row.id} failed:`, e));
}

/** A driver's earnings: totals and each paid or due job. */
export async function earningsOf(driver: Driver) {
    const rows = await db.select({ job: deliveries, issue: orderChefProgress.customerIssue }).from(deliveries)
        .leftJoin(orderChefProgress, and(eq(orderChefProgress.orderId, deliveries.orderId), eq(orderChefProgress.chefId, deliveries.chefId)))
        .where(and(eq(deliveries.driverId, driver.id), inArray(deliveries.payoutStatus, ["pending", "due", "processing", "paid", "held"]), inArray(deliveries.status, ["delivered", "cancelled"])))
        .orderBy(desc(deliveries.deliveredAt)).limit(200);
    const sum = (statuses: string[]) => round(rows.filter((r) => statuses.includes(r.job.payoutStatus)).reduce((s, r) => s + r.job.fee, 0));
    return {
        paid: sum(["paid"]),
        due: sum(["due", "processing"]),
        waiting: sum(["pending"]),
        jobs: rows.map(({ job, issue }) => ({ id: job.id, orderId: job.orderId, fee: job.fee, problem: !!issue && job.payoutStatus !== "paid", status: job.status, payoutStatus: job.payoutStatus, deliveredAt: job.deliveredAt, paidAt: job.paidAt, payMethod: job.payMethod })),
    };
}

// === Admin ===

export async function allDrivers() {
    const rows = await db.select({ driver: drivers, name: users.name, email: users.email, chefName: chefs.displayName })
        .from(drivers).innerJoin(users, eq(users.id, drivers.userId)).leftJoin(chefs, eq(chefs.id, drivers.referredByChefId))
        .orderBy(desc(drivers.createdAt)).limit(500);
    const counts = rows.length ? await db.select({ driverId: deliveries.driverId, done: sql<number>`sum(case when ${deliveries.status} = 'delivered' then 1 else 0 end)` })
        .from(deliveries).where(inArray(deliveries.driverId, rows.map((r) => r.driver.id))).groupBy(deliveries.driverId) : [];
    return rows.map(({ driver, name, email, chefName }) => ({
        id: driver.id,
        name,
        email,
        phone: driver.phone,
        vehicle: driver.vehicle,
        area: driver.area,
        status: driver.status,
        statusNote: driver.statusNote,
        referredBy: chefName,
        vouch: driver.vouchedAt ? { chefName, name: driver.vouchedByName, at: driver.vouchedAt, version: driver.vouchVersion } : null,
        online: driver.online && locationFresh(driver),
        radiusMiles: driver.radiusMiles,
        payoutsConnected: driver.stripePayoutsEnabled,
        delivered: Number(counts.find((c) => c.driverId === driver.id)?.done ?? 0),
        createdAt: driver.createdAt,
    }));
}

export async function setDriverStatus(driverId: number, status: unknown, note: unknown, by: number) {
    if (!DRIVER_STATUSES.includes(status as never)) throw fail(400, "Choose approved, suspended, rejected or pending.");
    const text = typeof note === "string" ? note.trim().slice(0, 300) : "";
    if ((status === "suspended" || status === "rejected") && !text) throw fail(400, "Say why, so the driver knows.");
    const [driver] = await db.select().from(drivers).where(eq(drivers.id, driverId)).limit(1);
    if (!driver) throw fail(404, "Driver not found");
    await db.update(drivers).set({
        status: status as string,
        statusNote: text || null,
        ...(status === "approved" ? { approvedAt: new Date(), approvedBy: by } : {}),
        ...(status !== "approved" ? { online: false } : {}),
    }).where(eq(drivers.id, driverId));
    const copy: Record<string, [string, string]> = {
        approved: ["You're approved to deliver", "Welcome to MYUKCHEF. Go online in the driver app to see jobs near you."],
        suspended: ["Your driver account is paused", text],
        rejected: ["Your driver application", `We can't approve your application right now. ${text}`],
        pending: ["Your driver account is under review", "We'll let you know when it's approved."],
    };
    const [title, message] = copy[status as string]!;
    await withTemplate(`driver.status_${status as string}`, { note: text }, () => notify(driver.userId, title, message, "/driver", "status_update"));
    return (await allDrivers()).find((d) => d.id === driverId);
}

/** Jobs an admin may need to act on: open ones nobody has taken, and payouts waiting. */
export async function jobsForAdmin() {
    const rows = await db.select({ job: deliveries, driverName: users.name, chefName: chefs.displayName }).from(deliveries)
        .innerJoin(chefs, eq(chefs.id, deliveries.chefId))
        .leftJoin(drivers, eq(drivers.id, deliveries.driverId))
        .leftJoin(users, eq(users.id, drivers.userId))
        .where(or(inArray(deliveries.status, ["requested", "assigned", "picked_up"]), inArray(deliveries.payoutStatus, ["due", "processing", "held"]), gt(deliveries.paidAt, new Date(Date.now() - 30 * 86400_000))))
        .orderBy(desc(deliveries.createdAt)).limit(300);
    return rows.map(({ job, driverName, chefName }) => ({
        id: job.id, orderId: job.orderId, chefId: job.chefId, chefName, driverName, status: job.status, fee: job.fee,
        payoutStatus: job.payoutStatus, payoutError: job.payoutError, paidAt: job.paidAt, createdAt: job.createdAt, deliveredAt: job.deliveredAt,
    }));
}
