"use client";

import React, { useEffect, useState, useMemo, useCallback } from "react";
import { useAuth } from "@/contexts/auth-context";
import {
  Receipt,
  RefreshCw,
  Plus,
  Download,
  Trash2,
  ChevronDown,
  ChevronUp,
  CloudDownload,
  CheckCircle2,
  FileText,
  X,
  AlertCircle,
  Table2,
  Upload,
  BarChart3,
  Calculator,
  Building2,
} from "lucide-react";

// Raw WMS orders collected during auto-fetch (shown in Source Data panel)
// WmsSource = alias for the shared WmsSourceData type from billing-calc
type WmsSource = WmsSourceData;

type StorageRow = {
  key: string; // StorageRateKey
  label: string;
  qty15: number;
  qtyLast: number;
  avg: number;
};

// ── Task comment parser ───────────────────────────────────────────────────────
// Parses "existing comment | Labels×5, Picking per Piece×12, Out per Carton×3"
// Returns map of task type → qty
function parseTaskComment(comment: string): Record<string, number> {
  const result: Record<string, number> = {};
  if (!comment) return result;
  // Take the part after the last " | " separator (task section)
  const parts = comment.split(" | ");
  const taskPart = parts[parts.length - 1];
  // Match "TaskName×qty" pairs
  const re = /([^,]+?)×(\d+(?:\.\d+)?)/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(taskPart)) !== null) {
    const type = match[1].trim();
    const qty  = parseFloat(match[2]);
    if (type && !isNaN(qty)) result[type] = (result[type] ?? 0) + qty;
  }
  return result;
}
import ExcelJS from "exceljs";
import {
  buildNewInvoice,
  buildDefaultLineItems,
  applyRateMaster,
  calcLineAmount,
  calcSubtotals,
  calcTotal,
  formatUSD,
  type BillingInvoice,
  type BillingLineItem,
  type CustomerRateMaster,
  type WmsSourceData,
} from "@/lib/billing-calc";
import { BILLING_CATEGORIES, RATE_VERSION } from "@/lib/billing-rates";
import type { BillingCategory } from "@/lib/billing-rates";
import { buildLocationOccupancyLookup, getLocationOccupancyInfo } from "@/lib/wms";

// ─── Helpers ─────────────────────────────────────────────────────────────────

const MONTHS = [
  "January","February","March","April","May","June",
  "July","August","September","October","November","December",
];

function periodLabel(period: string): string {
  const [y, m] = period.split("-");
  return `${MONTHS[Number(m) - 1] ?? m} ${y}`;
}

function currentPeriod(): string {
  const now = new Date();
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}`;
}

const CATEGORY_COLOR: Record<BillingCategory, string> = {
  "Inbound Handling":  "bg-blue-50 border-blue-200 text-blue-800",
  "Storage":           "bg-purple-50 border-purple-200 text-purple-800",
  "Fulfillment B2B":   "bg-emerald-50 border-emerald-200 text-emerald-800",
  "Fulfillment B2C":   "bg-teal-50 border-teal-200 text-teal-800",
  "Return Management": "bg-orange-50 border-orange-200 text-orange-800",
  "Warehouse Labor":   "bg-red-50 border-red-200 text-red-800",
};

// ─── Excel helpers (ExcelJS — styled) ────────────────────────────────────────

// Color palette (ARGB hex, no #)
const C = {
  black:       "FF000000",
  white:       "FFFFFFFF",
  navy:        "FF1B2F55",   // company header bg
  blue:        "FF2E5FA3",   // column header bg
  sectionBg:   "FFBDD7EE",  // numbered section header bg (light blue)
  sectionFont: "FF1B2F55",  // section header text (dark navy)
  teal:        "FF006B6B",  // rate value color
  subtotalBg:  "FFF2F2F2",  // subtotal row bg
  greenBg:     "FF375623",  // grand total bg (dark green)
  rowAlt:      "FFFAFAFA",  // alternate data row bg
  border:      "FFAAAAAA",
};

// 6-column layout: No. | Description | Rate | Unit | Qty | Amount
const COL_WIDTHS_6 = [6, 54, 14, 15, 12, 16];
const NCOLS = 6;
const LAST_COL_LETTER = "F";

function applyBorder(cell: ExcelJS.Cell, style: ExcelJS.BorderStyle = "thin") {
  const color = { argb: C.border };
  cell.border = {
    top: { style, color }, bottom: { style, color },
    left: { style, color }, right: { style, color },
  };
}

function mergeRow(ws: ExcelJS.Worksheet, rowNum: number) {
  ws.mergeCells(`A${rowNum}:${LAST_COL_LETTER}${rowNum}`);
}

/** Build the last day of a "YYYY-MM" period as a readable string */
function periodRange(period: string): string {
  const [y, m] = period.split("-").map(Number);
  const lastDay = new Date(y, m, 0).getDate();
  const month = MONTHS[m - 1] ?? period;
  return `${month} 1 – ${month} ${lastDay}, ${y}`;
}

/** Fill one ExcelJS worksheet with the styled invoice layout */
function fillInvoiceSheet(ws: ExcelJS.Worksheet, invoice: BillingInvoice) {
  ws.columns = COL_WIDTHS_6.map((w) => ({ width: w }));

  // ── Row 1: Company header ──
  const r1 = ws.addRow(["CTK USA, INC."]);
  r1.height = 28;
  mergeRow(ws, r1.number);
  const c1 = r1.getCell(1);
  c1.font = { bold: true, size: 16, color: { argb: C.white }, name: "Calibri" };
  c1.fill = { type: "pattern", pattern: "solid", fgColor: { argb: C.navy } };
  c1.alignment = { vertical: "middle", horizontal: "center" };
  applyBorder(c1, "medium");

  // ── Row 2: Invoice for customer ──
  const r2 = ws.addRow([`Invoice for ${invoice.customer} - ${invoice.customerName || invoice.customer}`]);
  r2.height = 20;
  mergeRow(ws, r2.number);
  const c2 = r2.getCell(1);
  c2.font = { bold: true, size: 12, color: { argb: C.navy } };
  c2.fill = { type: "pattern", pattern: "solid", fgColor: { argb: C.white } };
  c2.alignment = { vertical: "middle", horizontal: "center" };
  applyBorder(c2);

  // ── Row 3: Billing period ──
  const r3 = ws.addRow([`Billing Period: ${periodRange(invoice.period)}`]);
  r3.height = 18;
  mergeRow(ws, r3.number);
  const c3 = r3.getCell(1);
  c3.font = { size: 11, color: { argb: C.black } };
  c3.fill = { type: "pattern", pattern: "solid", fgColor: { argb: C.white } };
  c3.alignment = { vertical: "middle", horizontal: "center" };
  applyBorder(c3);

  // ── Row 1 period dates in G1/H1 ──
  const [spy, spm] = invoice.period.split("-").map(Number);
  ws.getCell("G1").value = new Date(spy, spm - 1, 1);
  ws.getCell("H1").value = new Date(spy, spm, 0);
  ws.getCell("G1").numFmt = "m/d/yyyy";
  ws.getCell("H1").numFmt = "m/d/yyyy";
  ws.getColumn("G").width = 12;
  ws.getColumn("H").width = 12;

  // ── Row 4: Column headers ──
  const hdrRow = ws.addRow(["No.", "Description", "Rate", "Unit", "Qty", "Amount"]);
  hdrRow.height = 18;
  hdrRow.eachCell((cell, col) => {
    cell.font = { bold: true, color: { argb: C.white }, size: 10 };
    cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: C.blue } };
    cell.alignment = {
      vertical: "middle",
      horizontal: col <= 2 ? "center" : "right",
    };
    applyBorder(cell, "medium");
  });

  // ── Category sections ──
  let lineNo = 1;
  let applicableSalesTotal = 0;

  for (const cat of BILLING_CATEGORIES) {
    const catItems = invoice.lineItems.filter((l) => l.category === cat);
    if (catItems.length === 0) continue;

    // Section header row (ALL CAPS)
    const secRow = ws.addRow([cat.toUpperCase()]);
    secRow.height = 16;
    mergeRow(ws, secRow.number);
    const secCell = secRow.getCell(1);
    secCell.font = { bold: true, size: 10, color: { argb: C.sectionFont } };
    secCell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: C.sectionBg } };
    secCell.alignment = { vertical: "middle", indent: 1 };
    applyBorder(secCell, "medium");

    // Data rows — all items including qty=0
    for (const item of catItems) {
      const amt = calcLineAmount(item);
      const rateDisplay = item.costPlus ? "cost+10%" : item.rate;
      const qtyVal = Math.round(item.qty * 100) / 100;
      const qtyFmt = Number.isInteger(qtyVal) ? "#,##0" : "#,##0.00";
      const r = ws.addRow([lineNo, item.description, rateDisplay, item.unit, qtyVal, amt]);
      r.height = 15;

      const isAlt = lineNo % 2 === 0;
      r.eachCell((cell, col) => {
        cell.fill = {
          type: "pattern", pattern: "solid",
          fgColor: { argb: item.qty === 0 ? C.subtotalBg : (isAlt ? C.rowAlt : C.white) },
        };
        cell.font = { size: 10, color: { argb: item.qty === 0 ? C.border : C.black } };
        cell.alignment = { vertical: "middle", horizontal: col <= 2 ? "left" : "right" };
        applyBorder(cell);
      });
      r.getCell(3).font = { size: 10, color: { argb: item.qty === 0 ? C.border : C.teal } };
      if (!item.costPlus) r.getCell(3).numFmt = "$#,##0.00";
      r.getCell(5).numFmt = qtyFmt;
      r.getCell(6).numFmt = "$#,##0.00";
      lineNo++;
    }

    // Subtotal row
    const sub = catItems.reduce((s, i) => s + calcLineAmount(i), 0);
    applicableSalesTotal += sub;
    const subRow = ws.addRow(["", "", "", "", "Subtotal", sub]);
    subRow.height = 15;
    subRow.eachCell((cell, col) => {
      cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: C.subtotalBg } };
      cell.font = { bold: col >= 5, size: 10, color: { argb: C.black } };
      cell.alignment = { vertical: "middle", horizontal: "right" };
      applyBorder(cell);
    });
    subRow.getCell(6).numFmt = "$#,##0.00";
  }

  // ── Grand Total row ──
  const totalRow = ws.addRow(["", "", "", "", "GRAND TOTAL", invoice.total]);
  totalRow.height = 22;
  totalRow.eachCell((cell, col) => {
    cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: C.greenBg } };
    applyBorder(cell, "medium");
    if (col >= 5) {
      cell.font = { bold: true, size: 12, color: { argb: C.white } };
      cell.alignment = { vertical: "middle", horizontal: "right" };
    }
  });
  totalRow.getCell(6).numFmt = "$#,##0.00";

  // ── Applicable Sales row ──
  ws.addRow([]);
  const appRow = ws.addRow(["", "Applicable Sales", "", "", "", applicableSalesTotal]);
  appRow.height = 15;
  appRow.getCell(2).font = { bold: true, size: 10, color: { argb: C.black } };
  appRow.getCell(6).font = { size: 10, color: { argb: C.black } };
  appRow.getCell(6).numFmt = "$#,##0.00";

  // ── Notes ──
  if (invoice.notes) {
    ws.addRow([]);
    const notesRow = ws.addRow(["Notes:", invoice.notes]);
    notesRow.getCell(1).font = { bold: true, size: 10 };
    notesRow.getCell(2).font = { size: 10 };
  }

  // ── Generated timestamp (small, bottom) ──
  ws.addRow([]);
  const genRow = ws.addRow([`Generated: ${new Date().toLocaleDateString("en-US")}   |   Rate Version: ${invoice.rateVersion}`]);
  mergeRow(ws, genRow.number);
  genRow.getCell(1).font = { italic: true, size: 9, color: { argb: C.border } };
}

/** Add raw WMS data sheets to the workbook */
function addRawDataSheets(wb: ExcelJS.Workbook, source: WmsSource) {
  const sheets: { name: string; data: Record<string, unknown>[] }[] = [
    { name: "Inbound Orders", data: source.receiving },
    { name: "B2B Orders",     data: source.b2b },
    { name: "B2C Orders",     data: source.b2c },
    { name: "Returns",        data: source.returns },
  ];

  for (const { name, data } of sheets) {
    if (!data || data.length === 0) continue;
    const ws = wb.addWorksheet(name);

    // Collect all unique keys across rows
    const keys = Array.from(new Set(data.flatMap((r) => Object.keys(r))));
    ws.columns = keys.map((k) => ({ header: k, key: k, width: Math.max(k.length + 2, 14) }));

    // Header row style
    const hdr = ws.getRow(1);
    hdr.height = 16;
    hdr.eachCell((cell) => {
      cell.font = { bold: true, color: { argb: C.white }, size: 10 };
      cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: C.blue } };
      cell.alignment = { vertical: "middle", horizontal: "center" };
      applyBorder(cell, "medium");
    });

    // Data rows
    data.forEach((row, i) => {
      const r = ws.addRow(keys.map((k) => row[k] ?? ""));
      r.eachCell((cell) => {
        cell.fill = {
          type: "pattern", pattern: "solid",
          fgColor: { argb: i % 2 === 0 ? C.white : C.rowAlt },
        };
        cell.font = { size: 10 };
        applyBorder(cell);
      });
    });
  }
}

// ── Rate Table sheet ─────────────────────────────────────────────────────────
function addRateTableSheet(wb: ExcelJS.Workbook) {
  const ws = wb.addWorksheet("Rate Table");
  ws.columns = [{ width: 40 }, { width: 16 }, { width: 22 }];

  const addTitle = (text: string) => {
    const r = ws.addRow([text]);
    r.height = 18;
    ws.mergeCells(`A${r.number}:C${r.number}`);
    Object.assign(r.getCell(1), {
      font: { bold: true, size: 11, color: { argb: C.white } },
      fill: { type: "pattern", pattern: "solid", fgColor: { argb: C.navy } },
      alignment: { horizontal: "center", vertical: "middle" },
    });
    applyBorder(r.getCell(1), "medium");
    return r;
  };
  const addHeader = () => {
    const r = ws.addRow(["Description", "Rate", "Unit"]);
    r.height = 15;
    r.eachCell(c => {
      c.font = { bold: true, size: 10, color: { argb: C.white } };
      c.fill = { type: "pattern", pattern: "solid", fgColor: { argb: C.blue } };
      c.alignment = { horizontal: "center", vertical: "middle" };
      applyBorder(c, "medium");
    });
  };
  const addRow = (desc: string, rate: string, unit: string, shade: boolean) => {
    const r = ws.addRow([desc, rate, unit]);
    r.height = 14;
    const bg = shade ? C.rowAlt : C.white;
    r.eachCell((c, i) => {
      c.fill = { type: "pattern", pattern: "solid", fgColor: { argb: bg } };
      c.font = { size: 10 };
      c.alignment = { horizontal: i === 1 ? "left" : "center", vertical: "middle" };
      applyBorder(c);
    });
  };
  const blank = () => ws.addRow([]);

  // ── 1. Inbound ──
  addTitle("1. Inbound Handling");
  addHeader();
  const inbound = [
    ["Order Processing", "Waived", "per receiving order"],
    ["Standard Inbound — Carton (Small Parcel)", "$2.00", "per carton"],
    ["Standard Inbound — Pallet (LTL/LCL)", "$8.00", "per pallet"],
    ["20' Container (Palletized)", "$150.00", "per container"],
    ["40' Container (Palletized)", "$250.00", "per container"],
    ["40' HC Container (Palletized)", "$300.00", "per container"],
    ["20' Container (Floor Loaded)", "$350.00", "per container"],
    ["40' Container (Floor Loaded)", "$450.00", "per container"],
    ["40' HC Container (Floor Loaded)", "$500.00", "per container"],
    ["Additional Labor (QC / Counting)", "$35.00", "per person/hr"],
  ];
  inbound.forEach((row, i) => addRow(row[0], row[1], row[2], i % 2 === 1));
  blank();

  // ── 2. Storage ──
  addTitle("2. Storage (avg of 15th & last day of month)");
  addHeader();
  const storage = [
    ["Bin (8\"×30\"×12\" / 1.7 cuft)", "$0.52", "per bin/month"],
    ["Shelf (12.75\"×42\"×22\" / 6.8 cuft)", "$2.10", "per shelf/month"],
    ["Carton (16\"×42\"×25.5\" / 9.9 cuft)", "$3.05", "per carton/month"],
    ["Pallet Short (48\"×40\"×35.5\" / 39.4 cuft)", "$12.15", "per pallet/month"],
    ["Pallet Regular (48\"×40\"×73\" / 81.1 cuft)", "$25.00", "per pallet/month"],
    ["Pallet Tall (48\"×40\"×97\" / 107.8 cuft)", "$33.23", "per pallet/month"],
    ["Open Floor", "$50.00", "per spot/month"],
  ];
  storage.forEach((row, i) => addRow(row[0], row[1], row[2], i % 2 === 1));
  blank();

  // ── 3. Fulfillment B2B ──
  addTitle("3. Fulfillment — B2B");
  addHeader();
  const b2b = [
    ["Order Processing", "$4.00", "per order"],
    ["Picking — Piece", "$0.25", "per piece"],
    ["Picking — Full Carton", "$1.25", "per carton"],
    ["Picking — Full Pallet", "$6.50", "per pallet"],
    ["Carton Packing", "$1.25", "per carton/bag"],
    ["Palletizing w/ Stretch Wrap", "$12.00", "per pallet"],
    ["Label", "$0.20", "per label"],
    ["Order Inserts", "$0.10", "per insert"],
  ];
  b2b.forEach((row, i) => addRow(row[0], row[1], row[2], i % 2 === 1));
  blank();

  // ── 4. Fulfillment B2C ──
  addTitle("4. Fulfillment — B2C");
  addHeader();
  const b2c = [
    ["Order Processing (up to 5 picks)", "$2.00", "per order"],
    ["Picking — Piece (after 5th pick)", "$0.20", "per pick"],
    ["Fragile Pack", "$0.25", "per item"],
    ["Order Inserts (BOL, packing list…)", "$0.10", "per insert"],
    ["Label / Shipping Unit", "$0.20", "per label"],
  ];
  b2c.forEach((row, i) => addRow(row[0], row[1], row[2], i % 2 === 1));
  blank();

  // ── 5. Return Management ──
  addTitle("5. Return Management");
  addHeader();
  const returns = [
    ["Return Receiving (incl. Inspection)", "$1.50", "per order"],
    ["Return Restock", "$0.25", "per piece"],
    ["Disposal", "Cost + 10%", ""],
  ];
  returns.forEach((row, i) => addRow(row[0], row[1], row[2], i % 2 === 1));
  blank();

  // ── 6. Warehouse Labor ──
  addTitle("6. Warehouse Labor");
  addHeader();
  const labor = [
    ["Regular Time", "$35.00", "per person/hr"],
    ["Weekday After-Hours (1.5×)", "$52.50", "per person/hr"],
    ["Weekend / Holiday (2×)", "$70.00", "per person/hr"],
  ];
  labor.forEach((row, i) => addRow(row[0], row[1], row[2], i % 2 === 1));

  // Footer note
  blank();
  const note = ws.addRow(["Rate ver. 2026-02-17  |  CTK Rate Offer for STL"]);
  note.getCell(1).font = { italic: true, size: 9, color: { argb: "FF888888" } };
  ws.mergeCells(`A${note.number}:C${note.number}`);
}

// ── OM Subsidy sheet ──────────────────────────────────────────────────────────
// Defaults (update annually)
const OM_SUBSIDY = {
  ficaRate:     0.0765,  // Employer FICA — % of wages
  dental:       31.39,   // fixed monthly
  medical:      542.55,  // fixed monthly
  wcGrossRate:  0.1185,  // WC gross rate (% of wages)
  wcDiscount:   0.4266,  // WC company-wide discount %
  glRate:       0.0186,  // GL applied on (wages + FICA + benefits + WC)
} as const;

type OmRates = {
  wcGrossRate: number; wcDiscount: number; glRate: number;
  dental: number; medical: number;
};

/** Workers Comp = wages × wcGrossRate × (1 − wcDiscount) */
function calcWC(wages: number, r: OmRates) {
  return wages * r.wcGrossRate * (1 - r.wcDiscount);
}
/** GL = (invoiceRevenue + wages + FICA + dental + medical + WC) × glRate */
function calcGL(wages: number, fica: number, dental: number, medical: number, wc: number, r: OmRates, invoiceRevenue = 0) {
  return (invoiceRevenue + wages + fica + dental + medical + wc) * r.glRate;
}

/** Calculate STL OM-subsidy allocation: Charge = (wages + overhead) × allocPct%
 *  invoiceRevenue = sum of all invoice subtotals (inbound+storage+fulfillment+labor+sublease)
 *  used as part of GL insurance base */
function calcStlAlloc(
  omWages: string,
  omAllocPct: string,
  rates?: Partial<OmRates>,
  invoiceRevenue = 0,
): number {
  const S = OM_SUBSIDY;
  const wages = parseFloat(omWages) || 0;
  if (wages <= 0) return 0;
  const r: OmRates = {
    wcGrossRate: rates?.wcGrossRate ?? S.wcGrossRate,
    wcDiscount:  rates?.wcDiscount  ?? S.wcDiscount,
    glRate:      rates?.glRate      ?? S.glRate,
    dental:      rates?.dental      ?? S.dental,
    medical:     rates?.medical     ?? S.medical,
  };
  const fica   = wages * S.ficaRate;
  const wc     = calcWC(wages, r);
  const gl     = calcGL(wages, fica, r.dental, r.medical, wc, r, invoiceRevenue);
  const totalOverhead = fica + r.dental + r.medical + wc + gl;
  const totalCost = wages + totalOverhead;
  const allocPct = Math.max(0, Math.min(100, parseFloat(omAllocPct) || 0));
  return totalCost * (allocPct / 100);
}

type InvoiceSheetRef = { sheetName: string; catSubtotalRowNums: Record<string, number> };

/** Values entered by the user in the OM Subsidy Calculator UI */
type OmSheetInputs = {
  wages:          number;   // Total Taxable Wages
  allocPct:       number;   // % Allocated to STL (0–100)
  dental:         number;   // fixed dental insurance amount
  medical:        number;   // fixed medical insurance amount
  wcGrossRate:    number;   // WC gross rate (0–1, e.g. 0.1185)
  wcDiscount:     number;   // WC discount  (0–1, e.g. 0.4266)
  glRate:         number;   // GL rate       (0–1, e.g. 0.0186)
  invoiceRevenue: number;   // pre-computed invoice revenue base for GL (UI-calculated)
};

function addOmSubsidySheet(wb: ExcelJS.Workbook, _invoiceRefs?: InvoiceSheetRef[], omInputs?: OmSheetInputs) {
  const ws = wb.addWorksheet("OM Subsidy");
  ws.columns = [{ width: 32 }, { width: 14 }, { width: 14 }, { width: 14 }, { width: 12 }, { width: 18 }, { width: 14 }];

  const S = OM_SUBSIDY;
  // Resolve values: use user inputs when provided, fall back to constants
  const iWages          = omInputs?.wages          ?? 0;
  const iAllocPct       = omInputs?.allocPct        ?? 0;
  const iDental         = omInputs?.dental          ?? S.dental;
  const iMedical        = omInputs?.medical         ?? S.medical;
  const iWcGrossRate    = omInputs?.wcGrossRate     ?? S.wcGrossRate;
  const iWcDiscount     = omInputs?.wcDiscount      ?? S.wcDiscount;
  const iGlRate         = omInputs?.glRate          ?? S.glRate;
  // Pre-computed invoice revenue base for GL (matches UI exactly)
  const iInvoiceRevenue = omInputs?.invoiceRevenue  ?? 0;

  // Helpers
  const title = (text: string) => {
    const r = ws.addRow([text]);
    r.height = 22;
    ws.mergeCells(`A${r.number}:G${r.number}`);
    Object.assign(r.getCell(1), {
      font: { bold: true, size: 13, color: { argb: C.white } },
      fill: { type: "pattern", pattern: "solid", fgColor: { argb: C.navy } },
      alignment: { horizontal: "center", vertical: "middle" },
    });
    applyBorder(r.getCell(1), "medium");
  };
  const label = (text: string, indent = false) => {
    const r = ws.addRow([indent ? `    ${text}` : text]);
    r.height = 14;
    r.getCell(1).font = { size: 10, italic: indent };
    return r;
  };
  const dataRow = (desc: string, amount: number | string, pctOf?: number, bold = false, highlight = false) => {
    const pct = typeof pctOf === "number" && typeof amount === "number"
      ? `${((amount / pctOf) * 100).toFixed(2)}%` : "";
    const r = ws.addRow([desc, typeof amount === "number" ? amount : "", pct]);
    r.height = 15;
    const amtCell = r.getCell(2);
    const pctCell = r.getCell(3);
    amtCell.numFmt = '"$"#,##0.00';
    amtCell.alignment = { horizontal: "right" };
    pctCell.alignment = { horizontal: "right" };
    pctCell.font = { size: 10, color: { argb: "FF666666" } };
    r.getCell(1).font = { bold, size: 10 };
    amtCell.font = { bold, size: 10 };
    if (highlight) {
      [1,2,3].forEach(i => {
        r.getCell(i).fill = { type: "pattern", pattern: "solid", fgColor: { argb: C.greenBg } };
        r.getCell(i).font = { bold: true, size: 11, color: { argb: C.white } };
      });
    }
    [1,2,3].forEach(i => applyBorder(r.getCell(i)));
    return r;
  };
  const inputRow = (rowNum: number) => {
    // Highlight the input cell yellow
    const cell = ws.getCell(`B${rowNum}`);
    cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FFFFFF00" } };
    cell.font = { bold: true, size: 11, color: { argb: "FF333333" } };
    cell.border = { top: { style: "medium" }, bottom: { style: "medium" }, left: { style: "medium" }, right: { style: "medium" } };
    const note = ws.getCell(`D${rowNum}`);
    note.value = "← Enter Total Taxable Wages here";
    note.font = { italic: true, size: 9, color: { argb: "FFDD6600" } };
    ws.mergeCells(`D${rowNum}:G${rowNum}`);
  };

  // ── Header ──
  title("Subsidy for OM (Aiden Kim)");
  // Column headers row
  const hdr = ws.addRow(["Description", "Amount", "% of Gross Wage"]);
  hdr.height = 15; hdr.eachCell((c, i) => {
    if (i > 3) return;
    c.font = { bold: true, size: 10, color: { argb: C.white } };
    c.fill = { type: "pattern", pattern: "solid", fgColor: { argb: C.blue } };
    c.alignment = { horizontal: "center" };
    applyBorder(c, "medium");
  });

  // ── Total Taxable Wages — pre-filled from UI ──
  const wageRow = ws.addRow(["Total Taxable Wages", iWages, "100.00%"]);
  wageRow.height = 16;
  wageRow.getCell(1).font = { bold: true, size: 10 };
  wageRow.getCell(2).numFmt = '"$"#,##0.00';
  wageRow.getCell(2).alignment = { horizontal: "right" };
  [1,2,3].forEach(i => applyBorder(wageRow.getCell(i)));
  const wageRowNum = wageRow.number;
  inputRow(wageRowNum); // keep yellow highlight so user can still override

  ws.addRow([]); // blank
  label("Overhead");

  // ── 1. Employer Tax (FICA 7.65%) ──
  const etRow = ws.addRow(["1. Employer Tax (FICA 7.65%)",
    { formula: `ROUND(B${wageRowNum}*${S.ficaRate},2)` },
    { formula: `IF(B${wageRowNum}>0,ROUND(B${wageRowNum}*${S.ficaRate},2)/B${wageRowNum},0)` },
  ]);
  etRow.height = 14;
  etRow.getCell(2).numFmt = '"$"#,##0.00'; etRow.getCell(2).alignment = { horizontal: "right" };
  etRow.getCell(3).numFmt = "0.00%"; etRow.getCell(3).alignment = { horizontal: "right" };
  etRow.getCell(3).font = { size: 10, color: { argb: "FF666666" } };
  [1,2,3].forEach(i => applyBorder(etRow.getCell(i)));
  const etRowNum = etRow.number;

  ws.addRow([]);
  label("2. Benefits");

  // Dental
  const dentalRow = ws.addRow(["    Health Insurance — Dental", iDental,
    { formula: `IF(B${wageRowNum}>0,${iDental}/B${wageRowNum},0)` }]);
  dentalRow.height = 14; dentalRow.getCell(2).numFmt = '"$"#,##0.00';
  dentalRow.getCell(2).alignment = { horizontal: "right" };
  dentalRow.getCell(3).numFmt = "0.00%"; dentalRow.getCell(3).alignment = { horizontal: "right" };
  dentalRow.getCell(3).font = { size: 10, color: { argb: "FF666666" } };
  [1,2,3].forEach(i => applyBorder(dentalRow.getCell(i)));
  const dentalRowNum = dentalRow.number;

  // Medical
  const medRow = ws.addRow(["    Health Insurance — Medical", iMedical,
    { formula: `IF(B${wageRowNum}>0,${iMedical}/B${wageRowNum},0)` }]);
  medRow.height = 14; medRow.getCell(2).numFmt = '"$"#,##0.00';
  medRow.getCell(2).alignment = { horizontal: "right" };
  medRow.getCell(3).numFmt = "0.00%"; medRow.getCell(3).alignment = { horizontal: "right" };
  medRow.getCell(3).font = { size: 10, color: { argb: "FF666666" } };
  [1,2,3].forEach(i => applyBorder(medRow.getCell(i)));
  const medRowNum = medRow.number;

  ws.addRow([]);
  label("3. Insurance");

  // Workers Comp: wages × wcGrossRate × (1 - wcDiscount)
  const wcNetRate = iWcGrossRate * (1 - iWcDiscount);
  const wcRow = ws.addRow([`    Workers Comp (${(iWcGrossRate*100).toFixed(2)}% × ${((1-iWcDiscount)*100).toFixed(2)}%)`,
    { formula: `ROUND(B${wageRowNum}*${wcNetRate.toFixed(6)},2)` },
    { formula: `IF(B${wageRowNum}>0,ROUND(B${wageRowNum}*${wcNetRate.toFixed(6)},2)/B${wageRowNum},0)` },
  ]);
  wcRow.height = 14; wcRow.getCell(2).numFmt = '"$"#,##0.00';
  wcRow.getCell(2).alignment = { horizontal: "right" };
  wcRow.getCell(3).numFmt = "0.00%"; wcRow.getCell(3).alignment = { horizontal: "right" };
  wcRow.getCell(3).font = { size: 10, color: { argb: "FF666666" } };
  [1,2,3].forEach(i => applyBorder(wcRow.getCell(i)));
  const wcRowNum = wcRow.number;

  // General Liability: (invoiceRevenue + wages + FICA + dental + medical + WC) × glRate
  // Use pre-computed invoiceRevenue (same value as UI) — kept static so Excel matches UI exactly
  let appRevRowNum = -1;
  if (iInvoiceRevenue > 0) {
    ws.addRow([]); // spacer
    const appRevInfoRow = ws.addRow(["  ↳ GL Insurance Base includes:"]);
    appRevInfoRow.getCell(1).font = { italic: true, size: 9, color: { argb: "FF888888" } };

    const appRevRow = ws.addRow([
      `    Applicable Revenue (Inbound+Storage+Fulfillment+Labor+Sublease)`,
      iInvoiceRevenue,
    ]);
    appRevRow.height = 14;
    appRevRow.getCell(1).font = { size: 9, italic: true, color: { argb: "FF444444" } };
    appRevRow.getCell(2).numFmt = '"$"#,##0.00'; appRevRow.getCell(2).alignment = { horizontal: "right" };
    appRevRow.getCell(2).font = { size: 9, color: { argb: "FF444444" } };
    [1,2].forEach(i => applyBorder(appRevRow.getCell(i)));
    appRevRowNum = appRevRow.number;
    ws.addRow([]); // spacer
  }

  const glBaseFormula = appRevRowNum > 0
    ? `B${appRevRowNum}+B${wageRowNum}+B${etRowNum}+B${dentalRowNum}+B${medRowNum}+B${wcRowNum}`
    : `B${wageRowNum}+B${etRowNum}+B${dentalRowNum}+B${medRowNum}+B${wcRowNum}`;

  const glLabel = appRevRowNum > 0
    ? `    General Liability (${(iGlRate*100).toFixed(2)}% of revenue+wages+tax+benefits+WC)`
    : `    General Liability (${(iGlRate*100).toFixed(2)}% of wages+tax+benefits+WC)`;

  const glRow = ws.addRow([glLabel,
    { formula: `ROUND((${glBaseFormula})*${iGlRate.toFixed(6)},2)` },
    { formula: `IF(B${wageRowNum}>0,ROUND((${glBaseFormula})*${iGlRate.toFixed(6)},2)/B${wageRowNum},0)` },
  ]);
  glRow.height = 14; glRow.getCell(2).numFmt = '"$"#,##0.00';
  glRow.getCell(2).alignment = { horizontal: "right" };
  glRow.getCell(3).numFmt = "0.00%"; glRow.getCell(3).alignment = { horizontal: "right" };
  glRow.getCell(3).font = { size: 10, color: { argb: "FF666666" } };
  [1,2,3].forEach(i => applyBorder(glRow.getCell(i)));
  const glRowNum = glRow.number;

  ws.addRow([]);

  // Total Overhead
  const ohRow = ws.addRow(["Total Overhead",
    { formula: `SUM(B${etRowNum},B${dentalRowNum},B${medRowNum},B${wcRowNum},B${glRowNum})` },
    { formula: `IF(B${wageRowNum}>0,SUM(B${etRowNum},B${dentalRowNum},B${medRowNum},B${wcRowNum},B${glRowNum})/B${wageRowNum},0)` },
  ]);
  ohRow.height = 15;
  ohRow.getCell(1).font = { bold: true, size: 10 };
  ohRow.getCell(2).numFmt = '"$"#,##0.00'; ohRow.getCell(2).alignment = { horizontal: "right" };
  ohRow.getCell(2).font = { bold: true, size: 10 };
  ohRow.getCell(3).numFmt = "0.00%"; ohRow.getCell(3).alignment = { horizontal: "right" };
  ohRow.getCell(3).font = { bold: true, size: 10, color: { argb: "FF666666" } };
  [1,2,3].forEach(i => applyBorder(ohRow.getCell(i)));
  const ohRowNum = ohRow.number;

  ws.addRow([]);

  // Total Cost
  const tcRow = ws.addRow(["Total Cost",
    { formula: `B${wageRowNum}+B${ohRowNum}` },
  ]);
  tcRow.height = 15;
  tcRow.getCell(1).font = { bold: true, size: 10 };
  tcRow.getCell(2).numFmt = '"$"#,##0.00'; tcRow.getCell(2).alignment = { horizontal: "right" };
  tcRow.getCell(2).font = { bold: true, size: 10 };
  [1,2].forEach(i => applyBorder(tcRow.getCell(i)));
  const tcRowNum = tcRow.number;

  // % Allocated to STL — pre-filled from UI (user can still override in Excel)
  const pctRow = ws.addRow(["% Allocated to STL", iAllocPct / 100]);
  pctRow.height = 14;
  pctRow.getCell(2).numFmt = "0%"; pctRow.getCell(2).alignment = { horizontal: "right" };
  pctRow.getCell(2).fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FFFFFF00" } };
  pctRow.getCell(2).font = { bold: true, size: 10, color: { argb: "FF333333" } };
  [1,2].forEach(i => applyBorder(pctRow.getCell(i)));
  const pctRowNum = pctRow.number;
  const pctNote = ws.getCell(`C${pctRowNum}`);
  pctNote.value = iAllocPct > 0 ? `← Pre-filled: ${iAllocPct}% (editable)` : "← Enter allocation % here";
  pctNote.font = { italic: true, size: 9, color: { argb: "FFDD6600" } };
  ws.mergeCells(`C${pctRowNum}:G${pctRowNum}`);

  // Charge to STL (highlighted)
  const chargeRow = ws.addRow(["Charge to STL",
    { formula: `ROUND(B${tcRowNum}*B${pctRowNum},2)` },
  ]);
  chargeRow.height = 18;
  chargeRow.getCell(2).numFmt = '"$"#,##0.00'; chargeRow.getCell(2).alignment = { horizontal: "right" };
  [1,2].forEach(i => {
    chargeRow.getCell(i).fill = { type: "pattern", pattern: "solid", fgColor: { argb: C.greenBg } };
    chargeRow.getCell(i).font = { bold: true, size: 12, color: { argb: C.white } };
    applyBorder(chargeRow.getCell(i), "medium");
  });

  // Footer note
  ws.addRow([]);
  const fn = ws.addRow(["※ Yellow cells are manual inputs. All other values auto-calculate based on the formulas above."]);
  ws.mergeCells(`A${fn.number}:G${fn.number}`);
  fn.getCell(1).font = { italic: true, size: 9, color: { argb: "FF888888" } };
}

async function downloadWorkbook(wb: ExcelJS.Workbook, filename: string) {
  const buf = await wb.xlsx.writeBuffer();
  const blob = new Blob([buf], {
    type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  a.click();
  URL.revokeObjectURL(url);
}

// ─── Per-customer WMS detail sheets ──────────────────────────────────────────

/** Detect default billing quantities from a raw WMS inbound order */
function parseReceivingComment(comment: string): { pallets: number; cartons: number } | null {
  if (!comment.includes("RECEIVING INFO")) return null;
  const putAway  = comment.match(/Pallets Put Away:\s*(\d+)\s*PLT\s*\/\s*(\d+)\s*CTN/i);
  const received = comment.match(/Pallets Received:\s*(\d+)\s*PLT\s*\/\s*(\d+)\s*CTN/i);
  const m = putAway ?? received;
  if (!m) return null;
  return { pallets: Number(m[1]), cartons: Number(m[2]) };
}

function getInboundDefs(o: Record<string, unknown>): Record<string, number> {
  // COMMENT has actual pallet/carton counts → use directly (no type detection from comment)
  const parsed = parseReceivingComment(String(o.comment ?? ""));
  if (parsed && (parsed.pallets > 0 || parsed.cartons > 0)) {
    const r: Record<string, number> = {};
    if (parsed.pallets > 0) r.inbound_pallet = parsed.pallets;
    if (parsed.cartons > 0) r.inbound_carton = parsed.cartons;
    return r;
  }
  // Fallback: detect container type from inboundType/receiveType field
  const type = String(o.inboundType ?? o.receiveType ?? "").toLowerCase();
  const isContainer = /container|cont/i.test(type);
  if (!isContainer) {
    const v = o.cartonQty ?? o.boxQty ?? o.packageQty ?? o.cartonCount;
    return { inbound_carton: v != null ? Number(v) : 1 };
  }
  const is40hc  = /40.*hc|hc.*40|40hc/i.test(type);
  const is40    = /\b40\b/.test(type) && !is40hc;
  const is20    = /\b20\b/.test(type);
  const isFloor = /floor/i.test(type);
  if (is40hc && isFloor)  return { inbound_40hc_floor: 1 };
  if (is40hc)             return { inbound_40hc_palletized: 1 };
  if (is40 && isFloor)    return { inbound_40ft_floor: 1 };
  if (is40)               return { inbound_40ft_palletized: 1 };
  if (is20 && isFloor)    return { inbound_20ft_floor: 1 };
  if (is20)               return { inbound_20ft_palletized: 1 };
  return { inbound_40ft_palletized: 1 };
}

// ─── Combined (multi-customer) detail sheets ──────────────────────────────────

/** Add a combined B2B sheet (all customers). Customer in col A, data shifted right by 1. */
function addCombinedB2BSheet(
  wb: ExcelJS.Workbook,
  allData: { custCode: string; orders: Record<string, unknown>[]; orderEdits: Record<string, Record<string, number>> }[]
): { sheetName: string } {
  const sheetName = "B2B";
  const ws = wb.addWorksheet(sheetName);
  ws.columns = [
    { width: 14 }, // A: Customer
    { width: 18 }, // B: Order Code
    { width: 22 }, // C: Shipping Order No
    { width: 12 }, // D: Date
    { width: 9  }, // E: SKU Cnt
    { width: 10 }, // F: Total Qty
    { width: 11 }, // G: Pick/Piece
    { width: 12 }, // H: Pick/Carton
    { width: 12 }, // I: Pick/Pallet
    { width: 11 }, // J: Out/Carton
    { width: 11 }, // K: Out/Pallet
    { width: 11 }, // L: Supplies
    { width: 11 }, // M: Packing
    { width: 11 }, // N: Palletize
    { width: 11 }, // O: Labels
    { width: 11 }, // P: Inserts
    { width: 11 }, // Q: Labor Hrs
    { width: 11 }, // R: Labor OT
    { width: 12 }, // S: Labor Wknd
  ];
  const headers = [
    "Customer","Order Code","Shipping Order No","Date","SKU Cnt","Total Qty",
    "Pick/Piece","Pick/Carton","Pick/Pallet",
    "Out/Carton","Out/Pallet","Supplies","Packing✓","Palletize✓",
    "Labels","Inserts","Labor Hrs","Labor OT","Labor Wknd",
  ];
  const hdrRow = ws.addRow(headers);
  hdrRow.height = 16;
  hdrRow.eachCell((cell) => {
    cell.font = { bold: true, color: { argb: C.white }, size: 10 };
    cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: C.blue } };
    cell.alignment = { vertical: "middle", horizontal: "center" };
    applyBorder(cell, "medium");
  });

  let globalRowIdx = 0;
  for (const { custCode, orders, orderEdits } of allData) {
    for (const order of orders) {
      const code    = String(order.shippingOrderCode ?? order.orderCode ?? "");
      const shipNo  = String(order.shippingOrderNo ?? "");
      const date    = String(order.outDate ?? order.deliveryDate ?? order.shippingDate ?? order.outboundDate ?? "");
      const tasks   = parseTaskComment(String(order.comment ?? ""));
      const ov      = orderEdits[code] ?? {};
      const skuCnt  = order.skuCount ?? order.itemCount ?? order.productCount ?? "";
      const totQty  = order.totalQty ?? order.orderQty ?? order.productQty ?? "";

      const pp       = ov["b2b_pick_piece"]    ?? tasks["Picking per Piece"]    ?? 0;
      const pc       = ov["b2b_pick_carton"]   ?? tasks["Picking per Carton"]   ?? 0;
      const ppl      = ov["b2b_pick_pallet"]   ?? tasks["Picking per Pallet"]   ?? 0;
      const oc       = tasks["Out per Carton"] ?? 0;
      const op       = tasks["Out per Pallet"] ?? 0;
      const supplies = tasks["Supplies"]       ?? 0;
      const packing  = ov["b2b_carton_packing"] ?? ((oc > 0 && oc !== pc) ? supplies : 0);
      const palletize = ov["b2b_palletizing"]  ?? (op > 0 && op !== ppl ? op : 0);
      const labels    = ov["b2b_label"]         ?? ((tasks["Labels"] ?? 0) + (tasks["Amazon Labels"] ?? 0) + (tasks["FBA Labeling"] ?? 0));
      const inserts   = ov["b2b_insert"]        ?? (tasks["Inserts"] ?? 0);
      const laborReg  = ov["labor_regular"]     ?? (tasks["Labor Hours"] ?? 0);
      const laborOT   = ov["labor_ot_weekday"]  ?? (tasks["Labor Hours (OT)"] ?? 0);
      const laborWknd = ov["labor_ot_weekend"]  ?? (tasks["Labor Hours (Weekend/Holiday)"] ?? 0);

      const r = ws.addRow([
        custCode, code, shipNo, date, skuCnt, totQty, pp, pc, ppl, oc, op, supplies, packing, palletize,
        labels, inserts, laborReg, laborOT, laborWknd,
      ]);
      r.height = 15;
      r.eachCell((cell, col) => {
        cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: globalRowIdx % 2 === 0 ? C.white : C.rowAlt } };
        cell.font = { size: 10 };
        cell.alignment = { vertical: "middle", horizontal: col <= 4 ? "left" : "right" };
        applyBorder(cell);
      });
      globalRowIdx++;
    }
  }

  // TOTALS row
  const lastDataRow = ws.rowCount;
  if (lastDataRow >= 2) {
    const totRow = ws.addRow([
      "TOTAL", "", "", "", "", "",
      ...["G","H","I","J","K","L","M","N","O","P","Q","R","S"].map(col => ({
        formula: `=SUM(${col}2:${col}${lastDataRow})`, result: 0,
      })),
    ]);
    totRow.height = 16;
    ws.mergeCells(totRow.number, 1, totRow.number, 6);
    totRow.eachCell({ includeEmpty: true }, (cell, col) => {
      cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: C.subtotalBg } };
      cell.font = { bold: true, size: 10, color: { argb: col >= 7 ? "FF1E40AF" : "FF374151" } };
      cell.alignment = { vertical: "middle", horizontal: col <= 6 ? "center" : "right" };
      applyBorder(cell, "medium");
    });
  }

  return { sheetName };
}

/** Add a combined Inbound sheet (all customers). Customer in col A, data shifted right by 1. */
function addCombinedInboundSheet(
  wb: ExcelJS.Workbook,
  allData: { custCode: string; orders: Record<string, unknown>[]; orderEdits: Record<string, Record<string, number>> }[]
): { sheetName: string } {
  const sheetName = "Inbound";
  const ws = wb.addWorksheet(sheetName);
  ws.columns = [
    { width: 14 }, // A: Customer
    { width: 22 }, // B: Order Code
    { width: 24 }, // C: Order No
    { width: 14 }, // D: PO / Ref
    { width: 12 }, // E: In Date
    { width: 8  }, // F: Status
    { width: 20 }, // G: Type
    { width: 10 }, // H: Item Qty
    { width: 9  }, // I: Carton
    { width: 8  }, // J: Pallet
    { width: 8  }, // K: 20'Pal
    { width: 8  }, // L: 40'Pal
    { width: 9  }, // M: 40HC'Pal
    { width: 8  }, // N: 20'Flr
    { width: 8  }, // O: 40'Flr
    { width: 9  }, // P: 40HC'Flr
    { width: 9  }, // Q: Labor Hrs
  ];
  const headers = [
    "Customer","Order Code","Order No","PO / Ref","In Date","Status","Type","Item Qty",
    "Carton","Pallet","20'Pal","40'Pal","40HC'Pal","20'Flr","40'Flr","40HC'Flr","Labor Hrs",
  ];
  const hdr = ws.addRow(headers);
  hdr.height = 17;
  hdr.eachCell((cell, col) => {
    const isBilling = col >= 8;
    cell.font = { bold: true, color: { argb: C.white }, size: 10 };
    cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: isBilling ? C.blue : "FF374151" } };
    cell.alignment = { vertical: "middle", horizontal: col <= 7 ? "left" : "center" };
    applyBorder(cell, "medium");
  });

  const IB_KEYS = [
    "inbound_carton","inbound_pallet",
    "inbound_20ft_palletized","inbound_40ft_palletized","inbound_40hc_palletized",
    "inbound_20ft_floor","inbound_40ft_floor","inbound_40hc_floor",
    "inbound_labor",
  ] as const;

  let globalRowIdx = 0;
  for (const { custCode, orders, orderEdits } of allData) {
    for (const order of orders) {
      const code    = String(order.receiveOrderCode ?? order.orderCode ?? "");
      const orderNo = String(order.inboundOrderNo ?? order.receiveOrderNo ?? order.orderNo ?? "");
      const poRef   = String(order.poNo ?? order.poNumber ?? order.referenceNo ?? "");
      const inDate  = String(order.inDate ?? order.receiveDate ?? order.orderDate ?? "");
      const status  = String(order.status ?? order.orderStatus ?? "");
      const type    = String(order.inboundType ?? order.receiveType ?? "");
      const itemQty = Number(order.totalQty ?? order.itemCount ?? 0);
      const ov      = orderEdits[code] ?? {};
      const defs    = getInboundDefs(order);
      const val     = (key: string) => ov[key] ?? defs[key] ?? 0;

      const r = ws.addRow([
        custCode, code, orderNo, poRef, inDate, status, type,
        itemQty || null,
        val("inbound_carton")          || null,
        val("inbound_pallet")          || null,
        val("inbound_20ft_palletized") || null,
        val("inbound_40ft_palletized") || null,
        val("inbound_40hc_palletized") || null,
        val("inbound_20ft_floor")      || null,
        val("inbound_40ft_floor")      || null,
        val("inbound_40hc_floor")      || null,
        val("inbound_labor")           || null,
      ]);
      r.height = 15;

      const isContainer = /container|cont/i.test(type);
      const rowBg = globalRowIdx % 2 === 0 ? C.white : C.rowAlt;
      const containerBg = "FFF8F9FA";

      r.eachCell({ includeEmpty: true }, (cell, col) => {
        cell.font = { size: 10 };
        cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: isContainer ? containerBg : rowBg } };
        if (col <= 8) {
          cell.alignment = { vertical: "middle", horizontal: col === 8 ? "right" : "left" };
          cell.font = { size: 10, color: { argb: col === 2 ? "FF2563EB" : "FF374151" } };
        } else {
          cell.alignment = { vertical: "middle", horizontal: "right" };
          const key = IB_KEYS[col - 9];
          const isOverridden = key && key in ov;
          const isBlue = col <= 10; // Carton (I) and Pallet (J)
          if (isOverridden) {
            cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FFFEF9C3" } };
            cell.font = { size: 10, bold: true, color: { argb: isBlue ? "FF1D4ED8" : "FF92400E" } };
          } else if (cell.value != null && cell.value !== 0) {
            cell.font = { size: 10, color: { argb: isBlue ? "FF2563EB" : col === 17 ? "FFC2410C" : "FF374151" } };
          } else {
            cell.font = { size: 10, color: { argb: "FFCBD5E1" } };
          }
        }
        applyBorder(cell);
      });
      globalRowIdx++;
    }
  }

  // TOTALS row
  const lastDataRow = ws.rowCount;
  if (lastDataRow >= 2) {
    const totRow = ws.addRow([
      "TOTAL (billed)", "", "", "", "", "", "", "",
      ...["I","J","K","L","M","N","O","P","Q"].map(col => ({
        formula: `=SUM(${col}2:${col}${lastDataRow})`, result: 0,
      })),
    ]);
    totRow.height = 16;
    ws.mergeCells(totRow.number, 1, totRow.number, 8);
    totRow.eachCell({ includeEmpty: true }, (cell, col) => {
      cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FFDBEAFE" } };
      cell.font = { bold: true, size: 10, color: { argb: col >= 9 ? "FF1E40AF" : "FF374151" } };
      cell.alignment = { vertical: "middle", horizontal: col <= 8 ? (col === 1 ? "right" : "left") : "right" };
      applyBorder(cell, "medium");
    });
  }

  return { sheetName };
}

/** Add a combined B2C sheet (all customers). Customer in col A, data shifted right by 1. */
function addCombinedB2CSheet(
  wb: ExcelJS.Workbook,
  allData: { custCode: string; orders: Record<string, unknown>[]; orderEdits: Record<string, Record<string, number>> }[]
): { sheetName: string } {
  const sheetName = "B2C";
  const ws = wb.addWorksheet(sheetName);
  ws.columns = [
    { width: 14 }, // A: Customer
    { width: 18 }, // B: Order Code
    { width: 22 }, // C: Shipping Order No
    { width: 12 }, // D: Date
    { width: 12 }, // E: Total Qty
    { width: 12 }, // F: +1 Order
    { width: 12 }, // G: Extra Picks
    { width: 10 }, // H: Label
    { width: 10 }, // I: Fragile
    { width: 10 }, // J: Inserts
  ];
  const hdrRow = ws.addRow(["Customer", "Order Code", "Shipping Order No", "Date", "Total Qty", "+1 Order", "Extra Picks", "Label", "Fragile", "Inserts"]);
  hdrRow.height = 16;
  hdrRow.eachCell((cell) => {
    cell.font = { bold: true, color: { argb: C.white }, size: 10 };
    cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: C.blue } };
    cell.alignment = { vertical: "middle", horizontal: "center" };
    applyBorder(cell, "medium");
  });

  let globalRowIdx = 0;
  for (const { custCode, orders, orderEdits } of allData) {
    for (const order of orders) {
      const code    = String(order.shippingOrderCode ?? order.orderCode ?? "");
      const shipNo  = String(order.shippingOrderNo ?? "");
      const date    = String(order.outDate ?? order.deliveryDate ?? order.shippingDate ?? "");
      const qty     = Number(order.totalQty ?? order.orderQty ?? 0);
      const tasks   = parseTaskComment(String(order.comment ?? ""));
      const ov      = orderEdits[code] ?? {};
      const extra   = ov["b2c_extra_pick"] ?? Math.max(0, qty - 5);
      const label   = ov["b2c_label"]      ?? Math.max(1, (tasks["Labels"] ?? 0) + (tasks["Amazon Labels"] ?? 0) + (tasks["FBA Labeling"] ?? 0));
      const fragile = ov["b2c_fragile"]    ?? ((tasks["Fragile Pack"] ?? 0) + (tasks["Fragile"] ?? 0));
      const insert  = ov["b2c_insert"]     ?? (tasks["Inserts"] ?? 0);
      const r = ws.addRow([custCode, code, shipNo, date, qty, 1, extra, label, fragile, insert]);
      r.height = 15;
      r.eachCell((cell, col) => {
        cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: globalRowIdx % 2 === 0 ? C.white : C.rowAlt } };
        cell.font = { size: 10 };
        cell.alignment = { vertical: "middle", horizontal: col <= 4 ? "left" : "right" };
        applyBorder(cell);
      });
      globalRowIdx++;
    }
  }

  // TOTALS row
  const lastDataRow = ws.rowCount;
  if (lastDataRow >= 2) {
    const totRow = ws.addRow([
      "TOTAL", "", "", "",
      { formula: `=SUM(E2:E${lastDataRow})`, result: 0 },
      { formula: `=SUM(F2:F${lastDataRow})`, result: 0 },
      { formula: `=SUM(G2:G${lastDataRow})`, result: 0 },
      { formula: `=SUM(H2:H${lastDataRow})`, result: 0 },
      { formula: `=SUM(I2:I${lastDataRow})`, result: 0 },
      { formula: `=SUM(J2:J${lastDataRow})`, result: 0 },
    ]);
    totRow.height = 16;
    ws.mergeCells(totRow.number, 1, totRow.number, 4);
    totRow.eachCell({ includeEmpty: true }, (cell, col) => {
      cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: C.subtotalBg } };
      cell.font = { bold: true, size: 10, color: { argb: col >= 5 ? "FF1E40AF" : "FF374151" } };
      cell.alignment = { vertical: "middle", horizontal: col <= 4 ? "center" : "right" };
      applyBorder(cell, "medium");
    });
  }

  return { sheetName };
}

/** Add a [CustCode]_B2B sheet and return { sheetName, rowCount } */
function addB2BDetailSheet(
  wb: ExcelJS.Workbook,
  custCode: string,
  orders: Record<string, unknown>[],
  orderEdits: Record<string, Record<string, number>>,
  sheetNameOverride?: string
): { sheetName: string; rowCount: number } {
  const sheetName = (sheetNameOverride ?? `${custCode}_B2B`).slice(0, 31);
  const ws = wb.addWorksheet(sheetName);
  ws.columns = [
    { width: 18 }, // A: Order Code
    { width: 12 }, // B: Date
    { width: 9  }, // C: SKU Cnt
    { width: 10 }, // D: Total Qty
    { width: 11 }, // E: Pick/Piece
    { width: 12 }, // F: Pick/Carton
    { width: 12 }, // G: Pick/Pallet
    { width: 11 }, // H: Out/Carton (ref)
    { width: 11 }, // I: Out/Pallet (ref)
    { width: 11 }, // J: Supplies (ref)
    { width: 11 }, // K: Packing
    { width: 11 }, // L: Palletize
    { width: 11 }, // M: Labels
    { width: 11 }, // N: Inserts
    { width: 11 }, // O: Labor Hrs
    { width: 11 }, // P: Labor OT
    { width: 12 }, // Q: Labor Wknd
  ];
  const headers = [
    "Order Code","Date","SKU Cnt","Total Qty","Pick/Piece","Pick/Carton","Pick/Pallet",
    "Out/Carton","Out/Pallet","Supplies","Packing✓","Palletize✓",
    "Labels","Inserts","Labor Hrs","Labor OT","Labor Wknd",
  ];
  const hdrRow = ws.addRow(headers);
  hdrRow.height = 16;
  hdrRow.eachCell((cell) => {
    cell.font = { bold: true, color: { argb: C.white }, size: 10 };
    cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: C.blue } };
    cell.alignment = { vertical: "middle", horizontal: "center" };
    applyBorder(cell, "medium");
  });

  let rowIdx = 0;
  for (const order of orders) {
    const code   = String(order.shippingOrderCode ?? order.orderCode ?? "");
    const date   = String(order.outDate ?? order.deliveryDate ?? order.shippingDate ?? order.outboundDate ?? "");
    const tasks  = parseTaskComment(String(order.comment ?? ""));
    const ov     = orderEdits[code] ?? {};
    const skuCnt = order.skuCount ?? order.itemCount ?? order.productCount ?? "";
    const totQty = order.totalQty ?? order.orderQty ?? order.productQty ?? "";

    const pp       = ov["b2b_pick_piece"]    ?? tasks["Picking per Piece"]    ?? 0;
    const pc       = ov["b2b_pick_carton"]   ?? tasks["Picking per Carton"]   ?? 0;
    const ppl      = ov["b2b_pick_pallet"]   ?? tasks["Picking per Pallet"]   ?? 0;
    const oc       = tasks["Out per Carton"] ?? 0;
    const op       = tasks["Out per Pallet"] ?? 0;
    const supplies = tasks["Supplies"]       ?? 0;

    // Packing: only when oc > 0 && oc !== pc (repacking) → supplies qty (matches UI logic)
    const packing  = ov["b2b_carton_packing"] ?? ((oc > 0 && oc !== pc) ? supplies : 0);
    // Palletizing: op > 0 && op !== ppl
    const palletize = ov["b2b_palletizing"]  ?? (op > 0 && op !== ppl ? op : 0);
    const labels    = ov["b2b_label"]         ?? ((tasks["Labels"] ?? 0) + (tasks["Amazon Labels"] ?? 0) + (tasks["FBA Labeling"] ?? 0));
    const inserts   = ov["b2b_insert"]        ?? (tasks["Inserts"] ?? 0);
    const laborReg  = ov["labor_regular"]     ?? (tasks["Labor Hours"] ?? 0);
    const laborOT   = ov["labor_ot_weekday"]  ?? (tasks["Labor Hours (OT)"] ?? 0);
    const laborWknd = ov["labor_ot_weekend"]  ?? (tasks["Labor Hours (Weekend/Holiday)"] ?? 0);

    const r = ws.addRow([
      code, date, skuCnt, totQty, pp, pc, ppl, oc, op, supplies, packing, palletize,
      labels, inserts, laborReg, laborOT, laborWknd,
    ]);
    r.height = 15;
    r.eachCell((cell, col) => {
      cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: rowIdx % 2 === 0 ? C.white : C.rowAlt } };
      cell.font = { size: 10 };
      cell.alignment = { vertical: "middle", horizontal: col <= 2 ? "left" : "right" };
      applyBorder(cell);
    });
    rowIdx++;
  }
  return { sheetName, rowCount: orders.length };
}

/**
 * Add a [CustCode]_Inbound sheet — mirrors the UI editing table exactly.
 * Columns: A=OrderCode  B=PO/Ref  C=InDate  D=Status  E=Type  F=ItemQty
 *          G=Carton  H=Pallet  I=20'Pal  J=40'Pal  K=40HC'Pal
 *          L=20'Flr  M=40'Flr  N=40HC'Flr  O=LaborHrs
 * The invoice qty cells reference SUM() of the corresponding column.
 */
function addInboundDetailSheet(
  wb: ExcelJS.Workbook,
  custCode: string,
  orders: Record<string, unknown>[],
  orderEdits: Record<string, Record<string, number>> = {},
  sheetNameOverride?: string
): { sheetName: string; rowCount: number; dataEndRow: number } {
  const sheetName = (sheetNameOverride ?? `${custCode}_Inbound`).slice(0, 31);
  const ws = wb.addWorksheet(sheetName);

  // Column widths: A–G info, H–P billing quantities
  ws.columns = [
    { width: 22 }, // A: Order Code
    { width: 24 }, // B: Order No
    { width: 14 }, // C: PO / Ref
    { width: 12 }, // D: In Date
    { width: 8  }, // E: Status
    { width: 20 }, // F: Type
    { width: 10 }, // G: Item Qty
    { width: 9  }, // H: Carton
    { width: 8  }, // I: Pallet
    { width: 8  }, // J: 20'Pal
    { width: 8  }, // K: 40'Pal
    { width: 9  }, // L: 40HC'Pal
    { width: 8  }, // M: 20'Flr
    { width: 8  }, // N: 40'Flr
    { width: 9  }, // O: 40HC'Flr
    { width: 9  }, // P: Labor Hrs
  ];

  // ── Header row ──
  const headers = [
    "Order Code","Order No","PO / Ref","In Date","Status","Type","Item Qty",
    "Carton","Pallet","20'Pal","40'Pal","40HC'Pal","20'Flr","40'Flr","40HC'Flr","Labor Hrs",
  ];
  const hdr = ws.addRow(headers);
  hdr.height = 17;
  hdr.eachCell((cell, col) => {
    const isBilling = col >= 8;
    cell.font = { bold: true, color: { argb: C.white }, size: 10 };
    cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: isBilling ? C.blue : "FF374151" } };
    cell.alignment = { vertical: "middle", horizontal: col <= 7 ? "left" : "center" };
    applyBorder(cell, "medium");
  });

  // ── Data rows ──
  const IB_KEYS = [
    "inbound_carton","inbound_pallet",
    "inbound_20ft_palletized","inbound_40ft_palletized","inbound_40hc_palletized",
    "inbound_20ft_floor","inbound_40ft_floor","inbound_40hc_floor",
    "inbound_labor",
  ] as const;

  let rowIdx = 0;
  for (const order of orders) {
    const code    = String(order.receiveOrderCode ?? order.orderCode ?? "");
    const orderNo = String(order.inboundOrderNo ?? order.receiveOrderNo ?? order.orderNo ?? "");
    const poRef   = String(order.poNo ?? order.poNumber ?? order.referenceNo ?? "");
    const inDate  = String(order.inDate ?? order.receiveDate ?? order.orderDate ?? "");
    const status  = String(order.status ?? order.orderStatus ?? "");
    const type    = String(order.inboundType ?? order.receiveType ?? "");
    const itemQty = Number(order.totalQty ?? order.itemCount ?? 0);

    const ov   = orderEdits[code] ?? {};
    const defs = getInboundDefs(order);
    const val  = (key: string) => ov[key] ?? defs[key] ?? 0;

    const r = ws.addRow([
      code, orderNo, poRef, inDate, status, type,
      itemQty || null,
      val("inbound_carton")          || null,
      val("inbound_pallet")          || null,
      val("inbound_20ft_palletized") || null,
      val("inbound_40ft_palletized") || null,
      val("inbound_40hc_palletized") || null,
      val("inbound_20ft_floor")      || null,
      val("inbound_40ft_floor")      || null,
      val("inbound_40hc_floor")      || null,
      val("inbound_labor")           || null,
    ]);
    r.height = 15;

    const isContainer = /container|cont/i.test(type);
    const rowBg = rowIdx % 2 === 0 ? C.white : C.rowAlt;
    const containerBg = "FFF8F9FA";

    r.eachCell({ includeEmpty: true }, (cell, col) => {
      cell.font = { size: 10 };
      cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: isContainer ? containerBg : rowBg } };
      if (col <= 7) {
        cell.alignment = { vertical: "middle", horizontal: col === 7 ? "right" : "left" };
        cell.font = { size: 10, color: { argb: col === 1 ? "FF2563EB" : "FF374151" } };
      } else {
        cell.alignment = { vertical: "middle", horizontal: "right" };
        const key = IB_KEYS[col - 8];
        const isOverridden = key && key in ov;
        const isBlue = col <= 9; // Carton (H) and Pallet (I)
        if (isOverridden) {
          cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FFFEF9C3" } };
          cell.font = { size: 10, bold: true, color: { argb: isBlue ? "FF1D4ED8" : "FF92400E" } };
        } else if (cell.value != null && cell.value !== 0) {
          cell.font = { size: 10, color: { argb: isBlue ? "FF2563EB" : col === 16 ? "FFC2410C" : "FF374151" } };
        } else {
          cell.font = { size: 10, color: { argb: "FFCBD5E1" } };
        }
      }
      applyBorder(cell);
    });
    rowIdx++;
  }

  // ── Total row ──
  const lastDataRow = 1 + orders.length; // header is row 1
  const totalRow = ws.addRow([
    "TOTAL (billed)", "", "", "", "", "", "",
    ...IB_KEYS.map((_, i) => ({
      formula: `=SUM(${String.fromCharCode(72 + i)}2:${String.fromCharCode(72 + i)}${lastDataRow})`,
      result: 0,
    })),
  ]);
  totalRow.height = 16;
  totalRow.eachCell({ includeEmpty: true }, (cell, col) => {
    cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FFDBEAFE" } };
    cell.font = { bold: true, size: 10, color: { argb: col >= 8 ? "FF1E40AF" : "FF374151" } };
    cell.alignment = { vertical: "middle", horizontal: col <= 7 ? (col === 1 ? "right" : "left") : "right" };
    applyBorder(cell, "medium");
  });
  // Merge label cells A–G in total row
  ws.mergeCells(totalRow.number, 1, totalRow.number, 7);

  // lastDataRow = row number of the last data row (= header row 1 + N data rows)
  // Used by getQtyFormula so SUM stops before the TOTAL row
  return { sheetName, rowCount: orders.length, dataEndRow: lastDataRow };
}

/** Add a [CustCode]_B2C sheet */
function addB2CDetailSheet(
  wb: ExcelJS.Workbook,
  custCode: string,
  orders: Record<string, unknown>[],
  sheetNameOverride?: string,
  orderEdits: Record<string, Record<string, number>> = {}
): { sheetName: string; rowCount: number } {
  const sheetName = (sheetNameOverride ?? `${custCode}_B2C`).slice(0, 31);
  const ws = wb.addWorksheet(sheetName);
  ws.columns = [
    { width: 18 }, // A: Order Code
    { width: 12 }, // B: Date
    { width: 12 }, // C: SKU Qty
    { width: 12 }, // D: Total Qty
    { width: 12 }, // E: +1 Order
    { width: 12 }, // F: Extra Picks
    { width: 10 }, // G: Label
    { width: 10 }, // H: Fragile
    { width: 10 }, // I: Inserts
  ];
  const hdrRow = ws.addRow(["Order Code", "Date", "SKU Qty", "Total Qty", "+1 Order", "Extra Picks", "Label", "Fragile", "Inserts"]);
  hdrRow.height = 16;
  hdrRow.eachCell((cell) => {
    cell.font = { bold: true, color: { argb: C.white }, size: 10 };
    cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: C.blue } };
    cell.alignment = { vertical: "middle", horizontal: "center" };
    applyBorder(cell, "medium");
  });

  let rowIdx = 0;
  for (const order of orders) {
    const code    = String(order.shippingOrderCode ?? order.orderCode ?? "");
    const date    = String(order.outDate ?? order.deliveryDate ?? order.shippingDate ?? "");
    const qty     = Number(order.totalQty ?? order.orderQty ?? 0);
    const skuQty  = Number(order.skuQty ?? order.skuCount ?? order.productCount ?? order.productQty ?? order.itemCount ?? 0) || "";
    const tasks   = parseTaskComment(String(order.comment ?? ""));
    const ov      = orderEdits[code] ?? {};
    const extra   = ov["b2c_extra_pick"] ?? Math.max(0, qty - 5);
    const label   = ov["b2c_label"]      ?? 1;
    const fragile = ov["b2c_fragile"]   ?? ((tasks["Fragile Pack"] ?? 0) + (tasks["Fragile"] ?? 0));
    const insert  = ov["b2c_insert"]    ?? (tasks["Inserts"] ?? 0);
    const r = ws.addRow([code, date, skuQty, qty, 1, extra, label, fragile, insert]);
    r.height = 15;
    r.eachCell((cell, col) => {
      cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: rowIdx % 2 === 0 ? C.white : C.rowAlt } };
      cell.font = { size: 10 };
      cell.alignment = { vertical: "middle", horizontal: col <= 2 ? "left" : "right" };
      applyBorder(cell);
    });
    rowIdx++;
  }
  return { sheetName, rowCount: orders.length };
}

/** Full raw inventory_history row, enriched with occupancy type */
type StorageRawRow = {
  location:      string;
  locationType:  string;    // computed from occupancy lookup
  sku:           string;
  product_name:  string | null;
  qty:           number;
  available_qty: number | null;
  lot:           string | null;
  expire_date:   string | null;
  customer_code?:  string;
  warehouse_code?: string;
};

/** Add a raw-inventory sheet (SKU/qty evidence) for one storage snapshot */
function addStorageRawSheet(
  wb: ExcelJS.Workbook,
  date: string,
  rawRows: StorageRawRow[]
): string {
  const name = `StorageRaw_${date}`.slice(0, 31);
  const ws = wb.addWorksheet(name);
  // 11 columns: # | Customer | Warehouse | Location | Type | SKU | Product Name | Qty | Avail Qty | Lot | Expire Date
  ws.columns = [
    { width: 5  }, // #
    { width: 14 }, // Customer
    { width: 12 }, // Warehouse
    { width: 22 }, // Location
    { width: 18 }, // Type
    { width: 22 }, // SKU
    { width: 30 }, // Product Name
    { width: 8  }, // Qty
    { width: 10 }, // Avail Qty
    { width: 14 }, // Lot
    { width: 14 }, // Expire Date
  ];

  // Date label row (merged A:K)
  const dateRow = ws.addRow([date]);
  ws.mergeCells(`A${dateRow.number}:K${dateRow.number}`);
  dateRow.getCell(1).font = { bold: true, size: 10, color: { argb: C.navy } };
  dateRow.getCell(1).alignment = { horizontal: "center" };
  dateRow.height = 14;

  // Column headers
  const hdr = ws.addRow([
    "#", "Customer", "Warehouse", "Location", "Type",
    "SKU", "Product Name", "Qty", "Avail Qty", "Lot", "Expire Date",
  ]);
  hdr.height = 16;
  hdr.eachCell((cell) => {
    cell.font = { bold: true, color: { argb: C.white }, size: 10 };
    cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: C.blue } };
    cell.alignment = { vertical: "middle", horizontal: "center" };
    applyBorder(cell, "medium");
  });

  // Sort: customer → type → location → SKU
  const sorted = [...rawRows].sort(
    (a, b) =>
      (a.customer_code ?? "").localeCompare(b.customer_code ?? "") ||
      a.locationType.localeCompare(b.locationType) ||
      a.location.localeCompare(b.location) ||
      a.sku.localeCompare(b.sku)
  );
  sorted.forEach((item, i) => {
    const r = ws.addRow([
      i + 1,
      item.customer_code  ?? "",
      item.warehouse_code ?? "",
      item.location,
      item.locationType,
      item.sku,
      item.product_name ?? "",
      item.qty,
      item.available_qty ?? "",
      item.lot ?? "",
      item.expire_date ?? "",
    ]);
    r.height = 14;
    r.eachCell((cell, col) => {
      cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: i % 2 === 0 ? C.white : C.rowAlt } };
      cell.font = { size: 10 };
      cell.alignment = { vertical: "middle", horizontal: "left" };
      if (col === 1) cell.alignment = { horizontal: "center" };
      if (col === 8 || col === 9) { cell.alignment = { horizontal: "right" }; cell.numFmt = "#,##0"; }
      applyBorder(cell);
    });
  });

  // Total row
  const totQty = sorted.reduce((s, r) => s + r.qty, 0);
  const totRow = ws.addRow(["", `Total: ${sorted.length} rows`, "", "", "", "", "", totQty, "", "", ""]);
  totRow.height = 15;
  totRow.eachCell((cell, col) => {
    cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: C.subtotalBg } };
    cell.font = { bold: true, size: 10 };
    if (col === 8) { cell.numFmt = "#,##0"; cell.alignment = { horizontal: "right" }; }
    applyBorder(cell, "medium");
  });

  return name;
}

/** Add Storage snapshot sheets to the workbook, labeled with the actual dates used */
function addInventoryDetailSheets(
  wb: ExcelJS.Workbook,
  storageRows: StorageRow[],
  date1 = "Date 1",
  date2 = "Date 2",
  rawRows15?: StorageRawRow[],
  rawRowsLast?: StorageRawRow[],
  sheetPrefix = ""   // e.g. "FCOKR_" to namespace per-customer sheets
): { avgSheetName: string; snap1SheetName: string; snap2SheetName: string } {
  // Truncate date labels to fit Excel 31-char sheet name limit
  const snap1Name = `${sheetPrefix}Storage_${date1}`.slice(0, 31);
  const snap2Name = `${sheetPrefix}Storage_${date2}`.slice(0, 31);
  const avgSheetName = `${sheetPrefix}Storage_Avg`.slice(0, 31);

  // Helper: add a snapshot sheet with totals row
  function addSnapSheet(name: string, colHeader: string, getQty: (r: StorageRow) => number) {
    const ws = wb.addWorksheet(name);
    ws.columns = [{ width: 24 }, { width: 14 }];

    // Date label header row
    const dateRow = ws.addRow([colHeader]);
    dateRow.height = 14;
    ws.mergeCells(`A${dateRow.number}:B${dateRow.number}`);
    dateRow.getCell(1).font = { bold: true, size: 10, color: { argb: C.navy } };
    dateRow.getCell(1).alignment = { horizontal: "center" };

    // Column header
    const hdr = ws.addRow(["Location Type", "Qty"]);
    hdr.height = 16;
    hdr.eachCell((cell) => {
      cell.font = { bold: true, color: { argb: C.white }, size: 10 };
      cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: C.blue } };
      cell.alignment = { vertical: "middle", horizontal: "center" };
      applyBorder(cell, "medium");
    });

    let total = 0;
    STORAGE_TEMPLATE_ROWS.forEach((tmpl, i) => {
      const found = storageRows.find(r => r.key === tmpl.key);
      const qty = found ? getQty(found) : 0;
      total += qty;
      const r = ws.addRow([tmpl.label, qty]);
      r.height = 15;
      r.eachCell((cell, col) => {
        cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: i % 2 === 0 ? C.white : C.rowAlt } };
        cell.font = { size: 10, color: { argb: qty === 0 ? C.border : C.black } };
        cell.alignment = { vertical: "middle", horizontal: col === 1 ? "left" : "right" };
        applyBorder(cell);
      });
      r.getCell(2).numFmt = "#,##0";
    });

    // Total row
    const totRow = ws.addRow(["TOTAL", total]);
    totRow.height = 16;
    totRow.eachCell((cell, col) => {
      cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: C.subtotalBg } };
      cell.font = { bold: true, size: 10 };
      cell.alignment = { vertical: "middle", horizontal: col === 1 ? "left" : "right" };
      applyBorder(cell, "medium");
    });
    totRow.getCell(2).numFmt = "#,##0";
  }

  addSnapSheet(snap1Name, date1, r => r.qty15);
  addSnapSheet(snap2Name, date2, r => r.qtyLast);

  // Storage_Avg: references snap sheets + total row
  const wsAvg = wb.addWorksheet(avgSheetName);
  wsAvg.columns = [{ width: 24 }, { width: 14 }, { width: 14 }, { width: 16 }];

  const dateHdr = wsAvg.addRow([`${date1}  vs  ${date2}`]);
  dateHdr.height = 14;
  wsAvg.mergeCells(`A${dateHdr.number}:D${dateHdr.number}`);
  dateHdr.getCell(1).font = { bold: true, size: 10, color: { argb: C.navy } };
  dateHdr.getCell(1).alignment = { horizontal: "center" };

  const hdrAvg = wsAvg.addRow(["Location Type", date1, date2, "Average (Billed)"]);
  hdrAvg.height = 16;
  hdrAvg.eachCell((cell) => {
    cell.font = { bold: true, color: { argb: C.white }, size: 10 };
    cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: C.blue } };
    cell.alignment = { vertical: "middle", horizontal: "center" };
    applyBorder(cell, "medium");
  });

  STORAGE_TEMPLATE_ROWS.forEach((tmpl, i) => {
    const dataRow = i + 3; // row 1 = date label, row 2 = col hdr, row 3 = first data
    const found   = storageRows.find(r => r.key === tmpl.key);
    const qty15   = found?.qty15   ?? 0;
    const qtyLast = found?.qtyLast ?? 0;
    const avg     = found?.avg     ?? 0;
    const r = wsAvg.addRow([
      tmpl.label,
      { formula: `='${snap1Name}'!B${dataRow}`, result: qty15 },
      { formula: `='${snap2Name}'!B${dataRow}`, result: qtyLast },
      { formula: `=AVERAGE(B${dataRow},C${dataRow})`, result: avg },
    ]);
    r.height = 15;
    r.eachCell((cell, col) => {
      cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: i % 2 === 0 ? C.white : C.rowAlt } };
      cell.font = { size: 10, color: { argb: (qty15 === 0 && qtyLast === 0) ? C.border : C.black } };
      cell.alignment = { vertical: "middle", horizontal: col === 1 ? "left" : "right" };
      applyBorder(cell);
    });
    [2, 3, 4].forEach(c => { wsAvg.getRow(r.number).getCell(c).numFmt = "#,##0.00"; });
  });

  // Avg total row
  const totRowNum = STORAGE_TEMPLATE_ROWS.length + 3;
  const snap1TotRow = STORAGE_TEMPLATE_ROWS.length + 3; // same offset in snap sheets (1 date hdr + 1 col hdr + 7 data)
  const totAvg = wsAvg.addRow([
    "TOTAL",
    { formula: `='${snap1Name}'!B${snap1TotRow}`, result: storageRows.reduce((s, r) => s + r.qty15, 0) },
    { formula: `='${snap2Name}'!B${snap1TotRow}`, result: storageRows.reduce((s, r) => s + r.qtyLast, 0) },
    { formula: `=AVERAGE(B${totRowNum},C${totRowNum})`, result: storageRows.reduce((s, r) => s + r.avg, 0) },
  ]);
  totAvg.height = 16;
  totAvg.eachCell((cell, col) => {
    cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: C.subtotalBg } };
    cell.font = { bold: true, size: 10 };
    cell.alignment = { vertical: "middle", horizontal: col === 1 ? "left" : "right" };
    applyBorder(cell, "medium");
  });
  [2, 3, 4].forEach(c => { wsAvg.getRow(totAvg.number).getCell(c).numFmt = "#,##0.00"; });

  // ── BILLED SUMMARY section (quick-reference at bottom of Storage_Avg) ──
  wsAvg.addRow([]); // blank row

  const summaryHdr = wsAvg.addRow(["BILLED SUMMARY"]);
  summaryHdr.height = 16;
  wsAvg.mergeCells(`A${summaryHdr.number}:D${summaryHdr.number}`);
  Object.assign(summaryHdr.getCell(1), {
    font: { bold: true, size: 11, color: { argb: C.white } },
    fill: { type: "pattern", pattern: "solid", fgColor: { argb: C.navy } },
    alignment: { horizontal: "center", vertical: "middle" },
  });
  applyBorder(summaryHdr.getCell(1), "medium");

  // Sub-header
  const summaryColHdr = wsAvg.addRow(["Location Type", "", "", "Average (Billed)"]);
  summaryColHdr.height = 15;
  wsAvg.mergeCells(`A${summaryColHdr.number}:C${summaryColHdr.number}`);
  summaryColHdr.eachCell({ includeEmpty: true }, (cell) => {
    cell.font = { bold: true, color: { argb: C.white }, size: 10 };
    cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: C.blue } };
    cell.alignment = { vertical: "middle", horizontal: "center" };
    applyBorder(cell, "medium");
  });

  STORAGE_TEMPLATE_ROWS.forEach((tmpl, i) => {
    const found = storageRows.find(r => r.key === tmpl.key);
    const avg   = found?.avg ?? 0;
    const dataRow = i + 3; // matching row in the main section above
    const r = wsAvg.addRow([tmpl.label, "", "", { formula: `=AVERAGE(B${dataRow},C${dataRow})`, result: avg }]);
    r.height = 14;
    wsAvg.mergeCells(`A${r.number}:C${r.number}`);
    r.eachCell({ includeEmpty: true }, (cell, col) => {
      cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: i % 2 === 0 ? C.white : C.rowAlt } };
      cell.font = { bold: col === 4, size: 10, color: { argb: avg === 0 ? C.border : (col === 4 ? C.teal : C.black) } };
      cell.alignment = { vertical: "middle", horizontal: col === 1 ? "left" : "right" };
      applyBorder(cell);
    });
    wsAvg.getRow(r.number).getCell(4).numFmt = "#,##0.00";
  });

  // ── Raw inventory evidence sheets (all customers combined, 3 sheets: 15th / Last / Avg summary) ──
  if (rawRows15   && rawRows15.length   > 0) addStorageRawSheet(wb, date1, rawRows15);
  if (rawRowsLast && rawRowsLast.length > 0) addStorageRawSheet(wb, date2, rawRowsLast);

  return { avgSheetName, snap1SheetName: snap1Name, snap2SheetName: snap2Name };
}

/** Sheet-name refs for formula generation */
type DataSheetRefs = {
  b2bSheet?: string;
  inboundSheet?: string;
  inboundDataEndRow?: number; // last data row (excl. total row) so SUM doesn't double-count
  b2cSheet?: string;
  storageAvgSheet?: string;
  /** When set, use SUMIF/COUNTIF to filter rows for this customer in combined sheets */
  filterCustomer?: string;
  /** When true, SUM entire column from combined sheets (all customers — no filter) */
  allCustomers?: boolean;
};

/** Return ExcelJS cell value for a qty cell: formula if data sheet exists, else fallback number */
function getQtyFormula(
  itemId: string,
  refs: DataSheetRefs,
  fallbackQty: number
): number | ExcelJS.CellFormulaValue {
  const b = refs.b2bSheet;
  const ib = refs.inboundSheet;
  const ibEnd = refs.inboundDataEndRow ?? 9999; // stop before TOTAL row
  const c = refs.b2cSheet;
  const s = refs.storageAvgSheet;
  const cust = refs.filterCustomer; // when set, use SUMIF/COUNTIF for combined sheets

  if (cust) {
    // ── Combined sheets: customer in col A, data shifted +1 ──
    // B2B combined: A=Customer B=OrderCode C=ShippingOrderNo D=Date E=SKU Cnt F=Total Qty
    //               G=Pick/Piece H=Pick/Carton I=Pick/Pallet J=Out/Carton K=Out/Pallet L=Supplies
    //               M=Packing N=Palletize O=Labels P=Inserts Q=Labor Hrs R=Labor OT S=Labor Wknd
    const b2bCombinedColMap: Record<string, string> = {
      b2b_pick_piece:    "G",
      b2b_pick_carton:   "H",
      b2b_pick_pallet:   "I",
      b2b_carton_packing:"M",
      b2b_palletizing:   "N",
      b2b_label:         "O",
      b2b_insert:        "P",
      labor_regular:     "Q",
      labor_ot_weekday:  "R",
      labor_ot_weekend:  "S",
    };
    if (b2bCombinedColMap[itemId] && b) {
      const col = b2bCombinedColMap[itemId];
      return { formula: `=SUMIF('${b}'!A:A,"${cust}",'${b}'!${col}:${col})`, result: fallbackQty };
    }
    if (itemId === "b2b_order" && b) {
      return { formula: `=COUNTIF('${b}'!A:A,"${cust}")`, result: fallbackQty };
    }

    // Inbound combined: A=Customer B=OrderCode C=PO/Ref D=InDate E=Status F=Type G=ItemQty
    //                   H=Carton I=Pallet J=20'Pal K=40'Pal L=40HC'Pal M=20'Flr N=40'Flr O=40HC'Flr P=Labor
    const ibCombinedColMap: Record<string, string> = {
      inbound_carton:           "H",
      inbound_pallet:           "I",
      inbound_20ft_palletized:  "J",
      inbound_40ft_palletized:  "K",
      inbound_40hc_palletized:  "L",
      inbound_20ft_floor:       "M",
      inbound_40ft_floor:       "N",
      inbound_40hc_floor:       "O",
      inbound_labor:            "P",
    };
    if (ibCombinedColMap[itemId] && ib) {
      const col = ibCombinedColMap[itemId];
      return { formula: `=SUMIF('${ib}'!A:A,"${cust}",'${ib}'!${col}:${col})`, result: fallbackQty };
    }
    if (itemId === "inbound_order" && ib) {
      return { formula: `=COUNTIF('${ib}'!A:A,"${cust}")`, result: fallbackQty };
    }

    // B2C combined: A=Customer B=OrderCode C=ShippingOrderNo D=Date E=TotalQty F=+1 Order G=Extra Picks H=Label I=Fragile J=Inserts
    if (itemId === "b2c_order" && c) {
      return { formula: `=COUNTIF('${c}'!A:A,"${cust}")`, result: fallbackQty };
    }
    if (itemId === "b2c_pick_piece"    && c) return { formula: `=SUMIF('${c}'!A:A,"${cust}",'${c}'!G:G)`, result: fallbackQty };
    if (itemId === "fulfillment_label"  && c) return { formula: `=SUMIF('${c}'!A:A,"${cust}",'${c}'!H:H)`, result: fallbackQty };
    if (itemId === "b2c_fragile"        && c) return { formula: `=SUMIF('${c}'!A:A,"${cust}",'${c}'!I:I)`, result: fallbackQty };
    if (itemId === "fulfillment_insert" && c) return { formula: `=SUMIF('${c}'!A:A,"${cust}",'${c}'!J:J)`, result: fallbackQty };
  } else if (refs.allCustomers) {
    // ── Combined sheets: SUM entire column across ALL customers (no filter) ──
    // B2B combined layout: A=Customer B=OrderCode C=ShippingOrderNo D=Date E=SKU Cnt F=Total Qty
    //   G=Pick/Piece H=Pick/Carton I=Pick/Pallet J=Out/Carton K=Out/Pallet L=Supplies
    //   M=Packing N=Palletize O=Labels P=Inserts Q=Labor R=OT S=Wknd
    const b2bCombinedColMap: Record<string, string> = {
      b2b_pick_piece:    "G",
      b2b_pick_carton:   "H",
      b2b_pick_pallet:   "I",
      b2b_carton_packing:"M",
      b2b_palletizing:   "N",
      b2b_label:         "O",
      b2b_insert:        "P",
      labor_regular:     "Q",
      labor_ot_weekday:  "R",
      labor_ot_weekend:  "S",
    };
    if (b2bCombinedColMap[itemId] && b) {
      const col = b2bCombinedColMap[itemId];
      return { formula: `=SUM('${b}'!${col}2:${col}9999)`, result: fallbackQty };
    }
    if (itemId === "b2b_order" && b) {
      return { formula: `=COUNTA('${b}'!B2:B9999)`, result: fallbackQty };
    }

    // Inbound combined layout: A=Customer B=OrderCode C=PO/Ref D=InDate E=Status F=Type G=ItemQty
    //   H=Carton I=Pallet J=20'Pal K=40'Pal L=40HC'Pal M=20'Flr N=40'Flr O=40HC'Flr P=Labor
    const ibCombinedColMap: Record<string, string> = {
      inbound_carton:           "H",
      inbound_pallet:           "I",
      inbound_20ft_palletized:  "J",
      inbound_40ft_palletized:  "K",
      inbound_40hc_palletized:  "L",
      inbound_20ft_floor:       "M",
      inbound_40ft_floor:       "N",
      inbound_40hc_floor:       "O",
      inbound_labor:            "P",
    };
    if (ibCombinedColMap[itemId] && ib) {
      const col = ibCombinedColMap[itemId];
      return { formula: `=SUM('${ib}'!${col}2:${col}9999)`, result: fallbackQty };
    }
    if (itemId === "inbound_order" && ib) {
      return { formula: `=COUNTA('${ib}'!B2:B9999)`, result: fallbackQty };
    }

    // B2C combined layout: A=Customer B=OrderCode C=ShippingOrderNo D=Date E=TotalQty F=+1 Order G=Extra Picks H=Label I=Fragile J=Inserts
    if (itemId === "b2c_order" && c) {
      return { formula: `=COUNTA('${c}'!B2:B9999)`, result: fallbackQty };
    }
    if (itemId === "b2c_pick_piece"    && c) return { formula: `=SUM('${c}'!G2:G9999)`, result: fallbackQty };
    if (itemId === "fulfillment_label"  && c) return { formula: `=SUM('${c}'!H2:H9999)`, result: fallbackQty };
    if (itemId === "b2c_fragile"        && c) return { formula: `=SUM('${c}'!I2:I9999)`, result: fallbackQty };
    if (itemId === "fulfillment_insert" && c) return { formula: `=SUM('${c}'!J2:J9999)`, result: fallbackQty };
  } else {
    // ── Single-customer sheets (no filterCustomer) ──
    // B2B columns (per-customer): A=OrderCode B=Date C=SKU Cnt D=Total Qty E=Pick/Piece F=Pick/Carton G=Pick/Pallet
    //   H=Out/Carton I=Out/Pallet J=Supplies K=Packing L=Palletize M=Labels N=Inserts O=Labor P=OT Q=Wknd
    const b2bColMap: Record<string, string> = {
      b2b_pick_piece:    "E",
      b2b_pick_carton:   "F",
      b2b_pick_pallet:   "G",
      b2b_carton_packing:"K",
      b2b_palletizing:   "L",
      b2b_label:         "M",
      b2b_insert:        "N",
      labor_regular:     "O",
      labor_ot_weekday:  "P",
      labor_ot_weekend:  "Q",
    };
    if (b2bColMap[itemId] && b) {
      return { formula: `=SUM('${b}'!${b2bColMap[itemId]}2:${b2bColMap[itemId]}9999)`, result: fallbackQty };
    }
    if (itemId === "b2b_order" && b) {
      return { formula: `=COUNTA('${b}'!A2:A9999)`, result: fallbackQty };
    }

    // Inbound columns: G=Carton H=Pallet I=20'Pal J=40'Pal K=40HC'Pal L=20'Flr M=40'Flr N=40HC'Flr O=Labor
    const ibColMap: Record<string, string> = {
      inbound_carton:           "G",
      inbound_pallet:           "H",
      inbound_20ft_palletized:  "I",
      inbound_40ft_palletized:  "J",
      inbound_40hc_palletized:  "K",
      inbound_20ft_floor:       "L",
      inbound_40ft_floor:       "M",
      inbound_40hc_floor:       "N",
      inbound_labor:            "O",
    };
    if (ibColMap[itemId] && ib) {
      const col = ibColMap[itemId];
      return { formula: `=SUM('${ib}'!${col}2:${col}${ibEnd})`, result: fallbackQty };
    }
    if (itemId === "b2c_order" && c) {
      return { formula: `=COUNTA('${c}'!A2:A9999)`, result: fallbackQty };
    }
    // Single-customer B2C: A=OrderCode B=Date C=TotalQty D=+1 Order E=Extra Picks F=Label G=Fragile H=Inserts
    if (itemId === "b2c_pick_piece"    && c) return { formula: `=SUM('${c}'!E2:E9999)`, result: fallbackQty };
    if (itemId === "fulfillment_label"  && c) return { formula: `=SUM('${c}'!F2:F9999)`, result: fallbackQty };
    if (itemId === "b2c_fragile"        && c) return { formula: `=SUM('${c}'!G2:G9999)`, result: fallbackQty };
    if (itemId === "fulfillment_insert" && c) return { formula: `=SUM('${c}'!H2:H9999)`, result: fallbackQty };
  }

  // Storage → Storage_Avg!D{row} (rows 3–9: row 1=date label, row 2=col header, rows 3+ = data)
  const storageRowMap: Record<string, number> = {
    storage_bin:            3,
    storage_shelf:          4,
    storage_carton:         5,
    storage_pallet_short:   6,
    storage_pallet_regular: 7,
    storage_pallet_tall:    8,
    storage_open_floor:     9,
  };
  if (storageRowMap[itemId] !== undefined && s) {
    const row = storageRowMap[itemId];
    return { formula: `='${s}'!D${row}`, result: fallbackQty };
  }
  return fallbackQty;
}

/**
 * Fill an invoice worksheet using SUM/formula references to data sheets.
 * Returns the row number of the GRAND TOTAL row (for Summary sheet cross-references).
 */
type InvoiceSheetMeta = {
  totalRowNum: number;
  itemRowNums: Record<string, number>;       // itemId → row in this sheet (F=Qty, G=Amount)
  catSubtotalRowNums: Record<string, number>; // category → subtotal row
};

function fillInvoiceSheetFormula(
  ws: ExcelJS.Worksheet,
  invoice: BillingInvoice,
  refs: DataSheetRefs
): InvoiceSheetMeta {
  ws.columns = COL_WIDTHS_6.map((w) => ({ width: w }));

  // ── Row 1: Company header ──
  const r1 = ws.addRow(["CTK USA, INC."]);
  r1.height = 28;
  mergeRow(ws, r1.number);
  const c1 = r1.getCell(1);
  c1.font = { bold: true, size: 16, color: { argb: C.white }, name: "Calibri" };
  c1.fill = { type: "pattern", pattern: "solid", fgColor: { argb: C.navy } };
  c1.alignment = { vertical: "middle", horizontal: "center" };
  applyBorder(c1, "medium");

  // ── Row 2: Invoice for customer ──
  const r2 = ws.addRow([`Invoice for ${invoice.customer} - ${invoice.customerName || invoice.customer}`]);
  r2.height = 20;
  mergeRow(ws, r2.number);
  const c2 = r2.getCell(1);
  c2.font = { bold: true, size: 12, color: { argb: C.navy } };
  c2.fill = { type: "pattern", pattern: "solid", fgColor: { argb: C.white } };
  c2.alignment = { vertical: "middle", horizontal: "center" };
  applyBorder(c2);

  // ── Row 3: Billing period ──
  const r3 = ws.addRow([`Billing Period: ${periodRange(invoice.period)}`]);
  r3.height = 18;
  mergeRow(ws, r3.number);
  const c3 = r3.getCell(1);
  c3.font = { size: 11, color: { argb: C.black } };
  c3.fill = { type: "pattern", pattern: "solid", fgColor: { argb: C.white } };
  c3.alignment = { vertical: "middle", horizontal: "center" };
  applyBorder(c3);

  // ── Row 1 period dates in G1/H1 ──
  const [ispy, ispm] = invoice.period.split("-").map(Number);
  ws.getCell("G1").value = new Date(ispy, ispm - 1, 1);
  ws.getCell("H1").value = new Date(ispy, ispm, 0);
  ws.getCell("G1").numFmt = "m/d/yyyy";
  ws.getCell("H1").numFmt = "m/d/yyyy";
  ws.getColumn("G").width = 12;
  ws.getColumn("H").width = 12;

  // ── Row 4: Column headers ──
  const hdrRow = ws.addRow(["No.", "Description", "Rate", "Unit", "Qty", "Amount"]);
  hdrRow.height = 18;
  hdrRow.eachCell((cell, col) => {
    cell.font = { bold: true, color: { argb: C.white }, size: 10 };
    cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: C.blue } };
    cell.alignment = {
      vertical: "middle",
      horizontal: col <= 2 ? "center" : "right",
    };
    applyBorder(cell, "medium");
  });

  let lineNo = 1;
  const itemRowNums: Record<string, number> = {};
  const catSubtotalRowNums: Record<string, number> = {};
  let applicableSalesTotal = 0;

  for (const cat of BILLING_CATEGORIES) {
    const catItems = invoice.lineItems.filter((l) => l.category === cat);
    if (catItems.length === 0) continue;

    // Section header row (ALL CAPS)
    const secRow = ws.addRow([cat.toUpperCase()]);
    secRow.height = 16;
    mergeRow(ws, secRow.number);
    const secCell = secRow.getCell(1);
    secCell.font = { bold: true, size: 10, color: { argb: C.sectionFont } };
    secCell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: C.sectionBg } };
    secCell.alignment = { vertical: "middle", indent: 1 };
    applyBorder(secCell, "medium");

    // Data rows
    for (const item of catItems) {
      const nextRow = ws.rowCount + 1;
      const qtyVal   = getQtyFormula(item.id, refs, Math.round(item.qty * 100) / 100);
      const rateDisplay = item.costPlus ? "cost+10%" : item.rate;
      const isQtyNum    = typeof qtyVal === "number";
      const qtyNumeric  = isQtyNum ? (qtyVal as number) : item.qty;
      // Qty is col E (5), Amount is col F (6)
      const amt = item.costPlus
        ? { formula: `=E${nextRow}*1.1`, result: item.qty * 1.1 }
        : { formula: `=E${nextRow}*${item.rate}`, result: item.qty * item.rate };

      const r = ws.addRow([lineNo, item.description, rateDisplay, item.unit, qtyVal, amt]);
      itemRowNums[item.id] = r.number;
      r.height = 15;
      const isAlt = lineNo % 2 === 0;
      r.eachCell((cell, col) => {
        cell.fill = {
          type: "pattern", pattern: "solid",
          fgColor: { argb: qtyNumeric === 0 ? C.subtotalBg : (isAlt ? C.rowAlt : C.white) },
        };
        cell.font = { size: 10, color: { argb: qtyNumeric === 0 ? C.border : C.black } };
        cell.alignment = { vertical: "middle", horizontal: col <= 2 ? "left" : "right" };
        applyBorder(cell);
      });
      r.getCell(3).font = { size: 10, color: { argb: qtyNumeric === 0 ? C.border : C.teal } };
      if (!item.costPlus) r.getCell(3).numFmt = "$#,##0.00";
      r.getCell(5).numFmt = Number.isInteger(qtyNumeric) ? "#,##0" : "#,##0.00";
      r.getCell(6).numFmt = "$#,##0.00";
      lineNo++;
    }

    // Subtotal row — formula summing F column (Amount) for this category
    const firstItemRow = itemRowNums[catItems[0].id];
    const lastItemRow  = itemRowNums[catItems[catItems.length - 1].id];
    const catSubtotalVal = catItems.reduce((s, i) => s + calcLineAmount(i), 0);
    const subFormula   = firstItemRow && lastItemRow
      ? { formula: `=SUM(F${firstItemRow}:F${lastItemRow})`, result: catSubtotalVal }
      : catSubtotalVal;
    applicableSalesTotal += catSubtotalVal;
    const subRow = ws.addRow(["", "", "", "", "Subtotal", subFormula]);
    catSubtotalRowNums[cat] = subRow.number;
    subRow.height = 15;
    subRow.eachCell((cell, col) => {
      cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: C.subtotalBg } };
      cell.font = { bold: col >= 5, size: 10, color: { argb: C.black } };
      cell.alignment = { vertical: "middle", horizontal: "right" };
      applyBorder(cell);
    });
    subRow.getCell(6).numFmt = "$#,##0.00";
  }

  // ── Grand Total row — formula summing all subtotals ──
  const subtotalRefs = Object.values(catSubtotalRowNums).map(r => `F${r}`).join("+");
  const gtFormula = subtotalRefs
    ? { formula: `=${subtotalRefs}`, result: invoice.total }
    : invoice.total;
  const totalRow = ws.addRow(["", "", "", "", "GRAND TOTAL", gtFormula]);
  const totalRowNum = totalRow.number;
  totalRow.height = 22;
  totalRow.eachCell((cell, col) => {
    cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: C.greenBg } };
    applyBorder(cell, "medium");
    if (col >= 5) {
      cell.font = { bold: true, size: 12, color: { argb: C.white } };
      cell.alignment = { vertical: "middle", horizontal: "right" };
    }
  });
  totalRow.getCell(6).numFmt = "$#,##0.00";

  // ── Applicable Sales row ──
  ws.addRow([]);
  const appRow = ws.addRow(["", "Applicable Sales", "", "", "", applicableSalesTotal]);
  appRow.height = 15;
  appRow.getCell(2).font = { bold: true, size: 10, color: { argb: C.black } };
  appRow.getCell(6).font = { size: 10, color: { argb: C.black } };
  appRow.getCell(6).numFmt = "$#,##0.00";

  // ── Notes ──
  if (invoice.notes) {
    ws.addRow([]);
    const notesRow = ws.addRow(["Notes:", invoice.notes]);
    notesRow.getCell(1).font = { bold: true, size: 10 };
    notesRow.getCell(2).font = { size: 10 };
  }

  // ── Generated timestamp ──
  ws.addRow([]);
  const genRow = ws.addRow([`Generated: ${new Date().toLocaleDateString("en-US")}   |   Rate Version: ${invoice.rateVersion}`]);
  mergeRow(ws, genRow.number);
  genRow.getCell(1).font = { italic: true, size: 9, color: { argb: C.border } };

  return { totalRowNum, itemRowNums, catSubtotalRowNums };
}

/** Export a single invoice — styled sheet + optional raw data tabs + Rate Table + OM Subsidy */
async function exportInvoiceToExcel(
  invoice: BillingInvoice,
  source?: WmsSource | null,
  orderEdits?: Record<string, Record<string, number>>,
  storageRows?: StorageRow[],
  snapDate1?: string,
  snapDate2?: string,
  rawRows15?: StorageRawRow[],
  rawRowsLast?: StorageRawRow[],
  omInputs?: OmSheetInputs,
  includeBreakdown = true
) {
  const wb = new ExcelJS.Workbook();
  const custCode = invoice.customer;
  const refs: DataSheetRefs = {};

  if (includeBreakdown) {
    // Add detail sheets if source data is available
    // Single-customer export: use "B2B", "Inbound", "B2C" as sheet names (no custCode prefix)
    if (source) {
      if (source.b2b.length > 0) {
        const { sheetName: b2bSn } = addB2BDetailSheet(wb, custCode, source.b2b, orderEdits ?? {}, "B2B");
        refs.b2bSheet = b2bSn;
      }
      if (source.receiving.length > 0) {
        const { sheetName: ibSn, dataEndRow } = addInboundDetailSheet(wb, custCode, source.receiving, orderEdits ?? {}, "Inbound");
        refs.inboundSheet = ibSn;
        refs.inboundDataEndRow = dataEndRow;
      }
      if (source.b2c.length > 0) {
        const { sheetName: b2cSn } = addB2CDetailSheet(wb, custCode, source.b2c, "B2C", orderEdits ?? {});
        refs.b2cSheet = b2cSn;
      }
    }
    if (storageRows && storageRows.length > 0) {
      const { avgSheetName } = addInventoryDetailSheets(wb, storageRows, snapDate1, snapDate2, rawRows15, rawRowsLast);
      refs.storageAvgSheet = avgSheetName;
    }

    // Invoice sheet: use formula version if we have data sheets, else styled static
    const sheetName = (invoice.customerName || invoice.customer).slice(0, 31);
    const hasRefs = Object.keys(refs).length > 0;
    let invoiceSheetRefs: InvoiceSheetRef[] | undefined;
    if (hasRefs) {
      const meta = fillInvoiceSheetFormula(wb.addWorksheet(sheetName), invoice, refs);
      invoiceSheetRefs = [{ sheetName, catSubtotalRowNums: meta.catSubtotalRowNums }];
    } else {
      fillInvoiceSheet(wb.addWorksheet(sheetName), invoice);
    }

    addRateTableSheet(wb);
    addOmSubsidySheet(wb, invoiceSheetRefs, omInputs);
  } else {
    // Summary Only: static invoice sheet (no detail tabs, no formula refs)
    const sheetName = (invoice.customerName || invoice.customer).slice(0, 31);
    fillInvoiceSheet(wb.addWorksheet(sheetName), invoice);
    addRateTableSheet(wb);
    addOmSubsidySheet(wb, undefined, omInputs);
  }

  await downloadWorkbook(wb, `Invoice_${invoice.customer}_${invoice.period}.xlsx`);
}

type PerCustStorage = {
  snap15:   { data: Record<string, number>; rawRows?: StorageRawRow[] } | null;
  snapLast: { data: Record<string, number>; rawRows?: StorageRawRow[] } | null;
  date15:   string;
  dateLast: string;
};

/**
 * Build a Summary sheet where each customer's line items use SUMIF formulas
 * pointing to the combined raw data sheets (B2B, Inbound, B2C, Storage_Avg).
 * Used for the "Summary Only" export (includeBreakdown = false).
 */
function addGroupSummaryFormulaSheet(
  wb: ExcelJS.Workbook,
  invoices: BillingInvoice[],
  period: string,
  refsPerCustomer: Record<string, DataSheetRefs>,
  omSubsidy: number,
  subleaseTotal: number,
  subleaseBreakdown?: { rentQty: number; rentRate: number; opQty: number; opRate: number }
): void {
  const ws = wb.addWorksheet("Summary");

  // No. | Description | Rate | Unit | Qty | Amount  (6 cols — no Category col, shown as section headers)
  const SCOLS = 6;
  const SLAST = "F";
  ws.columns = [
    { width: 5  },  // A — No.
    { width: 54 },  // B — Description
    { width: 14 },  // C — Rate
    { width: 15 },  // D — Unit
    { width: 12 },  // E — Qty
    { width: 16 },  // F — Amount
  ];

  ws.pageSetup = {
    orientation: "landscape",
    fitToPage:   true,
    fitToWidth:  1,
    fitToHeight: 0,
    paperSize:   9,
    margins: { left: 0.5, right: 0.5, top: 0.75, bottom: 0.75, header: 0.3, footer: 0.3 },
  };

  const merge = (rowNum: number) => ws.mergeCells(`A${rowNum}:${SLAST}${rowNum}`);

  // ── Company header ──
  const r1 = ws.addRow(["CTK USA, INC."]);
  r1.height = 28; merge(r1.number);
  Object.assign(r1.getCell(1), {
    font: { bold: true, size: 16, color: { argb: C.white }, name: "Calibri" },
    fill: { type: "pattern", pattern: "solid", fgColor: { argb: C.navy } },
    alignment: { vertical: "middle", horizontal: "center" },
  }); applyBorder(r1.getCell(1), "medium");

  const customerNames = invoices.map(inv => `${inv.customer} - ${inv.customerName || inv.customer}`).join(", ");
  const r2 = ws.addRow([`Combined Invoice — ${customerNames}`]);
  r2.height = 20; merge(r2.number);
  Object.assign(r2.getCell(1), {
    font: { bold: true, size: 12, color: { argb: C.navy } },
    fill: { type: "pattern", pattern: "solid", fgColor: { argb: C.white } },
    alignment: { vertical: "middle", horizontal: "center" },
  }); applyBorder(r2.getCell(1));

  const r3 = ws.addRow([`Billing Period: ${periodRange(period)}`]);
  r3.height = 18; merge(r3.number);
  Object.assign(r3.getCell(1), {
    font: { size: 11, color: { argb: C.black } },
    fill: { type: "pattern", pattern: "solid", fgColor: { argb: C.white } },
    alignment: { vertical: "middle", horizontal: "center" },
  }); applyBorder(r3.getCell(1));

  // ── Column headers (6 cols: No | Description | Rate | Unit | Qty | Amount) ──
  const hdr = ws.addRow(["No.", "Description", "Rate", "Unit", "Qty", "Amount"]);
  hdr.height = 18;
  ws.views = [{ state: "frozen", ySplit: hdr.number }];
  hdr.eachCell((cell, col) => {
    cell.font = { bold: true, color: { argb: C.white }, size: 10 };
    cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: C.blue } };
    cell.alignment = { vertical: "middle", horizontal: col <= 2 ? "center" : "right" };
    applyBorder(cell, "medium");
  });

  // ── Merge all invoices: sum qty per item.id across all customers ──
  type MergedItem = {
    id: string; category: BillingCategory; description: string;
    rate: number; unit: string; costPlus?: boolean; totalQty: number;
  };
  const mergedMap = new Map<string, MergedItem>();
  for (const inv of invoices) {
    for (const item of inv.lineItems) {
      const ex = mergedMap.get(item.id);
      if (ex) {
        ex.totalQty += item.qty;
      } else {
        mergedMap.set(item.id, {
          id: item.id, category: item.category, description: item.description,
          rate: item.rate, unit: item.unit, costPlus: item.costPlus,
          totalQty: item.qty,
        });
      }
    }
  }

  // ── Build combined refs — points to raw data sheets, sums ALL customers ──
  const anyRefs = Object.values(refsPerCustomer)[0] ?? {};
  const combinedRefs: DataSheetRefs = {
    allCustomers:    true,
    b2bSheet:        anyRefs.b2bSheet,
    inboundSheet:    anyRefs.inboundSheet,
    b2cSheet:        anyRefs.b2cSheet,
    storageAvgSheet: anyRefs.storageAvgSheet,
  };

  let lineNo = 1;
  const catSubtotalRows: number[] = [];
  let totalCategorySubtotals = 0;

  // ── Category sections (combined across all customers) ──
  for (const cat of BILLING_CATEGORIES) {
    const catItems = Array.from(mergedMap.values()).filter(i => i.category === cat);
    if (catItems.length === 0) continue;

    // Category header
    const secRow = ws.addRow([cat.toUpperCase()]);
    secRow.height = 16; merge(secRow.number);
    const secCell = secRow.getCell(1);
    secCell.font = { bold: true, size: 10, color: { argb: C.sectionFont } };
    secCell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: C.sectionBg } };
    secCell.alignment = { vertical: "middle", indent: 1 };
    applyBorder(secCell, "medium");

    let catFirst = -1, catLast = -1;

    for (const item of catItems) {
      const fallbackQty = Math.round(item.totalQty * 100) / 100;
      const isZero      = fallbackQty === 0;
      const rate        = item.costPlus ? "cost+10%" : item.rate;
      const rowNum      = ws.rowCount + 1;

      // Qty — formula linking to combined raw-data sheet when available
      const qtyVal = getQtyFormula(item.id, combinedRefs, fallbackQty);

      // Amount — always =E*C (or cost+10% for disposal)
      const amt: number | ExcelJS.CellFormulaValue = item.costPlus
        ? { formula: `=E${rowNum}*1.1`, result: fallbackQty * 1.1 }
        : { formula: `=E${rowNum}*C${rowNum}`, result: fallbackQty * item.rate };

      // A=No, B=Description, C=Rate, D=Unit, E=Qty, F=Amount
      const r = ws.addRow([lineNo, item.description, rate, item.unit, qtyVal, amt]);
      r.height = 15;
      const isAlt = lineNo % 2 === 0;
      r.eachCell((cell, col) => {
        cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: isZero ? C.subtotalBg : (isAlt ? C.rowAlt : C.white) } };
        cell.font = { size: 10, color: { argb: isZero ? C.border : C.black } };
        cell.alignment = { vertical: "middle", horizontal: col <= 2 ? "left" : "right" };
        applyBorder(cell);
      });
      // Rate cell teal
      r.getCell(3).font = { size: 10, color: { argb: isZero ? C.border : C.teal } };
      if (!item.costPlus) r.getCell(3).numFmt = "$#,##0.00";
      r.getCell(5).numFmt = Number.isInteger(fallbackQty) ? "#,##0" : "#,##0.00";
      r.getCell(6).numFmt = "$#,##0.00";

      if (catFirst < 0) catFirst = r.number;
      catLast = r.number;
      lineNo++;
    }

    // Category subtotal
    const subVal = catItems.reduce((s, i) =>
      s + (i.costPlus ? i.totalQty * 1.1 : i.totalQty * i.rate), 0);
    totalCategorySubtotals += subVal;
    const subFormula = catFirst > 0
      ? { formula: `=SUM(F${catFirst}:F${catLast})`, result: subVal }
      : subVal;
    const subRow = ws.addRow(["", "", "", "", "Subtotal", subFormula]);
    catSubtotalRows.push(subRow.number);
    subRow.height = 15;
    subRow.eachCell((cell, col) => {
      cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: C.subtotalBg } };
      cell.font = { bold: col >= 5, size: 10, color: { argb: C.black } };
      cell.alignment = { vertical: "middle", horizontal: "right" };
      applyBorder(cell);
    });
    subRow.getCell(6).numFmt = "$#,##0.00";
  }

  // ── OM Subsidy section ──
  let omSubtotalRowNum = -1;
  if (omSubsidy > 0) {
    const omSec = ws.addRow(["OM Subsidy"]);
    omSec.height = 16; merge(omSec.number);
    Object.assign(omSec.getCell(1), {
      font: { bold: true, size: 10, color: { argb: "FFFFFFFF" } },
      fill: { type: "pattern", pattern: "solid", fgColor: { argb: "FF7C3AED" } },
      alignment: { vertical: "middle", indent: 1 },
    }); applyBorder(omSec.getCell(1), "medium");

    // A=No, B=Description, C=Rate, D=Unit, E=Qty, F=Amount
    const omRow = ws.addRow([lineNo++, "Operations Manager Salary Subsidy (per MSA Section 4)", "", "of monthly cost", "", omSubsidy]);
    omRow.height = 15;
    omRow.eachCell((cell, col) => {
      cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FFF5F3FF" } };
      cell.font = { size: 10, color: { argb: "FF7C3AED" } };
      cell.alignment = { vertical: "middle", horizontal: col <= 2 ? "left" : "right" };
      applyBorder(cell);
    });
    omRow.getCell(6).numFmt = "$#,##0.00";

    const omSub = ws.addRow(["", "", "", "", "Subtotal — OM Subsidy", omSubsidy]);
    omSubtotalRowNum = omSub.number;
    omSub.height = 15;
    omSub.eachCell((cell, col) => {
      cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FFEDE9FE" } };
      cell.font = { bold: col >= 5, size: 10, color: { argb: "FF6D28D9" } };
      cell.alignment = { vertical: "middle", horizontal: "right" };
      applyBorder(cell);
    });
    omSub.getCell(6).numFmt = "$#,##0.00";
  }

  // ── Office Sublease section ──
  let slSubtotalRowNum = -1;
  if (subleaseTotal > 0) {
    const slSec = ws.addRow(["Office Sublease"]);
    slSec.height = 16; merge(slSec.number);
    Object.assign(slSec.getCell(1), {
      font: { bold: true, size: 10, color: { argb: C.sectionFont } },
      fill: { type: "pattern", pattern: "solid", fgColor: { argb: "FFFFF3CD" } },
      alignment: { vertical: "middle", indent: 1 },
    }); applyBorder(slSec.getCell(1), "medium");

    const slStyle = (row: ExcelJS.Row) => {
      row.height = 15;
      row.eachCell((cell, col) => {
        cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FFFFF8E1" } };
        cell.font = { size: 10, color: { argb: "FFB45309" } };
        cell.alignment = { vertical: "middle", horizontal: col <= 2 ? "left" : "right" };
        applyBorder(cell);
      });
    };

    if (subleaseBreakdown) {
      const rentAmt = subleaseBreakdown.rentQty * subleaseBreakdown.rentRate;
      const r1sl = ws.addRow([lineNo++, "Monthly Office Rent (per MSA Section 3.2)", `$${subleaseBreakdown.rentRate.toLocaleString()} / month`, "month", subleaseBreakdown.rentQty, rentAmt]);
      slStyle(r1sl); r1sl.getCell(5).numFmt = "#,##0"; r1sl.getCell(6).numFmt = "$#,##0.00";
      const opAmt = subleaseBreakdown.opQty * subleaseBreakdown.opRate;
      const r2sl = ws.addRow([lineNo++, "Operating Cost Reimbursement (per MSA Section 3.3)", `$${subleaseBreakdown.opRate.toFixed(2)} per sq ft / month`, "sq ft", subleaseBreakdown.opQty, opAmt]);
      slStyle(r2sl); r2sl.getCell(5).numFmt = "#,##0"; r2sl.getCell(6).numFmt = "$#,##0.00";
    } else {
      const slRow = ws.addRow([lineNo++, "Office Sublease — Monthly Fixed Charges", "", "monthly", 1, subleaseTotal]);
      slStyle(slRow); slRow.getCell(5).numFmt = "#,##0"; slRow.getCell(6).numFmt = "$#,##0.00";
    }

    const slSub = ws.addRow(["", "", "", "", "Subtotal — Office Sublease", subleaseTotal]);
    slSubtotalRowNum = slSub.number;
    slSub.height = 15;
    slSub.eachCell((cell, col) => {
      cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FFFFF8E1" } };
      cell.font = { bold: col >= 5, size: 10, color: { argb: "FFB45309" } };
      cell.alignment = { vertical: "middle", horizontal: "right" };
      applyBorder(cell);
    });
    slSub.getCell(6).numFmt = "$#,##0.00";
  }

  // ── Grand Total ──
  const grandTotalResult = invoices.reduce((s, inv) => s + inv.total, 0) + omSubsidy + subleaseTotal;
  const allSubtotalRefs = [
    ...catSubtotalRows.map(r => `F${r}`),
    ...(omSubtotalRowNum > 0 ? [`F${omSubtotalRowNum}`] : []),
    ...(slSubtotalRowNum > 0 ? [`F${slSubtotalRowNum}`] : []),
  ].join("+");
  const gt = ws.addRow(["", "", "", "", "GRAND TOTAL",
    allSubtotalRefs ? { formula: `=${allSubtotalRefs}`, result: grandTotalResult } : grandTotalResult,
  ]);
  gt.height = 22;
  gt.eachCell((cell, col) => {
    cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: C.greenBg } };
    applyBorder(cell, "medium");
    if (col >= 5) {
      cell.font = { bold: true, size: 12, color: { argb: C.white } };
      cell.alignment = { vertical: "middle", horizontal: "right" };
    }
  });
  gt.getCell(6).numFmt = "$#,##0.00";

  // ── Applicable Sales row (categories + sublease, excluding OM Subsidy) ──
  ws.addRow([]);
  const applicableSalesTotal = totalCategorySubtotals + (slSubtotalRowNum > 0 ? subleaseTotal : 0);
  const applicableSalesRefs = [
    ...catSubtotalRows.map(r => `F${r}`),
    ...(slSubtotalRowNum > 0 ? [`F${slSubtotalRowNum}`] : []),
  ];
  const appSalesVal = applicableSalesRefs.length > 0
    ? { formula: `=SUM(${applicableSalesRefs.join(",")})`, result: applicableSalesTotal }
    : applicableSalesTotal;
  const appRow = ws.addRow(["", "Applicable Sales", "", "", "", appSalesVal]);
  appRow.height = 15;
  appRow.getCell(2).font = { bold: true, size: 10, color: { argb: C.black } };
  appRow.getCell(6).font = { size: 10, color: { argb: C.black } };
  appRow.getCell(6).numFmt = "$#,##0.00";

  ws.addRow([]);
  const genR = ws.addRow([`Generated: ${new Date().toLocaleDateString("en-US")}`]);
  merge(genR.number);
  genR.getCell(1).font = { italic: true, size: 9, color: { argb: C.border } };
}

/** Export multiple invoices — styled Summary tab + one tab per customer + optional raw data tabs */
async function exportAllToExcel(
  invoices: BillingInvoice[],
  period: string,
  wmsSourceMap?: Record<string, WmsSource> | null,
  orderEditsMap?: Record<string, Record<string, Record<string, number>>> | null,
  storageRows?: StorageRow[],
  omSubsidy?: number,
  subleaseTotal?: number,
  snapDate1?: string,
  snapDate2?: string,
  rawRows15?: StorageRawRow[],
  rawRowsLast?: StorageRawRow[],
  subleaseBreakdown?: { rentQty: number; rentRate: number; opQty: number; opRate: number },
  omInputs?: OmSheetInputs,
  includeBreakdown = true
) {
  if (invoices.length === 0) return;
  const wb = new ExcelJS.Workbook();

  // ── Build combined data arrays (shared by both modes) ──
  const allB2BData:     { custCode: string; orders: Record<string, unknown>[]; orderEdits: Record<string, Record<string, number>> }[] = [];
  const allInboundData: { custCode: string; orders: Record<string, unknown>[]; orderEdits: Record<string, Record<string, number>> }[] = [];
  const allB2CData:     { custCode: string; orders: Record<string, unknown>[]; orderEdits: Record<string, Record<string, number>> }[] = [];

  for (const inv of invoices) {
    const code   = inv.customer;
    const source = wmsSourceMap?.[code] ?? null;
    const edits  = orderEditsMap?.[code] ?? {};
    if (!source) continue;
    if (source.b2b.length > 0)       allB2BData.push({ custCode: code, orders: source.b2b, orderEdits: edits });
    if (source.receiving.length > 0) allInboundData.push({ custCode: code, orders: source.receiving, orderEdits: edits });
    if (source.b2c.length > 0)       allB2CData.push({ custCode: code, orders: source.b2c, orderEdits: edits });
  }

  // ── Add combined raw-data sheets ──
  let combinedB2BSheet:      string | undefined;
  let combinedInboundSheet:  string | undefined;
  let combinedB2CSheet:      string | undefined;
  let sharedStorageAvg:      string | undefined;

  if (allB2BData.length > 0)      { const { sheetName } = addCombinedB2BSheet(wb, allB2BData);         combinedB2BSheet     = sheetName; }
  if (allInboundData.length > 0)  { const { sheetName } = addCombinedInboundSheet(wb, allInboundData); combinedInboundSheet = sheetName; }
  if (allB2CData.length > 0)      { const { sheetName } = addCombinedB2CSheet(wb, allB2CData);         combinedB2CSheet     = sheetName; }
  if (storageRows && storageRows.length > 0) {
    const { avgSheetName } = addInventoryDetailSheets(wb, storageRows, snapDate1, snapDate2, rawRows15, rawRowsLast);
    sharedStorageAvg = avgSheetName;
  }

  // ── Per-customer SUMIF refs (all pointing to the combined sheets) ──
  const refsPerCust: Record<string, DataSheetRefs> = {};
  for (const inv of invoices) {
    const refs: DataSheetRefs = { filterCustomer: inv.customer };
    if (combinedB2BSheet)     refs.b2bSheet      = combinedB2BSheet;
    if (combinedInboundSheet) refs.inboundSheet   = combinedInboundSheet;
    if (combinedB2CSheet)     refs.b2cSheet       = combinedB2CSheet;
    if (sharedStorageAvg)     refs.storageAvgSheet = sharedStorageAvg;
    refsPerCust[inv.customer] = refs;
  }

  // ── Summary sheet — per-customer sections, qty via SUMIF on combined sheets ──
  addGroupSummaryFormulaSheet(
    wb, invoices, period, refsPerCust,
    omSubsidy ?? 0, subleaseTotal ?? 0, subleaseBreakdown
  );

  // ── "With Breakdown": add one invoice tab per customer ──
  if (includeBreakdown) {
    const usedNames = new Set<string>();
    for (const inv of invoices) {
      const refs = refsPerCust[inv.customer] ?? {};
      let name = (inv.customerName || inv.customer).slice(0, 28);
      if (usedNames.has(name)) name = `${name.slice(0, 24)}_${inv.customer.slice(-3)}`;
      usedNames.add(name);
      fillInvoiceSheetFormula(wb.addWorksheet(name), inv, refs);
    }
  }

  addRateTableSheet(wb);
  addOmSubsidySheet(wb, undefined, omInputs);
  await downloadWorkbook(wb, `Invoice_ALL_${period}.xlsx`);
}

// ─── Storage import constants ─────────────────────────────────────────────────

const STORAGE_LABEL_MAP: Record<string, string> = {
  // Standard types
  "bin": "storage_bin",
  "shelf": "storage_shelf",
  "carton": "storage_carton",
  "pallet short": "storage_pallet_short",
  "pallet regular": "storage_pallet_regular",
  "pallet tall": "storage_pallet_tall",
  "open floor": "storage_open_floor",
  // "Re" prefix variants (returns/rework locations — same storage billing)
  "re bin": "storage_bin",
  "re shelf": "storage_shelf",
  "re carton": "storage_carton",
  "re pallet short": "storage_pallet_short",
  "re pallet regular": "storage_pallet_regular",
  "re pallet tall": "storage_pallet_tall",
  "re open floor": "storage_open_floor",
  // Hyphenated / no-space variants
  "re-bin": "storage_bin",
  "re-shelf": "storage_shelf",
  "re-carton": "storage_carton",
  "re-pallet short": "storage_pallet_short",
  "re-pallet regular": "storage_pallet_regular",
  "re-pallet tall": "storage_pallet_tall",
  "rebin": "storage_bin",
  "reshelf": "storage_shelf",
  "recarton": "storage_carton",
};

/**
 * Resolve an occupancyInfo/locationType string to a billing storage key.
 * Tries exact match first, then strips common prefixes (re, rtrn, ret, rtn)
 * so "Re Bin" / "RE-BIN" / "Return Shelf" all map correctly.
 */
function resolveStorageKey(rawType: string): string | undefined {
  const t = rawType.trim().toLowerCase();
  // 1. Exact match
  if (STORAGE_LABEL_MAP[t]) return STORAGE_LABEL_MAP[t];
  // 2. Strip return/re prefix: "Re Bin", "Return Shelf", etc.
  const stripped1 = t.replace(/^(re(turn)?|rtrn|ret|rtn)[-\s]*/i, "").trim();
  if (stripped1 && STORAGE_LABEL_MAP[stripped1]) return STORAGE_LABEL_MAP[stripped1];
  // 3. Strip WMS occupancyInfo-style prefix: "Picking Bin", "Storage Pallet Regular", etc.
  const stripped2 = t.replace(/^(picking|storage|reserve|pick|stow|stowing)[-\s]*/i, "").trim();
  if (stripped2 && STORAGE_LABEL_MAP[stripped2]) return STORAGE_LABEL_MAP[stripped2];
  // 4. Also strip both layers: "Re Picking Bin" → "bin"
  const stripped3 = stripped1.replace(/^(picking|storage|reserve|pick|stow|stowing)[-\s]*/i, "").trim();
  if (stripped3 && STORAGE_LABEL_MAP[stripped3]) return STORAGE_LABEL_MAP[stripped3];
  return undefined;
}

const STORAGE_TEMPLATE_ROWS = [
  { key: "storage_bin",            label: "Bin" },
  { key: "storage_shelf",          label: "Shelf" },
  { key: "storage_carton",         label: "Carton" },
  { key: "storage_pallet_short",   label: "Pallet Short" },
  { key: "storage_pallet_regular", label: "Pallet Regular" },
  { key: "storage_pallet_tall",    label: "Pallet Tall" },
  { key: "storage_open_floor",     label: "Open Floor" },
];

// ─── Component ────────────────────────────────────────────────────────────────

export default function BillingPage() {
  const { user } = useAuth();

  const headers = useMemo(
    () => ({ Authorization: `Bearer ${user!.token}`, "Content-Type": "application/json" }),
    [user]
  );

  // ── invoice list ──
  const [invoices, setInvoices] = useState<BillingInvoice[]>([]);
  const [listLoading, setListLoading] = useState(false);

  // ── editor state ──
  const [editing, setEditing] = useState<BillingInvoice | null>(null);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState("");

  // ── new invoice form ──
  const [newCustomer, setNewCustomer] = useState("");
  const [newCustomerName, setNewCustomerName] = useState("");
  const [newYear, setNewYear] = useState(String(new Date().getFullYear()));
  const [newMonth, setNewMonth] = useState(String(new Date().getMonth() + 1).padStart(2, "0"));
  const [showNewForm, setShowNewForm] = useState(false);

  // ── customers from WMS ──
  const [customers, setCustomers] = useState<{ code: string; name: string }[]>([]);

  // ── auto-fetch state ──
  const [fetching, setFetching] = useState(false);
  const [fetchMsg, setFetchMsg] = useState("");

  // ── collapsed sections ──
  const [collapsed, setCollapsed] = useState<Set<BillingCategory>>(new Set());

  // ── "All Customers" export state ──
  const [allExporting, setAllExporting] = useState(false);
  const [allExportMsg, setAllExportMsg] = useState("");

  // ── Export preview modal ──
  type ExportPreviewTarget =
    | { mode: "single"; invoice: BillingInvoice }
    | { mode: "multi";  invoices: BillingInvoice[]; period: string; omSubsidy: number; subleaseTotal: number }
    | { mode: "list";   invoices: BillingInvoice[]; period: string };
  const [exportPreview, setExportPreview] = useState<ExportPreviewTarget | null>(null);

  // ── WMS source data (shown after auto-fetch) ──
  const [wmsSource, setWmsSource] = useState<WmsSource | null>(null);
  const [sourceTab, setSourceTab] = useState<"receiving" | "b2b" | "b2c" | "returns" | "storage">("receiving");
  const [showSource, setShowSource] = useState(false);
  const [sourcePage, setSourcePage] = useState(1);
  const SOURCE_PAGE_SIZE = 20;
  // per-order manual overrides: { orderCode: { billingKey: value } }
  const [orderEdits, setOrderEdits] = useState<Record<string, Record<string, number>>>({});
  // per-customer WMS source map for multi-mode exports
  const [wmsSourceMap, setWmsSourceMap] = useState<Record<string, WmsSource>>({});
  // per-customer order edits map: customerCode → orderCode → billingKey → number
  const [orderEditsMap, setOrderEditsMap] = useState<Record<string, Record<string, Record<string, number>>>>({});

  // ── last saved timestamp ──
  const [lastSavedAt, setLastSavedAt] = useState<Date | null>(null);

  // ── multi-customer combined invoice ──
  const [editGroup, setEditGroup] = useState<BillingInvoice[]>([]);
  const [activeIdx, setActiveIdx] = useState(0);

  // ── extra tabs: Rate Table / OM Subsidy / Office Sublease ──
  const [extraTab, setExtraTab] = useState<"none" | "rate-table" | "om-subsidy" | "sublease" | "summary" | "storage-summary">("none");
  const [omWages, setOmWages] = useState<string>("");
  const [omAllocPct, setOmAllocPct] = useState<string>("40");
  const S_OM = OM_SUBSIDY;
  const [omWcGrossRate,  setOmWcGrossRate]  = useState<string>(() => typeof window !== "undefined" ? (localStorage.getItem("billing_om_wc_gross")    ?? String(S_OM.wcGrossRate * 100)) : String(S_OM.wcGrossRate * 100));
  const [omWcDiscount,   setOmWcDiscount]   = useState<string>(() => typeof window !== "undefined" ? (localStorage.getItem("billing_om_wc_discount") ?? String(S_OM.wcDiscount * 100))  : String(S_OM.wcDiscount * 100));
  const [omGlRate,       setOmGlRate]       = useState<string>(() => typeof window !== "undefined" ? (localStorage.getItem("billing_om_gl_rate")     ?? String(S_OM.glRate * 100))      : String(S_OM.glRate * 100));
  const [omDentalFixed,  setOmDentalFixed]  = useState<string>(() => typeof window !== "undefined" ? (localStorage.getItem("billing_om_dental")      ?? String(S_OM.dental))            : String(S_OM.dental));
  const [omMedicalFixed, setOmMedicalFixed] = useState<string>(() => typeof window !== "undefined" ? (localStorage.getItem("billing_om_medical")     ?? String(S_OM.medical))           : String(S_OM.medical));

  /** Collect current OM Subsidy UI state into an OmSheetInputs object for Excel export.
   *  invoiceRevenue is optional — caller should pass the group's total when available */
  const getOmInputs = (invoiceRevenue = 0): OmSheetInputs => ({
    wages:          parseFloat(omWages)       || 0,
    allocPct:       parseFloat(omAllocPct)    || 0,
    dental:         parseFloat(omDentalFixed) || 0,
    medical:        parseFloat(omMedicalFixed)|| 0,
    wcGrossRate:    (parseFloat(omWcGrossRate)|| 0) / 100,
    wcDiscount:     (parseFloat(omWcDiscount) || 0) / 100,
    glRate:         (parseFloat(omGlRate)     || 0) / 100,
    invoiceRevenue,
  });

  // Office Sublease (top-level, not per-customer) — persisted to localStorage
  const SUBLEASE_RENT_RATE   = 1490;    // per month
  const SUBLEASE_OP_RATE     = 1.01;    // per sq ft / month
  const [subleaseRentQty, setSubleaseRentQty] = useState<string>(() =>
    typeof window !== "undefined" ? (localStorage.getItem("billing_sublease_rent_qty") ?? "1") : "1"
  );
  const [subleaseOpQty, setSubleaseOpQty] = useState<string>(() =>
    typeof window !== "undefined" ? (localStorage.getItem("billing_sublease_op_qty") ?? "1000") : "1000"
  );

  // ── new invoice form: multi-select ──
  const [isMultiSelect, setIsMultiSelect] = useState(false);
  const [selectedCustomers, setSelectedCustomers] = useState<string[]>([]);

  // ── Export loading state ──
  const [exportingNow, setExportingNow] = useState(false);

  // ── Storage import ──
  // StorageRawRow is defined at top-level (outside component)
  type StorageSnap = { data: Record<string, number>; file: string; rawRows?: StorageRawRow[] };
  // Per-customer storage state (same pattern as wmsSourceMap)
  type CustomerStorageState = {
    snap15:   StorageSnap | null;
    snapLast: StorageSnap | null;
    date15:   string;
    dateLast: string;
  };
  const [storage15, setStorage15] = useState<StorageSnap | null>(null);
  const [storageLast, setStorageLast] = useState<StorageSnap | null>(null);
  // Map: customerCode → their loaded storage (survives tab switches)
  const [storageMap, setStorageMap] = useState<Record<string, CustomerStorageState>>({});
  const [storageUploading15, setStorageUploading15] = useState(false);
  const [storageUploadingLast, setStorageUploadingLast] = useState(false);
  const [storageLoadingHistory, setStorageLoadingHistory] = useState(false);
  const [storageHistoryError, setStorageHistoryError] = useState("");
  const [storageHistoryDebug, setStorageHistoryDebug] = useState<{date15: string; dateLast: string; rows15: number; rowsLast: number; matched15: number; matchedLast: number} | null>(null);
  // User-configurable snapshot dates (defaults: 15th and last day of period)
  const [snapDate15,   setSnapDate15]   = useState("");
  const [snapDateLast, setSnapDateLast] = useState("");

  // Derived: merge 15일 + 말일 → avg
  const storageRows = useMemo<StorageRow[]>(() => {
    if (!storage15 && !storageLast) return [];
    return STORAGE_TEMPLATE_ROWS
      .map(r => {
        const qty15   = storage15?.data[r.key]   ?? 0;
        const qtyLast = storageLast?.data[r.key] ?? 0;
        return { key: r.key, label: r.label, qty15, qtyLast, avg: (qty15 + qtyLast) / 2 };
      })
      .filter(r => r.qty15 > 0 || r.qtyLast > 0);
  }, [storage15, storageLast]);

  // Parse WMS inventory export → count distinct locations per Location Type
  async function parseInventoryFile(file: File, customerCode: string): Promise<Record<string, number>> {
    const buf = await file.arrayBuffer();
    const { read, utils } = await import("xlsx");
    const wb = read(buf);
    const ws = wb.Sheets[wb.SheetNames[0]];
    const rows = utils.sheet_to_json<string[]>(ws, { header: 1 }) as string[][];

    // Normalize header: lowercase, strip spaces/underscores for flexible matching
    // e.g. "occupancyInfo" → "occupancyinfo", "Location Type" → "locationtype"
    const norm = (s: unknown) => String(s ?? "").toLowerCase().replace(/[\s_]/g, "");

    let headerIdx = -1, colLoc = -1, colLocType = -1, colCustomer = -1;
    for (let i = 0; i < Math.min(8, rows.length); i++) {
      const hdrs = rows[i].map(norm);
      // occupancyInfo takes priority; fallback to "location type" / "loctype"
      const iOcc  = hdrs.findIndex(h => h === "occupancyinfo" || h === "occupancy");
      const iType = hdrs.findIndex(h => h === "locationtype"  || h === "loctype");
      const iLoc  = hdrs.findIndex(h => h === "location"      || h === "loc");
      const iUsed = iOcc >= 0 ? iOcc : iType;
      if (iUsed >= 0 && iLoc >= 0) {
        headerIdx  = i;
        colLocType = iUsed;
        colLoc     = iLoc;
        colCustomer = hdrs.findIndex(h => h.includes("customer"));
        break;
      }
    }
    if (headerIdx < 0) throw new Error("Header row not found. File must contain 'Location' and 'occupancyInfo' (or 'Location Type') columns.");

    // Count distinct Location values per storage key, filtered by customer code.
    // Match strategy: exact → normalized-contains → fallback (single-customer file).
    const custNorm = (s: string) => s.toLowerCase().replace(/[\s\-_]/g, "");
    const custLower = customerCode ? custNorm(customerCode) : "";

    function custMatches(raw: string): boolean {
      if (!custLower) return true;
      const v = custNorm(raw);
      if (!v) return true; // empty column → single-customer file, include all
      return v === custLower || v.includes(custLower) || custLower.includes(v);
    }

    const parseRows = (useCustomerFilter: boolean): Record<string, Set<string>> => {
      const sets: Record<string, Set<string>> = {};
      for (let i = headerIdx + 1; i < rows.length; i++) {
        const row = rows[i];
        const locType = String(row[colLocType] ?? "").trim().toLowerCase();
        const loc     = String(row[colLoc]     ?? "").trim();
        if (!locType || !loc) continue;
        if (useCustomerFilter && colCustomer >= 0 && customerCode) {
          const cust = String(row[colCustomer] ?? "").trim();
          if (!custMatches(cust)) continue;
        }
        const key = resolveStorageKey(locType);
        if (!key) continue;
        (sets[key] ??= new Set()).add(loc);
      }
      return sets;
    };

    // Try with customer filter first; fall back to no-filter if 0 rows matched
    // (handles single-customer files where column has a different name format)
    let locSets = parseRows(true);
    if (Object.keys(locSets).length === 0) locSets = parseRows(false);

    const result: Record<string, number> = {};
    for (const [k, s] of Object.entries(locSets)) result[k] = s.size;
    return result;
  }

  // Helper: save storage snaps to localStorage keyed by period+customer
  function persistStorageToLocal(
    period: string,
    customerCode: string,
    snap15: StorageSnap | null,
    snapLast: StorageSnap | null,
    date1: string,
    date2: string
  ) {
    if (!snap15 && !snapLast) return;
    try {
      localStorage.setItem(`billing_storage_${period}_${customerCode}`, JSON.stringify({
        snap15:   snap15   ? { ...snap15,   date: date1 } : null,
        snapLast: snapLast ? { ...snapLast, date: date2 } : null,
      }));
    } catch { /* quota exceeded — ignore */ }
  }

  // Helper: read one customer's storage state from localStorage
  function getStorageFromLocal(period: string, customerCode: string): CustomerStorageState | null {
    try {
      const raw = localStorage.getItem(`billing_storage_${period}_${customerCode}`);
      if (!raw) return null;
      const { snap15, snapLast } = JSON.parse(raw) as {
        snap15:   (StorageSnap & { date: string }) | null;
        snapLast: (StorageSnap & { date: string }) | null;
      };
      return {
        snap15:   snap15   ? { data: snap15.data,   file: snap15.file,   rawRows: snap15.rawRows   } : null,
        snapLast: snapLast ? { data: snapLast.data, file: snapLast.file, rawRows: snapLast.rawRows } : null,
        date15:   snap15?.date   ?? "",
        dateLast: snapLast?.date ?? "",
      };
    } catch {
      return null;
    }
  }

  // Helper: restore storage for a specific customer from localStorage into active state
  function restoreStorageFromLocal(period: string, customerCode: string) {
    const cs = getStorageFromLocal(period, customerCode);
    if (cs) {
      setStorage15(cs.snap15);
      setStorageLast(cs.snapLast);
      setSnapDate15(cs.date15);
      setSnapDateLast(cs.dateLast);
    } else {
      setStorage15(null);
      setStorageLast(null);
    }
  }

  async function handleUpload15(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    if (!file || !editing) return;
    setStorageUploading15(true);
    try {
      const data = await parseInventoryFile(file, editing.customer);
      const snap = { data, file: file.name };
      setStorage15(snap);
      setStorageMap(prev => ({ ...prev, [editing.customer]: { snap15: snap, snapLast: storageLast, date15: snapDate15, dateLast: snapDateLast } }));
      persistStorageToLocal(editing.period, editing.customer, snap, storageLast, snapDate15, snapDateLast);
    } catch (err) {
      alert(err instanceof Error ? err.message : "Failed to parse file.");
    } finally {
      setStorageUploading15(false);
      e.target.value = "";
    }
  }

  async function handleUploadLast(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    if (!file || !editing) return;
    setStorageUploadingLast(true);
    try {
      const data = await parseInventoryFile(file, editing.customer);
      const snap = { data, file: file.name };
      setStorageLast(snap);
      setStorageMap(prev => ({ ...prev, [editing.customer]: { snap15: storage15, snapLast: snap, date15: snapDate15, dateLast: snapDateLast } }));
      persistStorageToLocal(editing.period, editing.customer, storage15, snap, snapDate15, snapDateLast);
    } catch (err) {
      alert(err instanceof Error ? err.message : "Failed to parse file.");
    } finally {
      setStorageUploadingLast(false);
      e.target.value = "";
    }
  }

  // ── Load storage data from inventory_history (Supabase) ──
  async function loadStorageFromHistory() {
    if (!editing) return;
    setStorageLoadingHistory(true);
    setStorageHistoryError("");
    setStorageHistoryDebug(null);

    try {
      const date15   = snapDate15   || `${editing.period}-15`;
      const [year, month] = editing.period.split("-").map(Number);
      const lastDayNum = new Date(year, month, 0).getDate();
      const dateLast = snapDateLast || `${editing.period}-${String(lastDayNum).padStart(2, "0")}`;
      const whCode   = "STOO1";

      // 1. Fetch WMS location list → build occupancyInfo lookup (reuse wms.ts helpers)
      const locRes = await fetch("/api/wms/warehouse/location/list", {
        method: "POST",
        headers,
        body: JSON.stringify({ page: 1, pageSize: 9999, warehouseCode: whCode, search: "", sortField: "WarehouseCode", sortDir: "asc" }),
      });
      const locJson = await locRes.json().catch(() => ({}));
      const locArr: Record<string, unknown>[] = Array.isArray(locJson?.data?.list)
        ? locJson.data.list
        : Array.isArray(locJson?.data) ? locJson.data : Array.isArray(locJson) ? locJson : [];

      // Use the same lookup builder as the history page (handles key normalization)
      const occupancyLookup = buildLocationOccupancyLookup(locArr);

      // 2. Query inventory_history via server API (uses service-role key, bypasses RLS)
      const fetchSnap = async (date: string): Promise<{ data: Record<string, number>; totalRows: number; matchedRows: number; actualDate: string; rawRows: StorageRawRow[] }> => {
        const url = `/api/billing/storage-snapshot?warehouseCode=${encodeURIComponent(whCode)}&customerCode=${encodeURIComponent(editing!.customer)}&date=${encodeURIComponent(date)}`;
        const res = await fetch(url);
        if (!res.ok) {
          const err = await res.json().catch(() => ({}));
          throw new Error(`Snapshot fetch error (${date}): ${err.error ?? res.status}`);
        }
        const json: {
          date: string; rows: number; locations: string[];
          rawRows?: Array<{
            location: string; sku: string; product_name: string | null;
            qty: number; available_qty: number | null;
            lot: string | null; expire_date: string | null;
            customer_code?: string; warehouse_code?: string;
          }>;
        } = await res.json();
        if (json.rows === 0) return { data: {}, totalRows: 0, matchedRows: 0, actualDate: date, rawRows: [] };

        // Use rawRows from API (full SKU/qty data); fall back to locations[] for older API
        const apiRows = json.rawRows ?? json.locations.map(loc => ({
          location: loc, sku: "", product_name: null, qty: 1, available_qty: null, lot: null, expire_date: null,
          customer_code: undefined, warehouse_code: undefined,
        }));

        const locSets: Record<string, Set<string>> = {};
        const rawRows: StorageRawRow[] = [];
        let matchedRows = 0;

        for (const row of apiRows) {
          if (!row.location) continue;
          const [zone, aisle, bay, level, position] = row.location.split("-");
          const fakeRow = {
            location: row.location, locationCode: row.location,
            zone, aisle, bay, level, position,
            zoneName: zone, aisleName: aisle, bayName: bay, levelName: level, positionName: position
          };
          const typeLabel = getLocationOccupancyInfo(occupancyLookup, fakeRow);
          const key = resolveStorageKey(typeLabel);

          // Always add to rawRows (evidence sheet shows ALL inventory)
          rawRows.push({
            location:       row.location,
            locationType:   typeLabel || "Unknown",
            sku:            row.sku,
            product_name:   row.product_name,
            qty:            row.qty,
            available_qty:  row.available_qty,
            lot:            row.lot,
            expire_date:    row.expire_date,
            customer_code:  row.customer_code,
            warehouse_code: row.warehouse_code,
          });

          // Only matched types contribute to billing calculation
          if (key) {
            matchedRows++;
            (locSets[key] ??= new Set()).add(row.location);
          }
        }
        const result: Record<string, number> = {};
        for (const [k, s] of Object.entries(locSets)) result[k] = s.size;
        return { data: result, totalRows: json.rows, matchedRows, actualDate: date, rawRows };
      };

      const [snap15, snapLast] = await Promise.all([
        fetchSnap(date15),
        fetchSnap(dateLast),
      ]);

      // Always store debug info
      setStorageHistoryDebug({
        date15, dateLast,
        rows15: snap15.totalRows,    rowsLast: snapLast.totalRows,
        matched15: snap15.matchedRows, matchedLast: snapLast.matchedRows,
      });

      const total15   = Object.values(snap15.data).reduce((s, v) => s + v, 0);
      const totalLast = Object.values(snapLast.data).reduce((s, v) => s + v, 0);

      if (snap15.totalRows === 0 && snapLast.totalRows === 0) {
        setStorageHistoryError(`No snapshot found for ${editing.customer} on ${date15} or ${dateLast}. Please run Save Now in the History page on those dates.`);
      } else if (total15 === 0 && totalLast === 0) {
        setStorageHistoryError(
          `Snapshots found (${date15}: ${snap15.totalRows} rows, ${dateLast}: ${snapLast.totalRows} rows) but 0 locations matched a known type. ` +
          `The WMS location list returned ${locArr.length} locations (${occupancyLookup.size} with occupancyInfo).`
        );
      } else {
        const s15  = { data: snap15.data,   file: `WMS History · ${date15}`,   rawRows: snap15.rawRows };
        const sLst = { data: snapLast.data, file: `WMS History · ${dateLast}`, rawRows: snapLast.rawRows };
        setStorage15(s15);
        setStorageLast(sLst);
        // Update per-customer storageMap
        const custState: CustomerStorageState = { snap15: s15, snapLast: sLst, date15, dateLast };
        setStorageMap(prev => ({ ...prev, [editing.customer]: custState }));
        // Persist to localStorage (per-customer key)
        persistStorageToLocal(editing.period, editing.customer, s15, sLst, date15, dateLast);
      }
    } catch (e) {
      setStorageHistoryError(e instanceof Error ? e.message : "Failed to load history data");
    } finally {
      setStorageLoadingHistory(false);
    }
  }

  function applyStorageToInvoice() {
    if (!editing || storageRows.length === 0) return;
    const updates: Record<string, number> = {};
    storageRows.forEach(r => {
      updates[r.key] = Math.round(r.avg * 100) / 100; // round to 2 decimals
    });
    setEditing(prev => {
      if (!prev) return prev;
      const items = prev.lineItems.map(item =>
        updates[item.id] !== undefined
          ? { ...item, qty: updates[item.id], autoFetched: true }
          : item
      );
      return { ...prev, lineItems: items, subtotals: calcSubtotals(items), total: calcTotal(items) };
    });
  }

  // Auto-apply storage to invoice whenever storageRows changes (WMS History loaded)
  useEffect(() => {
    if (storageRows.length > 0 && editing) {
      applyStorageToInvoice();
    }
  }, [storageRows]); // eslint-disable-line react-hooks/exhaustive-deps

  // ── load invoice list ──
  async function loadList() {
    setListLoading(true);
    try {
      const res = await fetch("/api/billing/invoices");
      if (res.ok) setInvoices(await res.json());
    } finally {
      setListLoading(false);
    }
  }

  // ── load customers ──
  useEffect(() => {
    loadList();
    // Fetch customer list from WMS
    fetch("/api/wms/combo/customer-by-ordertype/B2B?warehouseCode=", { headers })
      .then((r) => r.json())
      .then((j) => {
        const list = j?.data ?? j ?? [];
        if (Array.isArray(list)) {
          setCustomers(
            list.map((c: Record<string, unknown>) => ({
              code: String(c.customerCode ?? c.code ?? ""),
              name: String(c.customerName ?? c.name ?? ""),
            }))
          );
        }
      })
      .catch(() => {});
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  // ── persist sublease values to localStorage ──
  useEffect(() => { localStorage.setItem("billing_sublease_rent_qty", subleaseRentQty); }, [subleaseRentQty]);
  useEffect(() => { localStorage.setItem("billing_sublease_op_qty",   subleaseOpQty);   }, [subleaseOpQty]);
  useEffect(() => { localStorage.setItem("billing_om_wc_gross",    omWcGrossRate);  }, [omWcGrossRate]);
  useEffect(() => { localStorage.setItem("billing_om_wc_discount", omWcDiscount);   }, [omWcDiscount]);
  useEffect(() => { localStorage.setItem("billing_om_gl_rate",     omGlRate);       }, [omGlRate]);
  useEffect(() => { localStorage.setItem("billing_om_dental",      omDentalFixed);  }, [omDentalFixed]);
  useEffect(() => { localStorage.setItem("billing_om_medical",     omMedicalFixed); }, [omMedicalFixed]);

  // ── reset snapshot dates when editing period changes ──
  useEffect(() => {
    if (!editing?.period) return;
    const [y, m] = editing.period.split("-").map(Number);
    const lastDay = new Date(y, m, 0).getDate();
    setSnapDate15(`${editing.period}-15`);
    setSnapDateLast(`${editing.period}-${String(lastDay).padStart(2, "0")}`);
  }, [editing?.period]);

  // ── create new invoice (with rate master applied) ──
  async function createInvoice() {
    const period = `${newYear}-${newMonth}`;
    const name = customers.find((c) => c.code === newCustomer)?.name ?? newCustomerName;
    const inv = buildNewInvoice(newCustomer, name, period);

    // Apply customer-specific rate master if available
    try {
      const res = await fetch(`/api/billing/rates?customer=${encodeURIComponent(newCustomer)}`);
      if (res.ok) {
        const master: CustomerRateMaster | null = await res.json();
        if (master) {
          inv.lineItems = applyRateMaster(inv.lineItems, master.rates);
          inv.rateVersion = `custom (${new Date(master.updatedAt).toLocaleDateString("en-US")})`;
          inv.subtotals = calcSubtotals(inv.lineItems);
        }
      }
    } catch {
      // fallback to default rates silently
    }

    setEditing(inv);
    setEditGroup([inv]);
    setActiveIdx(0);
    setStorage15(null); setStorageLast(null);
    setShowNewForm(false);
    setFetchMsg("");
  }

  // ── create combined invoice for multiple customers ──
  async function createMultiInvoice() {
    if (selectedCustomers.length === 0) return;
    const period = `${newYear}-${newMonth}`;
    const groupId = `grp_${Date.now()}`;
    const invs: BillingInvoice[] = [];
    for (const code of selectedCustomers) {
      const name = customers.find(c => c.code === code)?.name ?? code;
      const inv = buildNewInvoice(code, name, period);
      inv.groupId = groupId;
      try {
        const res = await fetch(`/api/billing/rates?customer=${encodeURIComponent(code)}`);
        if (res.ok) {
          const master: CustomerRateMaster | null = await res.json();
          if (master) {
            inv.lineItems = applyRateMaster(inv.lineItems, master.rates);
            inv.rateVersion = `custom (${new Date(master.updatedAt).toLocaleDateString("en-US")})`;
            inv.subtotals = calcSubtotals(inv.lineItems);
          }
        }
      } catch { /* use default rates */ }
      invs.push(inv);
    }
    setEditGroup(invs);
    setActiveIdx(0);
    setEditing(invs[0]);
    setStorage15(null); setStorageLast(null);
    setShowNewForm(false); setFetchMsg("");
    setSelectedCustomers([]);
  }

  // ── open a grouped (combined) invoice set ──
  function openGroupInvoice(group: BillingInvoice[]) {
    const cloned = group.map(inv => mergeNewLineItems(JSON.parse(JSON.stringify(inv))));
    setEditGroup(cloned);
    setActiveIdx(0);
    setEditing(cloned[0]);
    // Use most-recent updatedAt across group as last-saved time
    const latestSaved = cloned.reduce<string | null>((latest, inv) =>
      !latest || inv.updatedAt > latest ? inv.updatedAt : latest, null);
    setLastSavedAt(latestSaved ? new Date(latestSaved) : null);
    // Restore saved orderEdits for each customer
    const restoredEditsMap: Record<string, Record<string, Record<string, number>>> = {};
    for (const inv of cloned) {
      restoredEditsMap[inv.customer] = inv.orderEdits ?? {};
    }
    setOrderEditsMap(restoredEditsMap);
    setOrderEdits(cloned[0].orderEdits ?? {});
    // Restore OM Subsidy settings from first invoice in group that has them
    const omSaved = cloned.find(inv => inv.omSettings)?.omSettings;
    if (omSaved) {
      setOmWages(omSaved.wages);
      setOmAllocPct(omSaved.allocPct);
      setOmWcGrossRate(omSaved.wcGrossRate);
      setOmWcDiscount(omSaved.wcDiscount);
      setOmGlRate(omSaved.glRate);
      setOmDentalFixed(omSaved.dental);
      setOmMedicalFixed(omSaved.medical);
    }

    // Restore per-customer storage from localStorage for all customers in group
    const newStorageMap: Record<string, CustomerStorageState> = {};
    for (const inv of cloned) {
      const cs = getStorageFromLocal(inv.period, inv.customer);
      if (cs) newStorageMap[inv.customer] = cs;
    }
    setStorageMap(newStorageMap);
    // Set active customer's storage
    const first = newStorageMap[cloned[0].customer];
    setStorage15(first?.snap15 ?? null);
    setStorageLast(first?.snapLast ?? null);
    setSnapDate15(first?.date15 ?? "");
    setSnapDateLast(first?.dateLast ?? "");

    // Restore saved WMS source data for each customer in group
    const restoredSourceMap: Record<string, WmsSource> = {};
    for (const inv of cloned) {
      if (inv.wmsSource) restoredSourceMap[inv.customer] = inv.wmsSource;
    }
    setWmsSourceMap(restoredSourceMap);
    const firstSource = restoredSourceMap[cloned[0].customer] ?? null;
    setWmsSource(firstSource);
    setShowSource(false);
    setFetchMsg(firstSource ? "✓ WMS data restored from last save." : "");
  }

  // ── get full group with current editing merged in at activeIdx ──
  function getCurrentGroup(): BillingInvoice[] {
    if (!editing) return editGroup;
    return editGroup.map((inv, i) =>
      i === activeIdx
        ? { ...editing, subtotals: calcSubtotals(editing.lineItems), total: calcTotal(editing.lineItems) }
        : inv
    );
  }

  // ── switch tab: save current editing → group, load new tab ──
  function switchTab(idx: number) {
    if (!editing || idx === activeIdx) return;
    const group = getCurrentGroup();

    // Save current customer's state (orders + storage)
    setWmsSourceMap(prev => ({ ...prev, [editing.customer]: wmsSource ?? prev[editing.customer] }));
    setOrderEditsMap(prev => ({ ...prev, [editing.customer]: orderEdits }));
    const curState: CustomerStorageState = { snap15: storage15, snapLast: storageLast, date15: snapDate15, dateLast: snapDateLast };
    setStorageMap(prev => ({ ...prev, [editing.customer]: curState }));

    setEditGroup(group);
    const newCust = group[idx].customer;
    setEditing(JSON.parse(JSON.stringify(group[idx])));
    setActiveIdx(idx);
    setExtraTab("none");
    setStorageHistoryError(""); setStorageHistoryDebug(null);
    setFetchMsg("");
    setShowSource(false);

    // Restore new customer's state (orders)
    setWmsSource(wmsSourceMap[newCust] ?? null);
    setOrderEdits(orderEditsMap[newCust] ?? {});

    // Restore storage for new customer (from in-memory map first, then localStorage)
    const newStorage = storageMap[newCust];
    if (newStorage) {
      setStorage15(newStorage.snap15);
      setStorageLast(newStorage.snapLast);
      setSnapDate15(newStorage.date15);
      setSnapDateLast(newStorage.dateLast);
    } else {
      restoreStorageFromLocal(group[idx].period, newCust);
    }
  }

  // ── slim wmsSource before saving: keep only fields used in the source panel ──
  function slimSource(src: WmsSource): WmsSource {
    const pick = (o: Record<string, unknown>, keys: string[]) => {
      const r: Record<string, unknown> = {};
      for (const k of keys) if (o[k] !== undefined) r[k] = o[k];
      return r;
    };
    const IB_KEYS = ["receiveOrderCode","orderCode","inboundOrderNo","receiveOrderNo","orderNo",
      "poNo","poNumber","referenceNo","inDate","receiveDate","orderDate","status","orderStatus",
      "inboundType","receiveType","totalQty","itemCount","cartonQty","boxQty","packageQty","cartonCount","comment"];
    const B2B_KEYS = ["shippingOrderCode","orderCode","shippingOrderNo",
      "outDate","deliveryDate","shippingDate","outboundDate","status","orderStatus",
      "totalQty","orderQty","skuQty","skuCount","itemCount","productCount","productQty","comment"];
    const B2C_KEYS = ["shippingOrderCode","orderCode","shippingOrderNo",
      "outDate","deliveryDate","shippingDate","totalQty","orderQty",
      "skuQty","skuCount","productCount","productQty","itemCount","status","orderStatus","comment"];
    const RTN_KEYS = ["returnOrderCode","orderCode","returnDate","inDate","orderDate","totalQty","qty","status","orderStatus"];
    return {
      receiving: src.receiving.map(o => pick(o, IB_KEYS)),
      b2b:       src.b2b.map(o => pick(o, B2B_KEYS)),
      b2c:       src.b2c.map(o => pick(o, B2C_KEYS)),
      returns:   src.returns.map(o => pick(o, RTN_KEYS)),
      b2bWarnings:        src.b2bWarnings,
      b2cStatusBreakdown: src.b2cStatusBreakdown,
    };
  }

  // ── save all invoices in combined group ──
  async function saveAllMulti(status: "draft" | "final") {
    if (!editing) return;
    setSaving(true); setSaveError("");
    // Flush current customer's orderEdits into the map before saving
    const flushedEditsMap = { ...orderEditsMap, [editing.customer]: orderEdits };
    const group = getCurrentGroup();
    // Snapshot current OM settings to attach to every invoice in the group
    const omSnap = {
      wages: omWages, allocPct: omAllocPct,
      wcGrossRate: omWcGrossRate, wcDiscount: omWcDiscount,
      glRate: omGlRate, dental: omDentalFixed, medical: omMedicalFixed,
    };
    try {
      const now = new Date().toISOString();
      // Flush current customer's wmsSource into map before saving
      const flushedSourceMap = {
        ...wmsSourceMap,
        ...(editing && wmsSource ? { [editing.customer]: wmsSource } : {}),
      };
      for (const inv of group) {
        const srcToSave = flushedSourceMap[inv.customer] ?? inv.wmsSource;
        const payload: BillingInvoice = {
          ...inv,
          status,
          updatedAt: now,
          orderEdits: flushedEditsMap[inv.customer] ?? {},
          omSettings: omSnap,
          wmsSource: srcToSave ? slimSource(srcToSave) : undefined,
        };
        const res = await fetch("/api/billing/invoices", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(payload),
        });
        if (!res.ok) throw new Error(`Save failed for ${inv.customer}`);
      }
      setLastSavedAt(new Date());
      // Update editGroup with saved status/timestamp (stay on current page)
      setEditGroup(prev => prev.map(inv => ({ ...inv, status, updatedAt: now })));
      setEditing(prev => prev ? { ...prev, status, updatedAt: now } : prev);
      loadList(); // refresh list in background
    } catch (e) {
      setSaveError(String(e instanceof Error ? e.message : e));
    } finally {
      setSaving(false);
    }
  }

  // ── open existing invoice ──
  function mergeNewLineItems(inv: BillingInvoice): BillingInvoice {
    // Add any line items that exist in the current default but not in the saved invoice
    // (handles rate table additions like Office Sublease added after initial save)
    const existingIds = new Set(inv.lineItems.map((i) => i.id));
    const defaults = buildDefaultLineItems();
    const missing = defaults.filter((d) => !existingIds.has(d.id));
    if (missing.length === 0) return inv;
    const merged = { ...inv, lineItems: [...inv.lineItems, ...missing] };
    merged.subtotals = calcSubtotals(merged.lineItems);
    merged.total = calcTotal(merged.lineItems);
    return merged;
  }

  function openInvoice(inv: BillingInvoice) {
    const cloned: BillingInvoice = JSON.parse(JSON.stringify(inv));
    const merged = mergeNewLineItems(cloned);
    setEditing(merged);
    setEditGroup([merged]);
    setActiveIdx(0);
    setLastSavedAt(merged.updatedAt ? new Date(merged.updatedAt) : null);
    // Restore saved orderEdits
    setOrderEdits(merged.orderEdits ?? {});
    setOrderEditsMap({ [merged.customer]: merged.orderEdits ?? {} });
    // Restore OM Subsidy settings
    if (merged.omSettings) {
      const s = merged.omSettings;
      setOmWages(s.wages);
      setOmAllocPct(s.allocPct);
      setOmWcGrossRate(s.wcGrossRate);
      setOmWcDiscount(s.wcDiscount);
      setOmGlRate(s.glRate);
      setOmDentalFixed(s.dental);
      setOmMedicalFixed(s.medical);
    }
    // Restore storage for this customer
    const cs = getStorageFromLocal(merged.period, merged.customer);
    setStorageMap(cs ? { [merged.customer]: cs } : {});
    setStorage15(cs?.snap15 ?? null);
    setStorageLast(cs?.snapLast ?? null);
    setSnapDate15(cs?.date15 ?? "");
    setSnapDateLast(cs?.dateLast ?? "");
    // Restore saved WMS source data (no re-fetch needed)
    if (merged.wmsSource) {
      setWmsSource(merged.wmsSource);
      setWmsSourceMap({ [merged.customer]: merged.wmsSource });
      setShowSource(false);
      setFetchMsg("✓ WMS data restored from last save.");
    } else {
      setFetchMsg("");
      setWmsSource(null);
      setShowSource(false);
    }
  }

  // ── update any field of a line item (rate는 Rate Master에서 관리, 편집 불가) ──
  const updateItem = useCallback((
    id: string,
    field: "qty" | "description" | "unit",
    raw: string
  ) => {
    setEditing((prev) => {
      if (!prev) return prev;
      const items = prev.lineItems.map((item) => {
        if (item.id !== id) return item;
        if (field === "qty") {
          const v = raw === "" ? 0 : parseFloat(raw);
          return { ...item, qty: isNaN(v) ? 0 : v, autoFetched: false };
        }
        return { ...item, [field]: raw };
      });
      return { ...prev, lineItems: items, subtotals: calcSubtotals(items), total: calcTotal(items) };
    });
  }, []);

  // ── shared: fetch WMS data for one customer/period → qty updates + raw source ──
  async function fetchWmsQty(
    customer: string,
    period: string
  ): Promise<{ updates: Record<string, number>; source: WmsSource }> {
    const [year, month] = period.split("-").map(Number);
    const lastDay = new Date(year, month, 0).getDate();

    // Send both formats — WMS APIs differ on which they accept
    const yyyymm     = `${year}${String(month).padStart(2, "0")}`;         // "202605"
    const startDash  = `${period}-01`;                                      // "2026-05-01"
    const endDash    = `${period}-${String(lastDay).padStart(2, "0")}`;    // "2026-05-31"
    const startCompact = `${yyyymm}01`;                                     // "20260501"
    const endCompact   = `${yyyymm}${String(lastDay).padStart(2, "0")}`;   // "20260531"

    // Normalize date string → YYYYMMDD (handles both "20260514" and "2026-05-14")
    function normDate(d: unknown): string {
      return String(d ?? "").replace(/-/g, "");
    }

    // B2B / B2C shipping: FA (Complete) within the period.
    const BILLING_STATUSES = new Set(["FA"]);
    function isShippingComplete(order: Record<string, unknown>): boolean {
      const status = String(order.status ?? order.orderStatus ?? "");
      if (!BILLING_STATUSES.has(status)) return false;
      const outRaw = normDate(
        order.outDate ?? order.deliveryDate ?? order.shippingDate ?? order.outboundDate ?? ""
      );
      if (!outRaw || outRaw.length < 6) return true; // no date → keep if billing status
      return outRaw.startsWith(yyyymm);
    }

    // Inbound receiving: status=DA (Complete) + inDate in period
    function isInboundInPeriod(order: Record<string, unknown>): boolean {
      const status = String(order.status ?? order.orderStatus ?? "");
      if (status && status !== "DA") return false;
      const raw = normDate(
        order.inDate ?? order.receiveDate ?? order.orderDate ?? ""
      );
      if (!raw || raw.length < 6) return true;
      return raw.startsWith(yyyymm);
    }

    // Returns: filter by return date + complete status
    function isReturnInPeriod(order: Record<string, unknown>): boolean {
      const raw = normDate(
        order.returnDate ?? order.inDate ?? order.orderDate ?? ""
      );
      if (!raw || raw.length < 6) return true;
      return raw.startsWith(yyyymm);
    }

    const updates: Record<string, number> = {};
    const source: WmsSource = { receiving: [], b2b: [], b2c: [], returns: [] };

    try {
      const PAGE_SIZE_IB = 500;
      const rawIB: Record<string, unknown>[] = [];
      for (let page = 1; page <= 20; page++) {
        const j = await fetch("/api/wms/receiving/list", {
          method: "POST", headers,
          body: JSON.stringify({
            page, limit: PAGE_SIZE_IB, pageSize: PAGE_SIZE_IB,
            customerCode: customer,
            startDate: startDash, endDate: endDash,
            fromDate: startDash,  toDate: endDash,
            orderDateFrom: startDash, orderDateTo: endDash,
            startOrderDate: startCompact, endOrderDate: endCompact,
          }),
        }).then((r) => r.json()).catch(() => null);
        const rows: Record<string, unknown>[] = j?.data?.list ?? j?.data ?? j?.list ?? [];
        if (!Array.isArray(rows) || rows.length === 0) break;
        rawIB.push(...rows);
        if (rows.length < PAGE_SIZE_IB) break;
      }
      const list = rawIB.filter(isInboundInPeriod);
      if (list.length > 0) {
        source.receiving = list;
        let cartons = 0;
        for (const ord of list) {
          const type = String(ord.inboundType ?? ord.receiveType ?? "").toLowerCase();
          // Container = charged separately, skip for per-carton count
          if (!type.includes("container") && !type.includes("cont")) {
            // Use carton-specific field if available, fall back to 1 per receiving order
            const cartonQty = ord.cartonQty ?? ord.boxQty ?? ord.packageQty ?? ord.cartonCount;
            cartons += cartonQty != null ? Number(cartonQty) : 1;
          }
        }
        if (cartons > 0) updates["inbound_carton"] = cartons;
      }
    } catch {}

    try {
      // Load ALL B2B orders for customer (no date filter — WMS filters by orderDate not outDate,
      // which would miss orders created in a prior month but shipped in the billing period).
      // isShippingComplete handles outDate filtering client-side.
      const PAGE_SIZE_B2B = 500;
      const rawB2B: Record<string, unknown>[] = [];
      for (let page = 1; page <= 20; page++) {
        const j = await fetch("/api/wms/shipping/list", {
          method: "POST", headers,
          body: JSON.stringify({
            page, limit: PAGE_SIZE_B2B, pageSize: PAGE_SIZE_B2B,
            orderType: "B2B", customerCode: customer, warehouseCode: "STOO1",
          }),
        }).then((r) => r.json()).catch(() => null);
        const rows: Record<string, unknown>[] = j?.data?.list ?? j?.data ?? j?.list ?? [];
        if (!Array.isArray(rows) || rows.length === 0) break;
        rawB2B.push(...rows);
        if (rows.length < PAGE_SIZE_B2B) break;
      }
      const list = rawB2B.filter(isShippingComplete);
      if (list.length > 0) {
        source.b2b = list;
        updates["b2b_order"] = list.length;

        // ── B2B task comment → billing line items ──────────────────────────────
        // Each task type maps to a specific billing item.
        // "Supplies" = supplies used for packing → counted as Carton Packing (b2b_carton_packing)
        let pickPiece = 0, pickCarton = 0, pickPallet = 0;
        let cartonPacking = 0, palletizing = 0;
        let labelQty = 0, insertQty = 0;
        let laborRegular = 0, laborOT = 0, laborWeekend = 0;
        const b2bWarnings: string[] = [];

        for (const order of list) {
          const tasks = parseTaskComment(String(order.comment ?? ""));

          const pp       = tasks["Picking per Piece"]    ?? 0;
          const pc       = tasks["Picking per Carton"]   ?? 0;
          const ppl      = tasks["Picking per Pallet"]   ?? 0;
          const oc       = tasks["Out per Carton"]       ?? 0;
          const op       = tasks["Out per Pallet"]       ?? 0;
          const supplies = tasks["Supplies"]             ?? 0;

          pickPiece  += pp;
          pickCarton += pc;
          pickPallet += ppl;

          // Labels: "Labels" / "Amazon Labels" / "FBA Labeling" → b2b_label
          labelQty += (tasks["Labels"]        ?? 0)
                    + (tasks["Amazon Labels"] ?? 0)
                    + (tasks["FBA Labeling"]  ?? 0);

          // Inserts → b2b_insert
          insertQty += tasks["Inserts"] ?? 0;

          // Carton Packing: only when oc > 0 && oc !== pc (actual repacking) → charge supplies qty
          if (oc > 0 && oc !== pc) cartonPacking += supplies;

          // Palletizing: Out per Pallet UNLESS equals Picking per Pallet
          if (op > 0 && op !== ppl) palletizing += op;

          // Labor Hours → Warehouse Labor billing items
          laborRegular += tasks["Labor Hours"]                   ?? 0;
          laborOT      += tasks["Labor Hours (OT)"]              ?? 0;
          laborWeekend += tasks["Labor Hours (Weekend/Holiday)"] ?? 0;

          // Warning: piece-level picking but no outbound container info
          if (pp > 0 && oc === 0 && op === 0 && supplies === 0) {
            const code = String(order.shippingOrderCode ?? order.orderCode ?? "");
            b2bWarnings.push(code);
          }
        }

        if (pickPiece     > 0) updates["b2b_pick_piece"]      = pickPiece;
        if (pickCarton    > 0) updates["b2b_pick_carton"]     = pickCarton;
        if (pickPallet    > 0) updates["b2b_pick_pallet"]     = pickPallet;
        if (cartonPacking > 0) updates["b2b_carton_packing"]  = cartonPacking;
        if (palletizing   > 0) updates["b2b_palletizing"]     = palletizing;
        if (b2bWarnings.length > 0) source.b2bWarnings = b2bWarnings;
        // B2B Labels & Inserts
        if (labelQty     > 0) updates["b2b_label"]         = labelQty;
        if (insertQty    > 0) updates["b2b_insert"]        = insertQty;
        // Labor Hours → Warehouse Labor
        if (laborRegular > 0) updates["labor_regular"]     = (updates["labor_regular"]     as number ?? 0) + laborRegular;
        if (laborOT      > 0) updates["labor_ot_weekday"]  = (updates["labor_ot_weekday"]  as number ?? 0) + laborOT;
        if (laborWeekend > 0) updates["labor_ot_weekend"]  = (updates["labor_ot_weekend"]  as number ?? 0) + laborWeekend;
      }
    } catch {}

    try {
      // Paginate using API total count — no arbitrary cap
      const PAGE_SIZE = 500;
      const rawB2C: Record<string, unknown>[] = [];
      let totalPages = 1;
      for (let page = 1; page <= totalPages; page++) {
        // No date filter — WMS filters by orderDate not outDate, which misses orders
        // created in a prior month but shipped in the billing period.
        // isShippingComplete handles outDate + FA-status filtering client-side.
        const baseBody = {
          page, pageSize: PAGE_SIZE, limit: PAGE_SIZE,
          orderType: "B2C", customerCode: customer, warehouseCode: "STOO1",
        };
        let pageRows: Record<string, unknown>[] = [];
        let totalCount = 0;
        for (const ep of ["/api/wms/shipping/b2c/list", "/api/wms/shipping/list"]) {
          const j = await fetch(ep, { method: "POST", headers, body: JSON.stringify(baseBody) }).then((r) => r.json()).catch(() => null);
          if (!j) continue;
          const rows: Record<string, unknown>[] = j?.data?.list ?? j?.data?.items ?? j?.data ?? j?.list ?? [];
          if (Array.isArray(rows) && rows.length > 0) {
            pageRows = rows;
            totalCount = Number(j?.data?.total ?? j?.total ?? j?.data?.count ?? rows.length);
            break;
          }
        }
        rawB2C.push(...pageRows);
        // Set total pages from first response
        if (page === 1 && totalCount > PAGE_SIZE) {
          totalPages = Math.ceil(totalCount / PAGE_SIZE);
        }
        if (pageRows.length < PAGE_SIZE) break; // no more data
      }
      // Build status breakdown for diagnostics (shows what's in WMS regardless of filter)
      const statusBreakdown: Record<string, number> = {};
      for (const o of rawB2C) {
        const s = String(o.status ?? o.orderStatus ?? "unknown");
        statusBreakdown[s] = (statusBreakdown[s] ?? 0) + 1;
      }
      if (Object.keys(statusBreakdown).length > 0) source.b2cStatusBreakdown = statusBreakdown;

      const listB2C = Array.isArray(rawB2C) ? rawB2C.filter(isShippingComplete) : [];
      if (listB2C.length > 0) {
        source.b2c = listB2C;
        updates["b2c_order"] = listB2C.length;
        const extraPicks = listB2C.reduce((s, o) => s + Math.max(0, Number(o.totalQty ?? o.orderQty ?? 0) - 5), 0);
        if (extraPicks > 0) updates["b2c_pick_piece"] = extraPicks;

        // Parse B2C task comments for labels, inserts, fragile, labor
        // Label: minimum 1 per order (shipping label is always required)
        let b2cLabelQty = 0, b2cInsertQty = 0, b2cFragileQty = 0;
        let b2cLaborRegular = 0, b2cLaborOT = 0, b2cLaborWeekend = 0;
        for (const order of listB2C) {
          const tasks = parseTaskComment(String(order.comment ?? ""));
          b2cLabelQty   += 1; // always 1 label per order
          b2cInsertQty  += (tasks["Inserts"] ?? 0);
          b2cFragileQty += (tasks["Fragile Pack"] ?? 0) + (tasks["Fragile"] ?? 0);
          b2cLaborRegular += tasks["Labor Hours"]                   ?? 0;
          b2cLaborOT      += tasks["Labor Hours (OT)"]              ?? 0;
          b2cLaborWeekend += tasks["Labor Hours (Weekend/Holiday)"] ?? 0;
        }
        updates["fulfillment_label"]  = (updates["fulfillment_label"]  as number ?? 0) + b2cLabelQty;
        if (b2cInsertQty   > 0) updates["fulfillment_insert"] = (updates["fulfillment_insert"] as number ?? 0) + b2cInsertQty;
        if (b2cFragileQty  > 0) updates["b2c_fragile"] = b2cFragileQty;
        if (b2cLaborRegular > 0) updates["labor_regular"]    = (updates["labor_regular"]    as number ?? 0) + b2cLaborRegular;
        if (b2cLaborOT      > 0) updates["labor_ot_weekday"] = (updates["labor_ot_weekday"] as number ?? 0) + b2cLaborOT;
        if (b2cLaborWeekend > 0) updates["labor_ot_weekend"] = (updates["labor_ot_weekend"] as number ?? 0) + b2cLaborWeekend;
      }
    } catch {}

    try {
      const r = await fetch("/api/wms/returns/list", {
        method: "POST", headers,
        body: JSON.stringify({
          page: 1, limit: 2000,
          customerCode: customer,
          startDate: startDash, endDate: endDash,
          fromDate: startDash,  toDate: endDash,
          orderDateFrom: startDash, orderDateTo: endDash,
          startOrderDate: startCompact, endOrderDate: endCompact,
        }),
      });
      if (r.ok) {
        const j = await r.json();
        const rawRet: Record<string, unknown>[] = j?.data?.list ?? j?.data ?? j?.list ?? [];
        const listRet = Array.isArray(rawRet) ? rawRet.filter(isReturnInPeriod) : [];
        if (listRet.length > 0) {
          source.returns = listRet;
          updates["return_receiving"] = listRet.length;
          const pieces = listRet.reduce((s, o) => s + Number(o.totalQty ?? o.qty ?? 0), 0);
          if (pieces > 0) updates["return_restock"] = pieces;
        }
      }
    } catch {}

    return { updates, source };
  }

  // ── auto-fetch for current editing invoice ──
  async function autoFetch() {
    if (!editing) return;
    setFetching(true);
    setFetchMsg("Fetching WMS data...");
    // NOTE: do NOT clear wmsSource or orderEdits here — user edits must survive a re-fetch.
    // wmsSource is replaced atomically when new data arrives (never set to null mid-flight).
    setShowSource(false);
    try {
      const { updates, source } = await fetchWmsQty(editing.customer, editing.period);
      setWmsSource(source);
      setWmsSourceMap(prev => ({ ...prev, [editing.customer]: source }));
      // Preserve existing orderEdits — only update map entry so tab-switch saves correctly
      setOrderEditsMap(prev => ({ ...prev, [editing.customer]: orderEdits }));
      const count = Object.keys(updates).length;
      setFetchMsg(
        count > 0
          ? `✓ ${count} fields auto-filled from WMS data. Verify and adjust as needed.`
          : "No matching data found in WMS for this period. Enter quantities manually."
      );
      if (count > 0) {
        setEditing((prev) => {
          if (!prev) return prev;
          const items = prev.lineItems.map((item) =>
            updates[item.id] !== undefined ? { ...item, qty: updates[item.id], autoFetched: true } : item
          );
          return { ...prev, lineItems: items, subtotals: calcSubtotals(items), total: calcTotal(items) };
        });
      }
    } catch {
      setFetchMsg("Failed to fetch WMS data. Enter quantities manually.");
    } finally {
      setFetching(false);
    }
  }

  // ── Export with auto-fetch: re-fetch any missing WMS source data before exporting ──
  async function handleExportWithFetch(
    group: BillingInvoice[],
    period: string,
    omSubsidyAmt: number,
    subleaseAmt: number,
    includeBreakdown = true
  ) {
    if (exportingNow) return;
    setExportingNow(true);
    try {
      // Merge current editing customer into source/edits maps
      const sourceMap: Record<string, WmsSource> = {
        ...wmsSourceMap,
        ...(editing && wmsSource ? { [editing.customer]: wmsSource } : {}),
      };
      const editsMap: Record<string, Record<string, Record<string, number>>> = {
        ...orderEditsMap,
        ...(editing ? { [editing.customer]: orderEdits } : {}),
      };

      // Auto-fetch WMS order data for any customer not yet in sourceMap
      for (const inv of group) {
        if (!sourceMap[inv.customer]) {
          try {
            const { source } = await fetchWmsQty(inv.customer, period);
            sourceMap[inv.customer] = source;
            setWmsSourceMap(prev => ({ ...prev, [inv.customer]: source }));
          } catch (e) {
            console.warn(`Auto-fetch failed for ${inv.customer}:`, e);
          }
        }
      }

      // Build merged storageMap (in-memory + current editing)
      const fullStorageMap: Record<string, CustomerStorageState> = {
        ...storageMap,
        ...(editing ? { [editing.customer]: { snap15: storage15, snapLast: storageLast, date15: snapDate15, dateLast: snapDateLast } } : {}),
      };

      // Aggregate storage across ALL customers for the Storage snapshot / avg sheets
      const allCustStorages = group.map(inv => fullStorageMap[inv.customer]).filter(Boolean);
      const hasAnyStorage   = allCustStorages.length > 0;

      const effectiveStorageRows = hasAnyStorage
        ? STORAGE_TEMPLATE_ROWS
            .map(r => {
              // Sum qty from every customer for each storage type
              const qty15   = allCustStorages.reduce((s, cs) => s + (cs!.snap15?.data[r.key]   ?? 0), 0);
              const qtyLast = allCustStorages.reduce((s, cs) => s + (cs!.snapLast?.data[r.key] ?? 0), 0);
              return { key: r.key, label: r.label, qty15, qtyLast, avg: (qty15 + qtyLast) / 2 };
            })
            .filter(r => r.qty15 > 0 || r.qtyLast > 0)
        : storageRows;

      const firstCustStorage  = allCustStorages[0];
      const effectiveDate15   = firstCustStorage?.date15   || snapDate15   || undefined;
      const effectiveDateLast = firstCustStorage?.dateLast || snapDateLast || undefined;

      // Concatenate rawRows from ALL customers so the evidence sheet shows full warehouse inventory
      const effectiveRawRows15: StorageRawRow[] = group.flatMap(inv =>
        fullStorageMap[inv.customer]?.snap15?.rawRows ?? []
      );
      const effectiveRawRowsLast: StorageRawRow[] = group.flatMap(inv =>
        fullStorageMap[inv.customer]?.snapLast?.rawRows ?? []
      );

      const slBreakdown = subleaseAmt > 0 ? {
        rentQty: parseFloat(subleaseRentQty) || 0, rentRate: SUBLEASE_RENT_RATE,
        opQty:   parseFloat(subleaseOpQty)   || 0, opRate:   SUBLEASE_OP_RATE,
      } : undefined;

      const groupInvRev = group.reduce((s, inv) => s + inv.total, 0) + subleaseAmt;
      await exportAllToExcel(
        group, period, sourceMap, editsMap,
        effectiveStorageRows, omSubsidyAmt, subleaseAmt,
        effectiveDate15, effectiveDateLast,
        effectiveRawRows15, effectiveRawRowsLast,
        slBreakdown, getOmInputs(groupInvRev), includeBreakdown
      );
    } finally {
      setExportingNow(false);
    }
  }

  // ── Shared helper: build storage rows from localStorage for a customer ──
  function getStorageRowsFromLocal(period: string, customerCode: string): {
    rows: StorageRow[];
    date15: string;
    dateLast: string;
    rawRows15: StorageRawRow[] | undefined;
    rawRowsLast: StorageRawRow[] | undefined;
  } {
    const cs = getStorageFromLocal(period, customerCode);
    if (!cs || (!cs.snap15 && !cs.snapLast)) {
      return { rows: [], date15: "", dateLast: "", rawRows15: undefined, rawRowsLast: undefined };
    }
    const rows = STORAGE_TEMPLATE_ROWS
      .map(r => {
        const qty15   = cs.snap15?.data[r.key]   ?? 0;
        const qtyLast = cs.snapLast?.data[r.key] ?? 0;
        return { key: r.key, label: r.label, qty15, qtyLast, avg: (qty15 + qtyLast) / 2 };
      })
      .filter(r => r.qty15 > 0 || r.qtyLast > 0);
    return { rows, date15: cs.date15, dateLast: cs.dateLast, rawRows15: cs.snap15?.rawRows, rawRowsLast: cs.snapLast?.rawRows };
  }

  // ── Export invoices from the list view (auto-fetch all WMS + storage data) ──
  async function handleExportFromList(invoices: BillingInvoice[], period: string, includeBreakdown = true) {
    if (exportingNow || invoices.length === 0) return;
    setExportingNow(true);
    try {
      const sourceMap: Record<string, WmsSource> = {};
      // Auto-fetch WMS order data for all customers
      for (const inv of invoices) {
        try {
          const { source } = await fetchWmsQty(inv.customer, period);
          sourceMap[inv.customer] = source;
        } catch { /* skip on error */ }
      }

      // Storage: load each customer's storage from localStorage, aggregate + concatenate rawRows
      const storagePerCust = invoices.map(inv => getStorageFromLocal(period, inv.customer)).filter(Boolean);
      const firstStorageLoc = storagePerCust[0];

      // Sum storage quantities across all customers for the snapshot/avg sheets
      const storageRows: StorageRow[] = STORAGE_TEMPLATE_ROWS
        .map(r => {
          const qty15   = storagePerCust.reduce((s, cs) => s + (cs!.snap15?.data[r.key]   ?? 0), 0);
          const qtyLast = storagePerCust.reduce((s, cs) => s + (cs!.snapLast?.data[r.key] ?? 0), 0);
          return { key: r.key, label: r.label, qty15, qtyLast, avg: (qty15 + qtyLast) / 2 };
        })
        .filter(r => r.qty15 > 0 || r.qtyLast > 0);

      // Concatenate ALL customers' rawRows for evidence sheets
      const allRawRows15   = storagePerCust.flatMap(s => s!.snap15?.rawRows   ?? []);
      const allRawRowsLast = storagePerCust.flatMap(s => s!.snapLast?.rawRows ?? []);

      const listRentQty     = parseFloat(subleaseRentQty) || 0;
      const listOpQty       = parseFloat(subleaseOpQty)   || 0;
      const listSubleaseAmt = listRentQty * SUBLEASE_RENT_RATE + listOpQty * SUBLEASE_OP_RATE;
      const listSlBreakdown = listSubleaseAmt > 0 ? {
        rentQty: listRentQty, rentRate: SUBLEASE_RENT_RATE,
        opQty:   listOpQty,   opRate:   SUBLEASE_OP_RATE,
      } : undefined;

      const listInvRev = invoices.reduce((s, inv) => s + inv.total, 0) + listSubleaseAmt;
      const listOmInputs = getOmInputs(listInvRev);
      if (invoices.length === 1) {
        await exportInvoiceToExcel(
          invoices[0], sourceMap[invoices[0].customer] ?? null, {},
          storageRows, firstStorageLoc?.date15 || undefined, firstStorageLoc?.dateLast || undefined,
          allRawRows15.length > 0 ? allRawRows15 : undefined,
          allRawRowsLast.length > 0 ? allRawRowsLast : undefined,
          listOmInputs, includeBreakdown
        );
      } else {
        await exportAllToExcel(
          invoices, period, sourceMap, {},
          storageRows, 0, listSubleaseAmt,
          firstStorageLoc?.date15 || undefined, firstStorageLoc?.dateLast || undefined,
          allRawRows15.length > 0 ? allRawRows15 : undefined,
          allRawRowsLast.length > 0 ? allRawRowsLast : undefined,
          listSlBreakdown, listOmInputs, includeBreakdown
        );
      }
    } finally {
      setExportingNow(false);
    }
  }

  // ── "All Customers" export: fetch all + multi-sheet Excel ──
  async function exportAllCustomers() {
    if (customers.length === 0) return;
    const period = `${newYear}-${newMonth}`;
    setAllExporting(true);
    setAllExportMsg(`Fetching data for ${customers.length} customers...`);
    try {
      const invoiceList: BillingInvoice[] = [];
      const sourceMap: Record<string, WmsSource> = {};
      for (let i = 0; i < customers.length; i++) {
        const c = customers[i];
        setAllExportMsg(`Fetching ${c.code} (${i + 1}/${customers.length})...`);
        const { updates, source } = await fetchWmsQty(c.code, period);
        sourceMap[c.code] = source;
        const inv = buildNewInvoice(c.code, c.name, period);
        if (Object.keys(updates).length > 0) {
          inv.lineItems = inv.lineItems.map((item) =>
            updates[item.id] !== undefined ? { ...item, qty: updates[item.id], autoFetched: true } : item
          );
        }
        inv.subtotals = calcSubtotals(inv.lineItems);
        inv.total = calcTotal(inv.lineItems);
        invoiceList.push(inv);
      }
      // Storage: load each customer's storage, aggregate counts + concatenate rawRows
      const storagePerCust2 = customers.map(c => getStorageFromLocal(period, c.code)).filter(Boolean);
      const firstStorage2   = storagePerCust2[0];
      const aggStorageRows2: StorageRow[] = STORAGE_TEMPLATE_ROWS
        .map(r => {
          const qty15   = storagePerCust2.reduce((s, cs) => s + (cs!.snap15?.data[r.key]   ?? 0), 0);
          const qtyLast = storagePerCust2.reduce((s, cs) => s + (cs!.snapLast?.data[r.key] ?? 0), 0);
          return { key: r.key, label: r.label, qty15, qtyLast, avg: (qty15 + qtyLast) / 2 };
        })
        .filter(r => r.qty15 > 0 || r.qtyLast > 0);
      const allRawRows15b   = storagePerCust2.flatMap(s => s!.snap15?.rawRows   ?? []);
      const allRawRowsLastb = storagePerCust2.flatMap(s => s!.snapLast?.rawRows ?? []);
      const allRentQty2       = parseFloat(subleaseRentQty) || 0;
      const allOpQty2         = parseFloat(subleaseOpQty)   || 0;
      const allCustSubleaseAmt = allRentQty2 * SUBLEASE_RENT_RATE + allOpQty2 * SUBLEASE_OP_RATE;
      const allSlBreakdown2 = allCustSubleaseAmt > 0 ? {
        rentQty: allRentQty2, rentRate: SUBLEASE_RENT_RATE,
        opQty:   allOpQty2,   opRate:   SUBLEASE_OP_RATE,
      } : undefined;
      await exportAllToExcel(
        invoiceList, period, sourceMap, {},
        aggStorageRows2, 0, allCustSubleaseAmt,
        firstStorage2?.date15 || undefined, firstStorage2?.dateLast || undefined,
        allRawRows15b.length > 0 ? allRawRows15b : undefined,
        allRawRowsLastb.length > 0 ? allRawRowsLastb : undefined,
        allSlBreakdown2,
      );
      setAllExportMsg(`✓ Exported ${invoiceList.length} customers to Invoice_ALL_${period}.xlsx`);
    } catch {
      setAllExportMsg("Export failed. Please try again.");
    } finally {
      setAllExporting(false);
    }
  }

  // ── save invoice (single or multi) ──
  async function saveInvoice(status: "draft" | "final") {
    if (!editing) return;
    if (editGroup.length > 1) { await saveAllMulti(status); return; }
    setSaving(true);
    setSaveError("");
    try {
      const now = new Date().toISOString();
      const payload: BillingInvoice = {
        ...editing,
        subtotals: calcSubtotals(editing.lineItems),
        total: calcTotal(editing.lineItems),
        status,
        updatedAt: now,
        orderEdits,   // persist per-order qty overrides
        omSettings: {
          wages: omWages, allocPct: omAllocPct,
          wcGrossRate: omWcGrossRate, wcDiscount: omWcDiscount,
          glRate: omGlRate, dental: omDentalFixed, medical: omMedicalFixed,
        },
        wmsSource: (wmsSource ?? editing.wmsSource) ? slimSource(wmsSource ?? editing.wmsSource!) : undefined,
      };
      const res = await fetch("/api/billing/invoices", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      if (!res.ok) throw new Error("Save failed");
      setLastSavedAt(new Date());
      // Stay on current page — just update status/timestamp in state
      setEditing(prev => prev ? { ...prev, status, updatedAt: now } : prev);
      setEditGroup(prev => prev.map((inv, i) => i === activeIdx ? { ...inv, status, updatedAt: now } : inv));
      loadList(); // refresh list in background
    } catch (e) {
      setSaveError(String(e instanceof Error ? e.message : e));
    } finally {
      setSaving(false);
    }
  }

  // ── delete invoice ──
  async function deleteInvoice(id: string) {
    if (!confirm("Delete this invoice?")) return;
    await fetch(`/api/billing/invoices?id=${encodeURIComponent(id)}`, { method: "DELETE" });
    await loadList();
  }

  // ── delete group (all invoices in the combined group) ──
  async function deleteGroup(ginvs: BillingInvoice[]) {
    if (!confirm(`Delete all ${ginvs.length} invoices in this group?`)) return;
    await Promise.all(
      ginvs.map((inv) =>
        fetch(`/api/billing/invoices?id=${encodeURIComponent(inv.id)}`, { method: "DELETE" })
      )
    );
    await loadList();
  }

  function toggleCollapse(cat: BillingCategory) {
    setCollapsed((prev) => {
      const next = new Set(prev);
      if (next.has(cat)) next.delete(cat); else next.add(cat);
      return next;
    });
  }

  // ── Derived ──
  const currentTotal = editing ? calcTotal(editing.lineItems) : 0;
  const isMultiMode = editGroup.length > 1;
  const years = [2024, 2025, 2026, 2027].map(String);

  // Group invoices for list view: grouped by groupId, singles stay as-is
  type InvoiceListItem =
    | { type: "single"; invoice: BillingInvoice }
    | { type: "group"; groupId: string; invoices: BillingInvoice[] };

  const invoiceListItems = useMemo<InvoiceListItem[]>(() => {
    const groups = new Map<string, BillingInvoice[]>();
    const singles: BillingInvoice[] = [];
    for (const inv of invoices) {
      if (inv.groupId) {
        const g = groups.get(inv.groupId) ?? [];
        g.push(inv);
        groups.set(inv.groupId, g);
      } else {
        singles.push(inv);
      }
    }
    const result: InvoiceListItem[] = [];
    // Merge singles and groups, sorted by latest updatedAt
    for (const inv of singles) result.push({ type: "single", invoice: inv });
    groups.forEach((invs, groupId) => result.push({ type: "group", groupId, invoices: invs }));
    result.sort((a, b) => {
      const aDate = a.type === "single" ? a.invoice.updatedAt : a.invoices[0].updatedAt;
      const bDate = b.type === "single" ? b.invoice.updatedAt : b.invoices[0].updatedAt;
      return bDate.localeCompare(aDate);
    });
    return result;
  }, [invoices]);

  const [expandedGroups, setExpandedGroups] = useState<Set<string>>(new Set());

  // ─────────────────────────────────────────────────────────────────────────────
  // RENDER
  // ─────────────────────────────────────────────────────────────────────────────

  // ─── Export Preview Modal (shared between editor + list view) ───────────────
  const exportPreviewModal = exportPreview && (() => {
    const subleaseRent = (parseFloat(subleaseRentQty) || 0) * SUBLEASE_RENT_RATE;
    const subleaseOp   = (parseFloat(subleaseOpQty)   || 0) * SUBLEASE_OP_RATE;
    const subleaseAmt  = subleaseRent + subleaseOp;

    let previewInvoices: BillingInvoice[] = [];
    let previewOmSubsidy = 0;
    let previewSublease  = 0;
    let previewPeriod    = "";

    if (exportPreview.mode === "single") {
      previewInvoices  = [exportPreview.invoice];
      previewPeriod    = exportPreview.invoice.period;
    } else if (exportPreview.mode === "multi") {
      previewInvoices  = exportPreview.invoices;
      previewOmSubsidy = exportPreview.omSubsidy;
      previewSublease  = exportPreview.subleaseTotal;
      previewPeriod    = exportPreview.period;
    } else {
      previewInvoices  = exportPreview.invoices;
      previewSublease  = subleaseAmt;
      previewPeriod    = exportPreview.period;
    }

    const invTotal   = previewInvoices.reduce((s, inv) => s + inv.total, 0);
    const grandTotal = invTotal + previewOmSubsidy + previewSublease;
    const fmt = formatUSD;
    const isMulti = previewInvoices.length > 1;

    function doExport(includeBreakdown: boolean) {
      if (exportPreview!.mode === "single") {
        const inv = exportPreview!.invoice as BillingInvoice;
        if (editing && editing.id === inv.id && wmsSource) {
          // Inside the editor — use live state
          const singleInvRev = inv.total + ((parseFloat(subleaseRentQty)||0)*SUBLEASE_RENT_RATE + (parseFloat(subleaseOpQty)||0)*SUBLEASE_OP_RATE);
          exportInvoiceToExcel(
            inv, wmsSource, orderEdits,
            storageRows, snapDate15 || undefined, snapDateLast || undefined,
            storage15?.rawRows, storageLast?.rawRows, getOmInputs(singleInvRev), includeBreakdown
          ).catch(console.error);
        } else {
          // Outside editor (list view) — auto-fetch WMS + load storage from localStorage
          handleExportFromList([inv], inv.period, includeBreakdown).catch(console.error);
        }
      } else if (exportPreview!.mode === "multi") {
        const ep = exportPreview as Extract<typeof exportPreview, { mode: "multi" }>;
        handleExportWithFetch(ep.invoices, ep.period, ep.omSubsidy, ep.subleaseTotal, includeBreakdown).catch(console.error);
      } else {
        // "list" mode — from list view
        const ep = exportPreview as Extract<typeof exportPreview, { mode: "list" }>;
        handleExportFromList(ep.invoices, ep.period, includeBreakdown).catch(console.error);
      }
      setExportPreview(null);
    }

    // Build flat table rows for the preview
    type PreviewRow =
      | { type: "secHeader"; label: string; color: "blue" | "amber" | "purple" }
      | { type: "item";   no: number; description: string; rate: string; unit: string; qty: string; amount: number }
      | { type: "subtotal"; label: string; amount: number }
      | { type: "grandTotal"; amount: number };

    const rows: PreviewRow[] = [];
    let lineNo = 1;
    let secNo  = 1;

    // ── Per-customer sections ─────────────────────────────────────────────────
    for (const inv of previewInvoices) {
      const custLabel = isMulti
        ? `${secNo}. ${inv.customerName || inv.customer}`
        : `${secNo}. ${inv.customerName || inv.customer}`;
      rows.push({ type: "secHeader", label: custLabel, color: "blue" });
      secNo++;
      for (const cat of BILLING_CATEGORIES) {
        const amt = inv.subtotals?.[cat] ?? 0;
        if (amt === 0) continue;
        rows.push({ type: "item", no: lineNo++, description: cat, rate: "—", unit: "—", qty: "—", amount: amt });
      }
      rows.push({ type: "subtotal", label: `Subtotal — ${inv.customerName || inv.customer}`, amount: inv.total });
    }

    // ── Office Sublease section ───────────────────────────────────────────────
    if (previewSublease > 0) {
      rows.push({ type: "secHeader", label: `${secNo}. Office Sublease`, color: "amber" });
      secNo++;
      rows.push({ type: "item", no: lineNo++, description: "Monthly Office Rent (per MSA Section 3.2)",           rate: fmt(SUBLEASE_RENT_RATE),  unit: "per month",              qty: String(parseFloat(subleaseRentQty)||0), amount: subleaseRent });
      rows.push({ type: "item", no: lineNo++, description: "Operating Cost Reimbursement (per MSA Section 3.3)",  rate: fmt(SUBLEASE_OP_RATE),    unit: "per square foot per month", qty: Number(parseFloat(subleaseOpQty)||0).toLocaleString(), amount: subleaseOp });
      rows.push({ type: "subtotal", label: "Subtotal — Office Sublease", amount: previewSublease });
    }

    // ── OM Subsidy section ────────────────────────────────────────────────────
    if (previewOmSubsidy > 0) {
      const wages = parseFloat(omWages) || 0;
      const allocPct = Math.max(0, Math.min(100, parseFloat(omAllocPct) || 0));
      rows.push({ type: "secHeader", label: `${secNo}. Operations Manager Subsidy`, color: "purple" });
      rows.push({ type: "item", no: lineNo++, description: "Operations Manager Salary Subsidy (per MSA Section 4)", rate: fmt(wages), unit: "of monthly cost", qty: `${allocPct.toFixed(1)}%`, amount: previewOmSubsidy });
      rows.push({ type: "subtotal", label: "Subtotal — OM Subsidy", amount: previewOmSubsidy });
    }

    rows.push({ type: "grandTotal", amount: grandTotal });

    const secHdrBg: Record<string, string> = {
      blue:   "bg-[#BDD7EE] text-[#1B2F55]",
      amber:  "bg-amber-100 text-amber-900",
      purple: "bg-purple-100 text-purple-900",
    };

    return (
      <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/40 backdrop-blur-sm">
        <div className="bg-white rounded-2xl shadow-2xl w-full max-w-3xl max-h-[90vh] flex flex-col overflow-hidden">

          {/* Header */}
          <div className="flex items-center justify-between px-6 py-4 border-b border-slate-100 flex-shrink-0">
            <div>
              <h2 className="text-base font-bold text-slate-900">Export Summary</h2>
              <p className="text-xs text-slate-400 mt-0.5">{periodLabel(previewPeriod)}{isMulti ? ` · ${previewInvoices.length} customers` : ""}</p>
            </div>
            <button onClick={() => setExportPreview(null)} className="text-slate-400 hover:text-slate-700 transition-colors">
              <X className="w-5 h-5" />
            </button>
          </div>

          {/* Table */}
          <div className="overflow-y-auto flex-1">
            <table className="w-full text-xs border-collapse">
              <thead className="sticky top-0 z-10">
                <tr className="bg-[#2E5FA3] text-white">
                  <th className="px-3 py-2 text-center font-semibold w-10">No.</th>
                  <th className="px-3 py-2 text-left font-semibold">Description</th>
                  <th className="px-3 py-2 text-right font-semibold w-28">Rate</th>
                  <th className="px-3 py-2 text-left font-semibold w-32">Unit</th>
                  <th className="px-3 py-2 text-right font-semibold w-20">Qty</th>
                  <th className="px-3 py-2 text-right font-semibold w-28">Amount</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((row, ri) => {
                  if (row.type === "secHeader") return (
                    <tr key={ri} className={secHdrBg[row.color]}>
                      <td colSpan={6} className="px-3 py-2 font-bold text-sm">{row.label}</td>
                    </tr>
                  );
                  if (row.type === "item") return (
                    <tr key={ri} className={ri % 2 === 0 ? "bg-white" : "bg-slate-50/60"}>
                      <td className="px-3 py-1.5 text-center text-slate-400">{row.no}</td>
                      <td className="px-3 py-1.5 text-slate-800">{row.description}</td>
                      <td className="px-3 py-1.5 text-right font-mono text-teal-700 font-semibold">{row.rate}</td>
                      <td className="px-3 py-1.5 text-slate-500">{row.unit}</td>
                      <td className="px-3 py-1.5 text-right tabular-nums text-slate-700">{row.qty}</td>
                      <td className="px-3 py-1.5 text-right tabular-nums font-semibold text-slate-900">{fmt(row.amount)}</td>
                    </tr>
                  );
                  if (row.type === "subtotal") return (
                    <tr key={ri} className="bg-[#F2F2F2]">
                      <td colSpan={5} className="px-3 py-1.5 text-right font-semibold text-slate-700 text-xs">
                        {row.label}
                      </td>
                      <td className="px-3 py-1.5 text-right tabular-nums font-bold text-slate-900">{fmt(row.amount)}</td>
                    </tr>
                  );
                  if (row.type === "grandTotal") return (
                    <tr key={ri} className="bg-[#375623]">
                      <td colSpan={5} className="px-3 py-2.5 text-right font-bold text-white text-sm tracking-wide">
                        GRAND TOTAL
                      </td>
                      <td className="px-3 py-2.5 text-right tabular-nums font-bold text-white text-base">{fmt(row.amount)}</td>
                    </tr>
                  );
                  return null;
                })}
              </tbody>
            </table>
          </div>

          {/* Footer */}
          <div className="border-t border-slate-100 px-6 py-3.5 bg-slate-50 flex justify-end gap-2 flex-shrink-0">
            <button onClick={() => setExportPreview(null)}
              className="px-4 py-2 text-sm text-slate-600 hover:text-slate-900 border border-slate-200 rounded-lg hover:bg-white transition-colors">
              Cancel
            </button>
            <button onClick={() => doExport(false)}
              className="flex items-center gap-2 px-5 py-2 text-sm font-semibold text-slate-700 bg-white hover:bg-slate-50 border border-slate-300 rounded-lg transition-colors shadow-sm">
              <Table2 className="w-4 h-4" />
              Summary Only
            </button>
            <button onClick={() => doExport(true)}
              className="flex items-center gap-2 px-5 py-2 text-sm font-semibold text-white bg-blue-600 hover:bg-blue-700 rounded-lg transition-colors shadow-sm">
              <Download className="w-4 h-4" />
              With Breakdown
            </button>
          </div>
        </div>
      </div>
    );
  })();

  if (editing) {
    return (
      <div className="pt-8 pb-8 px-8 w-full">
        {exportPreviewModal}
        {/* Header */}
        <div className="flex items-center gap-3 mb-4">
          <button
            onClick={() => { setEditing(null); setEditGroup([]); setActiveIdx(0); }}
            className="text-slate-400 hover:text-slate-700 transition-colors"
          >
            <X className="w-5 h-5" />
          </button>
          <div className="flex-1">
            <h1 className="text-xl font-bold text-slate-900">
              {isMultiMode
                ? `Combined Invoice — ${periodLabel(editing.period)} (${editGroup.length} customers)`
                : `${editing.customerName || editing.customer} — ${periodLabel(editing.period)}`}
            </h1>
            <p className="text-slate-400 text-xs mt-0.5 flex items-center gap-2">
              <span>Rate ver. {editing.rateVersion}</span>
              {lastSavedAt && (
                <span className="text-emerald-600 font-medium flex items-center gap-1">
                  <span>·</span>
                  <svg className="w-3 h-3" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="2">
                    <path d="M13 2H3a1 1 0 00-1 1v10a1 1 0 001 1h10a1 1 0 001-1V3a1 1 0 00-1-1z"/>
                    <path d="M11 2v4H5V2M5 9h6M5 12h4"/>
                  </svg>
                  Saved {lastSavedAt.toLocaleDateString("en-US", { month: "short", day: "numeric" })} {lastSavedAt.toLocaleTimeString("en-US", { hour: "2-digit", minute: "2-digit" })}
                </span>
              )}
              {saveError && <span className="text-red-500">· {saveError}</span>}
            </p>
          </div>
          <div className="flex items-center gap-2">
            {/* Auto-fetch */}
            <button
              onClick={autoFetch}
              disabled={fetching || !editing.customer}
              className="flex items-center gap-1.5 text-sm border border-slate-200 rounded-lg px-3 py-2 text-slate-600 hover:bg-slate-50 disabled:opacity-50 transition-colors"
            >
              <CloudDownload className={`w-4 h-4 ${fetching ? "animate-pulse" : ""}`} />
              {fetching ? "Fetching…" : "Load WMS Data"}
            </button>
            {/* Export — opens preview modal first */}
            <button
              onClick={() => {
                const group = getCurrentGroup();
                if (isMultiMode) {
                  setExportPreview({
                    mode: "multi",
                    invoices: group,
                    period: editing.period,
                    omSubsidy: (() => {
                      const _grp = getCurrentGroup();
                      const _sl = ((parseFloat(subleaseRentQty)||0)*SUBLEASE_RENT_RATE) + ((parseFloat(subleaseOpQty)||0)*SUBLEASE_OP_RATE);
                      const _rev = _grp.reduce((s, inv) => s + inv.total, 0) + _sl;
                      return calcStlAlloc(omWages, omAllocPct, { wcGrossRate: (parseFloat(omWcGrossRate)||0)/100, wcDiscount: (parseFloat(omWcDiscount)||0)/100, glRate: (parseFloat(omGlRate)||0)/100, dental: parseFloat(omDentalFixed)||0, medical: parseFloat(omMedicalFixed)||0 }, _rev);
                    })(),
                    // note: omInputs with invoiceRevenue is assembled inside handleExportWithFetch via getOmInputs(groupInvRev)
                    subleaseTotal: (parseFloat(subleaseRentQty)||0)*SUBLEASE_RENT_RATE + (parseFloat(subleaseOpQty)||0)*SUBLEASE_OP_RATE,
                  });
                } else {
                  setExportPreview({ mode: "single", invoice: { ...editing, total: currentTotal } });
                }
              }}
              className="flex items-center gap-1.5 text-sm border border-slate-200 rounded-lg px-3 py-2 text-slate-600 hover:bg-slate-50 transition-colors"
            >
              <Download className="w-4 h-4" />
              {isMultiMode ? "Export Combined" : "Export Excel"}
            </button>
            {/* Save draft */}
            <button
              onClick={() => saveInvoice("draft")}
              disabled={saving}
              className="flex items-center gap-1.5 text-sm border border-slate-200 rounded-lg px-3 py-2 text-slate-600 hover:bg-slate-50 disabled:opacity-50 transition-colors"
            >
              {saving ? <RefreshCw className="w-3.5 h-3.5 animate-spin" /> : <FileText className="w-3.5 h-3.5" />}
              {isMultiMode ? "Save All" : "Save Draft"}
            </button>
            {/* Finalize */}
            <button
              onClick={() => saveInvoice("final")}
              disabled={saving}
              className="flex items-center gap-1.5 text-sm bg-blue-600 hover:bg-blue-700 disabled:bg-blue-300 text-white rounded-lg px-3 py-2 font-medium transition-colors"
            >
              <CheckCircle2 className="w-4 h-4" />
              {isMultiMode ? "Finalize All" : "Finalize"}
            </button>
          </div>
        </div>

        {/* ── Tabs: Customer tabs (multi-mode) + Rate Table + OM Subsidy ── */}
        <div className="flex gap-0 border-b border-slate-200 mb-5 -mx-8 px-8">
          {/* Customer tabs — only in multi-mode */}
          {isMultiMode && editGroup.map((inv, i) => (
            <button
              key={inv.customer}
              onClick={() => switchTab(i)}
              className={`px-5 py-2.5 text-sm font-medium border-b-2 -mb-px transition-colors whitespace-nowrap ${
                extraTab === "none" && i === activeIdx
                  ? "border-blue-600 text-blue-700 bg-blue-50/60"
                  : "border-transparent text-slate-500 hover:text-slate-800 hover:bg-slate-50"
              }`}
            >
              {inv.customerName || inv.customer}
              {inv.total > 0 && (
                <span className={`ml-2 text-xs font-semibold ${extraTab === "none" && i === activeIdx ? "text-blue-500" : "text-slate-400"}`}>
                  {formatUSD(inv.total)}
                </span>
              )}
            </button>
          ))}

          {/* Divider */}
          {isMultiMode && <div className="flex-1" />}

          {/* Rate Table tab */}
          <button
            onClick={() => setExtraTab(extraTab === "rate-table" ? "none" : "rate-table")}
            className={`px-5 py-2.5 text-sm font-medium border-b-2 -mb-px transition-colors whitespace-nowrap flex items-center gap-1.5 ${
              extraTab === "rate-table"
                ? "border-slate-700 text-slate-900 bg-slate-50"
                : "border-transparent text-slate-400 hover:text-slate-700 hover:bg-slate-50"
            }`}
          >
            <FileText className="w-3.5 h-3.5" />
            Rate Table
          </button>

          {/* OM Subsidy tab */}
          <button
            onClick={() => setExtraTab(extraTab === "om-subsidy" ? "none" : "om-subsidy")}
            className={`px-5 py-2.5 text-sm font-medium border-b-2 -mb-px transition-colors whitespace-nowrap flex items-center gap-1.5 ${
              extraTab === "om-subsidy"
                ? "border-purple-600 text-purple-700 bg-purple-50/60"
                : "border-transparent text-slate-400 hover:text-slate-700 hover:bg-slate-50"
            }`}
          >
            <Calculator className="w-3.5 h-3.5" />
            OM Subsidy
          </button>

          {/* Office Sublease tab */}
          <button
            onClick={() => setExtraTab(extraTab === "sublease" ? "none" : "sublease")}
            className={`px-5 py-2.5 text-sm font-medium border-b-2 -mb-px transition-colors whitespace-nowrap flex items-center gap-1.5 ${
              extraTab === "sublease"
                ? "border-amber-600 text-amber-700 bg-amber-50/60"
                : "border-transparent text-slate-400 hover:text-slate-700 hover:bg-slate-50"
            }`}
          >
            <Building2 className="w-3.5 h-3.5" />
            Office Sublease
          </button>

          {/* Summary tab */}
          <button
            onClick={() => setExtraTab(extraTab === "summary" ? "none" : "summary")}
            className={`px-5 py-2.5 text-sm font-medium border-b-2 -mb-px transition-colors whitespace-nowrap flex items-center gap-1.5 ${
              extraTab === "summary"
                ? "border-emerald-600 text-emerald-700 bg-emerald-50/60"
                : "border-transparent text-slate-400 hover:text-slate-700 hover:bg-slate-50"
            }`}
          >
            <Table2 className="w-3.5 h-3.5" />
            Summary
          </button>

          {/* Storage Summary tab */}
          <button
            onClick={() => setExtraTab(extraTab === "storage-summary" ? "none" : "storage-summary")}
            className={`px-5 py-2.5 text-sm font-medium border-b-2 -mb-px transition-colors whitespace-nowrap flex items-center gap-1.5 ${
              extraTab === "storage-summary"
                ? "border-sky-600 text-sky-700 bg-sky-50/60"
                : "border-transparent text-slate-400 hover:text-slate-700 hover:bg-slate-50"
            }`}
          >
            <svg className="w-3.5 h-3.5" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6">
              <rect x="1" y="4" width="14" height="3" rx="0.5"/>
              <rect x="1" y="9" width="14" height="3" rx="0.5"/>
              <path d="M4 4V2M12 4V2M4 12v2M12 12v2"/>
            </svg>
            Storage
          </button>
        </div>

        {/* ── Rate Table panel ── */}
        {extraTab === "rate-table" && (
          <div className="space-y-6 pb-8">
            {(
              [
                { label: "1. Inbound Handling", rows: [
                  ["Standard Inbound — Carton", "$2.00", "per carton"],
                  ["Standard Inbound — Pallet (LTL/LCL)", "$8.00", "per pallet"],
                  ["20' Container (Palletized)", "$150.00", "per container"],
                  ["40' Container (Palletized)", "$250.00", "per container"],
                  ["40' HC Container (Palletized)", "$300.00", "per container"],
                  ["20' Container (Floor Loaded)", "$350.00", "per container"],
                  ["40' Container (Floor Loaded)", "$450.00", "per container"],
                  ["40' HC Container (Floor Loaded)", "$500.00", "per container"],
                  ["Additional Labor (QC / Counting)", "$35.00", "per person/hr"],
                ]},
                { label: "2. Storage (avg of 15th & last day)", rows: [
                  ["Bin (8\"×30\"×12\" / 1.7 cuft)", "$0.52", "per bin/month"],
                  ["Shelf (12.75\"×42\"×22\" / 6.8 cuft)", "$2.10", "per shelf/month"],
                  ["Carton (16\"×42\"×25.5\" / 9.9 cuft)", "$3.05", "per carton/month"],
                  ["Pallet Short (48\"×40\"×35.5\" / 39.4 cuft)", "$12.15", "per pallet/month"],
                  ["Pallet Regular (48\"×40\"×73\" / 81.1 cuft)", "$25.00", "per pallet/month"],
                  ["Pallet Tall (48\"×40\"×97\" / 107.8 cuft)", "$33.23", "per pallet/month"],
                  ["Open Floor", "$50.00", "per spot/month"],
                ]},
                { label: "3. Fulfillment — B2B", rows: [
                  ["B2B Order Processing", "$4.00", "per order"],
                  ["B2B Picking (Piece)", "$0.25", "per piece"],
                  ["B2B Picking (Full Carton)", "$1.25", "per carton"],
                  ["B2B Picking (Full Pallet)", "$6.50", "per pallet"],
                  ["B2B Carton Packing", "$1.25", "per carton/bag"],
                  ["B2B Palletizing w/ Stretch Wrap", "$12.00", "per pallet"],
                ]},
                { label: "4. Fulfillment — B2C", rows: [
                  ["B2C Order Processing (up to 5 picks)", "$2.00", "per order"],
                  ["B2C Picking (after 5th pick)", "$0.20", "per pick"],
                  ["B2C Fragile Pack", "$0.25", "per item"],
                  ["Order Inserts (BOL, packing list…)", "$0.10", "per insert"],
                  ["Label", "$0.20", "per label / shipping unit"],
                ]},
                { label: "5. Return Management", rows: [
                  ["Return Receiving (incl. Inspection)", "$1.50", "per order"],
                  ["Return Restock", "$0.25", "per piece"],
                  ["Disposal", "Cost + 10%", ""],
                ]},
                { label: "6. Warehouse Labor", rows: [
                  ["Regular Time (General Labor)", "$35.00", "per person/hr"],
                  ["Weekday After-Hours (1.5× OT)", "$52.50", "per person/hr"],
                  ["Weekend / Holiday (2× OT)", "$70.00", "per person/hr"],
                ]},
              ] as { label: string; rows: string[][] }[]
            ).map(({ label, rows }) => (
              <div key={label} className="rounded-xl border border-slate-200 overflow-hidden">
                <div className="bg-slate-800 text-white text-sm font-semibold px-4 py-2.5">{label}</div>
                <table className="w-full text-sm">
                  <tbody>
                    {rows.map(([desc, rate, unit]) => (
                      <tr key={desc} className="border-b border-slate-100 last:border-0 hover:bg-slate-50">
                        <td className="px-4 py-2.5 text-slate-700 w-full">{desc}</td>
                        <td className="px-4 py-2.5 text-right font-mono font-semibold text-slate-900 whitespace-nowrap">{rate}</td>
                        <td className="px-4 py-2.5 text-slate-400 text-xs whitespace-nowrap text-right">{unit}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            ))}
            <p className="text-xs text-slate-400 text-right">Rate version: {RATE_VERSION}</p>
          </div>
        )}

        {/* ── OM Subsidy panel ── */}
        {extraTab === "om-subsidy" && (() => {
          const S = OM_SUBSIDY;
          const wages       = parseFloat(omWages)       || 0;
          const dental      = parseFloat(omDentalFixed)  || 0;
          const medical     = parseFloat(omMedicalFixed) || 0;
          const wcGrossRate = (parseFloat(omWcGrossRate) || 0) / 100;
          const wcDiscount  = (parseFloat(omWcDiscount)  || 0) / 100;
          const glRate      = (parseFloat(omGlRate)      || 0) / 100;

          // Invoice revenue base for GL (inbound+storage+fulfillment+labor+sublease)
          const invRevenue  = (() => {
            const group = getCurrentGroup();
            const invTotal = group.reduce((s, inv) => s + inv.total, 0);
            const subleaseAmt2 = ((parseFloat(subleaseRentQty)||0) * SUBLEASE_RENT_RATE) + ((parseFloat(subleaseOpQty)||0) * SUBLEASE_OP_RATE);
            return invTotal + subleaseAmt2;
          })();

          const fica    = wages * S.ficaRate;
          const wc      = wages * wcGrossRate * (1 - wcDiscount);
          const glBase  = invRevenue + wages + fica + dental + medical + wc;
          const gl      = glBase * glRate;
          const totalOverhead = fica + dental + medical + wc + gl;
          const totalCost     = wages + totalOverhead;
          const allocPct      = Math.max(0, Math.min(100, parseFloat(omAllocPct) || 0));
          const stlAlloc      = totalCost * (allocPct / 100);

          const show    = wages > 0;
          const fmtN    = (v: number) => v.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
          const gpct    = (v: number) => show ? `${(v / wages * 100).toFixed(2)}%` : "";

          const rateInp = (val: string, setter: (s: string) => void) => (
            <div className="inline-flex items-center gap-0.5">
              <input type="number" step="0.01" min="0" value={val} onChange={e => setter(e.target.value)}
                className="w-16 text-right border border-slate-300 bg-white focus:border-blue-400 rounded px-1.5 py-0.5 text-xs font-mono outline-none" />
              <span className="text-slate-400 text-xs">%</span>
            </div>
          );
          const fixedInp = (val: string, setter: (s: string) => void) => (
            <div className="inline-flex items-center gap-0.5">
              <span className="text-slate-400 text-xs">$</span>
              <input type="number" step="0.01" min="0" value={val} onChange={e => setter(e.target.value)}
                className="w-24 text-right border border-slate-300 bg-white focus:border-blue-400 rounded px-1.5 py-0.5 text-xs font-mono outline-none" />
            </div>
          );

          type RowProps = { label: React.ReactNode; right: React.ReactNode; pct?: string; bg?: string; bold?: boolean };
          const Row = ({ label, right, pct = "", bg = "", bold = false }: RowProps) => (
            <tr className={`border-b border-slate-100 ${bg}`}>
              <td className={`px-3 py-2 text-slate-700 ${bold ? "font-bold" : ""}`}>{label}</td>
              <td className="px-3 py-2 text-right font-mono whitespace-nowrap">{right}</td>
              <td className="px-3 py-2 text-right font-mono text-slate-400 text-xs whitespace-nowrap w-20">{pct}</td>
            </tr>
          );

          return (
            <div className="pb-8 w-full">
              <div className="rounded-xl border border-slate-200 overflow-hidden text-sm">
                <div className="bg-purple-700 text-white text-sm font-semibold px-4 py-2.5">OM Subsidy Calculator</div>
                <table className="w-full table-fixed">
                  <colgroup>
                    <col className="w-auto" />
                    <col style={{ width: "160px" }} />
                    <col style={{ width: "88px" }} />
                  </colgroup>
                  <thead>
                    <tr className="bg-slate-50 border-b border-slate-200 text-xs text-slate-400 uppercase">
                      <th className="px-3 py-2 text-left font-medium">Description</th>
                      <th className="px-3 py-2 text-right font-medium">Amount</th>
                      <th className="px-3 py-2 text-right font-medium">% Wage</th>
                    </tr>
                  </thead>
                  <tbody>
                    {/* Wages */}
                    <tr className="border-b border-slate-200 bg-yellow-50">
                      <td className="px-3 py-2.5 font-semibold text-slate-800">Total Taxable Wages</td>
                      <td className="px-3 py-2.5 text-right">
                        <div className="flex items-center justify-end gap-1">
                          <span className="text-slate-500 text-xs">$</span>
                          <input type="number" step="0.01" value={omWages} onChange={e => setOmWages(e.target.value)} placeholder="0.00"
                            className="w-28 text-right border border-yellow-300 bg-yellow-50 focus:bg-white focus:border-blue-400 rounded px-2 py-1 font-mono outline-none" />
                        </div>
                      </td>
                      <td className="px-3 py-2.5 text-right text-slate-400 text-xs font-mono">100%</td>
                    </tr>

                    {/* Overhead header */}
                    <tr className="bg-slate-50 border-b border-slate-100">
                      <td colSpan={3} className="px-3 py-1 text-xs font-bold text-slate-400 uppercase tracking-wide">Overhead</td>
                    </tr>

                    {/* 1. Employer Tax */}
                    <Row
                      label={<>1. Employer Tax &nbsp;<span className="text-blue-500 font-mono text-xs">{(S.ficaRate*100).toFixed(2)}% of wages</span></>}
                      right={show ? fmtN(fica) : "—"}
                      pct={gpct(fica)}
                    />

                    {/* 2. Benefits */}
                    <tr className="bg-slate-50/50 border-b border-slate-100">
                      <td colSpan={3} className="px-4 py-0.5 text-xs font-semibold text-slate-400">2. Benefits</td>
                    </tr>
                    <Row label={<span className="pl-3">Dental Insurance</span>} right={fixedInp(omDentalFixed, setOmDentalFixed)} pct={gpct(dental)} />
                    <Row label={<span className="pl-3">Medical Insurance</span>} right={fixedInp(omMedicalFixed, setOmMedicalFixed)} pct={gpct(medical)} />

                    {/* 3. Insurance */}
                    <tr className="bg-slate-50/50 border-b border-slate-100">
                      <td colSpan={3} className="px-4 py-0.5 text-xs font-semibold text-slate-400">3. Insurance</td>
                    </tr>
                    {/* Workers Comp */}
                    <tr className="border-b border-slate-100">
                      <td className="px-3 py-2 text-slate-700">
                        <div className="pl-3">Workers Comp</div>
                        <div className="pl-3 flex flex-wrap items-center gap-x-1 gap-y-0.5 text-[11px] text-slate-400 mt-0.5">
                          <span>wages ×</span>
                          {rateInp(omWcGrossRate, setOmWcGrossRate)}
                          <span>× (1−</span>
                          {rateInp(omWcDiscount, setOmWcDiscount)}
                          <span>)</span>
                        </div>
                      </td>
                      <td className="px-3 py-2 text-right font-mono text-slate-800 whitespace-nowrap">{show ? fmtN(wc) : "—"}</td>
                      <td className="px-3 py-2 text-right font-mono text-slate-400 text-xs whitespace-nowrap">{gpct(wc)}</td>
                    </tr>
                    {/* GL */}
                    <tr className="border-b border-slate-200">
                      <td className="px-3 py-2 text-slate-700">
                        <div className="pl-3">General Liability</div>
                        <div className="pl-3 flex flex-wrap items-center gap-x-1 gap-y-0.5 text-[11px] text-slate-400 mt-0.5">
                          <span>(rev+wages+tax+ben+WC) ×</span>
                          {rateInp(omGlRate, setOmGlRate)}
                        </div>
                        {invRevenue > 0 && (
                          <div className="pl-3 text-[10px] text-slate-400 mt-0.5">
                            base: ${invRevenue.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                          </div>
                        )}
                      </td>
                      <td className="px-3 py-2 text-right font-mono text-slate-800 whitespace-nowrap">{show ? fmtN(gl) : "—"}</td>
                      <td className="px-3 py-2 text-right font-mono text-slate-400 text-xs whitespace-nowrap">{gpct(gl)}</td>
                    </tr>

                    {/* Total Overhead */}
                    <Row label="Total Overhead" right={show ? fmtN(totalOverhead) : "—"} pct={gpct(totalOverhead)} bg="bg-slate-100" bold />

                    {/* Total Cost */}
                    <tr className="border-b border-slate-200 bg-slate-200">
                      <td className="px-3 py-2 font-bold text-slate-800">Total Cost</td>
                      <td className="px-3 py-2 text-right font-mono font-bold text-slate-900 whitespace-nowrap">
                        {show ? <><span className="text-slate-500 font-normal mr-1 text-xs">$</span>{fmtN(totalCost)}</> : "—"}
                      </td>
                      <td />
                    </tr>

                    {/* % Allocated */}
                    <tr className="border-b border-slate-100 bg-purple-50">
                      <td className="px-3 py-2 text-slate-700">% Allocated to STL</td>
                      <td className="px-3 py-2 text-right">
                        <div className="flex items-center justify-end gap-1">
                          <input type="number" step="1" min="0" max="100" value={omAllocPct} onChange={e => setOmAllocPct(e.target.value)}
                            className="w-16 text-right border border-purple-300 bg-purple-50 focus:bg-white focus:border-purple-500 rounded px-2 py-1 font-mono outline-none text-purple-800 font-semibold" />
                          <span className="text-purple-600 font-semibold">%</span>
                        </div>
                      </td>
                      <td />
                    </tr>

                    {/* Charge to STL */}
                    <tr className="bg-green-100">
                      <td className="px-3 py-3 font-bold text-green-900 text-base">Charge to STL</td>
                      <td className="px-3 py-3 text-right font-bold text-green-900 text-base whitespace-nowrap">
                        {show ? <><span className="text-green-700 font-normal mr-1 text-xs">$</span>{fmtN(stlAlloc)}</> : "—"}
                      </td>
                      <td />
                    </tr>
                  </tbody>
                </table>
              </div>
            </div>
          );
        })()}

        {/* ── Office Sublease panel ── */}
        {extraTab === "sublease" && (() => {
          const rentQty = Math.max(0, parseFloat(subleaseRentQty) || 0);
          const opQty   = Math.max(0, parseFloat(subleaseOpQty)   || 0);
          const rentAmt = rentQty * SUBLEASE_RENT_RATE;
          const opAmt   = opQty   * SUBLEASE_OP_RATE;
          const total   = rentAmt + opAmt;
          const fmt = (v: number) => `$${v.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
          return (
            <div className="space-y-4 pb-8 max-w-2xl">
              <div className="rounded-xl border border-amber-200 overflow-hidden">
                <div className="bg-amber-600 text-white text-sm font-semibold px-4 py-2.5 flex items-center gap-2">
                  <Building2 className="w-4 h-4" />
                  Office Sublease — Monthly Fixed Charges
                </div>
                <table className="w-full text-sm">
                  <thead>
                    <tr className="border-b border-slate-200 bg-slate-50 text-xs text-slate-400 uppercase tracking-wide">
                      <th className="px-4 py-2 text-left font-medium">Description</th>
                      <th className="px-4 py-2 text-right font-medium">Rate</th>
                      <th className="px-4 py-2 text-right font-medium">Qty</th>
                      <th className="px-4 py-2 text-right font-medium">Amount</th>
                    </tr>
                  </thead>
                  <tbody>
                    {/* Rent */}
                    <tr className="border-b border-slate-100">
                      <td className="px-4 py-3 text-slate-700">
                        Monthly Office Rent
                        <span className="ml-2 text-xs text-slate-400">(per MSA Section 3.2)</span>
                      </td>
                      <td className="px-4 py-3 text-right font-mono text-teal-700">{fmt(SUBLEASE_RENT_RATE)} / mo</td>
                      <td className="px-4 py-3 text-right">
                        <input
                          type="number"
                          min={0}
                          step={1}
                          value={subleaseRentQty}
                          onChange={e => setSubleaseRentQty(e.target.value)}
                          className="w-20 text-right border border-amber-200 bg-amber-50 focus:bg-white focus:border-amber-400 rounded px-2 py-1 text-sm font-mono outline-none"
                        />
                        <span className="ml-1.5 text-xs text-slate-400">months</span>
                      </td>
                      <td className="px-4 py-3 text-right font-mono font-semibold text-slate-800">{fmt(rentAmt)}</td>
                    </tr>
                    {/* Operating Cost */}
                    <tr className="border-b border-slate-200">
                      <td className="px-4 py-3 text-slate-700">
                        Operating Cost Reimbursement
                        <span className="ml-2 text-xs text-slate-400">(per MSA Section 3.3)</span>
                      </td>
                      <td className="px-4 py-3 text-right font-mono text-teal-700">{fmt(SUBLEASE_OP_RATE)} / sq ft</td>
                      <td className="px-4 py-3 text-right">
                        <input
                          type="number"
                          min={0}
                          step={1}
                          value={subleaseOpQty}
                          onChange={e => setSubleaseOpQty(e.target.value)}
                          className="w-20 text-right border border-amber-200 bg-amber-50 focus:bg-white focus:border-amber-400 rounded px-2 py-1 text-sm font-mono outline-none"
                        />
                        <span className="ml-1.5 text-xs text-slate-400">sq ft</span>
                      </td>
                      <td className="px-4 py-3 text-right font-mono font-semibold text-slate-800">{fmt(opAmt)}</td>
                    </tr>
                    {/* Subtotal */}
                    <tr className="bg-amber-50">
                      <td colSpan={3} className="px-4 py-3 font-bold text-amber-900 text-right">Subtotal — Office Sublease</td>
                      <td className="px-4 py-3 text-right font-mono font-bold text-amber-900 text-base">{fmt(total)}</td>
                    </tr>
                  </tbody>
                </table>
              </div>
              <p className="text-xs text-slate-400 px-1">
                These charges are fixed monthly contract amounts billed separately from customer WMS fees and added to the combined grand total.
              </p>
            </div>
          );
        })()}

        {/* ── Summary panel ── */}
        {extraTab === "summary" && (() => {
          const group        = getCurrentGroup();
          const subleaseRent = (parseFloat(subleaseRentQty) || 0) * SUBLEASE_RENT_RATE;
          const subleaseOp   = (parseFloat(subleaseOpQty)   || 0) * SUBLEASE_OP_RATE;
          const subleaseAmt  = subleaseRent + subleaseOp;
          const invoiceRevTotal = group.reduce((s, inv) => s + inv.total, 0) + subleaseAmt;
          const omSubsidy    = calcStlAlloc(omWages, omAllocPct, { wcGrossRate: (parseFloat(omWcGrossRate)||0)/100, wcDiscount: (parseFloat(omWcDiscount)||0)/100, glRate: (parseFloat(omGlRate)||0)/100, dental: parseFloat(omDentalFixed)||0, medical: parseFloat(omMedicalFixed)||0 }, invoiceRevTotal);
          const fmt          = formatUSD;

          // ── Aggregate line items across all invoices (same as Excel Summary sheet) ──
          const itemMap = new Map<string, BillingLineItem & { totalQty: number }>();
          for (const def of buildDefaultLineItems()) {
            itemMap.set(def.id, { ...def, totalQty: 0 });
          }
          for (const inv of group) {
            for (const item of inv.lineItems) {
              const existing = itemMap.get(item.id);
              if (existing) {
                existing.totalQty += item.qty;
                existing.rate      = item.rate;
                existing.costPlus  = item.costPlus;
              } else {
                itemMap.set(item.id, { ...item, totalQty: item.qty });
              }
            }
          }

          // ── Build rows ──
          type SumRow =
            | { type: "secHeader"; no: number; label: string; color: string }
            | { type: "item";  no: number; description: string; rate: string; unit: string; qty: string; amount: number; zero: boolean }
            | { type: "subtotal"; label: string; amount: number }
            | { type: "extra"; label: string; color: string }
            | { type: "extraItem"; no: number; description: string; rate: string; unit: string; qty: string; amount: number }
            | { type: "grandTotal"; amount: number };

          const rows: SumRow[] = [];
          let lineNo  = 1;
          let secNo   = 1;
          let grandTotal = 0;

          for (const cat of BILLING_CATEGORIES) {
            const catItems = Array.from(itemMap.values()).filter(i => i.category === cat);
            // skip entirely empty categories
            if (catItems.every(i => i.totalQty === 0)) continue;

            rows.push({ type: "secHeader", no: secNo++, label: cat, color: CATEGORY_COLOR[cat] });

            for (const item of catItems) {
              const qty  = item.totalQty;
              const amt  = qty === 0 ? 0 : (item.costPlus ? qty * 1.1 : qty * item.rate);
              const zero = qty === 0;
              const rateStr = item.costPlus ? "cost+10%" : `$${item.rate}`;
              const qtyStr  = zero ? "—" : (item.costPlus ? fmt(qty) : (qty % 1 === 0 ? qty.toLocaleString() : qty.toFixed(2)));
              rows.push({ type: "item", no: zero ? 0 : lineNo++, description: item.description, rate: rateStr, unit: item.unit, qty: qtyStr, amount: amt, zero });
            }

            const catTotal = catItems.reduce((s, i) => {
              const q = i.totalQty;
              return s + (q === 0 ? 0 : (i.costPlus ? q * 1.1 : q * i.rate));
            }, 0);
            grandTotal += catTotal;
            rows.push({ type: "subtotal", label: `Subtotal — ${cat}`, amount: catTotal });
          }

          // GRAND TOTAL = billing categories only (OM Subsidy & Office Sublease excluded)
          rows.push({ type: "grandTotal", amount: grandTotal });

          // OM Subsidy — shown below grand total, not included in sum
          if (omSubsidy > 0) {
            rows.push({ type: "extra", label: "OM Subsidy", color: "bg-purple-100 text-purple-900" });
            rows.push({ type: "extraItem", no: lineNo++, description: "Operations Manager Salary Subsidy (per MSA Section 4)", rate: fmt(parseFloat(omWages)||0), unit: "of monthly cost", qty: `${Math.max(0,Math.min(100,parseFloat(omAllocPct)||0)).toFixed(1)}%`, amount: omSubsidy });
            rows.push({ type: "subtotal", label: "Subtotal — OM Subsidy", amount: omSubsidy });
          }

          // Office Sublease — shown below grand total, not included in sum
          if (subleaseAmt > 0) {
            rows.push({ type: "extra", label: "Office Sublease", color: "bg-amber-100 text-amber-900" });
            rows.push({ type: "extraItem", no: lineNo++, description: "Monthly Office Rent (per MSA Section 3.2)",          rate: fmt(SUBLEASE_RENT_RATE), unit: "per month",          qty: String(parseFloat(subleaseRentQty)||0), amount: subleaseRent });
            rows.push({ type: "extraItem", no: lineNo++, description: "Operating Cost Reimbursement (per MSA Section 3.3)", rate: fmt(SUBLEASE_OP_RATE),   unit: "per sq ft / month", qty: Number(parseFloat(subleaseOpQty)||0).toLocaleString(), amount: subleaseOp });
            rows.push({ type: "subtotal", label: "Subtotal — Office Sublease", amount: subleaseAmt });
          }

          return (
            <div className="pb-8 space-y-4">
              {/* Download button */}
              <div className="flex justify-end">
                <button
                  disabled={exportingNow}
                  onClick={() => handleExportWithFetch(group, editing!.period, omSubsidy, subleaseAmt).catch(console.error)}
                  className="flex items-center gap-2 px-4 py-2 text-sm font-semibold text-white bg-blue-600 hover:bg-blue-700 rounded-lg transition-colors shadow-sm disabled:opacity-60"
                >
                  {exportingNow ? (
                    <><RefreshCw className="w-4 h-4 animate-spin" />Preparing...</>
                  ) : (
                    <><Download className="w-4 h-4" />Download Excel</>
                  )}
                </button>
              </div>

              {/* ── Aggregated invoice table ── */}
              <div className="bg-white rounded-xl border border-slate-200 shadow-sm overflow-hidden">
                <table className="w-full text-sm border-collapse">
                  <thead>
                    <tr className="bg-[#2E5FA3] text-white">
                      <th className="px-4 py-2.5 text-center font-semibold w-10 text-xs">No.</th>
                      <th className="px-4 py-2.5 text-left font-semibold text-xs">Description</th>
                      <th className="px-4 py-2.5 text-right font-semibold w-28 text-xs">Rate</th>
                      <th className="px-4 py-2.5 text-left font-semibold w-36 text-xs">Unit</th>
                      <th className="px-4 py-2.5 text-right font-semibold w-24 text-xs">Qty</th>
                      <th className="px-4 py-2.5 text-right font-semibold w-32 text-xs">Amount</th>
                    </tr>
                  </thead>
                  <tbody>
                    {rows.map((row, ri) => {
                      if (row.type === "secHeader") return (
                        <tr key={ri} className={`${row.color} border-t border-b`}>
                          <td colSpan={6} className="px-4 py-2 font-bold text-xs uppercase tracking-wide">
                            {row.no}. {row.label}
                          </td>
                        </tr>
                      );
                      if (row.type === "item") return (
                        <tr key={ri} className={row.zero ? "opacity-30" : ri % 2 === 0 ? "bg-white" : "bg-slate-50/50"}>
                          <td className="px-4 py-1.5 text-center text-slate-400 text-xs">{row.zero ? "" : row.no}</td>
                          <td className="px-4 py-1.5 text-slate-800 text-xs pl-6">{row.description}</td>
                          <td className="px-4 py-1.5 text-right font-mono text-teal-700 text-xs">{row.rate}</td>
                          <td className="px-4 py-1.5 text-slate-500 text-xs">{row.unit}</td>
                          <td className="px-4 py-1.5 text-right tabular-nums text-slate-700 text-xs">{row.qty}</td>
                          <td className="px-4 py-1.5 text-right tabular-nums font-semibold text-xs text-slate-900">{row.zero ? "—" : fmt(row.amount)}</td>
                        </tr>
                      );
                      if (row.type === "subtotal") return (
                        <tr key={ri} className="bg-[#F2F2F2]">
                          <td colSpan={5} className="px-4 py-2 text-right font-semibold text-slate-600 text-xs">{row.label}</td>
                          <td className="px-4 py-2 text-right tabular-nums font-bold text-slate-900 text-sm">{fmt(row.amount)}</td>
                        </tr>
                      );
                      if (row.type === "extra") return (
                        <tr key={ri} className={`${row.color} border-t border-b`}>
                          <td colSpan={6} className="px-4 py-2 font-bold text-xs uppercase tracking-wide">{row.label}</td>
                        </tr>
                      );
                      if (row.type === "extraItem") return (
                        <tr key={ri} className={ri % 2 === 0 ? "bg-white" : "bg-slate-50/50"}>
                          <td className="px-4 py-1.5 text-center text-slate-400 text-xs">{row.no}</td>
                          <td className="px-4 py-1.5 text-slate-800 text-xs pl-6">{row.description}</td>
                          <td className="px-4 py-1.5 text-right font-mono text-teal-700 text-xs">{row.rate}</td>
                          <td className="px-4 py-1.5 text-slate-500 text-xs">{row.unit}</td>
                          <td className="px-4 py-1.5 text-right tabular-nums text-slate-700 text-xs">{row.qty}</td>
                          <td className="px-4 py-1.5 text-right tabular-nums font-semibold text-xs text-slate-900">{fmt(row.amount)}</td>
                        </tr>
                      );
                      if (row.type === "grandTotal") return (
                        <tr key={ri} className="bg-[#375623]">
                          <td colSpan={5} className="px-4 py-3 text-right font-bold text-white text-sm tracking-widest">GRAND TOTAL</td>
                          <td className="px-4 py-3 text-right tabular-nums font-bold text-white text-base">{fmt(row.amount)}</td>
                        </tr>
                      );
                      return null;
                    })}
                  </tbody>
                </table>
              </div>

              {/* ── Per Customer Breakdown ── */}
              {group.length > 1 && (
                <div className="bg-white rounded-xl border border-slate-200 shadow-sm overflow-hidden">
                  <div className="bg-[#1B2F55] text-white px-4 py-2.5 text-sm font-bold">Per Customer Breakdown</div>
                  <div className="overflow-x-auto">
                    <table className="w-full text-xs border-collapse">
                      <thead>
                        <tr className="bg-[#2E5FA3] text-white">
                          <th className="px-4 py-2 text-left font-semibold">Customer</th>
                          {BILLING_CATEGORIES.map(cat => (
                            <th key={cat} className="px-3 py-2 text-right font-semibold whitespace-nowrap">{cat}</th>
                          ))}
                          <th className="px-4 py-2 text-right font-semibold">Total</th>
                        </tr>
                      </thead>
                      <tbody>
                        {group.map((inv, i) => (
                          <tr key={inv.customer} className={i % 2 === 0 ? "bg-white" : "bg-slate-50"}>
                            <td className="px-4 py-2 font-medium text-slate-800">
                              {inv.customerName || inv.customer}
                              <span className="ml-1.5 text-slate-400 font-mono text-[10px]">{inv.customer}</span>
                            </td>
                            {BILLING_CATEGORIES.map(cat => (
                              <td key={cat} className="px-3 py-2 text-right tabular-nums text-slate-700">
                                {(inv.subtotals?.[cat] ?? 0) > 0 ? fmt(inv.subtotals[cat]) : <span className="text-slate-300">—</span>}
                              </td>
                            ))}
                            <td className="px-4 py-2 text-right tabular-nums font-bold text-slate-900">{fmt(inv.total)}</td>
                          </tr>
                        ))}
                        {/* Total row */}
                        <tr className="bg-[#375623] text-white font-bold">
                          <td className="px-4 py-2">TOTAL</td>
                          {BILLING_CATEGORIES.map(cat => (
                            <td key={cat} className="px-3 py-2 text-right tabular-nums">
                              {fmt(group.reduce((s, inv) => s + (inv.subtotals?.[cat] ?? 0), 0))}
                            </td>
                          ))}
                          <td className="px-4 py-2 text-right tabular-nums">{fmt(group.reduce((s, inv) => s + inv.total, 0))}</td>
                        </tr>
                      </tbody>
                    </table>
                  </div>
                </div>
              )}

              <p className="text-xs text-slate-400 text-right">
                Rate Version: {editing?.rateVersion} · Generated {new Date().toLocaleDateString("en-US")}
              </p>
            </div>
          );
        })()}

        {/* ── Storage Summary panel ── */}
        {extraTab === "storage-summary" && (() => {
          // Merge current customer's live storage into the map
          const fullMap: Record<string, { snap15: StorageSnap | null; snapLast: StorageSnap | null; date15: string; dateLast: string }> = {
            ...storageMap,
            ...(editing && (storage15 || storageLast) ? {
              [editing.customer]: { snap15: storage15, snapLast: storageLast, date15: snapDate15, dateLast: snapDateLast }
            } : {}),
          };

          // Customers to show: editGroup order (or just editing if single)
          const customers = editGroup.length > 0 ? editGroup : (editing ? [editing] : []);

          // Only show storage types that have data for at least one customer
          const activeTypes = STORAGE_TEMPLATE_ROWS.filter(tmpl =>
            customers.some(inv => {
              const cs = fullMap[inv.customer];
              return (cs?.snap15?.data[tmpl.key] ?? 0) > 0 || (cs?.snapLast?.data[tmpl.key] ?? 0) > 0;
            })
          );

          const hasAnyData = customers.some(inv => fullMap[inv.customer]);

          return (
            <div className="pb-8">
              <div className="bg-white rounded-xl border border-slate-200 shadow-sm overflow-hidden">
                <div className="px-6 py-4 border-b border-slate-100 flex items-center justify-between">
                  <div>
                    <h2 className="text-base font-bold text-slate-900">Storage Summary</h2>
                    <p className="text-xs text-slate-400 mt-0.5">
                      Per customer · Per type · Avg = (15th + Last) ÷ 2
                    </p>
                  </div>
                  {hasAnyData && (
                    <div className="text-xs text-slate-400 text-right">
                      {customers.map(inv => {
                        const cs = fullMap[inv.customer];
                        if (!cs) return null;
                        return (
                          <span key={inv.customer} className="mr-4">
                            <span className="font-semibold text-slate-600">{inv.customer}</span>
                            {cs.date15 && <span> · {cs.date15} / {cs.dateLast}</span>}
                          </span>
                        );
                      })}
                    </div>
                  )}
                </div>

                {!hasAnyData ? (
                  <div className="px-6 py-12 text-center text-slate-400">
                    <svg className="w-10 h-10 mx-auto mb-3 opacity-30" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5">
                      <rect x="2" y="7" width="20" height="5" rx="1"/><rect x="2" y="14" width="20" height="5" rx="1"/>
                      <path d="M6 7V5a1 1 0 011-1h10a1 1 0 011 1v2M6 19v2a1 1 0 001 1h10a1 1 0 001-1v-2"/>
                    </svg>
                    <p className="text-sm font-medium">No storage data loaded yet</p>
                    <p className="text-xs mt-1">Load WMS History in each customer&apos;s Storage tab first.</p>
                  </div>
                ) : activeTypes.length === 0 ? (
                  <div className="px-6 py-12 text-center text-slate-400 text-sm">All storage quantities are zero.</div>
                ) : (
                  <div className="overflow-x-auto">
                    <table className="w-full text-sm">
                      <thead>
                        <tr className="bg-slate-50 border-b border-slate-200">
                          <th className="px-5 py-3 text-left text-xs font-semibold text-slate-500 uppercase tracking-wide w-40">Storage Type</th>
                          {customers.map(inv => {
                            const cs = fullMap[inv.customer];
                            if (!cs) return (
                              <th key={inv.customer} colSpan={3} className="px-3 py-3 text-center text-xs font-semibold text-slate-300 border-l border-slate-100">
                                {inv.customer}
                                <div className="font-normal normal-case text-slate-300">no data</div>
                              </th>
                            );
                            return (
                              <th key={inv.customer} colSpan={3} className="px-3 py-3 text-center text-xs font-semibold text-sky-700 border-l border-slate-100">
                                {inv.customer}
                                <div className="font-normal normal-case text-slate-400 mt-0.5">{cs.date15 || "–"} / {cs.dateLast || "–"}</div>
                              </th>
                            );
                          })}
                          {customers.length > 1 && (
                            <th colSpan={1} className="px-3 py-3 text-center text-xs font-semibold text-slate-500 border-l border-slate-200">
                              TOTAL<div className="font-normal normal-case text-slate-400 mt-0.5">avg</div>
                            </th>
                          )}
                        </tr>
                        <tr className="bg-slate-50/60 border-b border-slate-100">
                          <th className="px-5 py-1.5 text-left text-xs text-slate-400"></th>
                          {customers.map(inv => {
                            const cs = fullMap[inv.customer];
                            if (!cs) return (
                              <React.Fragment key={inv.customer}>
                                <th className="px-3 py-1.5 text-center text-xs text-slate-300 border-l border-slate-100">15th</th>
                                <th className="px-3 py-1.5 text-center text-xs text-slate-300">Last</th>
                                <th className="px-3 py-1.5 text-center text-xs text-slate-300">Avg</th>
                              </React.Fragment>
                            );
                            return (
                              <React.Fragment key={inv.customer}>
                                <th className="px-3 py-1.5 text-center text-xs text-slate-400 border-l border-slate-100">15th</th>
                                <th className="px-3 py-1.5 text-center text-xs text-slate-400">Last</th>
                                <th className="px-3 py-1.5 text-center text-xs font-semibold text-sky-600">Avg</th>
                              </React.Fragment>
                            );
                          })}
                          {customers.length > 1 && (
                            <th className="px-3 py-1.5 text-center text-xs font-semibold text-slate-500 border-l border-slate-200">Avg</th>
                          )}
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-slate-50">
                        {activeTypes.map((tmpl, ri) => {
                          let totalAvg = 0;
                          let custWithData = 0;
                          return (
                            <tr key={tmpl.key} className={ri % 2 === 0 ? "bg-white" : "bg-slate-50/40"}>
                              <td className="px-5 py-2.5 text-sm font-medium text-slate-700">{tmpl.label}</td>
                              {customers.map(inv => {
                                const cs = fullMap[inv.customer];
                                const q15   = cs?.snap15?.data[tmpl.key]   ?? 0;
                                const qLast = cs?.snapLast?.data[tmpl.key] ?? 0;
                                const avg   = (q15 + qLast) / 2;
                                if (cs) { totalAvg += avg; custWithData++; }
                                const hasVal = q15 > 0 || qLast > 0;
                                return (
                                  <React.Fragment key={inv.customer}>
                                    <td className={`px-3 py-2.5 text-right tabular-nums border-l border-slate-100 ${hasVal ? "text-slate-600" : "text-slate-200"}`}>
                                      {q15 > 0 ? q15.toLocaleString() : "—"}
                                    </td>
                                    <td className={`px-3 py-2.5 text-right tabular-nums ${hasVal ? "text-slate-600" : "text-slate-200"}`}>
                                      {qLast > 0 ? qLast.toLocaleString() : "—"}
                                    </td>
                                    <td className={`px-3 py-2.5 text-right tabular-nums font-semibold ${hasVal ? "text-sky-700" : "text-slate-200"}`}>
                                      {hasVal ? (avg % 1 === 0 ? avg.toLocaleString() : avg.toLocaleString(undefined, { minimumFractionDigits: 1, maximumFractionDigits: 1 })) : "—"}
                                    </td>
                                  </React.Fragment>
                                );
                              })}
                              {customers.length > 1 && (
                                <td className="px-3 py-2.5 text-right tabular-nums font-bold text-slate-800 border-l border-slate-200">
                                  {custWithData > 0 ? (totalAvg % 1 === 0 ? totalAvg.toLocaleString() : totalAvg.toLocaleString(undefined, { minimumFractionDigits: 1, maximumFractionDigits: 1 })) : "—"}
                                </td>
                              )}
                            </tr>
                          );
                        })}
                      </tbody>
                      <tfoot>
                        <tr className="border-t-2 border-slate-200 bg-slate-50">
                          <td className="px-5 py-3 text-xs font-bold text-slate-500 uppercase tracking-wide">TOTAL</td>
                          {customers.map(inv => {
                            const cs = fullMap[inv.customer];
                            let t15 = 0, tLast = 0, tAvg = 0;
                            if (cs) {
                              STORAGE_TEMPLATE_ROWS.forEach(tmpl => {
                                const q15   = cs.snap15?.data[tmpl.key]   ?? 0;
                                const qLast = cs.snapLast?.data[tmpl.key] ?? 0;
                                t15   += q15;
                                tLast += qLast;
                                tAvg  += (q15 + qLast) / 2;
                              });
                            }
                            return (
                              <React.Fragment key={inv.customer}>
                                <td className="px-3 py-3 text-right tabular-nums font-bold text-slate-700 border-l border-slate-100">
                                  {cs ? t15.toLocaleString() : "—"}
                                </td>
                                <td className="px-3 py-3 text-right tabular-nums font-bold text-slate-700">
                                  {cs ? tLast.toLocaleString() : "—"}
                                </td>
                                <td className="px-3 py-3 text-right tabular-nums font-bold text-sky-700">
                                  {cs ? (tAvg % 1 === 0 ? tAvg.toLocaleString() : tAvg.toLocaleString(undefined, { minimumFractionDigits: 1, maximumFractionDigits: 1 })) : "—"}
                                </td>
                              </React.Fragment>
                            );
                          })}
                          {customers.length > 1 && (() => {
                            let grandAvg = 0;
                            customers.forEach(inv => {
                              const cs = fullMap[inv.customer];
                              if (!cs) return;
                              STORAGE_TEMPLATE_ROWS.forEach(tmpl => {
                                const q15   = cs.snap15?.data[tmpl.key]   ?? 0;
                                const qLast = cs.snapLast?.data[tmpl.key] ?? 0;
                                grandAvg += (q15 + qLast) / 2;
                              });
                            });
                            return (
                              <td className="px-3 py-3 text-right tabular-nums font-bold text-slate-900 border-l border-slate-200">
                                {grandAvg % 1 === 0 ? grandAvg.toLocaleString() : grandAvg.toLocaleString(undefined, { minimumFractionDigits: 1, maximumFractionDigits: 1 })}
                              </td>
                            );
                          })()}
                        </tr>
                      </tfoot>
                    </table>
                  </div>
                )}

                {/* Per-customer billed amounts */}
                {hasAnyData && activeTypes.length > 0 && (
                  <div className="px-6 py-4 border-t border-slate-100 bg-slate-50/60">
                    <p className="text-xs font-semibold text-slate-500 uppercase tracking-wide mb-3">Billed Storage Amount</p>
                    <div className="flex flex-wrap gap-4">
                      {customers.map(inv => {
                        const cs = fullMap[inv.customer];
                        if (!cs) return null;
                        let amt = 0;
                        inv.lineItems?.filter(it => it.category === "Storage").forEach(it => {
                          amt += it.qty * it.rate;
                        });
                        return (
                          <div key={inv.customer} className="flex items-center gap-2 bg-white border border-slate-200 rounded-lg px-4 py-2.5">
                            <span className="text-xs font-semibold text-slate-700">{inv.customer}</span>
                            <span className="text-sm font-bold text-sky-700">{formatUSD(amt)}</span>
                          </div>
                        );
                      })}
                      {customers.length > 1 && (
                        <div className="flex items-center gap-2 bg-slate-800 rounded-lg px-4 py-2.5">
                          <span className="text-xs font-semibold text-slate-300">TOTAL</span>
                          <span className="text-sm font-bold text-white">
                            {formatUSD(customers.reduce((s, inv) => {
                              return s + (inv.lineItems?.filter(it => it.category === "Storage").reduce((a, it) => a + it.qty * it.rate, 0) ?? 0);
                            }, 0))}
                          </span>
                        </div>
                      )}
                    </div>
                  </div>
                )}
              </div>
            </div>
          );
        })()}

        {/* ── Invoice content (hidden when extra tab is active) ── */}
        {extraTab === "none" && <>

        {/* Fetch message */}
        {fetchMsg && (
          <div className={`flex items-start gap-2 rounded-xl px-4 py-3 text-sm mb-5 border ${
            fetchMsg.startsWith("✓")
              ? "bg-green-50 border-green-200 text-green-800"
              : "bg-amber-50 border-amber-200 text-amber-800"
          }`}>
            <AlertCircle className="w-4 h-4 flex-shrink-0 mt-0.5" />
            {fetchMsg}
          </div>
        )}
        {saveError && (
          <div className="flex items-center gap-2 bg-red-50 border border-red-200 text-red-700 rounded-xl px-4 py-3 text-sm mb-5">
            <AlertCircle className="w-4 h-4 flex-shrink-0" />
            {saveError}
          </div>
        )}

        {/* ── WMS Source Data panel ── full-bleed, breaks out of px-8 padding */}
        {wmsSource && (
          <div className="mb-5 -mx-8 bg-white border-x-0 border border-slate-200 shadow-sm overflow-hidden">
            {/* Header / toggle */}
            <button
              onClick={() => setShowSource((s) => !s)}
              className="w-full flex items-center justify-between px-8 py-3 hover:bg-slate-50 transition-colors"
            >
              <div className="flex items-center gap-3 text-sm font-medium text-slate-700">
                <Table2 className="w-4 h-4 text-slate-400" />
                WMS Source Data
                <span className="flex gap-1.5 flex-wrap">
                  {wmsSource.receiving.length > 0 && (
                    <span className="text-xs bg-blue-100 text-blue-700 px-2 py-0.5 rounded-full font-medium">
                      Inbound {wmsSource.receiving.length}
                    </span>
                  )}
                  {wmsSource.b2b.length > 0 && (
                    <span className="text-xs bg-emerald-100 text-emerald-700 px-2 py-0.5 rounded-full font-medium">
                      B2B {wmsSource.b2b.length}
                    </span>
                  )}
                  {wmsSource.b2c.length > 0 && (
                    <span className="text-xs bg-teal-100 text-teal-700 px-2 py-0.5 rounded-full font-medium">
                      B2C {wmsSource.b2c.length}
                    </span>
                  )}
                  {wmsSource.b2c.length === 0 && wmsSource.b2cStatusBreakdown && Object.keys(wmsSource.b2cStatusBreakdown).length > 0 && (
                    <span className="text-xs bg-amber-100 text-amber-700 px-2 py-0.5 rounded-full font-medium" title="Orders found but filtered out — status breakdown">
                      B2C 0 ({Object.entries(wmsSource.b2cStatusBreakdown).map(([s,n]) => `${s}:${n}`).join(", ")})
                    </span>
                  )}
                  {wmsSource.returns.length > 0 && (
                    <span className="text-xs bg-orange-100 text-orange-700 px-2 py-0.5 rounded-full font-medium">
                      Returns {wmsSource.returns.length}
                    </span>
                  )}
                </span>
              </div>
              {showSource
                ? <ChevronUp className="w-4 h-4 text-slate-400" />
                : <ChevronDown className="w-4 h-4 text-slate-400" />}
            </button>

            {showSource && (
              <div className="border-t border-slate-100">
                {/* Sub-tabs */}
                <div className="flex border-b border-slate-100 px-8">
                  {(
                    [
                      { key: "receiving", label: "Inbound",      count: wmsSource.receiving.length, active: "text-blue-600 border-blue-600" },
                      { key: "b2b",       label: "B2B Shipping", count: wmsSource.b2b.length,       active: "text-emerald-600 border-emerald-600" },
                      { key: "b2c",       label: "B2C Shipping", count: wmsSource.b2c.length,       active: "text-teal-600 border-teal-600" },
                      { key: "returns",   label: "Returns",      count: wmsSource.returns.length,    active: "text-orange-600 border-orange-600" },
                    ] as const
                  ).map(({ key, label, count, active }) => (
                    <button
                      key={key}
                      onClick={() => { setSourceTab(key); setSourcePage(1); }}
                      className={`px-4 py-2.5 text-xs font-medium border-b-2 transition-colors -mb-px ${
                        sourceTab === key
                          ? `${active} border-current`
                          : "border-transparent text-slate-400 hover:text-slate-600"
                      }`}
                    >
                      {label} ({count})
                    </button>
                  ))}
                  <button
                    onClick={() => { setSourceTab("storage"); setSourcePage(1); }}
                    className={`px-4 py-2.5 text-xs font-medium border-b-2 transition-colors -mb-px ${
                      sourceTab === "storage"
                        ? "text-purple-600 border-purple-600 border-current"
                        : "border-transparent text-slate-400 hover:text-slate-600"
                    }`}
                  >
                    Storage ({storageRows.length})
                  </button>
                </div>

                {/* Table area */}
                <div className="overflow-y-auto" style={{ maxHeight: "32rem" }}>
                  {/* ── Inbound ── */}
                  {sourceTab === "receiving" && (
                    wmsSource.receiving.length === 0 ? (
                      <p className="text-center text-sm text-slate-400 py-8">No inbound orders this period</p>
                    ) : (() => {
                      // getInboundDefs is defined as a module-level function above the component

                      const IB_KEYS = [
                        "inbound_carton","inbound_pallet",
                        "inbound_20ft_palletized","inbound_40ft_palletized","inbound_40hc_palletized",
                        "inbound_20ft_floor","inbound_40ft_floor","inbound_40hc_floor",
                        "inbound_labor",
                      ] as const;

                      const setOvIb = (orderCode: string, key: string, val: string) => {
                        const num = val === "" ? undefined : Number(val);
                        setOrderEdits(prev => {
                          const next = { ...prev, [orderCode]: { ...(prev[orderCode] ?? {}) } };
                          if (num === undefined) delete next[orderCode][key];
                          else next[orderCode][key] = num;
                          // recalculate totals across all inbound orders
                          const totals: Record<string, number> = {};
                          IB_KEYS.forEach(k => { totals[k] = 0; });
                          wmsSource.receiving.forEach((ord, idx) => {
                            const ordCode = String(ord.receiveOrderCode ?? ord.orderCode ?? idx);
                            const ordOv   = next[ordCode] ?? {};
                            const defs    = getInboundDefs(ord as Record<string,unknown>);
                            IB_KEYS.forEach(k => { totals[k] += ordOv[k] ?? defs[k] ?? 0; });
                          });
                          setEditing(ep => {
                            if (!ep) return ep;
                            const items = ep.lineItems.map(item =>
                              (totals as Record<string,number>)[item.id] !== undefined
                                ? { ...item, qty: (totals as Record<string,number>)[item.id], autoFetched: false }
                                : item
                            );
                            return { ...ep, lineItems: items, subtotals: calcSubtotals(items), total: calcTotal(items) };
                          });
                          return next;
                        });
                      };

                      const inputCls = (color?: string, modified?: boolean) =>
                        `w-14 text-right text-xs font-semibold rounded px-1 py-0.5 border ${
                          modified
                            ? "border-yellow-400 bg-yellow-100 hover:bg-yellow-50 focus:border-yellow-500"
                            : "border-slate-300 bg-slate-50 hover:bg-white"
                        } focus:border-blue-500 focus:outline-none focus:ring-1 focus:ring-blue-200 transition-colors placeholder:text-slate-300 ${color ?? "text-slate-800"}`;

                      // Column totals
                      const totals: Record<string, number> = {};
                      IB_KEYS.forEach(k => { totals[k] = 0; });
                      wmsSource.receiving.forEach((o, idx) => {
                        const code = String(o.receiveOrderCode ?? o.orderCode ?? idx);
                        const ov   = orderEdits[code] ?? {};
                        const defs = getInboundDefs(o as Record<string,unknown>);
                        IB_KEYS.forEach(k => { totals[k] += ov[k] ?? defs[k] ?? 0; });
                      });

                      const ibTotalPages = Math.max(1, Math.ceil(wmsSource.receiving.length / SOURCE_PAGE_SIZE));
                      const ibPageRows = wmsSource.receiving.slice((sourcePage - 1) * SOURCE_PAGE_SIZE, sourcePage * SOURCE_PAGE_SIZE);
                      return (
                        <div className="overflow-x-auto">
                          <table className="w-full text-xs min-w-max">
                            <thead className="bg-slate-50 sticky top-0 z-10">
                              <tr>
                                <th className="px-3 py-2 text-left text-slate-500 font-semibold">Order Code</th>
                                <th className="px-3 py-2 text-left text-slate-500 font-semibold">Order No</th>
                                <th className="px-3 py-2 text-left text-slate-500 font-semibold">PO / Ref</th>
                                <th className="px-3 py-2 text-left text-slate-500 font-semibold">In Date</th>
                                <th className="px-3 py-2 text-left text-slate-500 font-semibold">Status</th>
                                <th className="px-3 py-2 text-left text-slate-500 font-semibold">Type</th>
                                <th className="px-3 py-2 text-right text-slate-500 font-semibold">Item Qty</th>
                                <th className="px-2 py-2 text-right text-blue-600 font-semibold">Carton</th>
                                <th className="px-2 py-2 text-right text-blue-600 font-semibold">Pallet</th>
                                <th className="px-2 py-2 text-right text-slate-500 font-semibold">20&apos;Pal</th>
                                <th className="px-2 py-2 text-right text-slate-500 font-semibold">40&apos;Pal</th>
                                <th className="px-2 py-2 text-right text-slate-500 font-semibold">40HC&apos;Pal</th>
                                <th className="px-2 py-2 text-right text-slate-500 font-semibold">20&apos;Flr</th>
                                <th className="px-2 py-2 text-right text-slate-500 font-semibold">40&apos;Flr</th>
                                <th className="px-2 py-2 text-right text-slate-500 font-semibold">40HC&apos;Flr</th>
                                <th className="px-2 py-2 text-right text-orange-500 font-semibold">Labor Hrs</th>
                              </tr>
                            </thead>
                            <tbody>
                              {ibPageRows.map((o, _pi) => {
                              const i = (sourcePage - 1) * SOURCE_PAGE_SIZE + _pi;
                                const code       = String(o.receiveOrderCode ?? o.orderCode ?? i);
                                const ov         = orderEdits[code] ?? {};
                                const defs       = getInboundDefs(o as Record<string,unknown>);
                                const type       = String(o.inboundType ?? o.receiveType ?? "");
                                const isContainer = /container|cont/i.test(type);
                                const itemQty    = Number(o.totalQty ?? o.itemCount ?? 0);
                                const inDateVal  = String(o.inDate ?? o.receiveDate ?? o.orderDate ?? "");
                                const missingDate = !inDateVal || inDateVal.length < 6;
                                const cartonFieldVal = o.cartonQty ?? o.boxQty ?? o.packageQty ?? o.cartonCount;
                                const isDefaultCarton = cartonFieldVal == null && !isContainer;

                                const val = (key: string) => ov[key] ?? defs[key] ?? 0;

                                return (
                                  <tr key={i} className={`border-b border-slate-50 ${missingDate ? "bg-yellow-50" : isContainer ? "bg-slate-50/60" : "hover:bg-slate-50"}`}>
                                    <td className="px-3 py-1 font-mono text-blue-600 whitespace-nowrap text-xs">{code}</td>
                                    <td className="px-3 py-1 text-slate-400 font-mono text-[10px] whitespace-nowrap">{String(o.inboundOrderNo ?? o.receiveOrderNo ?? o.orderNo ?? "—")}</td>
                                    <td className="px-3 py-1 text-slate-400 font-mono text-[10px]">{String(o.poNo ?? o.poNumber ?? o.referenceNo ?? "—")}</td>
                                    <td className={`px-3 py-1 whitespace-nowrap font-semibold ${missingDate ? "text-yellow-600" : "text-slate-500"}`}>
                                      {missingDate ? "⚠ No date" : inDateVal}
                                    </td>
                                    <td className="px-3 py-1">
                                      <span className={`px-1.5 py-0.5 rounded text-[10px] font-semibold ${
                                        String(o.status ?? o.orderStatus ?? "") === "DA"
                                          ? "bg-green-100 text-green-700" : "bg-slate-100 text-slate-500"
                                      }`}>{String(o.status ?? o.orderStatus ?? "—")}</span>
                                    </td>
                                    <td className="px-3 py-1 text-slate-500">
                                      {type || "—"}
                                      {isContainer && <span className="ml-1 px-1 py-0.5 rounded text-[10px] bg-slate-100 text-slate-500 font-medium">container</span>}
                                    </td>
                                    <td className="px-3 py-1 text-right text-slate-500">{itemQty > 0 ? itemQty.toLocaleString() : "—"}</td>
                                    {/* Editable billing columns */}
                                    <td className="px-1 py-1 text-right">
                                      <div className="flex flex-col items-end gap-0.5">
                                        <input type="number" min={0} value={val("inbound_carton") || ""} placeholder="—"
                                          onChange={e => setOvIb(code, "inbound_carton", e.target.value)}
                                          className={inputCls("text-blue-700", "inbound_carton" in ov)} />
                                        {isDefaultCarton && !("inbound_carton" in ov) && (
                                          <span className="text-[9px] text-amber-500 leading-none">default</span>
                                        )}
                                      </div>
                                    </td>
                                    <td className="px-1 py-1 text-right"><input type="number" min={0} value={val("inbound_pallet") || ""} placeholder="—" onChange={e => setOvIb(code, "inbound_pallet", e.target.value)} className={inputCls("text-blue-700", "inbound_pallet" in ov)} /></td>
                                    <td className="px-1 py-1 text-right"><input type="number" min={0} value={val("inbound_20ft_palletized") || ""} placeholder="—" onChange={e => setOvIb(code, "inbound_20ft_palletized", e.target.value)} className={inputCls(undefined, "inbound_20ft_palletized" in ov)} /></td>
                                    <td className="px-1 py-1 text-right"><input type="number" min={0} value={val("inbound_40ft_palletized") || ""} placeholder="—" onChange={e => setOvIb(code, "inbound_40ft_palletized", e.target.value)} className={inputCls(undefined, "inbound_40ft_palletized" in ov)} /></td>
                                    <td className="px-1 py-1 text-right"><input type="number" min={0} value={val("inbound_40hc_palletized") || ""} placeholder="—" onChange={e => setOvIb(code, "inbound_40hc_palletized", e.target.value)} className={inputCls(undefined, "inbound_40hc_palletized" in ov)} /></td>
                                    <td className="px-1 py-1 text-right"><input type="number" min={0} value={val("inbound_20ft_floor") || ""} placeholder="—" onChange={e => setOvIb(code, "inbound_20ft_floor", e.target.value)} className={inputCls(undefined, "inbound_20ft_floor" in ov)} /></td>
                                    <td className="px-1 py-1 text-right"><input type="number" min={0} value={val("inbound_40ft_floor") || ""} placeholder="—" onChange={e => setOvIb(code, "inbound_40ft_floor", e.target.value)} className={inputCls(undefined, "inbound_40ft_floor" in ov)} /></td>
                                    <td className="px-1 py-1 text-right"><input type="number" min={0} value={val("inbound_40hc_floor") || ""} placeholder="—" onChange={e => setOvIb(code, "inbound_40hc_floor", e.target.value)} className={inputCls(undefined, "inbound_40hc_floor" in ov)} /></td>
                                    <td className="px-1 py-1 text-right"><input type="number" min={0} value={val("inbound_labor") || ""} placeholder="—" onChange={e => setOvIb(code, "inbound_labor", e.target.value)} className={inputCls("text-orange-700", "inbound_labor" in ov)} /></td>
                                  </tr>
                                );
                              })}
                              {/* Total row */}
                              <tr className="bg-blue-50 border-t-2 border-blue-200 font-bold text-blue-700 sticky bottom-0 text-xs">
                                <td colSpan={6} className="px-3 py-2 text-right pr-4 text-slate-500">TOTAL (billed)</td>
                                <td className="px-2 py-2 text-right">{totals["inbound_carton"] || "—"}</td>
                                <td className="px-2 py-2 text-right">{totals["inbound_pallet"] || "—"}</td>
                                <td className="px-2 py-2 text-right">{totals["inbound_20ft_palletized"] || "—"}</td>
                                <td className="px-2 py-2 text-right">{totals["inbound_40ft_palletized"] || "—"}</td>
                                <td className="px-2 py-2 text-right">{totals["inbound_40hc_palletized"] || "—"}</td>
                                <td className="px-2 py-2 text-right">{totals["inbound_20ft_floor"] || "—"}</td>
                                <td className="px-2 py-2 text-right">{totals["inbound_40ft_floor"] || "—"}</td>
                                <td className="px-2 py-2 text-right">{totals["inbound_40hc_floor"] || "—"}</td>
                                <td className="px-2 py-2 text-right text-orange-700">{totals["inbound_labor"] || "—"}</td>
                              </tr>
                            </tbody>
                          </table>
                          {ibTotalPages > 1 && (
                            <div className="flex items-center justify-between px-4 py-2 border-t border-slate-100 bg-slate-50 text-xs text-slate-500">
                              <span>{(sourcePage-1)*SOURCE_PAGE_SIZE+1}–{Math.min(sourcePage*SOURCE_PAGE_SIZE, wmsSource.receiving.length)} / {wmsSource.receiving.length}</span>
                              <div className="flex gap-1">
                                <button onClick={() => setSourcePage(p => Math.max(1, p-1))} disabled={sourcePage===1} className="px-2 py-1 rounded border border-slate-200 disabled:opacity-40 hover:bg-white">‹</button>
                                <span className="px-2 font-semibold text-slate-700">{sourcePage} / {ibTotalPages}</span>
                                <button onClick={() => setSourcePage(p => Math.min(ibTotalPages, p+1))} disabled={sourcePage===ibTotalPages} className="px-2 py-1 rounded border border-slate-200 disabled:opacity-40 hover:bg-white">›</button>
                              </div>
                            </div>
                          )}
                        </div>
                      );
                    })()
                  )}

                  {/* ── B2B ── */}
                  {sourceTab === "b2b" && (
                    wmsSource.b2b.length === 0 ? (
                      <p className="text-center text-sm text-slate-400 py-8">No B2B orders this period</p>
                    ) : (
                      <div className="overflow-x-scroll">
                        {/* Warning banner */}
                        {(wmsSource.b2bWarnings?.length ?? 0) > 0 && (
                          <div className="flex items-start gap-2 bg-amber-50 border-b border-amber-200 px-4 py-2.5 text-xs text-amber-700">
                            <AlertCircle className="w-3.5 h-3.5 flex-shrink-0 mt-0.5" />
                            <span>
                              <b>{wmsSource.b2bWarnings!.length} order(s)</b> have Picking per Piece but no Out per Carton/Pallet info — check comments:{" "}
                              <span className="font-mono">{wmsSource.b2bWarnings!.join(", ")}</span>
                            </span>
                          </div>
                        )}
                        {(() => { const b2bTotalPages = Math.max(1, Math.ceil(wmsSource.b2b.length / SOURCE_PAGE_SIZE)); const b2bPageRows = wmsSource.b2b.slice((sourcePage-1)*SOURCE_PAGE_SIZE, sourcePage*SOURCE_PAGE_SIZE); return (<>
                        <table className="w-full text-xs min-w-max">
                          <thead className="bg-slate-50 sticky top-0">
                            <tr>
                              <th className="px-3 py-2 text-left text-slate-500 font-semibold">Order Code</th>
                              <th className="px-3 py-2 text-left text-slate-500 font-semibold">Shipping Order No</th>
                              <th className="px-3 py-2 text-left text-slate-500 font-semibold">Date</th>
                              <th className="px-3 py-2 text-right text-slate-500 font-semibold">SKU Cnt</th>
                              <th className="px-3 py-2 text-right text-slate-500 font-semibold">Total Qty</th>
                              <th className="px-3 py-2 text-right text-slate-500 font-semibold">Pick/Piece</th>
                              <th className="px-3 py-2 text-right text-slate-500 font-semibold">Pick/Carton</th>
                              <th className="px-3 py-2 text-right text-slate-500 font-semibold">Pick/Pallet</th>
                              <th className="px-3 py-2 text-right text-slate-500 font-semibold">Out/Carton</th>
                              <th className="px-3 py-2 text-right text-slate-500 font-semibold">Out/Pallet</th>
                              <th className="px-3 py-2 text-right text-slate-500 font-semibold">Supplies</th>
                              <th className="px-3 py-2 text-right text-slate-500 font-semibold">Packing✓</th>
                              <th className="px-3 py-2 text-right text-slate-500 font-semibold">Palletize✓</th>
                              <th className="px-3 py-2 text-right text-violet-500 font-semibold">Labels</th>
                              <th className="px-3 py-2 text-right text-violet-500 font-semibold">Inserts</th>
                              <th className="px-3 py-2 text-right text-orange-500 font-semibold">Labor Hrs</th>
                              <th className="px-3 py-2 text-right text-orange-500 font-semibold">Labor OT</th>
                              <th className="px-3 py-2 text-right text-orange-500 font-semibold">Labor Wknd</th>
                            </tr>
                          </thead>
                          <tbody>
                            {b2bPageRows.map((o, _pi) => {
                              const i = (sourcePage - 1) * SOURCE_PAGE_SIZE + _pi;
                              const code     = String(o.shippingOrderCode ?? o.orderCode ?? i);
                              const tasks    = parseTaskComment(String(o.comment ?? ""));
                              const ov       = orderEdits[code] ?? {};
                              // parsed defaults
                              const pp0      = tasks["Picking per Piece"]  ?? 0;
                              const pc0      = tasks["Picking per Carton"] ?? 0;
                              const ppl0     = tasks["Picking per Pallet"] ?? 0;
                              const oc0      = tasks["Out per Carton"]     ?? 0;
                              const op0      = tasks["Out per Pallet"]     ?? 0;
                              const supplies0= tasks["Supplies"]           ?? 0;
                              const labels0  = (tasks["Labels"] ?? 0) + (tasks["Amazon Labels"] ?? 0) + (tasks["FBA Labeling"] ?? 0);
                              const inserts0 = tasks["Inserts"] ?? 0;
                              const lh0      = tasks["Labor Hours"]              ?? 0;
                              const lhOT0    = tasks["Labor Hours (OT)"]         ?? 0;
                              const lhWk0    = tasks["Labor Hours (Weekend/Holiday)"] ?? 0;
                              // effective raw values (user override or WMS parsed)
                              const oc_eff  = ov["out_carton"]      ?? oc0;
                              const op_eff  = ov["out_pallet"]      ?? op0;
                              const sup_eff = ov["supplies"]        ?? supplies0;
                              const pc_eff  = ov["b2b_pick_carton"] ?? pc0;
                              const ppl_eff = ov["b2b_pick_pallet"] ?? ppl0;
                              // packing: charge supplies qty only when out_carton differs from pick_carton (repacked)
                              const packingDefault   = (oc_eff > 0 && oc_eff !== pc_eff) ? sup_eff : 0;
                              // palletizing: out_pallet qty if > 0
                              const palletizeDefault = op_eff > 0 ? op_eff : 0;
                              // effective values (override or default)
                              const pp   = ov["b2b_pick_piece"]    ?? pp0;
                              const pc   = ov["b2b_pick_carton"]   ?? pc0;
                              const ppl  = ov["b2b_pick_pallet"]   ?? ppl0;
                              const pkg  = ov["b2b_carton_packing"]?? packingDefault;
                              const pal  = ov["b2b_palletizing"]   ?? palletizeDefault;
                              const lbl  = ov["b2b_label"]         ?? labels0;
                              const ins  = ov["b2b_insert"]        ?? inserts0;
                              const lh   = ov["labor_regular"]     ?? lh0;
                              const lhOT = ov["labor_ot_weekday"]  ?? lhOT0;
                              const lhWk = ov["labor_ot_weekend"]  ?? lhWk0;
                              const warn = pp0 > 0 && oc0 === 0 && op0 === 0 && supplies0 === 0 && !("b2b_carton_packing" in ov);
                              const outDateVal = String(o.outDate ?? o.deliveryDate ?? o.shippingDate ?? o.outboundDate ?? "");
                              const missingOutDate = !outDateVal || outDateVal.length < 6;
                              const inputCls = (color?: string, modified?: boolean) =>
                                `w-14 text-right text-xs font-semibold rounded px-1 py-0.5 border ${
                                  modified
                                    ? "border-yellow-400 bg-yellow-100 hover:bg-yellow-50 focus:border-yellow-500"
                                    : "border-slate-300 bg-slate-50 hover:bg-white"
                                } focus:border-blue-500 focus:outline-none focus:ring-1 focus:ring-blue-200 transition-colors placeholder:text-slate-300 ${color ?? "text-slate-800"}`;
                              const setOv = (key: string, val: string) => {
                                const num = val === "" ? undefined : Number(val);
                                setOrderEdits(prev => {
                                  const next = { ...prev, [code]: { ...(prev[code] ?? {}) } };
                                  if (num === undefined) delete next[code][key];
                                  else next[code][key] = num;
                                  // recalculate billing totals from all rows
                                  const colKeys = ["b2b_order","b2b_pick_piece","b2b_pick_carton","b2b_pick_pallet","b2b_carton_packing","b2b_palletizing","b2b_label","b2b_insert","labor_regular","labor_ot_weekday","labor_ot_weekend"];
                                  const totals: Record<string,number> = {};
                                  colKeys.forEach(k => { totals[k] = 0; });
                                  // b2b_order = total number of B2B orders in source
                                  totals["b2b_order"] = wmsSource.b2b.length;
                                  wmsSource.b2b.forEach((ord, idx) => {
                                    const ordCode = String(ord.shippingOrderCode ?? ord.orderCode ?? idx);
                                    const t = parseTaskComment(String(ord.comment ?? ""));
                                    const ordOv = next[ordCode] ?? {};
                                    const oc_ = ordOv["out_carton"]      ?? (t["Out per Carton"]     ?? 0);
                                    const op_ = ordOv["out_pallet"]      ?? (t["Out per Pallet"]     ?? 0);
                                    const sup_= ordOv["supplies"]        ?? (t["Supplies"]            ?? 0);
                                    const pc_ = ordOv["b2b_pick_carton"] ?? (t["Picking per Carton"]  ?? 0);
                                    const pkgDef = (oc_ > 0 && oc_ !== pc_) ? sup_ : 0;
                                    const palDef = op_ > 0 ? op_ : 0;
                                    const lblDef = (t["Labels"] ?? 0) + (t["Amazon Labels"] ?? 0) + (t["FBA Labeling"] ?? 0);
                                    totals["b2b_pick_piece"]    += ordOv["b2b_pick_piece"]    ?? (t["Picking per Piece"]  ?? 0);
                                    totals["b2b_pick_carton"]   += ordOv["b2b_pick_carton"]   ?? (t["Picking per Carton"] ?? 0);
                                    totals["b2b_pick_pallet"]   += ordOv["b2b_pick_pallet"]   ?? (t["Picking per Pallet"] ?? 0);
                                    totals["b2b_carton_packing"]+= ordOv["b2b_carton_packing"]?? pkgDef;
                                    totals["b2b_palletizing"]   += ordOv["b2b_palletizing"]   ?? palDef;
                                    totals["b2b_label"]         += ordOv["b2b_label"]         ?? lblDef;
                                    totals["b2b_insert"]        += ordOv["b2b_insert"]        ?? (t["Inserts"] ?? 0);
                                    totals["labor_regular"]     += ordOv["labor_regular"]     ?? (t["Labor Hours"] ?? 0);
                                    totals["labor_ot_weekday"]  += ordOv["labor_ot_weekday"]  ?? (t["Labor Hours (OT)"] ?? 0);
                                    totals["labor_ot_weekend"]  += ordOv["labor_ot_weekend"]  ?? (t["Labor Hours (Weekend/Holiday)"] ?? 0);
                                  });
                                  // push totals → billing line items
                                  setEditing(ep => {
                                    if (!ep) return ep;
                                    const items = ep.lineItems.map(item =>
                                      totals[item.id] !== undefined
                                        ? { ...item, qty: totals[item.id], autoFetched: false }
                                        : item
                                    );
                                    return { ...ep, lineItems: items, subtotals: calcSubtotals(items), total: calcTotal(items) };
                                  });
                                  return next;
                                });
                              };
                              return (
                                <tr key={i} className={`border-b border-slate-50 ${missingOutDate ? "bg-yellow-50" : warn ? "bg-amber-50" : ""}`}>
                                  <td className="px-3 py-1 font-mono text-emerald-600 text-xs">
                                    {code}
                                    {warn && <span className="ml-1 text-amber-500">⚠</span>}
                                  </td>
                                  <td className="px-3 py-1 font-mono text-slate-400 text-[10px] whitespace-nowrap">{String(o.shippingOrderNo ?? "—")}</td>
                                  <td className={`px-3 py-1 whitespace-nowrap font-semibold ${missingOutDate ? "text-yellow-600" : "text-slate-500"}`}>
                                    {missingOutDate ? "⚠ No date" : outDateVal}
                                  </td>
                                  <td className="px-3 py-1 text-right text-slate-500 text-xs">{String(o.skuCount ?? o.itemCount ?? o.productCount ?? "—")}</td>
                                  <td className="px-3 py-1 text-right text-slate-500 text-xs">{String(o.totalQty ?? o.orderQty ?? o.productQty ?? "—")}</td>
                                  <td className="px-1 py-1 text-right"><input type="number" min={0} value={pp || ""} placeholder="—" onChange={e => setOv("b2b_pick_piece", e.target.value)} className={inputCls(undefined, "b2b_pick_piece" in ov)} /></td>
                                  <td className="px-1 py-1 text-right"><input type="number" min={0} value={pc || ""} placeholder="—" onChange={e => setOv("b2b_pick_carton", e.target.value)} className={inputCls(undefined, "b2b_pick_carton" in ov)} /></td>
                                  <td className="px-1 py-1 text-right"><input type="number" min={0} value={ppl || ""} placeholder="—" onChange={e => setOv("b2b_pick_pallet", e.target.value)} className={inputCls(undefined, "b2b_pick_pallet" in ov)} /></td>
                                  <td className="px-1 py-1 text-right"><input type="number" min={0} value={(ov["out_carton"] ?? oc0) || ""} placeholder="—" onChange={e => setOv("out_carton", e.target.value)} className={inputCls("text-slate-600", "out_carton" in ov)} /></td>
                                  <td className="px-1 py-1 text-right"><input type="number" min={0} value={(ov["out_pallet"] ?? op0) || ""} placeholder="—" onChange={e => setOv("out_pallet", e.target.value)} className={inputCls("text-slate-600", "out_pallet" in ov)} /></td>
                                  <td className="px-1 py-1 text-right"><input type="number" min={0} value={(ov["supplies"] ?? supplies0) || ""} placeholder="—" onChange={e => setOv("supplies", e.target.value)} className={inputCls("text-blue-600", "supplies" in ov)} /></td>
                                  <td className="px-1 py-1 text-right"><input type="number" min={0} value={pkg || ""} placeholder="—" onChange={e => setOv("b2b_carton_packing", e.target.value)} className={inputCls("text-emerald-700", "b2b_carton_packing" in ov)} /></td>
                                  <td className="px-1 py-1 text-right"><input type="number" min={0} value={pal || ""} placeholder="—" onChange={e => setOv("b2b_palletizing", e.target.value)} className={inputCls("text-emerald-700", "b2b_palletizing" in ov)} /></td>
                                  <td className="px-1 py-1 text-right"><input type="number" min={0} value={lbl || ""} placeholder="—" onChange={e => setOv("b2b_label", e.target.value)} className={inputCls("text-violet-700", "b2b_label" in ov)} /></td>
                                  <td className="px-1 py-1 text-right"><input type="number" min={0} value={ins || ""} placeholder="—" onChange={e => setOv("b2b_insert", e.target.value)} className={inputCls("text-violet-700", "b2b_insert" in ov)} /></td>
                                  <td className="px-1 py-1 text-right"><input type="number" min={0} value={lh || ""} placeholder="—" onChange={e => setOv("labor_regular", e.target.value)} className={inputCls("text-orange-700", "labor_regular" in ov)} /></td>
                                  <td className="px-1 py-1 text-right"><input type="number" min={0} value={lhOT || ""} placeholder="—" onChange={e => setOv("labor_ot_weekday", e.target.value)} className={inputCls("text-orange-700", "labor_ot_weekday" in ov)} /></td>
                                  <td className="px-1 py-1 text-right"><input type="number" min={0} value={lhWk || ""} placeholder="—" onChange={e => setOv("labor_ot_weekend", e.target.value)} className={inputCls("text-orange-700", "labor_ot_weekend" in ov)} /></td>
                                </tr>
                              );
                            })}
                            {/* ── Auto-summed Total row ── */}
                            {(() => {
                              const sumCol = (key: string, defFn: (o: Record<string,unknown>, idx: number) => number) =>
                                wmsSource.b2b.reduce((s, o, idx) => {
                                  const code = String(o.shippingOrderCode ?? o.orderCode ?? idx);
                                  return s + (orderEdits[code]?.[key] ?? defFn(o as Record<string,unknown>, idx));
                                }, 0);
                              const totPP  = sumCol("b2b_pick_piece",    (o) => { const t=parseTaskComment(String(o.comment??"")); return t["Picking per Piece"]??0; });
                              const totPC  = sumCol("b2b_pick_carton",   (o) => { const t=parseTaskComment(String(o.comment??"")); return t["Picking per Carton"]??0; });
                              const totPPl = sumCol("b2b_pick_pallet",   (o) => { const t=parseTaskComment(String(o.comment??"")); return t["Picking per Pallet"]??0; });
                              const totOC  = sumCol("out_carton",  (o) => { const t=parseTaskComment(String(o.comment??"")); return t["Out per Carton"]??0; });
                              const totOP  = sumCol("out_pallet",  (o) => { const t=parseTaskComment(String(o.comment??"")); return t["Out per Pallet"]??0; });
                              const totSup = sumCol("supplies",    (o) => { const t=parseTaskComment(String(o.comment??"")); return t["Supplies"]??0; });
                              const totPkg = sumCol("b2b_carton_packing",(o, idx) => { const t=parseTaskComment(String(o.comment??"")); const code_=String((o as Record<string,unknown>).shippingOrderCode??(o as Record<string,unknown>).orderCode??idx); const ov_=orderEdits[code_]??{}; const oc_=ov_["out_carton"]??(t["Out per Carton"]??0); const pc_=ov_["b2b_pick_carton"]??(t["Picking per Carton"]??0); const sup_=ov_["supplies"]??(t["Supplies"]??0); return (oc_>0&&oc_!==pc_)?sup_:0; });
                              const totPal = sumCol("b2b_palletizing",   (o, idx) => { const t=parseTaskComment(String(o.comment??"")); const code_=String((o as Record<string,unknown>).shippingOrderCode??(o as Record<string,unknown>).orderCode??idx); const ov_=orderEdits[code_]??{}; const op_=ov_["out_pallet"]??(t["Out per Pallet"]??0); return op_>0?op_:0; });
                              const totLbl = sumCol("b2b_label",         (o) => { const t=parseTaskComment(String(o.comment??"")); return (t["Labels"]??0)+(t["Amazon Labels"]??0)+(t["FBA Labeling"]??0); });
                              const totIns = sumCol("b2b_insert",        (o) => { const t=parseTaskComment(String(o.comment??"")); return t["Inserts"]??0; });
                              const totLH  = sumCol("labor_regular",     (o) => { const t=parseTaskComment(String(o.comment??"")); return t["Labor Hours"]??0; });
                              const totOT  = sumCol("labor_ot_weekday",  (o) => { const t=parseTaskComment(String(o.comment??"")); return t["Labor Hours (OT)"]??0; });
                              const totWk  = sumCol("labor_ot_weekend",  (o) => { const t=parseTaskComment(String(o.comment??"")); return t["Labor Hours (Weekend/Holiday)"]??0; });
                              const tdTot = (v: number, color?: string) => (
                                <td className={`px-3 py-1.5 text-right font-bold text-xs ${color ?? "text-emerald-700"}`}>{v || "—"}</td>
                              );
                              return (
                                <tr className="bg-emerald-50 border-t-2 border-emerald-200">
                                  <td colSpan={5} className="px-3 py-1.5 text-emerald-700 text-xs font-bold">
                                    Total ({wmsSource.b2b.length} orders)
                                  </td>
                                  {tdTot(totPP)}
                                  {tdTot(totPC)}
                                  {tdTot(totPPl)}
                                  <td className="px-3 py-1.5 text-right text-xs text-slate-500 font-bold">{totOC || "—"}</td>
                                  <td className="px-3 py-1.5 text-right text-xs text-slate-500 font-bold">{totOP || "—"}</td>
                                  <td className="px-3 py-1.5 text-right text-xs text-blue-700 font-bold">{totSup || "—"}</td>
                                  {tdTot(totPkg)}
                                  {tdTot(totPal)}
                                  {tdTot(totLbl, "text-violet-700")}
                                  {tdTot(totIns, "text-violet-700")}
                                  {tdTot(totLH,  "text-orange-700")}
                                  {tdTot(totOT,  "text-orange-700")}
                                  {tdTot(totWk,  "text-orange-700")}
                                </tr>
                              );
                            })()}
                          </tbody>
                        </table>
                        {b2bTotalPages > 1 && (
                          <div className="flex items-center justify-between px-3 py-2 border-t border-slate-100 text-xs text-slate-500">
                            <span>{sourcePage * SOURCE_PAGE_SIZE - SOURCE_PAGE_SIZE + 1}–{Math.min(sourcePage * SOURCE_PAGE_SIZE, wmsSource.b2b.length)} / {wmsSource.b2b.length}</span>
                            <div className="flex gap-1">
                              <button onClick={() => setSourcePage(p => Math.max(1, p-1))} disabled={sourcePage === 1} className="px-2 py-1 rounded border border-slate-200 disabled:opacity-40 hover:bg-slate-50">←</button>
                              <span className="px-2 py-1">{sourcePage}/{b2bTotalPages}</span>
                              <button onClick={() => setSourcePage(p => Math.min(b2bTotalPages, p+1))} disabled={sourcePage === b2bTotalPages} className="px-2 py-1 rounded border border-slate-200 disabled:opacity-40 hover:bg-slate-50">→</button>
                            </div>
                          </div>
                        )}
                        </>); })()}
                      </div>
                    )
                  )}

                  {/* ── B2C ── */}
                  {sourceTab === "b2c" && (
                    wmsSource.b2c.length === 0 ? (
                      <p className="text-center text-sm text-slate-400 py-8">No B2C orders this period</p>
                    ) : (() => {
                      const b2cTotalPages = Math.max(1, Math.ceil(wmsSource.b2c.length / SOURCE_PAGE_SIZE));
                      const b2cPageRows = wmsSource.b2c.slice((sourcePage-1)*SOURCE_PAGE_SIZE, sourcePage*SOURCE_PAGE_SIZE);
                      const setOvB2C = (orderCode: string, key: string, val: string) => {
                        const num = val === "" ? undefined : Number(val);
                        setOrderEdits(prev => {
                          const next = { ...prev, [orderCode]: { ...(prev[orderCode] ?? {}) } };
                          if (num === undefined) delete next[orderCode][key];
                          else next[orderCode][key] = num;
                          let totExtra = 0, totLabel = 0, totFragile = 0, totInsert = 0;
                          wmsSource!.b2c.forEach((ord, idx) => {
                            const c = String(ord.shippingOrderCode ?? ord.orderCode ?? idx);
                            const ov2 = next[c] ?? {};
                            const q = Number(ord.totalQty ?? ord.orderQty ?? 0);
                            const t = parseTaskComment(String(ord.comment ?? ""));
                            totExtra   += ov2["b2c_extra_pick"] ?? Math.max(0, q - 5);
                            totLabel   += ov2["b2c_label"]      ?? 1;
                            totFragile += ov2["b2c_fragile"]    ?? ((t["Fragile Pack"] ?? 0) + (t["Fragile"] ?? 0));
                            totInsert  += ov2["b2c_insert"]     ?? (t["Inserts"] ?? 0);
                          });
                          setEditing(ep => {
                            if (!ep) return ep;
                            const items = ep.lineItems.map(item => {
                              if (item.id === "b2c_pick_piece")    return { ...item, qty: totExtra,   autoFetched: false };
                              if (item.id === "fulfillment_label")  return { ...item, qty: totLabel,   autoFetched: false };
                              if (item.id === "b2c_fragile")        return { ...item, qty: totFragile, autoFetched: false };
                              if (item.id === "fulfillment_insert") return { ...item, qty: totInsert,  autoFetched: false };
                              return item;
                            });
                            return { ...ep, lineItems: items, subtotals: calcSubtotals(items), total: calcTotal(items) };
                          });
                          return next;
                        });
                      };

                      const inpCls = (modified?: boolean) =>
                        `w-14 text-right text-xs font-semibold rounded px-1 py-0.5 border ${
                          modified
                            ? "border-yellow-400 bg-yellow-100 hover:bg-yellow-50 focus:border-yellow-500"
                            : "border-slate-300 bg-slate-50 hover:bg-white"
                        } focus:border-blue-500 focus:outline-none focus:ring-1 focus:ring-blue-200 transition-colors`;

                      let totExtra = 0, totLabel = 0, totFragile = 0, totInsert = 0;
                      let totSkuQty = 0, totTotalQty = 0;
                      wmsSource.b2c.forEach((o, idx) => {
                        const c = String(o.shippingOrderCode ?? o.orderCode ?? idx);
                        const ov2 = orderEdits[c] ?? {};
                        const q = Number(o.totalQty ?? o.orderQty ?? 0);
                        const t = parseTaskComment(String(o.comment ?? ""));
                        totExtra    += ov2["b2c_extra_pick"] ?? Math.max(0, q - 5);
                        totLabel    += ov2["b2c_label"]      ?? 1;
                        totFragile  += ov2["b2c_fragile"]    ?? ((t["Fragile Pack"] ?? 0) + (t["Fragile"] ?? 0));
                        totInsert   += ov2["b2c_insert"]     ?? (t["Inserts"] ?? 0);
                        totTotalQty += q;
                        const skuQ = Number(o.skuQty ?? o.skuCount ?? o.productCount ?? o.productQty ?? o.itemCount ?? 0);
                        totSkuQty += skuQ;
                      });

                      return (
                        <div className="overflow-x-auto">
                          <table className="w-full text-xs min-w-max">
                            <thead className="bg-slate-50 sticky top-0 z-10">
                              <tr>
                                <th className="px-3 py-2 text-left text-slate-500 font-semibold">Order Code</th>
                                <th className="px-3 py-2 text-left text-slate-500 font-semibold">Shipping Order No</th>
                                <th className="px-3 py-2 text-left text-slate-500 font-semibold">Date</th>
                                <th className="px-3 py-2 text-right text-slate-500 font-semibold">SKU Qty</th>
                                <th className="px-3 py-2 text-right text-slate-500 font-semibold">Total Qty</th>
                                <th className="px-3 py-2 text-right text-slate-500 font-semibold">+1 Order</th>
                                <th className="px-2 py-2 text-right text-teal-600 font-semibold">+Extra Picks</th>
                                <th className="px-2 py-2 text-right text-teal-600 font-semibold">Label</th>
                                <th className="px-2 py-2 text-right text-blue-600 font-semibold">Fragile</th>
                                <th className="px-2 py-2 text-right text-blue-600 font-semibold">Inserts</th>
                              </tr>
                            </thead>
                            <tbody>
                              {b2cPageRows.map((o, _pi) => {
                                const i = (sourcePage - 1) * SOURCE_PAGE_SIZE + _pi;
                                const code = String(o.shippingOrderCode ?? o.orderCode ?? i);
                                const ov2  = orderEdits[code] ?? {};
                                const qty  = Number(o.totalQty ?? o.orderQty ?? 0);
                                const skuQty = Number(o.skuQty ?? o.skuCount ?? o.productCount ?? o.productQty ?? o.itemCount ?? 0);
                                const tasks = parseTaskComment(String(o.comment ?? ""));
                                const defExtra   = Math.max(0, qty - 5);
                                const defFragile = (tasks["Fragile Pack"] ?? 0) + (tasks["Fragile"] ?? 0);
                                const defInsert  = tasks["Inserts"] ?? 0;
                                const extra   = ov2["b2c_extra_pick"] ?? defExtra;
                                const label   = ov2["b2c_label"]      ?? 1;
                                const fragile = ov2["b2c_fragile"]    ?? defFragile;
                                const insert  = ov2["b2c_insert"]     ?? defInsert;
                                const b2cDateVal = String(o.outDate ?? o.deliveryDate ?? o.shippingDate ?? "");
                                const b2cMissingDate = !b2cDateVal || b2cDateVal.length < 6;
                                return (
                                  <tr key={i} className={`border-b border-slate-50 ${b2cMissingDate ? "bg-yellow-50" : "hover:bg-slate-50"}`}>
                                    <td className="px-3 py-1.5 font-mono text-teal-600">{String(o.shippingOrderCode ?? o.orderCode ?? "—")}</td>
                                    <td className="px-3 py-1.5 font-mono text-slate-400 text-[10px] whitespace-nowrap">{String(o.shippingOrderNo ?? "—")}</td>
                                    <td className={`px-3 py-1.5 whitespace-nowrap font-semibold ${b2cMissingDate ? "text-yellow-600" : "text-slate-500"}`}>
                                      {b2cMissingDate ? "⚠ No date" : b2cDateVal}
                                    </td>
                                    <td className="px-3 py-1.5 text-right text-slate-500">{skuQty || "—"}</td>
                                    <td className="px-3 py-1.5 text-right font-semibold">{qty}</td>
                                    <td className="px-3 py-1.5 text-right font-semibold text-teal-600">1</td>
                                    <td className="px-2 py-1">
                                      <input type="number" min={0} className={inpCls("b2c_extra_pick" in ov2)}
                                        value={extra} onChange={e => setOvB2C(code, "b2c_extra_pick", e.target.value)} />
                                    </td>
<td className="px-2 py-1">
                                      <input type="number" min={0} className={inpCls("b2c_label" in ov2)}
                                        value={label} onChange={e => setOvB2C(code, "b2c_label", e.target.value)} />
                                    </td>
                                    <td className="px-2 py-1">
                                      <input type="number" min={0} className={inpCls("b2c_fragile" in ov2)}
                                        value={fragile} onChange={e => setOvB2C(code, "b2c_fragile", e.target.value)} />
                                    </td>
                                    <td className="px-2 py-1">
                                      <input type="number" min={0} className={inpCls("b2c_insert" in ov2)}
                                        value={insert} onChange={e => setOvB2C(code, "b2c_insert", e.target.value)} />
                                    </td>
                                  </tr>
                                );
                              })}
                              <tr className="bg-teal-50 border-t border-teal-100 font-semibold text-teal-700">
                                <td colSpan={3} className="px-3 py-1.5">Total</td>
                                <td className="px-3 py-1.5 text-right">{totSkuQty || "—"}</td>
                                <td className="px-3 py-1.5 text-right">{totTotalQty}</td>
                                <td className="px-3 py-1.5 text-right">{wmsSource.b2c.length}</td>
                                <td className="px-2 py-1.5 text-right">{totExtra || "—"}</td>
                                <td className="px-2 py-1.5 text-right">{totLabel}</td>
                                <td className="px-2 py-1.5 text-right">{totFragile || "—"}</td>
                                <td className="px-2 py-1.5 text-right">{totInsert || "—"}</td>
                              </tr>
                            </tbody>
                          </table>
                          {b2cTotalPages > 1 && (
                            <div className="flex items-center justify-between px-3 py-2 border-t border-slate-100 text-xs text-slate-500">
                              <span>{sourcePage * SOURCE_PAGE_SIZE - SOURCE_PAGE_SIZE + 1}–{Math.min(sourcePage * SOURCE_PAGE_SIZE, wmsSource.b2c.length)} / {wmsSource.b2c.length}</span>
                              <div className="flex gap-1">
                                <button onClick={() => setSourcePage(p => Math.max(1, p-1))} disabled={sourcePage === 1} className="px-2 py-1 rounded border border-slate-200 disabled:opacity-40 hover:bg-slate-50">←</button>
                                <span className="px-2 py-1">{sourcePage}/{b2cTotalPages}</span>
                                <button onClick={() => setSourcePage(p => Math.min(b2cTotalPages, p+1))} disabled={sourcePage === b2cTotalPages} className="px-2 py-1 rounded border border-slate-200 disabled:opacity-40 hover:bg-slate-50">→</button>
                              </div>
                            </div>
                          )}
                        </div>
                      );
                    })()
                  )}

                  {/* ── Returns ── */}
                  {sourceTab === "returns" && (
                    wmsSource.returns.length === 0 ? (
                      <p className="text-center text-sm text-slate-400 py-8">No returns this period</p>
                    ) : (
                      <table className="w-full text-xs">
                        <thead className="bg-slate-50 sticky top-0">
                          <tr>
                            <th className="px-3 py-2 text-left text-slate-500 font-semibold">Order Code</th>
                            <th className="px-3 py-2 text-left text-slate-500 font-semibold">Date</th>
                            <th className="px-3 py-2 text-right text-slate-500 font-semibold">Total Qty</th>
                            <th className="px-3 py-2 text-right text-slate-500 font-semibold">+1 Return</th>
                            <th className="px-3 py-2 text-right text-slate-500 font-semibold">+Restock Pcs</th>
                          </tr>
                        </thead>
                        <tbody>
                          {wmsSource.returns.map((o, i) => {
                            const qty = Number(o.totalQty ?? o.qty ?? 0);
                            const retDateVal = String(o.returnDate ?? o.inDate ?? o.orderDate ?? "");
                            const retMissingDate = !retDateVal || retDateVal.length < 6;
                            return (
                              <tr key={i} className={`border-b border-slate-50 ${retMissingDate ? "bg-yellow-50" : "hover:bg-slate-50"}`}>
                                <td className="px-3 py-1.5 font-mono text-orange-600">{String(o.returnOrderCode ?? o.orderCode ?? "—")}</td>
                                <td className={`px-3 py-1.5 whitespace-nowrap font-semibold ${retMissingDate ? "text-yellow-600" : "text-slate-500"}`}>
                                  {retMissingDate ? "⚠ No date" : retDateVal}
                                </td>
                                <td className="px-3 py-1.5 text-right">{qty}</td>
                                <td className="px-3 py-1.5 text-right font-semibold text-orange-600">1</td>
                                <td className="px-3 py-1.5 text-right font-semibold text-orange-600">{qty}</td>
                              </tr>
                            );
                          })}
                          <tr className="bg-orange-50 border-t border-orange-100 font-semibold text-orange-700">
                            <td colSpan={3} className="px-3 py-1.5">Total</td>
                            <td className="px-3 py-1.5 text-right">{wmsSource.returns.length}</td>
                            <td className="px-3 py-1.5 text-right">{wmsSource.returns.reduce((s, o) => s + Number(o.totalQty ?? o.qty ?? 0), 0)}</td>
                          </tr>
                        </tbody>
                      </table>
                    )
                  )}

                  {/* ── Storage ── */}
                  {sourceTab === "storage" && (
                    storageRows.length === 0 ? (
                      <p className="text-center text-sm text-slate-400 py-8">No storage data loaded. Use &apos;Load from WMS History&apos; below.</p>
                    ) : (
                      <table className="w-full text-xs">
                        <thead className="bg-slate-50 sticky top-0">
                          <tr>
                            <th className="px-3 py-2 text-left text-slate-500 font-semibold">Location Type</th>
                            <th className="px-3 py-2 text-right text-slate-500 font-semibold">15th Day Qty</th>
                            <th className="px-3 py-2 text-right text-slate-500 font-semibold">Last Day Qty</th>
                            <th className="px-3 py-2 text-right text-purple-600 font-semibold">Average</th>
                          </tr>
                        </thead>
                        <tbody>
                          {storageRows.map((row) => (
                            <tr key={row.key} className="border-b border-slate-50 hover:bg-slate-50">
                              <td className="px-3 py-1.5 text-slate-700 font-medium">{row.label}</td>
                              <td className="px-3 py-1.5 text-right text-slate-500">{row.qty15.toLocaleString()}</td>
                              <td className="px-3 py-1.5 text-right text-slate-500">{row.qtyLast.toLocaleString()}</td>
                              <td className="px-3 py-1.5 text-right font-semibold text-purple-700">{row.avg.toLocaleString(undefined, { maximumFractionDigits: 1 })}</td>
                            </tr>
                          ))}
                          <tr className="bg-purple-50 border-t border-purple-100 font-semibold text-purple-700">
                            <td className="px-3 py-1.5">Total</td>
                            <td className="px-3 py-1.5 text-right">{storageRows.reduce((s, r) => s + r.qty15, 0).toLocaleString()}</td>
                            <td className="px-3 py-1.5 text-right">{storageRows.reduce((s, r) => s + r.qtyLast, 0).toLocaleString()}</td>
                            <td className="px-3 py-1.5 text-right">{storageRows.reduce((s, r) => s + r.avg, 0).toLocaleString(undefined, { maximumFractionDigits: 1 })}</td>
                          </tr>
                        </tbody>
                      </table>
                    )
                  )}
                </div>
              </div>
            )}
          </div>
        )}

        {/* ── Storage Import Panel ── */}
        <div className="bg-white border border-purple-200 rounded-xl overflow-hidden shadow-sm mb-4">
          {/* Header */}
          <div className="flex flex-wrap items-center gap-3 px-5 py-3.5 border-b border-purple-100 bg-purple-50/60">
            <div className="flex items-center gap-2 flex-shrink-0">
              <span className="text-xs font-semibold px-2 py-0.5 rounded-full border bg-purple-50 border-purple-200 text-purple-800">Storage</span>
              <span className="text-xs text-purple-600 font-medium">snapshot → avg</span>
            </div>
            {/* Date pickers */}
            <div className="flex items-center gap-2 flex-1 flex-wrap">
              <div className="flex items-center gap-1.5">
                <span className="text-xs text-slate-400 whitespace-nowrap">기준일 1</span>
                <input
                  type="date"
                  value={snapDate15}
                  onChange={e => setSnapDate15(e.target.value)}
                  className="border border-purple-200 rounded-lg px-2 py-1 text-xs bg-white focus:outline-none focus:ring-2 focus:ring-purple-400 text-slate-700"
                />
              </div>
              <div className="flex items-center gap-1.5">
                <span className="text-xs text-slate-400 whitespace-nowrap">기준일 2</span>
                <input
                  type="date"
                  value={snapDateLast}
                  onChange={e => setSnapDateLast(e.target.value)}
                  className="border border-purple-200 rounded-lg px-2 py-1 text-xs bg-white focus:outline-none focus:ring-2 focus:ring-purple-400 text-slate-700"
                />
              </div>
            </div>
            <div className="flex items-center gap-2 flex-shrink-0">
              <button
                onClick={loadStorageFromHistory}
                disabled={storageLoadingHistory || !snapDate15 || !snapDateLast}
                className="flex items-center gap-1.5 text-xs font-semibold px-3 py-1.5 rounded-lg border border-purple-300 bg-purple-600 hover:bg-purple-700 text-white disabled:opacity-50 transition-colors"
              >
                {storageLoadingHistory
                  ? <><RefreshCw className="w-3 h-3 animate-spin" />Loading…</>
                  : <><CloudDownload className="w-3 h-3" />Load from WMS History</>}
              </button>
              {(storage15 || storageLast) && (
                <button
                  onClick={() => { setStorage15(null); setStorageLast(null); setStorageHistoryError(""); setStorageHistoryDebug(null); }}
                  className="text-xs text-slate-400 hover:text-red-500 transition-colors"
                >
                  Reset
                </button>
              )}
            </div>
          </div>
          {(storageHistoryError || storageHistoryDebug) && (
            <div className={`px-5 py-2.5 border-b text-xs ${storageHistoryError ? "bg-red-50 border-red-200 text-red-600" : "bg-slate-50 border-slate-200 text-slate-500"}`}>
              {storageHistoryError && (
                <div className="flex items-start gap-2 mb-1">
                  <AlertCircle className="w-3.5 h-3.5 flex-shrink-0 mt-0.5" />
                  <span>{storageHistoryError}</span>
                </div>
              )}
              {storageHistoryDebug && (
                <div className="flex flex-wrap gap-x-4 gap-y-0.5 font-mono text-[11px] text-slate-500">
                  <span>📅 {storageHistoryDebug.date15}: <b>{storageHistoryDebug.rows15}</b> rows, <b>{storageHistoryDebug.matched15}</b> matched</span>
                  <span>📅 {storageHistoryDebug.dateLast}: <b>{storageHistoryDebug.rowsLast}</b> rows, <b>{storageHistoryDebug.matchedLast}</b> matched</span>
                </div>
              )}
            </div>
          )}

          {/* Two upload zones */}
          <div className="grid grid-cols-2 divide-x divide-purple-100">
            {[
              { label: snapDate15   || "기준일 1", snap: storage15,    uploading: storageUploading15,    handler: handleUpload15,    color: "blue" },
              { label: snapDateLast || "기준일 2", snap: storageLast,  uploading: storageUploadingLast,  handler: handleUploadLast,  color: "indigo" },
            ].map(({ label, snap, uploading, handler, color }) => (
              <div key={label} className="p-4 flex flex-col gap-2">
                <p className="text-xs font-semibold text-slate-500 uppercase tracking-wide">{label}</p>
                {snap ? (
                  <div className="flex items-center gap-2 bg-green-50 border border-green-200 rounded-lg px-3 py-2">
                    <CheckCircle2 className="w-3.5 h-3.5 text-green-500 flex-shrink-0" />
                    <span className="text-xs text-green-700 truncate font-medium">{snap.file}</span>
                    <span className="text-xs text-green-600 ml-auto flex-shrink-0 whitespace-nowrap">{Object.values(snap.data).reduce((s,v)=>s+v,0)} loc</span>
                  </div>
                ) : (
                  <label className={`flex items-center justify-center gap-2 border-2 border-dashed rounded-lg px-4 py-4 cursor-pointer transition-colors ${
                    uploading ? "border-slate-200 opacity-60" : `border-${color}-200 hover:border-${color}-400 hover:bg-${color}-50`
                  }`}>
                    {uploading
                      ? <><RefreshCw className="w-4 h-4 animate-spin text-slate-400" /><span className="text-xs text-slate-400">Reading…</span></>
                      : <><Upload className="w-4 h-4 text-slate-400" /><span className="text-xs text-slate-500">Select Excel file</span></>}
                    <input type="file" accept=".xlsx,.xls,.csv" className="hidden" disabled={uploading} onChange={handler} />
                  </label>
                )}
                <p className="text-[10px] text-slate-400">
                  Auto-loaded from WMS History, or upload Excel (Location / occupancyInfo / Customer …)
                </p>
              </div>
            ))}
          </div>

          {/* Preview table */}
          {storageRows.length > 0 && (
            <div className="border-t border-purple-100">
              <table className="w-full text-sm">
                <thead>
                  <tr className="bg-slate-50">
                    <th className="px-4 py-2.5 text-left text-xs font-semibold text-slate-400 uppercase tracking-wide">Storage Type</th>
                    <th className="px-4 py-2.5 text-right text-xs font-semibold text-blue-500 uppercase tracking-wide">15th Day</th>
                    <th className="px-4 py-2.5 text-right text-xs font-semibold text-indigo-500 uppercase tracking-wide">Last Day</th>
                    <th className="px-4 py-2.5 text-right text-xs font-semibold text-purple-600 uppercase tracking-wide">Avg (Billed)</th>
                  </tr>
                </thead>
                <tbody>
                  {storageRows.map((r) => (
                    <tr key={r.key} className="border-t border-slate-50">
                      <td className="px-4 py-2 text-slate-700 font-medium">{r.label}</td>
                      <td className="px-4 py-2 text-right tabular-nums text-slate-500">{r.qty15 > 0 ? r.qty15.toLocaleString() : <span className="text-slate-300">—</span>}</td>
                      <td className="px-4 py-2 text-right tabular-nums text-slate-500">{r.qtyLast > 0 ? r.qtyLast.toLocaleString() : <span className="text-slate-300">—</span>}</td>
                      <td className="px-4 py-2 text-right tabular-nums font-bold text-purple-700">
                        {r.avg % 1 === 0 ? r.avg.toLocaleString() : r.avg.toFixed(1)}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
              <div className="px-5 py-3 flex items-center justify-between border-t border-purple-100 bg-purple-50/40">
                <p className="text-xs text-slate-500">
                  Avg = (15th + Last) ÷ 2 · {storageRows.length} type{storageRows.length > 1 ? "s" : ""}
                  {!storage15 && <span className="ml-2 text-amber-500">⚠ 15th day data missing</span>}
                  {!storageLast && <span className="ml-2 text-amber-500">⚠ Last day data missing</span>}
                </p>
                <button
                  onClick={applyStorageToInvoice}
                  className="flex items-center gap-1.5 text-xs bg-purple-600 hover:bg-purple-700 text-white font-medium rounded-lg px-4 py-1.5 transition-colors"
                >
                  <BarChart3 className="w-3.5 h-3.5" />
                  Apply to Invoice
                </button>
              </div>
            </div>
          )}

          {/* Empty state */}
          {storageRows.length === 0 && !storage15 && !storageLast && (
            <div className="px-5 py-3 text-xs text-slate-400">
              Upload the 15th-day and last-day WMS inventory exports to auto-summarize by Location Type
            </div>
          )}
        </div>

        {/* Category sections */}
        <div className="space-y-4">
          {BILLING_CATEGORIES.map((cat) => {
            const catItems = editing.lineItems.filter((l) => l.category === cat);
            const catTotal = catItems.reduce((s, i) => s + calcLineAmount(i), 0);
            const isCollapsed = collapsed.has(cat);
            const colorClass = CATEGORY_COLOR[cat];

            return (
              <div key={cat} className="bg-white border border-slate-200 rounded-xl overflow-hidden shadow-sm">
                {/* Section header */}
                <button
                  onClick={() => toggleCollapse(cat)}
                  className={`w-full flex items-center justify-between px-5 py-3.5 border-b border-slate-100 hover:bg-slate-50 transition-colors`}
                >
                  <div className="flex items-center gap-2">
                    <span className={`text-xs font-semibold px-2 py-0.5 rounded-full border ${colorClass}`}>
                      {cat}
                    </span>
                    {catTotal > 0 && (
                      <span className="text-sm font-semibold text-slate-700">
                        {formatUSD(catTotal)}
                      </span>
                    )}
                  </div>
                  {isCollapsed ? <ChevronDown className="w-4 h-4 text-slate-400" /> : <ChevronUp className="w-4 h-4 text-slate-400" />}
                </button>

                {!isCollapsed && (
                  <div className="overflow-x-auto">
                    <table className="w-full text-sm">
                      <thead>
                        <tr className="bg-slate-50 border-b border-slate-100">
                          <th className="px-3 py-2.5 text-left text-xs font-semibold text-slate-400 uppercase tracking-wide">Description</th>
                          <th className="px-3 py-2.5 text-right text-xs font-semibold text-slate-400 uppercase tracking-wide w-24">Qty</th>
                          <th className="px-3 py-2.5 text-left text-xs font-semibold text-slate-400 uppercase tracking-wide w-36">Unit</th>
                          <th className="px-3 py-2.5 text-right text-xs font-semibold text-slate-400 uppercase tracking-wide w-28">Rate</th>
                          <th className="px-3 py-2.5 text-right text-xs font-semibold text-slate-400 uppercase tracking-wide w-28">Amount</th>
                        </tr>
                      </thead>
                      <tbody>
                        {catItems.map((item) => {
                          const amt = calcLineAmount(item);
                          const inputCls = "w-full bg-transparent border-0 border-b border-transparent hover:border-slate-200 focus:border-blue-400 focus:outline-none text-sm py-0.5 transition-colors";
                          return (
                            <tr
                              key={item.id}
                              className={`border-b border-slate-50 last:border-0 ${item.qty === 0 ? "opacity-50" : ""}`}
                            >
                              {/* Description */}
                              <td className="px-3 py-2">
                                <div className="flex items-center gap-1.5">
                                  <input
                                    type="text"
                                    value={item.description}
                                    onChange={(e) => updateItem(item.id, "description", e.target.value)}
                                    className={`${inputCls} text-slate-800`}
                                  />
                                  {item.autoFetched && item.qty > 0 && (
                                    <span className="flex-shrink-0 text-xs bg-blue-100 text-blue-600 px-1.5 py-0.5 rounded font-medium">auto</span>
                                  )}
                                </div>
                              </td>
                              {/* Qty */}
                              <td className="px-3 py-2">
                                <input
                                  type="number"
                                  min={0}
                                  step="any"
                                  value={item.qty === 0 ? "" : item.qty}
                                  onChange={(e) => updateItem(item.id, "qty", e.target.value)}
                                  placeholder="0"
                                  className={`${inputCls} text-right tabular-nums`}
                                />
                              </td>
                              {/* Unit */}
                              <td className="px-3 py-2">
                                <input
                                  type="text"
                                  value={item.unit}
                                  onChange={(e) => updateItem(item.id, "unit", e.target.value)}
                                  className={`${inputCls} text-slate-500 text-xs`}
                                />
                              </td>
                              {/* Rate — 읽기전용 (Rate Master에서 관리) */}
                              <td className="px-3 py-2 text-right">
                                {item.costPlus ? (
                                  <span className="text-xs text-slate-500">cost+10%</span>
                                ) : (
                                  <span className="text-sm tabular-nums text-slate-600 select-none">
                                    {item.rate > 0 ? `$${item.rate}` : "—"}
                                  </span>
                                )}
                              </td>
                              {/* Amount (calculated) */}
                              <td className={`px-3 py-2 text-right font-semibold tabular-nums text-sm ${
                                amt > 0 ? "text-slate-900" : "text-slate-300"
                              }`}>
                                {amt > 0 ? formatUSD(amt) : "—"}
                              </td>
                            </tr>
                          );
                        })}
                      </tbody>
                      <tfoot>
                        <tr className="bg-slate-50 border-t border-slate-200">
                          <td colSpan={4} className="px-3 py-2.5 text-right text-xs font-semibold text-slate-500 uppercase tracking-wide">
                            Subtotal
                          </td>
                          <td className="px-3 py-2.5 text-right font-bold text-slate-900 tabular-nums">
                            {catTotal > 0 ? formatUSD(catTotal) : "—"}
                          </td>
                        </tr>
                      </tfoot>
                    </table>
                  </div>
                )}
              </div>
            );
          })}
        </div>

        {/* Notes + Total footer */}
        <div className="mt-6 bg-white border border-slate-200 rounded-xl p-5 shadow-sm">
          <div className="flex gap-6 items-start">
            <div className="flex-1">
              <label className="text-xs text-slate-500 uppercase tracking-wide mb-1.5 block">Notes</label>
              <textarea
                value={editing.notes}
                onChange={(e) => setEditing((p) => p ? { ...p, notes: e.target.value } : p)}
                rows={2}
                placeholder="Additional notes for this invoice…"
                className="w-full border border-slate-200 rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-blue-500 resize-none"
              />
            </div>
            <div className="text-right flex-shrink-0">
              <p className="text-xs text-slate-500 uppercase tracking-wide mb-1">
                {isMultiMode ? `${editing.customerName || editing.customer} Subtotal` : "Total"}
              </p>
              <p className="text-3xl font-bold text-slate-900 tabular-nums">{formatUSD(currentTotal)}</p>
            </div>
          </div>
        </div>

        {/* end extraTab === "none" */}
        </>}

        {/* ── Combined grand total bar (multi-mode) ── */}
        {isMultiMode && (() => {
          const group = getCurrentGroup();
          const customerTotal = group.reduce((s, inv) => s + inv.total, 0);
          const subleaseTotal = (parseFloat(subleaseRentQty) || 0) * SUBLEASE_RENT_RATE
                              + (parseFloat(subleaseOpQty)   || 0) * SUBLEASE_OP_RATE;
          const grandTotal = customerTotal + subleaseTotal;
          return (
            <div className="mt-4 bg-slate-900 rounded-xl px-6 py-4 flex items-center gap-6 flex-wrap shadow-lg">
              <p className="text-xs font-semibold text-slate-400 uppercase tracking-wider flex-shrink-0">Combined Total</p>
              {group.map((inv, i) => (
                <div key={inv.customer} className="flex items-center gap-2">
                  <button
                    onClick={() => switchTab(i)}
                    className={`text-xs font-medium px-2 py-0.5 rounded transition-colors ${
                      i === activeIdx ? "bg-blue-600 text-white" : "text-slate-400 hover:text-white"
                    }`}
                  >
                    {inv.customerName || inv.customer}
                  </button>
                  <span className="text-sm font-semibold text-slate-200 tabular-nums">{formatUSD(inv.total)}</span>
                </div>
              ))}
              {subleaseTotal > 0 && (
                <div className="flex items-center gap-2">
                  <span className="text-xs font-medium px-2 py-0.5 rounded bg-amber-700 text-amber-100">Sublease</span>
                  <span className="text-sm font-semibold text-amber-300 tabular-nums">{formatUSD(subleaseTotal)}</span>
                </div>
              )}
              <div className="ml-auto text-right flex-shrink-0">
                <p className="text-xs text-slate-400 uppercase tracking-wide">Grand Total</p>
                <p className="text-2xl font-bold text-white tabular-nums">{formatUSD(grandTotal)}</p>
              </div>
            </div>
          );
        })()}
      </div>
    );
  }

  // ─── Invoice list view ────────────────────────────────────────────────────────
  return (
    <div className="p-8">
      {exportPreviewModal}
      <div className="flex items-center justify-between mb-6">
        <div>
          <h1 className="text-xl font-bold text-slate-900">Billing</h1>
          <p className="text-slate-500 text-sm mt-0.5">Monthly invoice management</p>
        </div>
        <div className="flex items-center gap-2">
          {invoices.length > 0 && (
            <button
              onClick={() => setExportPreview({ mode: "list", invoices, period: invoices[0]?.period ?? "" })}
              className="flex items-center gap-2 text-sm border border-slate-200 rounded-lg px-3 py-2 text-slate-600 hover:bg-slate-50 transition-colors"
            >
              <Download className="w-4 h-4" />
              Export All
            </button>
          )}
          <button
            onClick={() => { setShowNewForm(true); setAllExportMsg(""); }}
            className="flex items-center gap-2 bg-blue-600 hover:bg-blue-700 text-white text-sm font-medium px-4 py-2 rounded-lg transition-colors"
          >
            <Plus className="w-4 h-4" />
            New Invoice
          </button>
        </div>
      </div>


      {/* New invoice form */}
      {showNewForm && (
        <div className="bg-white border border-blue-200 rounded-xl p-5 mb-6 shadow-sm">
          <div className="flex items-center justify-between mb-4">
            <h2 className="text-sm font-semibold text-slate-900">New Invoice</h2>
            {customers.length > 0 && (
              <div className="flex items-center gap-1 bg-slate-100 rounded-lg p-0.5">
                <button
                  onClick={() => { setIsMultiSelect(false); setSelectedCustomers([]); }}
                  className={`px-3 py-1 text-xs font-medium rounded-md transition-colors ${!isMultiSelect ? "bg-white shadow text-slate-900" : "text-slate-500 hover:text-slate-700"}`}
                >
                  Single
                </button>
                <button
                  onClick={() => { setIsMultiSelect(true); setNewCustomer(""); }}
                  className={`px-3 py-1 text-xs font-medium rounded-md transition-colors ${isMultiSelect ? "bg-white shadow text-slate-900" : "text-slate-500 hover:text-slate-700"}`}
                >
                  Multiple
                </button>
              </div>
            )}
          </div>

          {/* Period row (shared) */}
          <div className="flex flex-wrap gap-3 items-end mb-4">
            <div>
              <label className="text-xs text-slate-500 uppercase tracking-wide mb-1.5 block">Year</label>
              <select value={newYear} onChange={(e) => setNewYear(e.target.value)}
                className="border border-slate-200 rounded-lg px-3 py-2 text-sm bg-white focus:outline-none focus:ring-2 focus:ring-blue-500">
                {years.map((y) => <option key={y} value={y}>{y}</option>)}
              </select>
            </div>
            <div>
              <label className="text-xs text-slate-500 uppercase tracking-wide mb-1.5 block">Month</label>
              <select value={newMonth} onChange={(e) => setNewMonth(e.target.value)}
                className="border border-slate-200 rounded-lg px-3 py-2 text-sm bg-white focus:outline-none focus:ring-2 focus:ring-blue-500">
                {MONTHS.map((m, i) => (
                  <option key={m} value={String(i + 1).padStart(2, "0")}>{m}</option>
                ))}
              </select>
            </div>
          </div>

          {/* ── Single mode ── */}
          {!isMultiSelect && (
            <div className="flex flex-wrap gap-3 items-end">
              <div>
                <label className="text-xs text-slate-500 uppercase tracking-wide mb-1.5 block">Customer</label>
                {customers.length > 0 ? (
                  <select value={newCustomer}
                    onChange={(e) => { setNewCustomer(e.target.value); setNewCustomerName(customers.find(c => c.code === e.target.value)?.name ?? ""); setAllExportMsg(""); }}
                    className="border border-slate-200 rounded-lg px-3 py-2 text-sm bg-white focus:outline-none focus:ring-2 focus:ring-blue-500 w-56">
                    <option value="">— Select —</option>
                    <option value="__ALL__">★ All Customers (Export Only)</option>
                    {customers.map((c) => (
                      <option key={c.code} value={c.code}>{c.code}{c.name && ` — ${c.name}`}</option>
                    ))}
                  </select>
                ) : (
                  <input type="text" value={newCustomer} onChange={(e) => setNewCustomer(e.target.value)}
                    placeholder="e.g. STL001"
                    className="border border-slate-200 rounded-lg px-3 py-2 text-sm w-36 focus:outline-none focus:ring-2 focus:ring-blue-500" />
                )}
              </div>
              {customers.length === 0 && (
                <div>
                  <label className="text-xs text-slate-500 uppercase tracking-wide mb-1.5 block">Customer Name</label>
                  <input type="text" value={newCustomerName} onChange={(e) => setNewCustomerName(e.target.value)}
                    placeholder="e.g. STL Logistics"
                    className="border border-slate-200 rounded-lg px-3 py-2 text-sm w-44 focus:outline-none focus:ring-2 focus:ring-blue-500" />
                </div>
              )}
              {newCustomer === "__ALL__" ? (
                <button onClick={exportAllCustomers} disabled={allExporting || customers.length === 0}
                  className="flex items-center gap-2 bg-emerald-600 hover:bg-emerald-700 disabled:bg-emerald-300 text-white text-sm font-medium px-4 py-2 rounded-lg transition-colors">
                  {allExporting ? <RefreshCw className="w-4 h-4 animate-spin" /> : <Download className="w-4 h-4" />}
                  {allExporting ? "Exporting..." : "Export All"}
                </button>
              ) : (
                <button onClick={createInvoice} disabled={!newCustomer}
                  className="flex items-center gap-2 bg-blue-600 hover:bg-blue-700 disabled:bg-blue-300 text-white text-sm font-medium px-4 py-2 rounded-lg transition-colors">
                  <Receipt className="w-4 h-4" /> Create
                </button>
              )}
              <button onClick={() => { setShowNewForm(false); setAllExportMsg(""); setIsMultiSelect(false); setSelectedCustomers([]); }}
                className="text-sm text-slate-400 hover:text-slate-600 px-3 py-2">Cancel</button>
            </div>
          )}

          {/* ── Multi mode ── */}
          {isMultiSelect && (
            <div>
              <div className="flex items-center justify-between mb-2">
                <label className="text-xs text-slate-500 uppercase tracking-wide">Select Customers</label>
                <div className="flex items-center gap-2">
                  <button onClick={() => setSelectedCustomers(customers.map(c => c.code))}
                    className="text-xs text-blue-600 hover:text-blue-800">Select All</button>
                  <span className="text-slate-300">|</span>
                  <button onClick={() => setSelectedCustomers([])}
                    className="text-xs text-slate-400 hover:text-slate-600">Clear</button>
                </div>
              </div>
              <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-4 gap-1.5 max-h-48 overflow-y-auto border border-slate-200 rounded-xl p-3 mb-4">
                {customers.map((c) => {
                  const checked = selectedCustomers.includes(c.code);
                  return (
                    <label key={c.code}
                      className={`flex items-center gap-2 px-3 py-2 rounded-lg cursor-pointer transition-colors text-sm ${
                        checked ? "bg-blue-50 border border-blue-200" : "hover:bg-slate-50 border border-transparent"
                      }`}>
                      <input type="checkbox" checked={checked}
                        onChange={(e) => setSelectedCustomers(prev =>
                          e.target.checked ? [...prev, c.code] : prev.filter(x => x !== c.code)
                        )}
                        className="accent-blue-600" />
                      <div className="min-w-0">
                        <p className="font-medium text-slate-800 truncate">{c.code}</p>
                        {c.name && <p className="text-[10px] text-slate-400 truncate">{c.name}</p>}
                      </div>
                    </label>
                  );
                })}
              </div>
              <div className="flex items-center gap-3">
                <button onClick={createMultiInvoice} disabled={selectedCustomers.length < 2}
                  className="flex items-center gap-2 bg-blue-600 hover:bg-blue-700 disabled:bg-blue-300 text-white text-sm font-medium px-4 py-2 rounded-lg transition-colors">
                  <Receipt className="w-4 h-4" />
                  Create Combined ({selectedCustomers.length} customers)
                </button>
                <button onClick={() => { setShowNewForm(false); setIsMultiSelect(false); setSelectedCustomers([]); }}
                  className="text-sm text-slate-400 hover:text-slate-600 px-3 py-2">Cancel</button>
              </div>
            </div>
          )}

          {/* All-customers export progress/result */}
          {allExportMsg && (
            <div className={`mt-3 flex items-center gap-2 rounded-lg px-4 py-2.5 text-sm border ${
              allExportMsg.startsWith("✓") ? "bg-green-50 border-green-200 text-green-800"
              : allExportMsg.startsWith("Export failed") ? "bg-red-50 border-red-200 text-red-700"
              : "bg-blue-50 border-blue-200 text-blue-700"
            }`}>
              {allExporting && <RefreshCw className="w-3.5 h-3.5 animate-spin flex-shrink-0" />}
              {allExportMsg}
            </div>
          )}
        </div>
      )}

      {/* Invoice list */}
      {listLoading ? (
        <div className="space-y-2">
          {[...Array(3)].map((_, i) => (
            <div key={i} className="bg-white rounded-xl border border-slate-100 h-16 animate-pulse" />
          ))}
        </div>
      ) : invoices.length === 0 ? (
        <div className="text-center py-24 text-slate-400">
          <Receipt className="w-10 h-10 mx-auto mb-3 opacity-30" />
          <p className="font-medium">No invoices yet</p>
          <p className="text-xs mt-1">Click "New Invoice" to create your first one</p>
        </div>
      ) : (
        <div className="bg-white rounded-xl border border-slate-100 shadow-sm overflow-hidden">
          <table className="w-full text-sm">
            <thead>
              <tr className="bg-slate-50 border-b border-slate-200">
                <th className="px-5 py-3 text-left text-xs font-semibold text-slate-500 uppercase tracking-wide">Customer</th>
                <th className="px-5 py-3 text-left text-xs font-semibold text-slate-500 uppercase tracking-wide">Period</th>
                <th className="px-5 py-3 text-right text-xs font-semibold text-slate-500 uppercase tracking-wide">Total</th>
                <th className="px-5 py-3 text-center text-xs font-semibold text-slate-500 uppercase tracking-wide">Status</th>
                <th className="px-5 py-3 text-right text-xs font-semibold text-slate-500 uppercase tracking-wide">Updated</th>
                <th className="px-5 py-3"></th>
              </tr>
            </thead>
            <tbody>
              {invoiceListItems.map((item) => {
                if (item.type === "single") {
                  const inv = item.invoice;
                  return (
                    <tr key={inv.id} onClick={() => openInvoice(inv)}
                      className="border-b border-slate-100 last:border-0 hover:bg-blue-50 cursor-pointer transition-colors">
                      <td className="px-5 py-3.5">
                        <p className="font-medium text-slate-900">{inv.customerName || inv.customer}</p>
                        <p className="text-xs text-slate-400 font-mono">{inv.customer}</p>
                      </td>
                      <td className="px-5 py-3.5 text-slate-700">{periodLabel(inv.period)}</td>
                      <td className="px-5 py-3.5 text-right font-bold text-slate-900 tabular-nums">{formatUSD(inv.total)}</td>
                      <td className="px-5 py-3.5 text-center">
                        <span className={`text-xs font-semibold px-2.5 py-1 rounded-full ${inv.status === "final" ? "bg-green-100 text-green-700" : "bg-amber-100 text-amber-700"}`}>
                          {inv.status === "final" ? "Final" : "Draft"}
                        </span>
                      </td>
                      <td className="px-5 py-3.5 text-right text-slate-400 text-xs">
                        {new Date(inv.updatedAt).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" })}
                      </td>
                      <td className="px-5 py-3.5 text-right" onClick={(e) => e.stopPropagation()}>
                        <div className="flex items-center justify-end gap-1">
                          <button onClick={() => setExportPreview({ mode: "single", invoice: inv })}
                            className="p-1.5 text-slate-400 hover:text-blue-600 hover:bg-blue-50 rounded-lg transition-colors" title="Export Excel">
                            <Download className="w-3.5 h-3.5" />
                          </button>
                          <button onClick={() => deleteInvoice(inv.id)}
                            className="p-1.5 text-slate-400 hover:text-red-600 hover:bg-red-50 rounded-lg transition-colors" title="Delete">
                            <Trash2 className="w-3.5 h-3.5" />
                          </button>
                        </div>
                      </td>
                    </tr>
                  );
                }

                // ── Group row ──
                const { groupId, invoices: ginvs } = item;
                const isExpanded = expandedGroups.has(groupId);
                const groupTotal = ginvs.reduce((s, inv) => s + inv.total, 0);
                const groupStatus = ginvs.every(inv => inv.status === "final") ? "final" : "draft";
                const groupPeriod = ginvs[0].period;
                const groupUpdated = ginvs.reduce((latest, inv) =>
                  inv.updatedAt > latest ? inv.updatedAt : latest, ginvs[0].updatedAt);

                return (
                  <React.Fragment key={groupId}>
                    {/* Group header row */}
                    <tr onClick={() => openGroupInvoice(ginvs)}
                      className="border-b border-slate-100 hover:bg-blue-50 cursor-pointer transition-colors bg-blue-50/30">
                      <td className="px-5 py-3.5">
                        <div className="flex items-center gap-2">
                          <button
                            onClick={(e) => {
                              e.stopPropagation();
                              setExpandedGroups(prev => {
                                const next = new Set(prev);
                                if (next.has(groupId)) next.delete(groupId); else next.add(groupId);
                                return next;
                              });
                            }}
                            className="text-slate-400 hover:text-slate-700 flex-shrink-0"
                          >
                            {isExpanded ? <ChevronUp className="w-3.5 h-3.5" /> : <ChevronDown className="w-3.5 h-3.5" />}
                          </button>
                          <div>
                            <div className="flex items-center gap-2">
                              <span className="text-xs font-semibold bg-blue-100 text-blue-700 px-2 py-0.5 rounded-full">Combined</span>
                              <p className="font-medium text-slate-900 text-sm">
                                {ginvs.map(inv => inv.customerName || inv.customer).join(", ")}
                              </p>
                            </div>
                            <p className="text-xs text-slate-400 mt-0.5">{ginvs.length} customers</p>
                          </div>
                        </div>
                      </td>
                      <td className="px-5 py-3.5 text-slate-700">{periodLabel(groupPeriod)}</td>
                      <td className="px-5 py-3.5 text-right font-bold text-slate-900 tabular-nums">{formatUSD(groupTotal)}</td>
                      <td className="px-5 py-3.5 text-center">
                        <span className={`text-xs font-semibold px-2.5 py-1 rounded-full ${groupStatus === "final" ? "bg-green-100 text-green-700" : "bg-amber-100 text-amber-700"}`}>
                          {groupStatus === "final" ? "Final" : "Draft"}
                        </span>
                      </td>
                      <td className="px-5 py-3.5 text-right text-slate-400 text-xs">
                        {new Date(groupUpdated).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" })}
                      </td>
                      <td className="px-5 py-3.5 text-right" onClick={(e) => e.stopPropagation()}>
                        <div className="flex items-center justify-end gap-1">
                          <button onClick={() => setExportPreview({ mode: "list", invoices: ginvs, period: groupPeriod })}
                            className="p-1.5 text-slate-400 hover:text-blue-600 hover:bg-blue-50 rounded-lg transition-colors" title="Export Combined Excel">
                            <Download className="w-3.5 h-3.5" />
                          </button>
                          <button onClick={() => deleteGroup(ginvs)}
                            className="p-1.5 text-slate-400 hover:text-red-600 hover:bg-red-50 rounded-lg transition-colors" title="Delete Group">
                            <Trash2 className="w-3.5 h-3.5" />
                          </button>
                        </div>
                      </td>
                    </tr>

                    {/* Expanded: individual rows */}
                    {isExpanded && ginvs.map((inv) => (
                      <tr key={inv.id} onClick={() => openGroupInvoice(ginvs)}
                        className="border-b border-slate-50 last:border-0 hover:bg-blue-50/60 cursor-pointer transition-colors bg-slate-50/60">
                        <td className="pl-14 pr-5 py-2.5">
                          <p className="text-sm text-slate-700 font-medium">{inv.customerName || inv.customer}</p>
                          <p className="text-xs text-slate-400 font-mono">{inv.customer}</p>
                        </td>
                        <td className="px-5 py-2.5 text-slate-500 text-xs">{periodLabel(inv.period)}</td>
                        <td className="px-5 py-2.5 text-right text-slate-700 font-semibold tabular-nums text-xs">{formatUSD(inv.total)}</td>
                        <td className="px-5 py-2.5 text-center">
                          <span className={`text-[10px] font-semibold px-2 py-0.5 rounded-full ${inv.status === "final" ? "bg-green-100 text-green-700" : "bg-amber-100 text-amber-700"}`}>
                            {inv.status === "final" ? "Final" : "Draft"}
                          </span>
                        </td>
                        <td className="px-5 py-2.5 text-right text-slate-400 text-xs">
                          {new Date(inv.updatedAt).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" })}
                        </td>
                        <td className="px-5 py-2.5 text-right" onClick={(e) => e.stopPropagation()}>
                          <button onClick={() => setExportPreview({ mode: "single", invoice: inv })}
                            className="p-1.5 text-slate-400 hover:text-blue-600 hover:bg-blue-50 rounded-lg transition-colors" title="Export Excel">
                            <Download className="w-3.5 h-3.5" />
                          </button>
                        </td>
                      </tr>
                    ))}
                  </React.Fragment>
                );
              })}
            </tbody>
          </table>
        </div>
      )}

    </div>
  );
}
