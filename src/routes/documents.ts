import { Router } from "express";
import { eq } from "drizzle-orm";
import { db } from "../db";
import { chefs, drivers } from "../db/schema";
import { getUserId, isAdmin } from "../lib/auth";
import { contractDocument, eventContractDocument } from "../lib/documents/contract";
import { deliveryDocument, deliveryRecordDocument, eventDocument, orderDocument, payoutDocument, planWeekDocument } from "../lib/documents/builders";
import { sendPdf } from "../lib/documents/pdf";

/**
 * Branded PDF invoices and receipts, to download or share. Each one is only for the person it belongs
 * to and for admins whose role covers that area. Guests open their order's with the tracking link's code.
 *
 *   GET /documents/orders/:id?t=     a customer's order
 *   GET /documents/events/:id        a customer's event booking
 *   GET /documents/plan-weeks/:id    one paid (or due) meal plan delivery
 *   GET /documents/payouts/:id       a chef's payout invoice or receipt
 *   GET /documents/deliveries/:id    a driver's statement or receipt
 *   GET /documents/delivery-records/:orderId   admins only: what happened on a delivery
 *
 * Add ?view=1 to open it in the browser instead of downloading it.
 */
const router = Router();
const id = (v: unknown) => {
    const n = Number(v);
    if (!Number.isInteger(n) || n < 1) throw Object.assign(new Error("Not found"), { status: 404 });
    return n;
};

router.get("/orders/:id", async (req, res, next) => {
    try {
        const userId = getUserId(req);
        const token = typeof req.query.t === "string" ? req.query.t : null;
        if (!userId && !token) return res.status(401).json({ error: "Please sign in" });
        const model = await orderDocument(id(req.params.id), { userId, token, admin: await isAdmin(userId, "orders") });
        await sendPdf(res, model, req.query.view === "1");
    } catch (error) { next(error); }
});

router.get("/events/:id", async (req, res, next) => {
    try {
        const userId = getUserId(req);
        if (!userId) return res.status(401).json({ error: "Please sign in" });
        await sendPdf(res, await eventDocument(id(req.params.id), { userId, admin: await isAdmin(userId, "events") }), req.query.view === "1");
    } catch (error) { next(error); }
});

router.get("/plan-weeks/:id", async (req, res, next) => {
    try {
        const userId = getUserId(req);
        if (!userId) return res.status(401).json({ error: "Please sign in" });
        await sendPdf(res, await planWeekDocument(id(req.params.id), { userId, admin: await isAdmin(userId, "meal-plans") }), req.query.view === "1");
    } catch (error) { next(error); }
});

router.get("/payouts/:id", async (req, res, next) => {
    try {
        const userId = getUserId(req);
        if (!userId) return res.status(401).json({ error: "Please sign in" });
        const [chef] = await db.select({ id: chefs.id }).from(chefs).where(eq(chefs.userId, userId)).limit(1);
        await sendPdf(res, await payoutDocument(id(req.params.id), { chefId: chef?.id ?? null, admin: await isAdmin(userId, "orders") }), req.query.view === "1");
    } catch (error) { next(error); }
});

// GET /documents/deliveries/:id: a driver's statement or receipt for one job
router.get("/deliveries/:id", async (req, res, next) => {
    try {
        const userId = getUserId(req);
        if (!userId) return res.status(401).json({ error: "Please sign in" });
        const [driver] = await db.select({ id: drivers.id }).from(drivers).where(eq(drivers.userId, userId)).limit(1);
        await sendPdf(res, await deliveryDocument(id(req.params.id), { driverId: driver?.id ?? null, admin: await isAdmin(userId, "drivers") }), req.query.view === "1");
    } catch (error) { next(error); }
});

// GET /documents/delivery-records/:orderId: the full record of an order's delivery, for a complaint or claim
router.get("/delivery-records/:orderId", async (req, res, next) => {
    try {
        const userId = getUserId(req);
        if (!userId) return res.status(401).json({ error: "Please sign in" });
        if (!(await isAdmin(userId, "drivers"))) return res.status(403).json({ error: "Forbidden" });
        await sendPdf(res, await deliveryRecordDocument(id(req.params.orderId), userId), req.query.view === "1");
    } catch (error) { next(error); }
});

// GET /documents/contracts/:id: a chef's own contract, or any chef's for admins who look after chefs
router.get("/contracts/:id", async (req, res, next) => {
    try {
        const userId = getUserId(req);
        if (!userId) return res.status(401).json({ error: "Please sign in" });
        const [chef] = await db.select({ id: chefs.id }).from(chefs).where(eq(chefs.userId, userId)).limit(1);
        await sendPdf(res, await contractDocument(id(req.params.id), { chefId: chef?.id ?? null, admin: await isAdmin(userId, "chefs") }), req.query.view === "1");
    } catch (error) { next(error); }
});

// GET /documents/event-contracts/:id: for the chef and customer it's between, and admins who look after events
router.get("/event-contracts/:id", async (req, res, next) => {
    try {
        const userId = getUserId(req);
        if (!userId) return res.status(401).json({ error: "Please sign in" });
        const [chef] = await db.select({ id: chefs.id }).from(chefs).where(eq(chefs.userId, userId)).limit(1);
        await sendPdf(res, await eventContractDocument(id(req.params.id), { userId, chefId: chef?.id ?? null, admin: await isAdmin(userId, "events") }), req.query.view === "1");
    } catch (error) { next(error); }
});

export default router;
