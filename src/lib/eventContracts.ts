import crypto from "crypto";
import { and, desc, eq, inArray, ne } from "drizzle-orm";
import { db } from "../db";
import { chefs, eventContracts, eventQuotes, events, users, type EventContractFacts } from "../db/schema";
import { draftEventContract } from "./claude";
import { assertChefText, assertNoContactDetails, hasContactDetails } from "./contactGuard";
import { notify, notifyChef } from "./notify";
import { peopleLabel } from "./people";
import { withTemplate } from "./templates";

/**
 * Once a customer accepts a chef's quote, the chef can send them a written contract. The chef writes it
 * (from a starting version, or with AI), signs it and sends it. The customer signs or asks for changes.
 * The booking and payment carry on as normal: the contract is an extra record, not a gate.
 */
const fail = (message: string, status = 400) => Object.assign(new Error(message), { status });
const clean = (v: unknown, max: number) => (typeof v === "string" ? v.trim().slice(0, max) : "");
type Row = typeof eventContracts.$inferSelect;
type Clauses = Row["clauses"];
const ATTENDS: Record<string, string> = { yes: "The chef will attend the event", if_possible: "The chef will attend if possible", no: "Delivery only, the chef won't attend" };

/** Always the last section, and nobody can edit it, so a chef's contract can't take away these protections. */
export const LAST_CLAUSE = { heading: "Payment, cancelling and your rights", text: "Payment is made through MYUKCHEF, and MYUKCHEF's Terms of Service cover payment, cancelling and refunds. You can cancel free of charge at any time before you pay. This contract is between the customer and the chef. MYUKCHEF provides the booking service and keeps this record. Nothing here takes away the customer's legal rights, including the right to services carried out with reasonable care and skill, and to food that is safe and as described. If this contract and MYUKCHEF's Terms disagree, the Terms apply. Both sides agree to sign electronically." };

const starter = (f: EventContractFacts): Clauses => [
    { heading: "What I'll provide", text: `I'll prepare and provide the food listed above for ${f.guests}. ${f.attends}. I'll cook with fresh ingredients and to the quality described on my menu.` },
    { heading: "Timing", text: "I'll have the food ready for the start time above. If I'm likely to be late, I'll message you on MYUKCHEF straight away." },
    { heading: "What I need from you", text: "Please make sure I can get into the venue in good time to set up, with somewhere to park or unload nearby. If I'm cooking or serving there, I need a clean work surface, running water, power and a fridge." },
    { heading: "Guest numbers and changes", text: "Please confirm the final number of guests at least 7 days before the event. I'll do my best with later changes, but the menu or price may need to change, and we'd both need to agree to that on MYUKCHEF." },
    { heading: "Allergies and dietary needs", text: "Tell me about every allergy and dietary need at least 7 days before the event. I'll give you allergen information for each dish. My kitchen handles common allergens, so tell me if someone has a severe allergy before you sign." },
    { heading: "Food safety", text: "I'm registered as a food business, hold a food hygiene certificate and will keep the food at safe temperatures until I hand it over or serve it. Food left out after that should be eaten within 2 hours or thrown away." },
    { heading: "Clearing up", text: "I'll take away my own equipment and leave the area I used clean. General clearing up after the event and hired items aren't included unless they're listed above." },
    { heading: "If something goes wrong", text: "If I'm ill or can't come because of something outside my control, I'll tell you and MYUKCHEF as soon as I can so we can find a replacement or refund you. If you're unhappy with anything on the day, please tell me so I can put it right." },
];

async function context(quoteId: number) {
    const [row] = Number.isInteger(quoteId) ? await db.select({ quote: eventQuotes, event: events, chefName: chefs.displayName, chefUserId: chefs.userId, customerName: users.name }).from(eventQuotes)
        .innerJoin(events, eq(events.id, eventQuotes.eventId)).innerJoin(chefs, eq(chefs.id, eventQuotes.chefId)).innerJoin(users, eq(users.id, events.userId)).where(eq(eventQuotes.id, quoteId)).limit(1) : [];
    if (!row) throw fail("Booking not found", 404);
    const { quote, event } = row;
    const facts: EventContractFacts = {
        eventName: event.eventName, date: new Date(event.eventDate).toISOString(), time: event.eventTime, venue: event.venue,
        guests: `${event.headcount} guests${event.kids ? ` (${peopleLabel(event, event.headcount)})` : ""}`,
        chefName: row.chefName, customerName: row.customerName,
        items: (quote.items ?? []).map((i) => ({ label: `${i.quantity} ${i.unit && i.unit !== "portion" ? `${i.unit}${i.quantity === 1 ? "" : "s"} of` : "x"} ${i.name}`, amount: Math.round((i.unitPrice ?? 0) * i.quantity * 100) / 100 })),
        serviceFee: quote.serviceFee, total: quote.total ?? 0, attends: ATTENDS[quote.willAttend ?? "yes"] ?? ATTENDS.yes!,
    };
    return { ...row, facts, live: quote.status === "accepted" && ["awaiting_payment", "confirmed", "in_progress"].includes(event.status), paid: event.paymentStatus === "paid" };
}
type Context = Awaited<ReturnType<typeof context>>;
const latest = async (quoteId: number, sentOnly = false) => (await db.select().from(eventContracts).where(and(eq(eventContracts.quoteId, quoteId), sentOnly ? ne(eventContracts.status, "draft") : undefined)).orderBy(desc(eventContracts.id)).limit(1))[0] ?? null;
// MySQL reorders JSON, so facts are compared field by field in a fixed order.
const factsText = (f: EventContractFacts) => [f.eventName, f.date, f.time, f.guests, f.venue, f.chefName, f.customerName, ...f.items.map((i) => `${i.label}=${i.amount.toFixed(2)}`), f.serviceFee.toFixed(2), f.total.toFixed(2), f.attends].join("\n");
const bookingText = (f: EventContractFacts) => factsText({ ...f, chefName: "", customerName: "" });

/** Until the customer has paid, the chef doesn't see the venue, start time or full name, here or anywhere else. */
const factsFor = (f: EventContractFacts, viewer: "chef" | "customer" | "admin", paid: boolean): EventContractFacts =>
    (viewer === "chef" && !paid ? { ...f, venue: "Shown once the customer has paid", time: "Shown once the customer has paid", customerName: f.customerName.split(" ")[0]! } : f);

const present = (row: Row | null, c: Context, viewer: "chef" | "customer" | "admin") => row && ({
    id: row.id, quoteId: row.quoteId, status: c.quote.status === "accepted" && c.event.status !== "cancelled" ? row.status : "ended",
    facts: factsFor(row.facts ?? c.facts, viewer, c.paid), clauses: [...row.clauses, LAST_CLAUSE],
    chefSignature: row.chefSignature, chefSignedAt: row.chefSignedAt,
    customerSignature: row.customerSignature && viewer === "chef" && !c.paid ? row.customerSignature.split(" ")[0]! : row.customerSignature, customerSignedAt: row.customerSignedAt,
    changesNote: row.changesNote, bookingChanged: !!row.facts && bookingText(row.facts) !== bookingText(c.facts),
});

export async function forChef(chefId: number, quoteId: number) {
    const c = await context(quoteId);
    if (c.quote.chefId !== chefId) throw fail("Booking not found", 404);
    const row = await latest(quoteId);
    return { contract: present(row, c, "chef"), facts: factsFor(c.facts, "chef", c.paid), starter: starter(c.facts), lastClause: LAST_CLAUSE, canWrite: c.live && (row?.status !== "signed" || !!present(row, c, "chef")?.bookingChanged) };
}

const cleanClauses = (list: unknown): Clauses => {
    const clauses = (Array.isArray(list) ? list : []).slice(0, 25).map((x) => ({ heading: clean(x?.heading, 200), text: clean(x?.text, 3000) }));
    if (!clauses.length || clauses.some((x) => !x.heading || !x.text)) throw fail("Every section needs a heading and some text.");
    assertChefText(...clauses.flatMap((x) => [x.heading, x.text]));
    return clauses;
};

/** Saves the chef's draft. A contract the customer has seen stays on record, and changes become a new version. */
export async function saveDraft(chefId: number, quoteId: number, list: unknown) {
    const { canWrite } = await forChef(chefId, quoteId);
    if (!canWrite) throw fail("This contract can't be changed now.");
    const clauses = cleanClauses(list);
    const row = await latest(quoteId);
    if (row?.status === "draft") { await db.update(eventContracts).set({ clauses, updatedAt: new Date() }).where(eq(eventContracts.id, row.id)); return row.id; }
    return (await db.insert(eventContracts).values({ quoteId, clauses }).$returningId())[0]!.id;
}

export async function draftWithAi(chefId: number, quoteId: number, body: Record<string, unknown>) {
    const { canWrite } = await forChef(chefId, quoteId);
    if (!canWrite) throw fail("This contract can't be changed now.");
    const c = await context(quoteId);
    const request = clean(body.request, 1000);
    // Claude gets what the job is, never who it's for or where: no names, contact details or address.
    const safe = (t: string | null) => (t && !hasContactDetails(t) ? t : "");
    const facts = [`Guests: ${c.facts.guests}`, `Month: ${new Date(c.event.eventDate).toLocaleString("en-GB", { month: "long", year: "numeric" })}`, `Food and services: ${c.facts.items.map((i) => i.label).join(", ") || "as quoted"}`, `Attendance: ${c.facts.attends}`, safe(c.quote.note) && `The chef's note with the quote: ${c.quote.note}`].filter(Boolean).join("\n");
    const current = (Array.isArray(body.clauses) ? body.clauses : []).slice(0, 25).map((x) => ({ heading: clean(x?.heading, 200), text: clean(x?.text, 3000) })).filter((x) => x.text && !hasContactDetails(x.text));
    const result = await draftEventContract({ facts, current: current.length ? current : starter(c.facts), request: hasContactDetails(request) ? "" : request });
    return { ...result, clauses: result.clauses.filter((x) => !hasContactDetails(`${x.heading} ${x.text}`)) };
}

const signatureFrom = (body: Record<string, unknown>) => {
    const name = clean(body.name, 150);
    if (body.agree !== true) throw fail("Please confirm you've read the contract and agree to it.");
    if (!/\p{L}{2,}.*\s.*\p{L}{2,}/u.test(name)) throw fail("Please type your full name to sign.");
    assertNoContactDetails(name);
    return name;
};

export async function sendContract(chefId: number, quoteId: number, body: Record<string, unknown>, ip?: string) {
    const signature = signatureFrom(body);
    const id = await saveDraft(chefId, quoteId, body.clauses);
    const c = await context(quoteId);
    const clauses = cleanClauses(body.clauses);
    const contentHash = crypto.createHash("sha256").update([factsText(c.facts), ...[...clauses, LAST_CLAUSE].flatMap((x) => [x.heading, x.text])].join("\n")).digest("hex");
    await db.update(eventContracts).set({ status: "sent", facts: c.facts, contentHash, chefSignature: signature, chefSignedAt: new Date(), chefSignedIp: ip?.slice(0, 60) ?? null, updatedAt: new Date() }).where(eq(eventContracts.id, id));
    await withTemplate("event.contract_sent", { eventName: c.event.eventName, chefName: c.chefName }, () => notify(c.event.userId, `${c.chefName} sent you a contract`, `Please read and sign the contract for ${c.event.eventName}, or ask for a change.`, `/my-bookings/${c.event.id}`));
}

/** What the customer (or an admin looking after events) sees: the latest contract from each chosen chef. */
export async function forEvent(eventId: number, viewer: { userId: number; admin: boolean }) {
    const [event] = Number.isInteger(eventId) ? await db.select().from(events).where(eq(events.id, eventId)).limit(1) : [];
    if (!event || !(viewer.admin || event.userId === viewer.userId)) throw fail("Booking not found", 404);
    const quotes = await db.select({ id: eventQuotes.id }).from(eventQuotes).where(and(eq(eventQuotes.eventId, eventId), inArray(eventQuotes.status, ["accepted", "withdrawn"])));
    const rows = await Promise.all(quotes.map(async (q) => present(await latest(q.id, true), await context(q.id), viewer.admin ? "admin" : "customer")));
    return rows.filter((r) => !!r);
}

async function forSigning(userId: number, id: number) {
    const [row] = Number.isInteger(id) ? await db.select().from(eventContracts).where(eq(eventContracts.id, id)).limit(1) : [];
    const c = row ? await context(row.quoteId) : null;
    if (!row || !c || c.event.userId !== userId || row.status === "draft") throw fail("Contract not found", 404);
    if (!c.live) throw fail("This booking has ended, so its contract can't be signed.");
    if (row.status === "signed") throw fail("You've already signed this contract.");
    if (row.status !== "sent" || (await latest(row.quoteId, true))?.id !== row.id) throw fail("The chef is changing this contract. We'll tell you when the new one is ready.");
    return { row, c };
}

export async function customerSign(userId: number, id: number, body: Record<string, unknown>, ip?: string) {
    const { row, c } = await forSigning(userId, id);
    if (bookingText(row.facts!) !== bookingText(c.facts)) throw fail("Your booking has changed since this contract was sent. Ask the chef to send a new one.");
    const signature = signatureFrom(body);
    const [r] = await db.update(eventContracts).set({ status: "signed", customerSignature: signature, customerSignedAt: new Date(), customerSignedIp: ip?.slice(0, 60) ?? null }).where(and(eq(eventContracts.id, id), eq(eventContracts.status, "sent")));
    if (!r.affectedRows) throw fail("This contract has just changed. Refresh the page and try again.");
    await withTemplate("event.contract_signed", { eventName: c.event.eventName }, () => notifyChef(c.quote.chefId, "Your contract is signed", `The customer signed your contract for ${c.event.eventName}.`, "/chef/dashboard?tab=bookings"));
}

export async function customerAskChange(userId: number, id: number, note: unknown) {
    const { c } = await forSigning(userId, id);
    const text = clean(note, 1000);
    if (!text) throw fail("Tell the chef what you'd like to change.");
    assertNoContactDetails(text);
    await db.update(eventContracts).set({ status: "changes", changesNote: text }).where(and(eq(eventContracts.id, id), eq(eventContracts.status, "sent")));
    await withTemplate("event.contract_changes", { eventName: c.event.eventName, note: text }, () => notifyChef(c.quote.chefId, "A change to your contract", `The customer for ${c.event.eventName} asked: ${text}`, "/chef/dashboard?tab=bookings"));
}

/** For the PDF: the contract as this person may see it. */
export async function contractFor(id: number, viewer: { userId: number; chefId: number | null; admin: boolean }) {
    const [row] = await db.select().from(eventContracts).where(eq(eventContracts.id, id)).limit(1);
    const c = row ? await context(row.quoteId) : null;
    const role = !row || !c ? null : viewer.admin ? "admin" : c.quote.chefId === viewer.chefId ? "chef" : c.event.userId === viewer.userId && row.status !== "draft" ? "customer" : null;
    if (!row || !c || !role) throw fail("Not found", 404);
    return { ...present(row, c, role)!, contentHash: row.contentHash };
}
