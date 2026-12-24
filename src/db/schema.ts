import { mysqlTable, serial, text, varchar, int, timestamp, boolean, json, double, primaryKey, date, unique, index } from "drizzle-orm/mysql-core";
import { relations } from "drizzle-orm";

export const users = mysqlTable("users", {
    id: int("id").autoincrement().primaryKey(),
    name: text("name").notNull(),
    email: varchar("email", { length: 255 }).notNull().unique(),
    password: text("password").notNull(),
    role: text("role").default("customer").notNull(), // 'admin' | 'customer' | 'chef'
    points: int("points").default(0).notNull(),
    termsAcceptedAt: timestamp("terms_accepted_at"),
    // Set when the person clicks the link in their confirmation email.
    emailVerifiedAt: timestamp("email_verified_at"),
    // Refer a friend: each person's own code, who referred them, and when both were rewarded.
    // Built from the account number, so it is always unique. (Not a unique column: adding one to a
    // table that already has people in it makes the database tool offer to empty the table.)
    referralCode: varchar("referral_code", { length: 12 }),
    referredBy: int("referred_by"),
    referralRewardedAt: timestamp("referral_rewarded_at"),
    // Admin team. An admin with no role is a Super Admin; staff admins get a named role of menus.
    adminRoleId: int("admin_role_id"),
    adminSuspendedAt: timestamp("admin_suspended_at"),
    // New staff sign in with an emailed temporary password, then set their own and complete their
    // profile before profileDueAt (24 hours), or the invite expires.
    mustChangePassword: boolean("must_change_password").default(false).notNull(),
    profileDueAt: timestamp("profile_due_at"),
    profileCompletedAt: timestamp("profile_completed_at"),
    invitedBy: int("invited_by"),
    phone: varchar("phone", { length: 30 }),
    jobTitle: varchar("job_title", { length: 80 }),
    // Goes up when the password changes or the account closes, which ends every earlier sign-in.
    sessionVersion: int("session_version").default(0).notNull(),
    createdAt: timestamp("created_at").defaultNow().notNull(),
}, (t) => ({ byReferral: index("users_referral_idx").on(t.referralCode) }));

/** A named set of admin menus, given to staff admins by the Super Admin. */
export const adminRoles = mysqlTable("admin_roles", {
    id: int("id").autoincrement().primaryKey(),
    name: varchar("name", { length: 80 }).notNull(),
    description: varchar("description", { length: 300 }),
    permissions: json("permissions").$type<string[]>().default([]),
    createdAt: timestamp("created_at").defaultNow().notNull(),
});

/** Team chat between admins: one-to-one or a named group. Super Admins can read every conversation. */
export const staffThreads = mysqlTable("staff_threads", {
    id: int("id").autoincrement().primaryKey(),
    title: varchar("title", { length: 120 }), // set for groups; one-to-one chats show the other person's name
    isGroup: boolean("is_group").default(false).notNull(),
    createdBy: int("created_by").references(() => users.id),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    lastMessageAt: timestamp("last_message_at").defaultNow().notNull(),
});

export const staffThreadMembers = mysqlTable("staff_thread_members", {
    id: int("id").autoincrement().primaryKey(),
    threadId: int("thread_id").references(() => staffThreads.id, { onDelete: "cascade" }).notNull(),
    userId: int("user_id").references(() => users.id, { onDelete: "cascade" }).notNull(),
    lastReadAt: timestamp("last_read_at"),
    joinedAt: timestamp("joined_at").defaultNow().notNull(),
}, (t) => ({ oneEach: unique("staff_thread_member_unique").on(t.threadId, t.userId), byUser: index("staff_thread_members_user").on(t.userId) }));

export const staffMessages = mysqlTable("staff_messages", {
    id: int("id").autoincrement().primaryKey(),
    threadId: int("thread_id").references(() => staffThreads.id, { onDelete: "cascade" }).notNull(),
    senderId: int("sender_id").references(() => users.id).notNull(),
    body: text("body").notNull(),
    createdAt: timestamp("created_at").defaultNow().notNull(),
}, (t) => ({ byThread: index("staff_messages_thread").on(t.threadId, t.id) }));

/** One day's opening times, in UK time, as "HH:MM". */
export interface DayHours { open: boolean; from: string; to: string }
export type OpeningHours = Partial<Record<"mon" | "tue" | "wed" | "thu" | "fri" | "sat" | "sun", DayHours>>;

// === CHEF SYSTEM ===
export const chefs = mysqlTable("chefs", {
    id: int("id").autoincrement().primaryKey(),
    userId: int("user_id").references(() => users.id).notNull().unique(),
    displayName: text("display_name").notNull(),
    bio: text("bio"),
    // A longer "about me" the chef writes for their public page.
    story: text("story"),
    // A short (up to one minute) video of the kitchen, so customers can see where their food is made.
    kitchenVideo: text("kitchen_video"),
    kitchenVideoUpdatedAt: timestamp("kitchen_video_updated_at"),
    // The chef's Stripe Connect account, so MYUKCHEF can pay them automatically.
    stripeAccountId: varchar("stripe_account_id", { length: 64 }),
    stripePayoutsEnabled: boolean("stripe_payouts_enabled").default(false).notNull(),
    specialty: text("specialty"),
    avatar: text("avatar"),
    coverImage: text("cover_image"),
    phone: text("phone"),
    // The full kitchen address, for deliveries and drivers. Never shown to the public.
    location: text("location"),
    // The town or area customers see instead, such as "Salford". Worked out from the address when empty.
    publicArea: varchar("public_area", { length: 60 }),
    // Private: found from the location text. The public site only gets a blurred position.
    latitude: double("latitude"),
    longitude: double("longitude"),
    serviceRadiusMiles: int("service_radius_miles").default(15).notNull(),
    // Orders from beyond the usual area: allowed or not, the extra wait the customer agrees to, and
    // how far the chef will go at most (0 means anywhere).
    acceptsFarOrders: boolean("accepts_far_orders").default(false).notNull(),
    farExtraHours: int("far_extra_hours").default(24).notNull(),
    farMaxMiles: int("far_max_miles").default(0).notNull(),
    yearsExperience: int("years_experience"),
    status: text("status").default("pending").notNull(), // pending | approved | suspended | rejected
    rejectionReason: text("rejection_reason"),
    isAvailableForEvents: boolean("is_available_for_events").default(true).notNull(),
    eventRate: double("event_rate"),
    acceptsMealPlans: boolean("accepts_meal_plans").default(true).notNull(),
    // When the chef cooks one-off orders. Empty means any time.
    openingHours: json("opening_hours").$type<OpeningHours>(),
    // The chef's own switch to stop new one-off orders for now (holiday, too busy).
    ordersPaused: boolean("orders_paused").default(false).notNull(),
    // How much warning the chef needs before an order is due, unless a dish says otherwise.
    noticeHours: int("notice_hours").default(1).notNull(),
    // The chef's usual cooking time for an order, in minutes, shown to customers. Empty uses MYUKCHEF's.
    prepMinMinutes: int("prep_min_minutes"),
    prepMaxMinutes: int("prep_max_minutes"),
    // Set by an admin after checking the Food Standards Agency listing, never by the chef.
    hygieneRating: int("hygiene_rating"),
    agreementAcceptedAt: timestamp("agreement_accepted_at"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    approvedAt: timestamp("approved_at"),
});

export const chefProducts = mysqlTable("chef_products", {
    id: varchar("id", { length: 255 }).primaryKey(),
    chefId: int("chef_id").references(() => chefs.id, { onDelete: "cascade" }).notNull(),
    name: text("name").notNull(),
    description: text("description").notNull(),
    price: double("price").notNull(),
    image: text("image").notNull(),
    category: text("category").notNull(),
    tags: json("tags").$type<string[]>().default([]),
    allergens: json("allergens").$type<string[]>().default([]),
    // True once the chef has confirmed the allergen list, so an empty list means "none".
    allergensDeclared: boolean("allergens_declared").default(false).notNull(),
    isVegetarian: boolean("is_vegetarian").default(false),
    isVegan: boolean("is_vegan").default(false),
    isGlutenFree: boolean("is_gluten_free").default(false),
    isHalal: boolean("is_halal").default(false),
    isPopular: boolean("is_popular").default(false),
    isSoldOut: boolean("is_sold_out").default(false),
    status: text("status").default("pending").notNull(), // pending | approved | rejected
    // Warning this dish needs, when it's more than the chef's usual (for example slow-cooked dishes).
    noticeHours: int("notice_hours"),
    calories: int("calories"),
    // Where it's offered: the everyday menu, the event menu, or both. Event items can be sold by the
    // tray, platter, dozen, hour and so on, feed a number of people each, and have their own price and minimum.
    forMenu: boolean("for_menu").default(true).notNull(),
    forEvents: boolean("for_events").default(true).notNull(),
    eventUnit: varchar("event_unit", { length: 20 }),
    eventServes: int("event_serves"),
    eventPrice: double("event_price"),
    eventMinQty: int("event_min_qty"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
});

// === EVENT BOOKING ===
export const events = mysqlTable("events", {
    id: int("id").autoincrement().primaryKey(),
    userId: int("user_id").references(() => users.id).notNull(),
    chefId: int("chef_id").references(() => chefs.id),
    packageType: text("package_type").notNull(), // catering | catering_extras | private_chef
    eventName: text("event_name").notNull(),
    eventDate: timestamp("event_date").notNull(),
    eventTime: text("event_time").notNull(),
    headcount: int("headcount").notNull(),
    // Adults and children within the headcount. Null on bookings made before the split.
    adults: int("adults"),
    kids: int("kids").default(0).notNull(),
    venue: text("venue").notNull(),
    contactPhone: text("contact_phone").notNull(),
    contactEmail: text("contact_email").notNull(),
    selectedItems: json("selected_items").$type<Array<{ id: string; name: string; quantity: number; price: number; type: 'product' | 'chef_product' }>>().default([]),
    extras: json("extras").$type<Array<{ key: string; label: string; price: number }>>().default([]),
    specialRequests: text("special_requests"),
    estimatedTotal: double("estimated_total").notNull(),
    // quoting | quotes_ready | awaiting_payment | confirmed (paid) | in_progress | completed | cancelled
    status: text("status").default("quoting").notNull(),
    adminNotes: text("admin_notes"),
    finalTotal: double("final_total"), // What the customer pays: the quotes they chose, added together
    paymentStatus: varchar("payment_status", { length: 20 }).default("unpaid").notNull(), // unpaid | submitted | paid | refunded
    paidAt: timestamp("paid_at"),
    // Set when the customer pays by card instead of bank transfer.
    stripeSessionId: varchar("stripe_session_id", { length: 255 }),
    stripePaymentIntentId: varchar("stripe_payment_intent_id", { length: 255 }),
    createdAt: timestamp("created_at").defaultNow().notNull(),
});

export interface QuoteItem {
    id: string;
    name: string;
    image: string;
    quantity: number;
    allergens?: string[];
    guidePrice: number; // Menu (or event) price when requested, per unit
    unit?: string; // portion, tray, platter, dozen... (portion when missing)
    serves?: number; // People one unit feeds
    unitPrice: number | null; // The chef's price
}

// One chef's part of an event. A booking gathers one of these for every chef the customer asked.
export const eventQuotes = mysqlTable("event_quotes", {
    id: int("id").autoincrement().primaryKey(),
    eventId: int("event_id").references(() => events.id, { onDelete: "cascade" }).notNull(),
    chefId: int("chef_id").references(() => chefs.id).notNull(),
    // requested | submitted | declined | accepted | not_selected
    status: varchar("status", { length: 20 }).default("requested").notNull(),
    preferences: text("preferences"),
    items: json("items").$type<QuoteItem[]>().default([]),
    serviceFee: double("service_fee").default(0).notNull(),
    total: double("total"),
    willAttend: varchar("will_attend", { length: 20 }), // yes | if_possible | no
    note: text("note"),
    submittedAt: timestamp("submitted_at"),
    attended: boolean("attended"),
    // Staff records of how MYUKCHEF shares out the customer's payment. Never sent to customers.
    commissionPercent: double("commission_percent"),
    payoutAmount: double("payout_amount"),
    payoutStatus: varchar("payout_status", { length: 20 }), // pending | paid | cancelled
    payoutPaidAt: timestamp("payout_paid_at"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
}, (t) => ({ oneEach: unique("event_quote_unique").on(t.eventId, t.chefId) }));

export const eventQuoteMessages = mysqlTable("event_quote_messages", {
    id: int("id").autoincrement().primaryKey(),
    quoteId: int("quote_id").references(() => eventQuotes.id, { onDelete: "cascade" }).notNull(),
    senderId: int("sender_id").references(() => users.id).notNull(),
    senderRole: varchar("sender_role", { length: 20 }).notNull(), // customer | chef | admin
    body: text("body").notNull(),
    createdAt: timestamp("created_at").defaultNow().notNull(),
});

export const products = mysqlTable("products", {
    id: varchar("id", { length: 255 }).primaryKey(),
    // The chef who cooks this dish, shown on its menu card.
    chefId: int("chef_id").references(() => chefs.id, { onDelete: "set null" }),
    name: text("name").notNull(),
    description: text("description").notNull(),
    price: double("price").notNull(),
    image: text("image").notNull(),
    category: text("category").notNull(),
    tags: json("tags").$type<string[]>().default([]),
    allergens: json("allergens").$type<string[]>().default([]),
    // A dish isn't on sale until someone has confirmed its list against all 14 allergens.
    allergensDeclared: boolean("allergens_declared").default(false).notNull(),
    modifiers: json("modifiers").$type<any[]>().default([]),
    isVegetarian: boolean("is_vegetarian").default(false),
    isVegan: boolean("is_vegan").default(false),
    isGlutenFree: boolean("is_gluten_free").default(false),
    isHalal: boolean("is_halal").default(false),
    isPopular: boolean("is_popular").default(false),
    isSoldOut: boolean("is_sold_out").default(false),
    calories: int("calories"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
});
export const orders = mysqlTable("orders", {
    id: int("id").autoincrement().primaryKey(),
    userId: int("user_id").references(() => users.id),
    status: text("status").default("pending").notNull(), // pending, confirmed, preparing, ready, delivered, cancelled
    total: double("total").notNull(),
    deliveryAddress: json("delivery_address").notNull(),
    deliveryLat: double("delivery_lat"),
    deliveryLng: double("delivery_lng"),
    courierLat: double("courier_lat"),
    courierLng: double("courier_lng"),
    courierUpdatedAt: timestamp("courier_updated_at"),
    // Lets guests open their own tracking page without an account.
    trackingToken: varchar("tracking_token", { length: 64 }),
    // A 4-digit code the customer gives the person delivering (or the chef, at collection), like Uber Eats.
    // Only the customer and Super Admins can see it. Set for a customer's first order, or as the rules say.
    deliveryCode: varchar("delivery_code", { length: 8 }),
    // Why a Super Admin let the order be completed without the code (for example, after too many wrong tries).
    deliveryCodeWaived: varchar("delivery_code_waived", { length: 300 }),
    // Paid from the customer's MYUKCHEF wallet (already taken off the total).
    walletAmount: double("wallet_amount").default(0).notNull(),
    // Chefs in this order who are outside their usual area, and when the customer agreed to the longer wait.
    farAway: json("far_away").$type<{ chefId: number; name: string; miles: number; radiusMiles: number; extraHours: number }[]>(),
    farWaitAcceptedAt: timestamp("far_wait_accepted_at"),
    // not_required (card payments not switched on) | awaiting | paid | refunded | failed
    paymentStatus: varchar("payment_status", { length: 20 }).default("not_required").notNull(),
    stripeSessionId: varchar("stripe_session_id", { length: 255 }),
    stripePaymentIntentId: varchar("stripe_payment_intent_id", { length: 255 }),
    paidAt: timestamp("paid_at"),
    refundedAt: timestamp("refunded_at"),
    // When the customer wants it delivered or ready to collect.
    scheduledFor: timestamp("scheduled_for"),
    // A tip for the chefs, on top of the total. It goes to them in full, with no commission.
    tipAmount: double("tip_amount").default(0).notNull(),
    // What the total was made of when the order was placed, for the customer's receipt.
    charges: json("charges").$type<{ subtotal: number; serviceFee: number; deliveryFee: number; discount: number; discountCode?: string | null; tip: number; wallet: number }>(),
    cancelledBy: varchar("cancelled_by", { length: 20 }), // customer | admin | system
    createdAt: timestamp("created_at").defaultNow().notNull(),
}, (t) => ({ byCreated: index("orders_created_idx").on(t.createdAt) }));

export const orderItems = mysqlTable("order_items", {
    id: int("id").autoincrement().primaryKey(),
    orderId: int("order_id").references(() => orders.id).notNull(),
    // Exactly one of these is set: a dish from the main menu or from a partner chef.
    productId: varchar("product_id", { length: 255 }).references(() => products.id),
    chefProductId: varchar("chef_product_id", { length: 255 }).references(() => chefProducts.id, { onDelete: "set null" }),
    quantity: int("quantity").notNull(),
    price: double("price").notNull(), // Price at time of order
    selectedModifiers: json("selected_modifiers").$type<any[]>().default([]),
    specialInstructions: text("special_instructions"),
});

// Each chef moves their own part of an order through the kitchen. An order can hold dishes
// from several chefs, so each one has a stage here; the order follows the chef furthest behind.
export const orderChefProgress = mysqlTable("order_chef_progress", {
    id: int("id").autoincrement().primaryKey(),
    orderId: int("order_id").references(() => orders.id, { onDelete: "cascade" }).notNull(),
    chefId: int("chef_id").references(() => chefs.id, { onDelete: "cascade" }).notNull(),
    status: varchar("status", { length: 20 }).default("received").notNull(), // received | preparing | delivery | completed
    updatedAt: timestamp("updated_at").defaultNow().notNull(),
    // Evidence of fulfilment: the chef's photo of the handover, and the customer's own confirmation.
    deliveryProof: text("delivery_proof"),
    // The delivery code check for this chef's part: wrong tries, and when the right code was entered.
    codeAttempts: int("code_attempts").default(0).notNull(),
    codeVerifiedAt: timestamp("code_verified_at"),
    deliveredAt: timestamp("delivered_at"),
    customerConfirmedAt: timestamp("customer_confirmed_at"),
    customerIssue: text("customer_issue"),
    // Confirmed automatically when the customer neither confirms nor reports a problem in time.
    autoConfirmed: boolean("auto_confirmed").default(false).notNull(),
    // The chef's dishes at the prices paid, MYUKCHEF's commission, and what the chef receives.
    grossAmount: double("gross_amount"),
    commissionPercent: double("commission_percent"),
    // This chef's share of the customer's tip, paid in full on top of their sales.
    tipAmount: double("tip_amount").default(0).notNull(),
    payoutAmount: double("payout_amount"),
    payoutStatus: varchar("payout_status", { length: 20 }).default("pending").notNull(), // pending | paid
    paidAt: timestamp("paid_at"),
}, (t) => ({ oneEach: unique("order_chef_unique").on(t.orderId, t.chefId), byStatus: index("progress_status_idx").on(t.status, t.deliveredAt) }));

// An invoice MYUKCHEF raises for each delivered order part or attended event. The chef checks and
// submits it, MYUKCHEF pays them (automatically through Stripe where it can), and a receipt is issued.
export const chefInvoices = mysqlTable("chef_invoices", {
    id: int("id").autoincrement().primaryKey(),
    number: varchar("number", { length: 32 }).notNull().unique(),
    chefId: int("chef_id").references(() => chefs.id, { onDelete: "restrict" }).notNull(),
    kind: varchar("kind", { length: 10 }).notNull(), // order | event
    // One invoice per delivered order part ("order:<progress id>") or attended event ("event:<quote id>").
    sourceKey: varchar("source_key", { length: 40 }).notNull().unique(),
    orderId: int("order_id").references(() => orders.id, { onDelete: "set null" }),
    progressId: int("progress_id").references(() => orderChefProgress.id, { onDelete: "set null" }),
    quoteId: int("quote_id"),
    description: varchar("description", { length: 255 }).notNull(),
    grossAmount: double("gross_amount").notNull(),
    commissionPercent: double("commission_percent").notNull(),
    commissionAmount: double("commission_amount").notNull(),
    // The part of the commission that is VAT, when MYUKCHEF is VAT registered (shown on the invoice).
    commissionVat: double("commission_vat").default(0).notNull(),
    // The customer's tip for this chef, added in full.
    tipAmount: double("tip_amount").default(0).notNull(),
    netAmount: double("net_amount").notNull(),
    // awaiting_chef | submitted | processing | paid | held | void
    status: varchar("status", { length: 20 }).default("awaiting_chef").notNull(),
    holdReason: text("hold_reason"),
    // The chef's details as they stood when the invoice was raised, so the record never changes.
    chefDetails: json("chef_details").$type<Record<string, string | null>>(),
    submittedAt: timestamp("submitted_at"),
    submittedName: varchar("submitted_name", { length: 150 }),
    paidAt: timestamp("paid_at"),
    payMethod: varchar("pay_method", { length: 20 }), // stripe | bank
    stripeTransferId: varchar("stripe_transfer_id", { length: 64 }),
    paidBy: int("paid_by").references(() => users.id, { onDelete: "set null" }),
    payoutError: text("payout_error"),
    receiptNumber: varchar("receipt_number", { length: 32 }).unique(),
    createdAt: timestamp("created_at").defaultNow().notNull(),
}, (t) => ({ byStatus: index("invoices_status_idx").on(t.status) }));

// Messages between a customer and one of the chefs cooking their order ("I'm outside", "no onions please").
export const orderMessages = mysqlTable("order_messages", {
    id: int("id").autoincrement().primaryKey(),
    orderId: int("order_id").references(() => orders.id, { onDelete: "cascade" }).notNull(),
    chefId: int("chef_id").references(() => chefs.id, { onDelete: "cascade" }).notNull(),
    senderId: int("sender_id").references(() => users.id, { onDelete: "set null" }),
    senderRole: varchar("sender_role", { length: 10 }).notNull(), // customer | chef
    body: text("body").notNull(),
    createdAt: timestamp("created_at").defaultNow().notNull(),
}, (t) => ({ byThread: index("order_messages_thread_idx").on(t.orderId, t.chefId, t.createdAt) }));

// Evidence a chef is trained and checked: food hygiene certificates, council registration, insurance,
// a DBS check. A Super Admin verifies each one; verified ones can show on the chef's public page.
export const chefCredentials = mysqlTable("chef_credentials", {
    id: int("id").autoincrement().primaryKey(),
    chefId: int("chef_id").references(() => chefs.id, { onDelete: "cascade" }).notNull(),
    // food_hygiene | allergen_awareness | council_registration | hygiene_rating | insurance | dbs_check | other
    type: varchar("type", { length: 30 }).notNull(),
    title: varchar("title", { length: 150 }).notNull(),
    issuer: varchar("issuer", { length: 150 }),
    reference: varchar("reference", { length: 80 }),
    level: varchar("level", { length: 20 }),
    issuedOn: varchar("issued_on", { length: 10 }),
    expiresOn: varchar("expires_on", { length: 10 }),
    // A private file, only shown to the chef and Super Admins. Never used for DBS checks.
    document: varchar("document", { length: 255 }),
    status: varchar("status", { length: 20 }).default("pending").notNull(), // pending | verified | rejected | expired
    reviewNote: varchar("review_note", { length: 300 }),
    verifiedAt: timestamp("verified_at"),
    showOnProfile: boolean("show_on_profile").default(true).notNull(),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    updatedAt: timestamp("updated_at").defaultNow().notNull(),
}, (t) => ({ byStatus: index("credentials_status_idx").on(t.status) }));

export const passwordResetTokens = mysqlTable("password_reset_tokens", {
    id: int("id").autoincrement().primaryKey(),
    userId: int("user_id").references(() => users.id).notNull(),
    token: text("token").notNull(),
    expiresAt: timestamp("expires_at").notNull(),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    used: boolean("used").default(false).notNull(),
});

export const addresses = mysqlTable("addresses", {
    id: int("id").autoincrement().primaryKey(),
    userId: int("user_id").references(() => users.id).notNull(),
    name: text("name").notNull(), // e.g. "Home", "Work"
    street: text("street").notNull(),
    city: text("city").notNull(),
    postcode: text("postcode").notNull(),
    isDefault: boolean("is_default").default(false).notNull(),
    createdAt: timestamp("created_at").defaultNow().notNull(),
});

export const reviews = mysqlTable("reviews", {
    id: int("id").autoincrement().primaryKey(),
    userId: int("user_id").references(() => users.id).notNull(),
    productId: varchar("product_id", { length: 255 }).references(() => products.id).notNull(),
    rating: int("rating").notNull(), // 1-5
    comment: text("comment"),
    status: text("status").default("approved").notNull(), // approved | rejected. Only hide abusive, unlawful or non-genuine reviews.
    createdAt: timestamp("created_at").defaultNow().notNull(),
});

export const usersRelations = relations(users, ({ many }) => ({
    orders: many(orders),
    addresses: many(addresses),
    reviews: many(reviews),
}));

export const ordersRelations = relations(orders, ({ one, many }) => ({
    user: one(users, {
        fields: [orders.userId],
        references: [users.id],
    }),
    items: many(orderItems),
}));

export const orderItemsRelations = relations(orderItems, ({ one }) => ({
    order: one(orders, {
        fields: [orderItems.orderId],
        references: [orders.id],
    }),
    product: one(products, {
        fields: [orderItems.productId],
        references: [products.id],
    }),
    chefProduct: one(chefProducts, {
        fields: [orderItems.chefProductId],
        references: [chefProducts.id],
    }),
}));

export const addressesRelations = relations(addresses, ({ one }) => ({
    user: one(users, {
        fields: [addresses.userId],
        references: [users.id],
    }),
}));

export const reviewsRelations = relations(reviews, ({ one }) => ({
    user: one(users, {
        fields: [reviews.userId],
        references: [users.id],
    }),
    product: one(products, {
        fields: [reviews.productId],
        references: [products.id],
    }),
}));

export const productsRelations = relations(products, ({ many }) => ({
    reviews: many(reviews),
}));

export const discounts = mysqlTable("discounts", {
    id: int("id").autoincrement().primaryKey(),
    code: varchar("code", { length: 255 }).notNull().unique(),
    type: text("type").notNull(), // 'percentage' | 'fixed'
    value: double("value").notNull(),
    minOrderAmount: double("min_order_amount").default(0),
    isFirstOrderOnly: boolean("is_first_order_only").default(false),
    isActive: boolean("is_active").default(true),
    expiryDate: timestamp("expiry_date"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
});

export const siteSettings = mysqlTable("site_settings", {
    id: int("id").autoincrement().primaryKey(),
    key: varchar("key", { length: 255 }).notNull().unique(), // e.g. 'store_info', 'operational_status', 'delivery_config', 'loyalty_config'
    value: json("value").notNull(),
    updatedAt: timestamp("updated_at").defaultNow().notNull(),
});

/** A Super Admin's version of a message template. Anything left empty uses the default wording. */
export interface TemplateOverride {
    channels?: Partial<Record<"inApp" | "push" | "email" | "sms", boolean>>;
    title?: string;
    body?: string;
    pushTitle?: string;
    pushBody?: string;
    emailSubject?: string;
    emailBody?: string;
    sms?: string;
}

// The Super Admin's changes to message templates (see src/lib/templates/registry.ts for the defaults).
export const notificationTemplates = mysqlTable("notification_templates", {
    id: int("id").autoincrement().primaryKey(),
    key: varchar("key", { length: 64 }).notNull().unique(),
    value: json("value").$type<TemplateOverride>().notNull(),
    updatedBy: int("updated_by").references(() => users.id, { onDelete: "set null" }),
    updatedAt: timestamp("updated_at").defaultNow().notNull(),
});

// Keys for outside services (Stripe, Brevo) that Super Admins manage. Values are encrypted.
export const integrationSettings = mysqlTable("integration_settings", {
    id: int("id").autoincrement().primaryKey(),
    provider: varchar("provider", { length: 32 }).notNull().unique(),
    value: text("value").notNull(),
    updatedBy: int("updated_by").references(() => users.id, { onDelete: "set null" }),
    updatedAt: timestamp("updated_at").defaultNow().notNull(),
});

export const notifications = mysqlTable("notifications", {
    id: int("id").autoincrement().primaryKey(),
    userId: int("user_id").references(() => users.id), // Nullable for admin or generic alerts
    type: text("type").notNull(), // 'order_placed', 'status_update', 'welcome', 'admin_alert'
    title: text("title").notNull(),
    message: text("message").notNull(),
    link: text("link"), // Optional link to a page (e.g. /order-tracker/123)
    isRead: boolean("is_read").default(false).notNull(),
    createdAt: timestamp("created_at").defaultNow().notNull(),
}, (t) => ({ byUser: index("notifications_user_idx").on(t.userId, t.createdAt) }));

export const notificationsRelations = relations(notifications, ({ one }) => ({
    user: one(users, {
        fields: [notifications.userId],
        references: [users.id],
    }),
}));

// === CHEF / EVENT RELATIONS ===
export const chefsRelations = relations(chefs, ({ one, many }) => ({
    user: one(users, { fields: [chefs.userId], references: [users.id] }),
    products: many(chefProducts),
    events: many(events),
}));

export const chefProductsRelations = relations(chefProducts, ({ one }) => ({
    chef: one(chefs, { fields: [chefProducts.chefId], references: [chefs.id] }),
}));

export const eventsRelations = relations(events, ({ one }) => ({
    user: one(users, { fields: [events.userId], references: [users.id] }),
    chef: one(chefs, { fields: [events.chefId], references: [chefs.id] }),
}));

// === MEAL PLANS ===
export interface PlanDish {
    dishId: string;
    name: string;
    image: string;
    price: number; // Per portion, fixed when the dish was chosen
    allergens?: string[];
    meals: number; // How many of this week's meals are this dish
}

export const mealPlans = mysqlTable("meal_plans", {
    id: int("id").autoincrement().primaryKey(),
    userId: int("user_id").references(() => users.id).notNull(),
    chefId: int("chef_id").references(() => chefs.id).notNull(),
    // Plans run for any number of weeks from 1 to 26 (six months). durationMonths is the length rounded
    // to whole months, kept for older app versions; durationWeeks is the real length.
    durationMonths: int("duration_months").notNull(),
    durationWeeks: int("duration_weeks"),
    mealsPerWeek: int("meals_per_week").notNull(),
    servings: int("servings").notNull(),
    // Adults and children within the servings. Null on plans made before the split.
    adults: int("adults"),
    kids: int("kids").default(0).notNull(),
    // Set when the customer chose a chef outside that chef's usual area and agreed to the longer wait.
    farAway: json("far_away").$type<{ chefId: number; name: string; miles: number; radiusMiles: number; extraHours: number }[]>(),
    farWaitAcceptedAt: timestamp("far_wait_accepted_at"),
    deliveryWindow: varchar("delivery_window", { length: 20 }).default("afternoon").notNull(),
    startDate: date("start_date", { mode: "string" }).notNull(),
    endDate: date("end_date", { mode: "string" }).notNull(),
    // requested | active | paused | completed | cancelled | declined | expired
    status: varchar("status", { length: 20 }).default("requested").notNull(),
    pausedUntil: date("paused_until", { mode: "string" }),
    discountPercent: double("discount_percent").default(0).notNull(),
    deliveryFee: double("delivery_fee").default(0).notNull(),
    dietary: json("dietary").$type<string[]>().default([]),
    avoidAllergens: json("avoid_allergens").$type<string[]>().default([]),
    healthConsentAt: timestamp("health_consent_at"), // Agreement to use dietary and allergy details
    requests: text("requests"), // Anything the customer wants that isn't on the chef's menu
    rotation: json("rotation").$type<string[]>().default([]),
    deliveryAddress: json("delivery_address").$type<{ street: string; city: string; postcode: string; phone: string }>().notNull(),
    chefNote: text("chef_note"),
    adminNotes: text("admin_notes"),
    cancelReason: text("cancel_reason"),
    renewedFromId: int("renewed_from_id"),
    endingReminderSent: boolean("ending_reminder_sent").default(false).notNull(),
    createdAt: timestamp("created_at").defaultNow().notNull(),
});

export const mealPlanWeeks = mysqlTable("meal_plan_weeks", {
    id: int("id").autoincrement().primaryKey(),
    planId: int("plan_id").references(() => mealPlans.id, { onDelete: "cascade" }).notNull(),
    weekNumber: int("week_number").notNull(),
    deliveryDate: date("delivery_date", { mode: "string" }).notNull(),
    // scheduled | skipped | paused | preparing | out_for_delivery | delivered | missed | cancelled
    status: varchar("status", { length: 20 }).default("scheduled").notNull(),
    items: json("items").$type<PlanDish[]>().default([]),
    note: text("note"),
    subtotal: double("subtotal").default(0).notNull(),
    discount: double("discount").default(0).notNull(),
    deliveryFee: double("delivery_fee").default(0).notNull(),
    total: double("total").default(0).notNull(),
    isPaid: boolean("is_paid").default(false).notNull(),
    // Set when the customer pays this delivery by card.
    stripeSessionId: varchar("stripe_session_id", { length: 255 }),
    stripePaymentIntentId: varchar("stripe_payment_intent_id", { length: 255 }),
    paidAt: timestamp("paid_at"),
    lockReminderSent: boolean("lock_reminder_sent").default(false).notNull(),
    // Card payments: the customer was reminded to pay before the cut-off, and (if still unpaid at the
    // cut-off) the chef was told to wait and Super Admins were alerted.
    paymentReminderSent: boolean("payment_reminder_sent").default(false).notNull(),
    unpaidAlertSent: boolean("unpaid_alert_sent").default(false).notNull(),
}, (t) => ({ planWeek: unique("plan_week_unique").on(t.planId, t.weekNumber) }));

export const mealPlanMessages = mysqlTable("meal_plan_messages", {
    id: int("id").autoincrement().primaryKey(),
    planId: int("plan_id").references(() => mealPlans.id, { onDelete: "cascade" }).notNull(),
    senderId: int("sender_id").references(() => users.id).notNull(),
    senderRole: varchar("sender_role", { length: 20 }).notNull(), // customer | chef | admin
    body: text("body").notNull(),
    createdAt: timestamp("created_at").defaultNow().notNull(),
});

// === CHEF RATINGS ===
// One review per customer per chef, and only from someone the chef has actually cooked for.
export const chefReviews = mysqlTable("chef_reviews", {
    id: int("id").autoincrement().primaryKey(),
    userId: int("user_id").references(() => users.id).notNull(),
    chefId: int("chef_id").references(() => chefs.id, { onDelete: "cascade" }).notNull(),
    rating: int("rating").notNull(), // 1-5
    tasteRating: int("taste_rating"),
    reliabilityRating: int("reliability_rating"),
    valueRating: int("value_rating"),
    comment: text("comment"),
    tags: json("tags").$type<string[]>().default([]),
    source: varchar("source", { length: 20 }).notNull(), // meal_plan | order | event
    status: varchar("status", { length: 20 }).default("published").notNull(), // published | hidden
    chefReply: text("chef_reply"),
    chefRepliedAt: timestamp("chef_replied_at"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    updatedAt: timestamp("updated_at").defaultNow().notNull(),
}, (t) => ({ oneEach: unique("chef_review_unique").on(t.userId, t.chefId) }));

export const favouriteChefs = mysqlTable("favourite_chefs", {
    id: int("id").autoincrement().primaryKey(),
    userId: int("user_id").references(() => users.id, { onDelete: "cascade" }).notNull(),
    chefId: int("chef_id").references(() => chefs.id, { onDelete: "cascade" }).notNull(),
    createdAt: timestamp("created_at").defaultNow().notNull(),
}, (t) => ({ oneEach: unique("favourite_chef_unique").on(t.userId, t.chefId) }));

// === NOTIFICATIONS AND SUPPORT ===
export const notificationPreferences = mysqlTable("notification_preferences", {
    userId: int("user_id").references(() => users.id, { onDelete: "cascade" }).primaryKey(),
    emailUpdates: boolean("email_updates").default(true).notNull(),
    emailMessages: boolean("email_messages").default(true).notNull(),
});

// One row per browser or installed app that has agreed to push notifications.
export const pushSubscriptions = mysqlTable("push_subscriptions", {
    id: int("id").autoincrement().primaryKey(),
    userId: int("user_id").references(() => users.id, { onDelete: "cascade" }).notNull(),
    endpoint: varchar("endpoint", { length: 700 }).notNull().unique(),
    p256dh: varchar("p256dh", { length: 255 }).notNull(),
    auth: varchar("auth", { length: 255 }).notNull(),
    createdAt: timestamp("created_at").defaultNow().notNull(),
});

// Phones running the MYUKCHEF app. Expo hands each install a token that reaches Apple or Google push.
export const mobilePushTokens = mysqlTable("mobile_push_tokens", {
    id: int("id").autoincrement().primaryKey(),
    userId: int("user_id").references(() => users.id, { onDelete: "cascade" }).notNull(),
    token: varchar("token", { length: 255 }).notNull().unique(),
    platform: varchar("platform", { length: 20 }),
    createdAt: timestamp("created_at").defaultNow().notNull(),
});

export const supportMessages = mysqlTable("support_messages", {
    id: int("id").autoincrement().primaryKey(),
    name: text("name").notNull(),
    email: varchar("email", { length: 200 }).notNull(),
    phone: varchar("phone", { length: 30 }).notNull(),
    message: text("message").notNull(),
    status: varchar("status", { length: 20 }).default("open").notNull(), // open | closed
    createdAt: timestamp("created_at").defaultNow().notNull(),
});

// === CHEF COMPLIANCE ===
// Private records for food safety, HMRC seller reporting and payouts. Never sent to the public site.
export const chefCompliance = mysqlTable("chef_compliance", {
    chefId: int("chef_id").references(() => chefs.id, { onDelete: "cascade" }).primaryKey(),
    legalName: varchar("legal_name", { length: 200 }),
    dateOfBirth: varchar("date_of_birth", { length: 10 }),
    addressLine: varchar("address_line", { length: 300 }),
    city: varchar("city", { length: 120 }),
    postcode: varchar("postcode", { length: 12 }),
    taxReference: varchar("tax_reference", { length: 40 }),
    localAuthority: varchar("local_authority", { length: 150 }),
    registeredOn: varchar("registered_on", { length: 10 }),
    hygieneCertificate: varchar("hygiene_certificate", { length: 200 }),
    insurance: varchar("insurance", { length: 200 }),
    bankAccountName: varchar("bank_account_name", { length: 150 }),
    bankSortCode: varchar("bank_sort_code", { length: 10 }),
    bankAccountNumber: varchar("bank_account_number", { length: 12 }),
    verifiedAt: timestamp("verified_at"),
    updatedAt: timestamp("updated_at").defaultNow().notNull(),
});

// === CHEF VIDEOS ===
// Chefs share one short YouTube video a week (up to a minute). Only the link is kept, never the video,
// so nothing is stored on our server. Super Admins check each one is about food and can take it down.
export const chefPosts = mysqlTable("chef_posts", {
    id: int("id").autoincrement().primaryKey(),
    chefId: int("chef_id").references(() => chefs.id, { onDelete: "cascade" }).notNull(),
    youtubeId: varchar("youtube_id", { length: 20 }).notNull(),
    title: varchar("title", { length: 150 }).notNull(),
    caption: varchar("caption", { length: 500 }),
    durationSeconds: int("duration_seconds"),
    status: varchar("status", { length: 20 }).default("live").notNull(), // live | removed
    review: varchar("review", { length: 20 }).default("unchecked").notNull(), // unchecked | food
    removedReason: varchar("removed_reason", { length: 300 }),
    reviewedBy: int("reviewed_by").references(() => users.id, { onDelete: "set null" }),
    reviewedAt: timestamp("reviewed_at"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
}, (t) => ({ byChef: index("chef_posts_chef_idx").on(t.chefId, t.createdAt), byReview: index("chef_posts_review_idx").on(t.status, t.review) }));

// A plain id key: drizzle-kit can't compare two-column primary keys in MySQL and would try to rebuild
// them on every push. The unique pair stops anyone following the same chef twice.
export const chefFollows = mysqlTable("chef_follows", {
    id: int("id").autoincrement().primaryKey(),
    userId: int("user_id").references(() => users.id, { onDelete: "cascade" }).notNull(),
    chefId: int("chef_id").references(() => chefs.id, { onDelete: "cascade" }).notNull(),
    createdAt: timestamp("created_at").defaultNow().notNull(),
}, (t) => ({ pair: unique("chef_follows_pair").on(t.userId, t.chefId), byChef: index("chef_follows_chef_idx").on(t.chefId, t.createdAt) }));

export const postComments = mysqlTable("post_comments", {
    id: int("id").autoincrement().primaryKey(),
    postId: int("post_id").references(() => chefPosts.id, { onDelete: "cascade" }).notNull(),
    userId: int("user_id").references(() => users.id, { onDelete: "cascade" }).notNull(),
    body: varchar("body", { length: 500 }).notNull(),
    status: varchar("status", { length: 20 }).default("visible").notNull(), // visible | removed
    createdAt: timestamp("created_at").defaultNow().notNull(),
}, (t) => ({ byPost: index("post_comments_post_idx").on(t.postId, t.createdAt) }));

// === BANNER ADVERTS ===
// Super Admins create banners and choose where each one shows: on the website, in the app, or both,
// on which page, for whom and between which dates.
export const banners = mysqlTable("banners", {
    id: int("id").autoincrement().primaryKey(),
    title: varchar("title", { length: 120 }).notNull(),
    message: varchar("message", { length: 300 }),
    image: varchar("image", { length: 255 }),
    ctaLabel: varchar("cta_label", { length: 40 }),
    link: varchar("link", { length: 500 }),
    placement: varchar("placement", { length: 20 }).default("home").notNull(), // home | menu | meal_plans | everywhere
    audience: varchar("audience", { length: 20 }).default("everyone").notNull(), // everyone | customers | chefs | signed_out
    theme: varchar("theme", { length: 20 }).default("brand").notNull(), // brand | dark | light
    showOnWebsite: boolean("show_on_website").default(true).notNull(),
    showOnApp: boolean("show_on_app").default(true).notNull(),
    active: boolean("active").default(true).notNull(),
    startsAt: timestamp("starts_at"),
    endsAt: timestamp("ends_at"),
    sortOrder: int("sort_order").default(0).notNull(),
    views: int("views").default(0).notNull(),
    clicks: int("clicks").default(0).notNull(),
    createdBy: int("created_by").references(() => users.id, { onDelete: "set null" }),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    updatedAt: timestamp("updated_at").defaultNow().notNull(),
}, (t) => ({ live: index("banners_live_idx").on(t.active, t.placement) }));

// === WALLETS ===
// Every movement of a customer's or chef's MYUKCHEF credit is one row, so balances can always be traced.
// Credits (referral, loyalty, bonus, adjustment, converted points) start "pending" until a Super Admin
// releases them (or they're released automatically, if the rules say so). Spending at checkout and chef
// withdrawals are negative amounts.
export const walletEntries = mysqlTable("wallet_entries", {
    id: int("id").autoincrement().primaryKey(),
    userId: int("user_id").references(() => users.id, { onDelete: "cascade" }).notNull(),
    // referral | loyalty | bonus | adjustment | converted | spend | withdrawal
    type: varchar("type", { length: 20 }).notNull(),
    amount: double("amount").notNull(),
    // credits: pending | released | cancelled. spend: applied | returned. withdrawal: requested | paid | rejected
    status: varchar("status", { length: 20 }).notNull(),
    orderId: int("order_id").references(() => orders.id, { onDelete: "set null" }),
    // For referrals: the friend who joined.
    relatedUserId: int("related_user_id").references(() => users.id, { onDelete: "set null" }),
    note: varchar("note", { length: 300 }),
    // When an automatic release is due (auto-release rule), else null.
    releaseAt: timestamp("release_at"),
    createdBy: int("created_by").references(() => users.id, { onDelete: "set null" }),
    decidedBy: int("decided_by").references(() => users.id, { onDelete: "set null" }),
    decidedAt: timestamp("decided_at"),
    // Withdrawals: how they were paid.
    payoutMethod: varchar("payout_method", { length: 10 }),
    payoutReference: varchar("payout_reference", { length: 120 }),
    createdAt: timestamp("created_at").defaultNow().notNull(),
}, (t) => ({ byUser: index("wallet_user_idx").on(t.userId, t.status), byStatus: index("wallet_status_idx").on(t.status, t.type, t.createdAt), byOrder: index("wallet_order_idx").on(t.orderId) }));

/**
 * People who deliver orders for chefs. Anyone can apply (an admin approves them); a chef can also
 * invite their own driver, who can deliver that chef's orders straight away and everyone else's once
 * approved. Their position is only kept while they are online for jobs.
 */
export const drivers = mysqlTable("drivers", {
    id: int("id").autoincrement().primaryKey(),
    userId: int("user_id").references(() => users.id, { onDelete: "cascade" }).notNull(),
    phone: varchar("phone", { length: 30 }),
    vehicle: varchar("vehicle", { length: 20 }).default("car").notNull(), // bike | scooter | car | van | foot
    area: varchar("area", { length: 120 }), // where they usually work, as they wrote it
    // pending | approved | suspended | rejected
    status: varchar("status", { length: 20 }).default("pending").notNull(),
    statusNote: varchar("status_note", { length: 300 }),
    referredByChefId: int("referred_by_chef_id").references(() => chefs.id, { onDelete: "set null" }),
    // When the chef agreed to answer for this driver, who agreed, and which wording (lib/driverVouch.ts).
    vouchedAt: timestamp("vouched_at"),
    vouchedByName: varchar("vouched_by_name", { length: 120 }),
    vouchVersion: varchar("vouch_version", { length: 20 }),
    approvedAt: timestamp("approved_at"),
    approvedBy: int("approved_by"),
    // Taking jobs: how far they'll go to a kitchen, whether they're online, and where they are.
    radiusMiles: int("radius_miles").default(5).notNull(),
    online: boolean("online").default(false).notNull(),
    lat: double("lat"),
    lng: double("lng"),
    locationUpdatedAt: timestamp("location_updated_at"),
    stripeAccountId: varchar("stripe_account_id", { length: 64 }),
    stripePayoutsEnabled: boolean("stripe_payouts_enabled").default(false).notNull(),
    createdAt: timestamp("created_at").defaultNow().notNull(),
}, (t) => ({ oneEach: unique("drivers_user_unique").on(t.userId), byStatus: index("drivers_status_idx").on(t.status, t.online) }));

/**
 * A driver job: taking one chef's part of an order from their kitchen to the customer. A chef (or an
 * admin) asks nearby drivers or picks one; the driver collects, delivers and is paid the fee once the
 * customer confirms.
 */
export const deliveries = mysqlTable("deliveries", {
    id: int("id").autoincrement().primaryKey(),
    orderId: int("order_id").references(() => orders.id, { onDelete: "cascade" }).notNull(),
    chefId: int("chef_id").references(() => chefs.id, { onDelete: "cascade" }).notNull(),
    driverId: int("driver_id").references(() => drivers.id, { onDelete: "set null" }),
    // requested (open to nearby drivers) | assigned | picked_up | delivered | cancelled
    status: varchar("status", { length: 20 }).default("requested").notNull(),
    requestedBy: varchar("requested_by", { length: 10 }).default("chef").notNull(), // chef | admin
    fee: double("fee").notNull(),
    assignedAt: timestamp("assigned_at"),
    pickedUpAt: timestamp("picked_up_at"),
    deliveredAt: timestamp("delivered_at"),
    cancelledAt: timestamp("cancelled_at"),
    // pending (until the customer confirms) | due | processing | paid | held | void
    payoutStatus: varchar("payout_status", { length: 20 }).default("pending").notNull(),
    payMethod: varchar("pay_method", { length: 10 }),
    stripeTransferId: varchar("stripe_transfer_id", { length: 64 }),
    payoutError: varchar("payout_error", { length: 300 }),
    // The chef who answered for the driver when the job was given, kept as it was then.
    vouch: json("vouch").$type<{ chefId: number; chefName: string; name: string | null; at: string; version: string }>(),
    paidAt: timestamp("paid_at"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
}, (t) => ({ onePerPart: unique("deliveries_part_unique").on(t.orderId, t.chefId), byDriver: index("deliveries_driver_idx").on(t.driverId, t.status), byStatus: index("deliveries_status_idx").on(t.status) }));

/**
 * The lasting record of each delivery, for complaints and legal claims. Rows are only added, and don't
 * reference the order or driver, so they outlive both. Names are kept as they were at the time.
 */
export const deliveryEvents = mysqlTable("delivery_events", {
    id: int("id").autoincrement().primaryKey(),
    orderId: int("order_id").notNull(),
    chefId: int("chef_id"), // Null when it covers the whole order
    type: varchar("type", { length: 30 }).notNull(), // See lib/deliveryRecords.ts
    actorRole: varchar("actor_role", { length: 10 }).notNull(), // chef | driver | admin | customer | system
    actorName: varchar("actor_name", { length: 255 }),
    driverId: int("driver_id"),
    driverName: varchar("driver_name", { length: 255 }),
    detail: varchar("detail", { length: 1000 }),
    lat: double("lat"),
    lng: double("lng"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
}, (t) => ({ byOrder: index("delivery_events_order_idx").on(t.orderId), byDate: index("delivery_events_date_idx").on(t.createdAt) }));

// Where the food went between the kitchen and the door, as the driver's (or chef's) phone reported it.
export const deliveryPoints = mysqlTable("delivery_points", {
    id: int("id").autoincrement().primaryKey(),
    orderId: int("order_id").notNull(),
    chefId: int("chef_id").notNull(),
    driverId: int("driver_id"), // Null when the chef delivered it
    lat: double("lat").notNull(),
    lng: double("lng").notNull(),
    recordedAt: timestamp("recorded_at").defaultNow().notNull(),
}, (t) => ({ byPart: index("delivery_points_part_idx").on(t.orderId, t.chefId), byDate: index("delivery_points_date_idx").on(t.recordedAt), byDriver: index("delivery_points_driver_idx").on(t.driverId) }));

// Orders whose records are kept for a dispute: nothing on them is deleted while a row is here.
export const deliveryHolds = mysqlTable("delivery_holds", {
    orderId: int("order_id").primaryKey(),
    reason: varchar("reason", { length: 500 }).notNull(),
    heldBy: varchar("held_by", { length: 255 }).notNull(),
    createdAt: timestamp("created_at").defaultNow().notNull(),
});

// === CHEF CONTRACTS ===
// Each version of the contract chefs sign. MYUKCHEF's people sign a version once; it then goes to every
// chef already signed. Changing the words removes those signatures, so nobody signs text they haven't seen.
export const contracts = mysqlTable("contracts", {
    id: int("id").autoincrement().primaryKey(),
    title: varchar("title", { length: 150 }).notNull(),
    clauses: json("clauses").$type<{ heading: string; text: string }[]>().notNull(),
    company: varchar("company", { length: 600 }), // The legal name, number and address it's made with
    readyAt: timestamp("ready_at"), // When the last of MYUKCHEF's signatures was added
    archivedAt: timestamp("archived_at"),
    createdBy: varchar("created_by", { length: 255 }),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    updatedAt: timestamp("updated_at").defaultNow().notNull(),
});

export const contractSignatories = mysqlTable("contract_signatories", {
    id: int("id").autoincrement().primaryKey(),
    contractId: int("contract_id").references(() => contracts.id, { onDelete: "cascade" }).notNull(),
    role: varchar("role", { length: 10 }).notNull(), // admin | ceo | lawyer
    name: varchar("name", { length: 150 }).notNull(),
    jobTitle: varchar("job_title", { length: 150 }),
    email: varchar("email", { length: 255 }).notNull(),
    // Only a fingerprint of the emailed link is kept, so nobody can sign for someone else from here.
    tokenHash: varchar("token_hash", { length: 64 }),
    tokenExpiresAt: timestamp("token_expires_at"),
    askedAt: timestamp("asked_at"),
    signature: varchar("signature", { length: 150 }),
    signedAt: timestamp("signed_at"),
    signedIp: varchar("signed_ip", { length: 60 }),
    contentHash: varchar("content_hash", { length: 64 }),
}, (t) => ({ oneEach: unique("contract_signatories_role").on(t.contractId, t.role), byToken: index("contract_signatories_token_idx").on(t.tokenHash) }));

// The copy one chef was sent. It holds the full wording and signatures, so it never changes afterwards.
export const chefContracts = mysqlTable("chef_contracts", {
    id: int("id").autoincrement().primaryKey(),
    chefId: int("chef_id").notNull(),
    contractId: int("contract_id").notNull(),
    status: varchar("status", { length: 12 }).default("sent").notNull(), // sent | signed | withdrawn
    snapshot: json("snapshot").$type<ContractSnapshot>().notNull(),
    contentHash: varchar("content_hash", { length: 64 }).notNull(),
    sentBy: varchar("sent_by", { length: 255 }),
    sentAt: timestamp("sent_at").defaultNow().notNull(),
    viewedAt: timestamp("viewed_at"),
    signature: varchar("signature", { length: 150 }),
    signedAt: timestamp("signed_at"),
    signedIp: varchar("signed_ip", { length: 60 }),
    signedDevice: varchar("signed_device", { length: 300 }),
}, (t) => ({ byChef: index("chef_contracts_chef_idx").on(t.chefId) }));

export interface ContractSnapshot {
    title: string;
    company: string;
    clauses: { heading: string; text: string }[];
    signatures: { role: string; name: string; jobTitle: string | null; signature: string; signedAt: string }[];
    chef: { legalName: string; tradingName: string; address: string };
}

// The checks an admin makes by hand before a chef can be sent their contract: who checked, and when.
export const chefChecks = mysqlTable("chef_checks", {
    chefId: int("chef_id").references(() => chefs.id, { onDelete: "cascade" }).notNull(),
    check: varchar("check_key", { length: 20 }).notNull(), // identity | right_to_work | council
    checkedBy: varchar("checked_by", { length: 255 }).notNull(),
    checkedAt: timestamp("checked_at").defaultNow().notNull(),
}, (t) => ({ pk: primaryKey({ columns: [t.chefId, t.check] }) }));

// === EVENT CONTRACTS ===
// A chef's own written contract with a customer for one event, once the customer has accepted their quote.
// The booking's details are copied in when it's sent, so later changes can't alter what was signed.
export const eventContracts = mysqlTable("event_contracts", {
    id: int("id").autoincrement().primaryKey(),
    quoteId: int("quote_id").references(() => eventQuotes.id, { onDelete: "cascade" }).notNull(),
    status: varchar("status", { length: 12 }).default("draft").notNull(), // draft | sent | changes | signed
    clauses: json("clauses").$type<{ heading: string; text: string }[]>().notNull(),
    facts: json("facts").$type<EventContractFacts>(),
    contentHash: varchar("content_hash", { length: 64 }),
    chefSignature: varchar("chef_signature", { length: 150 }),
    chefSignedAt: timestamp("chef_signed_at"),
    chefSignedIp: varchar("chef_signed_ip", { length: 60 }),
    customerSignature: varchar("customer_signature", { length: 150 }),
    customerSignedAt: timestamp("customer_signed_at"),
    customerSignedIp: varchar("customer_signed_ip", { length: 60 }),
    changesNote: varchar("changes_note", { length: 1000 }),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    updatedAt: timestamp("updated_at").defaultNow().notNull(),
}, (t) => ({ byQuote: index("event_contracts_quote_idx").on(t.quoteId) }));

export interface EventContractFacts {
    eventName: string; date: string; time: string; guests: string; venue: string;
    chefName: string; customerName: string;
    items: { label: string; amount: number }[]; serviceFee: number; total: number; attends: string;
}
