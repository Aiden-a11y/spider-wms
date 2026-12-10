"use client";

import { useEffect, useState, useMemo, useRef } from "react";
import { useAuth } from "@/contexts/auth-context";
import { useParams, useRouter } from "next/navigation";
import Link from "next/link";
import {
  RefreshCw, AlertCircle, Truck, Search, Download, X,
  Building2, User, Store, Globe, MapPin, Save, CheckCircle2, ArrowLeftRight,
  ClipboardList, AlertTriangle, PackageCheck, Loader2, ExternalLink,
  Plus, Trash2, FileSpreadsheet, Layers, ChevronDown,
} from "lucide-react";
import { buildLocationOccupancyLookup, getLocationOccupancyInfo, classifyOccupancy } from "@/lib/wms";
import { supabase } from "@/lib/supabase";
import { generatePickLineZPL, generateB2BSummaryZPL, zebraDiscoverPrinters, zebraSend, type ZebraPrinter } from "@/lib/zpl";
import * as XLSX from "xlsx";

/* ── Shipping type config ── */
const TYPE_META: Record<string, {
  label: string; desc: string; icon: React.ElementType;
  accent: string; accentLight: string; orderType: string;
}> = {
  b2b: { label: "B2B Shipping", desc: "Business to Business",  icon: Building2, accent: "bg-blue-600",   accentLight: "bg-blue-50 text-blue-700 border-blue-200",     orderType: "B2B" },
  b2c: { label: "B2C Shipping", desc: "Business to Consumer",  icon: User,      accent: "bg-purple-600", accentLight: "bg-purple-50 text-purple-700 border-purple-200", orderType: "B2C" },
  b2s: { label: "B2S Shipping", desc: "Business to Store",     icon: Store,     accent: "bg-amber-600",  accentLight: "bg-amber-50 text-amber-700 border-amber-200",    orderType: "B2S" },
  b2e: { label: "B2E Shipping", desc: "Business to eCommerce", icon: Globe,     accent: "bg-teal-600",   accentLight: "bg-teal-50 text-teal-700 border-teal-200",       orderType: "B2E" },
};

const STATUS_META: Record<string, { label: string; badge: string }> = {
  AA: { label: "Out-Bound Request",       badge: "bg-yellow-50  text-yellow-700  border-yellow-200"  },
  CA: { label: "Packing Request",         badge: "bg-blue-50    text-blue-700    border-blue-200"    },
  DA: { label: "Packing Complete",        badge: "bg-cyan-50    text-cyan-700    border-cyan-200"    },
  AR: { label: "Auto Label Request",      badge: "bg-violet-50  text-violet-700  border-violet-200"  },
  AC: { label: "Auto Label Complete",     badge: "bg-indigo-50  text-indigo-700  border-indigo-200"  },
  LR: { label: "Twinny Packing Request",  badge: "bg-amber-50   text-amber-700   border-amber-200"   },
  L2: { label: "Twinny Cancel Request",   badge: "bg-orange-50  text-orange-700  border-orange-200"  },
  LC: { label: "Twinny Packing Complete", badge: "bg-teal-50    text-teal-700    border-teal-200"    },
  HA: { label: "Hold",                    badge: "bg-red-50     text-red-700     border-red-200"     },
  CC: { label: "Cancelled Order",         badge: "bg-slate-100  text-slate-500   border-slate-200"   },
  FA: { label: "Complete",               badge: "bg-green-50   text-green-700   border-green-200"   },
};
const statusBadge  = (c: string) => STATUS_META[c]?.badge  ?? "bg-slate-100 text-slate-500 border-slate-200";
const statusLabel  = (c: string) => STATUS_META[c]?.label  ?? c;

// All changeable statuses (in logical order)
const STATUS_OPTIONS = [
  { code: "CA", label: "CA - Packing Request"         },
  { code: "DA", label: "DA - Packing Complete"         },
  { code: "AR", label: "AR - Auto Label Request"       },
  { code: "AC", label: "AC - Auto Label Complete"      },
  { code: "LR", label: "LR - Twinny Packing Request"  },
  { code: "L2", label: "L2 - Twinny Order Cancel Req" },
  { code: "LC", label: "LC - Twinny Packing Complete" },
  { code: "HA", label: "HA - Hold"                    },
  { code: "CC", label: "CC - Cancelled Order"         },
  { code: "FA", label: "FA - Complete"                },
] as const;

// Rank for forward-only guard (HA / CC are always allowed)
const STATUS_RANK: Record<string, number> = {
  AA: 0, CA: 1, DA: 2, AR: 3, AC: 4, LR: 5, L2: 6, LC: 7, FA: 8,
};

const COL_LABELS: Record<string, string> = {
  shippingOrderCode: "Order Code", orderCode: "Order Code", outboundCode: "Order Code",
  customerCode: "Customer", customerName: "Customer Name",
  status: "Status", orderStatus: "Status",
  orderDate: "Order Date", shippingDate: "Ship Date", requestDate: "Request Date",
  totalQty: "Qty", qty: "Qty",
  warehouseCode: "Warehouse",
  trackingNo: "Tracking #", trackingNumber: "Tracking #",
  receiverName: "Receiver", deliveryAddress: "Address",
  shippingOrderNo: "Shipping Order No", orderType: "Order Type",
  totalWeight: "Total Weight", length: "Length", width: "Width", height: "Height",
  invoiceValue: "Invoice Value", fareValue: "Fare Value", fareEtcValue: "Fare Etc",
  insuranceValue: "Insurance Value", shippingRate: "Shipping Rate", shippingCost: "Shipping Cost",
  consignorName: "Consignor", consignorAddress1: "Address",
  consignorCity: "City", consignorState: "State",
  consignorZip: "ZIP", consignorZipCode: "ZIP",
  consignorNationalCode: "Country", consignorTelLno: "Tel",
  comment: "Comment",
};

/* ── Task types for comment builder ── */
const TASK_TYPES = [
  "Labels",
  "Amazon Labels",
  "Inserts",
  "Picking per Piece",
  "Picking per Carton",
  "Picking per Pallet",
  "Packing with Customer Box",
  "Palletizing and Wrapping",
  "Out per Carton",
  "Out per Pallet",
  "Wrapping",
  "FBA Bundling",
  "FBA Labeling",
  "FBA Repacking",
  "Supplies",
  "Labor Hours",
  "Labor Hours (OT)",
  "Labor Hours (Weekend/Holiday)",
] as const;

type TaskItem = { type: string; qty: number };

type AllocRow = {
  locationKey: string;
  location: string;
  locZone:     string;
  locAisle:    string;
  locBay:      string;
  locLevel:    string;
  locPosition: string;
  sku: string;
  productName: string;
  lot: string;
  expDate: string;
  totalQty: number;
  perOrder: Record<string, number>;
};

type PackingRow = {
  id?: string;
  order_code: string;
  sku: string;
  product_name: string;
  qty_per_carton: number;
  carton_count: number;
  pallet_no: string;
  total_qty: number;
  note: string;
};

/** Picking priority sort: aisle → bay → level → position → zone (all numeric ascending) */
function pickingSort(a: AllocRow, b: AllocRow): number {
  const n = (s: string) => { const v = parseInt(s, 10); return isNaN(v) ? s : v; };
  const cmp = (x: string, y: string) => {
    const nx = n(x), ny = n(y);
    return typeof nx === "number" && typeof ny === "number"
      ? nx - ny
      : String(nx).localeCompare(String(ny));
  };
  return (
    cmp(a.locAisle,    b.locAisle)    ||
    cmp(a.locBay,      b.locBay)      ||
    cmp(a.locLevel,    b.locLevel)    ||
    cmp(a.locPosition, b.locPosition) ||
    cmp(a.locZone,     b.locZone)
  );
}

/* ── Field display / edit helper ── */
function Field({ label, value, onChange }: { label: string; value: unknown; onChange?: (v: string) => void }) {
  const v = value == null || value === "" ? "-" : String(value);
  if (onChange) {
    return (
      <div>
        <label className="text-xs text-slate-400 uppercase tracking-wide mb-1 block">{label}</label>
        <input
          type="text"
          value={v === "-" ? "" : v}
          onChange={(e) => onChange(e.target.value)}
          placeholder="-"
          className="w-full text-sm text-slate-800 border border-slate-200 rounded-lg px-2.5 py-1.5 focus:outline-none focus:ring-2 focus:ring-blue-400 bg-white"
        />
      </div>
    );
  }
  return (
    <div>
      <p className="text-xs text-slate-400 uppercase tracking-wide mb-1">{label}</p>
      <p className="text-sm text-slate-800 font-medium break-all">{v}</p>
    </div>
  );
}

interface Order     { [key: string]: unknown }
interface Customer  { code: string; name: string }
interface Warehouse { id: string; name: string }

export default function ShippingTypePage() {
  const { user }  = useAuth();
  const authHeader: Record<string, string> = user?.token ? { Authorization: `Bearer ${user.token}` } : {};
  const router    = useRouter();
  const params    = useParams();
  const type      = String(params.type ?? "b2b").toLowerCase();
  const meta      = TYPE_META[type] ?? TYPE_META.b2b;
  const Icon      = meta.icon;

  const [warehouses,    setWarehouses]    = useState<Warehouse[]>([]);
  const [warehouseCode, setWarehouseCode] = useState("");
  const [customers,     setCustomers]     = useState<Customer[]>([]);
  const [customerCode,  setCustomerCode]  = useState("ALL");
  const [orders,        setOrders]        = useState<Order[]>([]);
  const [loading,       setLoading]       = useState(false);
  const [error,         setError]         = useState("");
  const [search,        setSearch]        = useState("");
  const [colFilters,    setColFilters]    = useState<Record<string, string>>({});
  const [debugInfo,     setDebugInfo]     = useState<{ endpoint?: string; raw?: unknown }>({});

  /* ── Modal state ── */
  const [selected,      setSelected]      = useState<Order | null>(null);
  const [detail,        setDetail]        = useState<Order | null>(null);
  const [itemsRaw,      setItemsRaw]      = useState<Order[]>([]);
  const [detailLoading, setDetailLoading] = useState(false);
  const [activeTab,     setActiveTab]     = useState<"info" | "address" | "package" | "additional" | "picking" | "raw">("info");
  const [editMode,      setEditMode]      = useState(false);
  const [editData,      setEditData]      = useState<Order>({});
  const [saving,        setSaving]        = useState(false);
  const [saveError,     setSaveError]     = useState("");

  /* ── Document parsing state ── */
  const [docInfo,    setDocInfo]    = useState<{ orderType: string; documents: { docId: number; fileName: string; fileType: string; pageCount: number | null; error?: string }[] } | null>(null);
  const [docLoading, setDocLoading] = useState(false);
  const [docError,   setDocError]   = useState("");

  /* ── Picking / Occupancy state ── */
  const [occupancyMap,  setOccupancyMap]  = useState<Map<string, string>>(new Map());
  const [savingPicking, setSavingPicking] = useState(false);
  const [pickingSaved,  setPickingSaved]  = useState(false);

  /* ── Auto Assign state ── */
  const [autoAssigning,    setAutoAssigning]    = useState(false);
  const [autoAssignResult, setAutoAssignResult] = useState<"" | "ok" | "error">("");
  const [autoAssignMsg,    setAutoAssignMsg]    = useState("");
  const [shippingItemsRaw, setShippingItemsRaw] = useState<Order[]>([]); // data.items (shippingItemId, unassignedQty)
  const [itemDetailsRaw,   setItemDetailsRaw]   = useState<Order[]>([]); // full item detail with remark

  /* ── Bulk Auto-Assign state (B2C multi-select) ── */
  const [bulkAssignModal,    setBulkAssignModal]    = useState(false);
  const [bulkAssigning,      setBulkAssigning]      = useState(false);
  const [bulkAssignProgress, setBulkAssignProgress] = useState<{
    current: number; total: number; currentCode: string;
    results: { code: string; assigned: number; issues: string[] }[];
  }>({ current: 0, total: 0, currentCode: "", results: [] });

  /* ── Batch picking state ── */
  /* ── Batch column state ── */
  const [batchOrderCodes,  setBatchOrderCodes]  = useState<Map<string, string>>(new Map()); // orderCode → batchCode
  const [loadingBatches,   setLoadingBatches]   = useState(false);

  /* ── Pagination ── */
  const [tablePage,        setTablePage]        = useState(1);
  const [tablePageSize,    setTablePageSize]    = useState(100);

  /* ── Manual Assign modal state ── */
  const [assignModalItem,  setAssignModalItem]  = useState<Order | null>(null);
  const [assignStockOptions, setAssignStockOptions] = useState<Order[]>([]);
  const [assignStockLoading, setAssignStockLoading] = useState(false);
  const [assignSelectedIdx, setAssignSelectedIdx] = useState<number | null>(null);
  const [assignQty,        setAssignQty]        = useState<number | "">("");
  const [assigningManual,  setAssigningManual]  = useState(false);
  const [assignModalError, setAssignModalError] = useState("");

  /* ── Change Status state ── */
  const [statusModal,    setStatusModal]    = useState(false);
  const [newStatus,      setNewStatus]      = useState("");
  const [cancelComment,  setCancelComment]  = useState("");
  const [outDate,        setOutDate]        = useState("");   // for FA / DA
  const [needOutDate,    setNeedOutDate]    = useState(false); // shown after 4xx error too
  const [statusChanging, setStatusChanging] = useState(false);
  const [statusError,    setStatusError]    = useState("");

  /* ── Task comment builder ── */
  const [taskItems,  setTaskItems]  = useState<TaskItem[]>([]);
  const [taskType,   setTaskType]   = useState<string>(TASK_TYPES[0]);
  const [taskQty,    setTaskQty]    = useState<number | "">(1);

  /* ── FBA Label Auto-fill state (B2B only) ── */
  const fbaFillInputRef = useRef<HTMLInputElement>(null);
  const [fbaFillModal,   setFbaFillModal]   = useState(false);
  const [fbaFillRunning, setFbaFillRunning] = useState(false);
  const [fbaFillLog,     setFbaFillLog]     = useState<string[]>([]);
  const [fbaFillDropdown, setFbaFillDropdown] = useState(false);
  type FbaFillType = "spd" | "ltl" | "ulta";
  const [fbaFillType, setFbaFillType] = useState<FbaFillType>("spd");
  const [fbaLtlPallets, setFbaLtlPallets] = useState<Record<string, number>>({});
  type FbaEntry = { fbaId: string; pages: number; orderCode: string | null; order: Order | null };
  const [fbaFillEntries, setFbaFillEntries] = useState<FbaEntry[]>([]);

  /* ── Packing List state ── */
  const [packingRows,       setPackingRows]       = useState<PackingRow[]>([]);
  const [packingLoading,    setPackingLoading]    = useState(false);
  const [packingSaving,     setPackingSaving]     = useState(false);
  const [showPalletSummary, setShowPalletSummary] = useState(false);
  const [activePallet, setActivePallet] = useState<string>("");
  const [palletMeta, setPalletMeta] = useState<Record<string, { id?: string; l: string; w: string; h: string; weight: string }>>({});
  const [packAddSku, setPackAddSku] = useState<string>("");
  const [packAddQtyPerCtn, setPackAddQtyPerCtn] = useState<string>("");
  const [packAddCtnCount, setPackAddCtnCount] = useState<string>("");

  /* ── Picking Allocation state (B2B only) ── */
  const [selectedCodes,  setSelectedCodes]  = useState<Record<string, boolean>>({});
  const [allocModal,     setAllocModal]     = useState(false);
  const [allocLoading,   setAllocLoading]   = useState(false);
  const [allocRows,      setAllocRows]      = useState<AllocRow[]>([]);
  const [allocWarnings,  setAllocWarnings]  = useState<string[]>([]);
  const [uomMap,         setUomMap]         = useState<Record<string, number>>({}); // sku → units_per_carton
  const [ticketSortOpen, setTicketSortOpen] = useState(false);  // PDF sort dropdown
  const [allocAddrMap,   setAllocAddrMap]   = useState<Record<string, { name: string; address: string; city: string; state: string; zip: string }>>({});
  const [zebraPickStatus, setZebraPickStatus] = useState<"" | "printing" | "done" | "error">("");
  const [zebraPickError,  setZebraPickError]  = useState("");
  const zebraPickPrinter = useRef<ZebraPrinter | null>(null);

  // orderCode → shippingOrderNo map (built from loaded orders list)
  const shipNoMap = useMemo(() => {
    const map: Record<string, string> = {};
    orders.forEach((o) => {
      const code   = String(o.shippingOrderCode ?? o.orderCode ?? o.outboundCode ?? "");
      const shipNo = String(o.shippingOrderNo ?? "");
      if (code) map[code] = shipNo;
    });
    return map;
  }, [orders]);

  // orderCode → address info map
  const addrMap = useMemo(() => {
    const map: Record<string, { name: string; address: string; city: string; state: string; zip: string }> = {};
    orders.forEach((o) => {
      const code = String(o.shippingOrderCode ?? o.orderCode ?? o.outboundCode ?? "");
      if (!code) return;
      map[code] = {
        name:    String(o.consigneeName    ?? o.receiverName    ?? ""),
        address: String(o.consigneeAddress1 ?? o.deliveryAddress ?? ""),
        city:    String(o.consigneeCity    ?? ""),
        state:   String(o.consigneeState   ?? ""),
        zip:     String(o.consigneeZipCode ?? o.zipCode         ?? ""),
      };
    });
    return map;
  }, [orders]);

  const headers = useMemo(
    () => ({ Authorization: `Bearer ${user!.token}`, "Content-Type": "application/json" }),
    [user]
  );

  /* ── 1. Warehouses ── */
  useEffect(() => {
    fetch("/api/wms/combo/warehouse", { headers })
      .then((r) => r.json())
      .then((json) => {
        const arr: Record<string, unknown>[] = Array.isArray(json?.data) ? json.data : Array.isArray(json) ? json : [];
        const list = arr.map((w) => ({ id: String(w.code ?? w.id ?? ""), name: String(w.name ?? w.code ?? "") })).filter((w) => w.id);
        setWarehouses(list);
        const pref = list.find((w) => w.id === "STOO1") ?? list[0];
        if (pref) setWarehouseCode(pref.id);
      }).catch(() => {});
  }, []); // eslint-disable-line

  /* ── 2. Customers by order type ── */
  useEffect(() => {
    if (!warehouseCode) return;
    fetch(`/api/wms/combo/customer-by-ordertype/${meta.orderType}?warehouseCode=${warehouseCode}`, { headers })
      .then((r) => r.json())
      .then((json) => {
        const arr: Record<string, unknown>[] = Array.isArray(json?.data) ? json.data : Array.isArray(json) ? json : [];
        setCustomers(arr.map((c) => ({ code: String(c.code ?? c.customerCode ?? ""), name: String(c.name ?? c.customerName ?? c.code ?? "") })).filter((c) => c.code));
        setCustomerCode("ALL");
      }).catch(() => setCustomers([]));
  }, [warehouseCode, type]); // eslint-disable-line

  /* ── 3. Orders ── */
  async function loadOrders(whCode = warehouseCode, custCode = customerCode) {
    if (!whCode) return;
    setLoading(true); setError(""); setOrders([]); setColFilters({}); setSelectedCodes({});
    const PAGE_SIZE = 100;
    const baseBody: Record<string, unknown> = { limit: PAGE_SIZE, pageSize: PAGE_SIZE, orderType: meta.orderType, warehouseCode: whCode };
    if (custCode && custCode !== "ALL") baseBody.customerCode = custCode;

    const extractList = (json: Record<string, unknown>): Order[] => {
      const d = json?.data as Record<string, unknown> | undefined;
      const list = d?.list ?? d?.items ?? (Array.isArray(d) ? d : null) ?? json?.list ?? json?.items ?? (Array.isArray(json) ? json : []);
      return Array.isArray(list) ? list : [];
    };

    for (const ep of [`/api/wms/shipping/${type}/list`, `/api/wms/shipping/list`, `/api/wms/outbound/${type}/list`, `/api/wms/outbound/list`]) {
      try {
        // Page 1: show immediately so the user isn't blocked
        const res1 = await fetch(ep, { method: "POST", headers, body: JSON.stringify({ ...baseBody, page: 1 }) });
        if (!res1.ok) continue;
        const json1 = await res1.json();
        setDebugInfo({ endpoint: ep, raw: json1 });
        const rows1 = extractList(json1);
        if (rows1.length === 0) continue;

        setOrders(rows1);
        setLoading(false);

        // Remaining pages: load in background without blocking UI
        if (rows1.length >= PAGE_SIZE) {
          (async () => {
            const all = [...rows1];
            let page = 2;
            while (true) {
              try {
                const res = await fetch(ep, { method: "POST", headers, body: JSON.stringify({ ...baseBody, page }) });
                if (!res.ok) break;
                const json = await res.json();
                const rows = extractList(json);
                if (rows.length === 0) break;
                all.push(...rows);
                setOrders([...all]);
                if (rows.length < PAGE_SIZE) break;
                page++;
              } catch { break; }
            }
          })();
        }
        return;
      } catch { /* try next */ }
    }
    setError("Could not load orders."); setLoading(false);
  }
  useEffect(() => { if (warehouseCode) { loadOrders(); loadBatchOrderCodes(warehouseCode); } }, [warehouseCode, type]); // eslint-disable-line

  /* ── Load WMS batch order codes (background, for Batch Y/N column) ── */
  async function loadBatchOrderCodes(whCode: string) {
    if (!whCode) return;
    setLoadingBatches(true);
    setBatchOrderCodes(new Map());
    try {
      const today = new Date();
      const from  = new Date(today); from.setDate(from.getDate() - 30);
      const fmt   = (d: Date) => d.toISOString().slice(0, 10).replace(/-/g, "");
      const res   = await fetch("/api/wms/batch/list", {
        method: "POST", headers,
        body: JSON.stringify({ searchText: "", warehouseCode: whCode, customerCode: "", dateFrom: fmt(from), dateTo: fmt(today), page: 1, pageSize: 500 }),
      });
      const json    = await res.json().catch(() => ({}));
      const batches: Record<string, unknown>[] = Array.isArray(json?.data) ? json.data : [];
      if (!batches.length) { setLoadingBatches(false); return; }

      const codeMap = new Map<string, string>();
      const CONC  = 10;
      let   idx   = 0;
      const worker = async () => {
        while (idx < batches.length) {
          const b    = batches[idx++];
          const batchCode = String(b.batchCode ?? "");
          const ores = await fetch("/api/wms/batch/orders", { method: "POST", headers, body: JSON.stringify([batchCode]) }).catch(() => null);
          const oj   = await ores?.json().catch(() => ({})) ?? {};
          const ords: { shippingOrderCode?: string }[] = Array.isArray(oj?.data) ? oj.data : [];
          ords.forEach((o) => { if (o.shippingOrderCode) codeMap.set(o.shippingOrderCode, batchCode); });
        }
      };
      await Promise.all(Array.from({ length: CONC }, worker));
      setBatchOrderCodes(new Map(codeMap));
    } catch { /* best-effort */ } finally { setLoadingBatches(false); }
  }

  /* ── 4. Fetch order detail on row click ── */
  async function loadPackingList(orderCode: string) {
    setPackingLoading(true);
    try {
      const res = await fetch(`/api/packing-list?order_code=${encodeURIComponent(orderCode)}`, {
        headers: authHeader,
      });
      const data = await res.json();
      const all: PackingRow[] = data.rows ?? [];
      // Separate pallet meta rows from real packing rows
      const metaRows = all.filter((r) => r.sku === "__pallet_meta__");
      const realRows = all.filter((r) => r.sku !== "__pallet_meta__");
      const metaMap: Record<string, { id?: string; l: string; w: string; h: string; weight: string }> = {};
      metaRows.forEach((r) => {
        try {
          const parsed = JSON.parse(r.note || "{}");
          metaMap[r.pallet_no?.trim() ?? ""] = {
            id: r.id,
            l: parsed.l ?? "",
            w: parsed.w ?? "",
            h: parsed.h ?? "",
            weight: parsed.weight ?? "",
          };
        } catch { /* ignore malformed */ }
      });
      setPackingRows(realRows);
      setPalletMeta(metaMap);
    } finally {
      setPackingLoading(false);
    }
  }

  async function openDetail(order: Order, keepTab = false) {
    setSelected(order);
    setDetail(null);
    setItemsRaw([]);
    setShippingItemsRaw([]);
    setItemDetailsRaw([]);
    setPackingRows([]);
    setShowPalletSummary(false);
    setActivePallet("");
    setPalletMeta({});
    setPackAddSku("");
    setPackAddQtyPerCtn("");
    setPackAddCtnCount("");
    if (!keepTab) setActiveTab("info");
    setDetailLoading(true);
    setOccupancyMap(new Map());
    setPickingSaved(false);
    setDocInfo(null);
    setDocError("");

    const code = String(order.shippingOrderCode ?? order.orderCode ?? order.outboundCode ?? "");
    loadPackingList(code);

    // detail endpoints — confirmed working: GET /shipping/{code} (no type prefix)
    const detailEndpoints = [
      `/api/wms/shipping/${code}`,           // ← confirmed 200 OK
      `/api/wms/shipping/${type}/${code}`,
      `/api/wms/shipping/detail/${code}`,
      `/api/wms/outbound/${type}/${code}`,
      `/api/wms/outbound/detail/${code}`,
    ];
    const itemEndpoints = [
      `/api/wms/shipping/${type}/items/${code}`,
      `/api/wms/shipping/items/${code}`,
    ];

    // ── Step 1: set detail from list-row immediately so UI isn't blank
    setDetail(order); setDetailLoading(false);

    // ── Step 2: try GET detail endpoints for extra fields (address, pkg, etc.)
    //   Always merge back onto `order` so we never lose status from the list row.
    for (const ep of detailEndpoints) {
      try {
        const res  = await fetch(ep, { headers });
        const json = await res.json().catch(() => null);
        if (!res.ok || !json) continue;
        const fetched = (json?.data ?? json) as Record<string, unknown>;
        if (!fetched || typeof fetched !== "object" || Array.isArray(fetched)) continue;
        // Only accept if it looks like a real order (has at least one order-code field)
        const hasCode = fetched.shippingOrderCode ?? fetched.orderCode ?? fetched.outboundCode;
        if (!hasCode) continue;
        // Merge: detail wins for everything (it's the freshest single-order GET),
        // but fall back to list-row values for any missing fields.
        // statusName comes from the WMS detail response directly.
        setDetail({
          ...order,
          ...fetched,
          status:     fetched.status     ?? fetched.orderStatus ?? order.status     ?? order.orderStatus,
          orderStatus:fetched.orderStatus?? fetched.status      ?? order.orderStatus?? order.status,
          statusName: fetched.statusName ?? order.statusName,
        });
        break;
      } catch { /* try next */ }
    }

    // Helper: extract item array from any response shape
    // Confirmed: shipping/items/{code} returns { assignments: [...] }
    function parseItemList(json: unknown): Record<string, unknown>[] | null {
      if (!json || typeof json !== "object") return null;
      const j = json as Record<string, unknown>;
      const candidates = [
        j?.assignments,             // ← confirmed shape: { assignments: [...] }
        (j?.data as Record<string, unknown>)?.assignments,
        (j?.data as Record<string, unknown>)?.list,
        (j?.data as Record<string, unknown>)?.items,
        j?.data,
        j?.list,
        j?.items,
        Array.isArray(json) ? json : null,
      ];
      for (const c of candidates) {
        if (Array.isArray(c) && c.length > 0) return c as Record<string, unknown>[];
      }
      return null;
    }

    // Helper: extract line-item list (shippingItemId/unassignedQty/etc3-remark) from response
    function parseShippingItems(json: unknown): Record<string, unknown>[] {
      if (!json || typeof json !== "object") return [];
      const j = json as Record<string, unknown>;
      const d = j?.data as Record<string, unknown> | undefined;
      const list = d?.items ?? d?.itemList ?? d?.shippingItemList ??
                   j?.items ?? j?.itemList ?? j?.shippingItemList;
      return Array.isArray(list) ? (list as Record<string, unknown>[]) : [];
    }

    // Try GET endpoints first (the confirmed working one is shipping/items/{code})
    let itemsFetched = false;
    for (const ep of itemEndpoints) {
      try {
        const res  = await fetch(ep, { headers });
        const json = await res.json().catch(() => null);
        const list = parseItemList(json);
        if (res.ok && json) setShippingItemsRaw(parseShippingItems(json));
        if (res.ok && list) { setItemsRaw(list); itemsFetched = true; break; }
      } catch { /* ignore */ }
    }
    // Fallback: POST endpoints
    if (!itemsFetched) {
      const itemPostEndpoints = [
        { url: `/api/wms/shipping/${type}/item/list`, body: { shippingOrderCode: code, pageNum: 1, pageSize: 500 } },
        { url: `/api/wms/shipping/item/list`,          body: { shippingOrderCode: code, pageNum: 1, pageSize: 500 } },
        { url: `/api/wms/outbound/item/list`,          body: { shippingOrderCode: code, pageNum: 1, pageSize: 500 } },
      ];
      for (const { url, body } of itemPostEndpoints) {
        try {
          const res  = await fetch(url, { method: "POST", headers, body: JSON.stringify(body) });
          const json = await res.json().catch(() => null);
          const list = parseItemList(json);
          if (res.ok && list) { setItemsRaw(list); break; }
        } catch { /* try next */ }
      }
    }

    // Fetch full item details (includes remark1) — assignments don't carry remark
    ;(async () => {
      const remarkEndpoints = [
        { url: `/api/wms/shipping/${type}/item/list`, body: { shippingOrderCode: code, pageNum: 1, pageSize: 500 } },
        { url: `/api/wms/shipping/item/list`,          body: { shippingOrderCode: code, pageNum: 1, pageSize: 500 } },
        { url: `/api/wms/outbound/item/list`,          body: { shippingOrderCode: code, pageNum: 1, pageSize: 500 } },
      ];
      for (const { url, body } of remarkEndpoints) {
        try {
          const res  = await fetch(url, { method: "POST", headers, body: JSON.stringify(body) });
          const json = await res.json().catch(() => null);
          if (!res.ok || !json) continue;
          const list = parseItemList(json) ?? parseShippingItems(json);
          if (list && list.length > 0) { setItemDetailsRaw(list as Order[]); break; }
        } catch { /* ignore */ }
      }
    })();

    // Load occupancy map for the warehouse (best-effort)
    const whCode = String(order.warehouseCode ?? order.warehouse ?? warehouseCode ?? "");
    if (whCode) {
      try {
        const res = await fetch("/api/wms/warehouse/location/list", {
          method: "POST",
          headers,
          body: JSON.stringify({ page: 1, pageSize: 9999, warehouseCode: whCode }),
        });
        const json = await res.json().catch(() => ({}));
        const arr: Record<string, unknown>[] =
          Array.isArray(json?.data?.list) ? json.data.list :
          Array.isArray(json?.data) ? json.data :
          Array.isArray(json) ? json : [];
        if (arr.length > 0) setOccupancyMap(buildLocationOccupancyLookup(arr));
      } catch { /* ignore */ }
    }
  }

  function closeDetail() {
    setSelected(null); setDetail(null); setItemsRaw([]); setShippingItemsRaw([]);
    setEditMode(false); setEditData({}); setSaveError("");
    setTaskItems([]); setTaskType(TASK_TYPES[0]); setTaskQty(1);
    setOccupancyMap(new Map()); setPickingSaved(false);
    setAutoAssigning(false); setAutoAssignResult(""); setAutoAssignMsg("");
    setStatusModal(false); setNewStatus(""); setCancelComment(""); setOutDate(""); setNeedOutDate(false); setStatusError("");
    setPackingRows([]);
    closeAssignModal();
  }

  /* ── Load order status history ── */
  /* ── Start Packing: save address data from detail and navigate ── */
  function startPacking() {
    if (!detail) return;
    const d = detail as Record<string, unknown>;
    const orderCode = String(d.shippingOrderCode ?? d.orderCode ?? d.outboundCode ?? "");
    if (!orderCode) return;

    const s = (v: unknown) => (v && String(v) !== "-" ? String(v) : "");

    // Normalise keys case-insensitively
    const lower: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(d)) lower[k.toLowerCase()] = v;
    const f = (...keys: string[]) => {
      for (const k of keys) {
        const v = lower[k.toLowerCase()];
        if (v !== undefined && v !== null && String(v) !== "" && String(v) !== "-") return String(v);
      }
      return "";
    };

    const addrData = {
      shipTo: {
        name:     f("consigneeName", "receiverName"),
        company:  "",
        address1: f("consigneeAddress1", "deliveryAddress"),
        address2: f("consigneeAddress2"),
        city:     f("consigneeCity"),
        state:    f("consigneeState"),
        zip:      f("consigneeZipCode"),
        country:  f("consigneeNationalCode"),
        tel:      f("consigneeTelLNo", "consigneeTelLno", "consigneeCellNo"),
      },
      shipFrom: {
        name:     f("consignorName"),
        company:  "",
        address1: f("consignorAddress1"),
        address2: "",
        city:     f("consignorCity"),
        state:    f("consignorState"),
        zip:      f("consignorZip", "consignorZipCode"),
        country:  f("consignorNationalCode"),
        tel:      f("consignorTelLNo", "consignorTelLno"),
      },
      customerCode: s(d.customerCode),
      customerName: s(d.customerName),
    };

    // Save address hint so packing page can use it without re-fetching
    localStorage.setItem(`wms_packing_addr_${orderCode}`, JSON.stringify(addrData));
    router.push(`/packing?order=${encodeURIComponent(orderCode)}`);
  }

  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

  /* Fetch & rank candidate locations for a SKU: GOOD condition, availQty > 0, FEFO.
     B2C orders are hard-restricted to Shelf locations — auto-assign should never
     pull B2C orders from Pallet; if no Shelf stock exists, `needsReplenish` is
     set so the caller can flag a Pallet→Shelf replenishment instead of assigning.
     B2B keeps a soft preference for Storage/Pallet locations. */
  async function fetchRankedStock(whCode: string, custCode: string, sku: string, orderType: string) {
    const res = await fetch(
      `/api/wms/shipping/available-stock/${encodeURIComponent(whCode)}/${encodeURIComponent(custCode)}?productSku=${encodeURIComponent(sku)}`,
      { headers }
    );
    const json = await res.json().catch(() => ({}));
    const list: Order[] = Array.isArray((json as Record<string, unknown>)?.data) ? (json as Record<string, unknown>).data as Order[] : [];
    const goodStock = list.filter(
      (s) => String(s.itemCondition ?? "").toUpperCase() === "GOOD" && Number(s.availQty ?? 0) > 0
    );

    const byFefo = (a: Order, b: Order) => {
      const expA = String(a.expireDate ?? "") || "99999999";
      const expB = String(b.expireDate ?? "") || "99999999";
      return expA.localeCompare(expB);
    };

    if (orderType === "B2C") {
      const shelfStock = goodStock.filter(
        (s) => classifyOccupancy(getLocationOccupancyInfo(occupancyMap, s as Record<string, unknown>)) === "shelf"
      );
      shelfStock.sort(byFefo);
      return { candidates: shelfStock, needsReplenish: shelfStock.length === 0 && goodStock.length > 0 };
    }

    const preferredKind = orderType === "B2B" ? "storage" : null;
    goodStock.sort((a, b) => {
      if (preferredKind) {
        const aKind = classifyOccupancy(getLocationOccupancyInfo(occupancyMap, a as Record<string, unknown>));
        const bKind = classifyOccupancy(getLocationOccupancyInfo(occupancyMap, b as Record<string, unknown>));
        const aPref = aKind === preferredKind ? 0 : 1;
        const bPref = bKind === preferredKind ? 0 : 1;
        if (aPref !== bPref) return aPref - bPref;
      }
      return byFefo(a, b);
    });
    return { candidates: goodStock, needsReplenish: false };
  }

  /* Commit one location+qty allocation to one shipping line item */
  async function postAssign(item: Order, stock: Order, qty: number, code: string, whCode: string, custCode: string) {
    const body = {
      shippingOrderCode: code,
      shippingItemId: item.shippingItemId,
      customerCode: custCode,
      warehouseCode: whCode,
      warehouseCd: stock.location,
      productSku: item.productSku,
      lotNo: stock.lotNo ?? "",
      expireDate: stock.expireDate ?? "",
      itemCondition: stock.itemCondition ?? "GOOD",
      qty,
    };
    const res = await fetch("/api/wms/shipping/assign", { method: "POST", headers, body: JSON.stringify(body) });
    const json = await res.json().catch(() => ({}));
    return { ok: res.ok && ((json as Record<string, unknown>)?.isSuccess ?? true), message: String((json as Record<string, unknown>)?.message ?? (json as Record<string, unknown>)?.msg ?? "") };
  }

  /* ── Auto Assign: FEFO + GOOD-condition allocation using available-stock + assign ── */
  async function runAutoAssign() {
    if (!selected) return;
    const code = String(
      selected.shippingOrderCode ?? selected.orderCode ?? selected.outboundCode ?? ""
    );
    if (!code) return;

    const whCode   = String(selected.warehouseCode ?? selected.warehouse ?? warehouseCode ?? "");
    const custCode = String(selected.customerCode ?? "");
    const orderType = String(selected.orderType ?? params.type ?? "").toUpperCase();

    setAutoAssigning(true);
    setAutoAssignResult("");
    setAutoAssignMsg("");

    const pending = shippingItemsRaw.filter((it) => Number(it.unassignedQty ?? 0) > 0);

    if (pending.length === 0) {
      setAutoAssigning(false);
      setAutoAssignResult("ok");
      setAutoAssignMsg("No unassigned items to allocate.");
      return;
    }

    let assignedCount = 0;
    const issues: string[] = [];

    for (const item of pending) {
      const sku = String(item.productSku ?? "");
      let remaining = Number(item.unassignedQty ?? 0);
      let candidates: Order[] = [];
      let needsReplenish = false;
      try {
        const ranked = await fetchRankedStock(whCode, custCode, sku, orderType);
        candidates = ranked.candidates;
        needsReplenish = ranked.needsReplenish;
      } catch (e) {
        issues.push(`${sku}: stock lookup failed (${e instanceof Error ? e.message : "error"})`);
        continue;
      }

      for (const stock of candidates) {
        if (remaining <= 0) break;
        const allocQty = Math.min(remaining, Number(stock.availQty ?? 0));
        if (allocQty <= 0) continue;

        const { ok, message } = await postAssign(item, stock, allocQty, code, whCode, custCode);
        if (ok) {
          remaining -= allocQty;
          assignedCount++;
        } else {
          issues.push(`${sku}: ${message || "assign failed"}`);
          break;
        }
        await sleep(250); // pace requests
      }

      if (remaining > 0) {
        if (needsReplenish) {
          issues.push(`${sku}: ${remaining} unit(s) need replenishment from Pallet to Shelf (no Shelf stock available)`);
        } else {
          issues.push(`${sku}: ${remaining} unit(s) could not be allocated (insufficient GOOD stock)`);
        }
      }
      await sleep(250);
    }

    setAutoAssigning(false);
    if (issues.length === 0) {
      setAutoAssignResult("ok");
      setAutoAssignMsg(`Assigned ${assignedCount} location${assignedCount === 1 ? "" : "s"}.`);
    } else {
      setAutoAssignResult("error");
      setAutoAssignMsg(`Assigned ${assignedCount}, ${issues.length} issue(s): ${issues.join("; ")}`);
    }

    setItemsRaw([]);
    setShippingItemsRaw([]);
    setPickingSaved(false);
    await openDetail(selected, true);
  }

  /* ── Bulk Auto-Assign (B2C multi-select) ── */
  async function runBulkAutoAssign() {
    const codes = Object.keys(selectedCodes).filter((k) => selectedCodes[k]);
    if (codes.length === 0) return;

    setBulkAssignModal(true);
    setBulkAssigning(true);
    setBulkAssignProgress({ current: 0, total: codes.length, currentCode: "", results: [] });

    // Ensure occupancy map is loaded (needed by fetchRankedStock)
    if (occupancyMap.size === 0 && warehouseCode) {
      try {
        const locRes = await fetch("/api/wms/warehouse/location/list", {
          method: "POST", headers,
          body: JSON.stringify({ page: 1, pageSize: 9999, warehouseCode, search: "", sortField: "WarehouseCode", sortDir: "asc" }),
        });
        const locJson = await locRes.json().catch(() => ({}));
        const locArr: Record<string, unknown>[] =
          Array.isArray(locJson?.data?.list) ? locJson.data.list :
          Array.isArray(locJson?.data)       ? locJson.data       : [];
        setOccupancyMap(buildLocationOccupancyLookup(locArr));
      } catch { /* proceed without occupancy */ }
    }

    const allResults: { code: string; assigned: number; issues: string[] }[] = [];

    for (let i = 0; i < codes.length; i++) {
      const code = codes[i];
      setBulkAssignProgress((prev) => ({ ...prev, current: i, currentCode: code }));

      const order   = orders.find((o) => String(o.shippingOrderCode ?? o.orderCode ?? o.outboundCode ?? "") === code);
      const whCode  = String(order?.warehouseCode ?? warehouseCode ?? "");
      const custCode = String(order?.customerCode ?? "");
      const orderType = "B2C";

      let assignedCount = 0;
      const issues: string[] = [];

      try {
        const res = await fetch(`/api/wms/shipping/items/${code}`, { headers });
        const json = await res.json().catch(() => ({}));
        const j = json as Record<string, unknown>;
        const rawItems: Record<string, unknown>[] =
          Array.isArray((j?.data as Record<string, unknown>)?.items) ? (j.data as Record<string, unknown>).items as Record<string, unknown>[] :
          Array.isArray(j?.items) ? j.items as Record<string, unknown>[] : [];

        const pending = rawItems.filter((it) => Number(it.unassignedQty ?? 0) > 0);

        for (const item of pending) {
          const sku = String(item.productSku ?? "");
          let remaining = Number(item.unassignedQty ?? 0);

          let candidates: Order[] = [];
          try {
            const ranked = await fetchRankedStock(whCode, custCode, sku, orderType);
            candidates = ranked.candidates;
          } catch (e) {
            issues.push(`${sku}: lookup failed (${e instanceof Error ? e.message : "error"})`);
            continue;
          }

          for (const stock of candidates) {
            if (remaining <= 0) break;
            const allocQty = Math.min(remaining, Number(stock.availQty ?? 0));
            if (allocQty <= 0) continue;
            const { ok, message } = await postAssign(item as Order, stock, allocQty, code, whCode, custCode);
            if (ok) { remaining -= allocQty; assignedCount++; }
            else { issues.push(`${sku}: ${message || "assign failed"}`); break; }
            await sleep(250);
          }
          if (remaining > 0) issues.push(`${sku}: ${remaining} unit(s) unallocated`);
          await sleep(200);
        }
      } catch (e) {
        issues.push(e instanceof Error ? e.message : "Error fetching items");
      }

      allResults.push({ code, assigned: assignedCount, issues });
      setBulkAssignProgress((prev) => ({ ...prev, current: i + 1, results: [...allResults] }));
      await sleep(300);
    }

    setBulkAssigning(false);
  }

  /* ── Manual Assign modal ── */
  function closeAssignModal() {
    setAssignModalItem(null);
    setAssignStockOptions([]);
    setAssignSelectedIdx(null);
    setAssignQty("");
    setAssignModalError("");
  }

  async function openAssignModal(item: Order) {
    if (!selected) return;
    setAssignModalItem(item);
    setAssignStockOptions([]);
    setAssignSelectedIdx(null);
    setAssignQty("");
    setAssignModalError("");
    setAssignStockLoading(true);

    const whCode   = String(selected.warehouseCode ?? selected.warehouse ?? warehouseCode ?? "");
    const custCode = String(selected.customerCode ?? "");
    const orderType = String(selected.orderType ?? params.type ?? "").toUpperCase();
    const sku = String(item.productSku ?? "");

    try {
      const { candidates, needsReplenish } = await fetchRankedStock(whCode, custCode, sku, orderType);
      setAssignStockOptions(candidates);
      if (candidates.length > 0) {
        setAssignSelectedIdx(0);
        const remaining = Number(item.unassignedQty ?? 0);
        setAssignQty(Math.min(remaining, Number(candidates[0].availQty ?? 0)));
      } else if (needsReplenish) {
        setAssignModalError("No Shelf stock available for this SKU (B2C requires Shelf) — replenish from Pallet to Shelf first.");
      } else {
        setAssignModalError("No available GOOD-condition stock found for this SKU.");
      }
    } catch (e) {
      setAssignModalError(e instanceof Error ? e.message : "Failed to load stock options");
    }
    setAssignStockLoading(false);
  }

  async function confirmManualAssign() {
    if (!selected || !assignModalItem || assignSelectedIdx == null) return;
    const stock = assignStockOptions[assignSelectedIdx];
    if (!stock) return;
    const qty = Number(assignQty || 0);
    if (qty <= 0) {
      setAssignModalError("Quantity must be greater than 0.");
      return;
    }

    const code = String(selected.shippingOrderCode ?? selected.orderCode ?? selected.outboundCode ?? "");
    const whCode   = String(selected.warehouseCode ?? selected.warehouse ?? warehouseCode ?? "");
    const custCode = String(selected.customerCode ?? "");

    setAssigningManual(true);
    setAssignModalError("");
    try {
      const { ok, message } = await postAssign(assignModalItem, stock, qty, code, whCode, custCode);
      if (!ok) {
        setAssignModalError(message || "Assign failed");
        setAssigningManual(false);
        return;
      }
      closeAssignModal();
      setItemsRaw([]);
      setShippingItemsRaw([]);
      setPickingSaved(false);
      await openDetail(selected, true);
    } catch (e) {
      setAssignModalError(e instanceof Error ? e.message : "Assign failed");
    }
    setAssigningManual(false);
  }

  /* ── Change Status ── */
  // Statuses that require an Out Date (completion date)
  const STATUS_NEEDS_DATE = new Set(["FA", "DA"]);

  async function changeStatus() {
    if (!newStatus || !selected) return;
    // If this status needs a date and none is provided, show the field and stop
    if (STATUS_NEEDS_DATE.has(newStatus) && !outDate) {
      setNeedOutDate(true);
      setStatusError("Out Date is required to complete this status change.");
      return;
    }
    setStatusChanging(true);
    setStatusError("");
    const code   = String(selected.shippingOrderCode ?? selected.orderCode ?? selected.outboundCode ?? "");
    const whCode = String(selected.warehouseCode ?? selected.warehouse ?? warehouseCode ?? "");
    const cust   = String(selected.customerCode ?? "");

    // completeDate: YYYYMMDD format (no dashes) — confirmed from WMS network inspection
    const completeDateFormatted = outDate ? outDate.replace(/-/g, "") : "";

    const payload = {
      warehouseCode: whCode,
      customerCode:  cust,
      orderCodes:    [code],
      newStatus,
      completeDate:  completeDateFormatted || "",
      cancelComment: cancelComment || "",
    };

    try {
      // Confirmed endpoint: POST /shipping/status-change
      const res  = await fetch("/api/wms/shipping/status-change", {
        method: "POST", headers, body: JSON.stringify(payload),
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) {
        const msg = String((json as Record<string, unknown>)?.message ?? `HTTP ${res.status}`);
        if (/date|out/i.test(msg) || res.status === 400) setNeedOutDate(true);
        throw new Error(msg);
      }
      setStatusModal(false);
      setNewStatus(""); setCancelComment(""); setOutDate(""); setNeedOutDate(false);
      await loadOrders();
      const updatedRow = { ...selected, status: newStatus, orderStatus: newStatus };
      await openDetail(updatedRow);
    } catch (e) {
      setStatusError(String(e instanceof Error ? e.message : e));
    } finally {
      setStatusChanging(false);
    }
  }

  /* ── Save picking record to Supabase ── */
  async function savePickingRecord() {
    if (!supabase || itemList.length === 0) return;
    setSavingPicking(true);
    try {
      const orderCode  = String(d.shippingOrderCode ?? d.orderCode ?? d.outboundCode ?? "");
      const whCode     = String(d.warehouseCode ?? d.warehouse ?? warehouseCode ?? "");
      const custCode   = String(d.customerCode ?? "");

      const rows = itemList.map((item) => {
        // Build readable location: zoneNm/aisleNm/bayNm/levelNm/positionNm (confirmed field names)
        const locationParts = [
          item.zoneNm ?? item.zoneName ?? item.zone ?? "",
          item.aisleNm ?? item.aisleName ?? item.aisle ?? "",
          item.bayNm ?? item.bayName ?? item.bay ?? "",
          item.levelNm ?? item.levelName ?? item.level ?? "",
          item.positionNm ?? item.positionName ?? item.position ?? "",
        ].map(String).filter(Boolean);
        const location = locationParts.length > 0
          ? locationParts.join("-")
          : String(item.location ?? item.locationCode ?? "");
        const occupancyInfo = getLocationOccupancyInfo(occupancyMap, item as Record<string, unknown>)
          || (occupancyMap.get(location.replace(/[-_\s]/g, "").toUpperCase()) ?? "");
        // For assignments, qty IS the assigned qty; remain = 0 unless explicitly given
        const qty         = Number(item.qty ?? item.totalQty ?? 0);
        const assignedQty = Number(item.assignedQty ?? item.assigned ?? qty);
        const remainQty   = Number(item.remainQty ?? item.remain ?? 0);

        return {
          order_code:      orderCode,
          order_type:      type.toUpperCase(),
          warehouse_code:  whCode,
          customer_code:   custCode,
          sku:             String(item.productSku ?? item.sku ?? ""),
          product_name:    String(item.productName ?? item.itemName ?? "") || null,
          location,
          location_barcode: String(item.location ?? item.locationCode ?? "") || null,
          occupancy_info:  occupancyInfo || null,
          lot:             String(item.lotNo ?? item.lot ?? "") || null,
          expire_date:     String(item.expireDate ?? item.expiryDate ?? "") || null,
          qty,
          assigned_qty:    assignedQty,
          remain_qty:      remainQty,
          item_status:     String(item.status ?? item.itemStatus ?? item.itemCondition ?? "") || null,
        };
      });

      // Delete existing records for this order then re-insert
      await supabase.from("picking_records").delete().eq("order_code", orderCode);
      const { error } = await supabase.from("picking_records").insert(rows);
      if (error) throw error;
      setPickingSaved(true);
    } catch (e) {
      console.error("Save picking record:", e);
    } finally {
      setSavingPicking(false);
    }
  }

  /* ── Picking Allocation (B2B) ── */
  function toggleOrderSelect(code: string) {
    if (!code) return;
    setSelectedCodes((prev) => {
      const next = { ...prev };
      if (next[code]) delete next[code]; else next[code] = true;
      return next;
    });
  }

  function toggleAllOrders() {
    const allSelected = filtered.length > 0 && filtered.every((o) => {
      const c = String(o.shippingOrderCode ?? o.orderCode ?? o.outboundCode ?? "");
      return !!selectedCodes[c];
    });
    if (allSelected) {
      setSelectedCodes({});
    } else {
      const next: Record<string, boolean> = {};
      filtered.forEach((o) => {
        const c = String(o.shippingOrderCode ?? o.orderCode ?? o.outboundCode ?? "");
        if (c) next[c] = true;
      });
      setSelectedCodes(next);
    }
  }

  async function runPickingAllocation() {
    const codes = Object.keys(selectedCodes).filter((k) => selectedCodes[k]);
    if (codes.length === 0) return;
    setAllocModal(true);
    setAllocLoading(true);
    setAllocRows([]);
    setAllocWarnings([]);
    setAllocAddrMap({});

    const warnings: string[] = [];
    const rowMap: Record<string, AllocRow> = {};

    for (const code of codes) {
      try {
        const res  = await fetch(`/api/wms/shipping/items/${code}`, { headers });
        const json = (await res.json().catch(() => ({}))) as Record<string, unknown>;
        const data = (json?.data as Record<string, unknown>) ?? {};
        const items: Record<string, unknown>[] =
          Array.isArray(json?.assignments) ? (json.assignments as Record<string, unknown>[]) :
          Array.isArray(data?.assignments) ? (data.assignments as Record<string, unknown>[]) :
          Array.isArray(json?.list)        ? (json.list as Record<string, unknown>[]) :
          [];

        if (items.length === 0) { warnings.push(code); continue; }

        for (const item of items) {
          const locZone     = String(item.zoneNm     ?? item.zone     ?? "");
          const locAisle    = String(item.aisleNm    ?? item.aisle    ?? "");
          const locBay      = String(item.bayNm      ?? item.bay      ?? "");
          const locLevel    = String(item.levelNm    ?? item.level    ?? "");
          const locPosition = String(item.positionNm ?? item.position ?? "");
          const locParts    = [locZone, locAisle, locBay, locLevel, locPosition].filter(Boolean);
          const location    = locParts.join("-") || String(item.location ?? item.locationCode ?? "");
          const sku         = String(item.productSku ?? item.sku ?? "");
          const lot         = String(item.lotNo ?? item.lot ?? "");
          const expDate     = String(item.expireDate ?? item.expDate ?? item.expiryDate ?? item.expire_date ?? "");
          const qty         = Number(item.qty ?? 0);
          const key         = `${location}||${sku}||${lot}||${expDate}`;

          if (rowMap[key]) {
            rowMap[key].totalQty += qty;
            rowMap[key].perOrder[code] = (rowMap[key].perOrder[code] ?? 0) + qty;
          } else {
            rowMap[key] = {
              locationKey: key, location,
              locZone, locAisle, locBay, locLevel, locPosition,
              sku,
              productName: String(item.productName ?? item.itemName ?? ""),
              lot, expDate, totalQty: qty, perOrder: { [code]: qty },
            };
          }
        }
      } catch {
        warnings.push(code);
      }
    }

    const rows = Object.values(rowMap).sort(pickingSort);
    setAllocWarnings(warnings);
    setAllocRows(rows);

    // ── Fetch order detail for each code → get address ──
    const newAddrMap: Record<string, { name: string; address: string; city: string; state: string; zip: string }> = {};
    await Promise.all(codes.map(async (code) => {
      try {
        const res  = await fetch(`/api/wms/shipping/${code}`, { headers });
        const json = await res.json().catch(() => null);
        if (!json) return;
        const d = (json?.data ?? json) as Record<string, unknown>;
        newAddrMap[code] = {
          name:    String(d.consigneeName    ?? d.receiverName    ?? ""),
          address: String(d.consigneeAddress1 ?? d.deliveryAddress ?? ""),
          city:    String(d.consigneeCity    ?? ""),
          state:   String(d.consigneeState   ?? ""),
          zip:     String(d.consigneeZipCode ?? d.zipCode         ?? ""),
        };
      } catch { /* skip */ }
    }));
    setAllocAddrMap(newAddrMap);

    // ── Fetch UOM (units_per_carton) from Supabase for all SKUs ──
    const newUomMap: Record<string, number> = {};
    if (supabase && rows.length > 0) {
      const skuRecord: Record<string, boolean> = {};
      rows.forEach((r) => { if (r.sku) skuRecord[r.sku] = true; });
      const uniqueSkus = Object.keys(skuRecord);
      try {
        const { data } = await supabase
          .from("product_uom")
          .select("sku, units_per_carton")
          .in("sku", uniqueSkus);
        if (data) {
          data.forEach((r: { sku: string; units_per_carton: number | null }) => {
            if (r.units_per_carton) newUomMap[r.sku] = r.units_per_carton;
          });
        }
      } catch { /* ignore — UOM is optional */ }
    }
    setUomMap(newUomMap);
    setAllocLoading(false);
  }

  async function exportAllocExcel() {
    const { utils, writeFile } = await import("xlsx");
    const codes = Object.keys(selectedCodes).filter((k) => selectedCodes[k]);
    // Column label: "ShipNo\n(last5)" or just last5 if no shipping order no
    const colLabel = (c: string) => {
      const s = shipNoMap[c];
      return s ? `${s}\n(${c.slice(-5)})` : c.slice(-5);
    };
    const header = ["#", "Location", "SKU", "Product", "Lot", "Exp Date", ...codes.map(colLabel), "Total Qty"];
    const dataRows = allocRows.map((row, i) => [
      i + 1, row.location, row.sku, row.productName, row.lot, row.expDate,
      ...codes.map((c) => row.perOrder[c] ?? 0),
      row.totalQty,
    ]);
    const ws = utils.aoa_to_sheet([header, ...dataRows]);
    ws["!cols"] = [
      { wch: 4 }, { wch: 24 }, { wch: 20 }, { wch: 32 }, { wch: 12 }, { wch: 12 },
      ...codes.map(() => ({ wch: 10 })),
      { wch: 10 },
    ];
    const wb = utils.book_new();
    utils.book_append_sheet(wb, ws, "Picking Allocation");
    writeFile(wb, `picking_alloc_${new Date().toISOString().slice(0, 10)}.xlsx`);
  }

  function printPickingTicket(sort: "location" | "sku" = "location", mode: "combined" | "individual" = "combined", autoPrint = false) {
    const codes    = Object.keys(selectedCodes).filter((k) => selectedCodes[k]);
    const now      = new Date().toLocaleString("en-US", { dateStyle: "medium", timeStyle: "short" });
    const dateStr2 = new Date().toLocaleDateString("en-US", { year: "numeric", month: "short", day: "numeric" });
    const custName2 = customers.find((c) => c.code === customerCode)?.name ?? customerCode ?? warehouseCode;
    const sortLabel2 = sort === "sku" ? "Sorted by SKU" : "Sorted by Location";
    const bodyAttrs = autoPrint ? ` onload="setTimeout(function(){window.print()},800)"` : "";

    if (mode === "individual") {
      const pages = codes.map((code, orderIdx) => {
        const shipNo = shipNoMap[code];
        const orderRows = allocRows.filter((r) => r.perOrder[code] != null);
        const sortedRows = sort === "sku"
          ? [...orderRows].sort((a, b) => a.sku.localeCompare(b.sku) || a.lot.localeCompare(b.lot) || pickingSort(a, b))
          : [...orderRows];
        const orderQty = sortedRows.reduce((s, r) => s + (r.perOrder[code] ?? 0), 0);
        const orderCtn = sortedRows.reduce((s, r) => { const u = uomMap[r.sku] ?? 0; const q = r.perOrder[code] ?? 0; return s + (u > 0 ? Math.ceil(q / u) : 0); }, 0);
        const skuSet = new Set(sortedRows.map((r) => r.sku));
        const qrUrl2 = `https://api.qrserver.com/v1/create-qr-code/?size=80x80&margin=2&color=000000&bgcolor=ffffff&data=${encodeURIComponent(code)}`;

        const rows2 = sortedRows.map((row, i) => {
          const qty = row.perOrder[code] ?? 0;
          const upc = uomMap[row.sku] ?? 0;
          const cartons = upc > 0 ? Math.ceil(qty / upc) : null;
          const isShared = Object.keys(row.perOrder).length > 1;
          return `<tr style="page-break-inside:avoid">
            <td style="text-align:center;vertical-align:middle;border:1pt solid #000;padding:3pt 2pt;font-size:9pt;font-weight:bold">${i + 1}</td>
            <td style="border:1pt solid #000;padding:3pt 5pt;vertical-align:top">
              <div style="font-size:9pt;font-weight:bold;font-family:'Courier New',monospace">Location: ${row.location || "—"}${isShared ? " [SHARED]" : ""}</div>
              <div style="font-size:9pt">SKU: <span style="font-family:'Courier New',monospace;font-weight:bold">${row.sku || "—"}</span></div>
              ${row.lot     ? `<div style="font-size:9pt">Lot: <span style="font-family:'Courier New',monospace;font-weight:bold">${row.lot}</span></div>` : ""}
              ${row.expDate ? `<div style="font-size:9pt">Exp: <span style="font-family:'Courier New',monospace;font-weight:bold">${row.expDate}</span></div>` : ""}
              ${row.productName ? `<div style="font-size:9pt">Product: ${row.productName}</div>` : ""}
            </td>
            <td style="text-align:right;vertical-align:middle;border:1pt solid #000;padding:3pt 5pt;white-space:nowrap">
              <div style="font-size:9pt;font-weight:bold">${qty.toLocaleString()} EA</div>
              ${cartons != null ? `<div style="font-size:9pt;font-weight:bold">${cartons} CTN</div><div style="font-size:9pt">${upc} ea/ctn</div>` : ""}
            </td>
          </tr>`;
        }).join("");

        const addr2 = allocAddrMap[code] ?? addrMap[code];
        const addrHtml2 = addr2 && (addr2.name || addr2.address) ? (() => {
          const cl = [addr2.city, addr2.state, addr2.zip].filter(Boolean).join(", ");
          return `<div style="margin-top:5pt;font-size:9pt;font-weight:bold;font-family:Arial,sans-serif">Ship To:</div>
            <div style="margin-top:2pt;padding:3pt 5pt;border-left:3pt solid #000;background:#f0f0f0">
              ${addr2.name ? `<div style="font-size:9pt;font-weight:bold;font-family:Arial,sans-serif">${addr2.name}</div>` : ""}
              ${addr2.address ? `<div style="font-size:9pt;font-family:Arial,sans-serif">${addr2.address}</div>` : ""}
              ${cl ? `<div style="font-size:9pt;font-family:Arial,sans-serif">${cl}</div>` : ""}
            </div>`;
        })() : "";

        return `<div class="page-wrap">
          <div style="display:flex;justify-content:space-between;align-items:flex-start;margin-bottom:4pt;padding-bottom:4pt;border-bottom:1.5pt solid #000">
            <div style="flex:1;padding-right:6pt">
              <div style="font-size:11pt;font-weight:bold;margin-bottom:3pt">Client: ${custName2}</div>
              <div style="font-size:9pt">Order ${orderIdx + 1} / ${codes.length}</div>
              <div style="font-size:9pt">Order No.: <span style="font-family:'Courier New',monospace;font-weight:bold">${code}</span></div>
              ${shipNo ? `<div style="font-size:9pt">Ship: <span style="font-family:'Courier New',monospace;font-weight:bold">${shipNo}</span></div>` : ""}
              <div style="font-size:9pt">Total SKU: <b>${skuSet.size}</b></div>
              <div style="font-size:9pt">Total Qty: <b>${orderQty.toLocaleString()}${orderCtn > 0 ? ` / ${orderCtn} CTN` : ""}</b></div>
              <div style="font-size:8pt;color:#555;margin-top:2pt">&#128196; ${sortLabel2}</div>
              ${addrHtml2}
            </div>
            <div style="display:flex;flex-direction:column;align-items:flex-end;gap:3pt;flex-shrink:0">
              <img src="${qrUrl2}" width="80" height="80" style="border:1pt solid #000" onerror="this.style.display='none'"/>
              <div style="font-size:9pt;font-weight:bold;text-align:right">${sortedRows.length} lines</div>
            </div>
          </div>
          <table style="width:100%;border-collapse:collapse;margin-top:3pt">
            <thead><tr style="background:#e8e8e8">
              <th style="border:1pt solid #000;padding:3pt 2pt;font-size:9pt;text-align:center;width:20pt">No.</th>
              <th style="border:1pt solid #000;padding:3pt 5pt;font-size:9pt;text-align:left">Item</th>
              <th style="border:1pt solid #000;padding:3pt 5pt;font-size:9pt;text-align:right;width:52pt">Qty</th>
            </tr></thead>
            <tbody>${rows2}</tbody>
            <tfoot><tr style="background:#e8e8e8">
              <td colspan="2" style="border:1pt solid #000;padding:3pt 5pt;font-size:9pt;font-weight:bold;text-align:right">TOTAL</td>
              <td style="border:1pt solid #000;padding:3pt 5pt;text-align:right">
                <div style="font-size:9pt;font-weight:bold">${orderQty.toLocaleString()} EA</div>
                ${orderCtn > 0 ? `<div style="font-size:9pt;font-weight:bold">${orderCtn} CTN</div>` : ""}
              </td>
            </tr></tfoot>
          </table>
          <div style="display:grid;grid-template-columns:1fr 1fr 1fr;gap:8pt;margin-top:7pt">
            <div><div style="border-top:1pt solid #000;margin-bottom:2pt"></div><div style="font-size:9pt">Picker</div></div>
            <div><div style="border-top:1pt solid #000;margin-bottom:2pt"></div><div style="font-size:9pt">Checked</div></div>
            <div><div style="border-top:1pt solid #000;margin-bottom:2pt"></div><div style="font-size:9pt">Date/Time</div></div>
          </div>
          <div style="margin-top:4pt;font-size:9pt;text-align:right">Generated: ${now}</div>
        </div>`;
      }).join("\n");

      const htmlInd = `<!DOCTYPE html>
<html lang="en"><head><meta charset="UTF-8">
<title>Picking Tickets (Individual) · ${dateStr2}</title>
<style>
  *{box-sizing:border-box;margin:0;padding:0}
  body{font-family:Arial,Helvetica,sans-serif;font-size:9pt;color:#000;background:#fff;-webkit-print-color-adjust:exact;print-color-adjust:exact}
  @page{size:4in 6in;margin:4mm 5mm}
  .page-wrap{page-break-after:always}
  .page-wrap:last-child{page-break-after:auto}
  @media screen{
    .print-bar{background:#1e293b;padding:8px 16px;display:flex;align-items:center;gap:10px;position:sticky;top:0;z-index:99}
    .print-btn{background:#333;color:#fff;border:none;padding:6px 18px;border-radius:5px;font-size:12px;font-weight:bold;cursor:pointer}
    .print-btn:hover{background:#000}
    .hint{color:#94a3b8;font-size:10px}
    .page-wrap{width:4in;margin:20px auto 40px;background:#fff;padding:4mm 5mm;box-shadow:0 2px 16px rgba(0,0,0,.2);border-radius:4px}
  }
  @media print{
    .print-bar{display:none!important}
    .page-wrap{width:100%;margin:0;padding:0}
  }
</style></head>
<body${bodyAttrs}>
<div class="print-bar">
  <button class="print-btn" onclick="window.print()">Print Individual Tickets (4×6)</button>
  <span class="hint">${codes.length} orders · Paper: 4×6 in · Margins: None · Scale: 100%</span>
</div>
${pages}
</body></html>`;
      const winInd = window.open("", "_blank", "width=500,height=860");
      if (winInd) { winInd.document.write(htmlInd); winInd.document.close(); }
      return;
    }

    const total    = allocRows.reduce((s, r) => s + r.totalQty, 0);
    const totalCtn = allocRows.reduce((s, r) => { const u = uomMap[r.sku] ?? 0; return s + (u > 0 ? Math.ceil(r.totalQty / u) : 0); }, 0);
    const dateStr  = new Date().toLocaleDateString("en-US", { year: "numeric", month: "short", day: "numeric" });

    const custName = customers.find((c) => c.code === customerCode)?.name ?? customerCode ?? warehouseCode;

    const qrData = encodeURIComponent(codes.slice(0, 4).join("\n"));
    const qrUrl  = `https://api.qrserver.com/v1/create-qr-code/?size=80x80&margin=2&color=000000&bgcolor=ffffff&data=${qrData}`;

    const skuSet: Record<string, boolean> = {};
    allocRows.forEach((r) => { if (r.sku) skuSet[r.sku] = true; });
    const totalSku = Object.keys(skuSet).length;

    // ── Sort rows by chosen mode ──────────────────────────────────────────────
    const sortedRows = sort === "sku"
      ? [...allocRows].sort((a, b) =>
          a.sku.localeCompare(b.sku) ||
          a.lot.localeCompare(b.lot) ||
          pickingSort(a, b)          // tie-break: location order within same SKU+lot
        )
      : [...allocRows]; // location order (already sorted by pickingSort when built)

    const sortLabel = sort === "sku" ? "Sorted by SKU" : "Sorted by Location";

    // ── Table rows ────────────────────────────────────────────────────────────
    // Single font size 9pt, bold only for location + qty numbers
    const rows = sortedRows.map((row, i) => {
      const isShared = Object.keys(row.perOrder).length > 1;
      const upc      = uomMap[row.sku] ?? 0;
      const cartons  = upc > 0 ? Math.ceil(row.totalQty / upc) : null;

      const orderLines = isShared
        ? codes
            .filter((c) => row.perOrder[c] != null)
            .map((c) => {
              const qty = row.perOrder[c]!;
              const ctn = upc > 0 ? Math.ceil(qty / upc) : null;
              return `<div style="font-size:8pt;margin-top:1pt;font-family:'Courier New',monospace">&nbsp;&nbsp;▸ ${shipNoMap[c] || c}: <b>${qty.toLocaleString()} EA${ctn != null ? ` / ${ctn} CTN` : ""}</b></div>`;
            }).join("")
        : "";

      return `<tr style="page-break-inside:avoid">
        <td style="text-align:center;vertical-align:middle;border:1pt solid #000;padding:3pt 2pt;font-size:9pt;font-weight:bold">${i + 1}</td>
        <td style="border:1pt solid #000;padding:3pt 5pt;vertical-align:top">
          <div style="font-size:9pt;font-weight:bold;font-family:'Courier New',monospace">Location: ${row.location || "—"}${isShared ? " [MERGED]" : ""}</div>
          <div style="font-size:9pt">SKU: <span style="font-family:'Courier New',monospace;font-weight:bold">${row.sku || "—"}</span></div>
          ${row.lot     ? `<div style="font-size:9pt">Lot: <span style="font-family:'Courier New',monospace;font-weight:bold">${row.lot}</span></div>` : ""}
          ${row.expDate ? `<div style="font-size:9pt">Exp: <span style="font-family:'Courier New',monospace;font-weight:bold">${row.expDate}</span></div>` : ""}
          ${row.productName ? `<div style="font-size:9pt">Product: ${row.productName}</div>` : ""}
          ${orderLines}
        </td>
        <td style="text-align:right;vertical-align:middle;border:1pt solid #000;padding:3pt 5pt;white-space:nowrap">
          <div style="font-size:9pt;font-weight:bold">${row.totalQty.toLocaleString()} EA</div>
          ${cartons != null ? `<div style="font-size:9pt;font-weight:bold">${cartons} CTN</div><div style="font-size:9pt">${upc} ea/ctn</div>` : ""}
        </td>
      </tr>`;
    }).join("");

    // Address block — one per order (name + address + city/state/zip)
    const addrLines = codes.map((c) => {
      const a = allocAddrMap[c] ?? addrMap[c];
      if (!a || (!a.name && !a.address)) return "";
      const cityLine = [a.city, a.state, a.zip].filter(Boolean).join(", ");
      return `<div style="margin-top:2pt;padding:3pt 5pt;border-left:3pt solid #000;background:#f0f0f0">
        ${a.name ? `<div style="font-size:9pt;font-weight:bold;font-family:Arial,sans-serif">${a.name}</div>` : ""}
        ${a.address ? `<div style="font-size:9pt;font-family:Arial,sans-serif">${a.address}</div>` : ""}
        ${cityLine ? `<div style="font-size:9pt;font-family:Arial,sans-serif">${cityLine}</div>` : ""}
      </div>`;
    }).filter(Boolean).join("");

    // All order codes, one per line (with Shipping Order No if available)
    const orderNoLines = codes.map((c) => {
      const shipNo = shipNoMap[c];
      return `<div style="margin-bottom:1pt">
        <div style="font-size:9pt;font-family:'Courier New',monospace;font-weight:bold">${c}</div>
        ${shipNo ? `<div style="font-size:9pt;font-family:'Courier New',monospace;font-weight:bold">Ship: ${shipNo}</div>` : ""}
      </div>`;
    }).join("");

    const html = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<title>Picking Ticket · ${dateStr}</title>
<style>
  *{box-sizing:border-box;margin:0;padding:0}
  body{font-family:Arial,Helvetica,sans-serif;font-size:9pt;color:#000;background:#fff;-webkit-print-color-adjust:exact;print-color-adjust:exact}

  @page{size:4in 6in;margin:4mm 5mm}

  @media screen{
    .print-bar{background:#1e293b;padding:8px 16px;display:flex;align-items:center;gap:10px;position:sticky;top:0;z-index:99}
    .print-btn{background:#333;color:#fff;border:none;padding:6px 18px;border-radius:5px;font-size:12px;font-weight:bold;cursor:pointer}
    .print-btn:hover{background:#000}
    .hint{color:#94a3b8;font-size:10px}
    .page-wrap{width:4in;margin:20px auto 40px;background:#fff;padding:4mm 5mm;box-shadow:0 2px 16px rgba(0,0,0,.2);border-radius:4px}
  }
  @media print{
    .print-bar{display:none!important}
    .page-wrap{width:100%;margin:0;padding:0}
  }
</style>
</head>
<body${bodyAttrs}>

<div class="print-bar">
  <button class="print-btn" onclick="window.print()">Print (4×6 Zebra)</button>
  <span class="hint">Paper: 4×6 in · Margins: None · Scale: 100%</span>
</div>

<div class="page-wrap">

  <!-- ── Header ── -->
  <div style="display:flex;justify-content:space-between;align-items:flex-start;margin-bottom:4pt;padding-bottom:4pt;border-bottom:1.5pt solid #000">
    <div style="flex:1;padding-right:6pt">
      <div style="font-size:11pt;font-weight:bold;margin-bottom:3pt">Client: ${custName}</div>
      <div style="font-size:9pt">Total SKU: <b>${totalSku}</b></div>
      <div style="font-size:9pt">Total Qty: <b>${total.toLocaleString()}${totalCtn > 0 ? ` / ${totalCtn} CTN` : ""}</b></div>
      <div style="font-size:8pt;color:#555;margin-top:2pt">&#128196; ${sortLabel}</div>
      <div style="font-size:9pt;margin-top:3pt">Order No.:</div>
      ${orderNoLines}
      ${addrLines ? `<div style="margin-top:5pt;font-size:9pt;font-weight:bold;font-family:Arial,sans-serif">Ship To:</div>${addrLines}` : ""}
    </div>
    <div style="display:flex;flex-direction:column;align-items:flex-end;gap:3pt;flex-shrink:0">
      <img src="${qrUrl}" width="80" height="80" style="border:1pt solid #000" onerror="this.style.display='none'"/>
      <div style="font-size:9pt;font-weight:bold;text-align:right">${allocRows.length}/${allocRows.length}</div>
    </div>
  </div>

  <!-- ── Pick Table ── -->
  <table style="width:100%;border-collapse:collapse;margin-top:3pt">
    <thead>
      <tr style="background:#e8e8e8">
        <th style="border:1pt solid #000;padding:3pt 2pt;font-size:9pt;text-align:center;width:20pt">No.</th>
        <th style="border:1pt solid #000;padding:3pt 5pt;font-size:9pt;text-align:left">Item</th>
        <th style="border:1pt solid #000;padding:3pt 5pt;font-size:9pt;text-align:right;width:52pt">Qty</th>
      </tr>
    </thead>
    <tbody>
      ${rows}
    </tbody>
    <tfoot>
      <tr style="background:#e8e8e8">
        <td colspan="2" style="border:1pt solid #000;padding:3pt 5pt;font-size:9pt;font-weight:bold;text-align:right">TOTAL</td>
        <td style="border:1pt solid #000;padding:3pt 5pt;text-align:right">
          <div style="font-size:9pt;font-weight:bold">${total.toLocaleString()} EA</div>
          ${totalCtn > 0 ? `<div style="font-size:9pt;font-weight:bold">${totalCtn} CTN</div>` : ""}
        </td>
      </tr>
    </tfoot>
  </table>

  <!-- ── Sign area ── -->
  <div style="display:grid;grid-template-columns:1fr 1fr 1fr;gap:8pt;margin-top:7pt">
    <div><div style="border-top:1pt solid #000;margin-bottom:2pt"></div><div style="font-size:9pt">Picker</div></div>
    <div><div style="border-top:1pt solid #000;margin-bottom:2pt"></div><div style="font-size:9pt">Checked</div></div>
    <div><div style="border-top:1pt solid #000;margin-bottom:2pt"></div><div style="font-size:9pt">Date/Time</div></div>
  </div>

  <!-- ── Footer ── -->
  <div style="margin-top:4pt;font-size:9pt;text-align:right">Generated: ${now}</div>

</div>
</body>
</html>`;

    const win = window.open("", "_blank", "width=500,height=860");
    if (win) { win.document.write(html); win.document.close(); }
  }

  // ── Picking Labels — one 4×6 label per pick location ──────────────────────
  function printPickingLabels() {
    const codes    = Object.keys(selectedCodes).filter((k) => selectedCodes[k]);
    const custName = customers.find((c) => c.code === customerCode)?.name ?? customerCode ?? warehouseCode;
    const dateStr  = new Date().toLocaleDateString("en-US", { year: "numeric", month: "short", day: "numeric" });
    const now      = new Date().toLocaleString("en-US", { dateStyle: "medium", timeStyle: "short" });

    const labels = allocRows.map((row, i) => {
      const upc     = uomMap[row.sku] ?? 0;
      const cartons = upc > 0 ? Math.ceil(row.totalQty / upc) : null;
      const isShared = Object.keys(row.perOrder).length > 1;

      // QR: location + SKU + lot + exp
      const qrData = encodeURIComponent(`${row.location}\n${row.sku}${row.lot ? "\nLOT:" + row.lot : ""}${row.expDate ? "\nEXP:" + row.expDate : ""}`);
      const qrUrl  = `https://api.qrserver.com/v1/create-qr-code/?size=72x72&margin=2&color=000000&bgcolor=ffffff&data=${qrData}`;

      // Per-order breakdown rows (merged locations)
      const breakdownRows = isShared
        ? codes.filter((c) => row.perOrder[c] != null).map((c) => {
            const oIdx = codes.indexOf(c);
            const qty  = row.perOrder[c]!;
            const ctn  = upc > 0 ? Math.ceil(qty / upc) : null;
            return `<tr>
              <td style="border:1pt solid #000;padding:2pt 4pt;font-size:9pt">#${oIdx + 1} ${shipNoMap[c] || c}</td>
              <td style="border:1pt solid #000;padding:2pt 4pt;font-size:9pt;text-align:right;font-weight:bold">${qty.toLocaleString()} EA${ctn != null ? ` / ${ctn} CTN` : ""}</td>
            </tr>`;
          }).join("")
        : "";

      const orderNoLines = codes.map((c, idx) => {
        const shipNo = shipNoMap[c];
        return `<div style="margin-bottom:1pt">
          <div style="font-size:9pt;font-family:'Courier New',monospace;font-weight:bold">#${idx+1} ${c}</div>
          ${shipNo ? `<div style="font-size:9pt;font-family:'Courier New',monospace;font-weight:bold">Ship: ${shipNo}</div>` : ""}
        </div>`;
      }).join("");

      return `<div class="label-page">

  <!-- Header -->
  <div style="display:flex;justify-content:space-between;align-items:flex-start;margin-bottom:4pt;padding-bottom:4pt;border-bottom:1.5pt solid #000">
    <div style="flex:1;padding-right:6pt">
      <div style="font-size:11pt;font-weight:bold;margin-bottom:2pt">Client: ${custName}</div>
      <div style="font-size:9pt">Label: <b>${i + 1} / ${allocRows.length}</b></div>
      <div style="font-size:9pt;margin-top:2pt">Order No.:</div>
      ${orderNoLines}
    </div>
    <div style="display:flex;flex-direction:column;align-items:flex-end;gap:3pt;flex-shrink:0">
      <img src="${qrUrl}" width="72" height="72" style="border:1pt solid #000" onerror="this.style.display='none'"/>
    </div>
  </div>

  <!-- Main info table -->
  <table style="width:100%;border-collapse:collapse;margin-top:3pt">
    <tbody>
      <tr style="background:#e8e8e8">
        <td colspan="2" style="border:1pt solid #000;padding:3pt 5pt;font-size:9pt;font-weight:bold;text-align:center;text-transform:uppercase">Location</td>
      </tr>
      <tr>
        <td colspan="2" style="border:1pt solid #000;padding:5pt;text-align:center">
          <div style="font-size:18pt;font-weight:bold;font-family:'Courier New',monospace">${row.location || "—"}${isShared ? " [MERGED]" : ""}</div>
        </td>
      </tr>
      <tr style="background:#e8e8e8">
        <td style="border:1pt solid #000;padding:3pt 5pt;font-size:9pt;font-weight:bold;width:50%">SKU</td>
        <td style="border:1pt solid #000;padding:3pt 5pt;font-size:9pt;font-weight:bold;width:50%">Product</td>
      </tr>
      <tr>
        <td style="border:1pt solid #000;padding:3pt 5pt;vertical-align:top">
          <div style="font-size:10pt;font-weight:bold;font-family:'Courier New',monospace">${row.sku || "—"}</div>
        </td>
        <td style="border:1pt solid #000;padding:3pt 5pt;vertical-align:top">
          <div style="font-size:9pt">${row.productName || "—"}</div>
        </td>
      </tr>
      <tr style="background:#e8e8e8">
        <td style="border:1pt solid #000;padding:3pt 5pt;font-size:9pt;font-weight:bold">LOT</td>
        <td style="border:1pt solid #000;padding:3pt 5pt;font-size:9pt;font-weight:bold">EXP DATE</td>
      </tr>
      <tr>
        <td style="border:1pt solid #000;padding:3pt 5pt">
          <div style="font-size:10pt;font-weight:bold;font-family:'Courier New',monospace">${row.lot || "—"}</div>
        </td>
        <td style="border:1pt solid #000;padding:3pt 5pt">
          <div style="font-size:10pt;font-weight:bold;font-family:'Courier New',monospace">${row.expDate || "—"}</div>
        </td>
      </tr>
      <tr style="background:#e8e8e8">
        <td colspan="2" style="border:1pt solid #000;padding:3pt 5pt;font-size:9pt;font-weight:bold;text-align:center;text-transform:uppercase">Pick Qty</td>
      </tr>
      <tr>
        <td colspan="2" style="border:1pt solid #000;padding:4pt 5pt;text-align:center">
          <div style="font-size:16pt;font-weight:bold">${row.totalQty.toLocaleString()} EA${cartons != null ? `  /  ${cartons} CTN` : ""}</div>
          ${upc > 0 ? `<div style="font-size:9pt">${upc} ea/ctn</div>` : ""}
        </td>
      </tr>
      ${isShared ? `
      <tr style="background:#e8e8e8">
        <td colspan="2" style="border:1pt solid #000;padding:3pt 5pt;font-size:9pt;font-weight:bold">Order Breakdown</td>
      </tr>
      ${breakdownRows}` : ""}
    </tbody>
  </table>

  <!-- Sign area -->
  <div style="display:grid;grid-template-columns:1fr 1fr;gap:8pt;margin-top:7pt">
    <div><div style="border-top:1pt solid #000;margin-bottom:2pt"></div><div style="font-size:9pt">Picker</div></div>
    <div><div style="border-top:1pt solid #000;margin-bottom:2pt"></div><div style="font-size:9pt">Checked</div></div>
  </div>

  <div style="margin-top:4pt;font-size:9pt;text-align:right">Generated: ${now}</div>

</div>`;
    }).join("\n");

    const html = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<title>Picking Labels · ${dateStr}</title>
<style>
  *{box-sizing:border-box;margin:0;padding:0}
  body{font-family:Arial,Helvetica,sans-serif;font-size:9pt;color:#000;background:#fff;-webkit-print-color-adjust:exact;print-color-adjust:exact}

  @page{size:4in 6in;margin:4mm 5mm}

  .label-page{width:100%;page-break-after:always}
  .label-page:last-child{page-break-after:auto}

  @media screen{
    .print-bar{background:#1e293b;padding:8px 16px;display:flex;align-items:center;gap:10px;position:sticky;top:0;z-index:99}
    .print-btn{background:#333;color:#fff;border:none;padding:6px 18px;border-radius:5px;font-size:12px;font-weight:bold;cursor:pointer}
    .print-btn:hover{background:#000}
    .hint{color:#94a3b8;font-size:10px}
    .label-page{width:4in;margin:20px auto 40px;background:#fff;padding:4mm 5mm;box-shadow:0 2px 16px rgba(0,0,0,.2);border-radius:4px}
  }
  @media print{
    .print-bar{display:none!important}
    .label-page{width:100%;margin:0;padding:0;box-shadow:none;border-radius:0}
  }
</style>
</head>
<body>
<div class="print-bar">
  <button class="print-btn" onclick="window.print()">Print Labels (4×6 Zebra)</button>
  <span class="hint">${allocRows.length} labels · Paper: 4×6 in · Margins: None · Scale: 100%</span>
</div>
${labels}
</body>
</html>`;

    const win = window.open("", "_blank", "width=500,height=860");
    if (win) { win.document.write(html); win.document.close(); }
  }

  // ── Zebra — send picking ticket (one label per pick line) ─────────────────
  async function zebraPickingTicket() {
    if (allocRows.length === 0) return;
    setZebraPickStatus("printing");
    setZebraPickError("");
    try {
      let printer = zebraPickPrinter.current;
      if (!printer) {
        const list = await zebraDiscoverPrinters();
        if (list.length === 0) throw new Error("No Zebra printers found. Is Browser Print running?");
        printer = list[0];
        zebraPickPrinter.current = printer;
      }

      const custName = customers.find((c) => c.code === customerCode)?.name ?? customerCode ?? warehouseCode;
      const dateStr  = new Date().toLocaleDateString("en-US", { year: "numeric", month: "short", day: "numeric" });
      const codes    = Object.keys(selectedCodes).filter((k) => selectedCodes[k]);

      for (let i = 0; i < allocRows.length; i++) {
        const row   = allocRows[i];
        const upc   = uomMap[row.sku] ?? 0;
        const cartons = upc > 0 ? Math.ceil(row.totalQty / upc) : null;
        const breakdown = codes
          .filter((c) => row.perOrder[c] != null)
          .map((c) => {
            const qty = row.perOrder[c]!;
            return { orderNo: shipNoMap[c] || c, qty, cartons: upc > 0 ? Math.ceil(qty / upc) : null };
          });

        const zpl = generatePickLineZPL({
          labelIdx: i + 1,
          totalLabels: allocRows.length,
          customerName: custName,
          warehouseCode,
          dateStr,
          location: row.location,
          sku: row.sku,
          productName: row.productName,
          lot: row.lot,
          expDate: row.expDate,
          totalQty: row.totalQty,
          cartons,
          unitsPerCarton: upc,
          orderBreakdown: breakdown,
        });

        await zebraSend(printer, zpl);
        if (i < allocRows.length - 1) await new Promise<void>((r) => setTimeout(r, 200));
      }

      setZebraPickStatus("done");
      setTimeout(() => setZebraPickStatus(""), 4000);
    } catch (e) {
      const msg = e instanceof Error ? e.message : "Print failed";
      setZebraPickStatus("error");
      setZebraPickError(msg);
    }
  }

  /* ── Zebra — send order summary ticket (SKU totals per order) ─────────────── */
  async function zebraOrderSummary() {
    setZebraPickStatus("printing");
    setZebraPickError("");
    try {
      let printer = zebraPickPrinter.current;
      if (!printer) {
        const list = await zebraDiscoverPrinters();
        if (list.length === 0) throw new Error("No Zebra printers found. Is Browser Print running?");
        printer = list[0];
        zebraPickPrinter.current = printer;
      }

      const codes = Object.keys(selectedCodes).filter((k) => selectedCodes[k]);
      const dateStr = new Date().toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" });
      const custName = customers.find((c) => c.code === customerCode)?.name ?? customerCode ?? warehouseCode;

      for (let i = 0; i < codes.length; i++) {
        const code = codes[i];
        // Group allocRows by SKU for this order
        const skuMap = new Map<string, { productName: string; totalQty: number }>();
        allocRows
          .filter((r) => r.perOrder[code] != null)
          .forEach((r) => {
            const qty = r.perOrder[code] ?? 0;
            const prev = skuMap.get(r.sku);
            if (prev) { prev.totalQty += qty; }
            else skuMap.set(r.sku, { productName: r.productName || "", totalQty: qty });
          });

        const skus = Array.from(skuMap.entries())
          .sort(([a], [b]) => a.localeCompare(b))
          .map(([sku, { productName, totalQty }]) => {
            const upc = uomMap[sku] ?? 0;
            const cartons = upc > 0 ? Math.ceil(totalQty / upc) : null;
            return { sku, productName, totalQty, cartons, unitsPerCarton: upc };
          });

        const totalQty = skus.reduce((s, r) => s + r.totalQty, 0);
        const totalCartons = skus.reduce((s, r) => s + (r.cartons ?? 0), 0);

        const zpl = generateB2BSummaryZPL({
          labelIdx: i + 1,
          totalLabels: codes.length,
          orderCode: code,
          orderNo: shipNoMap[code] ?? code,
          customerName: custName,
          warehouseCode,
          dateStr,
          skus,
          totalQty,
          totalCartons,
        });

        await zebraSend(printer, zpl);
      }

      setZebraPickStatus("done");
      setTimeout(() => setZebraPickStatus(""), 4000);
    } catch (e) {
      const msg = e instanceof Error ? e.message : "Print failed";
      setZebraPickStatus("error");
      setZebraPickError(msg);
    }
  }

  /* ── FBA Label Auto-fill ── */
  async function countPdfPages(file: File): Promise<number> {
    const ab = await file.arrayBuffer();
    const bytes = new Uint8Array(ab);
    const CHUNK = 200000;
    const dec = (start: number, end: number) => {
      let s = "";
      for (let i = start; i < end; i++) s += String.fromCharCode(bytes[i]);
      return s;
    };
    // Scan start + end of file (PDF catalog/xref is at the end)
    const head = dec(0, Math.min(bytes.length, CHUNK));
    const tail = bytes.length > CHUNK ? dec(Math.max(0, bytes.length - CHUNK), bytes.length) : "";
    const text = head + tail;

    // Method 1: count individual /Type /Page entries (most reliable)
    const pageTypeMatches = text.match(/\/Type\s*\/Page[\s/<[]/g);
    if (pageTypeMatches && pageTypeMatches.length > 0) return pageTypeMatches.length;

    // Method 2: highest /Count value (root Pages node)
    const hits: number[] = [];
    const re = /\/Count\s+(\d+)/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(text)) !== null) {
      const n = parseInt(m[1]);
      if (n > 0) hits.push(n);
    }
    return hits.length ? Math.max(...hits) : 1;
  }

  async function handleFbaFillFiles(e: React.ChangeEvent<HTMLInputElement>) {
    const files = Array.from(e.target.files ?? []);
    e.target.value = "";
    if (!files.length) return;
    const entries: FbaEntry[] = await Promise.all(
      files.map(async (f) => {
        // Strip extension (.pdf/.PDF) first, then take the part before any "-"
        const nameNoExt = f.name.replace(/\.[^.]+$/, "");
        const fbaId = nameNoExt.split("-")[0].toUpperCase();
        const pages = await countPdfPages(f);
        const matched = orders.find((o) => {
          const no   = String(o.shippingOrderNo  ?? "").trim().toUpperCase();
          const code = String(o.shippingOrderCode ?? o.orderCode ?? o.outboundCode ?? "").trim().toUpperCase();
          return no === fbaId || code === fbaId;
        });
        const orderCode = matched ? String(matched.shippingOrderCode ?? matched.orderCode ?? "") : null;
        return { fbaId, pages, orderCode, order: matched ?? null };
      })
    );
    const sorted = entries.sort((a, b) => a.fbaId.localeCompare(b.fbaId));
    setFbaFillEntries(sorted);
    // Initialize pallet map: 1 per entry
    const palletInit: Record<string, number> = {};
    sorted.forEach((e) => { palletInit[e.fbaId] = 1; });
    setFbaLtlPallets(palletInit);
    setFbaFillLog([]);
    setFbaFillModal(true);
  }

  async function runFbaFill() {
    setFbaFillRunning(true);
    const matched = fbaFillEntries.filter((e) => e.orderCode);
    const log: string[] = [];
    for (const entry of matched) {
      log.push(`${entry.fbaId} → fetching detail…`);
      setFbaFillLog([...log]);

      // Fetch detail — merge with list-row data (same as openDetail)
      let fetched: Record<string, unknown> | null = null;
      for (const ep of [
        `/api/wms/shipping/${entry.orderCode}`,
        `/api/wms/shipping/${type}/${entry.orderCode}`,
        `/api/wms/shipping/detail/${entry.orderCode}`,
      ]) {
        try {
          const r = await fetch(ep, { headers });
          if (!r.ok) continue;
          const j = await r.json();
          const d = (j?.data ?? j) as Record<string, unknown>;
          // Must have at least one order-code field (same validation as openDetail)
          if (!d || typeof d !== "object" || Array.isArray(d)) continue;
          if (!(d.shippingOrderCode ?? d.orderCode ?? d.outboundCode)) continue;
          fetched = d;
          break;
        } catch { continue; }
      }

      // Merge list-row + detail (list-row is the base, detail overrides)
      const baseOrder = entry.order ? { ...(entry.order as Record<string, unknown>) } : {};
      const mergedDetail: Record<string, unknown> = fetched
        ? { ...baseOrder, ...fetched }
        : baseOrder;

      if (!fetched && !entry.order) {
        log[log.length - 1] = `${entry.fbaId} → ❌ Could not fetch detail`;
        setFbaFillLog([...log]);
        continue;
      }

      log[log.length - 1] = `${entry.fbaId} → saving…`;
      setFbaFillLog([...log]);

      let taskText: string;
      if (fbaFillType === "ltl") {
        const labels = entry.pages + 4;
        const pickCarton = entry.pages;
        const pallets = fbaLtlPallets[entry.fbaId] ?? 1;
        taskText = `Labels×${labels}, Pick Carton×${pickCarton}, Out per pallet×${pallets}, Palletizing and wrapping×${pallets}`;
      } else {
        const labels = entry.pages;
        const pickPack = Math.floor(labels / 2);
        taskText = `Labels×${labels}, Picking per Carton×${pickPack}, Packing per Carton×${pickPack}`;
      }

      const existing = String(mergedDetail.comment ?? "").trim();
      const newComment = existing ? `${existing} | ${taskText}` : taskText;

      // Only send primitive fields (WMS API rejects nested objects)
      const payload = Object.fromEntries(
        Object.entries({ ...mergedDetail, comment: newComment })
          .filter(([, v]) => v === null || typeof v === "string" || typeof v === "number" || typeof v === "boolean")
      );

      try {
        const r = await fetch("/api/wms/shipping/save", { method: "POST", headers, body: JSON.stringify(payload) });
        const j = await r.json().catch(() => null) as Record<string, unknown> | null;
        if (r.ok && j?.isSuccess !== false) {
          log[log.length - 1] = `${entry.fbaId} → ✅ ${taskText}`;
        } else {
          log[log.length - 1] = `${entry.fbaId} → ❌ ${j?.message ?? `HTTP ${r.status}`}`;
        }
      } catch {
        log[log.length - 1] = `${entry.fbaId} → ❌ Network error`;
      }
      setFbaFillLog([...log]);
      await new Promise((r) => setTimeout(r, 300));
    }
    setFbaFillRunning(false);
  }

  function addTaskItem() {
    if (!taskType || !taskQty || Number(taskQty) <= 0) return;
    setTaskItems((prev) => {
      const existing = prev.findIndex((t) => t.type === taskType);
      if (existing >= 0) {
        // overwrite qty if same type already added
        return prev.map((t, i) => i === existing ? { ...t, qty: Number(taskQty) } : t);
      }
      return [...prev, { type: taskType, qty: Number(taskQty) }];
    });
  }

  function removeTaskItem(type: string) {
    setTaskItems((prev) => prev.filter((t) => t.type !== type));
  }

  function buildTaskText(items: TaskItem[]): string {
    return items.map((t) => `${t.type}×${t.qty}`).join(", ");
  }

  function startEdit() {
    setEditData({ ...(detail ?? selected ?? {}) });
    setEditMode(true);
    setSaveError("");
  }

  function cancelEdit() {
    setEditMode(false);
    setEditData({});
    setSaveError("");
  }

  async function saveEdit() {
    setSaving(true);
    setSaveError("");
    try {
      // Append task items to comment if any were added
      const mergedData = { ...editData };
      if (taskItems.length > 0) {
        const taskText = buildTaskText(taskItems);
        const existing = String(mergedData.comment ?? "").trim();
        mergedData.comment = existing ? `${existing} | ${taskText}` : taskText;
      }

      // API는 flat primitive 필드만 받음 — 배열/중첩 객체 제거
      const payload = Object.fromEntries(
        Object.entries(mergedData).filter(([, v]) =>
          v === null || typeof v === "string" || typeof v === "number" || typeof v === "boolean"
        )
      );
      const res = await fetch("/api/wms/shipping/save", {
        method: "POST",
        headers,
        body: JSON.stringify(payload),
      });
      const json = await res.json().catch(() => null);
      if (res.ok && json?.isSuccess !== false) {
        setDetail(mergedData);
        setEditMode(false);
        setTaskItems([]);
        setSaving(false);
        return;
      }
      setSaveError(json?.message ?? "Save failed — check the API response.");
    } catch {
      setSaveError("Save failed — network error");
    }
    setSaving(false);
  }

  /* ── Derived ── */
  const cols = useMemo(() => {
    if (orders.length === 0) return [];
    const keys     = Object.keys(orders[0]);
    const priority = Object.keys(COL_LABELS);
    const raw = [...priority.filter((k) => keys.includes(k)), ...keys.filter((k) => !priority.includes(k))].slice(0, 10);
    // De-duplicate aliased columns: if both status+orderStatus or qty+totalQty appear, keep only the first
    const seen = new Set<string>();
    return raw.filter((k) => {
      const group = COL_LABELS[k] ?? k;  // group by display label
      if (seen.has(group)) return false;
      seen.add(group);
      return true;
    });
  }, [orders]);

  const colOptions = useMemo(() => {
    const map: Record<string, string[]> = {};
    for (const c of cols) {
      const vals = Array.from(new Set(orders.map((o) => String(o[c] ?? "")).filter(Boolean))).sort();
      if (vals.length > 1 && vals.length <= 100) map[c] = vals;
    }
    return map;
  }, [orders, cols]);

  const filtered = useMemo(() => {
    setTablePage(1);
    let list = orders;
    if (customerCode && customerCode !== "ALL") list = list.filter((o) => String(o.customerCode ?? "") === customerCode);
    for (const [col, val] of Object.entries(colFilters)) { if (val) list = list.filter((o) => String(o[col] ?? "") === val); }
    const q = search.trim().toLowerCase();
    if (q) list = list.filter((o) => Object.values(o).some((v) => String(v).toLowerCase().includes(q)));
    return list;
  }, [orders, customerCode, colFilters, search]);

  const totalPages  = Math.max(1, Math.ceil(filtered.length / tablePageSize));
  const pageOrders  = filtered.slice((tablePage - 1) * tablePageSize, tablePage * tablePageSize);

  const statusSummary = useMemo(() => {
    const map: Record<string, number> = {};
    for (const o of orders) { const s = String(o.status ?? o.orderStatus ?? "UNKNOWN"); map[s] = (map[s] ?? 0) + 1; }
    return Object.entries(map).sort((a, b) => b[1] - a[1]);
  }, [orders]);

  const activeFilters = Object.entries(colFilters).filter(([, v]) => v);
  function clearAllFilters() { setColFilters({}); setSearch(""); }

  async function downloadExcel() {
    const { utils, writeFile } = await import("xlsx");
    const rows = filtered.map((o) => Object.fromEntries(cols.map((c) => [COL_LABELS[c] ?? c, String(o[c] ?? "")])));
    const ws = utils.json_to_sheet(rows); const wb = utils.book_new();
    utils.book_append_sheet(wb, ws, meta.label);
    writeFile(wb, `${type}_shipping_${new Date().toISOString().slice(0, 10)}.xlsx`);
  }

  /* ── Detail modal content ── */
  const d = detail ?? selected ?? {};
  const orderCode = String(d.shippingOrderCode ?? d.orderCode ?? d.outboundCode ?? "");

  /* Case-insensitive field getter — WMS API casing is inconsistent */
  const dGet = (key: string): unknown => {
    if (d[key] !== undefined) return d[key];
    const lower = key.toLowerCase();
    for (const [k, v] of Object.entries(d)) {
      if (k.toLowerCase() === lower) return v;
    }
    return undefined;
  };

  /* edit field helper: read from editData in edit mode, d otherwise */
  const ef = (key: string) => editMode
    ? { value: editData[key] ?? dGet(key), onChange: (v: string) => setEditData((p) => ({ ...p, [key]: v })) }
    : { value: dGet(key) };
  const itemList: Order[] =
    itemsRaw.length > 0 ? itemsRaw
    : Array.isArray(d.itemList ?? d.items ?? d.shippingItemList)
      ? (d.itemList ?? d.items ?? d.shippingItemList) as Order[]
      : [];

  /* Picking table rows = assigned items (with a real location) + synthetic rows
     for unassigned remainders. When an order has no assignments yet, the WMS
     `assignments` array is empty and `itemList` falls back to the raw line
     items — those have no location and would otherwise duplicate the
     "(Unassigned)" rows below for the same SKU. */
  const hasLocation = (item: Order) =>
    Boolean(item.location ?? item.locationCode ?? item.zoneNm ?? item.zoneName ?? item.zone);

  // Build remark lookup: shipping items carry etc3 as the remark field (keyed by SKU)
  const remarkLookup = new Map<string, string>(); // key: sku or "sku|lot"
  const remarkSources = [
    ...shippingItemsRaw,
    ...(itemDetailsRaw.length > 0 ? itemDetailsRaw : []),
    ...((d.itemList ?? d.items ?? d.shippingItemList) as Order[] | undefined ?? []),
  ];
  for (const it of remarkSources) {
    const sku = String(it.productSku ?? it.sku ?? it.unitBarcode ?? "");
    const lot = String(it.lotNo ?? it.lot ?? "");
    const remark = String(it.etc3 ?? it.remark1 ?? it.remark ?? it.memo ?? "").trim();
    if (!remark) continue;
    if (lot && !remarkLookup.has(`${sku}|${lot}`)) remarkLookup.set(`${sku}|${lot}`, remark);
    if (!remarkLookup.has(sku)) remarkLookup.set(sku, remark);
  }

  const pickingRows: Order[] = [
    ...itemList.filter(hasLocation).map((it) => {
      const sku = String(it.productSku ?? it.sku ?? "");
      const lot = String(it.lotNo ?? it.lot ?? "");
      const existingRemark = String(it.etc3 ?? it.remark1 ?? it.remark ?? it.memo ?? "").trim();
      if (existingRemark) return it;
      const merged = remarkLookup.get(`${sku}|${lot}`) ?? remarkLookup.get(sku);
      return merged ? { ...it, remark1: merged } : it;
    }),
    ...shippingItemsRaw
      .filter((it) => Number(it.unassignedQty ?? 0) > 0)
      .map((it) => ({ ...it, _unassigned: true, qty: it.unassignedQty, assignedQty: 0, remainQty: it.unassignedQty })),
  ];

  /* SKU → total picking qty (for Remain calculation in Packing List) */
  const skuPickingQty = useMemo(() => {
    const map = new Map<string, { qty: number; productName: string }>();
    // pickingRows already contains itemsRaw+shippingItemsRaw — use it alone to avoid double-counting
    (pickingRows as Record<string, unknown>[]).forEach((it) => {
      const sku = String(
        it.productSku ?? it.sku ?? it.stockCode ?? it.itemCode ?? it.unitBarcode ?? ""
      );
      if (!sku) return;
      const qty = Number(it.qty ?? it.totalQty ?? it.requestQty ?? it.orderQty ?? 0);
      const name = String(it.productName ?? it.itemName ?? it.goodsName ?? it.productNm ?? "");
      const prev = map.get(sku);
      if (prev) { prev.qty += qty; }
      else map.set(sku, { qty, productName: name });
    });
    return map;
  }, [pickingRows]);

  /* Fields to skip in "extra" section */
  const SKIP_FIELDS = new Set([
    "shippingOrderCode","orderCode","outboundCode","status","orderStatus","statusName",
    "warehouseCode","warehouseName","customerCode","customerName",
    "orderDate","shippingDate","requestDate","deliveryDate",
    "totalQty","qty","trackingNo","trackingNumber",
    "receiverName","receiverPhone","deliveryAddress","zipCode",
    "itemList","items","shippingItemList","documentList",
    "shippingOrderNo","orderType",
    "totalWeight","length","width","height",
    "invoiceValue","fareValue","fareEtcValue","insuranceValue","shippingRate","shippingCost",
    "consignorName","consignorAddress1","consignorCity","consignorState",
    "consignorZip","consignorZipCode","consignorNationalCode","consignorTelLno",
    "consigneeName","consigneeAddress1","consigneeAddress2","consigneeCity","consigneeState",
    "consigneeZipCode","consigneeNationalCode","consigneeTelLno","consigneeCellNo",
    "consigneeDeliveryMessage","consigneeEtc1","consigneeEtc2",
    "comment",
  ]);

  return (
    <div className="p-8">
      {/* ── Header ── */}
      <div className="flex items-start justify-between mb-6">
        <div className="flex items-center gap-3">
          <div className={`w-10 h-10 rounded-xl ${meta.accent} flex items-center justify-center shadow-sm`}>
            <Icon className="w-5 h-5 text-white" />
          </div>
          <div>
            <h1 className="text-xl font-bold text-slate-900">{meta.label}</h1>
            <p className="text-slate-500 text-sm mt-0.5">{meta.desc}</p>
          </div>
        </div>
        <div className="flex items-center gap-2">
          {type === "b2b" && (() => {
            const selCount = Object.keys(selectedCodes).filter((k) => selectedCodes[k]).length;
            return (
              <>
                <button
                  onClick={runPickingAllocation}
                  disabled={selCount === 0}
                  className={`flex items-center gap-2 text-sm font-medium rounded-lg px-3 py-2 transition-colors ${
                    selCount > 0
                      ? "bg-blue-600 hover:bg-blue-700 text-white shadow-sm"
                      : "border border-slate-200 text-slate-400 bg-white cursor-not-allowed"
                  }`}
                >
                  <ClipboardList className="w-4 h-4" />
                  Picking Allocation
                  {selCount > 0 && (
                    <span className="bg-white/25 text-white text-xs font-bold rounded-full px-1.5 min-w-[20px] text-center">
                      {selCount}
                    </span>
                  )}
                </button>
                <input ref={fbaFillInputRef} type="file" multiple accept=".pdf" className="hidden" onChange={handleFbaFillFiles} />
                <div className="relative">
                  <div className="flex rounded-lg border border-orange-300 overflow-hidden">
                    <button
                      onClick={() => fbaFillInputRef.current?.click()}
                      className="flex items-center gap-2 text-sm font-medium px-3 py-2 text-orange-700 hover:bg-orange-50 transition-colors"
                      title="Upload FBA label PDFs"
                    >
                      FBA Label Fill
                      <span className="text-xs bg-orange-100 text-orange-600 font-bold px-1.5 py-0.5 rounded">
                        {fbaFillType === "spd" ? "SPD" : fbaFillType === "ltl" ? "LTL" : "ULTA"}
                      </span>
                    </button>
                    <button
                      onClick={() => setFbaFillDropdown((v) => !v)}
                      className="px-2 py-2 text-orange-700 hover:bg-orange-50 border-l border-orange-300 transition-colors"
                    >
                      <ChevronDown className="w-3.5 h-3.5" />
                    </button>
                  </div>
                  {fbaFillDropdown && (
                    <div className="absolute right-0 top-full mt-1 z-30 bg-white rounded-lg shadow-lg border border-slate-200 py-1 min-w-[140px]">
                      {(["spd", "ltl", "ulta"] as FbaFillType[]).map((t) => (
                        <button
                          key={t}
                          onClick={() => { setFbaFillType(t); setFbaFillDropdown(false); }}
                          className={`w-full text-left px-4 py-2 text-sm transition-colors ${fbaFillType === t ? "bg-orange-50 text-orange-700 font-semibold" : "text-slate-700 hover:bg-slate-50"}`}
                        >
                          {t === "spd" ? "FBA SPD" : t === "ltl" ? "FBA LTL" : "ULTA"}
                        </button>
                      ))}
                    </div>
                  )}
                </div>
              </>
            );
          })()}
          {type === "b2c" && (() => {
            const selCount = Object.keys(selectedCodes).filter((k) => selectedCodes[k]).length;
            return (
              <button
                onClick={runBulkAutoAssign}
                disabled={selCount === 0 || bulkAssigning}
                className={`flex items-center gap-2 text-sm font-medium rounded-lg px-3 py-2 transition-colors ${
                  selCount > 0
                    ? "bg-emerald-600 hover:bg-emerald-700 text-white shadow-sm"
                    : "border border-slate-200 text-slate-400 bg-white cursor-not-allowed"
                }`}
              >
                <PackageCheck className="w-4 h-4" />
                Bulk Assign
                {selCount > 0 && (
                  <span className="bg-white/25 text-white text-xs font-bold rounded-full px-1.5 min-w-[20px] text-center">
                    {selCount}
                  </span>
                )}
              </button>
            );
          })()}
          <button onClick={downloadExcel} disabled={filtered.length === 0}
            className="flex items-center gap-2 text-sm text-slate-600 hover:text-slate-900 border border-slate-200 rounded-lg px-3 py-2 hover:bg-slate-50 transition-colors disabled:opacity-40">
            <Download className="w-4 h-4" /> Export
          </button>
          <button onClick={() => loadOrders()} disabled={loading}
            className="flex items-center gap-2 text-sm text-slate-600 hover:text-slate-900 border border-slate-200 rounded-lg px-3 py-2 hover:bg-slate-50 transition-colors disabled:opacity-50">
            <RefreshCw className={`w-4 h-4 ${loading ? "animate-spin" : ""}`} /> Refresh
          </button>
        </div>
      </div>

      {/* ── Top filters ── */}
      <div className="flex flex-wrap gap-3 mb-4">
        <select value={warehouseCode} onChange={(e) => { setWarehouseCode(e.target.value); loadOrders(e.target.value, customerCode); }}
          className="border border-slate-200 rounded-lg px-3 py-2 text-sm bg-white focus:outline-none focus:ring-2 focus:ring-blue-500">
          {warehouses.length === 0 && <option value="">Loading...</option>}
          {warehouses.map((w) => <option key={w.id} value={w.id}>{w.name || w.id}</option>)}
        </select>
        {customers.length > 0 && (
          <select value={customerCode} onChange={(e) => { setCustomerCode(e.target.value); loadOrders(warehouseCode, e.target.value); }}
            className="border border-slate-200 rounded-lg px-3 py-2 text-sm bg-white focus:outline-none focus:ring-2 focus:ring-blue-500">
            <option value="ALL">All Customers</option>
            {customers.map((c) => <option key={c.code} value={c.code}>{c.name || c.code}</option>)}
          </select>
        )}
        <div className="relative flex-1 min-w-48">
          <Search className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-slate-400" />
          <input type="text" value={search} onChange={(e) => setSearch(e.target.value)}
            placeholder="Search order, customer, tracking..."
            className="w-full border border-slate-200 rounded-lg pl-9 pr-3 py-2 text-sm bg-white focus:outline-none focus:ring-2 focus:ring-blue-500" />
        </div>
        {(activeFilters.length > 0 || search) && (
          <button onClick={clearAllFilters}
            className="flex items-center gap-1.5 text-xs text-slate-500 hover:text-red-600 border border-slate-200 hover:border-red-200 rounded-lg px-3 py-2 hover:bg-red-50 transition-colors">
            <X className="w-3.5 h-3.5" /> Clear filters
          </button>
        )}
      </div>

      {/* ── Active filter chips ── */}
      {activeFilters.length > 0 && (
        <div className="flex flex-wrap gap-2 mb-4">
          {activeFilters.map(([col, val]) => {
            const isStatus = col.toLowerCase().includes("status");
            return (
              <span key={col} className={`inline-flex items-center gap-1.5 text-xs font-medium px-2.5 py-1 rounded-full border ${isStatus ? statusBadge(val) : "bg-blue-50 text-blue-700 border-blue-200"}`}>
                <span className="opacity-60">{COL_LABELS[col] ?? col}:</span>
                {isStatus ? statusLabel(val) : val}
                <button onClick={() => setColFilters((f) => { const n = { ...f }; delete n[col]; return n; })} className="hover:opacity-60"><X className="w-3 h-3" /></button>
              </span>
            );
          })}
        </div>
      )}

      {/* ── Status pills (clickable filter) ── */}
      {statusSummary.length > 0 && (
        <div className="flex flex-wrap gap-2 mb-5">
          {statusSummary.map(([s, c]) => {
            const statusCol = cols.find((col) => col === "status" || col === "orderStatus") ?? "status";
            const isActive  = colFilters[statusCol] === s;
            return (
              <button key={s}
                onClick={() => setColFilters((f) => ({ ...f, [statusCol]: isActive ? "" : s }))}
                className={`text-xs font-semibold px-3 py-1 rounded-full border transition-all ${statusBadge(s)} ${isActive ? "ring-2 ring-offset-1 ring-current scale-105" : "hover:scale-105 opacity-80 hover:opacity-100"}`}>
                {statusLabel(s)} <span className="opacity-60">· {c}</span>
              </button>
            );
          })}
          <span className="ml-auto text-xs text-slate-400 self-center">
            {filtered.length !== orders.length ? `${filtered.length.toLocaleString()} / ${orders.length.toLocaleString()}` : `${orders.length.toLocaleString()} total`}
          </span>
        </div>
      )}

      {error && <div className="flex items-center gap-2 bg-red-50 border border-red-200 text-red-700 rounded-xl px-4 py-3 text-sm mb-5"><AlertCircle className="w-4 h-4 flex-shrink-0" /> {error}</div>}
      {loading && (
        <div className="flex flex-col items-center justify-center py-24 gap-4 text-slate-400">
          <Loader2 className="w-10 h-10 animate-spin text-blue-500" />
          <p className="text-sm font-medium">Loading orders…</p>
        </div>
      )}
      {!loading && !error && filtered.length === 0 && (
        <div className="text-center py-20 text-slate-400">
          <Truck className="w-10 h-10 mx-auto mb-3 opacity-40" />
          <p className="font-medium">No {meta.label} orders found</p>
        </div>
      )}

      {/* ── Table ── */}
      {!loading && filtered.length > 0 && (
        <div className="bg-white rounded-xl border border-slate-200 shadow-sm overflow-hidden">
          <div className="overflow-x-auto">
            <table className="w-full text-xs">
              <thead>
                <tr className="bg-slate-50 border-b border-slate-100">
                  {(type === "b2b" || type === "b2c") && (
                    <th className="px-3 py-2.5 w-10">
                      <input
                        type="checkbox"
                        checked={filtered.length > 0 && filtered.every((o) => !!selectedCodes[String(o.shippingOrderCode ?? o.orderCode ?? o.outboundCode ?? "")])}
                        onChange={toggleAllOrders}
                        className="rounded border-slate-300 text-blue-600 focus:ring-blue-500 cursor-pointer"
                      />
                    </th>
                  )}
                  {cols.map((c) => (
                    <th key={c} className="px-4 py-2.5 text-left text-slate-500 font-semibold uppercase tracking-wide whitespace-nowrap">
                      {COL_LABELS[c] ?? c}
                    </th>
                  ))}
                  {/* Batch column */}
                  <th className="px-3 py-2.5 text-center text-slate-500 font-semibold uppercase tracking-wide whitespace-nowrap">
                    {loadingBatches ? <Loader2 className="w-3 h-3 animate-spin mx-auto text-violet-400" /> : "Batch"}
                  </th>
                  {/* Fixed: Packing/Billing Info column */}
                  <th className="px-4 py-2.5 text-center text-slate-500 font-semibold uppercase tracking-wide whitespace-nowrap">
                    Task
                  </th>
                </tr>
                <tr className="bg-slate-50 border-b border-slate-200">
                  {(type === "b2b" || type === "b2c") && <th className="px-3 py-1.5 w-10" />}
                  {cols.map((c) => {
                    const opts   = colOptions[c];
                    const active = !!colFilters[c];
                    return (
                      <th key={c} className="px-2 py-1.5">
                        {opts ? (
                          <select value={colFilters[c] ?? ""} onChange={(e) => setColFilters((f) => ({ ...f, [c]: e.target.value }))}
                            className={`w-full text-xs rounded border py-1 px-1.5 focus:outline-none focus:ring-1 focus:ring-blue-400 transition-colors ${active ? "border-blue-400 bg-blue-50 text-blue-700 font-medium" : "border-slate-200 bg-white text-slate-500"}`}>
                            <option value="">All</option>
                            {opts.map((v) => {
                              const isSt = c.toLowerCase().includes("status");
                              return <option key={v} value={v}>{isSt ? statusLabel(v) : v}</option>;
                            })}
                          </select>
                        ) : <div className="h-6" />}
                      </th>
                    );
                  })}
                  {/* filter placeholder for Batch + Packing Info */}
                  <th className="px-2 py-1.5"><div className="h-6" /></th>
                  <th className="px-2 py-1.5"><div className="h-6" /></th>
                </tr>
              </thead>
              <tbody>
                {pageOrders.map((order, idx) => {
                  // Task check: tasks are saved as "Labels×3, Picking per Piece×1" (contains ×)
                  // Only show checkmark if comment has actual task entries (not arbitrary comment text)
                  const comment = String(order.comment ?? order.orderComment ?? order.memo ?? "").trim();
                  const hasTask = comment.includes("×");
                  const orderCode_ = String(order.shippingOrderCode ?? order.orderCode ?? order.outboundCode ?? "");
                  const isSelected = (type === "b2b" || type === "b2c") && !!selectedCodes[orderCode_];
                  return (
                    <tr key={idx} onClick={() => openDetail(order)}
                      className={`border-b border-slate-100 last:border-0 hover:bg-blue-50 cursor-pointer transition-colors group ${isSelected ? "bg-blue-50" : ""}`}>
                      {(type === "b2b" || type === "b2c") && (
                        <td className="px-3 py-2.5" onClick={(e) => e.stopPropagation()}>
                          <input
                            type="checkbox"
                            checked={isSelected}
                            onChange={() => toggleOrderSelect(orderCode_)}
                            className="rounded border-slate-300 text-blue-600 focus:ring-blue-500 cursor-pointer"
                          />
                        </td>
                      )}
                      {cols.map((c) => {
                        const val      = String(order[c] ?? "-");
                        const isStatus = c.toLowerCase().includes("status");
                        const isMono   = c.toLowerCase().includes("code") || c.toLowerCase().includes("no") || c.toLowerCase().includes("tracking");
                        return (
                          <td key={c} className="px-4 py-2.5 whitespace-nowrap">
                            {isStatus ? (
                              <span className={`px-2 py-0.5 rounded-full text-xs font-semibold border ${statusBadge(val)}`}>{statusLabel(val)}</span>
                            ) : isMono ? (
                              <span className="font-mono font-medium text-slate-700 group-hover:text-blue-700">{val}</span>
                            ) : (
                              <span className="text-slate-600">{val}</span>
                            )}
                          </td>
                        );
                      })}
                      {/* Batch cell */}
                      <td className="px-3 py-2.5 text-center">
                        {loadingBatches ? (
                          <span className="text-slate-300 text-xs">…</span>
                        ) : batchOrderCodes.has(orderCode_) ? (
                          <span
                            className="px-1.5 py-0.5 rounded text-xs font-bold bg-violet-100 text-violet-700 border border-violet-200 cursor-default"
                            title={batchOrderCodes.get(orderCode_)}
                          >
                            {batchOrderCodes.get(orderCode_)}
                          </span>
                        ) : (
                          <span className="text-slate-300 text-xs font-medium">N</span>
                        )}
                      </td>
                      {/* Task cell — ✓ only if task items exist (comment contains ×) */}
                      <td className="px-4 py-2.5 text-center">
                        {hasTask ? (
                          <span className="inline-flex items-center justify-center w-5 h-5 rounded-full bg-emerald-100 text-emerald-600" title={comment}>
                            <CheckCircle2 className="w-4 h-4" />
                          </span>
                        ) : null}
                      </td>
                      {/* Pack button */}
                      <td className="px-2 py-2.5 text-center" onClick={(e) => e.stopPropagation()}>
                        <Link
                          href={`/packing?order=${encodeURIComponent(orderCode_)}`}
                          title="Start Packing"
                          className="inline-flex items-center justify-center w-6 h-6 rounded text-slate-400 hover:text-blue-600 hover:bg-blue-50 transition-colors"
                        >
                          <PackageCheck className="w-4 h-4" />
                        </Link>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
          {/* Pagination */}
          <div className="flex items-center justify-between px-4 py-2.5 border-t border-slate-100 bg-slate-50 text-xs text-slate-500">
            <span>
              {filtered.length === 0 ? "0건" : (
                <>{((tablePage - 1) * tablePageSize + 1).toLocaleString()}–{Math.min(tablePage * tablePageSize, filtered.length).toLocaleString()} / {filtered.length.toLocaleString()}건</>
              )}
            </span>
            <div className="flex items-center gap-2">
              <select
                value={tablePageSize}
                onChange={(e) => { setTablePageSize(Number(e.target.value)); setTablePage(1); }}
                className="px-2 py-1 rounded border border-slate-200 bg-white text-slate-600 font-medium cursor-pointer"
              >
                {[50, 100, 500].map((n) => <option key={n} value={n}>{n}개씩</option>)}
              </select>
              <div className="flex items-center gap-1">
                <button onClick={() => setTablePage(1)} disabled={tablePage === 1}
                  className="px-2 py-1 rounded border border-slate-200 disabled:opacity-40 hover:bg-white transition-colors">«</button>
                <button onClick={() => setTablePage((p) => Math.max(1, p - 1))} disabled={tablePage === 1}
                  className="px-2 py-1 rounded border border-slate-200 disabled:opacity-40 hover:bg-white transition-colors">‹</button>
                <span className="px-2 font-semibold text-slate-700">{tablePage} / {totalPages}</span>
                <button onClick={() => setTablePage((p) => Math.min(totalPages, p + 1))} disabled={tablePage === totalPages}
                  className="px-2 py-1 rounded border border-slate-200 disabled:opacity-40 hover:bg-white transition-colors">›</button>
                <button onClick={() => setTablePage(totalPages)} disabled={tablePage === totalPages}
                  className="px-2 py-1 rounded border border-slate-200 disabled:opacity-40 hover:bg-white transition-colors">»</button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* ── Detail Modal ── */}
      {selected && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-6">
          <div className="absolute inset-0 bg-black/50" onClick={closeDetail} />
          <div className="relative w-full max-w-7xl bg-white shadow-2xl flex flex-col rounded-2xl overflow-hidden" style={{ height: "88vh" }}>

            {/* Modal header */}
            <div className="flex items-center justify-between px-6 py-4 border-b border-slate-200 flex-shrink-0">
              <div className="flex items-center gap-3">
                <div className={`w-7 h-7 rounded-lg ${meta.accent} flex items-center justify-center`}>
                  <Icon className="w-3.5 h-3.5 text-white" />
                </div>
                <div>
                  <h2 className="font-semibold text-slate-900 text-sm">{meta.label} — {orderCode}</h2>
                  {!!d.status && (
                    <span className={`text-xs font-medium px-2 py-0.5 rounded-full border mt-0.5 inline-block ${statusBadge(String(d.status ?? d.orderStatus))}`}>
                      {d.statusName ? String(d.statusName) : statusLabel(String(d.status ?? d.orderStatus))}
                      {" "}({String(d.status ?? d.orderStatus)})
                    </span>
                  )}
                </div>
              </div>
              <div className="flex items-center gap-2">
                {/* Pack button */}
                {!editMode && (
                  <button
                    onClick={startPacking}
                    className="flex items-center gap-1.5 text-xs font-medium px-3 py-1.5 rounded-lg border border-slate-200 text-slate-600 hover:bg-blue-50 hover:text-blue-600 hover:border-blue-200 transition-colors"
                    title="Go to Packing"
                  >
                    <PackageCheck className="w-3.5 h-3.5" />
                    Pack
                  </button>
                )}
                {/* Change Status button */}
                {!editMode && (
                  <button
                    onClick={() => { setStatusModal(true); setNewStatus(""); setCancelComment(""); setOutDate(""); setNeedOutDate(false); setStatusError(""); }}
                    className="flex items-center gap-1.5 text-xs font-medium px-3 py-1.5 rounded-lg border border-slate-200 text-slate-600 hover:bg-slate-50 transition-colors"
                  >
                    <ArrowLeftRight className="w-3.5 h-3.5" />
                    Change Status
                  </button>
                )}
                {/* Auto Assign button */}
                {!editMode && (
                  <button
                    onClick={runAutoAssign}
                    disabled={autoAssigning}
                    className="flex items-center gap-1.5 text-xs font-medium px-3 py-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-700 disabled:bg-emerald-300 text-white transition-colors"
                    title="Auto-assign inventory to this order"
                  >
                    {autoAssigning
                      ? <RefreshCw className="w-3.5 h-3.5 animate-spin" />
                      : <MapPin className="w-3.5 h-3.5" />}
                    {autoAssigning ? "Assigning…" : "Auto Assign"}
                  </button>
                )}
                {!editMode ? (
                  <button onClick={startEdit}
                    className="text-xs font-medium px-3 py-1.5 rounded-lg border border-slate-200 text-slate-600 hover:bg-slate-50 transition-colors">
                    Edit
                  </button>
                ) : (
                  <>
                    <button onClick={cancelEdit}
                      className="text-xs font-medium px-3 py-1.5 rounded-lg border border-slate-200 text-slate-600 hover:bg-slate-50 transition-colors">
                      Cancel
                    </button>
                    <button onClick={saveEdit} disabled={saving}
                      className="text-xs font-medium px-3 py-1.5 rounded-lg bg-blue-600 text-white hover:bg-blue-700 disabled:opacity-50 transition-colors">
                      {saving ? "Saving…" : "Save"}
                    </button>
                  </>
                )}
                <button onClick={closeDetail} className="text-slate-400 hover:text-slate-700 transition-colors ml-1">
                  <X className="w-5 h-5" />
                </button>
              </div>
            </div>

            {/* Auto Assign result banner */}
            {autoAssignResult === "ok" && (
              <div className="px-6 py-2 bg-emerald-50 border-b border-emerald-100 text-xs text-emerald-700 flex items-center gap-2 flex-shrink-0">
                <CheckCircle2 className="w-3.5 h-3.5 flex-shrink-0" />
                {autoAssignMsg}
              </div>
            )}
            {autoAssignResult === "error" && (
              <div className="px-6 py-2 bg-red-50 border-b border-red-100 text-xs text-red-600 flex items-center gap-2 flex-shrink-0">
                <AlertCircle className="w-3.5 h-3.5 flex-shrink-0" />
                {autoAssignMsg}
              </div>
            )}
            {saveError && (
              <div className="px-6 py-2 bg-red-50 border-b border-red-100 text-xs text-red-600 flex-shrink-0">{saveError}</div>
            )}

            {/* ── Change Status Sub-modal ── */}
            {statusModal && (
              <div className="absolute inset-0 z-20 flex items-center justify-center bg-black/30 rounded-2xl">
                <div className="bg-white rounded-xl shadow-xl w-80 p-6">
                  <h3 className="font-semibold text-slate-900 text-sm mb-4 flex items-center gap-2">
                    <ArrowLeftRight className="w-4 h-4 text-slate-400" />
                    Change Status
                  </h3>

                  {/* Current status */}
                  {d.status != null && (
                    <div className="mb-4">
                      <p className="text-xs text-slate-400 uppercase tracking-wide mb-1">Current</p>
                      <span className={`text-xs font-medium px-2.5 py-1 rounded-full border ${statusBadge(String(d.status))}`}>
                        {d.statusName ? String(d.statusName) : statusLabel(String(d.status))}
                        {" "}({String(d.status)})
                      </span>
                    </div>
                  )}

                  {/* New status select */}
                  <div className="mb-4">
                    <label className="text-xs text-slate-500 uppercase tracking-wide mb-1.5 block">New Status</label>
                    <select
                      value={newStatus}
                      onChange={(e) => setNewStatus(e.target.value)}
                      className="w-full border border-slate-200 rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-blue-500"
                    >
                      <option value="">-- Select --</option>
                      {(() => {
                        const curRank = STATUS_RANK[String(d.status ?? "")] ?? -1;
                        return STATUS_OPTIONS.filter((s) => {
                          if (s.code === "HA" || s.code === "CC") return true; // always allowed
                          const rank = STATUS_RANK[s.code as keyof typeof STATUS_RANK] ?? -1;
                          return rank > curRank;
                        });
                      })().map((s) => (
                        <option key={s.code} value={s.code}>{s.label}</option>
                      ))}
                    </select>
                  </div>

                  {/* Out Date — required for FA/DA, also shown after date-related errors */}
                  {(STATUS_NEEDS_DATE.has(newStatus) || needOutDate) && (
                    <div className="mb-4">
                      <label className="text-xs text-slate-500 uppercase tracking-wide mb-1.5 block flex items-center gap-1">
                        Out Date
                        {STATUS_NEEDS_DATE.has(newStatus) && (
                          <span className="text-red-500 font-bold">*</span>
                        )}
                      </label>
                      <input
                        type="date"
                        value={outDate}
                        onChange={(e) => { setOutDate(e.target.value); setStatusError(""); }}
                        className="w-full border border-slate-200 rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-blue-500"
                      />
                      <p className="text-xs text-slate-400 mt-1">
                        Completion date sent to WMS (outDate / completeDate)
                      </p>
                    </div>
                  )}

                  {/* Comment for Hold / Cancel */}
                  {(newStatus === "HA" || newStatus === "CC") && (
                    <div className="mb-4">
                      <label className="text-xs text-slate-500 uppercase tracking-wide mb-1.5 block">
                        {newStatus === "HA" ? "Hold Reason" : "Cancel Reason"}
                      </label>
                      <textarea
                        value={cancelComment}
                        onChange={(e) => setCancelComment(e.target.value)}
                        rows={2}
                        className="w-full border border-slate-200 rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-blue-500 resize-none"
                        placeholder="Optional reason…"
                      />
                    </div>
                  )}

                  {statusError && (
                    <p className="text-xs text-red-600 mb-3">{statusError}</p>
                  )}

                  <div className="flex gap-2">
                    <button
                      onClick={() => { setStatusModal(false); setNewStatus(""); setCancelComment(""); setOutDate(""); setNeedOutDate(false); setStatusError(""); }}
                      className="flex-1 text-sm border border-slate-200 text-slate-600 hover:bg-slate-50 rounded-lg py-2 font-medium transition-colors"
                    >Cancel</button>
                    <button
                      onClick={changeStatus}
                      disabled={!newStatus || statusChanging || (STATUS_NEEDS_DATE.has(newStatus) && !outDate)}
                      className="flex-1 text-sm bg-blue-600 hover:bg-blue-700 disabled:bg-blue-300 text-white rounded-lg py-2 font-medium transition-colors flex items-center justify-center gap-1.5"
                    >
                      {statusChanging && <RefreshCw className="w-3.5 h-3.5 animate-spin" />}
                      {statusChanging ? "Saving…" : "Confirm"}
                    </button>
                  </div>
                </div>
              </div>
            )}

            {/* ── Manual Assign Sub-modal ── */}
            {assignModalItem && (
              <div className="absolute inset-0 z-20 flex items-center justify-center bg-black/30 rounded-2xl">
                <div className="bg-white rounded-xl shadow-xl w-[28rem] p-6 max-h-[80vh] overflow-y-auto">
                  <h3 className="font-semibold text-slate-900 text-sm mb-1 flex items-center gap-2">
                    <MapPin className="w-4 h-4 text-slate-400" />
                    Assign Location
                  </h3>
                  <p className="text-xs text-slate-500 mb-4">
                    SKU <span className="font-mono">{String(assignModalItem.productSku ?? "")}</span>
                    {" "}— unassigned {Number(assignModalItem.unassignedQty ?? 0).toLocaleString()}
                  </p>

                  {assignStockLoading ? (
                    <div className="flex items-center justify-center py-10 text-slate-400">
                      <RefreshCw className="w-5 h-5 animate-spin" />
                    </div>
                  ) : assignStockOptions.length === 0 ? (
                    <p className="text-sm text-slate-400 text-center py-8">
                      {assignModalError || "No available stock found."}
                    </p>
                  ) : (
                    <>
                      <div className="space-y-2 mb-4">
                        {assignStockOptions.map((stock, i) => {
                          const locParts = [
                            stock.zoneNm ?? stock.zone ?? "",
                            stock.aisleNm ?? stock.aisle ?? "",
                            stock.bayNm ?? stock.bay ?? "",
                            stock.levelNm ?? stock.level ?? "",
                            stock.positionNm ?? stock.position ?? "",
                          ].map(String).filter(Boolean);
                          const location = locParts.length > 0 ? locParts.join("-") : String(stock.location ?? "");
                          const occupancyInfo = getLocationOccupancyInfo(occupancyMap, stock as Record<string, unknown>);
                          const kind = classifyOccupancy(occupancyInfo);
                          return (
                            <label key={i} className={`flex items-center gap-3 border rounded-lg px-3 py-2 cursor-pointer transition-colors ${assignSelectedIdx === i ? "border-blue-400 bg-blue-50" : "border-slate-200 hover:bg-slate-50"}`}>
                              <input
                                type="radio"
                                name="assign-location"
                                checked={assignSelectedIdx === i}
                                onChange={() => {
                                  setAssignSelectedIdx(i);
                                  const remaining = Number(assignModalItem.unassignedQty ?? 0);
                                  setAssignQty(Math.min(remaining, Number(stock.availQty ?? 0)));
                                }}
                                className="text-blue-600 focus:ring-blue-500"
                              />
                              <div className="flex-1 min-w-0">
                                <div className="flex items-center gap-2">
                                  <span className="font-mono text-sm text-slate-800">{location || "-"}</span>
                                  {occupancyInfo && (
                                    <span className={`text-[10px] px-1.5 py-0.5 rounded-full font-medium border ${kind === "shelf" ? "bg-blue-50 text-blue-700 border-blue-100" : kind === "picking" ? "bg-emerald-50 text-emerald-700 border-emerald-100" : kind === "storage" ? "bg-purple-50 text-purple-700 border-purple-100" : "bg-slate-50 text-slate-500 border-slate-200"}`}>
                                      {occupancyInfo}
                                    </span>
                                  )}
                                </div>
                                <div className="text-xs text-slate-400 font-mono">
                                  Lot {String(stock.lotNo ?? "-")} · Exp {String(stock.expireDate ?? "-")}
                                </div>
                              </div>
                              <div className="text-sm font-semibold text-slate-700 tabular-nums">
                                {Number(stock.availQty ?? 0).toLocaleString()}
                              </div>
                            </label>
                          );
                        })}
                      </div>

                      <div className="mb-4">
                        <label className="text-xs text-slate-500 uppercase tracking-wide mb-1.5 block">Quantity</label>
                        <input
                          type="number"
                          min={1}
                          max={assignSelectedIdx != null ? Math.min(Number(assignModalItem.unassignedQty ?? 0), Number(assignStockOptions[assignSelectedIdx]?.availQty ?? 0)) : undefined}
                          value={assignQty}
                          onChange={(e) => setAssignQty(e.target.value === "" ? "" : Number(e.target.value))}
                          className="w-full border border-slate-200 rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-blue-500"
                        />
                      </div>
                    </>
                  )}

                  {assignModalError && assignStockOptions.length > 0 && (
                    <p className="text-xs text-red-600 mb-3">{assignModalError}</p>
                  )}

                  <div className="flex gap-2">
                    <button
                      onClick={closeAssignModal}
                      className="flex-1 text-sm border border-slate-200 text-slate-600 hover:bg-slate-50 rounded-lg py-2 font-medium transition-colors"
                    >Cancel</button>
                    <button
                      onClick={confirmManualAssign}
                      disabled={assigningManual || assignSelectedIdx == null || !assignQty || Number(assignQty) <= 0}
                      className="flex-1 text-sm bg-blue-600 hover:bg-blue-700 disabled:bg-blue-300 text-white rounded-lg py-2 font-medium transition-colors flex items-center justify-center gap-1.5"
                    >
                      {assigningManual && <RefreshCw className="w-3.5 h-3.5 animate-spin" />}
                      {assigningManual ? "Assigning…" : "Confirm"}
                    </button>
                  </div>
                </div>
              </div>
            )}

            {/* Tabs */}
            <div className="flex border-b border-slate-200 px-6 flex-shrink-0 overflow-x-auto">
              {(["info", "address", "package", "additional", "picking", "raw"] as const).map((tab) => {
                const label =
                  tab === "info"       ? "Info"
                  : tab === "address"  ? "Address"
                  : tab === "package"  ? "Package"
                  : tab === "additional" ? "Additional"
                  : tab === "picking"  ? `Picking${pickingRows.length ? ` (${pickingRows.length})` : ""}`
                  : "Raw";
                return (
                  <button key={tab} onClick={() => setActiveTab(tab)}
                    className={`px-4 py-3 text-sm font-medium border-b-2 transition-colors -mb-px whitespace-nowrap flex items-center gap-1.5 ${activeTab === tab ? "border-blue-600 text-blue-600" : "border-transparent text-slate-500 hover:text-slate-700"}`}>
                    {tab === "picking" && <MapPin className="w-3.5 h-3.5" />}
                    {label}
                  </button>
                );
              })}
            </div>

            {/* Content */}
            {detailLoading ? (
              <div className="flex-1 flex items-center justify-center">
                <RefreshCw className="w-6 h-6 animate-spin text-slate-400" />
              </div>
            ) : (
              <div className="flex-1 overflow-y-auto">

                {/* ── Info tab ── */}
                {activeTab === "info" && (
                  <div className="p-6 space-y-5">
                    <div className="grid grid-cols-3 gap-4">
                      <Field label="Order Code"    value={d.shippingOrderCode ?? d.orderCode ?? d.outboundCode} />
                      <Field label="Customer"      value={d.customerName ?? d.customerCode} />
                      <div>
                        <p className="text-xs text-slate-400 uppercase tracking-wide mb-1">Status</p>
                        <span className={`text-sm font-semibold px-2.5 py-1 rounded-full border ${statusBadge(String(d.status ?? d.orderStatus ?? ""))}`}>
                          {d.statusName ? String(d.statusName) : statusLabel(String(d.status ?? d.orderStatus ?? "-"))}
                          {" "}({String(d.status ?? d.orderStatus ?? "-")})
                        </span>
                      </div>
                    </div>
                    <div className="grid grid-cols-3 gap-4">
                      <Field label="Warehouse"     value={d.warehouseName ?? d.warehouseCode} />
                      <Field label="Order Date"    {...ef("orderDate")} />
                      <Field label="Ship Date"     {...ef("shippingDate")} />
                    </div>
                    <div className="grid grid-cols-3 gap-4">
                      <Field label="Total Qty"     {...ef("totalQty")} />
                      <Field label="Tracking #"    {...ef("trackingNo")} />
                      <Field label="Delivery Date" {...ef("deliveryDate")} />
                    </div>
                    {!!(d.shippingOrderNo || d.orderType || editMode) && (
                      <div className="grid grid-cols-3 gap-4 pt-2 border-t border-slate-100">
                        <Field label="Shipping Order No" {...ef("shippingOrderNo")} />
                        <Field label="Order Type"        {...ef("orderType")} />
                      </div>
                    )}
                  </div>
                )}

                {/* ── Address tab ── */}
                {activeTab === "address" && (
                  <div className="p-6 space-y-6">
                    <div>
                      <p className="text-xs text-slate-400 uppercase tracking-wide mb-3">Consignee</p>
                      <div className="grid grid-cols-3 gap-4">
                        <Field label="Name"             {...ef("consigneeName")} />
                        <Field label="Tel"              {...ef("consigneeTelLno")} />
                        <Field label="Cell"             {...ef("consigneeCellNo")} />
                        <Field label="Address"          {...ef("consigneeAddress1")} />
                        <Field label="Address 2"        {...ef("consigneeAddress2")} />
                        <Field label="City"             {...ef("consigneeCity")} />
                        <Field label="State"            {...ef("consigneeState")} />
                        <Field label="ZIP"              {...ef("consigneeZipCode")} />
                        <Field label="Country"          {...ef("consigneeNationalCode")} />
                        <div className="col-span-3">
                          <Field label="Delivery Message" {...ef("consigneeDeliveryMessage")} />
                        </div>
                      </div>
                    </div>
                    {!!(d.consignorName || d.consignorAddress1 || editMode) && (
                      <div className="border-t border-slate-100 pt-5">
                        <p className="text-xs text-slate-400 uppercase tracking-wide mb-3">Consignor</p>
                        <div className="grid grid-cols-3 gap-4">
                          <Field label="Name"    {...ef("consignorName")} />
                          <Field label="Tel"     {...ef("consignorTelLno")} />
                          <Field label="Country" {...ef("consignorNationalCode")} />
                          <Field label="Address" {...ef("consignorAddress1")} />
                          <Field label="City"    {...ef("consignorCity")} />
                          <Field label="State"   {...ef("consignorState")} />
                          <Field label="ZIP"     {...ef("consignorZipCode")} />
                        </div>
                      </div>
                    )}
                  </div>
                )}

                {/* ── Package tab ── */}
                {activeTab === "package" && (
                  <div className="p-6 space-y-6">
                    <div>
                      <p className="text-xs text-slate-400 uppercase tracking-wide mb-3">Dimensions</p>
                      <div className="grid grid-cols-4 gap-4">
                        <Field label="Total Weight" {...ef("totalWeight")} />
                        <Field label="Length"       {...ef("length")} />
                        <Field label="Width"        {...ef("width")} />
                        <Field label="Height"       {...ef("height")} />
                      </div>
                    </div>
                    <div className="border-t border-slate-100 pt-5">
                      <p className="text-xs text-slate-400 uppercase tracking-wide mb-3">Financial</p>
                      <div className="grid grid-cols-3 gap-4">
                        <Field label="Invoice Value"   {...ef("invoiceValue")} />
                        <Field label="Fare Value"      {...ef("fareValue")} />
                        <Field label="Fare Etc"        {...ef("fareEtcValue")} />
                        <Field label="Insurance Value" {...ef("insuranceValue")} />
                        <Field label="Shipping Rate"   {...ef("shippingRate")} />
                        <Field label="Shipping Cost"   {...ef("shippingCost")} />
                      </div>
                    </div>

                    {/* ── Packing ── */}
                    {(() => {
                      const orderCode = String(selected?.shippingOrderCode ?? selected?.orderCode ?? selected?.outboundCode ?? "");
                      const totalCtn = packingRows.reduce((s, r) => s + r.carton_count, 0);
                      const totalPcs = packingRows.reduce((s, r) => s + r.total_qty, 0);

                      // packed qty per SKU across all pallets
                      const packedBySku = new Map<string, number>();
                      packingRows.forEach((r) => {
                        if (!r.sku) return;
                        packedBySku.set(r.sku, (packedBySku.get(r.sku) ?? 0) + r.qty_per_carton * r.carton_count);
                      });

                      // Derive existing pallet numbers from rows
                      const hasUnassigned = packingRows.some((r) => !r.pallet_no?.trim());
                      const palletNos = Array.from(
                        new Set(packingRows.map((r) => r.pallet_no?.trim()).filter(Boolean))
                      ).sort((a, b) => (parseInt(a) || 0) - (parseInt(b) || 0));
                      // Include synthetic "__unassigned__" key so orphaned rows are always visible
                      const allTabs = hasUnassigned ? [...palletNos, "__unassigned__"] : palletNos;

                      // Active pallet: allow any non-empty activePallet (new pallets won't be in allTabs yet)
                      const curPallet = activePallet || allTabs[0] || "";

                      const palletRows = curPallet === "__unassigned__"
                        ? packingRows.filter((r) => !r.pallet_no?.trim())
                        : packingRows.filter((r) => r.pallet_no?.trim() === curPallet);
                      const palletCtn  = palletRows.reduce((s, r) => s + r.carton_count, 0);
                      const palletPcs  = palletRows.reduce((s, r) => s + r.total_qty, 0);
                      const meta = palletMeta[curPallet] ?? { l: "", w: "", h: "", weight: "" };

                      // Groups for summary / Excel
                      const palletGroups = new Map<string, PackingRow[]>();
                      packingRows.forEach((r) => {
                        const key = r.pallet_no?.trim() || "Unassigned";
                        const arr = palletGroups.get(key) ?? [];
                        arr.push(r);
                        palletGroups.set(key, arr);
                      });

                      async function savePalletRow(id: string, patch: Record<string, unknown>) {
                        await fetch(`/api/packing-list?id=${id}`, {
                          method: "PATCH",
                          headers: { ...authHeader, "Content-Type": "application/json" },
                          body: JSON.stringify(patch),
                        });
                      }

                      // Persist pallet dimension/weight to DB as a special __pallet_meta__ row
                      async function savePalletMeta(palletNo: string, m: { id?: string; l: string; w: string; h: string; weight: string }) {
                        if (!palletNo || palletNo === "__unassigned__") return;
                        const noteVal = JSON.stringify({ l: m.l, w: m.w, h: m.h, weight: m.weight });
                        if (m.id) {
                          await fetch(`/api/packing-list?id=${m.id}`, {
                            method: "PATCH",
                            headers: { ...authHeader, "Content-Type": "application/json" },
                            body: JSON.stringify({ note: noteVal }),
                          });
                        } else {
                          const res = await fetch("/api/packing-list", {
                            method: "POST",
                            headers: { ...authHeader, "Content-Type": "application/json" },
                            body: JSON.stringify([{
                              order_code: orderCode,
                              sku: "__pallet_meta__",
                              product_name: "",
                              qty_per_carton: 0,
                              carton_count: 0,
                              pallet_no: palletNo,
                              note: noteVal,
                            }]),
                          });
                          const data = await res.json();
                          const newId = data.rows?.[0]?.id;
                          if (newId) {
                            setPalletMeta((prev) => ({
                              ...prev,
                              [palletNo]: { ...prev[palletNo], id: newId },
                            }));
                          }
                        }
                      }

                      async function addItemToPallet() {
                        if (!packAddSku || !curPallet) return;
                        const res = await fetch("/api/packing-list", {
                          method: "POST",
                          headers: { ...authHeader, "Content-Type": "application/json" },
                          body: JSON.stringify([{
                            order_code: orderCode,
                            sku: packAddSku,
                            product_name: skuPickingQty.get(packAddSku)?.productName ?? "",
                            qty_per_carton: Number(packAddQtyPerCtn) || 0,
                            carton_count: Number(packAddCtnCount) || 0,
                            pallet_no: curPallet,
                            note: "",
                          }]),
                        });
                        const data = await res.json();
                        if (data.rows) setPackingRows((prev) => [...prev, ...data.rows]);
                        setPackAddQtyPerCtn("");
                        setPackAddCtnCount("");
                      }

                      return (
                        <div className="border-t border-slate-100 pt-5 space-y-5">

                          {/* ── Section 1: Order Items ── */}
                          <div>
                            <div className="flex items-center justify-between mb-2">
                              <div className="flex items-center gap-2">
                                <Layers className="w-4 h-4 text-slate-400" />
                                <span className="text-xs font-semibold text-slate-500 uppercase tracking-wide">Order Items</span>
                              </div>
                              <button
                                onClick={() => loadPackingList(orderCode)}
                                disabled={packingLoading}
                                className="flex items-center gap-1 text-xs text-slate-400 hover:text-slate-600 transition-colors disabled:opacity-40"
                              >
                                <RefreshCw className={`w-3 h-3 ${packingLoading ? "animate-spin" : ""}`} /> Reload
                              </button>
                            </div>
                            {skuPickingQty.size === 0 ? (
                              <div className="text-xs text-slate-400 py-3 text-center border border-dashed border-slate-200 rounded-lg">
                                No picking data available for this order.
                              </div>
                            ) : (
                              <div className="rounded-xl border border-slate-200 overflow-hidden">
                                <table className="w-full text-xs">
                                  <thead>
                                    <tr className="bg-slate-50 border-b border-slate-200">
                                      {["SKU", "Product Name", "Required", "Packed", "Remain"].map((h) => (
                                        <th key={h} className={`px-3 py-2 text-slate-500 font-semibold uppercase tracking-wide whitespace-nowrap ${h === "Required" || h === "Packed" || h === "Remain" ? "text-right" : "text-left"}`}>{h}</th>
                                      ))}
                                    </tr>
                                  </thead>
                                  <tbody className="divide-y divide-slate-100">
                                    {Array.from(skuPickingQty.entries()).map(([sku, { qty, productName }]) => {
                                      const packed = packedBySku.get(sku) ?? 0;
                                      const remain = qty - packed;
                                      return (
                                        <tr key={sku} className="hover:bg-slate-50">
                                          <td className="px-3 py-2 font-mono text-slate-700">{sku}</td>
                                          <td className="px-3 py-2 text-slate-600 max-w-[160px] truncate">{productName || "—"}</td>
                                          <td className="px-3 py-2 text-right tabular-nums text-slate-700">{qty.toLocaleString()}</td>
                                          <td className="px-3 py-2 text-right tabular-nums text-slate-700">{packed.toLocaleString()}</td>
                                          <td className="px-3 py-2 text-right tabular-nums font-semibold">
                                            {remain === 0 ? (
                                              <span className="text-emerald-600">✓ 0</span>
                                            ) : (
                                              <span className={remain > 0 ? "text-orange-500" : "text-red-600"}>{remain.toLocaleString()}</span>
                                            )}
                                          </td>
                                        </tr>
                                      );
                                    })}
                                  </tbody>
                                  <tfoot>
                                    <tr className="bg-slate-50 border-t-2 border-slate-200 font-semibold text-xs">
                                      <td colSpan={2} className="px-3 py-2 text-slate-500 uppercase">Total</td>
                                      <td className="px-3 py-2 text-right tabular-nums text-slate-700">
                                        {Array.from(skuPickingQty.values()).reduce((s, { qty }) => s + qty, 0).toLocaleString()}
                                      </td>
                                      <td className="px-3 py-2 text-right tabular-nums text-slate-700">{totalPcs.toLocaleString()}</td>
                                      <td className="px-3 py-2 text-right tabular-nums">
                                        {(() => {
                                          const totalReq = Array.from(skuPickingQty.values()).reduce((s, { qty }) => s + qty, 0);
                                          const rem = totalReq - totalPcs;
                                          return rem === 0
                                            ? <span className="text-emerald-600 font-bold">✓ Done</span>
                                            : <span className={rem > 0 ? "text-orange-500" : "text-red-600"}>{rem.toLocaleString()} left</span>;
                                        })()}
                                      </td>
                                    </tr>
                                  </tfoot>
                                </table>
                              </div>
                            )}
                          </div>

                          {/* ── Section 2: Pallets ── */}
                          <div>
                            {/* Pallet tab bar */}
                            <div className="flex items-center gap-1 mb-3 flex-wrap">
                              <span className="text-xs font-semibold text-slate-500 uppercase tracking-wide mr-2">Pallets</span>
                              {palletNos.map((no) => (
                                <button
                                  key={no}
                                  onClick={() => setActivePallet(no)}
                                  className={`text-xs font-semibold px-3 py-1.5 rounded-lg border transition-colors ${
                                    curPallet === no
                                      ? "bg-slate-800 text-white border-slate-800"
                                      : "bg-white text-slate-600 border-slate-200 hover:border-slate-400"
                                  }`}
                                >
                                  Pallet {no}
                                </button>
                              ))}
                              {/* Orphaned rows with no pallet_no */}
                              {hasUnassigned && (
                                <button
                                  onClick={() => setActivePallet("__unassigned__")}
                                  className={`text-xs font-semibold px-3 py-1.5 rounded-lg border transition-colors ${
                                    curPallet === "__unassigned__"
                                      ? "bg-red-600 text-white border-red-600"
                                      : "bg-red-50 text-red-600 border-red-200 hover:border-red-400"
                                  }`}
                                >
                                  Unassigned
                                </button>
                              )}
                              {/* New Pallet button */}
                              <button
                                onClick={() => {
                                  const maxNo = palletNos.reduce((m, n) => Math.max(m, parseInt(n) || 0), 0);
                                  setActivePallet(String(maxNo + 1));
                                }}
                                className="flex items-center gap-1 text-xs font-medium text-blue-600 border border-blue-200 hover:border-blue-400 rounded-lg px-3 py-1.5 transition-colors"
                              >
                                <Plus className="w-3.5 h-3.5" /> New Pallet
                              </button>
                              {/* Export */}
                              {packingRows.length > 0 && (
                                <button
                                  onClick={async () => {
                                    const ExcelJS = (await import("exceljs")).default;
                                    const wb = new ExcelJS.Workbook();
                                    wb.creator = "WMS Dashboard";
                                    wb.created = new Date();

                                    // ── Helper styles ──
                                    const solidFill = (argb: string) => ({ type: "pattern" as const, pattern: "solid" as const, fgColor: { argb } });
                                    const thinBorder = { style: "thin" as const, color: { argb: "FFD1D5DB" } };
                                    const allBorders = { top: thinBorder, left: thinBorder, bottom: thinBorder, right: thinBorder };
                                    const boldWhite = { bold: true, color: { argb: "FFFFFFFF" }, size: 11 };
                                    const boldDark  = { bold: true, color: { argb: "FF1E293B" }, size: 10 };
                                    const mono      = { name: "Consolas", size: 9, color: { argb: "FF334155" } };
                                    const centerAlign = () => ({ vertical: "middle" as const, horizontal: "center" as const });
                                    const rightAlign  = () => ({ vertical: "middle" as const, horizontal: "right" as const });
                                    const leftAlign   = () => ({ vertical: "middle" as const, horizontal: "left" as const });

                                    // Build pallet groups (sorted, assigned only)
                                    const assignedGroups = new Map<string, PackingRow[]>();
                                    packingRows.forEach((r) => {
                                      const key = r.pallet_no?.trim();
                                      if (!key) return;
                                      assignedGroups.set(key, [...(assignedGroups.get(key) ?? []), r]);
                                    });
                                    const sortedPallets = Array.from(assignedGroups.keys()).sort((a, b) => (parseInt(a) || 0) - (parseInt(b) || 0));

                                    // ═══════════════════════════════════════
                                    // Sheet 1 — By Pallet
                                    // ═══════════════════════════════════════
                                    const ws1 = wb.addWorksheet("By Pallet");
                                    ws1.columns = [
                                      { width: 22 }, // SKU
                                      { width: 34 }, // Product Name
                                      { width: 11 }, // Qty/CTN
                                      { width: 10 }, // Cartons
                                      { width: 12 }, // Total PCS
                                      { width: 22 }, // Note
                                    ];

                                    // Order header
                                    const orderHdr = ws1.addRow([`Packing List — ${orderCode}`, "", "", "", "", ""]);
                                    ws1.mergeCells(`A${orderHdr.number}:F${orderHdr.number}`);
                                    orderHdr.height = 22;
                                    orderHdr.getCell(1).fill = solidFill("FF0F172A");
                                    orderHdr.getCell(1).font = { bold: true, color: { argb: "FFFFFFFF" }, size: 13 };
                                    orderHdr.getCell(1).alignment = leftAlign();

                                    ws1.addRow([]); // spacer

                                    sortedPallets.forEach((pNo) => {
                                      const rows = assignedGroups.get(pNo)!;
                                      const m = palletMeta[pNo] ?? {};
                                      const pCtn = rows.reduce((s, r) => s + r.carton_count, 0);
                                      const pPcs = rows.reduce((s, r) => s + r.total_qty, 0);
                                      const dims = [
                                        m.l ? `L ${m.l}"` : "", m.w ? `W ${m.w}"` : "",
                                        m.h ? `H ${m.h}"` : "", m.weight ? `${m.weight} lbs` : "",
                                      ].filter(Boolean).join("  ·  ");

                                      // Pallet title row (cols A–B merged = label, C–F merged = dims)
                                      const palHdr = ws1.addRow([`  PALLET ${pNo}`, "", "", dims, "", ""]);
                                      ws1.mergeCells(`A${palHdr.number}:C${palHdr.number}`);
                                      ws1.mergeCells(`D${palHdr.number}:F${palHdr.number}`);
                                      palHdr.height = 20;
                                      ["A","B","C","D","E","F"].forEach((col) => {
                                        palHdr.getCell(col).fill = solidFill("FF1E293B");
                                        palHdr.getCell(col).font = boldWhite;
                                      });
                                      palHdr.getCell("A").alignment = leftAlign();
                                      palHdr.getCell("D").alignment = rightAlign();

                                      // Column header row
                                      const colHdr = ws1.addRow(["SKU", "Product Name", "Qty/CTN", "Cartons", "Total PCS", "Note"]);
                                      colHdr.height = 16;
                                      ["A","B","C","D","E","F"].forEach((col) => {
                                        colHdr.getCell(col).fill = solidFill("FFF1F5F9");
                                        colHdr.getCell(col).font = boldDark;
                                        colHdr.getCell(col).border = allBorders;
                                        colHdr.getCell(col).alignment = col === "A" || col === "B" || col === "F" ? leftAlign() : centerAlign();
                                      });

                                      // Item rows
                                      rows.forEach((r, i) => {
                                        const dataRow = ws1.addRow([r.sku, r.product_name || "", r.qty_per_carton, r.carton_count, r.total_qty, r.note || ""]);
                                        dataRow.height = 15;
                                        const bgArgb = i % 2 === 0 ? "FFFFFFFF" : "FFF8FAFC";
                                        dataRow.getCell("A").font = mono;
                                        dataRow.getCell("A").fill = solidFill(bgArgb);
                                        dataRow.getCell("B").fill = solidFill(bgArgb);
                                        dataRow.getCell("F").fill = solidFill(bgArgb);
                                        dataRow.getCell("A").alignment = leftAlign();
                                        dataRow.getCell("B").alignment = leftAlign();
                                        ["C","D","E"].forEach((col) => {
                                          dataRow.getCell(col).fill = solidFill(bgArgb);
                                          dataRow.getCell(col).alignment = rightAlign();
                                          dataRow.getCell(col).numFmt = "#,##0";
                                        });
                                        dataRow.getCell("E").font = { bold: true, size: 10, color: { argb: "FF1D4ED8" } };
                                        ["A","B","C","D","E","F"].forEach((col) => {
                                          dataRow.getCell(col).border = allBorders;
                                        });
                                      });

                                      // Subtotal row
                                      const subRow = ws1.addRow(["", "Subtotal", "", pCtn, pPcs, ""]);
                                      subRow.height = 16;
                                      ["A","B","C","D","E","F"].forEach((col) => {
                                        subRow.getCell(col).fill = solidFill("FFDBEAFE");
                                        subRow.getCell(col).border = allBorders;
                                      });
                                      subRow.getCell("B").font = { bold: true, color: { argb: "FF1E40AF" }, size: 10 };
                                      subRow.getCell("D").font = { bold: true, color: { argb: "FF1E40AF" }, size: 10 };
                                      subRow.getCell("E").font = { bold: true, color: { argb: "FF1E40AF" }, size: 10 };
                                      subRow.getCell("D").alignment = rightAlign();
                                      subRow.getCell("E").alignment = rightAlign();
                                      subRow.getCell("D").numFmt = "#,##0";
                                      subRow.getCell("E").numFmt = "#,##0";

                                      ws1.addRow([]); // spacer
                                    });

                                    // Grand total row
                                    const totalRow = ws1.addRow([`TOTAL  (${sortedPallets.length} pallets)`, "", "", totalCtn, totalPcs, ""]);
                                    ws1.mergeCells(`A${totalRow.number}:C${totalRow.number}`);
                                    totalRow.height = 20;
                                    ["A","B","C","D","E","F"].forEach((col) => {
                                      totalRow.getCell(col).fill = solidFill("FF0F172A");
                                      totalRow.getCell(col).font = boldWhite;
                                      totalRow.getCell(col).border = allBorders;
                                    });
                                    totalRow.getCell("A").alignment = leftAlign();
                                    totalRow.getCell("D").alignment = rightAlign();
                                    totalRow.getCell("E").alignment = rightAlign();
                                    totalRow.getCell("D").numFmt = "#,##0";
                                    totalRow.getCell("E").numFmt = "#,##0";

                                    // ═══════════════════════════════════════
                                    // Sheet 2 — Flat List
                                    // ═══════════════════════════════════════
                                    const ws2 = wb.addWorksheet("Packing List");
                                    ws2.columns = [
                                      { width: 10 }, { width: 20 }, { width: 30 },
                                      { width: 10 }, { width: 10 }, { width: 12 },
                                      { width: 8  }, { width: 8  }, { width: 8  }, { width: 12 }, { width: 22 },
                                    ];
                                    const flatHdr = ws2.addRow(["Pallet","SKU","Product Name","Qty/CTN","Cartons","Total PCS","L(in)","W(in)","H(in)","Weight(lbs)","Note"]);
                                    flatHdr.height = 16;
                                    flatHdr.eachCell((cell) => {
                                      cell.fill = solidFill("FF1E293B");
                                      cell.font = boldWhite;
                                      cell.border = allBorders;
                                      cell.alignment = centerAlign();
                                    });
                                    packingRows
                                      .filter((r) => r.pallet_no?.trim())
                                      .forEach((r, i) => {
                                        const m2 = palletMeta[r.pallet_no?.trim() ?? ""] ?? {};
                                        const dataRow = ws2.addRow([r.pallet_no, r.sku, r.product_name, r.qty_per_carton, r.carton_count, r.total_qty, m2.l||"", m2.w||"", m2.h||"", m2.weight||"", r.note||""]);
                                        const bgArgb = i % 2 === 0 ? "FFFFFFFF" : "FFF8FAFC";
                                        dataRow.eachCell((cell, col) => {
                                          cell.fill = solidFill(bgArgb);
                                          cell.border = allBorders;
                                          cell.alignment = col >= 4 && col <= 10 ? rightAlign() : leftAlign();
                                          if (col >= 4 && col <= 6) cell.numFmt = "#,##0";
                                        });
                                        dataRow.getCell(6).font = { bold: true, size: 10 };
                                      });
                                    ws2.addRow([]);
                                    const flatTotal = ws2.addRow(["","","TOTAL","",totalCtn,totalPcs,"","","","",""]);
                                    ["A","B","C","D","E","F","G","H","I","J","K"].forEach((col) => {
                                      flatTotal.getCell(col).fill = solidFill("FF1E293B");
                                      flatTotal.getCell(col).font = boldWhite;
                                      flatTotal.getCell(col).border = allBorders;
                                    });
                                    flatTotal.getCell("E").numFmt = "#,##0";
                                    flatTotal.getCell("F").numFmt = "#,##0";
                                    flatTotal.getCell("E").alignment = rightAlign();
                                    flatTotal.getCell("F").alignment = rightAlign();

                                    // Download
                                    const buffer = await wb.xlsx.writeBuffer();
                                    const blob = new Blob([buffer], { type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" });
                                    const url = URL.createObjectURL(blob);
                                    const a = document.createElement("a");
                                    a.href = url;
                                    a.download = `PackingList_${orderCode}.xlsx`;
                                    a.click();
                                    URL.revokeObjectURL(url);
                                  }}
                                  className="ml-auto flex items-center gap-1.5 text-xs font-medium text-green-700 border border-green-200 hover:border-green-400 rounded-lg px-3 py-1.5 transition-colors"
                                >
                                  <FileSpreadsheet className="w-3.5 h-3.5" /> Export Excel
                                </button>
                              )}
                            </div>

                            {packingLoading ? (
                              <div className="flex items-center justify-center py-8 text-slate-400 text-sm gap-2">
                                <Loader2 className="w-4 h-4 animate-spin" /> Loading…
                              </div>
                            ) : !curPallet ? (
                              <div className="text-center py-8 text-slate-400 text-sm border border-dashed border-slate-200 rounded-xl">
                                Click <strong>New Pallet</strong> to start building the packing list.
                              </div>
                            ) : (
                              <div className="border border-slate-200 rounded-xl overflow-hidden">
                                {/* Pallet header: dimensions + summary */}
                                <div className="bg-slate-800 text-white px-4 py-3 flex flex-wrap items-center gap-4">
                                  <span className="text-sm font-bold mr-2">{curPallet === "__unassigned__" ? "Unassigned" : `Pallet ${curPallet}`}</span>
                                  <span className="text-xs text-slate-300">{palletCtn} CTN · {palletPcs.toLocaleString()} PCS</span>
                                  <div className="flex items-center gap-2 ml-auto flex-wrap">
                                    {(["l", "w", "h"] as const).map((dim) => (
                                      <label key={dim} className="flex items-center gap-1 text-xs">
                                        <span className="text-slate-400 uppercase">{dim}(in)</span>
                                        <input
                                          type="number"
                                          min={0}
                                          value={meta[dim]}
                                          onChange={(e) => setPalletMeta((prev) => ({ ...prev, [curPallet]: { ...meta, [dim]: e.target.value } }))}
                                          onBlur={() => savePalletMeta(curPallet, palletMeta[curPallet] ?? meta)}
                                          className="w-16 text-xs text-right bg-slate-700 border border-slate-600 focus:border-blue-400 focus:outline-none rounded px-1.5 py-1 text-white tabular-nums"
                                          placeholder="0"
                                        />
                                      </label>
                                    ))}
                                    <label className="flex items-center gap-1 text-xs">
                                      <span className="text-slate-400">Weight(lbs)</span>
                                      <input
                                        type="number"
                                        min={0}
                                        value={meta.weight}
                                        onChange={(e) => setPalletMeta((prev) => ({ ...prev, [curPallet]: { ...meta, weight: e.target.value } }))}
                                        onBlur={() => savePalletMeta(curPallet, palletMeta[curPallet] ?? meta)}
                                        className="w-20 text-xs text-right bg-slate-700 border border-slate-600 focus:border-blue-400 focus:outline-none rounded px-1.5 py-1 text-white tabular-nums"
                                        placeholder="0"
                                      />
                                    </label>
                                  </div>
                                </div>

                                {/* Add item form */}
                                <div className="bg-blue-50/60 border-b border-slate-200 px-4 py-3 flex flex-wrap items-end gap-3">
                                  <div className="flex flex-col gap-1">
                                    <label className="text-xs font-medium text-slate-500 uppercase tracking-wide">SKU</label>
                                    <select
                                      value={packAddSku}
                                      onChange={(e) => setPackAddSku(e.target.value)}
                                      className="text-sm border border-slate-200 rounded-lg px-2 py-1.5 bg-white focus:border-blue-400 focus:outline-none min-w-[160px]"
                                    >
                                      <option value="">— Select SKU —</option>
                                      {Array.from(skuPickingQty.keys()).map((sku) => {
                                        const rem = (skuPickingQty.get(sku)?.qty ?? 0) - (packedBySku.get(sku) ?? 0);
                                        return (
                                          <option key={sku} value={sku}>
                                            {sku}{rem > 0 ? ` (${rem.toLocaleString()} left)` : " ✓"}
                                          </option>
                                        );
                                      })}
                                    </select>
                                  </div>
                                  <div className="flex flex-col gap-1">
                                    <label className="text-xs font-medium text-slate-500 uppercase tracking-wide">Qty / Carton</label>
                                    <input
                                      type="number"
                                      min={0}
                                      value={packAddQtyPerCtn}
                                      onChange={(e) => setPackAddQtyPerCtn(e.target.value)}
                                      onKeyDown={(e) => { if (e.key === "Enter") addItemToPallet(); }}
                                      placeholder="0"
                                      className="w-24 text-sm text-right border border-slate-200 rounded-lg px-2 py-1.5 bg-white focus:border-blue-400 focus:outline-none tabular-nums"
                                    />
                                  </div>
                                  <div className="flex flex-col gap-1">
                                    <label className="text-xs font-medium text-slate-500 uppercase tracking-wide">Cartons</label>
                                    <input
                                      type="number"
                                      min={0}
                                      value={packAddCtnCount}
                                      onChange={(e) => setPackAddCtnCount(e.target.value)}
                                      onKeyDown={(e) => { if (e.key === "Enter") addItemToPallet(); }}
                                      placeholder="0"
                                      className="w-24 text-sm text-right border border-slate-200 rounded-lg px-2 py-1.5 bg-white focus:border-blue-400 focus:outline-none tabular-nums"
                                    />
                                  </div>
                                  <div className="flex flex-col gap-1">
                                    <label className="text-xs text-transparent">add</label>
                                    <button
                                      onClick={addItemToPallet}
                                      disabled={!packAddSku}
                                      className="flex items-center gap-1.5 text-sm font-semibold bg-blue-600 hover:bg-blue-700 disabled:bg-blue-300 text-white rounded-lg px-4 py-1.5 transition-colors"
                                    >
                                      <Plus className="w-4 h-4" /> Add Item
                                    </button>
                                  </div>
                                  {/* Delete pallet — only when empty; for Unassigned, bulk-delete all orphaned rows */}
                                  {palletRows.length === 0 ? (
                                    curPallet !== "__unassigned__" && (
                                      <button
                                        onClick={() => setActivePallet(palletNos.filter((n) => n !== curPallet)[0] ?? "")}
                                        className="ml-auto text-xs text-red-400 hover:text-red-600 transition-colors flex items-center gap-1"
                                      >
                                        <Trash2 className="w-3.5 h-3.5" /> Remove pallet
                                      </button>
                                    )
                                  ) : curPallet === "__unassigned__" ? (
                                    <button
                                      onClick={async () => {
                                        const ids = palletRows.map((r) => r.id).filter(Boolean) as string[];
                                        await Promise.all(ids.map((id) =>
                                          fetch(`/api/packing-list?id=${id}`, { method: "DELETE", headers: authHeader })
                                        ));
                                        setPackingRows((prev) => prev.filter((r) => r.pallet_no?.trim()));
                                        setActivePallet(palletNos[0] ?? "");
                                      }}
                                      className="ml-auto text-xs font-semibold text-red-500 hover:text-red-700 border border-red-200 hover:border-red-400 rounded-lg px-2.5 py-1 transition-colors flex items-center gap-1"
                                    >
                                      <Trash2 className="w-3.5 h-3.5" /> Delete all unassigned
                                    </button>
                                  ) : null}
                                </div>

                                {/* Items in this pallet */}
                                {palletRows.length === 0 ? (
                                  <div className="text-center py-6 text-slate-400 text-sm">
                                    No items yet. Select a SKU and add above.
                                  </div>
                                ) : (
                                  <table className="w-full text-sm">
                                    <thead>
                                      <tr className="bg-slate-50 border-b border-slate-200">
                                        {["SKU", "Product Name", "Qty/CTN", "Cartons", "Total PCS", "Note", ""].map((h) => (
                                          <th key={h} className={`text-xs font-semibold text-slate-500 uppercase tracking-wide px-3 py-2.5 whitespace-nowrap ${["Qty/CTN", "Cartons", "Total PCS"].includes(h) ? "text-right" : "text-left"}`}>{h}</th>
                                        ))}
                                      </tr>
                                    </thead>
                                    <tbody className="divide-y divide-slate-100">
                                      {palletRows.map((row, idx) => {
                                        const globalIdx = packingRows.findIndex((r) => r.id === row.id);
                                        return (
                                          <tr key={row.id ?? idx} className="hover:bg-slate-50 transition-colors">
                                            <td className="px-3 py-2 font-mono text-xs text-slate-700">{row.sku}</td>
                                            <td className="px-3 py-2 text-slate-600 text-xs max-w-[180px] truncate">{row.product_name || "—"}</td>
                                            {(["qty_per_carton", "carton_count"] as const).map((field) => (
                                              <td key={field} className="px-3 py-2">
                                                <input
                                                  type="number"
                                                  min={0}
                                                  value={row[field] || ""}
                                                  onChange={(e) => {
                                                    const val = Number(e.target.value) || 0;
                                                    setPackingRows((prev) => prev.map((r, i) => {
                                                      if (i !== globalIdx) return r;
                                                      const up = { ...r, [field]: val };
                                                      up.total_qty = up.qty_per_carton * up.carton_count;
                                                      return up;
                                                    }));
                                                  }}
                                                  onBlur={async () => {
                                                    if (!row.id) return;
                                                    await savePalletRow(row.id, { qty_per_carton: row.qty_per_carton, carton_count: row.carton_count });
                                                  }}
                                                  className="w-20 text-sm text-right tabular-nums text-slate-800 border border-transparent hover:border-slate-200 focus:border-blue-400 focus:outline-none rounded px-1.5 py-1 bg-transparent focus:bg-white transition-colors"
                                                />
                                              </td>
                                            ))}
                                            <td className="px-3 py-2 text-right tabular-nums font-semibold text-slate-700">
                                              {(row.qty_per_carton * row.carton_count).toLocaleString()}
                                            </td>
                                            <td className="px-3 py-2">
                                              <input
                                                type="text"
                                                value={row.note}
                                                onChange={(e) => setPackingRows((prev) => prev.map((r, i) => i === globalIdx ? { ...r, note: e.target.value } : r))}
                                                onBlur={async () => { if (row.id) await savePalletRow(row.id, { note: row.note }); }}
                                                className="w-full text-xs text-slate-600 border border-transparent hover:border-slate-200 focus:border-blue-400 focus:outline-none rounded px-1.5 py-1 bg-transparent focus:bg-white transition-colors"
                                                placeholder="note…"
                                              />
                                            </td>
                                            <td className="px-2 py-2">
                                              <button
                                                onClick={async () => {
                                                  if (row.id) await fetch(`/api/packing-list?id=${row.id}`, { method: "DELETE", headers: authHeader });
                                                  setPackingRows((prev) => prev.filter((r) => r.id !== row.id));
                                                }}
                                                className="text-slate-300 hover:text-red-500 transition-colors p-1"
                                              >
                                                <Trash2 className="w-3.5 h-3.5" />
                                              </button>
                                            </td>
                                          </tr>
                                        );
                                      })}
                                    </tbody>
                                    <tfoot>
                                      <tr className="bg-slate-50 border-t-2 border-slate-200 font-semibold text-sm">
                                        <td colSpan={3} className="px-3 py-2 text-xs text-slate-500 uppercase">{curPallet === "__unassigned__" ? "Unassigned" : `Pallet ${curPallet}`} Total</td>
                                        <td className="px-3 py-2 text-right tabular-nums text-slate-700">{palletCtn} CTN</td>
                                        <td className="px-3 py-2 text-right tabular-nums text-slate-700">{palletPcs.toLocaleString()} PCS</td>
                                        <td colSpan={2} />
                                      </tr>
                                    </tfoot>
                                  </table>
                                )}
                              </div>
                            )}

                            {/* Grand total bar */}
                            {packingRows.length > 0 && (
                              <div className="mt-3 flex items-center gap-6 bg-slate-800 text-white rounded-xl px-5 py-3 text-sm">
                                <span className="font-semibold">All Pallets</span>
                                <span className="tabular-nums"><span className="text-slate-400 text-xs mr-1">Pallets</span><strong>{palletNos.length}</strong></span>
                                <span className="tabular-nums"><span className="text-slate-400 text-xs mr-1">CTN</span><strong>{totalCtn}</strong></span>
                                <span className="tabular-nums"><span className="text-slate-400 text-xs mr-1">PCS</span><strong>{totalPcs.toLocaleString()}</strong></span>
                                {(() => {
                                  const totalReq = Array.from(skuPickingQty.values()).reduce((s, { qty }) => s + qty, 0);
                                  const rem = totalReq > 0 ? totalReq - totalPcs : null;
                                  return rem === null ? null : rem === 0
                                    ? <span className="ml-auto text-emerald-400 font-semibold flex items-center gap-1"><CheckCircle2 className="w-4 h-4" /> All packed</span>
                                    : <span className="ml-auto text-orange-400 font-semibold">{rem.toLocaleString()} PCS remaining</span>;
                                })()}
                              </div>
                            )}
                          </div>
                        </div>
                      );
                    })()}
                  </div>
                )}

                {/* ── Additional tab ── */}
                {activeTab === "additional" && (
                  <div className="p-6 space-y-5">
                    <div>
                      <Field label="Comment" {...ef("comment")} />
                    </div>

                    {/* ── Documents / PDF Parsing ── */}
                    {type === "b2b" && (
                      <div className="border border-slate-200 rounded-xl overflow-hidden">
                        <div className="bg-slate-50 border-b border-slate-200 px-4 py-2.5 flex items-center justify-between">
                          <span className="text-xs font-semibold text-slate-600 uppercase tracking-wide">Documents</span>
                          <button
                            onClick={async () => {
                              const code = String(d.shippingOrderCode ?? d.orderCode ?? "");
                              const no   = String(d.shippingOrderNo ?? d.orderNo ?? d.orderCode ?? "");
                              if (!code) return;
                              setDocLoading(true);
                              setDocError("");
                              setDocInfo(null);
                              try {
                                const res = await fetch(
                                  `/api/order-docs/parse?orderCode=${encodeURIComponent(code)}&orderNo=${encodeURIComponent(no)}`,
                                  { headers }
                                );
                                if (!res.ok) throw new Error(`HTTP ${res.status}`);
                                const json = await res.json();
                                setDocInfo(json);
                              } catch (e) {
                                setDocError(String((e as Error).message ?? e));
                              } finally {
                                setDocLoading(false);
                              }
                            }}
                            disabled={docLoading}
                            className="flex items-center gap-1.5 text-xs font-medium text-blue-600 hover:text-blue-800 disabled:opacity-50 transition-colors"
                          >
                            {docLoading ? <RefreshCw className="w-3 h-3 animate-spin" /> : <Download className="w-3 h-3" />}
                            {docLoading ? "Loading…" : "Load Documents"}
                          </button>
                        </div>

                        {docError && (
                          <div className="px-4 py-3 text-xs text-red-600 bg-red-50">{docError}</div>
                        )}

                        {docInfo && (
                          <div className="p-4 space-y-3">
                            {/* Order type badge */}
                            <div className="flex items-center gap-2">
                              <span className="text-xs text-slate-500">Order Type</span>
                              <span className={`text-xs font-semibold px-2 py-0.5 rounded-full border ${
                                docInfo.orderType === "FBA"     ? "bg-orange-50 text-orange-700 border-orange-200" :
                                docInfo.orderType === "TikTok"  ? "bg-pink-50 text-pink-700 border-pink-200" :
                                docInfo.orderType === "Ulta"    ? "bg-purple-50 text-purple-700 border-purple-200" :
                                docInfo.orderType === "Walmart" ? "bg-blue-50 text-blue-700 border-blue-200" :
                                docInfo.orderType === "Target"  ? "bg-red-50 text-red-700 border-red-200" :
                                "bg-slate-100 text-slate-600 border-slate-200"
                              }`}>{docInfo.orderType}</span>
                            </div>

                            {docInfo.documents.length === 0 ? (
                              <p className="text-xs text-slate-400 italic">No documents attached</p>
                            ) : (
                              <div className="space-y-2">
                                {docInfo.documents.map((doc) => (
                                  <div key={doc.docId} className="flex items-center justify-between bg-slate-50 rounded-lg px-3 py-2 border border-slate-100">
                                    <div className="flex items-center gap-2 min-w-0">
                                      <span className="text-xs font-mono text-slate-500 uppercase bg-slate-200 px-1.5 py-0.5 rounded">{doc.fileType}</span>
                                      <span className="text-sm text-slate-700 font-medium truncate">{doc.fileName}</span>
                                    </div>
                                    <div className="flex items-center gap-3 flex-shrink-0 ml-2">
                                      {doc.error ? (
                                        <span className="text-xs text-red-500">Error: {doc.error}</span>
                                      ) : (
                                        <span className="text-xs text-slate-500 tabular-nums">
                                          {doc.pageCount != null ? `${doc.pageCount} page${doc.pageCount !== 1 ? "s" : ""}` : "—"}
                                        </span>
                                      )}
                                    </div>
                                  </div>
                                ))}
                              </div>
                            )}
                          </div>
                        )}

                        {!docInfo && !docLoading && !docError && (
                          <p className="text-xs text-slate-400 px-4 py-3">Click &quot;Load Documents&quot; to fetch attached PDFs and detect order type (FBA / TikTok / Ulta…)</p>
                        )}
                      </div>
                    )}

                    {/* ── Task Comment Builder ── */}
                    {editMode && (
                      <div className="border border-slate-200 rounded-xl overflow-hidden">
                        <div className="bg-slate-50 border-b border-slate-200 px-4 py-2.5 flex items-center justify-between">
                          <span className="text-xs font-semibold text-slate-600 uppercase tracking-wide">Task / Work Order</span>
                          {taskItems.length > 0 && (
                            <span className="text-xs text-slate-400 font-mono truncate max-w-xs">
                              → {buildTaskText(taskItems)}
                            </span>
                          )}
                        </div>

                        {/* Add row */}
                        <div className="p-4 flex items-center gap-2">
                          <select
                            value={taskType}
                            onChange={(e) => setTaskType(e.target.value)}
                            className="flex-1 text-sm border border-slate-200 rounded-lg px-2.5 py-1.5 focus:outline-none focus:ring-2 focus:ring-blue-400 bg-white text-slate-800"
                          >
                            {TASK_TYPES.map((t) => (
                              <option key={t} value={t}>{t}</option>
                            ))}
                          </select>
                          <input
                            type="number"
                            min={1}
                            value={taskQty}
                            onChange={(e) => setTaskQty(e.target.value === "" ? "" : Number(e.target.value))}
                            placeholder="Qty"
                            className="w-20 text-sm border border-slate-200 rounded-lg px-2.5 py-1.5 focus:outline-none focus:ring-2 focus:ring-blue-400 bg-white text-right tabular-nums"
                          />
                          <button
                            onClick={addTaskItem}
                            className="text-sm font-medium text-white bg-blue-600 hover:bg-blue-700 px-3 py-1.5 rounded-lg transition-colors whitespace-nowrap"
                          >
                            + Add
                          </button>
                        </div>

                        {/* Added task list */}
                        {taskItems.length > 0 && (
                          <div className="border-t border-slate-100 px-4 pb-3 pt-2 space-y-1.5">
                            {taskItems.map((t) => (
                              <div key={t.type} className="flex items-center justify-between bg-blue-50 border border-blue-100 rounded-lg px-3 py-1.5">
                                <span className="text-sm text-slate-700">{t.type}</span>
                                <div className="flex items-center gap-2">
                                  <span className="text-sm font-semibold tabular-nums text-blue-700">×{t.qty}</span>
                                  <button
                                    onClick={() => removeTaskItem(t.type)}
                                    className="text-slate-400 hover:text-red-500 transition-colors text-xs leading-none"
                                  >✕</button>
                                </div>
                              </div>
                            ))}
                          </div>
                        )}

                        {taskItems.length === 0 && (
                          <p className="text-xs text-slate-400 px-4 pb-3">Select a task type and quantity, then click Add. Tasks will be appended to the comment on save.</p>
                        )}
                      </div>
                    )}

                    {/* Show tasks read-only when not editing */}
                    {!editMode && taskItems.length > 0 && (
                      <div className="text-xs text-slate-400 italic">
                        Pending tasks (unsaved): {buildTaskText(taskItems)}
                      </div>
                    )}
                    {(() => {
                      const src = editMode ? editData : d;
                      const extra = Object.entries(src).filter(([k, v]) =>
                        !SKIP_FIELDS.has(k) && v != null && v !== "" && !Array.isArray(v) && typeof v !== "object"
                      );
                      if (!extra.length) return null;
                      return (
                        <div className="border-t border-slate-100 pt-5">
                          <div className="grid grid-cols-3 gap-4">
                            {extra.map(([k]) => <Field key={k} label={COL_LABELS[k] ?? k} {...ef(k)} />)}
                          </div>
                        </div>
                      );
                    })()}
                  </div>
                )}

                {/* ── Picking tab ── */}
                {activeTab === "picking" && (
                  <div className="p-6 space-y-4">
                    {pickingRows.length === 0 ? (
                      <div className="text-center py-16 text-slate-400">
                        <MapPin className="w-8 h-8 mx-auto mb-3 opacity-40" />
                        <p className="text-sm font-medium">No picking data available</p>
                        <p className="text-xs mt-1">Items will appear after Auto Assign is run in WMS</p>
                      </div>
                    ) : (
                      <>
                        {/* Summary bar */}
                        <div className="flex items-center gap-6 bg-slate-50 rounded-xl px-4 py-3 text-sm">
                          <div>
                            <span className="text-slate-500 text-xs">Total Lines</span>
                            <p className="font-semibold text-slate-800">{pickingRows.length}</p>
                          </div>
                          <div>
                            <span className="text-slate-500 text-xs">Total Qty</span>
                            <p className="font-semibold text-slate-800 tabular-nums">
                              {pickingRows.reduce((s, item) => s + Number(item.qty ?? item.totalQty ?? 0), 0).toLocaleString()}
                            </p>
                          </div>
                          <div>
                            <span className="text-slate-500 text-xs">Assigned</span>
                            <p className="font-semibold text-green-700 tabular-nums">
                              {pickingRows.reduce((s, item) => s + Number(item.assignedQty ?? item.assigned ?? item.qty ?? 0), 0).toLocaleString()}
                            </p>
                          </div>
                          <div>
                            <span className="text-slate-500 text-xs">Remain</span>
                            <p className="font-semibold text-amber-600 tabular-nums">
                              {pickingRows.reduce((s, item) => s + Number(item.remainQty ?? item.remain ?? 0), 0).toLocaleString()}
                            </p>
                          </div>
                          <div className="ml-auto flex items-center gap-2">
                            {pickingSaved ? (
                              <span className="flex items-center gap-1.5 text-xs text-green-700 font-medium bg-green-50 border border-green-200 rounded-lg px-3 py-1.5">
                                <CheckCircle2 className="w-3.5 h-3.5" /> Saved
                              </span>
                            ) : (
                              <button
                                onClick={savePickingRecord}
                                disabled={savingPicking || !supabase}
                                className="flex items-center gap-1.5 text-xs font-medium bg-blue-600 hover:bg-blue-700 disabled:bg-blue-300 text-white rounded-lg px-3 py-1.5 transition-colors"
                              >
                                {savingPicking
                                  ? <RefreshCw className="w-3.5 h-3.5 animate-spin" />
                                  : <Save className="w-3.5 h-3.5" />}
                                {savingPicking ? "Saving…" : "Save Record"}
                              </button>
                            )}
                          </div>
                        </div>

                        {/* Picking table */}
                        <div className="overflow-x-auto rounded-xl border border-slate-200">
                          <table className="w-full text-xs">
                            <thead>
                              <tr className="bg-slate-50 border-b border-slate-200">
                                <th className="px-3 py-2.5 text-left text-slate-500 font-semibold uppercase tracking-wide whitespace-nowrap">#</th>
                                <th className="px-3 py-2.5 text-left text-slate-500 font-semibold uppercase tracking-wide whitespace-nowrap">Location</th>
                                <th className="px-3 py-2.5 text-left text-slate-500 font-semibold uppercase tracking-wide whitespace-nowrap">Occupancy</th>
                                <th className="px-3 py-2.5 text-left text-slate-500 font-semibold uppercase tracking-wide whitespace-nowrap">SKU</th>
                                <th className="px-3 py-2.5 text-left text-slate-500 font-semibold uppercase tracking-wide whitespace-nowrap">Product</th>
                                <th className="px-3 py-2.5 text-left text-slate-500 font-semibold uppercase tracking-wide whitespace-nowrap">Remark</th>
                                <th className="px-3 py-2.5 text-left text-slate-500 font-semibold uppercase tracking-wide whitespace-nowrap">Condition</th>
                                <th className="px-3 py-2.5 text-left text-slate-500 font-semibold uppercase tracking-wide whitespace-nowrap">Lot</th>
                                <th className="px-3 py-2.5 text-left text-slate-500 font-semibold uppercase tracking-wide whitespace-nowrap">Expire</th>
                                <th className="px-3 py-2.5 text-right text-slate-500 font-semibold uppercase tracking-wide whitespace-nowrap">Qty</th>
                                <th className="px-3 py-2.5 text-right text-slate-500 font-semibold uppercase tracking-wide whitespace-nowrap">Assigned</th>
                                <th className="px-3 py-2.5 text-right text-slate-500 font-semibold uppercase tracking-wide whitespace-nowrap">Remain</th>
                                <th className="px-3 py-2.5 text-center text-slate-500 font-semibold uppercase tracking-wide whitespace-nowrap">Status</th>
                              </tr>
                            </thead>
                            <tbody>
                              {pickingRows.map((item, i) => {
                                const isUnassigned = !!item._unassigned;
                                // Readable location from Nm fields (confirmed: zoneNm/aisleNm/bayNm/levelNm/positionNm)
                                const locParts = [
                                  item.zoneNm ?? item.zoneName ?? item.zone ?? "",
                                  item.aisleNm ?? item.aisleName ?? item.aisle ?? "",
                                  item.bayNm ?? item.bayName ?? item.bay ?? "",
                                  item.levelNm ?? item.levelName ?? item.level ?? "",
                                  item.positionNm ?? item.positionName ?? item.position ?? "",
                                ].map(String).filter(Boolean);
                                const location = locParts.length > 0
                                  ? locParts.join("-")
                                  : String(item.location ?? item.locationCode ?? "");
                                const occupancyInfo = getLocationOccupancyInfo(occupancyMap, item as Record<string, unknown>)
                                  || (occupancyMap.get(location.replace(/[-_\s]/g, "").toUpperCase()) ?? "");
                                const qty      = Number(item.qty ?? item.totalQty ?? 0);
                                const assigned = Number(item.assignedQty ?? item.assigned ?? qty);
                                const remain   = Number(item.remainQty ?? item.remain ?? 0);
                                const status   = String(item.status ?? item.itemStatus ?? item.itemCondition ?? "");
                                const isOk     = status.toUpperCase() === "OK" || remain === 0;
                                return (
                                  <tr key={i} className={`border-b border-slate-100 last:border-0 hover:bg-slate-50 ${isUnassigned ? "bg-amber-50/40" : ""}`}>
                                    <td className="px-3 py-2.5 text-slate-400">{i + 1}</td>
                                    <td className="px-3 py-2.5 font-mono text-slate-800 whitespace-nowrap">
                                      {isUnassigned ? (
                                        <span className="text-amber-600 italic">(Unassigned)</span>
                                      ) : (
                                        <span className="flex items-center gap-1">
                                          <MapPin className="w-3 h-3 text-slate-400 flex-shrink-0" />
                                          {location || "-"}
                                        </span>
                                      )}
                                    </td>
                                    <td className="px-3 py-2.5 whitespace-nowrap">
                                      {isUnassigned ? (
                                        <span className="text-slate-300">—</span>
                                      ) : occupancyInfo ? (
                                        <span className="text-xs bg-purple-50 text-purple-700 border border-purple-100 px-2 py-0.5 rounded-full font-medium">
                                          {occupancyInfo}
                                        </span>
                                      ) : (
                                        <span className="text-slate-300">—</span>
                                      )}
                                    </td>
                                    <td className="px-3 py-2.5 font-mono text-slate-700 whitespace-nowrap">{String(item.productSku ?? item.sku ?? "-")}</td>
                                    <td className="px-3 py-2.5 text-slate-600 max-w-[180px] truncate">{String(item.productName ?? item.itemName ?? "-")}</td>
                                    <td className="px-3 py-2.5 text-slate-500 max-w-[120px] truncate">{String(item.etc3 ?? item.remark1 ?? item.remark ?? item.memo ?? "") || <span className="text-slate-300">—</span>}</td>
                                    <td className="px-3 py-2.5 whitespace-nowrap">
                                      {(() => {
                                        const cond = String(item.itemCondition ?? item.condition ?? item.goodsCondition ?? "").trim();
                                        if (!cond) return <span className="text-slate-300">—</span>;
                                        const isGood = cond.toUpperCase() === "GOOD";
                                        return (
                                          <span className={`text-xs font-semibold px-2 py-0.5 rounded-full ${isGood ? "bg-green-100 text-green-700" : "bg-amber-100 text-amber-700"}`}>
                                            {cond}
                                          </span>
                                        );
                                      })()}
                                    </td>
                                    <td className="px-3 py-2.5 font-mono text-slate-600 whitespace-nowrap">{String(item.lotNo ?? item.lot ?? "-")}</td>
                                    <td className="px-3 py-2.5 font-mono text-slate-500 whitespace-nowrap">{String(item.expireDate ?? item.expiryDate ?? "-")}</td>
                                    <td className="px-3 py-2.5 text-right tabular-nums text-slate-800">{qty.toLocaleString()}</td>
                                    <td className="px-3 py-2.5 text-right tabular-nums font-semibold text-green-700">{assigned.toLocaleString()}</td>
                                    <td className={`px-3 py-2.5 text-right tabular-nums font-semibold ${remain > 0 ? "text-amber-600" : "text-slate-300"}`}>{remain.toLocaleString()}</td>
                                    <td className="px-3 py-2.5 text-center">
                                      {isUnassigned ? (
                                        <button
                                          onClick={() => openAssignModal(item)}
                                          className="text-xs font-semibold px-2.5 py-1 rounded-full bg-blue-600 hover:bg-blue-700 text-white transition-colors"
                                        >
                                          Assign
                                        </button>
                                      ) : (
                                        <span className={`text-xs font-semibold px-2 py-0.5 rounded-full ${isOk ? "bg-green-100 text-green-700" : "bg-amber-100 text-amber-700"}`}>
                                          {status || (isOk ? "OK" : "—")}
                                        </span>
                                      )}
                                    </td>
                                  </tr>
                                );
                              })}
                            </tbody>
                            <tfoot>
                              <tr className="bg-slate-50 border-t border-slate-200">
                                <td colSpan={9} className="px-3 py-2.5 text-xs font-semibold text-slate-500 uppercase">Total</td>
                                <td className="px-3 py-2.5 text-right tabular-nums font-bold text-slate-800">
                                  {pickingRows.reduce((s, item) => s + Number(item.qty ?? item.totalQty ?? 0), 0).toLocaleString()}
                                </td>
                                <td className="px-3 py-2.5 text-right tabular-nums font-bold text-green-700">
                                  {pickingRows.reduce((s, item) => s + Number(item.assignedQty ?? item.assigned ?? item.qty ?? 0), 0).toLocaleString()}
                                </td>
                                <td className="px-3 py-2.5 text-right tabular-nums font-bold text-amber-600">
                                  {pickingRows.reduce((s, item) => s + Number(item.remainQty ?? item.remain ?? 0), 0).toLocaleString()}
                                </td>
                                <td />
                              </tr>
                            </tfoot>
                          </table>
                        </div>

                        {/* Raw field debug (shown when location is missing on first item) */}
                        {itemList.length > 0 && !itemList[0].location && !itemList[0].locationCode &&
                          !(itemList[0].zoneName ?? itemList[0].zone) && (
                          <details className="rounded-xl border border-amber-200 bg-amber-50 overflow-hidden">
                            <summary className="px-4 py-2.5 text-xs font-semibold text-amber-700 cursor-pointer select-none">
                              ⚠ Location data missing — click to inspect raw item fields
                            </summary>
                            <div className="px-4 pb-4 pt-2">
                              <p className="text-xs text-amber-600 mb-2">
                                Available fields in item[0]: {Object.keys(itemList[0]).join(", ")}
                              </p>
                              <pre className="bg-slate-900 text-green-400 rounded-lg p-3 text-xs overflow-auto max-h-48">
                                {JSON.stringify(itemList[0], null, 2)}
                              </pre>
                            </div>
                          </details>
                        )}
                      </>
                    )}
                  </div>
                )}

                {/* ── Raw tab ── */}
                {activeTab === "raw" && (
                  <div className="p-6">
                    <pre className="bg-slate-900 text-green-400 rounded-xl p-4 text-xs overflow-auto max-h-[60vh]">
                      {JSON.stringify(d, null, 2)}
                    </pre>
                  </div>
                )}
              </div>
            )}
          </div>
        </div>
      )}

      {/* ── Picking Allocation Modal ── */}
      {allocModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-6">
          <div className="absolute inset-0 bg-black/50" onClick={() => { if (!allocLoading) { setAllocModal(false); setZebraPickStatus(""); setZebraPickError(""); } }} />
          <div className="relative w-full max-w-7xl bg-white shadow-2xl flex flex-col rounded-2xl overflow-hidden" style={{ height: "90vh" }}>

            {/* Modal header */}
            <div className="flex items-center justify-between px-6 py-4 border-b border-slate-200 flex-shrink-0">
              <div className="flex items-center gap-3">
                <div className="w-9 h-9 rounded-xl bg-blue-600 flex items-center justify-center shadow-sm">
                  <ClipboardList className="w-5 h-5 text-white" />
                </div>
                <div>
                  <h2 className="font-bold text-slate-900 text-base">Picking Allocation</h2>
                  {!allocLoading && (
                    <p className="text-xs text-slate-500 mt-0.5">
                      {Object.keys(selectedCodes).filter((k) => selectedCodes[k]).length} orders ·{" "}
                      {allocRows.length} pick lines ·{" "}
                      {allocRows.reduce((s, r) => s + r.totalQty, 0).toLocaleString()} total units
                    </p>
                  )}
                </div>
              </div>
              <div className="flex items-center gap-2">
                {!allocLoading && allocRows.length > 0 && (
                  <>
                    {/* ── Print Ticket dropdown ── */}
                    {ticketSortOpen && (
                      <div className="fixed inset-0 z-40" onClick={() => setTicketSortOpen(false)} />
                    )}
                    <div className="relative">
                      <div className="flex rounded-lg shadow-sm overflow-hidden">
                        {/* Main button — location sort (default) */}
                        <button
                          onClick={() => { setTicketSortOpen(false); printPickingTicket("location"); }}
                          className="flex items-center gap-2 text-sm font-medium text-white bg-slate-700 hover:bg-slate-900 px-3 py-2 transition-colors"
                        >
                          <svg xmlns="http://www.w3.org/2000/svg" className="w-4 h-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><polyline points="6 9 6 2 18 2 18 9"/><path d="M6 18H4a2 2 0 0 1-2-2v-5a2 2 0 0 1 2-2h16a2 2 0 0 1 2 2v5a2 2 0 0 1-2 2h-2"/><rect x="6" y="14" width="12" height="8"/></svg>
                          Print Ticket (PDF)
                        </button>
                        {/* Chevron toggle */}
                        <button
                          onClick={() => setTicketSortOpen((v) => !v)}
                          className="flex items-center px-2 py-2 text-white bg-slate-600 hover:bg-slate-800 border-l border-slate-500 transition-colors"
                          title="Sort options"
                        >
                          <svg xmlns="http://www.w3.org/2000/svg" className="w-3.5 h-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round"><polyline points="6 9 12 15 18 9"/></svg>
                        </button>
                      </div>
                      {/* Dropdown — all options auto-print to default printer (Zebra) */}
                      {ticketSortOpen && (
                        <div className="absolute left-0 top-full mt-1 z-50 bg-white border border-slate-200 rounded-lg shadow-lg overflow-hidden w-64">
                          <div className="px-3 py-1.5 text-[10px] font-semibold text-emerald-600 uppercase tracking-wide bg-emerald-50 border-b border-emerald-100 flex items-center gap-1.5">
                            <svg className="w-3 h-3" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><rect x="2" y="6" width="20" height="12" rx="2"/><path d="M6 12h2m4 0h2m4 0h0"/><path d="M6 16h12" strokeDasharray="2 2"/></svg>
                            Send to Zebra — Combined
                          </div>
                          <button
                            onClick={() => { setTicketSortOpen(false); printPickingTicket("location", "combined", true); }}
                            className="w-full flex items-center gap-2.5 px-3 py-2.5 text-sm text-slate-700 hover:bg-slate-50 transition-colors text-left"
                          >
                            <svg xmlns="http://www.w3.org/2000/svg" className="w-4 h-4 text-slate-400" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><circle cx="12" cy="12" r="10"/><path d="M12 8v4l3 3"/></svg>
                            <div>
                              <div className="font-medium">By Location</div>
                              <div className="text-[10px] text-slate-400">All orders · Aisle → Bay → Level</div>
                            </div>
                          </button>
                          <button
                            onClick={() => { setTicketSortOpen(false); printPickingTicket("sku", "combined", true); }}
                            className="w-full flex items-center gap-2.5 px-3 py-2.5 text-sm text-slate-700 hover:bg-slate-50 transition-colors text-left border-t border-slate-100"
                          >
                            <svg xmlns="http://www.w3.org/2000/svg" className="w-4 h-4 text-slate-400" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><line x1="3" y1="6" x2="21" y2="6"/><line x1="3" y1="12" x2="15" y2="12"/><line x1="3" y1="18" x2="9" y2="18"/></svg>
                            <div>
                              <div className="font-medium">By SKU</div>
                              <div className="text-[10px] text-slate-400">All orders · SKU alphabetical</div>
                            </div>
                          </button>
                          <div className="px-3 py-1.5 text-[10px] font-semibold text-emerald-600 uppercase tracking-wide bg-emerald-50 border-t border-emerald-100 border-b border-emerald-100 flex items-center gap-1.5">
                            <svg className="w-3 h-3" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><rect x="2" y="6" width="20" height="12" rx="2"/><path d="M6 12h2m4 0h2m4 0h0"/><path d="M6 16h12" strokeDasharray="2 2"/></svg>
                            Send to Zebra — Individual
                          </div>
                          <button
                            onClick={() => { setTicketSortOpen(false); printPickingTicket("location", "individual", true); }}
                            className="w-full flex items-center gap-2.5 px-3 py-2.5 text-sm text-slate-700 hover:bg-slate-50 transition-colors text-left"
                          >
                            <svg xmlns="http://www.w3.org/2000/svg" className="w-4 h-4 text-emerald-500" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><circle cx="12" cy="12" r="10"/><path d="M12 8v4l3 3"/></svg>
                            <div>
                              <div className="font-medium">By Location</div>
                              <div className="text-[10px] text-slate-400">One ticket per order</div>
                            </div>
                          </button>
                          <button
                            onClick={() => { setTicketSortOpen(false); printPickingTicket("sku", "individual", true); }}
                            className="w-full flex items-center gap-2.5 px-3 py-2.5 text-sm text-slate-700 hover:bg-slate-50 transition-colors text-left border-t border-slate-100"
                          >
                            <svg xmlns="http://www.w3.org/2000/svg" className="w-4 h-4 text-emerald-500" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><line x1="3" y1="6" x2="21" y2="6"/><line x1="3" y1="12" x2="15" y2="12"/><line x1="3" y1="18" x2="9" y2="18"/></svg>
                            <div>
                              <div className="font-medium">By SKU</div>
                              <div className="text-[10px] text-slate-400">One ticket per order</div>
                            </div>
                          </button>
                          <div className="px-3 py-1.5 text-[10px] font-semibold text-violet-600 uppercase tracking-wide bg-violet-50 border-t border-violet-100 border-b border-violet-100 flex items-center gap-1.5">
                            <svg className="w-3 h-3" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><rect x="3" y="3" width="18" height="18" rx="2"/><path d="M3 9h18M9 21V9"/></svg>
                            Summary Ticket
                          </div>
                          <button
                            onClick={() => { setTicketSortOpen(false); zebraOrderSummary(); }}
                            className="w-full flex items-center gap-2.5 px-3 py-2.5 text-sm text-slate-700 hover:bg-slate-50 transition-colors text-left"
                          >
                            <svg xmlns="http://www.w3.org/2000/svg" className="w-4 h-4 text-violet-500" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/><line x1="16" y1="13" x2="8" y2="13"/><line x1="16" y1="17" x2="8" y2="17"/><polyline points="10 9 9 9 8 9"/></svg>
                            <div>
                              <div className="font-medium">SKU 총수량 요약</div>
                              <div className="text-[10px] text-slate-400">오더별 SKU별 총 수량 · One ticket per order</div>
                            </div>
                          </button>
                        </div>
                      )}
                    </div>
                    <button onClick={printPickingLabels}
                      className="flex items-center gap-2 text-sm font-medium text-white bg-slate-500 hover:bg-slate-700 rounded-lg px-3 py-2 transition-colors shadow-sm">
                      <svg xmlns="http://www.w3.org/2000/svg" className="w-4 h-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><rect x="2" y="7" width="20" height="14" rx="2"/><path d="M16 7V5a2 2 0 0 0-2-2h-4a2 2 0 0 0-2 2v2"/><line x1="12" y1="12" x2="12" y2="16"/><line x1="10" y1="14" x2="14" y2="14"/></svg>
                      Browser Labels
                    </button>
                    <button onClick={exportAllocExcel}
                      className="flex items-center gap-2 text-sm text-slate-600 hover:text-slate-900 border border-slate-200 rounded-lg px-3 py-2 hover:bg-slate-50 transition-colors">
                      <Download className="w-4 h-4" /> Export Excel
                    </button>
                  </>
                )}
                <button onClick={() => { setAllocModal(false); setZebraPickStatus(""); setZebraPickError(""); }} className="text-slate-400 hover:text-slate-700 transition-colors ml-1">
                  <X className="w-5 h-5" />
                </button>
              </div>
            </div>

            {/* Warning: orders with no picking assignment */}
            {allocWarnings.length > 0 && (
              <div className="px-6 py-3 bg-amber-50 border-b border-amber-200 flex-shrink-0">
                <div className="flex items-start gap-2">
                  <AlertTriangle className="w-4 h-4 text-amber-600 flex-shrink-0 mt-0.5" />
                  <div>
                    <p className="text-sm font-semibold text-amber-800">
                      {allocWarnings.length} order{allocWarnings.length > 1 ? "s have" : " has"} no picking assignments — Auto Assign may not have been run yet.
                    </p>
                    <p className="text-xs text-amber-700 mt-1 font-mono">
                      {allocWarnings.join("  ·  ")}
                    </p>
                  </div>
                </div>
              </div>
            )}

            {/* Body */}
            <div className="flex-1 overflow-y-auto">
              {allocLoading ? (
                <div className="flex flex-col items-center justify-center h-full gap-3 text-slate-400">
                  <RefreshCw className="w-8 h-8 animate-spin text-blue-500" />
                  <p className="text-sm font-medium">
                    Fetching picking locations for {Object.keys(selectedCodes).filter((k) => selectedCodes[k]).length} orders…
                  </p>
                  <p className="text-xs">This may take a few seconds</p>
                </div>
              ) : allocRows.length === 0 ? (
                <div className="flex flex-col items-center justify-center h-full gap-3 text-slate-400">
                  <MapPin className="w-10 h-10 opacity-30" />
                  <p className="font-semibold">No picking data found</p>
                  <p className="text-xs">Make sure Auto Assign has been run for all selected orders.</p>
                </div>
              ) : (
                <div className="p-6 space-y-5">
                  {/* Summary cards */}
                  {(() => {
                    const codes = Object.keys(selectedCodes).filter((k) => selectedCodes[k]);
                    const locMap: Record<string, boolean> = {};
                    allocRows.forEach((r) => { locMap[r.location] = true; });
                    const uniqueLocs   = Object.keys(locMap).length;
                    const sharedLines  = allocRows.filter((r) => Object.keys(r.perOrder).length > 1).length;
                    const totalUnits   = allocRows.reduce((s, r) => s + r.totalQty, 0);
                    return (
                      <div className="grid grid-cols-4 gap-4">
                        <div className="bg-slate-50 rounded-xl px-4 py-3 border border-slate-100">
                          <p className="text-xs text-slate-500 mb-1">Orders</p>
                          <p className="text-2xl font-bold text-slate-800">{codes.length}</p>
                        </div>
                        <div className="bg-slate-50 rounded-xl px-4 py-3 border border-slate-100">
                          <p className="text-xs text-slate-500 mb-1">Unique Locations</p>
                          <p className="text-2xl font-bold text-slate-800">{uniqueLocs}</p>
                        </div>
                        <div className={`rounded-xl px-4 py-3 border ${sharedLines > 0 ? "bg-emerald-50 border-emerald-100" : "bg-slate-50 border-slate-100"}`}>
                          <p className={`text-xs mb-1 ${sharedLines > 0 ? "text-emerald-600" : "text-slate-500"}`}>Merged Locations</p>
                          <p className={`text-2xl font-bold ${sharedLines > 0 ? "text-emerald-700" : "text-slate-400"}`}>{sharedLines}</p>
                          {sharedLines > 0 && <p className="text-xs text-emerald-600 mt-0.5">pick lines consolidated</p>}
                        </div>
                        <div className="bg-blue-50 rounded-xl px-4 py-3 border border-blue-100">
                          <p className="text-xs text-blue-600 mb-1">Total Units</p>
                          <p className="text-2xl font-bold text-blue-700">{totalUnits.toLocaleString()}</p>
                        </div>
                      </div>
                    );
                  })()}

                  {/* Order legend */}
                  {(() => {
                    const codes = Object.keys(selectedCodes).filter((k) => selectedCodes[k]);
                    return (
                      <div className="flex flex-wrap gap-2">
                        {codes.map((c, i) => (
                          <span key={c} className="text-xs font-mono bg-slate-100 text-slate-600 border border-slate-200 rounded-lg px-2.5 py-1 flex flex-col gap-0.5">
                            <span className="font-bold text-slate-800"><span className="text-blue-600">#{i + 1}</span> → {shipNoMap[c] || c}</span>
                            {shipNoMap[c] && <span className="text-slate-400 font-medium">{c}</span>}
                          </span>
                        ))}
                      </div>
                    );
                  })()}

                  {/* Picking allocation table */}
                  {(() => {
                    const codes = Object.keys(selectedCodes).filter((k) => selectedCodes[k]);
                    return (
                      <div className="overflow-x-auto rounded-xl border border-slate-200">
                        <table className="w-full text-xs">
                          <thead>
                            <tr className="bg-slate-50 border-b border-slate-200">
                              <th className="px-3 py-2.5 text-left text-slate-500 font-semibold uppercase tracking-wide w-8">#</th>
                              <th className="px-3 py-2.5 text-left text-slate-500 font-semibold uppercase tracking-wide whitespace-nowrap">Location</th>
                              <th className="px-3 py-2.5 text-left text-slate-500 font-semibold uppercase tracking-wide whitespace-nowrap">SKU</th>
                              <th className="px-3 py-2.5 text-left text-slate-500 font-semibold uppercase tracking-wide">Product</th>
                              <th className="px-3 py-2.5 text-left text-slate-500 font-semibold uppercase tracking-wide whitespace-nowrap">Lot</th>
                              <th className="px-3 py-2.5 text-left text-slate-500 font-semibold uppercase tracking-wide whitespace-nowrap">Exp Date</th>
                              {codes.map((c, i) => (
                                <th key={c} className="px-3 py-2.5 text-right text-blue-600 font-semibold uppercase tracking-wide whitespace-nowrap bg-blue-50/60">
                                  #{i + 1}
                                </th>
                              ))}
                              <th className="px-3 py-2.5 text-right text-slate-700 font-bold uppercase tracking-wide whitespace-nowrap bg-slate-100">
                                Total {Object.keys(uomMap).length > 0 && <span className="text-emerald-600">/ CTN</span>}
                              </th>
                            </tr>
                          </thead>
                          <tbody>
                            {allocRows.map((row, i) => {
                              const isShared = Object.keys(row.perOrder).length > 1;
                              const upc_     = uomMap[row.sku] ?? 0;
                              const cartons  = upc_ > 0 ? Math.ceil(row.totalQty / upc_) : null;
                              return (
                                <tr key={row.locationKey} className={`border-b border-slate-100 last:border-0 ${isShared ? "bg-emerald-50/50" : "hover:bg-slate-50"}`}>
                                  <td className="px-3 py-2 text-slate-400 tabular-nums">{i + 1}</td>
                                  <td className="px-3 py-2 font-mono text-slate-800 whitespace-nowrap">
                                    <span className="flex items-center gap-1.5">
                                      <MapPin className="w-3 h-3 text-slate-400 flex-shrink-0" />
                                      {row.location || "—"}
                                      {isShared && (
                                        <span className="text-xs font-semibold text-emerald-600 bg-emerald-100 border border-emerald-200 px-1.5 py-0.5 rounded-full whitespace-nowrap">
                                          merged
                                        </span>
                                      )}
                                    </span>
                                  </td>
                                  <td className="px-3 py-2 font-mono text-slate-700 whitespace-nowrap">{row.sku || "—"}</td>
                                  <td className="px-3 py-2 text-slate-600 max-w-[200px] truncate">{row.productName || "—"}</td>
                                  <td className="px-3 py-2 font-mono text-slate-500 whitespace-nowrap">{row.lot || "—"}</td>
                                  <td className="px-3 py-2 font-mono text-slate-500 whitespace-nowrap">{row.expDate || "—"}</td>
                                  {codes.map((c) => {
                                    const qty = row.perOrder[c];
                                    const ctn = upc_ > 0 && qty != null ? Math.ceil(qty / upc_) : null;
                                    return (
                                      <td key={c} className="px-3 py-2 text-right tabular-nums bg-blue-50/30">
                                        {qty != null ? (
                                          <div>
                                            <span className="font-semibold text-slate-700">{qty.toLocaleString()}</span>
                                            {ctn != null && <div className="text-xs text-emerald-600 font-medium">{ctn} ctn</div>}
                                          </div>
                                        ) : <span className="text-slate-300">—</span>}
                                      </td>
                                    );
                                  })}
                                  <td className="px-3 py-2 text-right tabular-nums bg-slate-100">
                                    <span className="font-bold text-slate-800">{row.totalQty.toLocaleString()}</span>
                                    {cartons != null && (
                                      <div className="text-sm font-bold text-emerald-700">{cartons} CTN</div>
                                    )}
                                    {upc_ > 0 && (
                                      <div className="text-xs text-slate-400">{upc_} ea/ctn</div>
                                    )}
                                  </td>
                                </tr>
                              );
                            })}
                          </tbody>
                          <tfoot>
                            <tr className="border-t-2 border-slate-300 bg-slate-50">
                              <td colSpan={6} className="px-3 py-2.5 text-xs font-bold text-slate-500 uppercase tracking-wide">Total</td>
                              {codes.map((c) => (
                                <td key={c} className="px-3 py-2.5 text-right tabular-nums font-bold text-blue-700 bg-blue-50">
                                  {allocRows.reduce((s, r) => s + (r.perOrder[c] ?? 0), 0).toLocaleString()}
                                </td>
                              ))}
                              <td className="px-3 py-2.5 text-right tabular-nums bg-slate-200">
                                <span className="font-bold text-slate-900">
                                  {allocRows.reduce((s, r) => s + r.totalQty, 0).toLocaleString()} EA
                                </span>
                                {Object.keys(uomMap).length > 0 && (
                                  <div className="text-sm font-bold text-emerald-700">
                                    {allocRows.reduce((s, r) => {
                                      const u = uomMap[r.sku] ?? 0;
                                      return s + (u > 0 ? Math.ceil(r.totalQty / u) : 0);
                                    }, 0)} CTN
                                  </div>
                                )}
                              </td>
                            </tr>
                          </tfoot>
                        </table>
                      </div>
                    );
                  })()}
                </div>
              )}
            </div>
          </div>
        </div>
      )}

      {/* ── Bulk Auto-Assign Modal ── */}
      {bulkAssignModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-6">
          <div className="absolute inset-0 bg-black/50" onClick={() => { if (!bulkAssigning) setBulkAssignModal(false); }} />
          <div className="relative bg-white rounded-2xl shadow-2xl w-full max-w-lg max-h-[80vh] flex flex-col overflow-hidden">
            <div className="flex items-center justify-between px-6 py-4 border-b border-slate-100 flex-shrink-0">
              <div className="flex items-center gap-3">
                <div className="w-9 h-9 rounded-xl bg-emerald-600 flex items-center justify-center shadow-sm">
                  <PackageCheck className="w-5 h-5 text-white" />
                </div>
                <div>
                  <h2 className="text-base font-bold text-slate-900">Bulk Auto-Assign</h2>
                  <p className="text-xs text-slate-500">
                    {bulkAssigning
                      ? `Processing ${bulkAssignProgress.current} / ${bulkAssignProgress.total}…`
                      : `Done — ${bulkAssignProgress.total} orders processed`}
                  </p>
                </div>
              </div>
              {!bulkAssigning && (
                <button onClick={() => { setBulkAssignModal(false); setSelectedCodes({}); loadOrders(); }}
                  className="p-1 text-slate-400 hover:text-slate-700"><X className="w-5 h-5" /></button>
              )}
            </div>

            {/* progress bar */}
            <div className="px-6 py-3 border-b border-slate-100 flex-shrink-0">
              <div className="h-2 bg-slate-100 rounded-full overflow-hidden">
                <div className="h-full bg-emerald-500 rounded-full transition-all"
                  style={{ width: `${bulkAssignProgress.total ? (bulkAssignProgress.current / bulkAssignProgress.total) * 100 : 0}%` }} />
              </div>
              {bulkAssigning && bulkAssignProgress.currentCode && (
                <p className="text-xs text-slate-400 mt-1.5 font-mono">{bulkAssignProgress.currentCode}</p>
              )}
            </div>

            {/* results list */}
            <div className="flex-1 overflow-y-auto px-6 py-3 space-y-2">
              {bulkAssignProgress.results.length === 0 && bulkAssigning && (
                <div className="flex items-center justify-center py-8 gap-2 text-slate-400">
                  <Loader2 className="w-4 h-4 animate-spin" />
                  <span className="text-sm">Starting…</span>
                </div>
              )}
              {bulkAssignProgress.results.map(({ code, assigned, issues }) => (
                <div key={code} className={`rounded-xl px-4 py-3 border ${issues.length === 0 ? "bg-emerald-50 border-emerald-200" : "bg-amber-50 border-amber-200"}`}>
                  <div className="flex items-center justify-between">
                    <span className="font-mono text-xs font-semibold text-slate-700">{code}</span>
                    {issues.length === 0
                      ? <span className="flex items-center gap-1 text-xs font-semibold text-emerald-700"><CheckCircle2 className="w-3.5 h-3.5" /> {assigned} assigned</span>
                      : <span className="flex items-center gap-1 text-xs font-semibold text-amber-700"><AlertTriangle className="w-3.5 h-3.5" /> {assigned} assigned, {issues.length} issue(s)</span>
                    }
                  </div>
                  {issues.length > 0 && (
                    <ul className="mt-1.5 space-y-0.5">
                      {issues.map((iss, ii) => (
                        <li key={ii} className="text-xs text-amber-700 pl-2">• {iss}</li>
                      ))}
                    </ul>
                  )}
                </div>
              ))}
            </div>

            {!bulkAssigning && (
              <div className="px-6 py-4 border-t border-slate-100 flex-shrink-0">
                <button
                  onClick={() => { setBulkAssignModal(false); setSelectedCodes({}); loadOrders(); }}
                  className="w-full h-10 rounded-xl bg-slate-900 text-white text-sm font-semibold hover:bg-slate-700 transition-colors"
                >
                  Close & Refresh
                </button>
              </div>
            )}
          </div>
        </div>
      )}

      {/* ── FBA Label Fill Modal ── */}
      {fbaFillModal && (() => {
        const typeLabel = fbaFillType === "spd" ? "FBA SPD" : fbaFillType === "ltl" ? "FBA LTL" : "ULTA";
        const matchedCount = fbaFillEntries.filter((e) => e.orderCode).length;
        return (
          <div className="fixed inset-0 z-50 flex items-center justify-center p-4">
            <div className="absolute inset-0 bg-black/50" onClick={() => { if (!fbaFillRunning) setFbaFillModal(false); }} />
            <div className="relative bg-white rounded-2xl shadow-2xl w-full max-w-2xl max-h-[85vh] flex flex-col">
              {/* Header */}
              <div className="flex items-center justify-between p-5 border-b border-slate-100">
                <div>
                  <h3 className="font-bold text-slate-900">
                    FBA Label Auto-fill
                    <span className="ml-2 text-xs font-semibold bg-orange-100 text-orange-600 px-2 py-0.5 rounded">{typeLabel}</span>
                  </h3>
                  <p className="text-xs text-slate-500 mt-0.5">{matchedCount} / {fbaFillEntries.length} orders matched</p>
                </div>
                {!fbaFillRunning && (
                  <button onClick={() => setFbaFillModal(false)} className="text-slate-400 hover:text-slate-600"><X className="w-5 h-5" /></button>
                )}
              </div>

              {/* Body */}
              <div className="flex-1 overflow-y-auto p-5 space-y-4">
                {fbaFillLog.length === 0 ? (
                  <>
                    {/* Table */}
                    <table className="w-full text-sm">
                      <thead>
                        <tr className="text-xs text-slate-500 border-b border-slate-100">
                          <th className="text-left pb-2">FBA ID</th>
                          <th className="text-right pb-2">Pages</th>
                          {fbaFillType === "ltl" ? (
                            <>
                              <th className="text-right pb-2 text-blue-700">Labels (p+4)</th>
                              <th className="text-right pb-2 text-emerald-700">Pick Carton</th>
                              <th className="text-right pb-2 text-amber-700">Pallets</th>
                            </>
                          ) : (
                            <>
                              <th className="text-right pb-2 text-blue-700">Labels</th>
                              <th className="text-right pb-2 text-emerald-700">Pick/Pack</th>
                            </>
                          )}
                          <th className="text-left pb-2 pl-4">Order Code</th>
                        </tr>
                      </thead>
                      <tbody>
                        {fbaFillEntries.map((e) => {
                          const pallets = fbaLtlPallets[e.fbaId] ?? 1;
                          return (
                            <tr key={e.fbaId} className={`border-b border-slate-50 ${e.orderCode ? "" : "opacity-40"}`}>
                              <td className="py-1.5 font-mono text-xs">{e.fbaId}</td>
                              <td className="py-1.5 text-right text-slate-500">{e.pages}</td>
                              {fbaFillType === "ltl" ? (
                                <>
                                  <td className="py-1.5 text-right font-bold text-blue-700">{e.pages + 4}</td>
                                  <td className="py-1.5 text-right font-bold text-emerald-700">{e.pages}</td>
                                  <td className="py-1.5 text-right">
                                    <input
                                      type="number"
                                      min={1}
                                      value={pallets}
                                      onChange={(ev) => {
                                        const v = Math.max(1, parseInt(ev.target.value) || 1);
                                        setFbaLtlPallets((prev) => ({ ...prev, [e.fbaId]: v }));
                                      }}
                                      className="w-16 border border-amber-300 rounded-md px-2 py-0.5 text-sm text-center font-bold text-amber-700 focus:outline-none focus:ring-2 focus:ring-amber-400"
                                    />
                                  </td>
                                </>
                              ) : (
                                <>
                                  <td className="py-1.5 text-right font-bold text-blue-700">{e.pages}</td>
                                  <td className="py-1.5 text-right font-bold text-emerald-700">{Math.floor(e.pages / 2)}</td>
                                </>
                              )}
                              <td className="py-1.5 pl-4 font-mono text-xs">
                                {e.orderCode ? <span className="text-slate-800">{e.orderCode}</span> : <span className="text-red-400">No match</span>}
                              </td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  </>
                ) : (
                  <div className="space-y-1">
                    {fbaFillLog.map((line, i) => (
                      <p key={i} className={`text-xs font-mono ${line.includes("✅") ? "text-green-700" : line.includes("❌") ? "text-red-600" : "text-slate-500"}`}>{line}</p>
                    ))}
                  </div>
                )}
              </div>

              {/* Footer */}
              <div className="p-5 border-t border-slate-100 flex justify-end gap-3">
                {!fbaFillRunning && fbaFillLog.length === 0 && (
                  <>
                    <button onClick={() => setFbaFillModal(false)} className="px-4 py-2 text-sm text-slate-600 border border-slate-200 rounded-lg hover:bg-slate-50">Cancel</button>
                    <button
                      onClick={runFbaFill}
                      disabled={matchedCount === 0}
                      className="px-4 py-2 text-sm font-semibold bg-orange-600 hover:bg-orange-700 text-white rounded-lg disabled:opacity-40"
                    >
                      Update {matchedCount} Orders
                    </button>
                  </>
                )}
                {fbaFillRunning && <p className="text-sm text-slate-500 animate-pulse">Updating orders…</p>}
                {!fbaFillRunning && fbaFillLog.length > 0 && (
                  <button onClick={() => setFbaFillModal(false)} className="px-4 py-2 text-sm font-semibold bg-slate-800 text-white rounded-lg">Close</button>
                )}
              </div>
            </div>
          </div>
        );
      })()}

      {/* ── Debug ── */}
      {debugInfo.endpoint && (
        <details className="mt-6 bg-slate-800 rounded-xl p-4 text-xs">
          <summary className="text-slate-400 cursor-pointer select-none">
            Debug · <span className="text-green-400 font-mono">{debugInfo.endpoint}</span>
          </summary>
          <pre className="text-green-400 overflow-auto max-h-60 mt-3">{JSON.stringify(debugInfo.raw, null, 2)}</pre>
        </details>
      )}
    </div>
  );
}
