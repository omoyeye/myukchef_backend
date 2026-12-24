import { Request, Router } from "express";
import { withTemplate } from "../lib/templates";
import { and, asc, desc, eq, inArray, ne, or } from "drizzle-orm";
import { db } from "../db";
import { chefProducts, chefs, eventContracts, eventQuoteMessages, eventQuotes, events, orderChefProgress, orderItems, orders, products, users } from "../db/schema";
import { codeStatusForChef } from "../lib/deliveryCode";
import { getUserId, requireAuth } from "../lib/auth";
import { assertChefText, redactContactDetails } from "../lib/contactGuard";
import { getCommissionPercent, refreshQuoteStage, roundMoney } from "../lib/eventQuotes";
import { milesBetween, publicArea } from "../lib/geo";
import { notify } from "../lib/mealPlans";
import { moveChefStage, progressForOrders } from "../lib/orderProgress";
import { logDelivery } from "../lib/deliveryRecords";
import { chefTakesOver, jobsForChef } from "../lib/drivers";
import { badRequest } from "../lib/pricing";
import { peopleLabel } from "../lib/people";

const router = Router();
router.use(requireAuth);

const ATTENDANCE = ["yes", "if_possible", "no"];

async function currentChef(req: Request) {
    const [chef] = await db.select().from(chefs).where(eq(chefs.userId, getUserId(req))).limit(1);
    if (!chef) throw Object.assign(new Error("Chef account required"), { status: 403 });
    return chef;
}

async function ownQuote(req: Request) {
    const chef = await currentChef(req);
    const [quote] = await db.select().from(eventQuotes).where(and(eq(eventQuotes.id, Number(req.params.id)), eq(eventQuotes.chefId, chef.id))).limit(1);
    if (!quote) throw Object.assign(new Error("Quote not found"), { status: 404 });
    const [event] = await db.select().from(events).where(eq(events.id, quote.eventId)).limit(1);
    return { chef, quote, event };
}

// GET /chef-portal/orders: only this chef's dishes from each order, never other chefs' items or prices
router.get("/orders", async (req, res) => {
    const chef = await currentChef(req);
    const rows = await db.select({
        order: orders,
        item: orderItems,
        chefDishName: chefProducts.name,
        menuDishName: products.name,
        chefDishAllergens: chefProducts.allergens,
        menuDishAllergens: products.allergens,
    }).from(orderItems)
        .innerJoin(orders, eq(orderItems.orderId, orders.id))
        .leftJoin(chefProducts, eq(orderItems.chefProductId, chefProducts.id))
        .leftJoin(products, eq(orderItems.productId, products.id))
        // Unpaid orders stay hidden until the customer has paid.
        .where(and(or(eq(chefProducts.chefId, chef.id), eq(products.chefId, chef.id)), ne(orders.status, "awaiting_payment")))
        .orderBy(desc(orders.createdAt))
        .limit(300);

    type Line = { name: string; quantity: number; price: number; notes: string | null; allergens: string[] };
    type ChefOrder = {
        id: number; status: string; myStatus: string; createdAt: Date; area: string | null; method: string;
        /** When the customer wants it, and this chef's share of any tip (once delivered). */
        scheduledFor: Date | null; tipAmount: number;
        customerName: string | null; deliveryAddress: { line1?: string; city?: string; postcode?: string; notes?: string } | null;
        /** Where to take it (while the order is open), and how far from the chef's kitchen. */
        destination: { lat: number; lng: number } | null; distanceMiles: number | null;
        /** Set when the customer is outside this chef's usual area and agreed to wait longer (hours). */
        farWaitHours: number | null;
        /** Whether the customer's delivery code is needed to finish (never the code itself). */
        codeRequired: boolean; codeLocked: boolean;
        otherChefs: number; items: Line[];
        payoutAmount: number | null; payoutStatus: string | null; deliveryProof: string | null;
        customerConfirmedAt: Date | null; customerIssue: string | null;
        /** The driver job for this chef's part, if they asked for one. */
        delivery?: unknown;
    };
    const byOrder = new Map<number, ChefOrder>();
    for (const { order, item, chefDishName, menuDishName, chefDishAllergens, menuDishAllergens } of rows) {
        if (!byOrder.has(order.id)) {
            const address = (order.deliveryAddress ?? {}) as { postcode?: string; line1?: string; city?: string; notes?: string; firstName?: string; method?: string };
            // The chef delivers, so while the order is open they see where to take it and who it's for.
            // Phone numbers and emails stay with MYUKCHEF.
            const open = !["completed", "cancelled"].includes(order.status);
            byOrder.set(order.id, {
                id: order.id,
                status: order.status,
                myStatus: order.status,
                createdAt: order.createdAt,
                scheduledFor: order.scheduledFor,
                tipAmount: 0,
                area: publicArea(address.postcode ?? null),
                method: address.method === "pickup" ? "pickup" : "delivery",
                customerName: address.firstName ?? null,
                deliveryAddress: open && address.method !== "pickup"
                    ? { line1: address.line1, city: address.city, postcode: address.postcode, notes: redactContactDetails(address.notes ?? null) ?? undefined }
                    : null,
                destination: open && address.method !== "pickup" && order.deliveryLat !== null && order.deliveryLng !== null ? { lat: order.deliveryLat, lng: order.deliveryLng } : null,
                // Distance from the kitchen, or for a collection, from the customer's area (where they're coming from).
                distanceMiles: order.deliveryLat !== null && order.deliveryLng !== null && chef.latitude !== null && chef.longitude !== null
                    ? Math.round(milesBetween({ lat: chef.latitude, lng: chef.longitude }, { lat: order.deliveryLat, lng: order.deliveryLng }) * 10) / 10
                    : null,
                farWaitHours: order.farAway?.find((f) => f.chefId === chef.id)?.extraHours ?? null,
                codeRequired: false,
                codeLocked: false,
                otherChefs: 0,
                items: [],
                payoutAmount: null,
                payoutStatus: null,
                deliveryProof: null,
                customerConfirmedAt: null,
                customerIssue: null,
            });
        }
        byOrder.get(order.id)!.items.push({ name: chefDishName ?? menuDishName ?? "Dish", quantity: item.quantity, price: item.price, notes: redactContactDetails(item.specialInstructions), allergens: chefDishAllergens ?? menuDishAllergens ?? [] });
    }
    const list = [...byOrder.values()];
    const progress = await progressForOrders(list);
    // Delivery code status for this chef's part of each order.
    const ids = list.map((o) => o.id);
    const parts = ids.length ? await db.select({ orderId: orderChefProgress.orderId, codeAttempts: orderChefProgress.codeAttempts, codeVerifiedAt: orderChefProgress.codeVerifiedAt })
        .from(orderChefProgress).where(and(inArray(orderChefProgress.orderId, ids), eq(orderChefProgress.chefId, chef.id))) : [];
    const codes = ids.length ? await db.select({ id: orders.id, deliveryCode: orders.deliveryCode, deliveryCodeWaived: orders.deliveryCodeWaived }).from(orders).where(inArray(orders.id, ids)) : [];
    for (const o of list) {
        const c = codes.find((x) => x.id === o.id);
        if (c) Object.assign(o, codeStatusForChef(c, parts.find((p) => p.orderId === o.id)));
    }
    for (const o of list) {
        const all = progress.get(o.id) ?? [];
        const mine = all.find((p) => p.chefId === chef.id);
        o.myStatus = o.status === "cancelled" ? "cancelled" : mine?.status ?? o.status;
        if (mine?.status === "completed") {
            o.payoutAmount = mine.payoutAmount;
            o.tipAmount = mine.tipAmount ?? 0;
            o.payoutStatus = mine.payoutStatus;
            o.deliveryProof = mine.deliveryProof;
            o.customerConfirmedAt = mine.customerConfirmedAt;
            o.customerIssue = mine.customerIssue;
        }
        o.otherChefs = all.filter((p) => p.chefId !== chef.id).length;
    }
    const jobs = await jobsForChef(ids, chef.id);
    for (const o of list) o.delivery = jobs.get(o.id) ?? null;
    res.json(list);
});

// PATCH /chef-portal/orders/:id/status { status }: move this chef's part of an order on one step.
// The customer is told by in-app notice, push and email straight away.
router.patch("/orders/:id/status", async (req, res) => {
    const chef = await currentChef(req);
    // Sending it out themselves withdraws an open driver request; a driver's job stays theirs.
    if (req.body?.status === "delivery") await chefTakesOver(Number(req.params.id), chef.id);
    const result = await moveChefStage(Number(req.params.id), chef.id, req.body?.status, req.body?.proof, req.body?.code, { by: "chef", userId: chef.userId });
    if (result.status === "delivery" || result.status === "completed") {
        const [order] = await db.select({ address: orders.deliveryAddress, lat: orders.courierLat, lng: orders.courierLng }).from(orders).where(eq(orders.id, Number(req.params.id))).limit(1);
        const pickup = (order?.address as { method?: string } | null)?.method === "pickup";
        await logDelivery({
            orderId: Number(req.params.id), chefId: chef.id, by: "chef", userId: chef.userId,
            type: result.status === "completed" ? "delivered" : pickup ? "ready" : "sent_out",
            detail: pickup && result.status === "completed" ? "The customer collected it." : null,
            at: order,
        });
    }
    res.json({ status: result.status, orderStatus: result.orderStatus });
});

// GET /chef-portal/quotes: every event this chef has been asked about.
// The venue appears once the customer has paid. Phone numbers and emails never do.
router.get("/quotes", async (req, res) => {
    const chef = await currentChef(req);
    const rows = await db.select({ quote: eventQuotes, event: events, customerName: users.name }).from(eventQuotes)
        .innerJoin(events, eq(eventQuotes.eventId, events.id))
        .innerJoin(users, eq(events.userId, users.id))
        .where(eq(eventQuotes.chefId, chef.id))
        .orderBy(desc(events.eventDate));
    const ids = rows.map((r) => r.quote.id);
    const messages = ids.length ? await db.select().from(eventQuoteMessages).where(inArray(eventQuoteMessages.quoteId, ids)).orderBy(asc(eventQuoteMessages.createdAt)) : [];
    const contractRows = ids.length ? await db.select({ quoteId: eventContracts.quoteId, status: eventContracts.status }).from(eventContracts).where(inArray(eventContracts.quoteId, ids)).orderBy(asc(eventContracts.id)) : [];
    const contractStatus = new Map(contractRows.map((c) => [c.quoteId, c.status]));
    res.json({
        commissionPercent: await getCommissionPercent(),
        quotes: rows.map(({ quote, event, customerName }) => {
            const paid = event.paymentStatus === "paid";
            return {
                ...quote,
                contractStatus: contractStatus.get(quote.id) ?? null,
                preferences: redactContactDetails(quote.preferences),
                customerFirstName: customerName.split(" ")[0],
                messages: messages.filter((m) => m.quoteId === quote.id),
                event: {
                    id: event.id,
                    name: event.eventName,
                    date: event.eventDate,
                    time: paid ? event.eventTime : null,
                    headcount: event.headcount,
                    adults: event.adults,
                    kids: event.kids,
                    people: peopleLabel(event, event.headcount),
                    status: event.status,
                    paid,
                    venue: paid ? event.venue : null,
                    specialRequests: redactContactDetails(event.specialRequests),
                },
            };
        }),
    });
});

// POST /chef-portal/quotes/:id/submit: send or update a quote until the customer has confirmed
router.post("/quotes/:id/submit", async (req, res) => {
    const { quote, event } = await ownQuote(req);
    if (!event || !["quoting", "pending", "quotes_ready"].includes(event.status)) throw badRequest("This booking is no longer open for quotes");
    if (!["requested", "submitted", "declined"].includes(quote.status)) throw badRequest("This quote can no longer be changed");

    const prices = new Map<string, number>((Array.isArray(req.body.items) ? req.body.items : []).map((i: { id?: unknown; unitPrice?: unknown }) => [String(i?.id), Number(i?.unitPrice)]));
    const items = (quote.items ?? []).map((item) => {
        const unitPrice = prices.get(item.id);
        if (unitPrice === undefined || !Number.isFinite(unitPrice) || unitPrice < 0 || unitPrice > 100000) throw badRequest(`Please enter a price for ${item.name}`);
        return { ...item, unitPrice: roundMoney(unitPrice) };
    });
    const serviceFee = roundMoney(Number(req.body.serviceFee) || 0);
    if (serviceFee < 0 || serviceFee > 1000000) throw badRequest("Please enter a valid service fee");
    const willAttend = req.body.willAttend;
    if (!ATTENDANCE.includes(willAttend)) throw badRequest("Please say whether you can attend the event");
    const note = String(req.body.note ?? "").trim().slice(0, 1000) || null;
    assertChefText(note);
    const total = roundMoney(items.reduce((sum, i) => sum + (i.unitPrice ?? 0) * i.quantity, 0) + serviceFee);
    if (total <= 0) throw badRequest("Please enter your price");

    await db.update(eventQuotes).set({ items, serviceFee, total, willAttend, note, status: "submitted", submittedAt: new Date() }).where(eq(eventQuotes.id, quote.id));
    await withTemplate("event.quote_received", { eventName: event.eventName, total: total.toFixed(2) }, () => notify(event.userId, `${quote.status === "submitted" ? "Updated quote" : "New quote"} for ${event.eventName}`, `A chef has sent a quote of £${total.toFixed(2)}.`, `/my-bookings/${event.id}`, "event"));
    await refreshQuoteStage(event.id);
    const [updated] = await db.select().from(eventQuotes).where(eq(eventQuotes.id, quote.id)).limit(1);
    res.json(updated);
});

// POST /chef-portal/quotes/:id/decline
router.post("/quotes/:id/decline", async (req, res) => {
    const { quote, event } = await ownQuote(req);
    if (!event || !["quoting", "pending", "quotes_ready"].includes(event.status)) throw badRequest("This booking is no longer open for quotes");
    if (!["requested", "submitted"].includes(quote.status)) throw badRequest("This quote can no longer be changed");
    const note = String(req.body.note ?? "").trim().slice(0, 500) || null;
    assertChefText(note);
    await db.update(eventQuotes).set({ status: "declined", note, total: null }).where(eq(eventQuotes.id, quote.id));
    await withTemplate("event.chef_declined", { eventName: event.eventName, note: note ?? "" }, () => notify(event.userId, `A chef can't quote for ${event.eventName}`, note || "They aren't able to take this one. Your other quotes aren't affected.", `/my-bookings/${event.id}`, "event"));
    await refreshQuoteStage(event.id);
    res.json({ status: "declined" });
});

// PATCH /chef-portal/quotes/:id/attendance: a chosen chef can update whether they'll be there on the day
router.patch("/quotes/:id/attendance", async (req, res) => {
    const { quote, event } = await ownQuote(req);
    if (quote.status !== "accepted") throw badRequest("Only a chosen quote can be updated");
    if (!ATTENDANCE.includes(req.body.willAttend)) throw badRequest("Please say whether you can attend");
    await db.update(eventQuotes).set({ willAttend: req.body.willAttend }).where(eq(eventQuotes.id, quote.id));
    if (event && req.body.willAttend !== quote.willAttend) {
        const words: Record<string, string> = { yes: "will attend", if_possible: "will attend if possible", no: "can't attend in person" };
        await withTemplate("event.attendance_update", { eventName: event.eventName, update: words[req.body.willAttend] }, () => notify(event.userId, `Update for ${event.eventName}`, `One of your chefs ${words[req.body.willAttend]}.`, `/my-bookings/${event.id}`, "event"));
    }
    res.json({ willAttend: req.body.willAttend });
});

export const chefPortalRouter = router;
