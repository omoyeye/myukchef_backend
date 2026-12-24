import { Router } from "express";
import { accessOf, allows } from "../lib/adminAccess";
import { getUserId, requireAuth } from "../lib/auth";
import { isWritingKind, writeText, WRITING_KINDS } from "../lib/claude";
import { rateLimit } from "../lib/rateLimit";

/**
 * "Write with AI" in the admin portal. Each kind of text needs the same menu as the screen it's on.
 * Nothing is saved here: the admin sees the wording first and chooses whether to use it.
 */
const router = Router();
const str = (v: unknown, max: number) => (typeof v === "string" ? v.trim().slice(0, max) : "");
/** Email addresses, phone numbers, postcodes and links are taken out before anything leaves MYUKCHEF. */
const withoutContacts = (t: string) => t
    .replace(/[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+/g, "[email]")
    .replace(/https?:\/\/\S+/gi, "[link]")
    .replace(/\+?\d[\d\s().-]{8,}\d/g, "[number]")
    .replace(/\b[A-Z]{1,2}\d[A-Z\d]?\s*\d[A-Z]{2}\b/gi, "[postcode]");

router.post("/write", requireAuth, rateLimit(20, 60_000, "That's a lot of AI requests at once. Wait a minute, then try again."), async (req, res, next) => {
    try {
        const { kind } = req.body ?? {};
        if (!isWritingKind(kind)) return res.status(400).json({ error: "Unknown kind of text" });
        const area = WRITING_KINDS[kind].area;
        if (!allows(await accessOf(getUserId(req)), Array.isArray(area) ? [...area] : (area as string))) return res.status(403).json({ error: "Forbidden" });
        const keep = kind === "support" ? withoutContacts : (t: string) => t;
        res.json(await writeText(kind, {
            text: keep(str(req.body.text, 8000)),
            request: keep(str(req.body.request, 1000)),
            background: keep(str(req.body.background, 4000)),
            vars: (Array.isArray(req.body.vars) ? req.body.vars : []).filter((v: unknown): v is string => typeof v === "string" && /^[a-zA-Z]\w{0,40}$/.test(v)).slice(0, 40),
            max: Number(req.body.max) || undefined,
        }));
    } catch (error) { next(error); }
});

export default router;
