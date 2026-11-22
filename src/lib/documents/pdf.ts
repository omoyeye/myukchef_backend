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
}

const BRAND = "#ea580c";
const INK = "#111827";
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
    doc.rect(0, 0, PAGE.w, 8).fill(BRAND);
    const logo = logoFile();
    if (logo) doc.image(logo, PAGE.m, 34, { fit: [54, 54] });
    const bx = logo ? PAGE.m + 66 : PAGE.m;
    text(brand.name, bx, 38, { size: 17, bold: true, color: BRAND, width: 240 });
    const contact = [brand.phone, brand.email, "myukchef.com"].filter(Boolean).join("  ·  ");
    text(contact, bx, 60, { size: 8.5, color: MUTED, width: 250 });
    if (brand.address) text(brand.address, bx, doc.y + 1, { size: 8.5, color: MUTED, width: 250 });
    let leftBottom = Math.max(doc.y, 92);

    text(model.title.toUpperCase(), 300, 36, { size: 20, bold: true, width: RIGHT - 300, align: "right", characterSpacing: 0.5 });
    text(model.number, 300, doc.y + 2, { size: 11, bold: true, width: RIGHT - 300, align: "right" });
    for (const ref of (model.refs ?? []).filter(Boolean)) text(ref, 300, doc.y + 1, { size: 9, color: MUTED, width: RIGHT - 300, align: "right" });
    if (model.status) {
        const [bg, fg] = TONES[model.status.tone];
        doc.font("Helvetica-Bold").fontSize(8.5);
        const label = clean(model.status.label).toUpperCase();
        const w = doc.widthOfString(label) + 18;
        const y = doc.y + 6;
        doc.roundedRect(RIGHT - w, y, w, 18, 9).fill(bg);
        doc.fillColor(fg).text(label, RIGHT - w, y + 5, { width: w, align: "center", characterSpacing: 0.6 });
        doc.y = y + 18;
    }
    let y = Math.max(leftBottom, doc.y) + 22;
    doc.moveTo(PAGE.m, y).lineTo(RIGHT, y).lineWidth(1).strokeColor(LINE).stroke();
    y += 18;

    // ===== Parties =====
    const parties = model.parties.filter((p) => p.lines.some(Boolean)).slice(0, 3);
    const colW = (RIGHT - PAGE.m - (parties.length - 1) * 18) / Math.max(parties.length, 1);
    let partiesBottom = y;
    parties.forEach((p, i) => {
        const x = PAGE.m + i * (colW + 18);
        text(p.heading.toUpperCase(), x, y, { size: 7.5, bold: true, color: MUTED, width: colW, characterSpacing: 0.8 });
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
    tableHead();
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
        doc.moveTo(PAGE.m, fy).lineTo(RIGHT, fy).lineWidth(0.6).strokeColor(LINE).stroke();
        text(`Thank you for choosing ${brand.name}. Questions? ${brand.email}`, PAGE.m, fy + 9, { size: 8, bold: true, color: INK, width: RIGHT - PAGE.m, align: "center", lineBreak: false });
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
