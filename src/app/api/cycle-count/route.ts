import { NextRequest, NextResponse } from "next/server";
import { createClient } from "@supabase/supabase-js";

export const dynamic = "force-dynamic";

function sb() {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL ?? "";
  const key =
    process.env.SUPABASE_SERVICE_ROLE_KEY ??
    process.env.SERVICE_ROLE_KEY ??
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY ??
    "";
  if (!url || !key) return null;
  return createClient(url, key);
}

export async function GET(req: NextRequest) {
  const client = sb();
  if (!client) return NextResponse.json({ error: "Supabase not configured" }, { status: 500 });

  const sp = new URL(req.url).searchParams;
  const warehouseCode = sp.get("warehouseCode");
  const status = sp.get("status");
  const dateFrom = sp.get("dateFrom");
  const dateTo = sp.get("dateTo");
  const limit = Math.min(parseInt(sp.get("limit") ?? "500"), 10000);

  function buildQuery(from: number, to: number) {
    let q = client!
      .from("cycle_count")
      .select("*")
      .order("counted_at", { ascending: false });
    if (warehouseCode) q = q.eq("warehouse_code", warehouseCode);
    if (status && status !== "ALL") q = q.eq("status", status);
    if (dateFrom) q = q.gte("counted_at", dateFrom);
    if (dateTo) {
      const end = new Date(dateTo);
      end.setDate(end.getDate() + 1);
      q = q.lt("counted_at", end.toISOString());
    }
    return q.range(from, to);
  }

  // Supabase caps at 1000 rows per request — paginate to collect up to `limit`
  const PAGE = 1000;
  const all: Record<string, unknown>[] = [];
  let offset = 0;
  while (all.length < limit) {
    const take = Math.min(PAGE, limit - all.length);
    const { data, error } = await buildQuery(offset, offset + take - 1);
    if (error) return NextResponse.json({ error: error.message }, { status: 500 });
    if (!data || data.length === 0) break;
    all.push(...data);
    if (data.length < take) break;
    offset += take;
  }

  return NextResponse.json({ records: all });
}

export async function PATCH(req: NextRequest) {
  const client = sb();
  if (!client) return NextResponse.json({ error: "Supabase not configured" }, { status: 500 });

  const id = new URL(req.url).searchParams.get("id");
  if (!id) return NextResponse.json({ error: "Missing id" }, { status: 400 });

  const body = (await req.json()) as { adjusted_by?: string; action?: string; expire_date?: string | null };

  if ("expire_date" in body) {
    const { error } = await client.from("cycle_count").update({ expire_date: body.expire_date ?? null }).eq("id", id);
    if (error) return NextResponse.json({ error: error.message }, { status: 500 });
    return NextResponse.json({ ok: true });
  }

  const update =
    body.action === "keep"
      ? { status: "OK", adjusted_by: body.adjusted_by ?? "manager", adjusted_at: new Date().toISOString() }
      : { adjusted: true, adjusted_by: body.adjusted_by ?? "manager", adjusted_at: new Date().toISOString() };

  const { error } = await client.from("cycle_count").update(update).eq("id", id);

  if (error) return NextResponse.json({ error: error.message }, { status: 500 });
  return NextResponse.json({ ok: true });
}
