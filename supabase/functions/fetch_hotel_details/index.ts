// fetch_hotel_details
//
// Fetches LiteAPI hotel detail (/data/hotel) for resorts that have a
// liteapi_hotel_id but no room list in resorts.cap_raw_detail, and reports
// the hotel name LiteAPI returns next to ours so a wrong mapping is caught
// before anything is saved.
//
// POST { resort_ids: uuid[] (max 30), apply?: boolean }
//   apply=false (default): dry run — report only, nothing written.
//   apply=true: write cap_raw_detail for the listed resorts whose returned
//   name matches ours (name_match=true). The trg_sync_resort_rooms trigger
//   then builds their resort_rooms catalog. cap_fetched_at and the cap_*
//   flags are NOT touched (search gating reads them).
//
// Only resorts still missing a room list are processed, so the function is
// idempotent and can't overwrite a populated detail.

import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

const VERSION = "fetch_hotel_details_v1";
const LITEAPI_BASE = "https://api.liteapi.travel/v3.0";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const STOP = new Set(["resort", "resorts", "hotel", "hotels", "spa", "and", "the", "by", "an", "a", "all", "inclusive",
  "adults", "only", "experience", "for", "beach", "club", "collection", "autograph", "casino", "golf", "suites", "de", "la", "el"]);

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

// Share of OUR distinctive name tokens found in the partner's name.
function nameScore(ours: string, theirs: string): number {
  const a = tokens(ours), b = new Set(tokens(theirs));
  if (!a.length || !b.size) return 0;
  return a.filter((t) => b.has(t)).length / a.length;
}

Deno.serve(async (req) => {
  const headers = { ...corsHeaders(), "content-type": "application/json" };
  if (req.method === "OPTIONS") return new Response("ok", { status: 200, headers });
  if (req.method !== "POST") return new Response(JSON.stringify({ version: VERSION, error: "POST only" }), { status: 405, headers });
  try {
    const body = await req.json().catch(() => ({}));
    const ids: string[] = (Array.isArray(body.resort_ids) ? body.resort_ids : []).filter((x: any) => typeof x === "string" && UUID.test(x)).slice(0, 30);
    const apply = body.apply === true;
    if (!ids.length) return new Response(JSON.stringify({ version: VERSION, error: "resort_ids required" }), { status: 400, headers });
    const apiKey = findApiKey();
    if (!apiKey) throw new Error("LiteAPI key missing");
    const sb = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);

    const { data: rows, error } = await sb.from("resorts")
      .select("resort_id, resort_name, country, liteapi_hotel_id, cap_raw_detail").in("resort_id", ids);
    if (error) throw error;
    const todo = (rows ?? []).filter((r: any) => r.liteapi_hotel_id &&
      !(Array.isArray(r.cap_raw_detail?.rooms) && r.cap_raw_detail.rooms.length > 0));

    const byHotel = new Map<string, any>();
    for (const hid of Array.from(new Set(todo.map((r: any) => r.liteapi_hotel_id)))) {
      const ctrl = new AbortController();
      const t = setTimeout(() => ctrl.abort(), 15000);
      try {
        const res = await fetch(`${LITEAPI_BASE}/data/hotel?hotelId=${encodeURIComponent(hid)}`, {
          headers: { "X-API-Key": apiKey, Accept: "application/json" }, signal: ctrl.signal,
        });
        const j = await res.json().catch(() => null);
        byHotel.set(hid, res.ok && j?.data ? { data: j.data } : { error: `HTTP ${res.status}` });
      } catch (e) {
        byHotel.set(hid, { error: String((e as any)?.message ?? e) });
      } finally { clearTimeout(t); }
    }

    const report: any[] = [];
    for (const r of todo) {
      const got = byHotel.get(r.liteapi_hotel_id) || { error: "not fetched" };
      const d = got.data;
      const score = d ? nameScore(r.resort_name, d.name) : 0;
      const nameMatch = score >= 0.6;
      const entry: any = {
        resort_id: r.resort_id, resort_name: r.resort_name, country: r.country, hotel_id: r.liteapi_hotel_id,
        partner_name: d?.name ?? null, partner_country: d?.country ?? null, partner_city: d?.city ?? null,
        rooms: Array.isArray(d?.rooms) ? d.rooms.length : 0, name_score: Math.round(score * 100) / 100,
        name_match: nameMatch, error: got.error ?? null, written: false,
      };
      if (apply && d && nameMatch && entry.rooms > 0) {
        const { error: ue } = await sb.from("resorts").update({ cap_raw_detail: d }).eq("resort_id", r.resort_id);
        entry.written = !ue;
        if (ue) entry.error = ue.message;
      }
      report.push(entry);
    }
    return new Response(JSON.stringify({ version: VERSION, apply, requested: ids.length, processed: todo.length, report }, null, 2), { status: 200, headers });
  } catch (e) {
    return new Response(JSON.stringify({ version: VERSION, error: String((e as any)?.message ?? e) }), { status: 500, headers });
  }
});
