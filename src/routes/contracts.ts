import { Router, type Request, type Response, type NextFunction } from "express";
import { eq } from "drizzle-orm";
import { db } from "../db";
import { chefs, users } from "../db/schema";
import { accessOf } from "../lib/adminAccess";
import { getUserId, isValidEmail, requireAdmin } from "../lib/auth";
import * as c from "../lib/contracts";
import { rateLimit } from "../lib/rateLimit";

/**
 * Chef contracts. Admins who look after chefs can run the checks and send contracts; only a Super Admin
 * can write a contract or choose who signs it. The CEO and lawyer sign from a private emailed link.
 */
const router = Router();
const run = (fn: (req: Request, res: Response) => Promise<unknown>) => async (req: Request, res: Response, next: NextFunction) => {
    try { res.json((await fn(req, res)) ?? { ok: true }); } catch (error) { next(error); }
};
const me = async (req: Request) => (await db.select({ name: users.name, email: users.email }).from(users).where(eq(users.id, getUserId(req))).limit(1))[0]!;
const superOnly = async (req: Request, res: Response, next: NextFunction) => {
    if ((await accessOf(getUserId(req))).isSuper) return next();
    res.status(403).json({ error: "Only a Super Admin can change the contract." });
};
const myChefId = async (req: Request) => {
    const userId = getUserId(req);
    if (!userId) throw Object.assign(new Error("Please sign in"), { status: 401 });
    const [chef] = await db.select({ id: chefs.id }).from(chefs).where(eq(chefs.userId, userId)).limit(1);
    if (!chef) throw Object.assign(new Error("Chef profile not found"), { status: 404 });
    return chef.id;
};

// The chef's own contract
router.get("/me", run(async (req) => ({ contract: await c.myContract(await myChefId(req), req.query.reading === "1") })));
router.post("/me/:id/sign", rateLimit(10, 60_000), run(async (req) => c.signMine(await myChefId(req), Number(req.params.id), req.body ?? {}, req.ip, req.get("user-agent"))));

// MYUKCHEF's signatories, from their emailed link
router.get("/sign/:token", rateLimit(30, 60_000), run((req) => c.viewByToken(String(req.params.token))));
router.post("/sign/:token", rateLimit(10, 60_000), run((req) => c.signByToken(String(req.params.token), req.body ?? {}, req.ip)));

// One chef's checks and contract
router.get("/chefs", requireAdmin, run(() => c.contractStates()));
router.get("/chefs/:chefId", requireAdmin, run((req) => c.chefOnboarding(Number(req.params.chefId))));
router.put("/chefs/:chefId/checks", requireAdmin, run(async (req) => c.setCheck(Number(req.params.chefId), req.body?.key, req.body?.done === true, (await me(req)).name)));
router.post("/chefs/:chefId/send", requireAdmin, run(async (req) => c.sendToChef(Number(req.params.chefId), (await me(req)).name)));
router.post("/chefs/:chefId/withdraw", requireAdmin, run((req) => c.withdrawFromChef(Number(req.params.chefId))));

// The contract itself
router.get("/", requireAdmin, run(async (req) => ({ ...(await c.listContracts({ email: (await me(req)).email })), canManage: (await accessOf(getUserId(req))).isSuper })));
router.post("/", requireAdmin, superOnly, run(async (req, res) => { res.status(201); return c.createContract(req.body?.from, (await me(req)).name); }));
router.put("/:id", requireAdmin, superOnly, run((req) => c.updateContract(Number(req.params.id), req.body ?? {})));
router.delete("/:id", requireAdmin, superOnly, run((req) => c.deleteContract(Number(req.params.id))));
router.post("/:id/archive", requireAdmin, superOnly, run((req) => c.archiveContract(Number(req.params.id), req.body?.archived !== false)));
router.put("/:id/signatories", requireAdmin, superOnly, run((req) => c.saveSignatories(Number(req.params.id), req.body?.signatories, isValidEmail)));
router.post("/:id/signatories/:role/ask", requireAdmin, superOnly, run((req) => c.askToSign(Number(req.params.id), String(req.params.role))));
router.post("/:id/signatories/:role/sign", requireAdmin, run(async (req) => c.signAsAdmin(Number(req.params.id), String(req.params.role), (await me(req)).email, req.body ?? {}, req.ip)));

export default router;
