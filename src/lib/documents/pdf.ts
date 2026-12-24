import fs from "node:fs";
import path from "node:path";
import PDFDocument from "pdfkit";
import { eq } from "drizzle-orm";
import { db } from "../../db";
import { siteSettings } from "../../db/schema";
import { getBrand } from "../mail";

/**
 * Every invoice and receipt MYUKCHEF issues (to customers and to chefs) is drawn here, in one branded
 * A4 layout: the logo and contact details at the top, who it's from and to, the lines, the totals, and
 * the company details at the foot of every page. The same PDF is downloaded on the website, in the app
 * and from the admin area, so all three always match.
 */

export interface DocParty { heading: string; lines: (string | null | undefined | false)[] }
export interface DocLine { label: string; note?: string | null; qty?: number; unit?: number; amount: number }
export interface DocTotal { label: string; amount: number; strong?: boolean }
export interface DocModel {
    title: string;
    number: string;
    refs?: (string | null | undefined | false)[];
    status?: { label: string; tone: "paid" | "due" | "void" | "info" };
    stamp?: string; // A faint word across the page, such as PAID
    parties: DocParty[];
    lines: DocLine[];
    withQty?: boolean;
    totals: DocTotal[];
    notes?: (string | null | undefined | false)[];
    footnote?: string;
    filename: string;
    /** For records rather than bills: each step with its time, the route taken, and photos. */
    timeline?: { heading: string; steps: { at: string; label: string; note?: string | null }[] }[];
    routes?: DocRoute[];
    photos?: { caption: string; image: Buffer }[];
    /** For contracts: numbered sections, then who signed and when. */
    clauses?: { heading: string; text: string }[];
    signatures?: { role: string; name: string; signature: string | null; detail: string }[];
    /** Holds personal details, so the foot of each page says so instead of thanking a customer. */
    confidential?: boolean;
}
type Point = { lat: number; lng: number };
export interface DocRoute { heading: string; note?: string; points: Point[]; kitchen: Point | null; door: Point | null }

const BRAND = "#ea580c";
const INK = "#111827";
const DARK = "#1a1614"; // The brand's dark, behind the letterhead
const ON_DARK = "#cfc8c1";
const BRIGHT = "#ff8a4c"; // Orange text that stays readable on the dark band
const MUTED = "#6b7280";
const LINE = "#e5e7eb";
const TINT = "#fff7ed";
const TONES = { paid: ["#dcfce7", "#166534"], due: ["#fef3c7", "#92400e"], void: ["#f3f4f6", "#374151"], info: ["#e0f2fe", "#075985"] } as const;

const PAGE = { w: 595.28, h: 841.89, m: 50 };
const RIGHT = PAGE.w - PAGE.m;
const FOOT = 74; // Space kept at the bottom of every page for the company details

/** The built-in PDF fonts only have Western European letters, so anything else (emoji and so on) is dropped. */
const clean = (text: unknown) => String(text ?? "")
    .replace(/−/g, "-")
    .replace(/[^\x20-\x7E\xA0-\xFF–—‘’“”…•€™\n]/g, "")
    .replace(/[ \t]{2,}/g, " ")
    .trim();
export const money = (n: number) => `${n < 0 ? "-" : ""}£${Math.abs(Number(n) || 0).toFixed(2)}`;

function logoFile() {
    // The server runs from the backend folder (or dist/ inside it).
    const script = process.argv[1] ? path.dirname(process.argv[1]) : process.cwd();
    for (const p of [path.resolve(process.cwd(), "assets/logo.png"), path.resolve(script, "../assets/logo.png"), path.resolve(script, "assets/logo.png")]) {
        try { if (fs.existsSync(p)) return p; } catch { /* keep looking */ }
    }
    return null;
}

/** The company's legal line for the foot of each page, with the VAT number when MYUKCHEF is registered. */
async function companyFooter() {
    const brand = await getBrand();
    const [vat] = await db.select().from(siteSettings).where(eq(siteSettings.key, "vat_config")).limit(1).catch(() => []);
    const v = (vat?.value ?? {}) as { registered?: boolean; number?: string };
    const vatLine = v.registered && v.number ? `VAT number ${v.number}` : "";
    return { brand, legal: [brand.legal, vatLine].filter(Boolean).join(" · ") };
}

export async function renderPdf(model: DocModel): Promise<Buffer> {
    const { brand, legal } = await companyFooter();
    const doc = new PDFDocument({ size: "A4", margin: PAGE.m, bufferPages: true, info: { Title: `${model.title} ${model.number}`, Author: brand.name, Creator: brand.name } });
    const chunks: Buffer[] = [];
    doc.on("data", (c: Buffer) => chunks.push(c));
    const done = new Promise<Buffer>((resolve, reject) => { doc.on("end", () => resolve(Buffer.concat(chunks))); doc.on("error", reject); });

    const text = (value: unknown, x: number, y: number, opts: PDFKit.Mixins.TextOptions & { size?: number; bold?: boolean; color?: string } = {}) => {
        const { size = 10, bold = false, color = INK, ...rest } = opts;
        doc.font(bold ? "Helvetica-Bold" : "Helvetica").fontSize(size).fillColor(color).text(clean(value), x, y, { lineGap: 1.5, ...rest });
        return doc.y;
    };
    const heightOf = (value: unknown, width: number, size = 10, bold = false) => {
        doc.font(bold ? "Helvetica-Bold" : "Helvetica").fontSize(size);
        return doc.heightOfString(clean(value) || " ", { width, lineGap: 1.5 });
    };

    // ===== Header =====
    // A dark band across the top, as tall as what's in it, with an orange stripe under it.
    const refs = (model.refs ?? []).filter(Boolean);
    const contact = [brand.phone, brand.email, "myukchef.com"].filter(Boolean).join("  ·  ");
    const titleW = RIGHT - 320;
    const titleH = heightOf(model.title.toUpperCase(), titleW, 20, true);
    const rightH = titleH + 18 + refs.length * 13 + (model.status ? 26 : 0);
    const leftH = 24 + heightOf(contact, 200, 8.5) + (brand.address ? heightOf(brand.address, 200, 8.5) + 1 : 0);
    const bandH = Math.max(rightH, leftH, 58) + 48;
    doc.rect(0, 0, PAGE.w, bandH).fill(DARK);
    doc.rect(0, bandH, PAGE.w, 5).fill(BRAND);
    const logo = logoFile();
    if (logo) {
        doc.save();
        doc.roundedRect(PAGE.m, 26, 58, 58, 12).clip();
        doc.image(logo, PAGE.m, 26, { width: 58, height: 58 });
        doc.restore();
    }
    const bx = logo ? PAGE.m + 72 : PAGE.m;
    text(brand.name, bx, 28, { size: 18, bold: true, color: "#ffffff", width: 200 });
    text(contact, bx, 51, { size: 8.5, color: ON_DARK, width: 200 });
    if (brand.address) text(brand.address, bx, doc.y + 1, { size: 8.5, color: ON_DARK, width: 200 });

    text(model.title.toUpperCase(), 320, 26, { size: 20, bold: true, color: BRIGHT, width: titleW, align: "right" });
    text(model.number, 320, doc.y + 1, { size: 11, bold: true, color: "#ffffff", width: titleW, align: "right" });
    for (const ref of refs) text(ref, 320, doc.y + 1, { size: 9, color: ON_DARK, width: titleW, align: "right" });
    if (model.status) {
        const [bg, fg] = TONES[model.status.tone];
        doc.font("Helvetica-Bold").fontSize(8.5);
        const label = clean(model.status.label).toUpperCase();
        const w = doc.widthOfString(label, { characterSpacing: 0.6 }) + 20;
        const sy = doc.y + 6;
        doc.roundedRect(RIGHT - w, sy, w, 18, 9).fill(bg);
        doc.fillColor(fg).text(label, RIGHT - w, sy + 5, { width: w, align: "center", characterSpacing: 0.6 });
    }
    let y = bandH + 29;

    // ===== Parties =====
    const parties = model.parties.filter((p) => p.lines.some(Boolean)).slice(0, 3);
    const colW = (RIGHT - PAGE.m - (parties.length - 1) * 18) / Math.max(parties.length, 1);
    let partiesBottom = y;
    parties.forEach((p, i) => {
        const x = PAGE.m + i * (colW + 18);
        text(p.heading.toUpperCase(), x, y, { size: 7.5, bold: true, color: "#c2410c", width: colW, characterSpacing: 0.8 });
        let py = doc.y + 3;
        p.lines.filter(Boolean).forEach((line, j) => { py = text(line, x, py, { size: j === 0 ? 10.5 : 9.5, bold: j === 0, width: colW }) + 1; });
        partiesBottom = Math.max(partiesBottom, py);
    });
    y = partiesBottom + 22;

    // ===== Lines =====
    const qty = !!model.withQty;
    const col = qty
        ? { desc: [PAGE.m + 10, 270], qty: [PAGE.m + 290, 40], unit: [PAGE.m + 340, 70], amt: [RIGHT - 90, 80] }
        : { desc: [PAGE.m + 10, 360], qty: [0, 0], unit: [0, 0], amt: [RIGHT - 110, 100] };
    const pageBottom = PAGE.h - FOOT - 20;
    const tableHead = () => {
        doc.rect(PAGE.m, y, RIGHT - PAGE.m, 24).fill(TINT);
        const h = (label: string, [x, w]: number[], align: "left" | "right" = "left") => text(label, x, y + 8, { size: 7.5, bold: true, color: "#9a3412", width: w, align, characterSpacing: 0.8 });
        h("DESCRIPTION", col.desc);
        if (qty) { h("QTY", col.qty, "right"); h("UNIT PRICE", col.unit, "right"); }
        h("AMOUNT", col.amt, "right");
        y += 30;
    };
    if (model.lines.length) tableHead();
    for (const line of model.lines) {
        const rowH = heightOf(line.label, col.desc[1], 10) + (line.note ? heightOf(line.note, col.desc[1], 8.5) + 2 : 0) + 12;
        if (y + rowH > pageBottom) { doc.addPage(); doc.rect(0, 0, PAGE.w, 8).fill(BRAND); y = PAGE.m; tableHead(); }
        text(line.label, col.desc[0], y, { size: 10, width: col.desc[1] });
        if (line.note) text(line.note, col.desc[0], doc.y + 1, { size: 8.5, color: MUTED, width: col.desc[1] });
        if (qty && line.qty != null) text(String(line.qty), col.qty[0], y, { size: 10, width: col.qty[1], align: "right" });
        if (qty && line.unit != null) text(money(line.unit), col.unit[0], y, { size: 10, width: col.unit[1], align: "right" });
        text(money(line.amount), col.amt[0], y, { size: 10, width: col.amt[1], align: "right" });
        y += rowH;
        doc.moveTo(PAGE.m, y - 6).lineTo(RIGHT, y - 6).lineWidth(0.6).strokeColor(LINE).stroke();
    }

    // ===== Totals =====
    const tx = 320, tw = RIGHT - tx;
    const needed = model.totals.length * 20 + 30;
    if (y + needed > pageBottom) { doc.addPage(); doc.rect(0, 0, PAGE.w, 8).fill(BRAND); y = PAGE.m; }
    y += 6;
    for (const t of model.totals) {
        if (t.strong) {
            y += 4;
            doc.roundedRect(tx - 10, y - 7, tw + 10, 30, 8).fill(BRAND);
            text(t.label, tx, y + 2, { size: 11, bold: true, color: "#ffffff", width: tw - 110 });
            text(money(t.amount), RIGHT - 110, y, { size: 14, bold: true, color: "#ffffff", width: 100, align: "right" });
            y += 32;
        } else {
            text(t.label, tx, y, { size: 9.5, color: MUTED, width: tw - 100 });
            text(money(t.amount), RIGHT - 100, y, { size: 9.5, width: 100, align: "right" });
            y += 18;
        }
    }

    const newPage = () => { doc.addPage(); doc.rect(0, 0, PAGE.w, 8).fill(BRAND); y = PAGE.m; };
    const heading = (label: string, room: number) => {
        if (y + 26 + room > pageBottom) newPage();
        text(label, PAGE.m, y, { size: 12, bold: true, width: RIGHT - PAGE.m });
        y = doc.y + 8;
    };
    // ===== Contracts: the sections and the signatures =====
    for (const [i, clause] of (model.clauses ?? []).entries()) {
        const w = RIGHT - PAGE.m;
        heading(`${i + 1}. ${clause.heading}`, 30);
        for (const paragraph of clause.text.split(/\n+/).filter((p) => p.trim())) {
            const h = heightOf(paragraph, w, 9.5);
            if (y + h > pageBottom) newPage();
            text(paragraph, PAGE.m, y, { size: 9.5, width: w });
            y += h + 6;
        }
        y += 8;
    }
    if (model.signatures?.length) {
        heading("Signatures", 110);
        const w = (RIGHT - PAGE.m - 18) / 2;
        for (let i = 0; i < model.signatures.length; i += 2) {
            if (y + 100 > pageBottom) newPage();
            model.signatures.slice(i, i + 2).forEach((s, j) => {
                const x = PAGE.m + j * (w + 18);
                doc.roundedRect(x, y, w, 90, 8).lineWidth(0.8).strokeColor(LINE).stroke();
                text(s.role.toUpperCase(), x + 12, y + 10, { size: 7.5, bold: true, color: MUTED, width: w - 24, characterSpacing: 0.8 });
                if (s.signature) doc.font("Times-Italic").fontSize(19).fillColor(INK).text(clean(s.signature), x + 12, y + 23, { width: w - 24, height: 24, ellipsis: true, lineBreak: false });
                doc.moveTo(x + 12, y + 48).lineTo(x + w - 12, y + 48).lineWidth(0.6).strokeColor(MUTED).stroke();
                text(s.name, x + 12, y + 54, { size: 9, bold: true, width: w - 24, height: 12, ellipsis: true });
                text(s.detail, x + 12, y + 68, { size: 8, color: MUTED, width: w - 24, height: 12, ellipsis: true });
            });
            y += 102;
        }
    }

    // ===== Records: what happened, the route and photos =====
    for (const part of model.timeline ?? []) {
        heading(part.heading, 40);
        for (const step of part.steps) {
            const w = RIGHT - PAGE.m - 150;
            const h = heightOf(step.label, w, 10, true) + (step.note ? heightOf(step.note, w, 8.5) + 2 : 0) + 10;
            if (y + h > pageBottom) newPage();
            text(step.at, PAGE.m, y + 1, { size: 8.5, color: MUTED, width: 130 });
            doc.circle(PAGE.m + 138, y + 6, 3).fill(BRAND);
            text(step.label, PAGE.m + 150, y, { size: 10, bold: true, width: w });
            if (step.note) text(step.note, PAGE.m + 150, doc.y + 1, { size: 8.5, color: MUTED, width: w });
            y += h;
        }
        y += 10;
    }
    for (const route of model.routes ?? []) {
        const all = [...route.points, ...[route.kitchen, route.door].filter((p): p is Point => !!p)];
        if (!all.length) continue;
        const boxH = 220;
        heading(route.heading, boxH + 30);
        const boxW = RIGHT - PAGE.m;
        doc.roundedRect(PAGE.m, y, boxW, boxH, 10).fill("#f9fafb");
        // Longitude degrees are shorter than latitude degrees this far north.
        const midLat = (Math.max(...all.map((p) => p.lat)) + Math.min(...all.map((p) => p.lat))) / 2;
        const squash = Math.cos((midLat * Math.PI) / 180);
        const xs = all.map((p) => p.lng * squash);
        const cx = (Math.max(...xs) + Math.min(...xs)) / 2;
        const scale = Math.min((boxW - 100) / Math.max(Math.max(...xs) - Math.min(...xs), 0.0005), (boxH - 60) / Math.max(Math.max(...all.map((p) => p.lat)) - Math.min(...all.map((p) => p.lat)), 0.0005));
        const at = (p: Point): [number, number] => [PAGE.m + boxW / 2 + (p.lng * squash - cx) * scale, y + boxH / 2 - (p.lat - midLat) * scale];
        if (route.points.length > 1) {
            doc.moveTo(...at(route.points[0]!));
            for (const p of route.points.slice(1)) doc.lineTo(...at(p));
            doc.lineWidth(2).strokeColor(BRAND).stroke();
        }
        for (const p of route.points) doc.circle(...at(p), 1.6).fill(BRAND);
        for (const [p, label, colour] of [[route.kitchen, "Kitchen", "#9a3412"], [route.door, "Delivery address", INK]] as const) {
            if (!p) continue;
            const [px, py] = at(p);
            doc.circle(px, py, 5).fill(colour);
            text(label, Math.min(Math.max(px - 50, PAGE.m + 4), RIGHT - 104), py - 18, { size: 8, bold: true, color: colour, width: 100, align: "center" });
        }
        y += boxH + 6;
        if (route.note) { text(route.note, PAGE.m, y, { size: 8.5, color: MUTED, width: boxW }); y = doc.y; }
        y += 16;
    }
    for (const photo of model.photos ?? []) {
        heading(photo.caption, 250);
        doc.image(photo.image, PAGE.m, y, { fit: [RIGHT - PAGE.m, 240] });
        y += 256;
    }

    // ===== Notes =====
    const notes = (model.notes ?? []).filter(Boolean) as string[];
    if (notes.length) {
        y += 14;
        const w = RIGHT - PAGE.m - 28;
        const h = notes.reduce((s, n) => s + heightOf(n, w, 9) + 4, 0) + 20;
        if (y + h > pageBottom) { doc.addPage(); doc.rect(0, 0, PAGE.w, 8).fill(BRAND); y = PAGE.m; }
        doc.roundedRect(PAGE.m, y, RIGHT - PAGE.m, h, 10).fill("#f9fafb");
        doc.rect(PAGE.m, y, 3, h).fill(BRAND);
        let ny = y + 10;
        for (const n of notes) ny = text(n, PAGE.m + 16, ny, { size: 9, width: w }) + 4;
        y += h;
    }
    if (model.footnote) {
        y += 14;
        if (y + heightOf(model.footnote, RIGHT - PAGE.m, 8) > pageBottom) { doc.addPage(); y = PAGE.m; }
        text(model.footnote, PAGE.m, y, { size: 8, color: MUTED, width: RIGHT - PAGE.m });
    }

    // ===== On every page: the stamp and the company details =====
    const range = doc.bufferedPageRange();
    for (let i = range.start; i < range.start + range.count; i++) {
        doc.switchToPage(i);
        if (model.stamp) {
            doc.save();
            doc.rotate(-24, { origin: [PAGE.w / 2, PAGE.h / 2] });
            doc.font("Helvetica-Bold").fontSize(110).fillColor(model.status?.tone === "void" ? "#6b7280" : "#16a34a").fillOpacity(0.06)
                .text(clean(model.stamp), 0, PAGE.h / 2 - 60, { width: PAGE.w, align: "center", lineBreak: false });
            doc.restore();
            doc.fillOpacity(1);
        }
        const bottom = doc.page.margins.bottom;
        doc.page.margins.bottom = 0;
        const fy = PAGE.h - FOOT + 14;
        doc.rect(0, PAGE.h - 6, PAGE.w, 6).fill(BRAND);
        doc.moveTo(PAGE.m, fy).lineTo(RIGHT, fy).lineWidth(0.6).strokeColor(LINE).stroke();
        text(model.clauses ? `Questions about this contract? ${brand.email}` : model.confidential ? "Confidential: contains personal details. Share it only with people who need it for this matter." : `Thank you for choosing ${brand.name}. Questions? ${brand.email}`, PAGE.m, fy + 9, { size: 8, bold: true, color: INK, width: RIGHT - PAGE.m, align: "center", lineBreak: false });
        if (legal) text(legal, PAGE.m, fy + 22, { size: 7.5, color: MUTED, width: RIGHT - PAGE.m, align: "center", height: 20, ellipsis: true });
        text(`${model.number}  ·  Page ${i - range.start + 1} of ${range.count}`, PAGE.m, PAGE.h - 22, { size: 7, color: MUTED, width: RIGHT - PAGE.m, align: "center", lineBreak: false });
        doc.page.margins.bottom = bottom;
    }
    doc.end();
    return done;
}

/** Sends a document as a PDF download. */
export async function sendPdf(res: import("express").Response, model: DocModel, inline = false) {
    const pdf = await renderPdf(model);
    res.setHeader("Content-Type", "application/pdf");
    res.setHeader("Content-Disposition", `${inline ? "inline" : "attachment"}; filename="${model.filename.replace(/[^\w.-]/g, "_")}"`);
    res.setHeader("Cache-Control", "private, no-store");
    res.send(pdf);
}
