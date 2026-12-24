import { eq } from "drizzle-orm";
import { db } from "../../db";
import { chefContracts } from "../../db/schema";
import { contractFor } from "../eventContracts";
import type { DocModel } from "./pdf";

const when = (d: Date | string) => new Date(d).toLocaleString("en-GB", { timeZone: "Europe/London", day: "numeric", month: "long", year: "numeric", hour: "2-digit", minute: "2-digit" });

/** A chef's contract with every signature, for them and for the admins who look after chefs. */
export async function contractDocument(id: number, viewer: { chefId: number | null; admin: boolean }): Promise<DocModel> {
    const [row] = await db.select().from(chefContracts).where(eq(chefContracts.id, id)).limit(1);
    if (!row || !(viewer.admin || row.chefId === viewer.chefId)) throw Object.assign(new Error("Not found"), { status: 404 });
    const s = row.snapshot;
    const signed = row.status === "signed";
    return {
        title: s.title, number: `Contract C-${row.id}`,
        refs: [`Sent ${when(row.sentAt)}`, signed && `Signed ${when(row.signedAt!)}`],
        status: signed ? { label: "Signed", tone: "paid" } : row.status === "sent" ? { label: "Not signed yet", tone: "due" } : { label: "Withdrawn", tone: "void" },
        parties: [
            { heading: "MYUKCHEF", lines: s.company.split(" · ") },
            { heading: "The chef", lines: [s.chef.legalName, s.chef.tradingName !== s.chef.legalName && `Trading as ${s.chef.tradingName}`, s.chef.address] },
        ],
        lines: [], totals: [], clauses: s.clauses,
        signatures: [
            ...s.signatures.map((x) => ({ role: x.role, name: [x.name, x.jobTitle].filter(Boolean).join(", "), signature: x.signature, detail: `Signed electronically, ${when(x.signedAt)}` })),
            { role: "The chef", name: s.chef.legalName, signature: signed ? row.signature : null, detail: signed ? `Signed electronically, ${when(row.signedAt!)}` : "Not signed yet" },
        ],
        footnote: `Reference ${row.contentHash}. This code is made from the exact wording above, so any change to the wording would give a different code.`,
        filename: `MYUKCHEF-contract-C-${row.id}.pdf`,
    };
}

/** A chef's contract with a customer for an event. */
export async function eventContractDocument(id: number, viewer: { userId: number; chefId: number | null; admin: boolean }): Promise<DocModel> {
    const c = await contractFor(id, viewer);
    const f = c.facts;
    const signed = c.status === "signed";
    return {
        title: "Event contract", number: `Contract E-${c.id}`,
        refs: [f.eventName, new Date(f.date).toLocaleDateString("en-GB", { timeZone: "Europe/London", day: "numeric", month: "long", year: "numeric" })],
        status: signed ? { label: "Signed by both", tone: "paid" } : c.status === "ended" ? { label: "Booking ended", tone: "void" } : { label: c.status === "draft" ? "Draft" : "Not signed by the customer yet", tone: "due" },
        parties: [{ heading: "The chef", lines: [f.chefName] }, { heading: "The customer", lines: [f.customerName] }, { heading: "The event", lines: [f.guests, `Start: ${f.time}`, f.venue, f.attends] }],
        lines: [...f.items.map((i) => ({ label: i.label, amount: i.amount })), ...(f.serviceFee ? [{ label: "Service, travel and attendance", amount: f.serviceFee }] : [])],
        totals: [{ label: "Agreed price", amount: f.total, strong: true }],
        clauses: c.clauses,
        signatures: [
            { role: "The chef", name: f.chefName, signature: c.chefSignature, detail: c.chefSignedAt ? `Signed electronically, ${when(c.chefSignedAt)}` : "Not signed yet" },
            { role: "The customer", name: f.customerName, signature: c.customerSignature, detail: c.customerSignedAt ? `Signed electronically, ${when(c.customerSignedAt)}` : "Not signed yet" },
        ],
        footnote: c.contentHash ? `Reference ${c.contentHash}. This code is made from the exact wording and details above.` : undefined,
        filename: `MYUKCHEF-event-contract-E-${c.id}.pdf`,
    };
}
