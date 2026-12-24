import { Router } from "express";
import { db } from "../db";
import { discounts, users } from "../db/schema";
import { eq, and, gt, isNull, or } from "drizzle-orm";
import { getUserId, isAdmin, requireAdmin } from "../lib/auth";
import { validateDiscount } from "../lib/pricing";
import { rateLimit } from "../lib/rateLimit";

const router = Router();
// Codes are short words, so guessing them quickly is stopped.
const codeLimit = rateLimit(20, 60_000, "Too many tries. Please wait a minute and try again.");
const refuse = (message: string) => Object.assign(new Error(message), { status: 400 });
const isDuplicate = (error: { code?: string; cause?: { code?: string } }) => (error.cause?.code ?? error.code) === "ER_DUP_ENTRY";

/** The discount an admin typed, checked: a minus or an over-100% discount would give wrong totals. */
function discountFrom(body: Record<string, unknown>) {
    const code = String(body?.code ?? "").trim().toUpperCase();
    const value = Number(body?.value);
    const minOrderAmount = Number(body?.minOrderAmount) || 0;
    const expiryDate = body?.expiryDate ? new Date(String(body.expiryDate)) : null;
    if (!/^[A-Z0-9_-]{3,40}$/.test(code)) throw refuse("The code needs 3 to 40 letters, numbers, dashes or underscores.");
    if (body.type !== "percentage" && body.type !== "fixed") throw refuse("Choose a percentage or an amount off.");
    if (!Number.isFinite(value) || value <= 0 || value > (body.type === "percentage" ? 100 : 1000)) throw refuse(body.type === "percentage" ? "The discount must be between 1% and 100%." : "The discount must be between £0.01 and £1,000.");
    if (minOrderAmount < 0) throw refuse("The minimum order can't be less than £0.");
    if (expiryDate && Number.isNaN(expiryDate.getTime())) throw refuse("Please check the expiry date.");
    return { code, type: body.type, value, minOrderAmount, isFirstOrderOnly: !!body.isFirstOrderOnly, expiryDate };
}

// GET /api/discounts (Admin only)
router.get("/", async (req, res) => {
    try {
        const userId = getUserId(req);
        if (!userId) return res.status(401).json({ error: "Unauthorized" });

        const [user] = await db.select().from(users).where(eq(users.id, userId)).limit(1);
        if (!user || !(await isAdmin(user.id, "discounts"))) {
            return res.status(403).json({ error: "Forbidden: Admins only" });
        }

        const allDiscounts = await db.select().from(discounts);
        res.json(allDiscounts);
    } catch (error) {
        console.error("Get discounts error:", error);
        res.status(500).json({ error: "Internal server error" });
    }
});

// GET /api/discounts/public (Publicly visible active discounts)
router.get("/public", async (req, res) => {
    try {
        const activeDiscounts = await db.select()
            .from(discounts)
            .where(and(eq(discounts.isActive, true), or(isNull(discounts.expiryDate), gt(discounts.expiryDate, new Date()))));
        res.json(activeDiscounts);
    } catch (error) {
        res.status(500).json({ error: "Failed to fetch public discounts" });
    }
});

// POST /api/discounts (Admin only)
router.post("/", async (req, res) => {
    try {
        const userId = getUserId(req);
        const [user] = await db.select().from(users).where(eq(users.id, userId)).limit(1);
        if (!user || !(await isAdmin(user.id, "discounts"))) {
            return res.status(403).json({ error: "Forbidden: Admins only" });
        }

        const [{ id: newDiscountId }] = await db.insert(discounts).values(discountFrom(req.body)).$returningId();
        const [newDiscount] = await db.select().from(discounts).where(eq(discounts.id, newDiscountId)).limit(1);

        res.status(201).json(newDiscount);
    } catch (error: any) {
        if (error.status) return res.status(error.status).json({ error: error.message });
        if (isDuplicate(error)) return res.status(400).json({ error: "There's already a discount with that code." });
        console.error("Create discount error:", error);
        res.status(500).json({ error: "Internal server error" });
    }
});

// PATCH /api/discounts/:id/toggle (Admin only)
router.patch("/:id/toggle", async (req, res) => {
    try {
        const userId = getUserId(req);
        if (!userId) return res.status(401).json({ error: "Unauthorized" });

        const [user] = await db.select().from(users).where(eq(users.id, userId)).limit(1);
        if (!user || !(await isAdmin(user.id, "discounts"))) {
            return res.status(403).json({ error: "Forbidden: Admins only" });
        }

        const { id } = req.params;
        const { isActive } = req.body;
        await db.update(discounts)
            .set({ isActive })
            .where(eq(discounts.id, Number(id)));
        const [updated] = await db.select().from(discounts).where(eq(discounts.id, Number(id))).limit(1);
        res.json(updated);
    } catch (error) {
        console.error("Toggle discount error:", error);
        res.status(500).json({ error: "Failed to toggle discount" });
    }
});

// PUT /api/discounts/:id (Admin only)
router.put("/:id", async (req, res) => {
    try {
        const userId = getUserId(req);
        if (!userId) return res.status(401).json({ error: "Unauthorized" });

        const [user] = await db.select().from(users).where(eq(users.id, userId)).limit(1);
        if (!user || !(await isAdmin(user.id, "discounts"))) {
            return res.status(403).json({ error: "Forbidden: Admins only" });
        }

        const { id } = req.params;
        await db.update(discounts)
            .set(discountFrom(req.body))
            .where(eq(discounts.id, Number(id)));
        const [updated] = await db.select().from(discounts).where(eq(discounts.id, Number(id))).limit(1);
        if (!updated) return res.status(404).json({ error: "Discount not found" });

        res.json(updated);
    } catch (error: any) {
        if (error.status) return res.status(error.status).json({ error: error.message });
        if (isDuplicate(error)) return res.status(400).json({ error: "There's already a discount with that code." });
        console.error("Update discount error:", error);
        res.status(500).json({ error: "Internal server error" });
    }
});

// GET /api/discounts/validate/:code?amount=
router.get("/validate/:code", codeLimit, async (req, res) => {
    try {
        const discount = await validateDiscount(String(req.params.code), Number(req.query.amount) || 0, getUserId(req));
        res.json({ code: discount.code, type: discount.type, value: discount.value });
    } catch (error: any) {
        if (error.status) return res.status(error.status).json({ error: error.message });
        console.error("Validate discount error:", error);
        res.status(500).json({ error: "Internal server error" });
    }
});

// DELETE /api/discounts/:id
router.delete("/:id", requireAdmin, async (req, res, next) => {
    try {
        await db.delete(discounts).where(eq(discounts.id, Number(req.params.id)));
        res.json({ message: "Discount deleted" });
    } catch (error) { next(error); }
});

export const discountsRouter = router;
