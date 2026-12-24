import { and, eq, inArray } from "drizzle-orm";
import { db } from "../db";
import { chefs, deliveries, drivers, users } from "../db/schema";
import { notify, notifyChef } from "./notify";
import { withTemplate } from "./templates";

/**
 * A chef who adds a driver answers for them. What they agreed to, who agreed and when is kept on the
 * driver, and copied onto each delivery as it's given out, so the record still shows it if the chef
 * later stops vouching for them or an account closes.
 */
type Driver = typeof drivers.$inferSelect;
export interface Vouch { chefId: number; chefName: string; name: string | null; at: string; version: string }

/** Never change a version's wording once it has been used: add a new one. */
export const VOUCH_VERSION = "2026-12";
export const VOUCH_TERMS: Record<string, string[]> = {
    "2026-12": [
        "I know this person and have checked who they are.",
        "I've checked they have the right to work in the UK, and the licence and insurance their vehicle needs for deliveries.",
        "I accept responsibility for the deliveries they make through MYUKCHEF while I vouch for them, and I'll help MYUKCHEF, insurers and the authorities with any complaint, claim or legal matter about those deliveries.",
        "I'll tell MYUKCHEF straight away if any of this changes.",
    ],
};
export const VOUCH_NEEDED = "Please confirm you know this driver and accept responsibility for their deliveries.";
const fail = (status: number, message: string) => Object.assign(new Error(message), { status });

export async function newVouch(chef: Pick<typeof chefs.$inferSelect, "userId">) {
    const [user] = await db.select({ name: users.name }).from(users).where(eq(users.id, chef.userId)).limit(1);
    return { vouchedAt: new Date(), vouchedByName: user?.name?.slice(0, 120) ?? null, vouchVersion: VOUCH_VERSION };
}

export async function vouchOf(driver: Driver): Promise<Vouch | null> {
    if (!driver.referredByChefId || !driver.vouchedAt) return null;
    const [chef] = await db.select({ name: chefs.displayName }).from(chefs).where(eq(chefs.id, driver.referredByChefId)).limit(1);
    if (!chef) return null;
    return { chefId: driver.referredByChefId, chefName: chef.name, name: driver.vouchedByName, at: driver.vouchedAt.toISOString(), version: driver.vouchVersion ?? VOUCH_VERSION };
}

export const vouchLine = (vouch: Vouch | null) => (vouch ? `Vouched for by ${vouch.chefName}${vouch.name && vouch.name !== vouch.chefName ? ` (${vouch.name})` : ""}, who accepts responsibility for this driver.` : null);

/** Ends it from either side. Not while the driver has a job, so nobody drops out of one part-way. */
export async function endVouch(driver: Driver, by: "chef" | "driver") {
    const chefId = driver.referredByChefId!;
    const [busy] = await db.select({ id: deliveries.id }).from(deliveries).where(and(eq(deliveries.driverId, driver.id), inArray(deliveries.status, ["assigned", "picked_up"]))).limit(1);
    if (busy) throw fail(400, by === "chef" ? "They have a delivery at the moment. Try again once it's finished." : "Finish your current delivery first.");
    // Without a chef behind them, a driver MYUKCHEF hasn't approved goes offline until it does.
    await db.update(drivers).set({ referredByChefId: null, vouchedAt: null, vouchedByName: null, vouchVersion: null, ...(driver.status === "approved" ? {} : { online: false }) }).where(eq(drivers.id, driver.id));
    const [chef] = await db.select({ name: chefs.displayName }).from(chefs).where(eq(chefs.id, chefId)).limit(1);
    const [user] = await db.select({ name: users.name }).from(users).where(eq(users.id, driver.userId)).limit(1);
    if (by === "chef") {
        const chefName = chef?.name ?? "The chef";
        await withTemplate("driver.left_team", { chefName }, () => notify(driver.userId, `You're no longer on ${chefName}'s team`, `${chefName} no longer vouches for you. You can still take jobs from any chef once MYUKCHEF has approved you.`, "/driver?tab=profile", "status_update"));
    } else {
        const driverName = user?.name ?? "A driver";
        await withTemplate("chef.driver_left", { driverName }, () => notifyChef(chefId, `${driverName} left your team`, "You no longer answer for their deliveries. Their past deliveries stay on record.", "/chef/dashboard?tab=orders", "status_update"));
    }
}

const digits = (phone: string | null) => (phone ?? "").replace(/\D/g, "").replace(/^(0044|44|0)/, "");
/** The same UK number however it's written: 07700 900111 and +44 7700 900111 match. */
export const samePhone = (a: string | null, b: string | null) => digits(a).length >= 9 && digits(a) === digits(b);
