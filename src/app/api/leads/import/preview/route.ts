// RBAC: user (authenticated)
import { NextRequest, NextResponse } from "next/server";
import { createServerSupabase } from "@/lib/supabase-server";
import { normalizeLeadgenId } from "@/lib/meta-crm-events";

// ─── Column mapping ───
// Excel header text → snake_case field name
const COLUMN_MAP: Record<string, string> = {
  "id": "row_id",
  "company name": "company_name",
  "client name": "customer_name",
  "customer name": "customer_name",
  "contact number": "phone",
  "phone": "phone",
  "phone number": "phone",
  "mobile": "phone",
  "ledes from": "source",
  "leads from": "source",
  "lead source": "source",
  "source": "source",
  "emirate / location": "location",
  "emirate/location": "location",
  "emirate": "location",
  "location": "location",
  "client quality": "quality",
  "country/region": "country",
  "date of first contact": "first_contact",
  "project type": "project_type",
  "system": "system",
  "quotation value": "quotation_value",
  "opportunity level": "opportunity",
  "status": "raw_status",
  "notes": "notes",
  "meta lead id": "leadgen_id",
  "leadgen id": "leadgen_id",
  "leadgen_id": "leadgen_id",
};

// ─── Value mapping ───
function mapSource(raw: string): string {
  const s = raw.toLowerCase().trim();
  if (["instagram", "instgram", "ins", "meta_ads", "meta ads", "meta"].includes(s)) return "ins";
  if (["facebook", "fb"].includes(s)) return "fb";
  if (["show room", "show_room", "showroom"].includes(s)) return "show_room";
  if (["exhibition", "expo", "trade show", "big5", "big 5", "展会"].includes(s)) return "exhibition";
  if (["whatsapp", "website", "offline", "referral", "other", "unknown"].includes(s)) return s;
  return "unknown";
}

function mapQuality(raw: string): { quality: string; warning?: string } {
  const s = raw.trim();
  if (!s) return { quality: "pending" };
  const num = parseFloat(s);
  if (isNaN(num)) return { quality: "pending", warning: `Unparseable Client Quality: "${s}"` };
  if (num >= 0 && num <= 0.2) return { quality: "poor" };
  if (num >= 0.4 && num <= 0.6) return { quality: "normal" };
  if (num >= 0.7 && num <= 0.9) return { quality: "good" };
  return { quality: "pending", warning: `Client Quality ${num} outside known bands` };
}

function mapStatus(raw: string): { status: string; warning?: string } {
  const s = raw.toLowerCase().trim();
  if (!s) return { status: "pending" };
  if (s.includes("poor") || s === "poor leads") return { status: "poor" };
  if (s.includes("good")) return { status: "good" };
  if (s.includes("fake")) return { status: "fake" };
  if (s.includes("reject")) return { status: "rejected" };
  if (s.includes("discuss")) return { status: "discussion" };
  if (s.includes("design")) return { status: "design" };
  if (s.includes("wait")) return { status: "waiting" };
  if (s.includes("aprov")) return { status: "approval" };
  return { status: "pending", warning: `Unknown Status: "${raw}"` };
}

function parseQuotation(raw: string): number | null {
  if (!raw) return null;
  const clean = raw.replace(/[^0-9.,]/g, "").replace(/,/g, "");
  const num = parseFloat(clean);
  return isNaN(num) || num <= 0 ? null : num;
}

interface PreviewRow {
  row_number: number;
  customer_name: string | null;
  phone: string | null;
  source: string | null;
  quality: string | null;
  location: string | null;
  project_type: string | null;
  quotation_value: number | null;
  notes: string | null;
}

interface NormalizedRow {
  row_number: number;
  customer_name: string;
  phone: string | null;
  source: string;
  quality: string;
  lead_status: string;
  stage: string;
  emirate: string | null;
  property_type: string | null;
  country: string | null;
  first_contact_date: string | null;
  quotation_value: number | null;
  notes: string | null;
  raw_import_data: {
    row_number: number;
    raw_source: string;
    raw_country: string;
    raw_first_contact_date: string;
    raw_quality: string;
    raw_note: string;
    raw_status: string;
    raw_system: string;
    raw_quotation: string;
    raw_opportunity: string;
    raw_leadgen_id?: string;
  };
  // Internal markers
  _warnings: string[];
}

// ─── POST /api/leads/import/preview ───
export async function POST(request: NextRequest) {
  try {
    const bearerToken = request.headers.get("authorization")?.replace("Bearer ", "") ?? undefined;
    const cookieHeader = request.headers.get("cookie") ?? "";
    const supabase = await createServerSupabase(bearerToken, cookieHeader);
    const { data: { user }, error: authErr } = await supabase.auth.getUser();
    if (authErr || !user) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const { data: profile } = await supabase
      .from("profiles")
      .select("role")
      .eq("id", user.id)
      .single();
    if (!profile?.role || !["admin", "boss"].includes(profile.role)) {
      return NextResponse.json({ error: "Forbidden" }, { status: 403 });
    }

    const body = await request.json();
    const rawRows: Record<string, any>[] = body.rows || [];

    if (!Array.isArray(rawRows) || rawRows.length === 0) {
      return NextResponse.json({ error: "No rows provided" }, { status: 400 });
    }

    const previews: PreviewRow[] = [];
    const warnings: string[] = [];
    let sourceMissingRows = 0; // S42 (F22)
    const allRows: NormalizedRow[] = [];

    for (let i = 0; i < rawRows.length; i++) {
      const raw = rawRows[i];
      const rowNum = i + 1;

      // Normalize keys to lowercase
      const norm: Record<string, string> = {};
      for (const [k, v] of Object.entries(raw)) {
        const key = k.trim();
        const mapped = COLUMN_MAP[key.toLowerCase()] || key.toLowerCase().replace(/\s+/g, "_");
        if (mapped === "leadgen_id") {
          // Validate the original cell before String can hide numeric precision loss.
          // Spreadsheet numeric cells only preserve 15 significant digits.
          const numericPrecisionLost = typeof v === "number"
            && (!Number.isSafeInteger(v) || String(v).length > 15);
          const id = numericPrecisionLost ? null : normalizeLeadgenId(v);
          norm[mapped] = id || "";
          if (v != null && String(v).trim() !== "" && !id) {
            // Metadata is optional: warn visibly without blocking the customer row.
            warnings.push(`Row ${rowNum}: Meta Lead ID omitted. Use the original ID stored as text; numeric cells with 16+ digits can lose precision.`);
          }
        } else {
          norm[mapped] = v == null ? "" : String(v).trim();
        }
      }

      const rowWarnings: string[] = [];

      // Skip fully empty rows
      const nonEmpty = Object.values(norm).filter((v) => v !== "");
      if (nonEmpty.length === 0) continue;

      // Map source. S42 (F22): a lead with no source cannot be attributed, so the row is not importable.
      const source = mapSource(norm.source || "");
      const sourceMissing = (norm.source || "").trim() === "";
      if (sourceMissing) {
        rowWarnings.push(`Row ${rowNum}: Source is required ("Leads from" column is empty)`);
        sourceMissingRows += 1;
      }
      if ((norm.source || "").toLowerCase().trim() === "instgram") {
        rowWarnings.push(`Row ${rowNum}: "instgram" → mapped to "ins"`);
      }

      // Map quality
      const { quality, warning: qWarn } = mapQuality(norm.quality || "");
      if (qWarn) rowWarnings.push(`Row ${rowNum}: ${qWarn}`);

      // Map status
      const { status: leadStatus, warning: sWarn } = mapStatus(norm.raw_status || "");
      if (sWarn) rowWarnings.push(`Row ${rowNum}: ${sWarn}`);

      // Parse quotation
      const quotationValue = parseQuotation(norm.quotation_value || "");

      // Parse date
      let firstContact: string | null = null;
      if (norm.first_contact) {
        const d = new Date(norm.first_contact);
        if (!isNaN(d.getTime())) {
          firstContact = d.toISOString().split("T")[0];
        } else {
          rowWarnings.push(`Row ${rowNum}: Unparseable date "${norm.first_contact}"`);
        }
      }

      const customerName = norm.customer_name || norm.company_name || `Row ${rowNum}`;
      const phone = norm.phone || null;
      const location = norm.location || null;
      const projectType = norm.project_type || null;
      const notes = norm.notes || null;

      previews.push({
        row_number: rowNum,
        customer_name: customerName,
        phone,
        source,
        quality,
        location,
        project_type: projectType,
        quotation_value: quotationValue,
        notes: notes ? notes.substring(0, 200) : null,
      });

      warnings.push(...rowWarnings);

      const normalized: NormalizedRow = {
        row_number: rowNum,
        customer_name: customerName,
        phone,
        source,
        quality,
        lead_status: leadStatus,
        stage: "new",
        emirate: location,
        property_type: projectType,
        country: norm.country || null,
        first_contact_date: firstContact,
        quotation_value: quotationValue,
        notes,
        raw_import_data: {
          row_number: rowNum,
          raw_source: norm.source || "",
          raw_country: norm.country || "",
          raw_first_contact_date: firstContact || "",
          raw_quality: norm.quality || "",
          raw_note: notes || "",
          raw_status: norm.raw_status || "",
          raw_system: norm.system || "",
          raw_quotation: norm.quotation_value || "",
          raw_opportunity: norm.opportunity || "",
          // Only present when supplied, so existing workbooks keep their import fingerprint.
          ...(norm.leadgen_id ? { raw_leadgen_id: norm.leadgen_id } : {}),
        },
        _warnings: rowWarnings,
      };
      // S42 (F22): rows without a source never reach the confirm step.
      if (!sourceMissing) allRows.push(normalized);
    }

    const skipped = allRows.filter((r) => r._warnings.length > 0).length + sourceMissingRows;
    const importable = allRows.length - allRows.filter((r) => r._warnings.length > 0).length;

    return NextResponse.json({
      total_rows: rawRows.length,
      importable,
      skipped,
      source_missing: sourceMissingRows,
      warnings,
      preview: previews,
      all_rows: allRows,
    });
  } catch (err: any) {
    console.error("[Import Preview] Error:", err);
    return NextResponse.json(
      { error: err.message || "Preview failed" },
      { status: 500 }
    );
  }
}
