import { Router, type NextFunction, type Request, type Response } from "express";
import { eq } from "drizzle-orm";
import { db } from "../db";
import { chefs } from "../db/schema";
import { getUserId, isAdmin, requireAuth } from "../lib/auth";
import * as c from "../lib/eventContracts";
import { rateLimit } from "../lib/rateLimit";

/** The written contract between a chef and a customer for an event. */
const router = Router();
router.use(requireAuth);
const run = (fn: (req: Request) => Promise<unknown>) => async (req: Request, res: Response, next: NextFunction) => {
    try { res.json((await fn(req)) ?? { ok: true }); } catch (error) { next(error); }
};
const chefId = async (req: Request) => {
    const [chef] = await db.select({ id: chefs.id, status: chefs.status }).from(chefs).where(eq(chefs.userId, getUserId(req))).limit(1);
    if (!chef) throw Object.assign(new Error("Chef profile not found"), { status: 404 });
    return chef.id;
};

router.get("/quotes/:quoteId", run(async (req) => c.forChef(await chefId(req), Number(req.params.quoteId))));
router.put("/quotes/:quoteId", run(async (req) => ({ id: await c.saveDraft(await chefId(req), Number(req.params.quoteId), req.body?.clauses) })));
router.post("/quotes/:quoteId/ai", rateLimit(5, 60_000, "You've asked for a few versions in a row. Wait a minute, then try again."), run(async (req) => c.draftWithAi(await chefId(req), Number(req.params.quoteId), req.body ?? {})));
router.post("/quotes/:quoteId/send", rateLimit(10, 60_000), run(async (req) => c.sendContract(await chefId(req), Number(req.params.quoteId), req.body ?? {}, req.ip)));

router.get("/events/:eventId", run(async (req) => c.forEvent(Number(req.params.eventId), { userId: getUserId(req), admin: await isAdmin(getUserId(req), "events") })));
router.post("/:id/sign", rateLimit(10, 60_000), run((req) => c.customerSign(getUserId(req), Number(req.params.id), req.body ?? {}, req.ip)));
router.post("/:id/changes", rateLimit(10, 60_000), run((req) => c.customerAskChange(getUserId(req), Number(req.params.id), req.body?.note)));

export default router;
