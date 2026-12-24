export interface GeoPoint {
    lat: number;
    lng: number;
    label?: string;
}

const REQUEST_TIMEOUT_MS = 4000;

export function milesBetween(a: { lat: number; lng: number }, b: { lat: number; lng: number }) {
    const toRad = (d: number) => (d * Math.PI) / 180;
    const dLat = toRad(b.lat - a.lat);
    const dLng = toRad(b.lng - a.lng);
    const h = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(a.lat)) * Math.cos(toRad(b.lat)) * Math.sin(dLng / 2) ** 2;
    return 3958.8 * 2 * Math.asin(Math.sqrt(h));
}

/** About 1km of blur, so a chef's home address can't be worked out from public data. */
export const blurCoordinate = (n: number | null) => (n === null ? null : Math.round(n * 100) / 100);

/** Words that mean part of a chef's address is a street or a building, not a town or area. */
const STREET = /\b(street|st|road|rd|lane|ln|avenue|ave|close|drive|crescent|terrace|way|court|gardens|grove|place|mews|row|walk|hill|house|flat|apartment|apt|unit|floor|cottage|farm|building|block|suite|studio|kitchen)\.?$|^(flat|apartment|apt|unit|suite|floor|block|studio)\b/i;
const COUNTRY = /^(uk|u\.k\.|united kingdom|great britain|england|scotland|wales|northern ireland)$/i;
const POSTCODE = /\b[A-Z]{1,2}\d[A-Z\d]?(\s*\d[A-Z]{2})?\b/gi;

/**
 * What customers see for where a chef is: the area the chef chose, or the town from their address.
 * "12 Fieldgate Street, London E1 1JU" becomes "London". When it isn't clear which part is the town,
 * it shows less rather than more, down to just the first half of the postcode ("E1").
 */
export function chefArea(chef: { publicArea?: string | null; location: string | null }): string | null {
    if (chef.publicArea?.trim()) return chef.publicArea.trim();
    const parts = (chef.location ?? "").split(/[,\n]/).map((p) => p.trim()).filter((p) => p && !COUNTRY.test(p));
    const safe = parts.map((p) => p.replace(POSTCODE, "").trim()).filter((p) => p && !/\d/.test(p) && !STREET.test(p) && !COUNTRY.test(p));
    // Something was a house or street, so only the last part is certain to be the town.
    const hasStreet = parts.length > 2 || parts.some((p) => /\d/.test(p.replace(POSTCODE, "")) || STREET.test(p));
    if (safe.length) return (hasStreet ? safe.slice(-1) : safe).join(", ");
    return chef.location?.match(/\b([A-Z]{1,2}\d[A-Z\d]?)\s*\d[A-Z]{2}\b/i)?.[1]?.toUpperCase() ?? null;
}

/** Checks the area a chef types for customers to see. Empty means "work it out from my address". */
export function cleanPublicArea(value: unknown): string | null {
    const area = typeof value === "string" ? value.replace(/\s+/g, " ").trim() : "";
    if (!area) return null;
    const street = area.split(",").some((p) => /\b(street|road|rd|lane|avenue|close|drive|crescent|terrace|flat|apartment|cottage)\.?$|^(flat|apartment|unit)\b/i.test(p.trim()) && !p.includes("-"));
    if (area.length > 60 || !/^[\p{L}\s,.'’()&-]+$/u.test(area) || street) {
        throw Object.assign(new Error("Customers see this, so only give a town or area, such as Salford or Peckham, London. Leave out house numbers, streets and postcodes."), { status: 400 });
    }
    return area;
}

/** A full postcode can point to a handful of homes, so the public only sees the area ("E1"). */
export const publicArea = (location: string | null) =>
    location?.replace(/\b([A-Z]{1,2}\d[A-Z\d]?)\s*\d[A-Z]{2}\b/gi, (_m, outward: string) => outward.toUpperCase()) ?? null;

export const parseCoordinates = (lat: unknown, lng: unknown): { lat: number; lng: number } | null => {
    if (lat === undefined || lng === undefined || lat === "" || lng === "") return null;
    const point = { lat: Number(lat), lng: Number(lng) };
    const valid = Number.isFinite(point.lat) && Number.isFinite(point.lng) && Math.abs(point.lat) <= 90 && Math.abs(point.lng) <= 180;
    return valid ? point : null;
};

async function fromGoogle(query: string, key: string): Promise<GeoPoint | null> {
    const url = `https://maps.googleapis.com/maps/api/geocode/json?address=${encodeURIComponent(query)}&components=country:GB&region=uk&key=${key}`;
    const res = await fetch(url, { signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
    const data: any = await res.json();
    const result = data.results?.[0];
    if (data.status !== "OK" || !result) {
        if (data.status !== "ZERO_RESULTS") console.error("Google geocoding error:", data.status);
        return null;
    }
    return { lat: result.geometry.location.lat, lng: result.geometry.location.lng, label: result.formatted_address };
}

/** Free UK lookup used until a Google key is added. Handles postcodes and place names. */
async function fromPostcodesIo(query: string): Promise<GeoPoint | null> {
    const postcode = query.match(/[A-Z]{1,2}\d[A-Z\d]?\s*\d[A-Z]{2}/i)?.[0];
    const url = postcode
        ? `https://api.postcodes.io/postcodes/${encodeURIComponent(postcode)}`
        : `https://api.postcodes.io/places?q=${encodeURIComponent(query.split(",")[0].trim())}&limit=1`;
    const res = await fetch(url, { signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
    if (!res.ok) return null;
    const data: any = await res.json();
    const hit = Array.isArray(data.result) ? data.result[0] : data.result;
    if (!hit) return null;
    if (postcode) return { lat: hit.latitude, lng: hit.longitude, label: hit.postcode };
    return { lat: hit.latitude, lng: hit.longitude, label: hit.name_1 };
}

export async function geocode(query: string | null | undefined): Promise<GeoPoint | null> {
    const q = query?.trim();
    if (!q) return null;
    // Tests only: "TE30 1AA" is 30 miles due north of a fixed point, so no network is needed.
    if (process.env.GEOCODE_STUB === "1") {
        const miles = q.match(/^TE(\d+)\s/i)?.[1];
        if (miles !== undefined) return { lat: 51.5 + Number(miles) / 69.05, lng: -0.1, label: q.toUpperCase() };
    }
    try {
        const key = process.env.GOOGLE_MAPS_API_KEY;
        return key ? await fromGoogle(q, key) : await fromPostcodesIo(q);
    } catch (error) {
        console.error("Geocoding failed:", (error as Error).message);
        return null;
    }
}
