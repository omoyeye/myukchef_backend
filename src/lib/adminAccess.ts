import { eq } from "drizzle-orm";
import { db } from "../db";
import { adminRoles, users } from "../db/schema";

/**
 * Who can do what in the admin portal. Super Admins (admins without a role) can do everything,
 * including managing the team. Staff admins get a named role made of menus; each menu unlocks its
 * pages in the portal and the API calls behind them. Anything not listed here is Super Admin only.
 */

export const ADMIN_MENUS = [
    { key: "dashboard", label: "Dashboard", group: "Overview" },
    { key: "reports", label: "Reports", group: "Overview" },
    { key: "orders", label: "Orders and chef payouts", group: "Orders" },
    { key: "meal-plans", label: "Meal plans", group: "Orders" },
    { key: "events", label: "Events", group: "Orders" },
    { key: "chefs", label: "Chefs and their dishes", group: "People" },
    { key: "customers", label: "Customers", group: "People" },
    { key: "drivers", label: "Drivers and their pay", group: "People" },
    { key: "reviews", label: "Reviews", group: "People" },
    { key: "support", label: "Support inbox", group: "People" },
    { key: "menu", label: "MYUKCHEF menu", group: "Content" },
    { key: "videos", label: "Chef videos", group: "Content" },
    { key: "banners", label: "Banners", group: "Content" },
    { key: "wallets", label: "Wallets and rewards", group: "Marketing" },
    { key: "discounts", label: "Discounts", group: "Marketing" },
    { key: "seo", label: "SEO and tracking", group: "Marketing" },
    { key: "messages", label: "Messages (email and notice templates)", group: "Marketing" },
    { key: "settings", label: "Settings", group: "Settings" },
    { key: "keys", label: "Payments and keys", group: "Settings" },
    { key: "system", label: "System health", group: "Settings" },
] as const;
export const MENU_KEYS: string[] = ADMIN_MENUS.map((m) => m.key);

// API areas, by the start of the address. The first match wins.
const AREAS: [string, string][] = [
    ["/api/admin/team", "super"],
    ["/api/admin/chat", "chat"], // team chat: every admin
    ["/api/admin/integrations", "keys"],
    ["/api/admin/templates", "messages"],
    ["/api/banners", "banners"],
    ["/api/chef-reviews", "reviews"],
    ["/api/reviews", "reviews"],
    ["/api/chefs/admin/products", "chefs"],
    ["/api/chefs", "chefs"],
    ["/api/contact", "support"],
    ["/api/contracts", "chefs"],
    ["/api/discounts", "discounts"],
    // Choosing a driver for an order is part of handling orders; managing drivers is its own menu.
    ["/api/drivers/admin/orders", "orders"],
    ["/api/drivers", "drivers"],
    ["/api/events", "events"],
    ["/api/health", "system"],
    ["/api/meal-plans", "meal-plans"],
    ["/api/orders", "orders"],
    ["/api/payouts", "orders"],
    ["/api/posts", "videos"],
    ["/api/products", "menu"],
    ["/api/reports", "reports"],
    ["/api/seo", "seo"],
    ["/api/settings", "settings"],
    ["/api/users", "customers"],
    ["/api/wallet", "wallets"],
];
// The dashboard reads a summary from several areas.
const DASHBOARD_READS = ["/api/orders/stats", "/api/chefs/admin/all", "/api/chefs/admin/products", "/api/meal-plans/admin/all", "/api/events/admin/all", "/api/payouts/admin"];

/** The menu an admin API call belongs to ("super" for Super Admin only). */
export function areaFor(method: string, url: string): string[] {
    const path = url.split("?")[0]!.replace(/\/+$/, "");
    const found = AREAS.find(([prefix]) => path === prefix || path.startsWith(prefix + "/"));
    const area = found ? found[1] : "super";
    if (method === "GET" && DASHBOARD_READS.some((p) => path === p)) return [area, "dashboard"];
    return [area];
}

export interface AdminAccess { isAdmin: boolean; isSuper: boolean; permissions: string[]; roleName: string | null; suspended: boolean }

export async function accessOf(userId: number): Promise<AdminAccess> {
    const none = { isAdmin: false, isSuper: false, permissions: [], roleName: null, suspended: false };
    if (!userId) return none;
    const [row] = await db.select({ role: users.role, adminRoleId: users.adminRoleId, suspendedAt: users.adminSuspendedAt, roleName: adminRoles.name, permissions: adminRoles.permissions })
        .from(users).leftJoin(adminRoles, eq(users.adminRoleId, adminRoles.id)).where(eq(users.id, userId)).limit(1);
    if (!row || row.role !== "admin") return none;
    if (row.suspendedAt) return { ...none, suspended: true };
    if (row.adminRoleId === null) return { isAdmin: true, isSuper: true, permissions: [...MENU_KEYS, "team"], roleName: "Super Admin", suspended: false };
    return { isAdmin: true, isSuper: false, permissions: (row.permissions ?? []).filter((p) => MENU_KEYS.includes(p)), roleName: row.roleName ?? "Staff", suspended: false };
}

/** Whether this admin may use one menu's area. Super Admins may use everything; team chat is open to every admin. */
export const allows = (access: AdminAccess, area: string | string[]) =>
    access.isSuper || (access.isAdmin && (Array.isArray(area) ? area : [area]).some((a) => a === "chat" || (a !== "super" && access.permissions.includes(a))));
