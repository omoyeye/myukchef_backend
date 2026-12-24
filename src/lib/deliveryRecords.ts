import { and, asc, desc, eq, inArray, isNull, like, lt, notInArray, or, sql } from "drizzle-orm";
import { db } from "../db";
import { chefs, deliveries, deliveryEvents, deliveryHolds, deliveryPoints, drivers, orderChefProgress, orders, users } from "../db/schema";
import { milesBetween } from "./geo";
import { VOUCH_TERMS } from "./driverVouch";

/**
 * The lasting record of each delivery, for complaints and legal claims: every step with who did it and
 * when, and the route from the kitchen to the door. Entries are only ever added. They're deleted after
 * RECORD_MONTHS unless an admin keeps the order's record for a dispute.
 */
export const RECORD_MONTHS = 24;
const fail = (status: number, message: string) => Object.assign(new Error(message), { status });

export type DeliveryEventType =
    | "requested" | "assigned" | "accepted" | "declined" | "driver_cancelled" | "order_cancelled"
    | "collected" | "sent_out" | "ready" | "delivered" | "wrong_code" | "code_checked" | "code_waived"
    | "confirmed" | "auto_confirmed" | "problem" | "hold_set" | "hold_removed" | "downloaded";
type Role = "chef" | "driver" | "admin" | "customer" | "system";

export interface NewEvent {
    orderId: number;
    /** Null when it covers the whole order. */
    chefId?: number | null;
    type: DeliveryEventType;
    by: Role;
    /** Whose account did it, so the name is kept as it was then. */
    userId?: number | null;
    driverId?: number | null;
    detail?: string | null;
    at?: { lat: number | null; lng: number | null } | null;
}

const driverName = async (id: number) => (await db.select({ name: users.name }).from(drivers).innerJoin(users, eq(users.id, drivers.userId)).where(eq(drivers.id, id)).limit(1))[0]?.name ?? null;

/** Adds one step to an order's record. A failure is logged loudly but never stops the delivery itself. */
export async function logDelivery(e: NewEvent) {
    try {
        const [actor] = e.userId ? await db.select({ name: users.name }).from(users).where(eq(users.id, e.userId)).limit(1) : [];
        await db.insert(deliveryEvents).values({
            orderId: e.orderId,
            chefId: e.chefId ?? null,
            type: e.type,
            actorRole: e.by,
            actorName: actor?.name ?? null,
            driverId: e.driverId ?? null,
            driverName: e.driverId ? await driverName(e.driverId) : null,
            detail: e.detail?.slice(0, 1000) ?? null,
            lat: e.at?.lat ?? null,
            lng: e.at?.lng ?? null,
        });
    } catch (error) {
        console.error(`Delivery record for order ${e.orderId} (${e.type}) failed:`, error);
    }
}

const MOVED_MILES = 0.01; // About 15 metres
const STILL_MS = 60_000;

/** Adds to the route when they've moved, or once a minute while they're still. */
export async function recordPoint(orderId: number, chefId: number, driverId: number | null, lat: number, lng: number) {
    try {
        const [last] = await db.select().from(deliveryPoints).where(and(eq(deliveryPoints.orderId, orderId), eq(deliveryPoints.chefId, chefId))).orderBy(desc(deliveryPoints.id)).limit(1);
        if (last && Date.now() - last.recordedAt.getTime() < STILL_MS && milesBetween(last, { lat, lng }) < MOVED_MILES) return;
        await db.insert(deliveryPoints).values({ orderId, chefId, driverId, lat, lng });
    } catch (error) {
        console.error(`Route point for order ${orderId} failed:`, error);
    }
}

export async function routeOf(orderId: number, chefId: number) {
    return db.select({ lat: deliveryPoints.lat, lng: deliveryPoints.lng, at: deliveryPoints.recordedAt }).from(deliveryPoints)
        .where(and(eq(deliveryPoints.orderId, orderId), eq(deliveryPoints.chefId, chefId))).orderBy(asc(deliveryPoints.id)).limit(5000);
}

const LIVE_MS = 15 * 60_000;
const place = (lat: number | null, lng: number | null) => (lat !== null && lng !== null ? { lat, lng } : null);
type Address = { method?: string; firstName?: string; lastName?: string; line1?: string; line2?: string; city?: string; postcode?: string; phone?: string; email?: string };

/**
 * Deliveries happening now, with the kitchen, the door and whoever is carrying it: one chef's part of
 * an order for that chef, or every one for admins.
 */
export async function liveDeliveries(only?: { orderId: number; chefId: number }) {
    const rows = await db.select({ part: orderChefProgress, order: orders, chef: chefs, job: deliveries, driver: drivers, driverName: users.name }).from(orderChefProgress)
        .innerJoin(orders, eq(orders.id, orderChefProgress.orderId))
        .innerJoin(chefs, eq(chefs.id, orderChefProgress.chefId))
        .leftJoin(deliveries, and(eq(deliveries.orderId, orderChefProgress.orderId), eq(deliveries.chefId, orderChefProgress.chefId), inArray(deliveries.status, ["assigned", "picked_up"])))
        .leftJoin(drivers, eq(drivers.id, deliveries.driverId))
        .leftJoin(users, eq(users.id, drivers.userId))
        .where(and(
            notInArray(orders.status, ["cancelled", "awaiting_payment"]),
            sql`${orderChefProgress.status} <> 'completed'`,
            or(eq(orderChefProgress.status, "delivery"), sql`${deliveries.id} is not null`),
            sql`coalesce(json_unquote(json_extract(${orders.deliveryAddress}, '$.method')), 'delivery') <> 'pickup'`,
            only ? and(eq(orderChefProgress.orderId, only.orderId), eq(orderChefProgress.chefId, only.chefId)) : undefined,
        ))
        .orderBy(desc(orderChefProgress.updatedAt)).limit(200);
    const fresh = (at: Date | null) => !!at && Date.now() - at.getTime() < LIVE_MS;
    return rows.map(({ part, order, chef, job, driver, driverName }) => {
        // A driver's own position, or the chef's when they deliver it themselves.
        const courier = driver
            ? (fresh(driver.locationUpdatedAt) ? place(driver.lat, driver.lng) : null)
            : (fresh(order.courierUpdatedAt) ? place(order.courierLat, order.courierLng) : null);
        return {
            orderId: order.id,
            chefId: part.chefId,
            chefName: chef.displayName,
            driverName: driverName ?? null,
            vehicle: driver?.vehicle ?? null,
            collected: job ? job.status === "picked_up" : part.status === "delivery",
            kitchen: place(chef.latitude, chef.longitude),
            destination: place(order.deliveryLat, order.deliveryLng),
            courier,
            courierAt: courier ? (driver ? driver.locationUpdatedAt : order.courierUpdatedAt) : null,
        };
    });
}

/** Deliveries on record, newest first, found by order number, chef or driver. */
export async function searchRecords({ q = "", heldOnly = false, page = 1 }: { q?: string; heldOnly?: boolean; page?: number }) {
    const size = 25;
    const term = q.trim().replace(/^#/, "");
    const words = `%${term.replace(/[\\%_]/g, "\\$&")}%`;
    const where = and(
        or(inArray(orderChefProgress.status, ["delivery", "completed"]), sql`${deliveries.id} is not null`),
        sql`coalesce(json_unquote(json_extract(${orders.deliveryAddress}, '$.method')), 'delivery') <> 'pickup'`,
        heldOnly ? sql`${deliveryHolds.orderId} is not null` : undefined,
        term ? (/^\d+$/.test(term) ? eq(orders.id, Number(term)) : or(like(chefs.displayName, words), like(users.name, words))) : undefined,
    );
    const base = () => db.select({ part: orderChefProgress, job: deliveries, chefName: chefs.displayName, driverName: users.name, held: deliveryHolds.orderId, total: sql<number>`count(*) over()` }).from(orderChefProgress)
        .innerJoin(orders, eq(orders.id, orderChefProgress.orderId))
        .innerJoin(chefs, eq(chefs.id, orderChefProgress.chefId))
        .leftJoin(deliveries, and(eq(deliveries.orderId, orderChefProgress.orderId), eq(deliveries.chefId, orderChefProgress.chefId)))
        .leftJoin(drivers, eq(drivers.id, deliveries.driverId))
        .leftJoin(users, eq(users.id, drivers.userId))
        .leftJoin(deliveryHolds, eq(deliveryHolds.orderId, orderChefProgress.orderId));
    const rows = await base().where(where).orderBy(desc(orderChefProgress.orderId), asc(orderChefProgress.id)).limit(size).offset((Math.max(1, page) - 1) * size);
    return {
        total: Number(rows[0]?.total ?? 0),
        pageSize: size,
        records: rows.map(({ part, job, chefName, driverName, held }) => ({
            orderId: part.orderId,
            chefId: part.chefId,
            chefName,
            // No driver: the chef took it themselves.
            driverName: driverName ?? null,
            status: job?.status === "cancelled" && part.status !== "delivery" && part.status !== "completed" ? "cancelled" : part.status === "completed" ? "delivered" : part.status === "delivery" ? "out" : "arranging",
            deliveredAt: part.deliveredAt,
            confirmed: !!part.customerConfirmedAt,
            problem: !!part.customerIssue,
            held: held !== null,
        })),
    };
}

/** Everything on record about one order's delivery. */
export async function deliveryRecord(orderId: number) {
    const [order] = await db.select().from(orders).where(eq(orders.id, orderId)).limit(1);
    if (!order) throw fail(404, "Order not found");
    const address = (order.deliveryAddress ?? {}) as Address;
    const parts = await db.select({ part: orderChefProgress, chef: chefs, job: deliveries, driverName: users.name, vehicle: drivers.vehicle, driverPhone: drivers.phone }).from(orderChefProgress)
        .innerJoin(chefs, eq(chefs.id, orderChefProgress.chefId))
        .leftJoin(deliveries, and(eq(deliveries.orderId, orderChefProgress.orderId), eq(deliveries.chefId, orderChefProgress.chefId)))
        .leftJoin(drivers, eq(drivers.id, deliveries.driverId))
        .leftJoin(users, eq(users.id, drivers.userId))
        .where(eq(orderChefProgress.orderId, orderId)).orderBy(asc(orderChefProgress.id));
    const events = await db.select().from(deliveryEvents).where(eq(deliveryEvents.orderId, orderId)).orderBy(asc(deliveryEvents.id)).limit(1000);
    const [hold] = await db.select().from(deliveryHolds).where(eq(deliveryHolds.orderId, orderId)).limit(1);
    return {
        orderId,
        orderStatus: order.status,
        placedAt: order.createdAt,
        scheduledFor: order.scheduledFor,
        customer: {
            name: [address.firstName, address.lastName].filter(Boolean).join(" ") || null,
            address: [address.line1, address.line2, address.city, address.postcode].filter(Boolean).join(", ") || null,
            phone: address.phone ?? null,
        },
        destination: place(order.deliveryLat, order.deliveryLng),
        codeNeeded: !!order.deliveryCode,
        codeWaived: order.deliveryCodeWaived,
        hold: hold ? { reason: hold.reason, by: hold.heldBy, at: hold.createdAt } : null,
        keepMonths: RECORD_MONTHS,
        parts: await Promise.all(parts.map(async ({ part, chef, job, driverName, vehicle, driverPhone }) => ({
            chefId: chef.id,
            chefName: chef.displayName,
            chefAddress: chef.location,
            kitchen: place(chef.latitude, chef.longitude),
            status: part.status,
            driver: job?.driverId ? { name: driverName, vehicle, phone: driverPhone } : null,
            // The chef who answered for this driver, as it was when the job was given.
            vouch: job?.driverId && job.vouch ? { ...job.vouch, terms: VOUCH_TERMS[job.vouch.version] ?? [] } : null,
            proof: part.deliveryProof,
            codeVerifiedAt: part.codeVerifiedAt,
            deliveredAt: part.deliveredAt,
            customerConfirmedAt: part.customerConfirmedAt,
            autoConfirmed: part.autoConfirmed,
            customerIssue: part.customerIssue,
            route: await routeOf(orderId, chef.id),
        }))),
        events: events.map((e) => ({
            id: e.id, chefId: e.chefId, type: e.type, by: e.actorRole, name: e.actorName, driverName: e.driverName,
            detail: e.detail, at: e.createdAt, place: place(e.lat, e.lng),
        })),
    };
}

/** Keeps an order's record for a dispute: nothing on it is deleted until the hold is lifted. */
export async function holdRecord(orderId: number, reasonInput: unknown, userId: number) {
    const reason = typeof reasonInput === "string" ? reasonInput.trim().slice(0, 500) : "";
    if (!reason) throw fail(400, "Say why this record is being kept, for example the claim or complaint.");
    const [order] = await db.select({ id: orders.id }).from(orders).where(eq(orders.id, orderId)).limit(1);
    if (!order) throw fail(404, "Order not found");
    const [who] = await db.select({ name: users.name }).from(users).where(eq(users.id, userId)).limit(1);
    const heldBy = who?.name ?? "Admin";
    await db.insert(deliveryHolds).values({ orderId, reason, heldBy }).onDuplicateKeyUpdate({ set: { reason, heldBy } });
    await logDelivery({ orderId, type: "hold_set", by: "admin", userId, detail: reason });
}

export async function releaseRecord(orderId: number, userId: number) {
    const [hold] = await db.select().from(deliveryHolds).where(eq(deliveryHolds.orderId, orderId)).limit(1);
    if (!hold) return;
    await db.delete(deliveryHolds).where(eq(deliveryHolds.orderId, orderId));
    await logDelivery({ orderId, type: "hold_removed", by: "admin", userId });
}

/** Orders whose records are being kept for a dispute. */
export const heldOrders = () => db.select({ id: deliveryHolds.orderId }).from(deliveryHolds);

/** Whether deleting this order would lose the record of food that left a kitchen, or one being kept. */
export async function mustKeepRecord(orderId: number) {
    const [hold] = await db.select({ id: deliveryHolds.orderId }).from(deliveryHolds).where(eq(deliveryHolds.orderId, orderId)).limit(1);
    const [left] = await db.select({ id: deliveryEvents.id }).from(deliveryEvents).where(and(eq(deliveryEvents.orderId, orderId), inArray(deliveryEvents.type, ["collected", "sent_out"]))).limit(1);
    return !!hold || !!left;
}

/** Part of the daily tidying. */
export async function deleteOldRecords(before: Date) {
    await db.delete(deliveryPoints).where(and(lt(deliveryPoints.recordedAt, before), notInArray(deliveryPoints.orderId, heldOrders())));
    await db.delete(deliveryEvents).where(and(lt(deliveryEvents.createdAt, before), notInArray(deliveryEvents.orderId, heldOrders())));
}

/** For someone deleting their account: their name and routes go, except on records kept for a dispute. */
export async function forgetInRecords(tx: Pick<typeof db, "update" | "delete" | "select">, person: { userId: number }) {
    const held = (await tx.select({ id: deliveryHolds.orderId }).from(deliveryHolds)).map((h) => h.id);
    const free = (column: typeof deliveryEvents.orderId | typeof deliveryPoints.orderId) => (held.length ? notInArray(column, held) : undefined);
    const own = await tx.select({ id: orders.id }).from(orders).where(eq(orders.userId, person.userId));
    if (own.length) {
        await tx.update(deliveryEvents).set({ actorName: null, detail: null }).where(and(inArray(deliveryEvents.orderId, own.map((o) => o.id)), eq(deliveryEvents.actorRole, "customer"), free(deliveryEvents.orderId)));
        await tx.delete(deliveryPoints).where(and(inArray(deliveryPoints.orderId, own.map((o) => o.id)), free(deliveryPoints.orderId)));
    }
    const [driver] = await tx.select({ id: drivers.id }).from(drivers).where(eq(drivers.userId, person.userId)).limit(1);
    if (driver) {
        await tx.delete(deliveryPoints).where(and(eq(deliveryPoints.driverId, driver.id), free(deliveryPoints.orderId)));
        await tx.update(deliveryEvents).set({ driverName: "Deleted driver", lat: null, lng: null }).where(and(eq(deliveryEvents.driverId, driver.id), free(deliveryEvents.orderId)));
        await tx.update(deliveryEvents).set({ actorName: "Deleted driver" }).where(and(eq(deliveryEvents.driverId, driver.id), eq(deliveryEvents.actorRole, "driver"), free(deliveryEvents.orderId)));
    }
    const [chef] = await tx.select({ id: chefs.id }).from(chefs).where(eq(chefs.userId, person.userId)).limit(1);
    if (chef) {
        await tx.delete(deliveryPoints).where(and(eq(deliveryPoints.chefId, chef.id), isNull(deliveryPoints.driverId), free(deliveryPoints.orderId)));
        await tx.update(deliveryEvents).set({ actorName: null, lat: null, lng: null }).where(and(eq(deliveryEvents.chefId, chef.id), eq(deliveryEvents.actorRole, "chef"), free(deliveryEvents.orderId)));
    }
}
