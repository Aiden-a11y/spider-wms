"use client";

import { useState, useEffect, useCallback, useMemo } from "react";
import { buildLocationOccupancyLookup, getLocationOccupancyInfo } from "@/lib/wms";
import { useAuth } from "@/contexts/auth-context";
import {
  CheckCircle2, AlertCircle, TrendingUp, ClipboardList,
  RefreshCw, Filter, ChevronDown, Loader2, Download,
} from "lucide-react";
import * as XLSX from "xlsx";

/* ─── types ─────────────────────────────────────────────────── */
type Status = "OK" | "OVER" | "SHORT" | "EMPTY";
type CycleRecord = {
  id: string;
  session_id: string;
  warehouse_code: string;
  customer_code: string | null;
  location: string;
  sku: string;
  product_name: string | null;
  lot: string | null;
  expire_date: string | null;
  system_qty: number;
  counted_qty: number;
  difference: number;
  status: Status;
  counted_by: string;
  counted_at: string;
  adjusted: boolean;
  adjusted_by: string | null;
  adjusted_at: string | null;
};

/* ─── helpers ────────────────────────────────────────────────── */
function fmt(iso: string) {
  if (!iso) return "—";
  const d = new Date(iso);
  return d.toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" })
    + " " + d.toLocaleTimeString("en-US", { hour: "2-digit", minute: "2-digit" });
}

function getWeekKey(iso: string): string {
  const d = new Date(iso);
  const day = d.getDay();
  const monday = new Date(d);
  monday.setDate(d.getDate() - ((day + 6) % 7));
  return monday.toLocaleDateString("en-CA");
}

function getWeekLabel(weekKey: string): string {
  const d = new Date(weekKey + "T00:00:00");
  const month = d.toLocaleString("default", { month: "short" });
  const jan1 = new Date(d.getFullYear(), 0, 1);
  const weekNum = Math.ceil(((d.getTime() - jan1.getTime()) / 86400000 + jan1.getDay() + 1) / 7);
  return `${month} W${weekNum}`;
}

function getMonthKey(iso: string): string {
  const d = new Date(iso);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`;
}

function getMonthLabel(monthKey: string): string {
  const [y, m] = monthKey.split("-");
  const d = new Date(parseInt(y), parseInt(m) - 1, 1);
  return d.toLocaleString("default", { month: "short", year: "2-digit" });
}

type Bucket = { label: string; ok: number; discrepancy: number; total: number };

function computeBuckets(records: CycleRecord[], period: "week" | "month"): Bucket[] {
  const bucketCount = period === "week" ? 8 : 6;
  const now = new Date();
  const keys: string[] = [];

  if (period === "week") {
    const day = now.getDay();
    const monday = new Date(now);
    monday.setDate(now.getDate() - ((day + 6) % 7));
    monday.setHours(0, 0, 0, 0);
    for (let i = bucketCount - 1; i >= 0; i--) {
      const d = new Date(monday);
      d.setDate(monday.getDate() - i * 7);
      keys.push(d.toLocaleDateString("en-CA"));
    }
  } else {
    for (let i = bucketCount - 1; i >= 0; i--) {
      const d = new Date(now.getFullYear(), now.getMonth() - i, 1);
      keys.push(`${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`);
    }
  }

  const map: Record<string, { ok: number; discrepancy: number }> = {};
  keys.forEach((k) => (map[k] = { ok: 0, discrepancy: 0 }));

  for (const r of records) {
    const k = period === "week" ? getWeekKey(r.counted_at) : getMonthKey(r.counted_at);
    if (!map[k]) continue;
    if (r.status === "OK" || r.status === "EMPTY") map[k].ok++;
    else map[k].discrepancy++;
  }

  return keys.map((k) => ({
    label: period === "week" ? getWeekLabel(k) : getMonthLabel(k),
    ok: map[k].ok,
    discrepancy: map[k].discrepancy,
    total: map[k].ok + map[k].discrepancy,
  }));
}

/* ─── status badge ───────────────────────────────────────────── */
function StatusBadge({ status }: { status: Status }) {
  const cfg = {
    OK:    "bg-emerald-50 text-emerald-700 border-emerald-200",
    OVER:  "bg-blue-50 text-blue-700 border-blue-200",
    SHORT: "bg-red-50 text-red-700 border-red-200",
    EMPTY: "bg-slate-100 text-slate-500 border-slate-300",
  }[status] ?? "bg-slate-100 text-slate-500 border-slate-300";
  return (
    <span className={`inline-flex items-center px-2 py-0.5 rounded-full text-[11px] font-semibold border ${cfg}`}>
      {status}
    </span>
  );
}

/* ─── bar chart ──────────────────────────────────────────────── */
function BarChart({ buckets }: { buckets: Bucket[] }) {
  if (buckets.length === 0) return null;
  const W = 700; const H = 130;
  const PL = 36; const PR = 12; const PT = 12; const PB = 30;
  const chartW = W - PL - PR;
  const chartH = H - PT - PB;
  const maxVal = Math.max(1, ...buckets.map((b) => Math.max(b.ok, b.discrepancy)));
  const yMax = Math.ceil(maxVal * 1.2);
  const bw = chartW / buckets.length;
  const barW = Math.max(3, bw * 0.18);
  const yTicks = [0, Math.ceil(yMax / 2), yMax];

  return (
    <svg viewBox={`0 0 ${W} ${H}`} style={{ width: "100%", height: "150px", display: "block" }}>
      {/* Y grid + labels */}
      {yTicks.map((t) => {
        const y = PT + chartH - (t / yMax) * chartH;
        return (
          <g key={t}>
            <line x1={PL} x2={W - PR} y1={y} y2={y} stroke="#e2e8f0" strokeWidth="1" />
            <text x={PL - 6} y={y + 4} textAnchor="end" fontSize="9" fill="#94a3b8">{t}</text>
          </g>
        );
      })}
      {/* Bars */}
      {buckets.map((b, i) => {
        const cx = PL + i * bw + bw / 2;
        const okH = (b.ok / yMax) * chartH;
        const discH = (b.discrepancy / yMax) * chartH;
        return (
          <g key={i}>
            {/* OK bar (green) */}
            <rect
              x={cx - barW - 1}
              y={PT + chartH - okH}
              width={barW}
              height={Math.max(okH, 0)}
              rx="2" fill="#22c55e" opacity="0.85"
            />
            {/* Discrepancy bar (orange) */}
            <rect
              x={cx + 1}
              y={PT + chartH - discH}
              width={barW}
              height={Math.max(discH, 0)}
              rx="2" fill="#f97316" opacity="0.85"
            />
            {/* X label */}
            <text
              x={cx}
              y={PT + chartH + 14}
              textAnchor="middle"
              fontSize="7.5"
              fill="#94a3b8"
            >
              {b.label}
            </text>
          </g>
        );
      })}
    </svg>
  );
}

/* ─── main page ──────────────────────────────────────────────── */
export default function CycleCountPage() {
  const { user } = useAuth();
  const [tab, setTab] = useState<"history" | "analytics">("history");

  /* ── Customer name lookup ── */
  const [custNames, setCustNames] = useState<Record<string, string>>({});

  /* ── History state ── */
  const [records, setRecords] = useState<CycleRecord[]>([]);
  const [loading, setLoading] = useState(false);
  /* location||sku → WMS available qty (real-time, fetched after records load) */
  const [wmsAvailMap, setWmsAvailMap] = useState<Map<string, number>>(new Map());
  const [loadingWmsAvail, setLoadingWmsAvail] = useState(false);
  const [filterWh, setFilterWh] = useState("ALL");
  const [filterStatus, setFilterStatus] = useState("ALL");
  const [filterFrom, setFilterFrom] = useState("");
  const [filterTo, setFilterTo] = useState("");
  const [adjustingIds, setAdjustingIds] = useState<Set<string>>(new Set());
  const [keepingIds, setKeepingIds] = useState<Set<string>>(new Set());

  /* ── Confirm modal state ── */
  const [confirmRec, setConfirmRec] = useState<CycleRecord | null>(null);
  const [modalAction, setModalAction] = useState<"adjust" | "keep">("adjust");
  const [modalStep, setModalStep] = useState<"confirm" | "passcode">("confirm");
  const [adjustQtyInput, setAdjustQtyInput] = useState("");
  const [modalCustCode, setModalCustCode] = useState("");
  const [passcode, setPasscode] = useState("");
  const [passcodeError, setPasscodeError] = useState(false);
  const [zeroUnscanned, setZeroUnscanned] = useState(true);

  /* ── Inline expire_date edit ── */
  const [editingExpireId, setEditingExpireId] = useState<string | null>(null);
  const [editingExpireVal, setEditingExpireVal] = useState("");

  async function saveExpireDate(id: string, value: string) {
    await fetch(`/api/cycle-count?id=${id}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ expire_date: value || null }),
    });
    setRecords((prev) => prev.map((r) => r.id === id ? { ...r, expire_date: value || null } : r));
    setEditingExpireId(null);
  }

  /* ── Analytics state ── */
  const [allRecords, setAllRecords] = useState<CycleRecord[]>([]);
  const [loadingAll, setLoadingAll] = useState(false);
  const [period, setPeriod] = useState<"week" | "month">("week");
  const [totalLocations, setTotalLocations] = useState<number>(0);
  /* occupancyInfo → total count */
  const [locationsByType, setLocationsByType] = useState<Map<string, number>>(new Map());
  /* locationCode → occupancyInfo type */
  const [locationTypeMap, setLocationTypeMap] = useState<Map<string, string>>(new Map());
  /* History: loc type filter + pagination */
  const [filterLocType, setFilterLocType] = useState("ALL");
  const [pageSize, setPageSize] = useState(100);
  const [currentPage, setCurrentPage] = useState(1);
  /* Analytics: date filter */
  const [analyticFrom, setAnalyticFrom] = useState("");
  const [analyticTo, setAnalyticTo] = useState("");

  /* ── Load customer names ── */
  useEffect(() => {
    if (!user?.token) return;
    const wh = filterWh !== "ALL" ? filterWh : "STOO1";
    fetch(`/api/wms/combo/customer-by-warehouse/${encodeURIComponent(wh)}`, {
      headers: { Authorization: `Bearer ${user.token}` },
    })
      .then(r => r.json()).catch(() => ({}))
      .then((j: Record<string, unknown>) => {
        const list = Array.isArray(j?.data) ? j.data as Record<string, unknown>[] : [];
        const map: Record<string, string> = {};
        list.forEach(c => {
          const code = String(c.customerCode ?? c.code ?? "");
          const name = String(c.customerName ?? c.name ?? code);
          if (code) map[code] = name;
        });
        setCustNames(map);
      });
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [user?.token]);

  /* ── Fetch WMS available qty for a list of records ── */
  const fetchWmsAvailQty = useCallback(async (recs: CycleRecord[]) => {
    if (!user?.token || recs.length === 0) return;
    setLoadingWmsAvail(true);
    const pairs = new Map<string, { wh: string; cust: string }>();
    for (const r of recs) {
      const key = `${r.warehouse_code}||${r.customer_code ?? ""}`;
      if (!pairs.has(key)) pairs.set(key, { wh: r.warehouse_code, cust: r.customer_code ?? "" });
    }
    const lookup = new Map<string, number>();
    for (const { wh, cust } of Array.from(pairs.values())) {
      try {
        const res = await fetch("/api/wms/inventory/detail", {
          method: "POST",
          headers: { Authorization: `Bearer ${user.token}`, "Content-Type": "application/json" },
          body: JSON.stringify({ warehouseCode: wh, customerCode: cust || undefined, pageSize: 9999 }),
        });
        if (!res.ok) continue;
        const json = await res.json();
        const list: Record<string, unknown>[] =
          Array.isArray(json?.data?.list) ? json.data.list :
          Array.isArray(json?.data)       ? json.data :
          Array.isArray(json?.list)       ? json.list : [];
        for (const item of list) {
          const loc   = String(item.locationCode ?? item.location ?? "");
          const sku   = String(item.productSku ?? item.sku ?? "");
          const avail = Number(item.availableQty ?? item.availQty ?? item.qty ?? 0);
          if (loc && sku) lookup.set(`${loc}||${sku}`, avail);
        }
      } catch { /* non-fatal */ }
    }
    setWmsAvailMap(lookup);
    setLoadingWmsAvail(false);
  }, [user?.token]);

  /* ── Fetch history ── */
  const fetchHistory = useCallback(async () => {
    setLoading(true);
    const p = new URLSearchParams({ limit: "10000" });
    if (filterWh !== "ALL") p.set("warehouseCode", filterWh);
    if (filterStatus !== "ALL") p.set("status", filterStatus);
    if (filterFrom) p.set("dateFrom", filterFrom);
    if (filterTo) p.set("dateTo", filterTo);
    try {
      const res = await fetch(`/api/cycle-count?${p}`);
      const json = await res.json();
      const recs: CycleRecord[] = json.records ?? [];
      setRecords(recs);
      setWmsAvailMap(new Map()); // reset while re-fetching
      fetchWmsAvailQty(recs);
    } catch { /* silent */ }
    setLoading(false);
  }, [filterWh, filterStatus, filterFrom, filterTo, fetchWmsAvailQty]);

  /* ── Fetch all (analytics) ── */
  const fetchAll = useCallback(async () => {
    setLoadingAll(true);
    const cutoff = new Date();
    cutoff.setMonth(cutoff.getMonth() - 3);
    const p = new URLSearchParams({ limit: "2000", dateFrom: cutoff.toISOString() });
    try {
      const res = await fetch(`/api/cycle-count?${p}`);
      const json = await res.json();
      setAllRecords(json.records ?? []);
    } catch { /* silent */ }
    setLoadingAll(false);
  }, []);

  /* ── Fetch location master from WMS ── */
  const fetchLocationMaster = useCallback(async () => {
    if (!user?.token) return;
    // WMS location API uses "STOO1" (letter O's), not "ST001" (zeros) from Supabase
    const wh = "STOO1";
    const headers = { Authorization: `Bearer ${user.token}`, "Content-Type": "application/json" };
    try {
      const res = await fetch("/api/wms/warehouse/location/list", {
        method: "POST",
        headers,
        body: JSON.stringify({ page: 1, pageSize: 9999, warehouseCode: wh, search: "", sortField: "locationCode", sortDir: "asc" }),
      });
      if (!res.ok) return;
      const text = await res.text();
      const j = text.trim() ? JSON.parse(text) : {};
      const d = j?.data as Record<string, unknown> | undefined;
      const all: Record<string, unknown>[] =
        Array.isArray(d?.list) ? (d!.list as Record<string, unknown>[]) :
        Array.isArray(d)       ? (d as unknown as Record<string, unknown>[]) :
        Array.isArray(j)       ? (j as unknown as Record<string, unknown>[]) : [];
      // Use shared wms.ts lookup builder (handles zone/aisle/bay/level/position keys)
      const occupancyLookup = buildLocationOccupancyLookup(all);
      setLocationTypeMap(occupancyLookup);
      setTotalLocations(all.length);
      // Build type→count for analytics
      const typeMap = new Map<string, number>();
      for (const loc of all) {
        const type = String(loc.occupancyInfo ?? "").trim();
        if (type) typeMap.set(type, (typeMap.get(type) ?? 0) + 1);
      }
      setLocationsByType(typeMap);
    } catch { /* non-fatal */ }
  }, [user?.token]);

  useEffect(() => {
    fetchHistory();
  }, [fetchHistory]);

  useEffect(() => {
    if (tab === "analytics" && allRecords.length === 0) fetchAll();
  }, [tab, allRecords.length, fetchAll]);

  useEffect(() => {
    if (user?.token && locationTypeMap.size === 0) fetchLocationMaster();
  }, [user?.token, locationTypeMap.size, fetchLocationMaster]);

  /* ── Effective system qty (WMS available if loaded, else stored system_qty) ── */
  function effectiveSysQty(rec: CycleRecord): number {
    const key = `${rec.location}||${rec.sku}`;
    return wmsAvailMap.has(key) ? wmsAvailMap.get(key)! : rec.system_qty;
  }

  /* ── Open confirm modal ── */
  function handleMarkClick(rec: CycleRecord) {
    setConfirmRec(rec);
    setModalAction("adjust");
    setModalStep("confirm");
    const effSys = effectiveSysQty(rec);
    const effDiff = rec.counted_qty - effSys;
    setAdjustQtyInput(String(effDiff));
    setModalCustCode(rec.customer_code ?? "");
    setPasscode("");
    setPasscodeError(false);
    setZeroUnscanned(true);
  }

  function handleKeepClick(rec: CycleRecord) {
    setConfirmRec(rec);
    setModalAction("keep");
    setModalStep("confirm");
    setAdjustQtyInput("");
    setModalCustCode(rec.customer_code ?? "");
    setPasscode("");
    setPasscodeError(false);
    setZeroUnscanned(true);
  }

  function closeModal() {
    setConfirmRec(null);
    setAdjustQtyInput("");
    setModalCustCode("");
    setPasscode("");
    setPasscodeError(false);
    setZeroUnscanned(true);
  }

  function handlePasscodeSubmit() {
    // Passcode step removed — Next button now submits directly
    const id = confirmRec!.id;
    const qty = modalAction === "adjust" ? (parseInt(adjustQtyInput) || confirmRec!.difference) : 0;
    const custCode = modalCustCode.trim() || confirmRec!.customer_code || "";
    const doZero = zeroUnscanned;
    closeModal();
    if (modalAction === "keep") keepAsIs(id);
    else markAdjusted(id, qty, custCode, doZero);
  }

  /* ── Mark adjusted (+ WMS inventory adjust) ── */
  async function markAdjusted(id: string, adjustQty?: number, overrideCustCode?: string, zeroUnscannedSkus?: boolean) {
    const rec = records.find((r) => r.id === id);
    if (!rec || !user?.token) return;
    setAdjustingIds((prev) => new Set(prev).add(id));

    const wmsHeaders = {
      Authorization: `Bearer ${user.token}`,
      "Content-Type": "application/json",
    };

    try {
      // Step 1: location-search to register location in WMS session + get warehouseCd
      let warehouseCd = "";
      try {
        const locRes = await fetch("/api/wms/warehouse/location-search", {
          method: "POST",
          headers: wmsHeaders,
          body: JSON.stringify({
            warehouseCode: rec.warehouse_code,
            search: rec.location.replace(/-/g, ""),
          }),
        });
        if (locRes.ok) {
          const locJson = await locRes.json();
          const arr: Record<string, unknown>[] = Array.isArray(locJson?.data)
            ? locJson.data
            : Array.isArray(locJson?.data?.list) ? locJson.data.list : [];
          if (arr.length > 0 && arr[0].warehouseCd) {
            warehouseCd = String(arr[0].warehouseCd);
          }
        }
      } catch { /* non-fatal */ }

      // Step 2: inventory/adjust with user-specified qty and customer
      const finalQty = adjustQty !== undefined ? adjustQty : rec.difference;
      const finalCust = overrideCustCode ?? rec.customer_code ?? "";
      const adjustPayload: Record<string, unknown> = {
        customerCode:  finalCust,
        warehouseCode: rec.warehouse_code,
        adjustQty:     finalQty,
        adjustType:    "N",
        expireDate:    (() => {
          if (!rec.expire_date) return "";
          // Supabase stores YYYY-MM-DD; WMS needs MMDDYYYY
          const parts = rec.expire_date.split("-");
          if (parts.length === 3) return parts[1] + parts[2] + parts[0];
          return rec.expire_date.replace(/-/g, "");
        })(),
        itemCondition: "GOOD",
        lotNo:         rec.lot ?? "",
        productSku:    rec.sku,
        remark:        `Cycle count adjustment by ${user.userId ?? "manager"}`,
        serialNo:      "",
      };
      if (warehouseCd) adjustPayload.warehouseCd = warehouseCd;
      Object.keys(adjustPayload).forEach((k) => adjustPayload[k] === undefined && delete adjustPayload[k]);

      const adjRes = await fetch("/api/wms/inventory/adjust", {
        method: "POST",
        headers: wmsHeaders,
        body: JSON.stringify(adjustPayload),
      });
      const adjJson = await adjRes.json().catch(() => null) as Record<string, unknown> | null;
      if (!adjRes.ok || adjJson?.isSuccess === false || adjJson?.success === false) {
        throw new Error(String(adjJson?.message ?? adjJson?.msg ?? `Adjust failed (HTTP ${adjRes.status})`));
      }

      // Step 3: mark adjusted in Supabase
      await fetch(`/api/cycle-count?id=${id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ adjusted_by: user.userId ?? "manager" }),
      });

      setRecords((prev) =>
        prev.map((r) =>
          r.id === id
            ? { ...r, adjusted: true, adjusted_by: user.userId ?? "manager", adjusted_at: new Date().toISOString() }
            : r
        )
      );

      // Step 4 (optional): zero out unscanned SKUs in the same location
      if (zeroUnscannedSkus) {
        try {
          // Fetch all WMS inventory for this warehouse + customer
          const invRes = await fetch("/api/wms/inventory/detail", {
            method: "POST",
            headers: wmsHeaders,
            body: JSON.stringify({
              warehouseCode: rec.warehouse_code,
              customerCode: finalCust || undefined,
              locationCode: rec.location.replace(/-/g, ""),
              pageSize: 9999,
            }),
          });
          if (invRes.ok) {
            const invJson = await invRes.json();
            const invList: Record<string, unknown>[] =
              Array.isArray(invJson?.data?.list) ? invJson.data.list :
              Array.isArray(invJson?.data)       ? invJson.data :
              Array.isArray(invJson?.list)       ? invJson.list : [];

            // Normalize location codes for comparison (WMS may omit dashes)
            const normLoc = (s: string) => s.replace(/[-_\s]/g, "").toUpperCase();
            const recLocNorm = normLoc(rec.location);
            const locationItems = invList.filter((item) => {
              const locCode = String(item.locationCode ?? item.location ?? item.remark ?? "");
              return normLoc(locCode) === recLocNorm;
            });

            // Find SKUs in WMS that have no cycle_count record in this session at this location
            const scannedSkus = new Set(
              records
                .filter((r) => r.location === rec.location && r.session_id === rec.session_id)
                .map((r) => r.sku)
            );

            const unscanned = locationItems.filter((item) => {
              const sku = String(item.productSku ?? item.sku ?? "");
              const qty = Number(item.qty ?? item.stockQty ?? item.inventoryQty ?? 0);
              return sku && !scannedSkus.has(sku) && qty > 0;
            });

            // Zero out each unscanned SKU
            for (const item of unscanned) {
              const sku    = String(item.productSku ?? item.sku ?? "");
              const qty    = Number(item.qty ?? item.stockQty ?? item.inventoryQty ?? 0);
              const lot    = String(item.lotNo ?? item.lot ?? "");
              const exp    = String(item.expireDate ?? item.expDate ?? "").replace(/-/g, "");
              const cust   = String(item.customerCode ?? finalCust ?? "");
              try {
                const zeroPayload: Record<string, unknown> = {
                  customerCode:  cust,
                  warehouseCode: rec.warehouse_code,
                  adjustQty:     -qty,
                  adjustType:    "N",
                  expireDate:    exp,
                  itemCondition: "GOOD",
                  lotNo:         lot,
                  productSku:    sku,
                  remark:        `Cycle count: unscanned SKU zeroed by ${user.userId ?? "manager"}`,
                  serialNo:      "",
                };
                if (warehouseCd) zeroPayload.warehouseCd = warehouseCd;
                await fetch("/api/wms/inventory/adjust", {
                  method: "POST",
                  headers: wmsHeaders,
                  body: JSON.stringify(zeroPayload),
                });
              } catch { /* non-fatal per SKU */ }
            }

            if (unscanned.length > 0) {
              const skuList = unscanned.map((i) => String(i.productSku ?? i.sku)).join(", ");
              alert(`Also zeroed out ${unscanned.length} unscanned SKU(s): ${skuList}`);
            } else {
              alert("No unscanned SKUs found in this location.");
            }
          }
        } catch { /* non-fatal */ }
      }
    } catch (e) {
      alert(`Adjustment failed: ${e instanceof Error ? e.message : String(e)}`);
    }
    setAdjustingIds((prev) => { const s = new Set(prev); s.delete(id); return s; });
  }

  /* ── Keep as-is (status → OK, no WMS adjust) ── */
  async function keepAsIs(id: string) {
    setKeepingIds((prev) => new Set(prev).add(id));
    try {
      await fetch(`/api/cycle-count?id=${id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "keep", adjusted_by: user?.userId ?? "manager" }),
      });
      setRecords((prev) =>
        prev.map((r) =>
          r.id === id ? { ...r, status: "OK" as Status } : r
        )
      );
    } catch (e) {
      alert(`Failed to keep: ${e instanceof Error ? e.message : String(e)}`);
    }
    setKeepingIds((prev) => { const s = new Set(prev); s.delete(id); return s; });
  }

  /* ── Excel download ── */
  async function downloadExcel() {
    // Fetch all matching records (not limited to current page) with current filters
    const p = new URLSearchParams({ limit: "10000" });
    if (filterWh !== "ALL") p.set("warehouseCode", filterWh);
    if (filterStatus !== "ALL") p.set("status", filterStatus);
    if (filterFrom) p.set("dateFrom", filterFrom);
    if (filterTo) p.set("dateTo", filterTo);
    let allRecs: CycleRecord[] = records;
    try {
      const res = await fetch(`/api/cycle-count?${p}`);
      const json = await res.json();
      if (Array.isArray(json.records)) allRecs = json.records;
    } catch { /* fall back to current records */ }

    const rows = allRecs.map((r) => ({
      "Date/Time": fmt(r.counted_at),
      "Customer Code": r.customer_code ?? "",
      "Customer Name": r.customer_code ? (custNames[r.customer_code] ?? "") : "",
      "Warehouse": r.warehouse_code,
      "Location": r.location,
      "SKU": r.sku,
      "Product": r.product_name ?? "",
      "LOT": r.lot ?? "",
      "Expire Date": r.expire_date ?? "",
      "System Qty": r.system_qty,
      "Counted Qty": r.counted_qty,
      "Difference": r.difference,
      "Status": r.status,
      "Adjusted": r.adjusted ? "Yes" : "No",
      "Adjusted By": r.adjusted_by ?? "",
      "Adjusted At": r.adjusted_at ? fmt(r.adjusted_at) : "",
      "Counted By": r.counted_by,
    }));
    const ws = XLSX.utils.json_to_sheet(rows);
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, ws, "Cycle Count");
    const date = new Date().toLocaleDateString("en-CA");
    const buf = XLSX.write(wb, { bookType: "xlsx", type: "array" });
    const blob = new Blob([buf], { type: "application/octet-stream" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `cycle-count-${date}.xlsx`;
    a.click();
    URL.revokeObjectURL(url);
  }

  /* ── Warehouses from records ── */
  const warehouses = useMemo(
    () => Array.from(new Set(records.map((r) => r.warehouse_code))).sort(),
    [records]
  );

  /* client-side loc-type filter + pagination */
  const filteredRecords = useMemo(() => {
    if (filterLocType === "ALL" || locationTypeMap.size === 0) return records;
    return records.filter((r) => getLocationOccupancyInfo(locationTypeMap, { location: r.location, locationCode: r.location }) === filterLocType);
  }, [records, filterLocType, locationTypeMap]);

  const totalPages = Math.max(1, Math.ceil(filteredRecords.length / pageSize));
  const safePage = Math.min(currentPage, totalPages);
  const displayedRecords = useMemo(
    () => filteredRecords.slice((safePage - 1) * pageSize, safePage * pageSize),
    [filteredRecords, safePage, pageSize]
  );

  /* ── Analytics computations ── */
  /* Analytics records filtered by date range */
  const analyticRecords = useMemo(() => {
    return allRecords.filter((r) => {
      const day = r.counted_at.slice(0, 10);
      if (analyticFrom && day < analyticFrom) return false;
      if (analyticTo && day > analyticTo) return false;
      return true;
    });
  }, [allRecords, analyticFrom, analyticTo]);

  const buckets = useMemo(() => computeBuckets(analyticRecords, period), [analyticRecords, period]);

  /* Daily coverage: unique locations counted per date, filtered by date range */
  const dailyCoverage = useMemo(() => {
    const map = new Map<string, Set<string>>();
    for (const r of analyticRecords) {
      const day = r.counted_at.slice(0, 10);
      if (!map.has(day)) map.set(day, new Set());
      if (r.location) map.get(day)!.add(r.location);
    }
    return Array.from(map.entries())
      .sort((a, b) => b[0].localeCompare(a[0]))
      .map(([date, locs]) => ({ date, count: locs.size }));
  }, [analyticRecords]);

  /* Type breakdown: WMS total per type + how many unique locs counted (filtered) */
  const typeBreakdown = useMemo(() => {
    if (locationsByType.size === 0) return [];
    const countedByType = new Map<string, Set<string>>();
    for (const r of analyticRecords) {
      if (!r.location) continue;
      const type = getLocationOccupancyInfo(locationTypeMap, { location: r.location, locationCode: r.location }) || "Unknown";
      if (!countedByType.has(type)) countedByType.set(type, new Set());
      countedByType.get(type)!.add(r.location);
    }
    return Array.from(locationsByType.entries())
      .sort((a, b) => b[1] - a[1])
      .map(([type, total]) => ({
        type,
        total,
        counted: countedByType.get(type)?.size ?? 0,
      }));
  }, [locationsByType, locationTypeMap, analyticRecords]);

  const periodRecords = useMemo(() => {
    const cutoff = new Date();
    if (period === "week") cutoff.setDate(cutoff.getDate() - 56); // 8 weeks
    else cutoff.setMonth(cutoff.getMonth() - 6);
    return analyticRecords.filter((r) => new Date(r.counted_at) >= cutoff);
  }, [analyticRecords, period]);

  const kpi = useMemo(() => {
    const countable = periodRecords.filter((r) => r.status !== "EMPTY");
    const total = countable.length;
    const ok = countable.filter((r) => r.status === "OK").length;
    const disc = total - ok;
    const adjQty = periodRecords
      .filter((r) => r.adjusted)
      .reduce((s, r) => s + Math.abs(r.difference), 0);
    return {
      total,
      accuracy: total > 0 ? Math.round((ok / total) * 100) : 0,
      discrepancies: disc,
      adjustedQty: adjQty,
    };
  }, [periodRecords]);

  /* ── Render ── */
  return (
    <div className="p-8">
      {/* Sub-tabs */}
      <div className="flex gap-1 mb-6 border-b border-slate-200">
        {(["history", "analytics"] as const).map((t) => (
          <button
            key={t}
            onClick={() => setTab(t)}
            className={`px-4 py-2.5 text-sm font-medium border-b-2 -mb-px transition-colors capitalize ${
              tab === t
                ? "border-blue-600 text-blue-600"
                : "border-transparent text-slate-500 hover:text-slate-800"
            }`}
          >
            {t === "history" ? (
              <span className="flex items-center gap-1.5"><ClipboardList className="w-4 h-4" />History</span>
            ) : (
              <span className="flex items-center gap-1.5"><TrendingUp className="w-4 h-4" />Analytics</span>
            )}
          </button>
        ))}
      </div>

      {/* ── HISTORY TAB ── */}
      {tab === "history" && (
        <div className="space-y-4">
          {/* Filters */}
          <div className="flex flex-wrap gap-3 items-end">
            {/* Warehouse */}
            <div className="flex flex-col gap-1">
              <label className="text-xs font-semibold text-slate-500">Warehouse</label>
              <div className="relative">
                <select
                  value={filterWh}
                  onChange={(e) => setFilterWh(e.target.value)}
                  className="appearance-none pl-3 pr-8 py-2 rounded-lg border border-slate-200 text-sm text-slate-700 bg-white focus:outline-none focus:ring-2 focus:ring-blue-200"
                >
                  <option value="ALL">All</option>
                  {warehouses.map((w) => <option key={w} value={w}>{w}</option>)}
                </select>
                <ChevronDown className="absolute right-2.5 top-2.5 w-3.5 h-3.5 text-slate-400 pointer-events-none" />
              </div>
            </div>
            {/* Status */}
            <div className="flex flex-col gap-1">
              <label className="text-xs font-semibold text-slate-500">Status</label>
              <div className="relative">
                <select
                  value={filterStatus}
                  onChange={(e) => setFilterStatus(e.target.value)}
                  className="appearance-none pl-3 pr-8 py-2 rounded-lg border border-slate-200 text-sm text-slate-700 bg-white focus:outline-none focus:ring-2 focus:ring-blue-200"
                >
                  <option value="ALL">All</option>
                  <option value="OK">OK</option>
                  <option value="OVER">OVER</option>
                  <option value="SHORT">SHORT</option>
                  <option value="EMPTY">EMPTY</option>
                </select>
                <ChevronDown className="absolute right-2.5 top-2.5 w-3.5 h-3.5 text-slate-400 pointer-events-none" />
              </div>
            </div>
            {/* Location Type */}
            <div className="flex flex-col gap-1">
              <label className="text-xs font-semibold text-slate-500">Loc Type</label>
              <div className="relative">
                <select
                  value={filterLocType}
                  onChange={(e) => { setFilterLocType(e.target.value); setCurrentPage(1); }}
                  className="appearance-none pl-3 pr-8 py-2 rounded-lg border border-slate-200 text-sm text-slate-700 bg-white focus:outline-none focus:ring-2 focus:ring-blue-200"
                >
                  <option value="ALL">All Types</option>
                  {Array.from(locationsByType.keys()).sort().map((t) => (
                    <option key={t} value={t}>{t}</option>
                  ))}
                </select>
                <ChevronDown className="absolute right-2.5 top-2.5 w-3.5 h-3.5 text-slate-400 pointer-events-none" />
              </div>
            </div>
            {/* Date from */}
            <div className="flex flex-col gap-1">
              <label className="text-xs font-semibold text-slate-500">From</label>
              <input
                type="date" value={filterFrom}
                onChange={(e) => setFilterFrom(e.target.value)}
                className="px-3 py-2 rounded-lg border border-slate-200 text-sm text-slate-700 focus:outline-none focus:ring-2 focus:ring-blue-200"
              />
            </div>
            {/* Date to */}
            <div className="flex flex-col gap-1">
              <label className="text-xs font-semibold text-slate-500">To</label>
              <input
                type="date" value={filterTo}
                onChange={(e) => setFilterTo(e.target.value)}
                className="px-3 py-2 rounded-lg border border-slate-200 text-sm text-slate-700 focus:outline-none focus:ring-2 focus:ring-blue-200"
              />
            </div>
            <button
              onClick={fetchHistory}
              className="flex items-center gap-1.5 px-3 py-2 rounded-lg bg-slate-100 hover:bg-slate-200 text-sm text-slate-700 transition-colors"
            >
              <Filter className="w-3.5 h-3.5" />Apply
            </button>
            <button
              onClick={() => { setFilterWh("ALL"); setFilterStatus("ALL"); setFilterFrom(""); setFilterTo(""); setFilterLocType("ALL"); setCurrentPage(1); }}
              className="px-3 py-2 rounded-lg text-sm text-slate-500 hover:text-slate-700 transition-colors"
            >
              Clear
            </button>
            <div className="ml-auto flex items-center gap-2">
              <button
                onClick={downloadExcel}
                disabled={records.length === 0}
                className="flex items-center gap-1.5 px-3 py-2 rounded-lg border border-slate-200 hover:bg-emerald-50 hover:border-emerald-300 hover:text-emerald-700 text-sm text-slate-600 transition-colors disabled:opacity-40 disabled:cursor-not-allowed"
              >
                <Download className="w-3.5 h-3.5" />Download
              </button>
              <button
                onClick={fetchHistory}
                className="flex items-center gap-1.5 px-3 py-2 rounded-lg border border-slate-200 hover:bg-slate-50 text-sm text-slate-600 transition-colors"
              >
                <RefreshCw className="w-3.5 h-3.5" />Refresh
              </button>
            </div>
          </div>

          {/* Table controls */}
          {!loading && filteredRecords.length > 0 && (
            <div className="flex items-center justify-between gap-3 text-sm text-slate-600">
              <span className="text-xs text-slate-400">
                {filteredRecords.length.toLocaleString()} records · page {safePage} / {totalPages}
              </span>
              <div className="flex items-center gap-1.5">
                <span className="text-xs text-slate-500">Rows:</span>
                {[50, 100, 150, 200].map((n) => (
                  <button
                    key={n}
                    onClick={() => { setPageSize(n); setCurrentPage(1); }}
                    className={`px-2.5 py-1 rounded-md text-xs font-medium transition-colors ${pageSize === n ? "bg-blue-600 text-white" : "bg-slate-100 text-slate-600 hover:bg-slate-200"}`}
                  >
                    {n}
                  </button>
                ))}
              </div>
            </div>
          )}

          {/* Table */}
          {loading ? (
            <div className="flex items-center justify-center h-48 text-slate-400">
              <Loader2 className="w-6 h-6 animate-spin mr-2" />Loading…
            </div>
          ) : displayedRecords.length === 0 ? (
            <div className="flex flex-col items-center justify-center h-48 text-slate-400">
              <ClipboardList className="w-10 h-10 mb-2 opacity-30" />
              <p className="text-sm">No cycle count records found.</p>
            </div>
          ) : (
            <div className="rounded-xl border border-slate-200 overflow-hidden">
              <div className="overflow-x-auto">
                <table className="w-full text-sm text-left">
                  <thead className="bg-slate-50 text-xs font-semibold text-slate-500 uppercase tracking-wide">
                    <tr>
                      <th className="px-4 py-3 whitespace-nowrap">Date / Time</th>
                      <th className="px-4 py-3 whitespace-nowrap">Customer</th>
                      <th className="px-4 py-3 whitespace-nowrap">Warehouse</th>
                      <th className="px-4 py-3 whitespace-nowrap">Location</th>
                      <th className="px-4 py-3 whitespace-nowrap">Occ Type</th>
                      <th className="px-4 py-3 whitespace-nowrap">SKU</th>
                      <th className="px-4 py-3 whitespace-nowrap">Product</th>
                      <th className="px-4 py-3 whitespace-nowrap">LOT</th>
                      <th className="px-4 py-3 whitespace-nowrap">EXP</th>
                      <th className="px-4 py-3 text-center whitespace-nowrap">System</th>
                      <th className="px-4 py-3 text-center whitespace-nowrap">Counted</th>
                      <th className="px-4 py-3 text-center whitespace-nowrap">Diff</th>
                      <th className="px-4 py-3 text-center whitespace-nowrap">Status</th>
                      <th className="px-4 py-3 text-center whitespace-nowrap">Adjusted</th>
                      <th className="px-4 py-3 whitespace-nowrap">Action</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {displayedRecords.map((r) => {
                      const effSys = effectiveSysQty(r);
                      const effDiff = r.counted_qty - effSys;
                      const effStatus: Status = r.status === "EMPTY" ? "EMPTY"
                        : effDiff === 0 ? "OK"
                        : effDiff > 0  ? "OVER"
                        : "SHORT";
                      return (
                      <tr key={r.id} className="hover:bg-slate-50 transition-colors">
                        <td className="px-4 py-3 text-xs text-slate-500 whitespace-nowrap">{fmt(r.counted_at)}</td>
                        <td className="px-4 py-3 text-xs whitespace-nowrap">
                          <span className="font-medium text-slate-800">
                            {r.customer_code ? (custNames[r.customer_code] ?? r.customer_code) : "—"}
                          </span>
                          {r.customer_code && custNames[r.customer_code] && (
                            <span className="block text-slate-400 font-mono text-[10px]">{r.customer_code}</span>
                          )}
                        </td>
                        <td className="px-4 py-3 font-mono text-xs text-slate-600 whitespace-nowrap">{r.warehouse_code}</td>
                        <td className="px-4 py-3 font-mono text-xs text-slate-800 whitespace-nowrap">{r.location}</td>
                        <td className="px-4 py-3 text-xs text-slate-500 whitespace-nowrap">
                          {getLocationOccupancyInfo(locationTypeMap, { location: r.location, locationCode: r.location }) || <span className="text-slate-300">—</span>}
                        </td>
                        <td className="px-4 py-3 font-mono text-xs font-semibold text-slate-800 whitespace-nowrap">
                          {r.status === "EMPTY" ? (
                            <span className="text-slate-400 italic">Empty location</span>
                          ) : r.sku}
                        </td>
                        <td className="px-4 py-3 text-xs text-slate-500 max-w-[160px] truncate">{r.status === "EMPTY" ? "—" : (r.product_name ?? "—")}</td>
                        <td className="px-4 py-3 font-mono text-xs text-slate-500 whitespace-nowrap">{r.lot ?? "—"}</td>
                        <td className="px-4 py-3 font-mono text-xs text-slate-500 whitespace-nowrap">
                          {editingExpireId === r.id ? (
                            <input
                              type="date"
                              autoFocus
                              value={editingExpireVal}
                              onChange={(e) => setEditingExpireVal(e.target.value)}
                              onBlur={() => saveExpireDate(r.id, editingExpireVal)}
                              onKeyDown={(e) => {
                                if (e.key === "Enter") saveExpireDate(r.id, editingExpireVal);
                                if (e.key === "Escape") setEditingExpireId(null);
                              }}
                              className="border border-blue-400 rounded px-1 py-0.5 text-xs font-mono w-32"
                            />
                          ) : (
                            <span
                              className="cursor-pointer hover:underline hover:text-blue-600"
                              onClick={() => { setEditingExpireId(r.id); setEditingExpireVal(r.expire_date ?? ""); }}
                            >
                              {r.expire_date ?? <span className="text-slate-300">—</span>}
                            </span>
                          )}
                        </td>
                        <td className="px-4 py-3 text-center font-semibold text-slate-700">
                          {loadingWmsAvail && !wmsAvailMap.has(`${r.location}||${r.sku}`)
                            ? <span className="text-slate-300 text-xs">…</span>
                            : effSys}
                        </td>
                        <td className="px-4 py-3 text-center font-semibold text-slate-700">{r.counted_qty}</td>
                        <td className={`px-4 py-3 text-center font-bold ${effDiff > 0 ? "text-blue-600" : effDiff < 0 ? "text-red-600" : "text-slate-400"}`}>
                          {effDiff > 0 ? `+${effDiff}` : effDiff === 0 ? "—" : effDiff}
                        </td>
                        <td className="px-4 py-3 text-center"><StatusBadge status={effStatus} /></td>
                        <td className="px-4 py-3 text-center">
                          {r.adjusted ? (
                            <span className="inline-flex items-center gap-1 text-emerald-600 text-xs font-semibold">
                              <CheckCircle2 className="w-3.5 h-3.5" />Done
                            </span>
                          ) : (effStatus === "OK" || (effStatus === "EMPTY" && effSys === 0)) ? (
                            <span className="text-slate-300 text-xs">—</span>
                          ) : (
                            <span className="inline-flex items-center gap-1 text-amber-600 text-xs font-semibold">
                              <AlertCircle className="w-3.5 h-3.5" />Pending
                            </span>
                          )}
                        </td>
                        <td className="px-4 py-3">
                          {/* EMPTY + effSys=0 → no action needed */}
                          {effStatus === "EMPTY" && effSys === 0 && !r.adjusted && (
                            <span className="text-slate-300 text-xs">—</span>
                          )}
                          {/* EMPTY + effSys>0 → needs adjustment */}
                          {effStatus === "EMPTY" && effSys > 0 && !r.adjusted && (
                            <div className="flex items-center gap-2">
                              <button
                                onClick={() => handleMarkClick(r)}
                                disabled={adjustingIds.has(r.id) || keepingIds.has(r.id)}
                                className="px-3 py-1.5 rounded-lg bg-blue-600 hover:bg-blue-500 text-white text-xs font-semibold disabled:opacity-50 transition-colors whitespace-nowrap"
                              >
                                {adjustingIds.has(r.id) ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : "Mark Adjusted"}
                              </button>
                              <button
                                onClick={() => handleKeepClick(r)}
                                disabled={adjustingIds.has(r.id) || keepingIds.has(r.id)}
                                className="px-3 py-1.5 rounded-lg bg-slate-100 hover:bg-slate-200 text-slate-700 text-xs font-semibold disabled:opacity-50 transition-colors whitespace-nowrap"
                              >
                                {keepingIds.has(r.id) ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : "Keep"}
                              </button>
                            </div>
                          )}
                          {/* SHORT / OVER → standard actions */}
                          {effStatus !== "OK" && effStatus !== "EMPTY" && !r.adjusted && (
                            <div className="flex items-center gap-2">
                              <button
                                onClick={() => handleMarkClick(r)}
                                disabled={adjustingIds.has(r.id) || keepingIds.has(r.id)}
                                className="px-3 py-1.5 rounded-lg bg-blue-600 hover:bg-blue-500 text-white text-xs font-semibold disabled:opacity-50 transition-colors whitespace-nowrap"
                              >
                                {adjustingIds.has(r.id) ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : "Mark Adjusted"}
                              </button>
                              <button
                                onClick={() => handleKeepClick(r)}
                                disabled={adjustingIds.has(r.id) || keepingIds.has(r.id)}
                                className="px-3 py-1.5 rounded-lg bg-slate-100 hover:bg-slate-200 text-slate-700 text-xs font-semibold disabled:opacity-50 transition-colors whitespace-nowrap"
                              >
                                {keepingIds.has(r.id) ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : "Keep"}
                              </button>
                            </div>
                          )}
                        </td>
                      </tr>
                    );
                    })}
                  </tbody>
                </table>
              </div>
              <div className="px-4 py-2 bg-slate-50 border-t border-slate-200 flex items-center justify-between text-xs text-slate-500">
                <span>{filteredRecords.length.toLocaleString()} record{filteredRecords.length !== 1 ? "s" : ""}</span>
                {totalPages > 1 && (
                  <div className="flex items-center gap-1">
                    <button
                      disabled={safePage <= 1}
                      onClick={() => setCurrentPage(1)}
                      className="px-2 py-0.5 rounded hover:bg-slate-200 disabled:opacity-30 disabled:cursor-not-allowed"
                    >«</button>
                    <button
                      disabled={safePage <= 1}
                      onClick={() => setCurrentPage((p) => p - 1)}
                      className="px-2 py-0.5 rounded hover:bg-slate-200 disabled:opacity-30 disabled:cursor-not-allowed"
                    >‹</button>
                    <span className="px-2 font-medium text-slate-700">{safePage} / {totalPages}</span>
                    <button
                      disabled={safePage >= totalPages}
                      onClick={() => setCurrentPage((p) => p + 1)}
                      className="px-2 py-0.5 rounded hover:bg-slate-200 disabled:opacity-30 disabled:cursor-not-allowed"
                    >›</button>
                    <button
                      disabled={safePage >= totalPages}
                      onClick={() => setCurrentPage(totalPages)}
                      className="px-2 py-0.5 rounded hover:bg-slate-200 disabled:opacity-30 disabled:cursor-not-allowed"
                    >»</button>
                  </div>
                )}
              </div>
            </div>
          )}
        </div>
      )}

      {/* ── CONFIRM / PASSCODE MODAL ── */}
      {confirmRec && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 backdrop-blur-sm">
          <div className="bg-white rounded-2xl shadow-2xl w-full max-w-sm mx-4 overflow-hidden">
            {modalStep === "confirm" ? (
              <>
                <div className="px-6 pt-6 pb-4">
                  <h2 className="text-base font-bold text-slate-800 mb-1">
                    {modalAction === "keep" ? "Keep As-Is" : "Confirm Adjustment"}
                  </h2>
                  <p className="text-sm text-slate-500 mb-4">
                    {modalAction === "keep"
                      ? "This will mark the record as OK without adjusting inventory."
                      : "Set the adjustment quantity and confirm."}
                  </p>
                  {/* Info row */}
                  <div className="bg-slate-50 rounded-xl p-3 space-y-1.5 text-xs mb-4">
                    <div className="flex justify-between">
                      <span className="text-slate-500">SKU</span>
                      <span className="font-mono font-semibold text-slate-800">{confirmRec.sku}</span>
                    </div>
                    <div className="flex justify-between">
                      <span className="text-slate-500">Location</span>
                      <span className="font-mono text-slate-700">{confirmRec.location}</span>
                    </div>
                    <div className="flex justify-between">
                      <span className="text-slate-500">System / Counted</span>
                      <span className="text-slate-700">{confirmRec.system_qty} → {confirmRec.counted_qty}</span>
                    </div>
                    <div className="flex justify-between">
                      <span className="text-slate-500">Difference</span>
                      <span className={`font-bold ${confirmRec.difference > 0 ? "text-blue-600" : "text-red-600"}`}>
                        {confirmRec.difference > 0 ? `+${confirmRec.difference}` : confirmRec.difference}
                      </span>
                    </div>
                    <div className="flex justify-between">
                      <span className="text-slate-500">Status</span>
                      <StatusBadge status={confirmRec.status} />
                    </div>
                  </div>

                  {/* Editable fields */}
                  <div className="space-y-3">
                    {/* Customer — fixed if known, selectable if null */}
                    <div>
                      <label className="text-xs font-semibold text-slate-600 mb-1.5 block">
                        Customer
                        {!confirmRec.customer_code && <span className="text-red-500 ml-1">*</span>}
                      </label>
                      {confirmRec.customer_code ? (
                        <div className="w-full px-3 py-2.5 rounded-xl border border-slate-100 bg-slate-50 text-sm text-slate-800">
                          {`${custNames[confirmRec.customer_code] ?? confirmRec.customer_code} (${confirmRec.customer_code})`}
                        </div>
                      ) : (
                        <select
                          value={modalCustCode}
                          onChange={e => setModalCustCode(e.target.value)}
                          className="w-full px-3 py-2.5 rounded-xl border border-slate-200 text-sm text-slate-800 bg-white focus:outline-none focus:ring-2 focus:ring-blue-200"
                        >
                          <option value="">— Select customer —</option>
                          {Object.entries(custNames).map(([code, name]) => (
                            <option key={code} value={code}>{name} ({code})</option>
                          ))}
                        </select>
                      )}
                    </div>

                    {/* Qty input — adjust only */}
                    {modalAction === "adjust" && (
                      <div>
                        <label className="text-xs font-semibold text-slate-600 mb-1.5 block">
                          Adjust Qty
                          <span className="text-slate-400 font-normal ml-1">— edit if different from difference</span>
                        </label>
                        <input
                          type="number"
                          value={adjustQtyInput}
                          onChange={e => setAdjustQtyInput(e.target.value)}
                          className="w-full px-4 py-2.5 rounded-xl border border-slate-200 text-sm font-mono font-bold text-slate-800 focus:outline-none focus:ring-2 focus:ring-blue-200"
                          placeholder="e.g. -3 or +5"
                        />
                        <p className="text-[11px] text-slate-400 mt-1">
                          Positive = add stock &nbsp;·&nbsp; Negative = remove stock
                        </p>
                      </div>
                    )}

                    {/* Zero unscanned SKUs checkbox — adjust only */}
                    {modalAction === "adjust" && (
                      <label className="flex items-start gap-2.5 cursor-pointer select-none group">
                        <input
                          type="checkbox"
                          checked={zeroUnscanned}
                          onChange={e => setZeroUnscanned(e.target.checked)}
                          className="mt-0.5 w-4 h-4 rounded border-slate-300 text-blue-600 focus:ring-blue-200 cursor-pointer"
                        />
                        <div>
                          <p className="text-xs font-semibold text-slate-700 group-hover:text-slate-900">
                            Also zero out unscanned SKUs in this location
                          </p>
                          <p className="text-[11px] text-slate-400 mt-0.5">
                            WMS에서 이 로케이션의 다른 SKU를 조회해 카운트 기록이 없는 항목을 qty=0으로 조정합니다.
                          </p>
                        </div>
                      </label>
                    )}
                  </div>
                </div>
                <div className="px-6 pb-6 flex gap-3">
                  <button
                    onClick={closeModal}
                    className="flex-1 px-4 py-2.5 rounded-xl border border-slate-200 text-sm font-semibold text-slate-600 hover:bg-slate-50 transition-colors"
                  >
                    Cancel
                  </button>
                  <button
                    onClick={() => handlePasscodeSubmit()}
                    disabled={(modalAction === "adjust" && adjustQtyInput === "") || (!confirmRec.customer_code && !modalCustCode)}
                    className="flex-1 px-4 py-2.5 rounded-xl bg-blue-600 hover:bg-blue-500 text-white text-sm font-semibold transition-colors disabled:opacity-50"
                  >
                    Next
                  </button>
                </div>
              </>
            ) : (
              <>
                <div className="px-6 pt-6 pb-4">
                  <h2 className="text-base font-bold text-slate-800 mb-1">Enter Passcode</h2>
                  <p className="text-sm text-slate-500 mb-4">Enter the manager passcode to proceed.</p>
                  <input
                    type="password"
                    value={passcode}
                    onChange={(e) => { setPasscode(e.target.value); setPasscodeError(false); }}
                    onKeyDown={(e) => e.key === "Enter" && handlePasscodeSubmit()}
                    placeholder="Passcode"
                    autoFocus
                    className={`w-full px-4 py-2.5 rounded-xl border text-sm text-slate-800 focus:outline-none focus:ring-2 transition-colors ${
                      passcodeError
                        ? "border-red-400 focus:ring-red-200 bg-red-50"
                        : "border-slate-200 focus:ring-blue-200"
                    }`}
                  />
                  {passcodeError && (
                    <p className="text-xs text-red-500 mt-1.5">Incorrect passcode. Please try again.</p>
                  )}
                </div>
                <div className="px-6 pb-6 flex gap-3">
                  <button
                    onClick={() => { setModalStep("confirm"); setPasscode(""); setPasscodeError(false); }}
                    className="flex-1 px-4 py-2.5 rounded-xl border border-slate-200 text-sm font-semibold text-slate-600 hover:bg-slate-50 transition-colors"
                  >
                    Back
                  </button>
                  <button
                    onClick={handlePasscodeSubmit}
                    className="flex-1 px-4 py-2.5 rounded-xl bg-blue-600 hover:bg-blue-500 text-white text-sm font-semibold transition-colors"
                  >
                    Confirm
                  </button>
                </div>
              </>
            )}
          </div>
        </div>
      )}

      {/* ── ANALYTICS TAB ── */}
      {tab === "analytics" && (
        <div className="space-y-6">
          {/* Period toggle */}
          <div className="flex items-center gap-2">
            <span className="text-sm font-medium text-slate-600">Period:</span>
            {(["week", "month"] as const).map((p) => (
              <button
                key={p}
                onClick={() => setPeriod(p)}
                className={`px-4 py-1.5 rounded-full text-sm font-medium transition-colors ${
                  period === p
                    ? "bg-blue-600 text-white"
                    : "bg-slate-100 text-slate-600 hover:bg-slate-200"
                }`}
              >
                {p === "week" ? "Weekly" : "Monthly"}
              </button>
            ))}
            {loadingAll && <Loader2 className="w-4 h-4 animate-spin text-slate-400 ml-2" />}
            <button
              onClick={() => { setAllRecords([]); setLocationsByType(new Map()); setTotalLocations(0); fetchAll(); fetchLocationMaster(); }}
              className="ml-auto flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-slate-200 hover:bg-slate-50 text-sm text-slate-600 transition-colors"
            >
              <RefreshCw className="w-3.5 h-3.5" />Refresh
            </button>
          </div>

          {/* Analytics date filter */}
          <div className="flex flex-wrap gap-3 items-end">
            <div className="flex flex-col gap-1">
              <label className="text-xs font-semibold text-slate-500">From</label>
              <input type="date" value={analyticFrom} onChange={(e) => setAnalyticFrom(e.target.value)}
                className="px-3 py-2 rounded-lg border border-slate-200 text-sm text-slate-700 focus:outline-none focus:ring-2 focus:ring-blue-200" />
            </div>
            <div className="flex flex-col gap-1">
              <label className="text-xs font-semibold text-slate-500">To</label>
              <input type="date" value={analyticTo} onChange={(e) => setAnalyticTo(e.target.value)}
                className="px-3 py-2 rounded-lg border border-slate-200 text-sm text-slate-700 focus:outline-none focus:ring-2 focus:ring-blue-200" />
            </div>
            {(analyticFrom || analyticTo) && (
              <button onClick={() => { setAnalyticFrom(""); setAnalyticTo(""); }}
                className="px-3 py-2 rounded-lg text-sm text-slate-500 hover:text-slate-700 transition-colors">
                Clear
              </button>
            )}
          </div>

          {/* KPI cards */}
          <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
            <KpiCard
              label="Total Counts"
              value={kpi.total.toLocaleString()}
              icon={<ClipboardList className="w-5 h-5 text-blue-500" />}
              bg="bg-blue-50"
            />
            <KpiCard
              label="Accuracy Rate"
              value={`${kpi.accuracy}%`}
              icon={<CheckCircle2 className="w-5 h-5 text-emerald-500" />}
              bg="bg-emerald-50"
              sub={kpi.total > 0 ? `${kpi.total - kpi.discrepancies} matched` : undefined}
            />
            <KpiCard
              label="Discrepancies"
              value={kpi.discrepancies.toLocaleString()}
              icon={<AlertCircle className="w-5 h-5 text-orange-500" />}
              bg="bg-orange-50"
              sub={kpi.total > 0 ? `${Math.round((kpi.discrepancies / kpi.total) * 100)}% of counts` : undefined}
            />
            <KpiCard
              label="Adjusted Qty"
              value={kpi.adjustedQty.toLocaleString()}
              icon={<TrendingUp className="w-5 h-5 text-purple-500" />}
              bg="bg-purple-50"
              sub="units (adjusted records)"
            />
          </div>

          {/* Type breakdown */}
          {typeBreakdown.length > 0 && (
            <div className="bg-white rounded-xl border border-slate-200 p-4">
              <h3 className="text-sm font-semibold text-slate-700 mb-3">
                Location Types
                <span className="ml-2 text-xs font-normal text-slate-400">(총 {totalLocations.toLocaleString()} 로케이션)</span>
              </h3>
              <div className="grid grid-cols-2 gap-2 sm:grid-cols-3 lg:grid-cols-4">
                {typeBreakdown.map(({ type, total, counted }) => (
                  <div key={type} className="rounded-lg bg-slate-50 border border-slate-100 px-3 py-2">
                    <p className="text-xs text-slate-500 truncate">{type}</p>
                    <p className="text-lg font-bold text-slate-800">{counted.toLocaleString()} <span className="text-xs font-normal text-slate-400">/ {total.toLocaleString()}</span></p>
                    <div className="mt-1 h-1.5 bg-slate-200 rounded-full overflow-hidden">
                      <div className="h-full bg-blue-500 rounded-full" style={{ width: `${total > 0 ? Math.min(Math.round((counted / total) * 100), 100) : 0}%` }} />
                    </div>
                    <p className="text-xs text-blue-600 font-semibold mt-0.5">{total > 0 ? Math.round((counted / total) * 100) : 0}%</p>
                  </div>
                ))}
              </div>
            </div>
          )}

          {/* Daily coverage table */}
          <div className="bg-white rounded-xl border border-slate-200 p-4">
            <div className="flex items-center justify-between mb-3">
              <h3 className="text-sm font-semibold text-slate-700">
                Daily Location Coverage
                {totalLocations > 0 && (
                  <span className="ml-2 text-xs font-normal text-slate-400">
                    (총 {totalLocations.toLocaleString()} 로케이션 대비)
                  </span>
                )}
              </h3>
            </div>
            {loadingAll ? (
              <div className="flex items-center justify-center h-20 text-slate-400">
                <Loader2 className="w-4 h-4 animate-spin mr-2" />Loading…
              </div>
            ) : dailyCoverage.length === 0 ? (
              <p className="text-sm text-slate-400 text-center py-4">No data</p>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-xs">
                  <thead>
                    <tr className="border-b border-slate-100">
                      <th className="text-left pb-2 text-slate-500 font-medium">Date</th>
                      <th className="text-right pb-2 text-slate-500 font-medium">Locations Counted</th>
                      {totalLocations > 0 && <th className="text-right pb-2 text-slate-500 font-medium">Coverage</th>}
                      <th className="text-right pb-2 text-slate-500 font-medium pr-1">Progress</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-50">
                    {dailyCoverage.map(({ date, count }) => {
                      const pct = totalLocations > 0 ? Math.round((count / totalLocations) * 100) : null;
                      return (
                        <tr key={date}>
                          <td className="py-1.5 font-mono text-slate-700">{date}</td>
                          <td className="py-1.5 text-right font-semibold text-slate-800">{count.toLocaleString()}</td>
                          {totalLocations > 0 && (
                            <td className="py-1.5 text-right font-bold text-blue-600">{pct}%</td>
                          )}
                          <td className="py-1.5 pr-1">
                            <div className="flex items-center justify-end gap-2">
                              <div className="w-24 h-1.5 bg-slate-100 rounded-full overflow-hidden">
                                <div
                                  className="h-full bg-blue-500 rounded-full"
                                  style={{ width: `${pct ?? Math.min((count / 50) * 100, 100)}%` }}
                                />
                              </div>
                            </div>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </div>

          {/* Bar chart */}
          <div className="bg-white rounded-xl border border-slate-200 p-4">
            <h3 className="text-sm font-semibold text-slate-700 mb-3">
              {period === "week" ? "Weekly" : "Monthly"} Cycle Count Volume
            </h3>
            {loadingAll ? (
              <div className="flex items-center justify-center h-28 text-slate-400">
                <Loader2 className="w-5 h-5 animate-spin mr-2" />Loading chart…
              </div>
            ) : allRecords.length === 0 ? (
              <div className="flex items-center justify-center h-28 text-slate-400 text-sm">
                No data available
              </div>
            ) : (
              <>
                <BarChart buckets={buckets} />
                <div className="flex items-center gap-4 mt-1.5 px-1">
                  <div className="flex items-center gap-1.5">
                    <div className="w-2.5 h-2.5 rounded-sm bg-green-500 opacity-85" />
                    <span className="text-xs text-slate-500">OK</span>
                  </div>
                  <div className="flex items-center gap-1.5">
                    <div className="w-2.5 h-2.5 rounded-sm bg-orange-500 opacity-85" />
                    <span className="text-xs text-slate-500">Discrepancy</span>
                  </div>
                </div>
              </>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

/* ─── KPI card ───────────────────────────────────────────────── */
function KpiCard({ label, value, icon, bg, sub }: {
  label: string; value: string; icon: React.ReactNode; bg: string; sub?: string;
}) {
  return (
    <div className="bg-white rounded-xl border border-slate-200 p-4 flex items-center gap-3">
      <div className={`w-8 h-8 rounded-lg flex items-center justify-center flex-shrink-0 ${bg}`}>
        {icon}
      </div>
      <div className="min-w-0">
        <p className="text-base font-semibold text-slate-700 truncate">{label}</p>
        <p className="text-sm font-bold text-slate-900 leading-tight">{value}</p>
        {sub && <p className="text-[11px] text-slate-400 truncate">{sub}</p>}
      </div>
    </div>
  );
}
