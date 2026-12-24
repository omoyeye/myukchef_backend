import crypto from "crypto";
import { and, desc, eq, inArray, isNotNull, isNull, sql } from "drizzle-orm";
import { db } from "../db";
import { chefChecks, chefCompliance, chefContracts, chefs, contracts, contractSignatories, siteSettings, users, type ContractSnapshot } from "../db/schema";
import { getPayoutRules } from "./chefPayouts";
import { contractTemplate } from "./contractTemplate";
import { hasVerifiedHygiene } from "./credentials";
import { getBrand, sendTemplateEmail } from "./mail";
import { notifyAdmins, notifyChef } from "./notify";
import { withTemplate } from "./templates";

/**
 * The contract every new chef signs before they can be approved.
 *
 * 1. An admin writes a version. The admin, the CEO and the lawyer each sign it themselves, from their
 *    own login or from a private link emailed to them. Nobody can sign for someone else.
 * 2. Once a chef has passed every check, an admin sends them that signed version.
 * 3. The chef signs, and only then can they be approved.
 */
export const SIGNATORY_ROLES = { admin: "For MYUKCHEF", ceo: "Chief Executive", lawyer: "Legal adviser" } as const;
type Role = keyof typeof SIGNATORY_ROLES;
const ROLES = Object.keys(SIGNATORY_ROLES) as Role[];
export const MANUAL_CHECKS = {
    identity: "Seen photo ID that matches their name",
    right_to_work: "Checked their right to work in the UK",
    council: "Checked their food business is registered with the council",
} as const;
const LINK_DAYS = 14;
const SITE_URL = (process.env.SITE_URL || "https://myukchef.com").replace(/\/$/, "");
const fail = (message: string, status = 400) => Object.assign(new Error(message), { status });
const sha = (text: string) => crypto.createHash("sha256").update(text).digest("hex");
const clean = (v: unknown, max: number) => (typeof v === "string" ? v.trim().slice(0, max) : "");
const sameName = (a: string, b: string) => { const n = (s: string) => s.normalize("NFKD").replace(/[^\p{L}]+/gu, " ").trim().toLowerCase(); return n(a) === n(b); };

type Contract = typeof contracts.$inferSelect;
type Clauses = Contract["clauses"];
/** A fingerprint of the exact words, kept with every signature. */
export const fingerprint = (c: { title: string; company: string | null; clauses: Clauses }) => sha([c.title, c.company ?? "", ...c.clauses.flatMap((x) => [x.heading, x.text])].join("\n"));

async function companyLine() {
    const [row] = await db.select().from(siteSettings).where(eq(siteSettings.key, "company_info")).limit(1);
    const legalName = (row?.value as { legalName?: string } | undefined)?.legalName?.trim();
    return { ready: !!legalName, line: legalName ? (await getBrand()).legal : (await getBrand()).name };
}

const one = async (id: number) => {
    const [row] = Number.isInteger(id) ? await db.select().from(contracts).where(eq(contracts.id, id)).limit(1) : [];
    if (!row) throw fail("Contract not found", 404);
    return row;
};
const signatoriesOf = (id: number) => db.select().from(contractSignatories).where(eq(contractSignatories.contractId, id));
const copiesOf = async (id: number) => Number((await db.select({ n: sql<number>`count(*)` }).from(chefContracts).where(eq(chefContracts.contractId, id)))[0]!.n);

export async function listContracts(viewer: { email: string }) {
    const rows = await db.select().from(contracts).orderBy(desc(contracts.id));
    const people = await db.select().from(contractSignatories);
    const counts = await db.select({ contractId: chefContracts.contractId, status: chefContracts.status, n: sql<number>`count(*)` }).from(chefContracts).groupBy(chefContracts.contractId, chefContracts.status);
    const current = await currentContract();
    return {
        companyReady: (await companyLine()).ready,
        contracts: rows.map((c) => ({
            ...c,
            state: c.archivedAt ? "archived" : c.id === current?.id ? "in_use" : c.readyAt ? "signed" : "draft",
            sent: counts.filter((x) => x.contractId === c.id && x.status !== "withdrawn").reduce((s, x) => s + Number(x.n), 0),
            signed: Number(counts.find((x) => x.contractId === c.id && x.status === "signed")?.n ?? 0),
            locked: counts.some((x) => x.contractId === c.id),
            signatories: ROLES.map((role) => {
                const p = people.find((x) => x.contractId === c.id && x.role === role);
                return { role, label: SIGNATORY_ROLES[role], name: p?.name ?? "", jobTitle: p?.jobTitle ?? "", email: p?.email ?? "", askedAt: p?.askedAt ?? null, signature: p?.signature ?? null, signedAt: p?.signedAt ?? null, isYou: !!p && p.email === viewer.email };
            }),
        })),
    };
}

export async function createContract(from: unknown, by: string) {
    const { line } = await companyLine();
    let title = "Chef contract", clauses: Clauses, people: (typeof contractSignatories.$inferSelect)[] = [];
    if (from) {
        const source = await one(Number(from));
        ({ title, clauses } = source);
        people = await signatoriesOf(source.id);
    } else {
        const rules = await getPayoutRules();
        clauses = contractTemplate({ commission: rules.percent, confirmHours: rules.autoConfirmHours });
    }
    const [{ id }] = await db.insert(contracts).values({ title, clauses, company: line, createdBy: by.slice(0, 255) }).$returningId();
    // The same people are asked to sign the new version, but their old signatures don't carry over.
    for (const p of people) await db.insert(contractSignatories).values({ contractId: id, role: p.role, name: p.name, jobTitle: p.jobTitle, email: p.email });
    return one(id);
}

const UNSIGNED = { signature: null, signedAt: null, signedIp: null, contentHash: null, tokenHash: null, tokenExpiresAt: null, askedAt: null };

export async function updateContract(id: number, body: Record<string, unknown>) {
    const contract = await one(id);
    if (await copiesOf(id)) throw fail("Chefs have already been sent this version, so it can't change. Make a new version instead.");
    const title = clean(body.title, 150);
    const clauses = (Array.isArray(body.clauses) ? body.clauses : []).slice(0, 60).map((c) => ({ heading: clean(c?.heading, 200), text: clean(c?.text, 6000) }));
    if (!title) throw fail("Give the contract a title.");
    if (!clauses.length || clauses.some((c) => !c.heading || !c.text)) throw fail("Every section needs a heading and some text.");
    const { line } = await companyLine();
    if (fingerprint(contract) === fingerprint({ title, clauses, company: line })) return { signaturesRemoved: false };
    const had = (await signatoriesOf(id)).some((p) => p.signedAt || p.askedAt);
    await db.update(contracts).set({ title, clauses, company: line, readyAt: null, updatedAt: new Date() }).where(eq(contracts.id, id));
    await db.update(contractSignatories).set(UNSIGNED).where(eq(contractSignatories.contractId, id));
    return { signaturesRemoved: had };
}

export async function saveSignatories(id: number, list: unknown, validEmail: (e: string) => boolean) {
    await one(id);
    if (await copiesOf(id)) throw fail("Chefs have already been sent this version. Make a new version to change who signs.");
    const people = ROLES.map((role) => {
        const p = (Array.isArray(list) ? list : []).find((x) => x?.role === role);
        return { role, name: clean(p?.name, 150), jobTitle: clean(p?.jobTitle, 150) || null, email: clean(p?.email, 255).toLowerCase() };
    });
    if (people.some((p) => !p.name || !validEmail(p.email))) throw fail("Add a name and email for the admin, the CEO and the lawyer.");
    const lawyer = people.find((p) => p.role === "lawyer")!;
    if (people.some((p) => p.role !== "lawyer" && p.email === lawyer.email)) throw fail("The lawyer needs to be a different person, with their own email.");
    const before = await signatoriesOf(id);
    for (const p of people) {
        const old = before.find((x) => x.role === p.role);
        if (!old) await db.insert(contractSignatories).values({ contractId: id, ...p });
        // A signature belongs to the person who made it, so changing the person removes it.
        else if (old.name !== p.name || old.email !== p.email || old.jobTitle !== p.jobTitle) {
            await db.update(contractSignatories).set({ ...p, ...UNSIGNED }).where(eq(contractSignatories.id, old.id));
            await db.update(contracts).set({ readyAt: null }).where(eq(contracts.id, id));
        }
    }
}

/** Nobody signs until the contract names the company it's made with. */
async function readyToSign(contract: Contract) {
    if (contract.archivedAt) throw fail("This version is archived.");
    const company = await companyLine();
    if (!company.ready) throw fail("Add MYUKCHEF's registered company name under Settings first. The contract has to name the company.");
    if (contract.company === company.line) return contract;
    if ((await signatoriesOf(contract.id)).some((p) => p.signedAt)) return contract;
    await db.update(contracts).set({ company: company.line }).where(eq(contracts.id, contract.id));
    return { ...contract, company: company.line };
}

const signatory = async (contractId: number, role: string) => {
    const person = (await signatoriesOf(contractId)).find((p) => p.role === role);
    if (!person) throw fail("Add who will sign first.");
    return person;
};

export async function askToSign(contractId: number, role: string) {
    const contract = await readyToSign(await one(contractId));
    const person = await signatory(contractId, role);
    if (person.signedAt) throw fail(`${person.name} has already signed.`);
    const token = crypto.randomBytes(32).toString("hex");
    const sent = await sendTemplateEmail("contract.sign_request", person.email, { name: person.name, title: contract.title }, { button: { label: "Read and sign", url: `${SITE_URL}/contract/sign/${token}` } })
        .catch((e) => { console.error("Contract email failed:", e); return false; });
    if (!sent) throw fail("The email couldn't be sent. Check your email settings under Payments and keys, then try again.");
    await db.update(contractSignatories).set({ tokenHash: sha(token), tokenExpiresAt: new Date(Date.now() + LINK_DAYS * 86_400_000), askedAt: new Date() }).where(eq(contractSignatories.id, person.id));
}

async function addSignature(contract: Contract, person: typeof contractSignatories.$inferSelect, body: { name?: unknown; agree?: unknown }, ip: string | undefined) {
    if (person.signedAt) throw fail("You've already signed this contract.");
    const signature = clean(body.name, 150);
    if (body.agree !== true) throw fail("Please confirm you've read the contract and agree to sign it.");
    if (!sameName(signature, person.name)) throw fail(`Type your full name as it's written here: ${person.name}`);
    await db.update(contractSignatories).set({ signature, signedAt: new Date(), signedIp: ip?.slice(0, 60) ?? null, contentHash: fingerprint(contract), tokenHash: null, tokenExpiresAt: null })
        .where(and(eq(contractSignatories.id, person.id), isNull(contractSignatories.signedAt)));
    const people = await signatoriesOf(contract.id);
    if (ROLES.every((r) => people.some((p) => p.role === r && p.signedAt))) {
        await db.update(contracts).set({ readyAt: new Date() }).where(eq(contracts.id, contract.id));
        await withTemplate("admin.contract_ready", { title: contract.title }, () => notifyAdmins("The chef contract is ready", `${contract.title} has all three signatures and can be sent to chefs.`, "/admin/chefs?tab=contract"));
    }
}

/** An admin signs their own line while signed in with the email it was given. */
export async function signAsAdmin(contractId: number, role: string, email: string, body: Record<string, unknown>, ip?: string) {
    const contract = await readyToSign(await one(contractId));
    const person = await signatory(contractId, role);
    if (person.email !== email.toLowerCase()) throw fail(`Only ${person.name} can sign here. Email them a link instead.`, 403);
    await addSignature(contract, person, body, ip);
}

async function byToken(token: string) {
    const [person] = /^[0-9a-f]{64}$/.test(token) ? await db.select().from(contractSignatories).where(eq(contractSignatories.tokenHash, sha(token))).limit(1) : [];
    if (!person || !person.tokenExpiresAt || person.tokenExpiresAt < new Date()) throw fail("This link has expired or has already been used. Ask MYUKCHEF for a new one.", 404);
    return { person, contract: await one(person.contractId) };
}
export async function viewByToken(token: string) {
    const { person, contract } = await byToken(token);
    const others = (await signatoriesOf(contract.id)).filter((p) => p.signedAt);
    return { title: contract.title, company: contract.company, clauses: contract.clauses, you: { name: person.name, jobTitle: person.jobTitle, role: SIGNATORY_ROLES[person.role as Role] }, signatures: others.map(publicSignature) };
}
export async function signByToken(token: string, body: Record<string, unknown>, ip?: string) {
    const { person, contract } = await byToken(token);
    if (contract.archivedAt) throw fail("This contract is no longer in use.");
    await addSignature(contract, person, body, ip);
}
const publicSignature = (p: typeof contractSignatories.$inferSelect) => ({ role: SIGNATORY_ROLES[p.role as Role], name: p.name, jobTitle: p.jobTitle, signature: p.signature!, signedAt: p.signedAt!.toISOString() });

export async function archiveContract(id: number, archived: boolean) {
    await one(id);
    await db.update(contracts).set({ archivedAt: archived ? new Date() : null }).where(eq(contracts.id, id));
}
export async function deleteContract(id: number) {
    await one(id);
    if (await copiesOf(id)) throw fail("Chefs have been sent this version, so it's kept as a record. You can archive it instead.");
    await db.delete(contracts).where(eq(contracts.id, id));
}

/** The version new chefs are sent: the latest one with every signature that isn't archived. */
export async function currentContract() {
    const [row] = await db.select().from(contracts).where(and(isNotNull(contracts.readyAt), isNull(contracts.archivedAt))).orderBy(desc(contracts.readyAt), desc(contracts.id)).limit(1);
    return row ?? null;
}

// ===== A chef's checks and their copy =====
const isAdult = (dob: string | null | undefined) => {
    const born = dob ? new Date(`${dob}T00:00:00Z`) : null;
    if (!born || Number.isNaN(born.getTime())) return false;
    const limit = new Date();
    limit.setUTCFullYear(limit.getUTCFullYear() - 18);
    return born <= limit;
};

export async function checklist(chefId: number) {
    const [details] = await db.select().from(chefCompliance).where(eq(chefCompliance.chefId, chefId)).limit(1);
    const manual = await db.select().from(chefChecks).where(eq(chefChecks.chefId, chefId));
    const items = [
        { key: "details", label: "Safety, tax and payout details complete and verified", done: !!details?.verifiedAt, manual: false, by: null as string | null, at: details?.verifiedAt ?? null },
        { key: "age", label: "Aged 18 or over", done: isAdult(details?.dateOfBirth), manual: false, by: null, at: null },
        { key: "hygiene", label: "Food hygiene certificate verified and in date", done: await hasVerifiedHygiene(chefId), manual: false, by: null, at: null },
        ...Object.entries(MANUAL_CHECKS).map(([key, label]) => {
            const row = manual.find((m) => m.check === key);
            return { key, label, done: !!row, manual: true, by: row?.checkedBy ?? null, at: row?.checkedAt ?? null };
        }),
    ];
    return { items, passed: items.every((i) => i.done) };
}

export async function setCheck(chefId: number, key: unknown, done: boolean, by: string) {
    if (typeof key !== "string" || !(key in MANUAL_CHECKS)) throw fail("Unknown check");
    const [chef] = await db.select({ id: chefs.id }).from(chefs).where(eq(chefs.id, chefId)).limit(1);
    if (!chef) throw fail("Chef not found", 404);
    await db.delete(chefChecks).where(and(eq(chefChecks.chefId, chefId), eq(chefChecks.check, key)));
    if (done) await db.insert(chefChecks).values({ chefId, check: key, checkedBy: by.slice(0, 255) });
}

const copySummary = (c: typeof chefContracts.$inferSelect | null | undefined) => (c ? { id: c.id, contractId: c.contractId, status: c.status, sentAt: c.sentAt, sentBy: c.sentBy, viewedAt: c.viewedAt, signature: c.signature, signedAt: c.signedAt } : null);
const latestCopy = async (chefId: number) => (await db.select().from(chefContracts).where(and(eq(chefContracts.chefId, chefId), inArray(chefContracts.status, ["sent", "signed"]))).orderBy(desc(chefContracts.id)).limit(1))[0] ?? null;

/** Every chef's latest contract, for the chef list. */
export async function contractStates() {
    const rows = await db.select({ id: chefContracts.id, chefId: chefContracts.chefId, status: chefContracts.status, sentAt: chefContracts.sentAt, signedAt: chefContracts.signedAt }).from(chefContracts)
        .where(inArray(chefContracts.status, ["sent", "signed"])).orderBy(chefContracts.id);
    return Object.fromEntries(rows.map((r) => [r.chefId, r]));
}
export async function chefOnboarding(chefId: number) {
    const current = await currentContract();
    return { ...(await checklist(chefId)), contract: copySummary(await latestCopy(chefId)), hasCurrent: !!current, currentId: current?.id ?? null };
}

/** What still stops a chef being approved, or null when nothing does. */
export async function approvalBlocker(chefId: number) {
    const { items, passed } = await checklist(chefId);
    if (!passed) return `Finish their checks first: ${items.filter((i) => !i.done).map((i) => i.label.charAt(0).toLowerCase() + i.label.slice(1)).join("; ")}.`;
    if (!(await hasSigned(chefId))) return "They need to sign their contract before you can approve them.";
    return null;
}
export const hasSigned = async (chefId: number) => (await db.select({ id: chefContracts.id }).from(chefContracts).where(and(eq(chefContracts.chefId, chefId), eq(chefContracts.status, "signed"))).limit(1)).length > 0;

export async function sendToChef(chefId: number, by: string) {
    const [chef] = await db.select({ chef: chefs, name: users.name }).from(chefs).innerJoin(users, eq(users.id, chefs.userId)).where(eq(chefs.id, chefId)).limit(1);
    if (!chef) throw fail("Chef not found", 404);
    const contract = await currentContract();
    if (!contract) throw fail("There's no signed contract to send yet. The admin, CEO and lawyer need to sign it first.");
    const { passed } = await checklist(chefId);
    // Chefs who were approved before contracts existed can be sent one at any time.
    if (!passed && chef.chef.status !== "approved") throw fail("Finish every check before sending the contract.");
    const signed = await db.select({ id: chefContracts.id }).from(chefContracts).where(and(eq(chefContracts.chefId, chefId), eq(chefContracts.contractId, contract.id), eq(chefContracts.status, "signed"))).limit(1);
    if (signed.length) throw fail("They've already signed this version.");
    const [details] = await db.select().from(chefCompliance).where(eq(chefCompliance.chefId, chefId)).limit(1);
    const people = await signatoriesOf(contract.id);
    const snapshot: ContractSnapshot = {
        title: contract.title, company: contract.company ?? "MYUKCHEF", clauses: contract.clauses,
        signatures: ROLES.map((r) => publicSignature(people.find((p) => p.role === r)!)),
        chef: { legalName: details?.legalName?.trim() || chef.name, tradingName: chef.chef.displayName, address: [details?.addressLine, details?.city, details?.postcode].filter(Boolean).join(", ") },
    };
    await db.update(chefContracts).set({ status: "withdrawn" }).where(and(eq(chefContracts.chefId, chefId), eq(chefContracts.status, "sent")));
    await db.insert(chefContracts).values({ chefId, contractId: contract.id, snapshot, contentHash: fingerprint(contract), sentBy: by.slice(0, 255) });
    await withTemplate("chef.contract_sent", {}, () => notifyChef(chefId, "Your chef contract is ready to sign", "You've passed our checks. Read and sign your contract in the Chef Portal, and we'll do the final approval.", "/chef/dashboard?tab=contract", "status_update"));
}

export async function withdrawFromChef(chefId: number) {
    const [r] = await db.update(chefContracts).set({ status: "withdrawn" }).where(and(eq(chefContracts.chefId, chefId), eq(chefContracts.status, "sent")));
    if (!r.affectedRows) throw fail("There's no unsigned contract to withdraw.");
}

export async function myContract(chefId: number, reading = false) {
    const copy = await latestCopy(chefId);
    if (!copy) return null;
    if (reading && !copy.viewedAt) await db.update(chefContracts).set({ viewedAt: new Date() }).where(eq(chefContracts.id, copy.id));
    return { ...copySummary(copy)!, ...copy.snapshot };
}

export async function signMine(chefId: number, copyId: number, body: Record<string, unknown>, ip?: string, device?: string) {
    const [copy] = await db.select().from(chefContracts).where(and(eq(chefContracts.id, copyId), eq(chefContracts.chefId, chefId))).limit(1);
    if (!copy) throw fail("Contract not found", 404);
    if (copy.status !== "sent") throw fail(copy.status === "signed" ? "You've already signed this contract." : "This contract was replaced. Refresh the page to see the latest one.");
    if (body.agree !== true) throw fail("Please confirm you've read the contract and agree to it.");
    const signature = clean(body.name, 150);
    if (!sameName(signature, copy.snapshot.chef.legalName)) throw fail(`Type your full legal name as it's written in the contract: ${copy.snapshot.chef.legalName}`);
    const [r] = await db.update(chefContracts).set({ status: "signed", signature, signedAt: new Date(), signedIp: ip?.slice(0, 60) ?? null, signedDevice: device?.slice(0, 300) ?? null })
        .where(and(eq(chefContracts.id, copyId), eq(chefContracts.status, "sent")));
    if (!r.affectedRows) throw fail("This contract has just changed. Refresh the page and try again.");
    const chefName = copy.snapshot.chef.tradingName;
    await withTemplate("admin.contract_signed", { chefName }, () => notifyAdmins(`${chefName} signed their contract`, "They've passed every check and signed. You can now approve them.", "/admin/chefs"));
}
