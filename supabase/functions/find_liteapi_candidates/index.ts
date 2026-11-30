// find_liteapi_candidates
//
// Read-only lookup for resorts whose LiteAPI link is wrong or missing. For
// each resort it asks LiteAPI's hotel list for (a) hotels within radius_m of
// our coordinates and (b) hotels in the same country whose name contains our
// resort's core name, then ranks the merged candidates by name similarity and
// distance. Nothing is written: an operator reviews the candidates and links
// the right one by hand.
//
// Calls are paced (~350 ms apart) and retried with backoff on HTTP 429, so
// keep batches small (5 or so) to stay inside the edge function time limit.
//
// POST { resort_ids: uuid[] (max 15), radius_m?: number (1000–10000, default
//        3000), top?: number (1–10, default 6), detail_top?: number (0–3,
//        default 2) }
//   detail_top: fetch /data/hotel for that many top candidates per resort and
//   report their room count, so a listing with no rooms (or a private rental)
//   is visible before linking.
//
// Each candidate carries `linked_to`: our resorts already pointing at that
// LiteAPI id, so a choice that would create a duplicate link is obvious.

import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

const VERSION = "find_liteapi_candidates_v2_paced";
const LITEAPI_BASE = "https://api.liteapi.travel/v3.0";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const STOP = new Set(["resort", "resorts", "hotel", "hotels", "spa", "and", "the", "by", "an", "a", "all", "inclusive",
  "adults", "only", "experience", "for", "beach", "club", "collection", "autograph", "casino", "golf", "suites", "de",
  "la", "el", "at", "couples", "of", "&"]);

const COUNTRY_CODES: Record<string, string> = {
  "mexico": "MX", "dominican republic": "DO", "jamaica": "JM", "saint lucia": "LC", "barbados": "BB",
  "costa rica": "CR", "antigua and barbuda": "AG", "antigua": "AG", "aruba": "AW", "colombia": "CO",
  "turks and caicos": "TC", "turks and caicos islands": "TC", "bahamas": "BS", "the bahamas": "BS",
  "curacao": "CW", "curaçao": "CW", "belize": "BZ", "grenada": "GD", "honduras": "HN", "panama": "PA",
  "sint maarten": "SX", "saint martin": "MF", "british virgin islands": "VG", "puerto rico": "PR",
  "us virgin islands": "VI", "saint thomas": "VI", "st thomas": "VI", "cayman islands": "KY", "bermuda": "BM",
  "saint kitts and nevis": "KN", "anguilla": "AI", "ecuador": "EC", "peru": "PE", "guatemala": "GT",
  "el salvador": "SV", "nicaragua": "NI", "bonaire": "BQ", "martinique": "MQ", "guadeloupe": "GP",
  "saint vincent and the grenadines": "VC", "dominica": "DM", "trinidad and tobago": "TT",
};

function corsHeaders() {
  return {
    "access-control-allow-origin": "*",
    "access-control-allow-headers": "authorization, x-client-info, apikey, content-type",
    "access-control-allow-methods": "POST, OPTIONS",
  };
}

function findApiKey(): string | null {
  for (const n of ["LiteAPI", "LITEAPI", "LITEAPI_SANDBOX_KEY", "LITEAPI_API_KEY"]) {
    const v = Deno.env.get(n);
    if (v && v.length > 10) return v;
  }
  return null;
}

function tokens(s: string): string[] {
  return String(s || "").toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "")
    .replace(/[^a-z0-9]+/g, " ").trim().split(/\s+/).filter((t) => t && !STOP.has(t));
}

// Our name minus marketing tails: "Hideaway at Royalton Riviera Cancun, An
// Autograph Collection ..." -> "Hideaway at Royalton Riviera Cancun".
function coreName(name: string): string {
  return String(name || "").split(/\s+[-–]\s+|,|\(/)[0].replace(/\s+/g, " ").trim();
}

function bigrams(s: string): string[] {
  const t = tokens(s).join(" ");
  const out: string[] = [];
  for (let i = 0; i < t.length - 1; i++) out.push(t.slice(i, i + 2));
  return out;
}

function dice(a: string, b: string): number {
  const A = bigrams(a), B = bigrams(b);
  if (!A.length || !B.length) return 0;
  const counts = new Map<string, number>();
  for (const g of B) counts.set(g, (counts.get(g) ?? 0) + 1);
  let inter = 0;
  for (const g of A) {
    const c = counts.get(g) ?? 0;
    if (c > 0) { inter++; counts.set(g, c - 1); }
  }
  return (2 * inter) / (A.length + B.length);
}

// Share of our distinctive tokens present in theirs, blended with bigram
// Dice so "Waterpark" vs "Water Park" still scores.
function nameScore(ours: string, theirs: string): number {
  const a = tokens(coreName(ours)), b = new Set(tokens(theirs));
  const cover = a.length && b.size ? a.filter((t) => b.has(t)).length / a.length : 0;
  return Math.round((0.6 * cover + 0.4 * dice(coreName(ours), theirs)) * 100) / 100;
}

function distanceKm(lat1: number, lng1: number, lat2: number, lng2: number) {
  const R = 6371, toRad = (d: number) => (d * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1), dLng = toRad(lng2 - lng1);
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(a)));
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// Paced, with backoff on 429: LiteAPI rate-limits bursts of /data calls.
async function liteGet(apiKey: string, path: string, params: Record<string, string>) {
  for (let attempt = 0; ; attempt++) {
    await sleep(attempt === 0 ? 350 : 2000 * 2 ** (attempt - 1));
    const res = await liteGetOnce(apiKey, path, params);
    if (!res.rateLimited || attempt >= 3) return res;
  }
}

async function liteGetOnce(apiKey: string, path: string, params: Record<string, string>) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), 15000);
  try {
    const res = await fetch(`${LITEAPI_BASE}${path}?${new URLSearchParams(params).toString()}`, {
      headers: { "X-API-Key": apiKey, Accept: "application/json" }, signal: ctrl.signal,
    });
    const j = await res.json().catch(() => null);
    if (!res.ok) return { ok: false, rateLimited: res.status === 429, error: `HTTP ${res.status}: ${JSON.stringify(j?.error ?? j ?? "").slice(0, 160)}`, data: null };
    return { ok: true, rateLimited: false, error: null, data: j?.data ?? null };
  } catch (e) {
    return { ok: false, rateLimited: false, error: String((e as any)?.message ?? e), data: null };
  } finally { clearTimeout(t); }
}

const clampInt = (v: any, lo: number, hi: number, dflt: number) => {
  const n = Math.round(Number(v));
  return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : dflt;
};

Deno.serve(async (req) => {
  const headers = { ...corsHeaders(), "content-type": "application/json" };
  if (req.method === "OPTIONS") return new Response("ok", { status: 200, headers });
  if (req.method !== "POST") return new Response(JSON.stringify({ version: VERSION, error: "POST only" }), { status: 405, headers });
  try {
    const body = await req.json().catch(() => ({}));
    const ids: string[] = (Array.isArray(body.resort_ids) ? body.resort_ids : [])
      .filter((x: any) => typeof x === "string" && UUID.test(x)).slice(0, 15);
    if (!ids.length) return new Response(JSON.stringify({ version: VERSION, error: "resort_ids required" }), { status: 400, headers });
    const radiusM = clampInt(body.radius_m, 1000, 10000, 3000);
    const top = clampInt(body.top, 1, 10, 6);
    const detailTop = clampInt(body.detail_top, 0, 3, 2);
    const apiKey = findApiKey();
    if (!apiKey) throw new Error("LiteAPI key missing");
    const sb = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);

    const { data: rows, error } = await sb.from("resorts")
      .select("resort_id, resort_name, country, latitude, longitude, liteapi_hotel_id, liteapi_match_status, service_excluded")
      .in("resort_id", ids);
    if (error) throw error;

    const results: any[] = [];
    for (const r of rows ?? []) {
      const lat = Number(r.latitude), lng = Number(r.longitude);
      const hasGeo = Number.isFinite(lat) && Number.isFinite(lng) && lat !== 0 && lng !== 0;
      const cc = COUNTRY_CODES[String(r.country || "").trim().toLowerCase()] ?? null;
      const core = coreName(r.resort_name);
      const errors: string[] = [];
      const pool = new Map<string, any>();
      const add = (list: any, via: string) => {
        for (const h of Array.isArray(list) ? list : []) {
          if (!h?.id) continue;
          const prev = pool.get(h.id);
          if (prev) { if (!prev.found_by.includes(via)) prev.found_by.push(via); continue; }
          pool.set(h.id, { h, found_by: [via] });
        }
      };

      if (hasGeo) {
        const g = await liteGet(apiKey, "/data/hotels", { latitude: String(lat), longitude: String(lng), radius: String(radiusM), limit: "200" });
        if (g.ok) add(g.data, "nearby"); else errors.push(`nearby: ${g.error}`);
      }
      if (cc && core) {
        const n = await liteGet(apiKey, "/data/hotels", { countryCode: cc, hotelName: core, limit: "50" });
        if (n.ok) add(n.data, "name"); else errors.push(`name: ${n.error}`);
      }

      let cands = Array.from(pool.values()).map(({ h, found_by }) => {
        const hl = Number(h.latitude), hg = Number(h.longitude);
        const km = hasGeo && Number.isFinite(hl) && Number.isFinite(hg) ? Math.round(distanceKm(lat, lng, hl, hg) * 100) / 100 : null;
        const ns = nameScore(r.resort_name, h.name);
        const prox = km == null ? 0 : Math.max(0, 1 - km / 5);
        return {
          hotel_id: h.id, name: h.name ?? null, address: h.address ?? null, city: h.city ?? null,
          stars: h.stars ?? null, rating: h.rating ?? null, review_count: h.reviewCount ?? null,
          chain: h.chain ?? null, hotel_type_id: h.hotelTypeId ?? null,
          distance_km: km, name_score: ns, score: Math.round((0.75 * ns + 0.25 * prox) * 100) / 100,
          found_by, is_current_link: h.id === r.liteapi_hotel_id, linked_to: [] as string[], rooms: null as number | null,
        };
      });
      cands.sort((a, b) => b.score - a.score);
      cands = cands.slice(0, top);

      if (cands.length) {
        const { data: links } = await sb.from("resorts").select("resort_id, resort_name, liteapi_hotel_id")
          .in("liteapi_hotel_id", cands.map((c) => c.hotel_id));
        for (const c of cands) {
          c.linked_to = (links ?? []).filter((l: any) => l.liteapi_hotel_id === c.hotel_id && l.resort_id !== r.resort_id)
            .map((l: any) => l.resort_name);
        }
      }
      for (const c of cands.slice(0, detailTop)) {
        const d = await liteGet(apiKey, "/data/hotel", { hotelId: c.hotel_id });
        if (d.ok) c.rooms = Array.isArray(d.data?.rooms) ? d.data.rooms.length : 0;
        else errors.push(`detail ${c.hotel_id}: ${d.error}`);
      }

      results.push({
        resort_id: r.resort_id, resort_name: r.resort_name, country: r.country, country_code: cc,
        latitude: hasGeo ? lat : null, longitude: hasGeo ? lng : null,
        current_hotel_id: r.liteapi_hotel_id, match_status: r.liteapi_match_status, service_excluded: r.service_excluded,
        searched_name: core, pool_size: pool.size, candidates: cands, errors,
      });
    }
    return new Response(JSON.stringify({ version: VERSION, radius_m: radiusM, results }, null, 2), { status: 200, headers });
  } catch (e) {
    return new Response(JSON.stringify({ version: VERSION, error: String((e as any)?.message ?? e) }), { status: 500, headers });
  }
});
