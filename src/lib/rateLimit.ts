import { NextFunction, Request, Response } from "express";

/** One home or phone usually has a whole IPv6 block, so those count together. */
const clientKey = (ip = "unknown") => (ip.includes(":") && !ip.startsWith("::") ? ip.split(":").slice(0, 4).join(":") : ip);

/** Counts wrong passwords for one account, whichever device they come from. */
export function failureLimit(maxFailures: number, windowMs: number) {
    const failures = new Map<string, { count: number; since: number }>();
    const current = (key: string) => {
        const f = failures.get(key);
        if (f && Date.now() - f.since >= windowMs) { failures.delete(key); return undefined; }
        return f;
    };
    return {
        blocked: (key: string) => (current(key)?.count ?? 0) >= maxFailures,
        failed: (key: string) => {
            const f = current(key);
            if (f) f.count++;
            else failures.set(key, { count: 1, since: Date.now() });
            if (failures.size > 10_000) for (const k of failures.keys()) current(k);
        },
        clear: (key: string) => { failures.delete(key); },
    };
}

/** Small in-memory limiter per client and route. Counts reset if the server restarts. */
export function rateLimit(maxRequests: number, windowMs: number, message = "Too many requests. Please wait a moment and try again.") {
    const hits = new Map<string, number[]>();
    // Old visits are cleared out by age. Clearing everything would let someone reset their own count.
    const tidy = (now: number) => {
        for (const [key, times] of hits) if (now - (times[times.length - 1] ?? 0) >= windowMs) hits.delete(key);
        for (const key of hits.keys()) { if (hits.size <= 10_000) break; hits.delete(key); }
    };
    return (req: Request, res: Response, next: NextFunction) => {
        const key = clientKey(req.ip);
        const now = Date.now();
        const recent = (hits.get(key) ?? []).filter((t) => now - t < windowMs);
        if (recent.length >= maxRequests) {
            hits.set(key, recent);
            return res.status(429).json({ error: message });
        }
        recent.push(now);
        hits.set(key, recent);
        if (hits.size > 10_000) tidy(now);
        next();
    };
}
