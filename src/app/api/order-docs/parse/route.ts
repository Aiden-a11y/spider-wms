/**
 * GET /api/order-docs/parse?orderCode=S2026120900000322
 *
 * 1. Fetches document list from WMS /api/shipping/documents/{orderCode}/
 * 2. Downloads each PDF using the WMS bearer token
 * 3. Parses PDF: page count, text, detects order type (FBA/TikTok/Ulta/etc.)
 * 4. Returns structured picking info
 *
 * Auth: requires WMS Bearer token in Authorization header
 */
import { NextRequest, NextResponse } from "next/server";
import { getDocumentProxy, extractText } from "unpdf";

export const runtime = "nodejs";

const WMS_BASE = "https://us-wms-api.stload.com";
const WMS_API  = `${WMS_BASE}/api`;

type WmsDoc = {
  docId: number;
  shippingOrderCode: string;
  fileName: string;
  filePath: string;
  fileType: string;
  fileSize: number;
  uploadSource: string;
  remark: string;
  createdBy: string;
  createdAt: string;
};

type ParsedDoc = {
  docId: number;
  fileName: string;
  fileType: string;
  fileSize: number;
  pageCount: number | null;
  text: string | null;
  createdBy: string;
  createdAt: string;
  error?: string;
};

/** Detect order type from ORDER NO (first field in PDF or from orderNo param) */
function detectOrderType(orderNo: string): string {
  const n = (orderNo ?? "").toUpperCase();
  if (n.startsWith("FBA"))                              return "FBA";
  if (n.includes("TIKTOK") || n.includes("TT"))        return "TikTok";
  if (n.includes("ULTA"))                               return "Ulta";
  if (n.includes("WALMART") || n.includes("WMT"))      return "Walmart";
  if (n.includes("TARGET"))                             return "Target";
  if (n.includes("SHEIN"))                              return "Shein";
  return "Unknown";
}

/** Detect order type from PDF text content (fallback) */
function detectOrderTypeFromText(text: string): string {
  const t = text.toUpperCase();
  if (t.includes("AMAZON") || t.includes("FBA"))       return "FBA";
  if (t.includes("TIKTOK"))                             return "TikTok";
  if (t.includes("ULTA"))                               return "Ulta";
  if (t.includes("WALMART"))                            return "Walmart";
  if (t.includes("TARGET"))                             return "Target";
  if (t.includes("SHEIN"))                              return "Shein";
  return "Unknown";
}

export async function GET(req: NextRequest) {
  const { searchParams } = req.nextUrl;
  const orderCode = searchParams.get("orderCode");
  const orderNo   = searchParams.get("orderNo") ?? "";   // e.g. "FBA1B0GLIT2H" for type detection

  if (!orderCode) {
    return NextResponse.json({ error: "orderCode is required" }, { status: 400 });
  }

  const auth = req.headers.get("authorization");
  if (!auth) {
    return NextResponse.json({ error: "Authorization header required" }, { status: 401 });
  }

  const wmsHeaders = { Authorization: auth, "Content-Type": "application/json" };

  // 1. Fetch document list
  const docsRes = await fetch(`${WMS_API}/shipping/documents/${orderCode}/`, {
    headers: wmsHeaders,
  }).catch(e => { throw new Error(`WMS docs fetch failed: ${e.message}`); });

  if (!docsRes.ok) {
    return NextResponse.json({ error: `WMS returned ${docsRes.status}` }, { status: 502 });
  }

  const docsJson = await docsRes.json();
  const docs: WmsDoc[] = Array.isArray(docsJson?.data) ? docsJson.data : [];

  if (docs.length === 0) {
    return NextResponse.json({ orderCode, orderNo, orderType: detectOrderType(orderNo), documents: [] });
  }

  // 2. Parse each PDF
  const parsed: ParsedDoc[] = await Promise.all(
    docs.map(async (doc): Promise<ParsedDoc> => {
      const base: ParsedDoc = {
        docId:     doc.docId,
        fileName:  doc.fileName,
        fileType:  doc.fileType,
        fileSize:  doc.fileSize,
        pageCount: null,
        text:      null,
        createdBy: doc.createdBy,
        createdAt: doc.createdAt,
      };

      if (doc.fileType?.toLowerCase() !== "pdf") return base; // skip non-PDF

      try {
        const fileUrl = doc.filePath.startsWith("http")
          ? doc.filePath
          : `${WMS_BASE}${doc.filePath}`;

        const fileRes = await fetch(fileUrl, { headers: wmsHeaders });
        if (!fileRes.ok) {
          return { ...base, error: `Download failed: HTTP ${fileRes.status} (URL: ${fileUrl})` };
        }

        const arrayBuf  = await fileRes.arrayBuffer();
        const uint8     = new Uint8Array(arrayBuf);
        const pdf       = await getDocumentProxy(uint8);
        const { text }  = await extractText(pdf, { mergePages: true });
        const pageCount = pdf.numPages;

        return {
          ...base,
          pageCount,
          text: (Array.isArray(text) ? text.join(" ") : text).slice(0, 8000),
        };
      } catch (e) {
        return { ...base, error: String((e as Error).message ?? e) };
      }
    })
  );

  // 3. Detect order type (orderNo param first, then PDF content)
  let orderType = detectOrderType(orderNo);
  if (orderType === "Unknown") {
    const allText = parsed.map(d => d.text ?? "").join(" ");
    orderType = detectOrderTypeFromText(allText);
  }

  return NextResponse.json({ orderCode, orderNo, orderType, documents: parsed });
}
