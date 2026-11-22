import { and, eq, inArray } from "drizzle-orm";
import { db } from "../../db";
import { chefInvoices, chefProducts, chefs, eventQuotes, events, mealPlans, mealPlanWeeks, orderItems, orders, products, users } from "../../db/schema";
import { getBrand } from "../mail";
import type { DocLine, DocModel, DocTotal } from "./pdf";

/**
 * What goes on each invoice and receipt. Customers get one for every order, event booking and meal
 * plan delivery: an invoice while it's still to pay, a receipt once it's paid. Chefs get one for every
 * payout. All amounts come from what was actually charged or paid, never recalculated from today's prices.
 */

const fail = (status: number, message: string) => Object.assign(new Error(message), { status });
const round = (n: number) => Math.round(n * 100) / 100;
const pad = (id: number) => String(id).padStart(6, "0");
const docNo = (prefix: string, id: number, at: Date | string) => `${prefix}-${new Date(at).getFullYear()}-${pad(id)}`;
// Dates as people in the UK read them, in UK time whatever the server's clock says.
const day = (d: Date | string | null | undefined) => (d ? new Date(d).toLocaleDateString("en-GB", { day: "numeric", month: "long", year: "numeric", timeZone: "Europe/London" }) : null);
const dayTime = (d: Date | string | null | undefined) => (d ? `${new Date(d).toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric", timeZone: "Europe/London" })}, ${new Date(d).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit", timeZone: "Europe/London" })}` : null);

async function fromUs() {
    const b = await getBrand();
    return { heading: "From", lines: [b.name, b.address, b.email, b.phone] };
}

type Viewer = { userId: number; admin: boolean; token?: string | null };

// ===== Customer: one-off orders =====

export interface OrderCharges { subtotal: number; serviceFee: number; deliveryFee: number; discount: number; discountCode?: string | null; tip: number; wallet: number }

export async function orderDocument(orderId: number, viewer: Viewer): Promise<DocModel> {
    const [order] = await db.select().from(orders).where(eq(orders.id, orderId)).limit(1);
    const mine = order && ((viewer.userId && order.userId === viewer.userId) || (viewer.token && order.trackingToken && viewer.token === order.trackingToken));
    if (!order || (!mine && !viewer.admin)) throw fail(404, "Order not found");

    const items = await db.select({ item: orderItems, product: { name: products.name, chefId: products.chefId }, chefDish: { name: chefProducts.name, chefId: chefProducts.chefId } })
        .from(orderItems)
        .leftJoin(products, eq(orderItems.productId, products.id))
        .leftJoin(chefProducts, eq(orderItems.chefProductId, chefProducts.id))
        .where(eq(orderItems.orderId, order.id));
    const chefIds = [...new Set(items.map((r) => r.chefDish?.chefId ?? r.product?.chefId).filter((x): x is number => !!x))];
    const chefNames = new Map(chefIds.length ? (await db.select({ id: chefs.id, name: chefs.displayName }).from(chefs).where(inArray(chefs.id, chefIds))).map((c) => [c.id, c.name]) : []);

    const lines: DocLine[] = items.map(({ item, product, chefDish }) => {
        const chef = chefNames.get((chefDish?.chefId ?? product?.chefId) as number);
        const extras = (item.selectedModifiers ?? []).map((m: { name?: string }) => m?.name).filter(Boolean).join(", ");
        return {
            label: chefDish?.name ?? product?.name ?? "Dish",
            note: [chef && `Cooked by ${chef}`, extras && `With ${extras}`].filter(Boolean).join(" · ") || null,
            qty: item.quantity,
            unit: item.price,
            amount: round(item.price * item.quantity),
        };
    });
    const subtotal = round(lines.reduce((s, l) => s + l.amount, 0));
    const a = (order.deliveryAddress ?? {}) as Record<string, string | null | undefined>;
    const charges = order.charges as OrderCharges | null;
    const tip = order.tipAmount ?? 0, wallet = order.walletAmount ?? 0;

    const totals: DocTotal[] = [{ label: "Subtotal", amount: charges?.subtotal ?? subtotal }];
    if (charges) {
        if (charges.serviceFee) totals.push({ label: "Service fee", amount: charges.serviceFee });
        totals.push({ label: a.method === "pickup" ? "Collection" : "Delivery", amount: charges.deliveryFee });
        if (charges.discount) totals.push({ label: `Discount${charges.discountCode ? ` (${charges.discountCode})` : ""}`, amount: -charges.discount });
    } else {
        // Orders from before the breakdown was kept: what isn't food, tip or wallet is fees less discounts.
        const other = round(order.total + wallet - tip - subtotal);
        if (other) totals.push({ label: `Delivery and service${a.discountCode ? `, less discount (${a.discountCode})` : ""}`, amount: other });
    }
    if (tip) totals.push({ label: "Tip for the chefs", amount: tip });
    if (wallet) totals.push({ label: "Paid from your MYUKCHEF wallet", amount: -wallet });

    const paid = order.paymentStatus === "paid";
    const refunded = order.paymentStatus === "refunded";
    const cancelled = order.status === "cancelled";
    const receipt = paid || refunded || (order.total === 0 && !cancelled);
    totals.push({ label: refunded ? "Refunded" : receipt ? "Total paid" : "Amount due", amount: order.total, strong: true });

    const number = docNo(receipt ? "RCT-O" : "INV-O", order.id, order.createdAt);
    return {
        title: receipt ? "Receipt" : "Invoice",
        number,
        refs: [`Order #${order.id}`, `Ordered ${dayTime(order.createdAt)}`],
        status: refunded ? { label: "Refunded", tone: "void" } : cancelled && !paid ? { label: "Cancelled", tone: "void" } : receipt ? { label: "Paid", tone: "paid" } : { label: "Payment due", tone: "due" },
        stamp: refunded ? "REFUNDED" : cancelled && !paid ? "CANCELLED" : receipt ? "PAID" : undefined,
        parties: [
            await fromUs(),
            { heading: "Billed to", lines: [[a.firstName, a.lastName].filter(Boolean).join(" ") || a.name, a.email, a.phone, [a.line1 ?? a.street, a.city, a.postcode].filter(Boolean).join(", ")] },
            { heading: "Details", lines: [
                a.method === "pickup" ? "Collection" : "Delivery",
                order.scheduledFor ? `For ${dayTime(order.scheduledFor)}` : null,
                order.paidAt ? `Paid ${dayTime(order.paidAt)}` : null,
                order.refundedAt ? `Refunded ${dayTime(order.refundedAt)}` : null,
            ] },
        ],
        withQty: true,
        lines,
        totals,
        notes: [
            paid && order.stripePaymentIntentId ? `Paid by card through Stripe${order.paidAt ? ` on ${day(order.paidAt)}` : ""}.` : null,
            wallet ? `${"£" + wallet.toFixed(2)} came from your MYUKCHEF wallet.` : null,
            tip ? "Your tip goes to the chefs in full." : null,
            refunded ? "This order was refunded to your original payment method. Card refunds usually take 5 to 10 working days to appear." : null,
            !receipt && !cancelled ? "This order hasn't been paid yet. Pay from your order page to confirm it." : null,
        ],
        footnote: "Your food is cooked by independent chefs who sell through MYUKCHEF. MYUKCHEF takes your payment and passes it to them.",
        filename: `MYUKCHEF-${receipt ? "receipt" : "invoice"}-order-${order.id}.pdf`,
    };
}

// ===== Customer: event bookings =====

export async function eventDocument(eventId: number, viewer: Viewer): Promise<DocModel> {
    const [event] = await db.select().from(events).where(eq(events.id, eventId)).limit(1);
    if (!event || (event.userId !== viewer.userId && !viewer.admin)) throw fail(404, "Booking not found");
    const [customer] = await db.select({ name: users.name, email: users.email }).from(users).where(eq(users.id, event.userId)).limit(1);
    const quotes = await db.select({ quote: eventQuotes, chef: chefs.displayName }).from(eventQuotes)
        .innerJoin(chefs, eq(chefs.id, eventQuotes.chefId))
        .where(and(eq(eventQuotes.eventId, event.id), eq(eventQuotes.status, "accepted")));

    const lines: DocLine[] = [];
    for (const { quote, chef } of quotes) {
        let sum = 0;
        for (const item of quote.items ?? []) {
            const unit = item.unitPrice ?? item.guidePrice ?? 0;
            const amount = round(unit * item.quantity);
            sum += amount;
            lines.push({ label: item.name, note: `${chef}${item.unit && item.unit !== "portion" ? ` · per ${item.unit}` : ""}`, qty: item.quantity, unit, amount });
        }
        const rest = round((quote.total ?? sum) - sum);
        if (rest) lines.push({ label: `${chef}: service${rest < 0 ? " adjustment" : " and staff"}`, amount: rest });
    }
    const quoted = round(lines.reduce((s, l) => s + l.amount, 0));
    const total = event.finalTotal ?? event.estimatedTotal;
    if (!lines.length) {
        lines.push({ label: `${event.eventName}: ${event.packageType.replace(/_/g, " ")}`, note: `${event.headcount} guests`, qty: 1, unit: total, amount: total });
    } else if (round(total - quoted)) {
        const extras = (event.extras ?? []).map((e) => e.label).join(", ");
        lines.push({ label: extras ? `Extras: ${extras}` : "Extras and adjustments", amount: round(total - quoted) });
    }

    const estimate = !event.finalTotal || ["quoting", "quotes_ready"].includes(event.status);
    const paid = event.paymentStatus === "paid";
    const refunded = event.paymentStatus === "refunded";
    const cancelled = event.status === "cancelled";
    const title = paid || refunded ? "Receipt" : estimate ? "Estimate" : "Invoice";
    return {
        title,
        number: docNo(paid || refunded ? "RCT-E" : estimate ? "EST-E" : "INV-E", event.id, event.createdAt),
        refs: [`Booking #${event.id}`, `Booked ${day(event.createdAt)}`],
        status: refunded ? { label: "Refunded", tone: "void" } : paid ? { label: "Paid", tone: "paid" } : cancelled ? { label: "Cancelled", tone: "void" } : event.paymentStatus === "submitted" ? { label: "Payment being checked", tone: "info" } : estimate ? { label: "Estimate", tone: "info" } : { label: "Payment due", tone: "due" },
        stamp: refunded ? "REFUNDED" : paid ? "PAID" : cancelled ? "CANCELLED" : undefined,
        parties: [
            await fromUs(),
            { heading: "Billed to", lines: [customer?.name, event.contactEmail || customer?.email, event.contactPhone] },
            { heading: "Event", lines: [event.eventName, `${day(event.eventDate)}, ${event.eventTime}`, event.venue, `${event.headcount} guests${event.kids ? ` (${event.kids} children)` : ""}`] },
        ],
        withQty: true,
        lines,
        totals: [{ label: refunded ? "Refunded" : paid ? "Total paid" : estimate ? "Estimated total" : "Amount due", amount: total, strong: true }],
        notes: [
            paid && event.paidAt ? `Paid ${event.stripePaymentIntentId ? "by card" : "by bank transfer"} on ${day(event.paidAt)}.` : null,
            estimate && !paid ? "This is an estimate. The final price is set once you choose your chefs' quotes." : null,
            !paid && !estimate && !cancelled ? "Pay from your booking page to confirm your chefs." : null,
        ],
        footnote: "Your event is catered by independent chefs who sell through MYUKCHEF. MYUKCHEF takes your payment and passes it to them.",
        filename: `MYUKCHEF-${title.toLowerCase()}-event-${event.id}.pdf`,
    };
}

// ===== Customer: meal plan deliveries =====

export async function planWeekDocument(weekId: number, viewer: Viewer): Promise<DocModel> {
    const [row] = await db.select({ week: mealPlanWeeks, plan: mealPlans, chef: chefs.displayName })
        .from(mealPlanWeeks)
        .innerJoin(mealPlans, eq(mealPlans.id, mealPlanWeeks.planId))
        .innerJoin(chefs, eq(chefs.id, mealPlans.chefId))
        .where(eq(mealPlanWeeks.id, weekId)).limit(1);
    if (!row || (row.plan.userId !== viewer.userId && !viewer.admin)) throw fail(404, "Delivery not found");
    const { week, plan, chef } = row;
    const [customer] = await db.select({ name: users.name, email: users.email }).from(users).where(eq(users.id, plan.userId)).limit(1);
    const servings = plan.servings;
    const lines: DocLine[] = (week.items ?? []).map((d) => ({
        label: d.name,
        note: `${d.meals} meal${d.meals === 1 ? "" : "s"} × ${servings} serving${servings === 1 ? "" : "s"}`,
        qty: d.meals * servings,
        unit: d.price,
        amount: round(d.price * d.meals * servings),
    }));
    const totals: DocTotal[] = [{ label: "Subtotal", amount: week.subtotal }];
    if (week.discount) totals.push({ label: `Plan discount${plan.discountPercent ? ` (${plan.discountPercent}%)` : ""}`, amount: -week.discount });
    totals.push({ label: "Delivery", amount: week.deliveryFee });
    const paid = week.isPaid;
    const cancelled = ["cancelled", "skipped"].includes(week.status);
    totals.push({ label: paid ? "Total paid" : "Amount due", amount: week.total, strong: true });
    const a = plan.deliveryAddress;
    return {
        title: paid ? "Receipt" : "Invoice",
        number: docNo(paid ? "RCT-P" : "INV-P", week.id, week.paidAt ?? week.deliveryDate),
        refs: [`Meal plan #${plan.id}, week ${week.weekNumber}`, `Delivery ${day(week.deliveryDate)}`],
        status: paid ? { label: "Paid", tone: "paid" } : cancelled ? { label: week.status === "skipped" ? "Skipped" : "Cancelled", tone: "void" } : { label: "Payment due", tone: "due" },
        stamp: paid ? "PAID" : cancelled ? week.status.toUpperCase() : undefined,
        parties: [
            await fromUs(),
            { heading: "Billed to", lines: [customer?.name, customer?.email, a?.phone, [a?.street, a?.city, a?.postcode].filter(Boolean).join(", ")] },
            { heading: "Meal plan", lines: [`Cooked by ${chef}`, `${plan.mealsPerWeek} meals a week, ${servings} serving${servings === 1 ? "" : "s"}`, `Week ${week.weekNumber}`, paid && week.paidAt ? `Paid ${dayTime(week.paidAt)}` : null] },
        ],
        withQty: true,
        lines: lines.length ? lines : [{ label: `Meal plan week ${week.weekNumber}`, amount: week.subtotal }],
        totals,
        notes: [
            paid ? `Paid ${week.stripePaymentIntentId ? "by card" : ""}${week.paidAt ? ` on ${day(week.paidAt)}` : ""}.`.replace("Paid  on", "Paid on") : null,
            !paid && !cancelled ? "Pay before the weekly cut-off so your chef can start cooking." : null,
        ],
        footnote: "Your meals are cooked by an independent chef who sells through MYUKCHEF. MYUKCHEF takes your payment and passes it to them.",
        filename: `MYUKCHEF-${paid ? "receipt" : "invoice"}-meal-plan-${plan.id}-week-${week.weekNumber}.pdf`,
    };
}

// ===== Chefs: payout invoices and receipts =====

export async function payoutDocument(invoiceId: number, viewer: { chefId: number | null; admin: boolean }): Promise<DocModel> {
    const [inv] = await db.select().from(chefInvoices).where(eq(chefInvoices.id, invoiceId)).limit(1);
    if (!inv || (!viewer.admin && inv.chefId !== viewer.chefId)) throw fail(404, "Invoice not found");
    const c = inv.chefDetails ?? {};
    const paid = inv.status === "paid";
    const voided = inv.status === "void";
    const lines: DocLine[] = [
        { label: `Food sales: ${inv.description}`, amount: inv.grossAmount },
        { label: `MYUKCHEF commission (${inv.commissionPercent}%)`, note: inv.commissionVat ? `Includes VAT of £${inv.commissionVat.toFixed(2)}` : null, amount: -inv.commissionAmount },
    ];
    if (inv.tipAmount) lines.push({ label: "Customer tip", note: "No commission is taken on tips", amount: inv.tipAmount });
    const statusLabel: Record<string, [string, "paid" | "due" | "void" | "info"]> = {
        paid: ["Paid", "paid"], void: ["Cancelled", "void"], held: ["On hold", "due"], processing: ["Being paid", "info"], submitted: ["Being paid", "info"], awaiting_chef: ["Being paid", "info"],
    };
    const [label, tone] = statusLabel[inv.status] ?? ["Being paid", "info"];
    return {
        title: paid ? "Payout receipt" : "Payout invoice",
        number: paid && inv.receiptNumber ? inv.receiptNumber : inv.number,
        refs: [paid ? `Invoice ${inv.number}` : null, `Raised ${day(inv.createdAt)}`],
        status: { label, tone },
        stamp: paid ? "PAID" : voided ? "CANCELLED" : undefined,
        parties: [
            await fromUs(),
            { heading: paid ? "Paid to" : "Payable to", lines: [c.legalName || c.displayName, c.legalName && c.displayName && c.legalName !== c.displayName ? `Trading as ${c.displayName}` : null, c.address, c.bankAccountEnding ? `Bank account ending ${c.bankAccountEnding}` : null] },
            { heading: "Details", lines: [
                inv.submittedAt ? `Accepted ${dayTime(inv.submittedAt)}${inv.submittedName && inv.submittedName !== "Accepted automatically" ? ` by ${inv.submittedName}` : ""}` : null,
                inv.paidAt ? `Paid ${dayTime(inv.paidAt)}` : null,
                paid ? (inv.payMethod === "stripe" ? "To the chef's Stripe account" : "By bank transfer") : null,
            ] },
        ],
        lines,
        totals: [{ label: paid ? "Paid to chef" : "Due to chef", amount: inv.netAmount, strong: true }],
        notes: [
            inv.stripeTransferId ? `Stripe transfer ${inv.stripeTransferId}` : null,
            inv.status === "held" && inv.holdReason ? `On hold: ${inv.holdReason}` : null,
            voided ? `Cancelled${inv.holdReason ? `: ${inv.holdReason}` : "."}` : null,
        ],
        footnote: "A record of a payment between MYUKCHEF and an independent chef who sells through the platform, under the MYUKCHEF chef agreement. Chefs are responsible for their own tax. Keep this for your records.",
        filename: `MYUKCHEF-${paid ? "receipt" : "invoice"}-${paid && inv.receiptNumber ? inv.receiptNumber : inv.number}.pdf`,
    };
}
