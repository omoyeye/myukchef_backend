import crypto from "crypto";
import { afterSignUp, confirmEmail, referralSummary, sendVerificationEmail } from "../lib/accounts";
import { Router } from "express";
import bcrypt from "bcrypt";
import { and, eq, gt } from "drizzle-orm";
import { db } from "../db";
import { users, notifications, passwordResetTokens } from "../db/schema";
import { sendWelcomeEmail, sendPasswordResetEmail } from "../lib/mail";
import { endSessions, getUserId, isValidEmail, MIN_PASSWORD_LENGTH, normaliseEmail, passwordProblem, signToken, requireAuth } from "../lib/auth";
import { accessOf } from "../lib/adminAccess";
import { closureBlocker, erasePersonalData, exportUserData, openCommitments, requestChefClosure } from "../lib/accountData";
import { failureLimit, rateLimit } from "../lib/rateLimit";

const router = Router();

const loginLimit = rateLimit(10, 60_000, "Too many attempts. Please wait a minute and try again.");
const accountLimit = rateLimit(5, 60_000, "Too many attempts. Please wait a minute and try again.");
// Email links are signed, so they can't be guessed; this only stops a page being hammered.
const verifyLimit = rateLimit(20, 60_000, "Too many attempts. Please wait a minute and try again.");

// Guessing one account's password from many places is stopped too.
const wrongPasswords = failureLimit(20, 15 * 60_000);
// Compared when there's no such account, so the reply takes as long either way.
const NOBODY = bcrypt.hashSync(crypto.randomBytes(24).toString("hex"), 10);

const hashResetToken = (token: string) => crypto.createHash("sha256").update(token).digest("hex");

/** What the apps know about the signed-in person. Admins also get their role and menus. */
async function publicUser<T extends { id: number; role: string; password: string }>(user: T) {
    const { password: _password, sessionVersion: _version, ...safe } = user as T & { sessionVersion?: number };
    if (user.role !== "admin") return safe;
    const access = await accessOf(user.id);
    const u = user as unknown as { mustChangePassword?: boolean };
    return { ...safe, isSuperAdmin: access.isSuper, adminRoleName: access.roleName, permissions: access.permissions, mustCompleteProfile: !!u.mustChangePassword };
}
const toSession = async <T extends { id: number; role: string; password: string }>(user: T) => ({ user: await publicUser(user), token: signToken(user.id, (user as T & { sessionVersion?: number }).sessionVersion ?? 0) });

// GET /auth/me
router.get("/me", async (req, res) => {
    try {
        const userId = getUserId(req);
        if (!userId) return res.status(401).json({ error: "Unauthorized" });

        const [user] = await db.select().from(users).where(eq(users.id, userId)).limit(1);
        if (!user) return res.status(401).json({ error: "Unauthorized" });

        res.json({ user: await publicUser(user) });
    } catch (error) {
        console.error("Auth me error:", error);
        res.status(500).json({ error: "Internal server error" });
    }
});

// POST /auth/register
router.post("/register", accountLimit, async (req, res) => {
    try {
        const { password } = req.body;
        const name = String(req.body.name ?? "").trim().slice(0, 100);
        if (req.body.acceptTerms !== true) return res.status(400).json({ error: "Please agree to the Terms and Privacy Policy" });
        const email = normaliseEmail(String(req.body.email ?? ""));

        if (!name || !email || !password) return res.status(400).json({ error: "Missing required fields" });
        if (!isValidEmail(email)) return res.status(400).json({ error: "Invalid email format" });
        const problem = passwordProblem(password);
        if (problem) return res.status(400).json({ error: problem });

        const existing = await db.select({ id: users.id }).from(users).where(eq(users.email, email)).limit(1);
        if (existing.length > 0) return res.status(400).json({ error: "Email already in use" });

        const hashedPassword = await bcrypt.hash(password, 10);
        const [{ id }] = await db.insert(users).values({ name, email, password: hashedPassword, termsAcceptedAt: new Date() }).$returningId();
        const [newUser] = await db.select().from(users).where(eq(users.id, id)).limit(1);

        sendWelcomeEmail(newUser.email, newUser.name).catch((err: unknown) => console.error("Welcome email failed:", err));
        // Their own referral code, who referred them, and the "confirm your email" link.
        await afterSignUp(newUser, req.body.referralCode);

        await db.insert(notifications).values({
            userId: newUser.id,
            type: "welcome",
            title: "Welcome to MYUKCHEF!",
            message: "Explore the menu, meet our chefs and start earning points.",
            link: "/menu",
        }).catch((err: unknown) => console.error("Welcome notification failed:", err));

        res.status(201).json(await toSession(newUser));
    } catch (error) {
        console.error("Register error:", error);
        res.status(500).json({ error: "Internal server error" });
    }
});

// POST /auth/verify-email { token }: the link from the confirmation email
router.post("/verify-email", verifyLimit, async (req, res, next) => {
    try { res.json(await confirmEmail(req.body?.token)); } catch (error) { next(error); }
});

// POST /auth/resend-verification: sends the confirmation email again
router.post("/resend-verification", requireAuth, accountLimit, async (req, res, next) => {
    try {
        const [user] = await db.select().from(users).where(eq(users.id, getUserId(req))).limit(1);
        if (!user) return res.status(404).json({ error: "Account not found" });
        if (user.emailVerifiedAt) return res.json({ sent: false, verified: true });
        await sendVerificationEmail(user);
        res.json({ sent: true });
    } catch (error) { next(error); }
});

// GET /auth/referral: the person's code and how many friends have joined
router.get("/referral", requireAuth, async (req, res, next) => {
    try { res.json(await referralSummary(getUserId(req))); } catch (error) { next(error); }
});

// GET /auth/me/export: everything held about this person, as a file
router.get("/me/export", requireAuth, async (req, res) => {
    res.setHeader("Content-Disposition", 'attachment; filename="myukchef-my-data.json"');
    res.json(await exportUserData(getUserId(req)));
});

// DELETE /auth/me { password }: customers and drivers close their own account; a chef's request goes to the team
router.delete("/me", requireAuth, loginLimit, async (req, res) => {
    const userId = getUserId(req);
    const [user] = await db.select().from(users).where(eq(users.id, userId)).limit(1);
    if (!user) return res.status(404).json({ error: "Account not found" });
    if (!(await bcrypt.compare(String(req.body?.password ?? ""), user.password))) return res.status(401).json({ error: "That password isn't right" });
    if (user.role === "admin") return res.status(400).json({ error: "Please ask a Super Admin to remove your staff account." });
    if (user.role === "chef") {
        // Chefs have customers, payouts and tax records to settle first, so the team finishes it with them.
        await requestChefClosure(userId);
        return res.status(202).json({ requested: true, message: "We've got your request and paused new orders. We'll settle any payouts and close your account within 30 days." });
    }
    if (user.role === "driver") {
        const blocker = await closureBlocker(userId);
        if (blocker) return res.status(409).json({ error: blocker });
    }
    const open = await openCommitments(userId);
    if (open.hasOpenPlan) return res.status(409).json({ error: "Please cancel your active meal plans first" });
    if (open.hasOpenBooking) return res.status(409).json({ error: "You have an event booking in progress. Please cancel it, or contact support if it's been paid" });
    await erasePersonalData(userId);
    await endSessions(userId);
    res.json({ message: "Your account has been deleted" });
});

// POST /auth/login
router.post("/login", loginLimit, async (req, res) => {
    try {
        const email = normaliseEmail(String(req.body.email ?? ""));
        const { password } = req.body;
        // Each portal has its own sign-in page, and each page only accepts its own kind of account.
        const portal = ["customer", "chef", "admin", "driver"].includes(req.body.portal) ? req.body.portal : "customer";
        if (!email || !password) return res.status(400).json({ error: "Missing required fields" });

        if (wrongPasswords.blocked(email)) return res.status(429).json({ error: "Too many wrong passwords. Please wait 15 minutes, or reset your password." });
        const [user] = await db.select().from(users).where(eq(users.email, email)).limit(1);
        const right = await bcrypt.compare(String(password), user?.password ?? NOBODY);
        if (!user || !right) {
            wrongPasswords.failed(email);
            return res.status(401).json({ error: "Invalid email or password" });
        }
        wrongPasswords.clear(email);
        if (user.role !== portal) {
            const message = user.role === "chef" ? "This is a chef account. Please use the chef sign-in page."
                : user.role === "driver" ? "This is a driver account. Please use the driver sign-in page."
                : portal === "driver" ? "This isn't a driver account. Apply to drive with MYUKCHEF first."
                : portal === "admin" ? "This account doesn't have Super Admin access."
                : portal === "chef" ? "This isn't a chef account. Please use the customer sign-in page, or apply to become a chef."
                : "This account can't sign in here. Please use the correct sign-in page.";
            return res.status(403).json({ error: message });
        }
        if (user.role === "admin") {
            if (user.adminSuspendedAt) return res.status(403).json({ error: "Your admin access is suspended. Please contact your Super Admin." });
            // New staff must finish setting up within 24 hours of their invite.
            if (user.mustChangePassword && user.profileDueAt && user.profileDueAt.getTime() < Date.now()) {
                return res.status(403).json({ error: "Your invite has expired. Please ask your Super Admin to send you a new one." });
            }
        }

        res.json(await toSession(user));
    } catch (error) {
        console.error("Login error:", error);
        res.status(500).json({ error: "Internal server error" });
    }
});

// POST /auth/complete-profile { name, phone, jobTitle, newPassword }: a new staff admin's first step
router.post("/complete-profile", async (req, res) => {
    try {
        const userId = getUserId(req);
        if (!userId) return res.status(401).json({ error: "Please sign in" });
        const [user] = await db.select().from(users).where(eq(users.id, userId)).limit(1);
        if (!user || user.role !== "admin") return res.status(403).json({ error: "Only staff accounts complete a profile here" });
        if (user.mustChangePassword && user.profileDueAt && user.profileDueAt.getTime() < Date.now()) return res.status(403).json({ error: "Your invite has expired. Please ask your Super Admin to send you a new one." });
        const name = String(req.body?.name ?? "").trim().slice(0, 100);
        const phone = String(req.body?.phone ?? "").trim().slice(0, 30);
        const jobTitle = String(req.body?.jobTitle ?? "").trim().slice(0, 80) || null;
        const newPassword = String(req.body?.newPassword ?? "");
        if (name.length < 2) return res.status(400).json({ error: "Please enter your full name" });
        if (phone.replace(/\D/g, "").length < 10) return res.status(400).json({ error: "Please enter a phone number we can reach you on" });
        if (user.mustChangePassword) {
            if (newPassword.length < MIN_PASSWORD_LENGTH) return res.status(400).json({ error: `Please choose a password of at least ${MIN_PASSWORD_LENGTH} characters` });
            const problem = passwordProblem(newPassword);
            if (problem) return res.status(400).json({ error: problem });
            if (await bcrypt.compare(newPassword, user.password)) return res.status(400).json({ error: "Please choose a new password, not the temporary one" });
        }
        await db.update(users).set({
            name, phone, jobTitle,
            ...(user.mustChangePassword && newPassword ? { password: await bcrypt.hash(newPassword, 10) } : {}),
            mustChangePassword: false, profileDueAt: null, profileCompletedAt: new Date(),
        }).where(eq(users.id, userId));
        // The temporary password's other sign-ins end; this device carries on with a new one.
        if (user.mustChangePassword) await endSessions(userId);
        const [fresh] = await db.select().from(users).where(eq(users.id, userId)).limit(1);
        res.json(await toSession(fresh));
    } catch (error) {
        console.error("Complete profile error:", error);
        res.status(500).json({ error: "Internal server error" });
    }
});

// POST /auth/forgot-password
router.post("/forgot-password", accountLimit, async (req, res) => {
    try {
        const email = normaliseEmail(String(req.body.email ?? ""));
        if (!email) return res.status(400).json({ error: "Email is required" });

        const [user] = await db.select().from(users).where(eq(users.email, email)).limit(1);
        if (user) {
            // Only a hash is stored, so a database leak can't be used to reset passwords.
            const token = crypto.randomBytes(32).toString("hex");
            await db.insert(passwordResetTokens).values({
                userId: user.id,
                token: hashResetToken(token),
                expiresAt: new Date(Date.now() + 60 * 60 * 1000),
            });
            await sendPasswordResetEmail(email, token, user.role).catch((err: unknown) => console.error("Failed to send reset email:", err));
        }

        // Same reply either way, so this can't be used to find out who has an account.
        res.json({ message: "If that email has an account, a reset link is on its way." });
    } catch (error) {
        console.error("Forgot password error:", error);
        res.status(500).json({ error: "Internal server error" });
    }
});

// POST /auth/reset-password
router.post("/reset-password", accountLimit, async (req, res) => {
    try {
        const { token, newPassword } = req.body;
        if (!token || !newPassword) return res.status(400).json({ error: "Missing fields" });
        const problem = passwordProblem(newPassword);
        if (problem) return res.status(400).json({ error: problem });

        const [resetToken] = await db.select().from(passwordResetTokens)
            .where(and(
                eq(passwordResetTokens.token, hashResetToken(String(token))),
                eq(passwordResetTokens.used, false),
                gt(passwordResetTokens.expiresAt, new Date()),
            ))
            .limit(1);
        if (!resetToken) return res.status(400).json({ error: "This reset link is invalid or has expired" });

        const hashedPassword = await bcrypt.hash(newPassword, 10);
        await db.update(users).set({ password: hashedPassword }).where(eq(users.id, resetToken.userId));
        // Any other reset link stops working, and every device signs in again with the new password.
        await db.update(passwordResetTokens).set({ used: true }).where(eq(passwordResetTokens.userId, resetToken.userId));
        await endSessions(resetToken.userId);
        const [owner] = await db.select({ email: users.email }).from(users).where(eq(users.id, resetToken.userId)).limit(1);
        if (owner) wrongPasswords.clear(owner.email);

        res.json({ message: "Password updated successfully" });
    } catch (error) {
        console.error("Reset password error:", error);
        res.status(500).json({ error: "Internal server error" });
    }
});

export const authRouter = router;
