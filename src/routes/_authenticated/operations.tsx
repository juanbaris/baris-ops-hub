import { createFileRoute, Link } from "@tanstack/react-router";
import { ExportButton } from "@/components/export-button";
import { ImportModal, type ImportMode } from "@/components/import-modal";
import { downloadExcel, type Sheet } from "@/lib/excel-report";
import type { ParsedRow } from "@/lib/excel-import";
import React, { useEffect, useMemo, useRef, useState } from "react";
import { toast } from "sonner";
import { PageHeader } from "@/components/app-shell";
import { supabase } from "@/integrations/supabase/client";
import type { Database } from "@/integrations/supabase/types";
import { useSalesForecast } from "@/hooks/use-sales-forecast";
import { useInvoicedActuals } from "@/hooks/use-invoiced-actuals";
import { calcForecast, skuForecastByMonthKey, forecastFromState, committedForecastFromState, productionRequirements, DEFAULT_VEL_CHAINS, NEW_RETAILERS, FORECAST_MONTHS, skuForecast as skuForecastFormula, DEFAULT_MIX_PCT, type Scenario as SalesScenario, type ForecastRow } from "@/lib/sales-forecast";
import { buildLotMap, resolveCogs, type LotCard } from "@/lib/fp-shared";
import { EXTENDED_SKUS, fetchSalesAccounts, fetchPromoCalendar, aggregatePromoCalendar, dbSkuByMonthFromAgg, mergeForecastWithDb, shiftPromoOneMonthEarlier, type SalesAccount, type PromoCalendarRow } from "@/lib/sales-database";

// Map full new-SKU names (from sales-forecast.ts DEFAULT_NEW_SKUS) → short codes used everywhere
const NEW_SKU_NAME_TO_CODE: Record<string, string> = {
  "Strawberry & White": "DS", "Strawberry vainilla": "DS", "Strawberry Vainilla": "DS",
  "Strawberry Caramel": "CS", "Strawberry caramel": "CS",
};

type FPRow = Database["public"]["Tables"]["fp_movements"]["Row"];
type IPRow = Database["public"]["Tables"]["ip_movements"]["Row"];
type SKU = Database["public"]["Enums"]["sku"];
type Warehouse = Database["public"]["Enums"]["warehouse"];
type FPConcept = Database["public"]["Enums"]["fp_concept"];
type IPConcept = Database["public"]["Enums"]["ip_concept"];
type Facility = Database["public"]["Enums"]["facility"];
type MoveType = Database["public"]["Enums"]["movement_type"];

// New flavors confirmed for launch — short codes match Sales → By SKU tab (DS, CS).
// Default to 0 everywhere until real data (item numbers, BOM, movements) is entered.
const NEW_FIXED_SKUS = ["DS","VS","CS"] as const;
const SKUS = ["XD","PW","HM","WM","WD","Matcha", ...NEW_FIXED_SKUS] as unknown as SKU[];
const SKU_ITEMS: Record<string, string> = {
  XD:"88021", PW:"77670", HM:"77671", WM:"93562", WD:"23141", Matcha:"77672",
  DS:"TBD", VS:"TBD", CS:"TBD",
};
const WAREHOUSES: Warehouse[] = ["Lineage Newark","Lineage Linden","Cold Chain","Empire","Heinlein","OOE"];
const FP_CONCEPTS: FPConcept[] = ["Production","Sale","Sample","Damage","Transfer","Free"];
const IP_CONCEPTS: IPConcept[] = ["Procurement","Consumption","Damage","Transfer","Inv Adjustment","Inventory","Work in Progress","Pistachio Production"];
const FACILITIES: Facility[] = ["Heinlein","Empire","OOE"];
const FULL_TRUCK = 6630;
const LOT_BASELINE_DATE = "2000-01-01"; // Lot Master fixed as of this date; later FP movements adjust each lot

type BaselineRow = {
  id: string;
  baseline_date: string;
  sku: string;
  warehouse: string;
  lot_number: string | null;
  cases: number;
  cases_available: number | null;
  expiry_date: string | null;
  cogs_per_case: number | null;
  pallet_id: string | null;
  notes: string | null;
  created_at: string;
};

/** PO statuses that count as committed (not yet shipped). */
const COMMITTED_STATUSES = ["Open", "Accepted", "Sent to 3PL", "Shipment"];

/** Calculate stock from baseline + movements after baseline date */
function calcStockFromBaseline(
  baseline: BaselineRow[],
  movements: FPRow[],
): { bySku: Record<string, number>; bySkuWh: Record<string, { sku: SKU; warehouse: Warehouse; cases: number }> } {
  const bySku: Record<string, number> = {};
  const bySkuWh: Record<string, { sku: SKU; warehouse: Warehouse; cases: number }> = {};

  // If no baseline, fall back to summing all movements (legacy behavior)
  if (baseline.length === 0) {
    for (const r of movements) {
      const delta = r.type === "In" ? Number(r.cases) : -Number(r.cases);
      bySku[r.sku] = (bySku[r.sku] ?? 0) + delta;
      const k = `${r.sku}|${r.warehouse}`;
      if (!bySkuWh[k]) bySkuWh[k] = { sku: r.sku as SKU, warehouse: r.warehouse as Warehouse, cases: 0 };
      bySkuWh[k].cases += delta;
    }
    return { bySku, bySkuWh };
  }

  // Find the latest baseline date
  const baselineDate = baseline.reduce((max, b) => b.baseline_date > max ? b.baseline_date : max, "");

  // Seed from baseline
  for (const b of baseline) {
    if (b.baseline_date !== baselineDate) continue; // only use latest baseline
    bySku[b.sku] = (bySku[b.sku] ?? 0) + b.cases;
    const wh = b.warehouse as Warehouse;
    const k = `${b.sku}|${wh}`;
    if (!bySkuWh[k]) bySkuWh[k] = { sku: b.sku as SKU, warehouse: wh, cases: 0 };
    bySkuWh[k].cases += b.cases;
  }

  // Add only movements AFTER the baseline date
  for (const r of movements) {
    if (r.movement_date <= baselineDate) continue;
    const delta = r.type === "In" ? Number(r.cases) : -Number(r.cases);
    bySku[r.sku] = (bySku[r.sku] ?? 0) + delta;
    const k = `${r.sku}|${r.warehouse}`;
    if (!bySkuWh[k]) bySkuWh[k] = { sku: r.sku as SKU, warehouse: r.warehouse as Warehouse, cases: 0 };
    bySkuWh[k].cases += delta;
  }

  return { bySku, bySkuWh };
}

import { FPSummaryTab } from "@/components/fp/fp-summary-tab";
import { LotMasterTab } from "@/components/fp/lot-master-tab";

type OpsTab = "stock" | "fp" | "ip" | "production" | "procurement" | "summary" | "lots" | "ipsummary";

function ymd(d = new Date()) { return d.toISOString().slice(0,10); }
// ─── FP Stock Tab ─────────────────────────────────────────────────────────────
// customer_orders has no columns yet for the new flavors — point at a column that doesn't exist so
// any lookup safely resolves to 0 (Committed/Order-qty for them) until Fulfillment adds real support.
const SKU_KEYS: Record<string, string> = {
  XD:"xd_cases", PW:"pw_cases", HM:"hm_cases", WM:"wm_cases", WD:"wd_cases", Matcha:"matcha_cases",
  DS:"__unsupported_sku_col__", VS:"__unsupported_sku_col__", CS:"__unsupported_sku_col__",
};
/** Fallback used only until the shared sales forecast is available. */
const FORECAST_FALLBACK: Record<string, number> = {
  XD:1161, PW:967, HM:696, WM:464, WD:310, Matcha:271,
  DS:0, VS:0, CS:0,
};

function stockStatus(available: number, woh: number) {
  if (available <= 0) return "OOS";
  if (woh < 2) return "CRITICAL";
  if (woh < 4) return "LOW";
  return "OK";
}
const STATUS_PILL: Record<string, string> = {
  OOS: "bg-red-600 text-white",
  CRITICAL: "bg-red-100 text-red-700",
  LOW: "bg-orange-100 text-orange-700",
  OK: "bg-emerald-100 text-emerald-700",
};

export function FPStockTab({ movements, orders, loading, baseline, lotMap }: { movements: FPRow[]; orders: any[]; loading: boolean; baseline: BaselineRow[]; lotMap: Record<string, LotCard> }) {
  const { bySkuMonthKey } = useSalesForecast();

  // Stock computed purely from FP movements (same source of truth as Lot Master tab)
  const { bySku, whRows, cogsBySku, valBySku } = useMemo(() => {
    const casesSku: Record<string, number> = {};
    const casesWh: Record<string, number> = {};
    const valWh: Record<string, number> = {};
    const valSku: Record<string, number> = {};
    for (const m of (movements ?? [])) {
      const delta = m.type === "In" ? Number(m.cases) : -Number(m.cases);
      const cogs = Number(m.cogs_per_case) || 0;
      casesSku[m.sku] = (casesSku[m.sku] ?? 0) + delta;
      const k = `${m.sku}|${m.warehouse}`;
      casesWh[k] = (casesWh[k] ?? 0) + delta;
      valSku[m.sku] = (valSku[m.sku] ?? 0) + delta * cogs * 8;
      valWh[k] = (valWh[k] ?? 0) + delta * cogs * 8;
    }
    const bySku: Record<string, number> = {};
    const cogsBySku: Record<string, number> = {};
    for (const sku of SKUS) {
      const c = casesSku[sku] ?? 0;
      bySku[sku] = Math.max(0, Math.round(c));
      cogsBySku[sku] = c > 0 ? (valSku[sku] ?? 0) / c : 0;
    }
    const whRows = Object.entries(casesWh).map(([k, c]) => {
      const [sku, warehouse] = k.split("|");
      return { sku, warehouse, cases: Math.max(0, c), value: Math.max(0, valWh[k] ?? 0) };
    });
    const valBySku: Record<string, number> = {};
    for (const sku of SKUS) valBySku[sku] = Math.max(0, valSku[sku] ?? 0);
    return { bySku, whRows, cogsBySku, valBySku };
  }, [movements]);

  const forecastNextMonth = useMemo(() => {
    const d = new Date(); d.setDate(1); d.setMonth(d.getMonth() + 1);
    const key = `${d.getFullYear()}-${d.getMonth() + 1}`;
    return Object.fromEntries(SKUS.map(sku => [sku, bySkuMonthKey[sku]?.[key] ?? FORECAST_FALLBACK[sku]])) as Record<SKU, number>;
  }, [bySkuMonthKey]);

  const baselineDate = LOT_BASELINE_DATE;

  const committed = useMemo(() => {
    const m: Record<string, number> = {};
    const open = (orders ?? []).filter(o => COMMITTED_STATUSES.includes(o.status));
    for (const sku of SKUS) m[sku] = open.reduce((s,o) => s + (Number(o[SKU_KEYS[sku]]) || 0), 0);
    return m;
  }, [orders]);

  return (
    <div className="space-y-5">
      {/* ── Total stock across ALL warehouses (as of today) ── */}
      <div className="rounded-2xl border border-border bg-card shadow-sm overflow-hidden">
        <div className="px-5 py-3 border-b border-border bg-muted/30">
          <p className="text-sm font-bold" style={{color:"#1C2340"}}>📊 Total stock — all warehouses</p>
          <p className="text-xs text-muted-foreground">Newark + Cold Chain + Linden · from Lot Master · as of {ymd()}</p>
        </div>
        <table className="w-full text-sm">
          <thead>
            <tr className="text-[11px] uppercase tracking-wide text-muted-foreground bg-muted/20 border-b border-border">
              <th className="px-4 py-2.5 text-left">SKU</th>
              <th className="px-4 py-2.5 text-left">Item #</th>
              <th className="px-4 py-2.5 text-right text-amber-700">Inv. $</th>
              <th className="px-4 py-2.5 text-right">Stock (cajas)</th>
              <th className="px-4 py-2.5 text-right">Committed</th>
              <th className="px-4 py-2.5 text-right">Available</th>
              <th className="px-4 py-2.5 text-right">Forecast</th>
              <th className="px-4 py-2.5 text-right">WoH</th>
              <th className="px-4 py-2.5 text-center">Status</th>
            </tr>
          </thead>
          <tbody>
            {loading ? (
              <tr><td colSpan={9} className="p-6 text-center text-muted-foreground">Loading…</td></tr>
            ) : SKUS.map(sku => {
              const cs = Math.round(bySku[sku] ?? 0);
              const v = valBySku[sku] ?? 0;
              const comm = Math.round(committed[sku] ?? 0);
              const available = cs - comm;
              const fc = forecastNextMonth[sku] ?? 0;
              const woh = fc > 0 ? (available / fc) * 4 : 0;
              const st = stockStatus(available, woh);
              return (
                <tr key={sku} className="border-t border-border/60 hover:bg-muted/20">
                  <td className="px-4 py-2 font-semibold" style={{color:"#1C2340"}}>{sku}</td>
                  <td className="px-4 py-2 font-mono text-xs text-muted-foreground">{SKU_ITEMS[sku]}</td>
                  <td className="px-4 py-2 text-right font-mono font-semibold" style={{color:"#A3224A"}}>{v?`$${Math.round(v).toLocaleString()}`:"—"}</td>
                  <td className="px-4 py-2 text-right font-mono font-semibold">{cs.toLocaleString()}</td>
                  <td className="px-4 py-2 text-right font-mono text-xs">{comm ? comm.toLocaleString() : "—"}</td>
                  <td className="px-4 py-2 text-right font-mono font-semibold">{available.toLocaleString()}</td>
                  <td className="px-4 py-2 text-right font-mono text-xs text-muted-foreground">{Math.round(fc).toLocaleString()}</td>
                  <td className="px-4 py-2 text-right font-mono text-xs">{woh.toFixed(1)}</td>
                  <td className="px-4 py-2 text-center">
                    <span className={`rounded-full px-2 py-0.5 text-[10px] font-bold ${STATUS_PILL[st]}`}>{st}</span>
                  </td>
                </tr>
              );
            })}
          </tbody>
          <tfoot>
            <tr style={{backgroundColor:"#1C2340",color:"#fff"}}>
              <td className="px-4 py-2 text-xs font-semibold" colSpan={2}>TOTAL</td>
              <td className="px-4 py-2 text-right font-mono font-bold text-emerald-400">${Math.round(SKUS.reduce((s,sku)=>s+(valBySku[sku]??0),0)).toLocaleString()}</td>
              <td className="px-4 py-2 text-right font-mono font-bold">{SKUS.reduce((s,sku)=>s+Math.round(bySku[sku]??0),0).toLocaleString()}</td>
              <td className="px-4 py-2 text-right font-mono text-slate-300">{SKUS.reduce((s,sku)=>s+Math.round(committed[sku]??0),0).toLocaleString()}</td>
              <td className="px-4 py-2 text-right font-mono font-bold">{SKUS.reduce((s,sku)=>s+(Math.round(bySku[sku]??0)-Math.round(committed[sku]??0)),0).toLocaleString()}</td>
              <td colSpan={3}/>
            </tr>
          </tfoot>
        </table>
      </div>

      <div className="grid grid-cols-3 md:grid-cols-6 gap-3">
        {SKUS.map(sku => {
          const qty = Math.round(bySku[sku] ?? 0);
          const comm = Math.round(committed[sku] ?? 0);
          const available = qty - comm;
          const fc = forecastNextMonth[sku] ?? 0;
          const woh = fc > 0 ? (available / fc) * 4 : 0;
          const st = stockStatus(available, woh);
          const isCrit = st === "CRITICAL" || st === "OOS";
          const isLow = st === "LOW";
          return (
            <div key={sku} className={`rounded-2xl border p-4 text-center shadow-sm ${isCrit ? "border-red-200 bg-red-50" : isLow ? "border-orange-200 bg-orange-50" : "border-border bg-card"}`}>
              <p className="text-[10px] uppercase tracking-wide font-semibold text-muted-foreground">{sku}</p>
              <p className="text-[10px] text-muted-foreground">{SKU_ITEMS[sku]}</p>
              <p className={`text-xl font-bold font-mono mt-1 ${isCrit ? "text-red-600" : isLow ? "text-orange-500" : ""}`} style={!isCrit && !isLow ? {color:"#1C2340"} : {}}>
                {available.toLocaleString()}
              </p>
              <p className="text-[10px] text-muted-foreground">available cases</p>
              <p className="text-[11px] font-mono font-semibold mt-0.5" style={{color:"#1C2340"}}>{woh.toFixed(1)} wks</p>
              <span className={`inline-block mt-1 rounded-full px-2 py-0.5 text-[9px] font-bold ${STATUS_PILL[st]}`}>{st}</span>
            </div>
          );
        })}
      </div>

      {(['Lineage Newark', 'Cold Chain', 'Lineage Linden', 'other'] as const).map(wh => {
        const isFixed = wh !== 'other';
        const KNOWN = ['Lineage Newark', 'Cold Chain', 'Lineage Linden'];
        const rows = isFixed
          ? SKUS.map(sku => {
              const r = whRows.find(x => x.sku === sku && x.warehouse === wh);
              return r ?? { sku, warehouse: wh, cases: 0, value: 0 };
            })
          : whRows.filter(s => !KNOWN.includes(s.warehouse) && s.cases > 0).sort((a, b) => a.sku.localeCompare(b.sku));
        if (rows.length === 0) return null;
        const whIcon = wh === 'Lineage Newark' ? '📦' : wh === 'Cold Chain' ? '❄️' : wh === 'Lineage Linden' ? '🏬' : '🏭';
        const whTitle = isFixed ? `${whIcon} ${wh}` : '🏭 Other Warehouses';
        return (
          <div key={wh} className="rounded-2xl border border-border bg-card shadow-sm overflow-hidden">
            <div className="px-5 py-3 border-b border-border bg-muted/30">
              <p className="text-sm font-semibold" style={{color:"#1C2340"}}>
                {whTitle}
              </p>
              <p className="text-xs text-muted-foreground">
                Newark + Cold Chain + Linden · from Lot Master · as of {ymd()}
              </p>
            </div>
            <table className="w-full text-sm">
              <thead>
                <tr className="text-[11px] uppercase tracking-wide text-muted-foreground bg-muted/20 border-b border-border">
                  <th className="px-4 py-2.5 text-left">SKU</th>
                  <th className="px-4 py-2.5 text-left">Item #</th>
                  {!isFixed && <th className="px-4 py-2.5 text-left">Warehouse</th>}
                  <th className="px-4 py-2.5 text-right">Stock (cajas)</th>
                  <th className="px-4 py-2.5 text-right">Potes</th>
                  <th className="px-4 py-2.5 text-right text-amber-700">Inv. $</th>
                </tr>
              </thead>
              <tbody>
                {loading ? (
                  <tr><td colSpan={isFixed ? 5 : 6} className="p-8 text-center text-muted-foreground">Loading…</td></tr>
                ) : rows.map(s => {
                  return (
                    <tr key={`${s.sku}|${s.warehouse}`} className="border-t border-border/60 hover:bg-muted/20">
                      <td className="px-4 py-2 font-semibold" style={{color:"#1C2340"}}>{s.sku}</td>
                      <td className="px-4 py-2 font-mono text-xs text-muted-foreground">{SKU_ITEMS[s.sku as SKU]}</td>
                      {!isFixed && <td className="px-4 py-2 text-xs text-muted-foreground">{s.warehouse}</td>}
                      <td className="px-4 py-2 text-right font-mono font-semibold">{Math.round(s.cases).toLocaleString()}</td>
                      <td className="px-4 py-2 text-right font-mono text-xs text-muted-foreground">{Math.round(s.cases * 8).toLocaleString()}</td>
                      <td className="px-4 py-2 text-right font-mono font-semibold" style={{color:"#A3224A"}}>
                        {s.value ? `$${Math.round(s.value).toLocaleString()}` : <span className="text-muted-foreground text-xs">—</span>}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
              <tfoot>
                <tr style={{backgroundColor:"#1C2340",color:"#fff"}}>
                  <td className="px-4 py-2 text-xs font-semibold" colSpan={isFixed ? 2 : 3}>
                    TOTAL ({rows.length} SKUs)
                  </td>
                  <td className="px-4 py-2 text-right font-mono font-semibold">
                    {rows.reduce((s,r)=>s+Math.round(r.cases),0).toLocaleString()}
                  </td>
                  <td className="px-4 py-2 text-right font-mono text-slate-300">
                    {rows.reduce((s,r)=>s+Math.round(r.cases)*8,0).toLocaleString()}
                  </td>
                  <td className="px-4 py-2 text-right font-mono font-semibold" style={{color:"#f87171"}}>
                    ${Math.round(rows.reduce((s,r)=>s+r.value,0)).toLocaleString()}
                  </td>
                </tr>
              </tfoot>
            </table>
          </div>
        );
      })}
    </div>
  );
}
// ─── FP Input Tab ─────────────────────────────────────────────────────────────
function FPInputTab({ movements, loading, onAdded, lotMap }: { movements: FPRow[]; loading: boolean; onAdded: () => void; lotMap: Record<string, LotCard> }) {
  const [form, setForm] = useState({
    movement_date: ymd(), type: "In" as MoveType, sku: "XD" as SKU,
    cases: "", warehouse: "Lineage Newark" as Warehouse,
    lot_number: "", moc: "", concept: "Production" as FPConcept,
    cogs_per_case: "", expiry: "", po_number_ref: "", notes: "",
  });
  const [saving, setSaving] = useState(false);
  const [editingFP, setEditingFP] = useState<FPRow | null>(null);
  const [confirmFPId, setConfirmFPId] = useState<string | null>(null);
  const [filterSku, setFilterSku] = useState<string>("all");
  const [filterType, setFilterType] = useState<string>("all");
  const [filterMonth, setFilterMonth] = useState<string>("all");
  const [filterConcept, setFilterConcept] = useState<string>("all");
  const [sortDir, setSortDir] = useState<"asc"|"desc">("desc");
  const [fpImportOpen, setFpImportOpen] = useState(false);

  async function handleFpImport(rows: ParsedRow[], mode: ImportMode, _dateRange?: { min: string; max: string }) {
    const mapCol = (r: ParsedRow, keys: string[]): any => { for (const k of keys) { if (r[k] != null && r[k] !== "") return r[k]; } const rk = Object.keys(r); for (const k of keys) { const kl = k.toLowerCase(); const m = rk.find(x => x.toLowerCase() === kl); if (m && r[m] != null && r[m] !== "") return r[m]; } return null; };
    const parsed = rows.map(r => {
      const date = String(mapCol(r, ["Date", "date", "movement_date"]) ?? "");
      const type = String(mapCol(r, ["Type", "type"]) ?? "In");
      const sku = String(mapCol(r, ["SKU", "sku"]) ?? "");
      const cases = Number(mapCol(r, ["Cases", "cases", "quantity"]) ?? 0) || 0;
      const warehouse = String(mapCol(r, ["Warehouse", "warehouse"]) ?? "");
      const lot = String(mapCol(r, ["Lot", "lot", "lot_number"]) ?? "");
      const moc = String(mapCol(r, ["MOC", "moc"]) ?? "");
      const concept = String(mapCol(r, ["Concept", "concept"]) ?? "");
      const notes = String(mapCol(r, ["Notes", "notes"]) ?? "");
      const cogsPerUnit = Number(mapCol(r, ["COGS/pote", "cogs_per_unit", "COGS/unit", "cogs"]) ?? 0) || 0;
      return { date, type, sku, cases, warehouse, lot, moc, concept, notes, cogsPerUnit };
    }).filter(p => p.sku && p.date);
    if (!parsed.length) { toast.error("No valid rows to import"); return; }
    if (mode === "replace") {
      const { error: delErr } = await supabase.from("fp_movements").delete().neq("id", "0");
      if (delErr) throw new Error("Failed to clear FP movements: " + delErr.message);
    }
    const inserts = parsed.map(p => ({
      movement_date: p.date, type: p.type as "In" | "Out", sku: p.sku as SKU, cases: p.cases,
      warehouse: p.warehouse || null, lot_number: p.lot || null, moc: p.moc || null,
      concept: (p.concept || null) as FPConcept | null, notes: p.notes || null, cogs_per_unit: p.cogsPerUnit || null,
    }));
    const BATCH = 500;
    let inserted = 0;
    for (let i = 0; i < inserts.length; i += BATCH) {
      const batch = inserts.slice(i, i + BATCH);
      const { error } = await supabase.from("fp_movements").insert(batch as any);
      if (error) throw new Error("Failed to insert FP movements: " + error.message);
      inserted += batch.length;
    }
    onAdded();
    toast.success(`✅ Imported ${inserted} FP movements (${mode === "replace" ? "replaced all" : "added new"})`);
  }

  function set(k: string, v: string) { setForm(f => ({ ...f, [k]: v })); }

  async function save() {
    if (!form.cases || Number(form.cases) <= 0) { toast.error("Cases required"); return; }
    if (!form.lot_number && form.concept === "Production") { toast.error("Lot number required for Production"); return; }
    setSaving(true);
    const payload = {
      movement_date: form.movement_date,
      type: form.type,
      sku: form.sku,
      cases: Number(form.cases),
      warehouse: form.warehouse,
      lot_number: form.lot_number || `LOT-${form.sku}-${form.movement_date}`,
      moc: (form as any).moc || null,
      concept: form.concept,
      cogs_per_case: form.cogs_per_case ? Number(form.cogs_per_case) : null,
      po_number_ref: form.po_number_ref || null,
      notes: form.notes || null,
    };
    const res = editingFP
      ? await supabase.from("fp_movements").update(payload).eq("id", editingFP.id)
      : await supabase.from("fp_movements").insert(payload);
    setSaving(false);
    if (res.error) { toast.error(res.error.message); return; }

    // Optionally create/update the lot in Lot Master (so a new lot becomes editable, or its expiry/cogs get set).
    const lotNo = payload.lot_number;
    const lotMoc = payload.moc || (form as any).moc || null;
    if (lotNo && !lotNo.startsWith("LOT-") && (form.expiry || form.cogs_per_case || lotMoc)) {
      try {
        const { data: existing } = await supabase.from("lot_master").select("id")
          .eq("lot_number", lotNo).eq("warehouse", form.warehouse).maybeSingle();
        if (existing) {
          const patch: Record<string, any> = { updated_at: new Date().toISOString() };
          if (form.expiry) patch.expiry_date = form.expiry;
          if (form.cogs_per_case) { patch.cogs_per_case = Number(form.cogs_per_case); patch.cogs_status = "confirmed"; }
          if (lotMoc) patch.moc = lotMoc;
          await supabase.from("lot_master").update(patch as any).eq("id", (existing as any).id);
        } else {
          await supabase.from("lot_master").insert({
            lot_number: lotNo, warehouse: form.warehouse, sku: form.sku,
            moc: lotMoc,
            expiry_date: form.expiry || null, cases_initial: 0,
            cogs_per_case: form.cogs_per_case ? Number(form.cogs_per_case) : null,
            cogs_status: form.cogs_per_case ? "confirmed" : "missing",
            notes: "Created from FP movement",
          } as any);
        }
      } catch (e) { /* lot upsert is best-effort; movement already saved */ }
    }

    toast.success(editingFP ? "Movement updated" : `FP movement added: ${form.type} ${form.cases} cases ${form.sku}`);
    setEditingFP(null);
    setForm(f => ({ ...f, cases: "", lot_number: "", moc: "", cogs_per_case: "", expiry: "", po_number_ref: "", notes: "" }));
    onAdded();
  }

  function startEditFP(r: FPRow) {
    setEditingFP(r);
    const rr = r as any;
    setForm({
      movement_date: r.movement_date,
      type: r.type as MoveType,
      sku: r.sku as SKU,
      cases: String(r.cases),
      warehouse: r.warehouse as Warehouse,
      lot_number: r.lot_number ?? "",
      moc: (r as any).moc ?? "",
      concept: r.concept as FPConcept,
      cogs_per_case: rr.cogs_per_case != null ? String(rr.cogs_per_case) : "",
      expiry: "",
      po_number_ref: rr.po_number_ref ?? "",
      notes: r.notes ?? "",
    });
    window.scrollTo({ top: 0, behavior: "smooth" });
  }

  function cancelEditFP() { setEditingFP(null); }

  async function removeFP(id: string) {
    const { error } = await supabase.from("fp_movements").delete().eq("id", id);
    if (error) { toast.error(error.message); return; }
    setConfirmFPId(null);
    toast.success("Movement deleted");
    onAdded();
  }

  const monthOptions = useMemo(
    () => [...new Set(movements.map(r => r.movement_date.slice(0, 7)))].sort().reverse(),
    [movements],
  );
  const conceptOptions = useMemo(
    () => [...new Set(movements.map(r => r.concept).filter(Boolean))].sort(),
    [movements],
  );

  const filtered = useMemo(() => {
    return [...movements]
      .filter(r =>
        (filterSku === "all" || r.sku === filterSku) &&
        (filterType === "all" || r.type === filterType) &&
        (filterConcept === "all" || r.concept === filterConcept) &&
        (filterMonth === "all" || r.movement_date.slice(0, 7) === filterMonth))
      .sort((a,b) => sortDir === "desc" ? (a.movement_date < b.movement_date ? 1 : -1) : (a.movement_date > b.movement_date ? 1 : -1));
  }, [movements, filterSku, filterType, filterConcept, filterMonth, sortDir]);

  const inp = "rounded-lg border border-border bg-background px-3 py-1.5 text-sm w-full focus:outline-none focus:ring-2 focus:ring-primary/30";

  return (
    <div className="space-y-5">
      <div className="rounded-2xl border border-border bg-card shadow-sm p-5">
        {editingFP && (
          <div className="mb-3 rounded-xl border px-4 py-2 text-sm font-semibold"
            style={{borderColor:"#A3224A",color:"#A3224A",backgroundColor:"#A3224A10"}}>
            Editing movement — {editingFP.lot_number || "(no lot)"} · {editingFP.sku}
          </div>
        )}
        <h3 className="text-sm font-bold mb-4" style={{color:"#1C2340"}}>
          {editingFP ? "Edit FP Movement" : "New FP Movement"}
        </h3>
        <div className="grid grid-cols-2 md:grid-cols-4 gap-3 mb-3">
          <div><label className="text-[10px] uppercase tracking-wide text-muted-foreground font-semibold">Date</label>
            <input type="date" className={`${inp} mt-1`} value={form.movement_date} onChange={e => set("movement_date", e.target.value)} /></div>
          <div><label className="text-[10px] uppercase tracking-wide text-muted-foreground font-semibold">Type</label>
            <select className={`${inp} mt-1`} value={form.type} onChange={e => set("type", e.target.value)}>
              <option value="In">In</option><option value="Out">Out</option>
            </select></div>
          <div><label className="text-[10px] uppercase tracking-wide text-muted-foreground font-semibold">SKU</label>
            <select className={`${inp} mt-1`} value={form.sku} onChange={e => set("sku", e.target.value)}>
              {SKUS.map(s => <option key={s} value={s}>{s} ({SKU_ITEMS[s as SKU]})</option>)}
            </select></div>
          <div><label className="text-[10px] uppercase tracking-wide text-muted-foreground font-semibold">Cases *</label>
            <input type="number" className={`${inp} mt-1 font-mono`} value={form.cases} min={1}
              onChange={e => set("cases", e.target.value)} placeholder="0" /></div>
        </div>
        <div className="grid grid-cols-2 md:grid-cols-4 gap-3 mb-3">
          <div><label className="text-[10px] uppercase tracking-wide text-muted-foreground font-semibold">Warehouse</label>
            <select className={`${inp} mt-1`} value={form.warehouse} onChange={e => set("warehouse", e.target.value)}>
              {WAREHOUSES.map(w => <option key={w} value={w}>{w}</option>)}
            </select></div>
          <div><label className="text-[10px] uppercase tracking-wide text-muted-foreground font-semibold">
            Lot # {form.concept === "Production" ? "*" : ""}
          </label>
            <input className={`${inp} mt-1 font-mono`} value={form.lot_number} onChange={e => set("lot_number", e.target.value)}
              placeholder={form.concept === "Production" ? "Required" : "Optional"} /></div>
          <div><label className="text-[10px] uppercase tracking-wide text-muted-foreground font-semibold">Concept</label>
            <select className={`${inp} mt-1`} value={form.concept} onChange={e => set("concept", e.target.value)}>
              {FP_CONCEPTS.map(c => <option key={c} value={c}>{c}</option>)}
            </select></div>
          <div><label className="text-[10px] uppercase tracking-wide text-muted-foreground font-semibold">COGS/unit ($)</label>
            <input type="number" className={`${inp} mt-1 font-mono`} value={form.cogs_per_case}
              onChange={e => set("cogs_per_case", e.target.value)} placeholder="Optional" step="0.01" /></div>
        </div>
        <div className="grid grid-cols-2 md:grid-cols-3 gap-3 mb-4">
          <div><label className="text-[10px] uppercase tracking-wide text-muted-foreground font-semibold">Expiry date</label>
            <input type="date" className={`${inp} mt-1`} value={form.expiry}
              onChange={e => set("expiry", e.target.value)} />
            <p className="text-[9px] text-muted-foreground mt-0.5">Optional · crea/actualiza el lote en Lot Master</p></div>
          <div><label className="text-[10px] uppercase tracking-wide text-muted-foreground font-semibold">PO Ref</label>
            <input className={`${inp} mt-1 font-mono`} value={form.po_number_ref} onChange={e => set("po_number_ref", e.target.value)} placeholder="Optional" /></div>
          <div><label className="text-[10px] uppercase tracking-wide text-muted-foreground font-semibold">Notes</label>
            <input className={`${inp} mt-1`} value={form.notes} onChange={e => set("notes", e.target.value)} placeholder="Optional" /></div>
        </div>
        <button onClick={save} disabled={saving}
          className="rounded-lg px-5 py-2 text-sm font-semibold text-white disabled:opacity-50"
          style={{backgroundColor:"#A3224A"}}>
          {saving ? "Saving…" : editingFP ? "Update movement" : `+ Add ${form.type} · ${form.cases || "?"} cases ${form.sku}`}
        </button>
        {editingFP && (
          <button onClick={cancelEditFP} className="rounded-lg border border-border px-4 py-2 text-sm font-semibold hover:bg-muted">Cancel</button>
        )}
      </div>

      <div className="rounded-2xl border border-border bg-card shadow-sm overflow-hidden">
        <div className="px-5 py-3 border-b border-border bg-muted/30 flex items-center justify-between gap-3 flex-wrap">
          <p className="text-sm font-semibold" style={{color:"#1C2340"}}>FP Movements <span className="text-muted-foreground font-normal text-xs">({filtered.length} records)</span></p>
          <div className="flex gap-2">
            <select value={filterSku} onChange={e => setFilterSku(e.target.value)}
              className="rounded-lg border border-border bg-background px-2 py-1 text-xs focus:outline-none">
              <option value="all">All SKUs</option>
              {SKUS.map(s => <option key={s} value={s}>{s}</option>)}
            </select>
            <select value={filterType} onChange={e => setFilterType(e.target.value)}
              className="rounded-lg border border-border bg-background px-2 py-1 text-xs focus:outline-none">
              <option value="all">In + Out</option>
              <option value="In">In only</option>
              <option value="Out">Out only</option>
            </select>
            <select value={filterConcept} onChange={e => setFilterConcept(e.target.value)}
              className="rounded-lg border border-border bg-background px-2 py-1 text-xs focus:outline-none">
              <option value="all">All concepts</option>
              {conceptOptions.map(c => <option key={c} value={c}>{c}</option>)}
            </select>
            <select value={filterMonth} onChange={e => setFilterMonth(e.target.value)}
              className="rounded-lg border border-border bg-background px-2 py-1 text-xs focus:outline-none">
              <option value="all">All months</option>
              {monthOptions.map(m => <option key={m} value={m}>{m}</option>)}
            </select>
            <button onClick={() => setSortDir(d => d === "desc" ? "asc" : "desc")}
              className="rounded-lg border border-border px-2 py-1 text-xs hover:bg-muted">
              Date {sortDir === "desc" ? "▼" : "▲"}
            </button>
            <button onClick={() => setFpImportOpen(true)} className="flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-bold text-white" style={{backgroundColor:"#1C2340"}}>
              📥 IMPORT
            </button>
          </div>
        </div>
        <table className="w-full text-sm">
          <thead>
            <tr className="text-[11px] uppercase tracking-wide text-muted-foreground bg-muted/20 border-b border-border">
              <th className="px-4 py-2.5 text-left">Date</th>
              <th className="px-4 py-2.5 text-left">Type</th>
              <th className="px-4 py-2.5 text-left">SKU</th>
              <th className="px-4 py-2.5 text-right">Cases</th>
              <th className="px-4 py-2.5 text-right">COGS/pote</th>
              <th className="px-4 py-2.5 text-right">$ Value</th>
              <th className="px-4 py-2.5 text-left">Warehouse</th>
              <th className="px-4 py-2.5 text-left">Lot</th>
              <th className="px-4 py-2.5 text-left">MOC</th>
              <th className="px-4 py-2.5 text-left">Concept</th>
              <th className="px-4 py-2.5 text-left">Notes</th>
              <th className="px-4 py-2.5 text-right">Actions</th>
            </tr>
          </thead>
          <tbody>
            {loading ? <tr><td colSpan={11} className="p-8 text-center text-muted-foreground">Loading…</td></tr>
              : filtered.length === 0 ? <tr><td colSpan={12} className="p-8 text-center text-muted-foreground">No movements match filters</td></tr>
              : filtered.map(r => (
                <tr key={r.id} className="border-t border-border/60 hover:bg-muted/20">
                  <td className="px-4 py-1.5 font-mono text-xs">{r.movement_date}</td>
                  <td className="px-4 py-1.5">
                    <span className={`rounded-full px-2 py-0.5 text-[10px] font-semibold ${r.type === "In" ? "bg-emerald-100 text-emerald-700" : "bg-red-100 text-red-700"}`}>
                      {r.type}
                    </span>
                  </td>
                  <td className="px-4 py-1.5 font-semibold" style={{color:"#1C2340"}}>{r.sku}</td>
                  <td className="px-4 py-1.5 text-right font-mono font-semibold">{Number(r.cases).toLocaleString()}</td>
                  {(() => {
                    const { cogs } = resolveCogs(r, lotMap);
                    return (<>
                      <td className="px-4 py-1.5 text-right font-mono text-xs">
                        {cogs != null
                          ? <span className="text-emerald-700">${cogs.toFixed(2)}</span>
                          : <span className="text-orange-500 text-[10px]">⚠ missing</span>}
                      </td>
                      <td className="px-4 py-1.5 text-right font-mono text-xs">
                        {cogs != null
                          ? <span style={{color:"#1C2340"}}>${Math.round(Number(r.cases) * cogs * 8).toLocaleString()}</span>
                          : <span className="text-muted-foreground">—</span>}
                      </td>
                    </>);
                  })()}
                  <td className="px-4 py-1.5 text-muted-foreground text-xs">{r.warehouse}</td>
                  <td className="px-4 py-1.5 font-mono text-xs" style={{color:"#A3224A"}}>{r.lot_number}</td>
                  <td className="px-4 py-1.5 font-mono text-xs" style={{color:"#6D28D9"}}>{(r as any).moc ?? "—"}</td>
                  <td className="px-4 py-1.5 text-xs">{r.concept}</td>
                  <td className="px-4 py-1.5 text-xs text-muted-foreground truncate max-w-[200px]">{r.notes ?? "—"}</td>
                  <td className="px-4 py-1.5 text-right">
                    {confirmFPId === r.id ? (
                      <span className="flex items-center justify-end gap-1.5 text-xs">
                        <span className="text-muted-foreground">Delete?</span>
                        <button onClick={() => removeFP(r.id)} className="rounded bg-red-600 px-2 py-0.5 text-[10px] font-semibold text-white">Yes</button>
                        <button onClick={() => setConfirmFPId(null)} className="rounded border border-border px-2 py-0.5 text-[10px]">No</button>
                      </span>
                    ) : (
                      <span className="flex justify-end gap-1.5">
                        <button onClick={() => startEditFP(r)} className="rounded border border-border px-2 py-0.5 text-[10px] font-semibold hover:bg-muted">Edit</button>
                        <button onClick={() => setConfirmFPId(r.id)} className="rounded border border-red-200 px-2 py-0.5 text-[10px] font-semibold text-red-600 hover:bg-red-50">Del</button>
                      </span>
                    )}
                  </td>
                </tr>
              ))}
          </tbody>
          {!loading && filtered.length > 0 && (() => {
            const totCases = filtered.reduce((s, r) => s + Number(r.cases || 0), 0);
            const totValue = filtered.reduce((s, r) => { const { cogs } = resolveCogs(r, lotMap); return s + (cogs != null ? Number(r.cases || 0) * cogs * 8 : 0); }, 0);
            return (
              <tfoot>
                <tr style={{backgroundColor:"#1C2340",color:"#fff"}}>
                  <td className="px-4 py-2 text-xs font-semibold" colSpan={3}>TOTAL ({filtered.length} mov.)</td>
                  <td className="px-4 py-2 text-right font-mono font-bold">{totCases.toLocaleString()}</td>
                  <td/>
                  <td className="px-4 py-2 text-right font-mono font-bold text-emerald-400">${Math.round(totValue).toLocaleString()}</td>
                  <td colSpan={5}/>
                </tr>
              </tfoot>
            );
          })()}
        </table>
      </div>
      <ImportModal
        open={fpImportOpen}
        onClose={() => setFpImportOpen(false)}
        onImport={handleFpImport}
        title="Import FP Movements"
        partialLabel="Add new movements — keeps existing data"
        replaceLabel="Replace all — overwrites all existing FP movements"
        columnHints={["Date","Type","SKU","Cases","Warehouse","Lot","MOC","Concept","Notes","COGS/pote"]}
      />
    </div>
  );
}
// ─── I&P Input Tab ────────────────────────────────────────────────────────────
function IPInputTab({ movements, loading, onAdded }: { movements: IPRow[]; loading: boolean; onAdded: () => void }) {
  const [uploadingId, setUploadingId] = useState<string | null>(null);
  const receiptRef = useRef<HTMLInputElement>(null);
  const pendingUploadId = useRef<string | null>(null);

  // Dynamic materials list: hardcoded + any extras from Supabase
  const [ipMaterialsList, setIpMaterialsList] = useState<string[]>([...ALL_INGS]);
  useEffect(() => {
    (async () => {
      const { data } = await (supabase.from("ops_raw_materials" as any) as any).select("material, active").eq("active", true);
      if (data) {
        const hardcoded = new Set(ALL_INGS);
        const extras = (data as any[]).filter(m => !hardcoded.has(m.material)).map(m => m.material as string);
        setIpMaterialsList([...ALL_INGS, ...extras]);
      }
    })();
  }, []);

  async function uploadReceipt(file: File, movementId: string) {
    setUploadingId(movementId);
    const ext = file.name.split('.').pop();
    const path = `${movementId}/receipt_${Date.now()}.${ext}`;
    const { error } = await supabase.storage
      .from('ip-receipts')
      .upload(path, file, { upsert: true, contentType: file.type || undefined });
    if (error) toast.error('Upload failed: ' + error.message);
    else toast.success('Receipt saved ✓');
    setUploadingId(null);
  }
  const [form, setForm] = useState({
    movement_date: ymd(), material: "", vendor: "",
    type: "In" as MoveType, quantity: "", unit: "lbs",
    lot_number: "", moc: "", concept: "Procurement" as IPConcept,
    warehouse: "Heinlein",
    total_price: "", shipping_price: "", other_costs: "",
    estimated_receive_date: "", estimated_payment_date: "",
    notes: "",
  });
  const [saving, setSaving] = useState(false);
  const [editing, setEditing] = useState<IPRow | null>(null);
  const [confirmId, setConfirmId] = useState<string | null>(null);
  const [filterConcept, setFilterConcept] = useState("all");
  const [filterType, setFilterType] = useState("all");
  const [filterMaterial, setFilterMaterial] = useState("all");
  const [filterWarehouse, setFilterWarehouse] = useState("all");
  const [filterReceived, setFilterReceived] = useState("all");
  const [filterPaid, setFilterPaid] = useState("all");
  const [filterDateFrom, setFilterDateFrom] = useState("");
  const [filterDateTo, setFilterDateTo] = useState("");
  const [sortCol, setSortCol] = useState<"date"|"material"|"qty">("date");
  const [sortDir, setSortDir] = useState<"asc"|"desc">("desc");
  const [ipImportOpen, setIpImportOpen] = useState(false);

  async function handleIpImport(rows: ParsedRow[], mode: ImportMode, dateRange?: { min: string; max: string }) {
    const mapCol = (r: ParsedRow, keys: string[]): any => { for (const k of keys) { if (r[k] != null && r[k] !== "") return r[k]; } const rk = Object.keys(r); for (const k of keys) { const kl = k.toLowerCase(); const m = rk.find(x => x.toLowerCase() === kl); if (m && r[m] != null && r[m] !== "") return r[m]; } return null; };
    const parsed = rows.map(r => {
      // Date: support "2026-06" (year-month) → append "-01"
      let dateRaw = String(mapCol(r, ["Date", "date", "movement_date"]) ?? "");
      if (/^\d{4}-\d{2}$/.test(dateRaw)) dateRaw += "-01";
      // Type: support "In/Out" column from user's Excel
      let typeRaw = String(mapCol(r, ["Type", "type", "In/Out"]) ?? "In");
      if (typeRaw !== "In" && typeRaw !== "Out") {
        typeRaw = typeRaw.toLowerCase().includes("out") ? "Out" : "In";
      }
      // Material: support "Item" column
      const material = String(mapCol(r, ["Material", "material", "Item"]) ?? "");
      // Quantity: support "Units" column, handle negatives
      let qty = Number(mapCol(r, ["Qty", "qty", "Quantity", "quantity", "Units"]) ?? 0) || 0;
      // If qty is negative and type wasn't explicitly set, treat as Out
      if (qty < 0 && typeRaw === "In") { typeRaw = "Out"; qty = Math.abs(qty); }
      if (qty < 0) qty = Math.abs(qty);
      // Unit: support "Measure" column
      const unit = String(mapCol(r, ["Unit", "unit", "Measure"]) ?? "");
      // Vendor: support "Vendor/Supplier"
      const vendor = String(mapCol(r, ["Vendor", "vendor", "Vendor/Supplier"]) ?? "");
      // Lot: support "Lot#"
      const lot = String(mapCol(r, ["Lot", "lot", "lot_number", "Lot#"]) ?? "");
      const moc = String(mapCol(r, ["MOC", "moc"]) ?? "");
      const warehouse = String(mapCol(r, ["Warehouse", "warehouse"]) ?? "");
      const concept = String(mapCol(r, ["Concept", "concept"]) ?? "");
      // Pricing: support "Total Cost", "Cost per LB/Unit"
      const totalPrice = Number(mapCol(r, ["Total ($)", "total_price", "Total", "Total Cost"]) ?? 0) || 0;
      const shippingPrice = Number(mapCol(r, ["Shipping ($)", "shipping_price", "Shipping"]) ?? 0) || 0;
      const otherCosts = Number(mapCol(r, ["Other ($)", "other_costs", "Other"]) ?? 0) || 0;
      const cogsPerUnit = Number(mapCol(r, ["COGS/unit", "cogs_per_unit", "COGS", "Cost per LB/Unit"]) ?? 0) || 0;
      const comment = String(mapCol(r, ["Comment", "comment", "notes", "Notes"]) ?? "");
      // Monetization / Invoice
      const monetization = Number(mapCol(r, ["Monetization"]) ?? 0) || 0;
      const invoice = String(mapCol(r, ["Invoice"]) ?? "");
      // Received / Paid: support various formats (Yes/No, true/false, date strings)
      const receivedRaw = mapCol(r, ["Received", "received", "Delivered (date)"]);
      const received = receivedRaw === true || receivedRaw === 1 || (typeof receivedRaw === "string" && receivedRaw !== "" && receivedRaw.toLowerCase() !== "no" && receivedRaw.toLowerCase() !== "false");
      const paidRaw = mapCol(r, ["Paid", "paid", "Paid (amount)", "Paid (date)"]);
      const paid = paidRaw === true || paidRaw === 1 || (typeof paidRaw === "string" && paidRaw !== "" && paidRaw.toLowerCase() !== "no" && paidRaw.toLowerCase() !== "false");
      // Status
      const status = String(mapCol(r, ["Status", "status"]) ?? "");
      return { date: dateRaw, type: typeRaw, concept, material, qty, unit, vendor, lot, moc, warehouse, totalPrice, shippingPrice, otherCosts, cogsPerUnit, monetization, invoice, comment, received, paid, status };
    }).filter(p => p.material && p.date);
    if (!parsed.length) { toast.error("No valid rows to import"); return; }

    // Delete logic based on mode
    if (mode === "replace") {
      const { error: delErr } = await supabase.from("ip_movements").delete().neq("id", "0");
      if (delErr) throw new Error("Failed to clear IP movements: " + delErr.message);
    } else if (mode === "range" && dateRange) {
      // Normalize range dates: if "2026-06" → use "2026-06-01" for min and "2026-10-31" for max
      let minDate = dateRange.min;
      let maxDate = dateRange.max;
      if (/^\d{4}-\d{2}$/.test(minDate)) minDate += "-01";
      if (/^\d{4}-\d{2}$/.test(maxDate)) {
        // Last day of month: parse year/month, set to last day
        const [y, m] = maxDate.split("-").map(Number);
        const lastDay = new Date(y, m, 0).getDate();
        maxDate += `-${String(lastDay).padStart(2, "0")}`;
      }
      const { error: delErr } = await supabase.from("ip_movements").delete()
        .gte("movement_date", minDate)
        .lte("movement_date", maxDate);
      if (delErr) throw new Error(`Failed to clear IP movements (${minDate} → ${maxDate}): ` + delErr.message);
    }

    const inserts = parsed.map(p => ({
      movement_date: p.date, type: p.type as MoveType, concept: (p.concept || null) as IPConcept | null,
      material: p.material, quantity: p.qty, unit: p.unit || null, vendor: p.vendor || null,
      lot_number: p.lot || null, moc: p.moc || null, warehouse: (p.warehouse || null) as Facility | null,
      total_price: p.totalPrice || p.monetization || null, shipping_price: p.shippingPrice || null, other_costs: p.otherCosts || null,
      cogs_per_unit: p.cogsPerUnit || null, notes: p.comment || (p.invoice ? `Inv: ${p.invoice}` : null),
      received: p.received, paid: p.paid,
    }));
    const BATCH = 500;
    let inserted = 0;
    for (let i = 0; i < inserts.length; i += BATCH) {
      const batch = inserts.slice(i, i + BATCH);
      const { error } = await supabase.from("ip_movements").insert(batch as any);
      if (error) throw new Error("Failed to insert IP movements: " + error.message);
      inserted += batch.length;
    }
    onAdded();
    const modeLabel = mode === "replace" ? "replaced all" : mode === "range" ? `replaced ${dateRange?.min} → ${dateRange?.max}` : "added new";
    toast.success(`✅ Imported ${inserted} IP movements (${modeLabel})`);
  }

  function set(k: string, v: string) { setForm(f => ({ ...f, [k]: v })); }

  const qty   = parseFloat(form.quantity)       || 0;
  const total = parseFloat(form.total_price)    || 0;
  const ship  = parseFloat(form.shipping_price) || 0;
  const other = parseFloat(form.other_costs)    || 0;
  const pricePerUnit = qty > 0 ? total / qty : 0;
  const cogsPerUnit  = qty > 0 ? (total + ship + other) / qty : 0;

  async function save() {
    if (!form.material) { toast.error("Material required"); return; }
    if (!form.quantity || Number(form.quantity) === 0) { toast.error("Quantity required"); return; }
    setSaving(true);
    const payload: any = {
      movement_date: form.movement_date,
      material: form.material,
      vendor: form.vendor || null,
      type: form.type,
      quantity: Number(form.quantity),
      unit: form.unit,
      lot_number: form.lot_number || null,
      concept: form.concept,
      notes: form.notes || null,
      warehouse: form.warehouse || null,
      total_price: total || null,
      shipping_price: ship || null,
      other_costs: other || null,
      price_per_unit: pricePerUnit || null,
      cogs_per_unit: cogsPerUnit || null,
      estimated_receive_date: form.estimated_receive_date || null,
      estimated_payment_date: form.estimated_payment_date || null,
    };
    const res = editing
      ? await supabase.from("ip_movements").update(payload).eq("id", editing.id)
      : await supabase.from("ip_movements").insert(payload);
    setSaving(false);
    if (res.error) { toast.error(res.error.message); return; }
    toast.success(editing ? "I&P movement updated" : `Added: ${form.type} ${form.quantity} ${form.unit} ${form.material}`);
    setEditing(null);
    setForm(f => ({
      ...f, quantity: "", lot_number: "", notes: "",
      total_price: "", shipping_price: "", other_costs: "",
      estimated_receive_date: "", estimated_payment_date: "",
    }));
    onAdded();
  }

  function startEdit(r: IPRow) {
    setEditing(r);
    const rr = r as any;
    setForm({
      movement_date: r.movement_date,
      material: r.material,
      vendor: r.vendor ?? "",
      type: r.type as MoveType,
      quantity: String(r.quantity),
      unit: r.unit ?? "lbs",
      lot_number: r.lot_number ?? "",
      moc: (r as any).moc ?? "",
      concept: r.concept as IPConcept,
      warehouse: rr.warehouse ?? "Heinlein",
      total_price: rr.total_price != null ? String(rr.total_price) : "",
      shipping_price: rr.shipping_price != null ? String(rr.shipping_price) : "",
      other_costs: rr.other_costs != null ? String(rr.other_costs) : "",
      estimated_receive_date: rr.estimated_receive_date ?? "",
      estimated_payment_date: rr.estimated_payment_date ?? "",
      notes: r.notes ?? "",
    });
    window.scrollTo({ top: 0, behavior: "smooth" });
  }

  function cancelEdit() { setEditing(null); }

  async function remove(id: string) {
    const { error } = await supabase.from("ip_movements").delete().eq("id", id);
    if (error) { toast.error(error.message); return; }
    setConfirmId(null);
    toast.success("Movement deleted");
    onAdded();
  }

  async function toggleFlag(r: IPRow, flag: "received" | "paid") {
    const rr = r as any;
    const current: boolean = rr[flag] ?? false;
    const dateCol = flag === "received" ? "actual_receive_date" : "actual_payment_date";
    const patch: any = { [flag]: !current };
    if (!current) patch[dateCol] = ymd();
    else patch[dateCol] = null;
    const { error } = await supabase.from("ip_movements").update(patch).eq("id", r.id);
    if (error) toast.error(error.message);
    else onAdded();
  }

  function dateIndicator(estDate: string | null | undefined, done: boolean, actualDate: string | null | undefined) {
    if (done) return { color: "text-emerald-600", bg: "bg-emerald-50", label: actualDate ? actualDate.slice(5) : "✓" };
    if (!estDate) return { color: "text-muted-foreground", bg: "", label: "—" };
    const days = Math.ceil((new Date(estDate).getTime() - Date.now()) / 86400000);
    if (days < 0)  return { color: "text-red-600",    bg: "bg-red-50",    label: `${Math.abs(days)}d late` };
    if (days <= 7) return { color: "text-orange-600", bg: "bg-orange-50", label: `${days}d` };
    return              { color: "text-emerald-600", bg: "", label: estDate.slice(5) };
  }

  const materials = useMemo(() => [...new Set(movements.map(r => r.material))].sort(), [movements]);
  const warehouses = useMemo(() => [...new Set(movements.map(r => (r as any).warehouse).filter(Boolean))].sort(), [movements]);

  // Available months from movements for quick filter chips
  const availableMonths = useMemo(() => {
    const set = new Set<string>();
    for (const r of movements) {
      if (r.movement_date) {
        const d = r.movement_date.slice(0, 7); // "YYYY-MM"
        set.add(d);
      }
    }
    return [...set].sort().reverse(); // newest first
  }, [movements]);

  const filtered = useMemo(() => {
    return [...movements]
      .filter(r => {
        const rr = r as any;
        // Date range filter
        if (filterDateFrom && r.movement_date < filterDateFrom) return false;
        if (filterDateTo) {
          // filterDateTo is "YYYY-MM-DD" or "YYYY-MM"; if month-only, include full month
          const toDate = filterDateTo.length === 7 ? filterDateTo + "-31" : filterDateTo;
          if (r.movement_date > toDate) return false;
        }
        return (filterConcept  === "all" || r.concept  === filterConcept) &&
        (filterType     === "all" || r.type     === filterType) &&
        (filterMaterial === "all" || r.material === filterMaterial) &&
        (filterWarehouse === "all" || rr.warehouse === filterWarehouse) &&
        (filterReceived === "all" || (filterReceived === "yes" ? (rr.received ?? false) : !(rr.received ?? false))) &&
        (filterPaid === "all" || (filterPaid === "yes" ? (rr.paid ?? false) : !(rr.paid ?? false)));
      })
      .sort((a, b) => {
        let cmp = 0;
        if (sortCol === "date")     cmp = a.movement_date.localeCompare(b.movement_date);
        if (sortCol === "material") cmp = a.material.localeCompare(b.material);
        if (sortCol === "qty")      cmp = Number(a.quantity) - Number(b.quantity);
        return sortDir === "asc" ? cmp : -cmp;
      });
  }, [movements, filterConcept, filterType, filterMaterial, filterWarehouse, filterReceived, filterPaid, filterDateFrom, filterDateTo, sortCol, sortDir]);

  function toggleSort(col: "date"|"material"|"qty") {
    if (sortCol === col) setSortDir(d => d === "asc" ? "desc" : "asc");
    else { setSortCol(col); setSortDir("desc"); }
  }

  const IP_WAREHOUSES = ["Heinlein","Empire","Lineage Newark","Long Grove","FreezPak","OOE"];
  const inp = "rounded-lg border border-border bg-background px-3 py-1.5 text-sm w-full focus:outline-none focus:ring-2 focus:ring-primary/30";
  const Lbl = ({ children }: { children: React.ReactNode }) => (
    <label className="text-[10px] uppercase tracking-wide text-muted-foreground font-semibold">{children}</label>
  );
  const SortTh = ({ col, label }: { col: "date"|"material"|"qty"; label: string }) => (
    <th className="px-3 py-2.5 text-left cursor-pointer select-none hover:text-foreground"
      onClick={() => toggleSort(col)}>
      <span className="flex items-center gap-1">
        {label}
        <span className="text-[10px]">{sortCol === col ? (sortDir === "desc" ? "↓" : "↑") : "↕"}</span>
      </span>
    </th>
  );

  return (
    <div className="space-y-5">
      {/* Hidden file input for IP receipt upload */}
      <input ref={receiptRef} type="file" accept=".pdf,.jpg,.jpeg,.png" className="hidden"
        onChange={e => {
          const f = e.target.files?.[0];
          if (f && pendingUploadId.current) uploadReceipt(f, pendingUploadId.current);
          e.target.value = '';
        }} />
      <div className="rounded-2xl border border-border bg-card shadow-sm p-5">
        {editing && (
          <div className="mb-3 rounded-xl border px-4 py-2 text-sm font-semibold"
            style={{ borderColor:"#A3224A", color:"#A3224A", backgroundColor:"#A3224A10" }}>
            Editing: {editing.material} — {editing.movement_date}
          </div>
        )}
        <h3 className="text-sm font-bold mb-4" style={{ color:"#1C2340" }}>
          {editing ? "Edit I&P Movement" : "New I&P Movement"}
        </h3>

        <div className="grid grid-cols-2 md:grid-cols-4 gap-3 mb-3">
          <div><Lbl>Date</Lbl>
            <input type="date" className={`${inp} mt-1`} value={form.movement_date}
              onChange={e => set("movement_date", e.target.value)} /></div>
          <div><Lbl>Type</Lbl>
            <select className={`${inp} mt-1`} value={form.type} onChange={e => set("type", e.target.value)}>
              <option value="In">In</option><option value="Out">Out</option>
            </select></div>
          <div><Lbl>Concept</Lbl>
            <select className={`${inp} mt-1`} value={form.concept} onChange={e => set("concept", e.target.value)}>
              {IP_CONCEPTS.map(c => <option key={c} value={c}>{c}</option>)}
            </select></div>
          <div><Lbl>Material *</Lbl>
            <select className={`${inp} mt-1`} value={form.material}
              onChange={e => set("material", e.target.value)}>
              <option value="">— Select material —</option>
              {ipMaterialsList.map(m => <option key={m} value={m}>{m}</option>)}
            </select></div>
        </div>

        <div className="grid grid-cols-2 md:grid-cols-4 gap-3 mb-3">
          <div><Lbl>Quantity *</Lbl>
            <input type="number" className={`${inp} mt-1 font-mono`} value={form.quantity}
              onChange={e => set("quantity", e.target.value)} /></div>
          <div><Lbl>Unit</Lbl>
            <select className={`${inp} mt-1`} value={form.unit} onChange={e => set("unit", e.target.value)}>
              {["lbs","kg","Piece","cases","units"].map(u => <option key={u} value={u}>{u}</option>)}
            </select></div>
          <div><Lbl>Vendor</Lbl>
            <input className={`${inp} mt-1`} value={form.vendor}
              onChange={e => set("vendor", e.target.value)} placeholder="e.g. Blommer" /></div>
          <div><Lbl>Warehouse</Lbl>
            <select className={`${inp} mt-1`} value={form.warehouse} onChange={e => set("warehouse", e.target.value)}>
              {IP_WAREHOUSES.map(w => <option key={w} value={w}>{w}</option>)}
            </select></div>
        </div>

        <div className="grid grid-cols-2 md:grid-cols-4 gap-3 mb-3">
          <div><Lbl>Lot #</Lbl>
            <input className={`${inp} mt-1 font-mono`} value={form.lot_number}
              onChange={e => set("lot_number", e.target.value)} /></div>
        </div>

        <div className="rounded-xl border border-border bg-muted/20 p-3 mb-3">
          <p className="text-[10px] uppercase tracking-wide text-muted-foreground font-semibold mb-2">Pricing</p>
          <div className="grid grid-cols-2 md:grid-cols-5 gap-3">
            <div><label className="text-[10px] text-muted-foreground">Total price ($)</label>
              <input type="number" step="0.01" className={`${inp} mt-1 font-mono`}
                value={form.total_price} onChange={e => set("total_price", e.target.value)} placeholder="0.00" /></div>
            <div><label className="text-[10px] text-muted-foreground">Shipping ($)</label>
              <input type="number" step="0.01" className={`${inp} mt-1 font-mono`}
                value={form.shipping_price} onChange={e => set("shipping_price", e.target.value)} placeholder="0.00" /></div>
            <div><label className="text-[10px] text-muted-foreground">Other costs ($)</label>
              <input type="number" step="0.01" className={`${inp} mt-1 font-mono`}
                value={form.other_costs} onChange={e => set("other_costs", e.target.value)} placeholder="0.00" /></div>
            <div className="rounded-lg bg-card border border-border p-2">
              <label className="text-[10px] text-muted-foreground">Price / unit</label>
              <p className="font-mono font-semibold text-sm mt-0.5" style={{ color:"#1C2340" }}>
                {pricePerUnit > 0 ? `$${pricePerUnit.toFixed(4)}` : "—"}
              </p>
              <p className="text-[9px] text-muted-foreground">total ÷ qty</p>
            </div>
            <div className="rounded-lg border-2 border-emerald-200 bg-emerald-50 p-2">
              <label className="text-[10px] text-emerald-700 font-semibold">COGS / unit</label>
              <p className="font-mono font-bold text-sm mt-0.5 text-emerald-700">
                {cogsPerUnit > 0 ? `$${cogsPerUnit.toFixed(4)}` : "—"}
              </p>
              <p className="text-[9px] text-emerald-600">(total+ship+other)÷qty</p>
            </div>
          </div>
        </div>

        <div className="grid grid-cols-2 md:grid-cols-4 gap-3 mb-4">
          <div><Lbl>Est. receive date</Lbl>
            <input type="date" className={`${inp} mt-1`} value={form.estimated_receive_date}
              onChange={e => set("estimated_receive_date", e.target.value)} /></div>
          <div><Lbl>Est. payment date</Lbl>
            <input type="date" className={`${inp} mt-1`} value={form.estimated_payment_date}
              onChange={e => set("estimated_payment_date", e.target.value)} /></div>
          <div className="md:col-span-2"><Lbl>Notes</Lbl>
            <input className={`${inp} mt-1`} value={form.notes}
              onChange={e => set("notes", e.target.value)} placeholder="Optional" /></div>
        </div>

        <div className="flex gap-2">
          <button onClick={save} disabled={saving}
            className="rounded-lg px-5 py-2 text-sm font-semibold text-white disabled:opacity-50"
            style={{ backgroundColor:"#A3224A" }}>
            {saving ? "Saving…" : editing ? "Update movement"
              : `+ Add ${form.type} · ${form.quantity || "?"} ${form.unit} ${form.material || "?"}`}
          </button>
          {editing && (
            <button onClick={cancelEdit}
              className="rounded-lg border border-border px-4 py-2 text-sm font-semibold hover:bg-muted">
              Cancel
            </button>
          )}
        </div>
      </div>

      <div className="flex flex-wrap items-center gap-2">
        <select value={filterType} onChange={e => setFilterType(e.target.value)}
          className="rounded-lg border border-border bg-background px-2 py-1 text-xs focus:outline-none">
          <option value="all">In + Out</option>
          <option value="In">In only</option>
          <option value="Out">Out only</option>
        </select>
        <select value={filterConcept} onChange={e => setFilterConcept(e.target.value)}
          className="rounded-lg border border-border bg-background px-2 py-1 text-xs focus:outline-none">
          <option value="all">All concepts</option>
          {IP_CONCEPTS.map(c => <option key={c} value={c}>{c}</option>)}
        </select>
        <select value={filterMaterial} onChange={e => setFilterMaterial(e.target.value)}
          className="rounded-lg border border-border bg-background px-2 py-1 text-xs focus:outline-none">
          <option value="all">All materials</option>
          {materials.map(m => <option key={m} value={m}>{m}</option>)}
        </select>
        <select value={filterWarehouse} onChange={e => setFilterWarehouse(e.target.value)}
          className="rounded-lg border border-border bg-background px-2 py-1 text-xs focus:outline-none">
          <option value="all">All warehouses</option>
          {warehouses.map(w => <option key={w} value={w}>{w}</option>)}
        </select>
        <select value={filterReceived} onChange={e => setFilterReceived(e.target.value)}
          className="rounded-lg border border-border bg-background px-2 py-1 text-xs focus:outline-none">
          <option value="all">Received: all</option>
          <option value="yes">Received ✓</option>
          <option value="no">Not received</option>
        </select>
        <select value={filterPaid} onChange={e => setFilterPaid(e.target.value)}
          className="rounded-lg border border-border bg-background px-2 py-1 text-xs focus:outline-none">
          <option value="all">Paid: all</option>
          <option value="yes">Paid ✓</option>
          <option value="no">Not paid</option>
        </select>
        <span className="rounded-full bg-muted px-2.5 py-1 font-mono text-[11px] text-muted-foreground">
          {filtered.length} records
        </span>
      </div>
      {/* Date range filter */}
      <div className="flex flex-wrap items-center gap-1.5">
        <span className="text-[10px] uppercase tracking-wide text-muted-foreground font-semibold mr-1">Date:</span>
        <button onClick={() => { setFilterDateFrom(""); setFilterDateTo(""); }}
          className={`rounded-full px-2.5 py-0.5 text-[11px] font-medium transition-colors ${!filterDateFrom && !filterDateTo ? "bg-[#1C2340] text-white" : "bg-muted text-muted-foreground hover:bg-muted/80"}`}>All time</button>
        {availableMonths.slice(0, 12).map(mk => {
          const [y, m] = mk.split("-");
          const MN = ["","Jan","Feb","Mar","Apr","May","Jun","Jul","Aug","Sep","Oct","Nov","Dec"];
          const label = `${MN[Number(m)]} ${y.slice(-2)}`;
          const isActive = filterDateFrom === mk + "-01" && filterDateTo === mk;
          return <button key={mk} onClick={() => {
            if (isActive) { setFilterDateFrom(""); setFilterDateTo(""); }
            else { setFilterDateFrom(mk + "-01"); setFilterDateTo(mk); }
          }} className={`rounded-full px-2.5 py-0.5 text-[11px] font-medium transition-colors ${isActive ? "bg-[#1C2340] text-white" : "bg-muted text-muted-foreground hover:bg-muted/80"}`}>{label}</button>;
        })}
        <span className="text-muted-foreground text-[11px] mx-1">|</span>
        <span className="text-[10px] text-muted-foreground">From</span>
        <input type="date" value={filterDateFrom} onChange={e => setFilterDateFrom(e.target.value)}
          className="rounded-lg border border-border bg-background px-2 py-0.5 text-xs focus:outline-none w-[130px]" />
        <span className="text-[10px] text-muted-foreground">To</span>
        <input type="date" value={filterDateTo.length === 7 ? filterDateTo + "-31" : filterDateTo} onChange={e => setFilterDateTo(e.target.value)}
          className="rounded-lg border border-border bg-background px-2 py-0.5 text-xs focus:outline-none w-[130px]" />
        {(filterDateFrom || filterDateTo) && <button onClick={() => { setFilterDateFrom(""); setFilterDateTo(""); }}
          className="text-[11px] text-red-500 hover:text-red-700 font-medium ml-1">✕ Clear</button>}
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <button onClick={() => {
          const head = ["Date","Type","Concept","Material","Qty","Unit","Vendor","Lot","MOC","Warehouse","Total ($)","Shipping ($)","Other ($)","COGS/unit","Comment","Received","Paid"];
          const rows = filtered.map(r => {
            const rr = r as any;
            return [r.movement_date, r.type, r.concept ?? "", r.material, r.quantity, r.unit, r.vendor ?? "", r.lot_number ?? "", rr.moc ?? "", rr.warehouse ?? "", rr.total_price ?? "", rr.shipping_price ?? "", rr.other_costs ?? "", rr.cogs_per_unit ?? "", r.notes ?? "", rr.received ? "Yes" : "No", rr.paid ? "Yes" : "No"];
          });
          const csv = [head, ...rows].map(r => r.map(c => `"${String(c).replace(/"/g, '""')}"`).join(",")).join("\n");
          const url = URL.createObjectURL(new Blob([csv], { type: "text/csv" }));
          const a = document.createElement("a"); a.href = url; a.download = `ip-movements-${new Date().toISOString().slice(0,10)}.csv`; a.click();
          URL.revokeObjectURL(url);
        }} className="rounded-lg border border-border bg-background px-3 py-1 text-[10px] font-semibold text-muted-foreground hover:text-foreground">
          📥 Export CSV
        </button>
        <button onClick={() => setIpImportOpen(true)} className="flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-bold text-white" style={{backgroundColor:"#1C2340"}}>
          📥 IMPORT
        </button>
      </div>

      <div className="overflow-x-auto rounded-2xl border border-border bg-card shadow-sm">
        <table className="w-full text-xs min-w-max">
          <thead>
            <tr className="text-[11px] uppercase tracking-wide text-muted-foreground bg-muted/20 border-b border-border">
              <SortTh col="date" label="Date" />
              <th className="px-3 py-2.5 text-left">Type</th>
              <th className="px-3 py-2.5 text-left">Concept</th>
              <SortTh col="material" label="Material" />
              <SortTh col="qty" label="Qty" />
              <th className="px-3 py-2.5 text-left">Unit</th>
              <th className="px-3 py-2.5 text-left">Vendor</th>
              <th className="px-3 py-2.5 text-left">Lot</th>
              <th className="px-3 py-2.5 text-left">MOC</th>
              <th className="px-3 py-2.5 text-left">Warehouse</th>
              <th className="px-3 py-2.5 text-right">COGS/unit</th>
              <th className="px-3 py-2.5 text-right font-bold" style={{"color":"#DC2626"}}>Total $</th>
              <th className="px-3 py-2.5 text-left">Comment</th>
              <th className="px-3 py-2.5 text-center">Received</th>
              <th className="px-3 py-2.5 text-center">Paid</th>
              <th className="px-3 py-2.5 text-right">Actions</th>
            </tr>
          </thead>
          <tbody>
            {loading
              ? <tr><td colSpan={16} className="p-8 text-center text-muted-foreground">Loading…</td></tr>
              : filtered.length === 0
              ? <tr><td colSpan={16} className="p-8 text-center text-muted-foreground">No movements match filters</td></tr>
              : filtered.map(r => {
                const rr = r as any;
                const recv = dateIndicator(rr.estimated_receive_date, rr.received ?? false, rr.actual_receive_date);
                const paid = dateIndicator(rr.estimated_payment_date, rr.paid ?? false, rr.actual_payment_date);
                return (
                  <tr key={r.id} className="border-t border-border/60 hover:bg-muted/20">
                    <td className="px-3 py-1.5 font-mono">{r.movement_date}</td>
                    <td className="px-3 py-1.5">
                      <span className={`rounded-full px-2 py-0.5 text-[10px] font-semibold
                        ${r.type === "In" ? "bg-emerald-100 text-emerald-700" : "bg-orange-100 text-orange-700"}`}>
                        {r.type}
                      </span>
                    </td>
                    <td className="px-3 py-1.5 text-xs text-muted-foreground">{r.concept ?? "—"}</td>
                    <td className="px-3 py-1.5 font-semibold" style={{ color:"#1C2340" }}>{r.material}</td>
                    <td className="px-3 py-1.5 text-right font-mono">{Number(r.quantity).toLocaleString()}</td>
                    <td className="px-3 py-1.5 text-muted-foreground">{r.unit}</td>
                    <td className="px-3 py-1.5" style={{ color:"#A3224A" }}>{r.vendor ?? "—"}</td>
                    <td className="px-3 py-1.5 font-mono text-muted-foreground">{r.lot_number ?? "—"}</td>
                    <td className="px-3 py-1.5 font-mono text-xs" style={{color:"#6D28D9"}}>{rr.moc ?? "—"}</td>
                    <td className="px-3 py-1.5 text-muted-foreground">{rr.warehouse ?? "—"}</td>
                    <td className="px-3 py-1.5 text-right font-mono font-semibold text-emerald-700">
                      {rr.cogs_per_unit ? `$${Number(rr.cogs_per_unit).toFixed(2)}` : "—"}
                    </td>
                    <td className="px-3 py-1.5 text-right font-mono font-bold" style={{color:"#DC2626"}}>
                      {(()=>{const q=Number(r.quantity)||0;const c=Number(rr.cogs_per_unit||0);return q>0&&c>0?`$${Math.round(q*c).toLocaleString()}`:"—";})()}
                    </td>
                    <td className="px-3 py-1.5 text-xs text-muted-foreground truncate max-w-[150px]" title={r.notes ?? ""}>{r.notes ?? "—"}</td>
                    <td className={`px-3 py-1.5 text-center ${recv.bg}`}>
                      <div className="flex flex-col items-center gap-0.5">
                        <input type="checkbox" checked={rr.received ?? false}
                          onChange={() => toggleFlag(r, "received")}
                          className="h-3.5 w-3.5 cursor-pointer accent-emerald-600" />
                        <span className={`text-[9px] font-semibold ${recv.color}`}>{recv.label}</span>
                      </div>
                    </td>
                    <td className={`px-3 py-1.5 text-center ${paid.bg}`}>
                      <div className="flex flex-col items-center gap-0.5">
                        <input type="checkbox" checked={rr.paid ?? false}
                          onChange={() => toggleFlag(r, "paid")}
                          className="h-3.5 w-3.5 cursor-pointer accent-emerald-600" />
                        <span className={`text-[9px] font-semibold ${paid.color}`}>{paid.label}</span>
                        <button
                          title="Upload payment receipt"
                          onClick={() => { pendingUploadId.current = r.id; receiptRef.current?.click(); }}
                          className={`text-[10px] mt-0.5 ${uploadingId === r.id ? 'animate-pulse text-amber-500' : 'text-muted-foreground hover:text-emerald-600'}`}>
                          {uploadingId === r.id ? '⏳' : '📎'}
                        </button>
                      </div>
                    </td>
                    <td className="px-3 py-1.5 text-right">
                      {confirmId === r.id ? (
                        <span className="flex flex-col items-end gap-1">
                          <span className="flex items-center gap-1.5 text-xs">
                            Delete?
                            <button onClick={() => remove(r.id)}
                              className="rounded bg-red-600 px-2 py-0.5 text-[10px] font-semibold text-white">Confirm</button>
                            <button onClick={() => setConfirmId(null)}
                              className="rounded border border-border px-2 py-0.5 text-[10px]">Cancel</button>
                          </span>
                        </span>
                      ) : (
                        <span className="flex justify-end gap-2">
                          <button onClick={() => startEdit(r)} className="text-muted-foreground hover:text-foreground">✎</button>
                          <button onClick={() => setConfirmId(r.id)} className="text-muted-foreground hover:text-red-600">🗑</button>
                        </span>
                      )}
                    </td>
                  </tr>
                );
              })}
          </tbody>
          {!loading && filtered.length > 0 && (() => {
            const totCost = filtered.reduce((s, r) => { const rr = r as any; return s + Number(rr.total_price || 0) + Number(rr.shipping_price || 0) + Number(rr.other_costs || 0); }, 0);
            return (
              <tfoot>
                <tr style={{backgroundColor:"#1C2340",color:"#fff"}}>
                  <td className="px-3 py-2 text-xs font-semibold" colSpan={9}>TOTAL ({filtered.length} mov.)</td>
                  <td className="px-3 py-2 text-right font-mono font-bold text-emerald-400">${Math.round(totCost).toLocaleString()}</td>
                  <td colSpan={5}/>
                </tr>
              </tfoot>
            );
          })()}
        </table>
      </div>
      <ImportModal
        open={ipImportOpen}
        onClose={() => setIpImportOpen(false)}
        onImport={handleIpImport}
        title="Import I&P Movements"
        partialLabel="Add new movements — keeps existing data"
        replaceLabel="Replace all — overwrites all existing I&P movements"
        columnHints={["Date","Type/In/Out","Concept","Material/Item","Qty/Units","Unit/Measure","Vendor/Supplier","Lot/Lot#","MOC","Warehouse","Total ($)/Total Cost","Shipping ($)","Other ($)","COGS/unit/Cost per LB/Unit","Comment","Received","Paid"]}
        dateColumn={["Date", "date", "movement_date"]}
      />
    </div>
  );
}
// ─── I&P Summary Tab ──────────────────────────────────────────────────────────
export function IPSummaryTab({ movements }: { movements: IPRow[] }) {
  const [filterMaterial, setFilterMaterial] = useState("all");

  const materials = useMemo(
    () => [...new Set(movements.map(r => r.material))].sort(),
    [movements]
  );

  const inventory = useMemo(() => {
    const map = new Map<string, {
      material: string;
      inQty: number; outQty: number; inValue: number;
      unit: string;
      lots: Map<string, { qty: number; value: number; unit: string }>;
    }>();

    for (const r of movements) {
      const rr = r as any;
      // Only count movements that have been received (physically arrived)
      if (!(rr.received)) continue;
      const qty   = Number(r.quantity);
      const delta = r.type === "In" ? qty : -qty;
      const tp    = Math.abs(Number(rr.total_price ?? 0));
      const cogs  = Math.abs(Number(rr.cogs_per_unit ?? 0));
      const lot = r.lot_number ?? "—";

      // Actual $ flow: use total_price when available, fallback to qty*cogs
      let valDelta: number;
      if (tp > 0) {
        valDelta = r.type === "In" ? tp : -tp;
      } else if (cogs > 0) {
        valDelta = delta * cogs;
      } else {
        valDelta = 0;
      }

      if (!map.has(r.material)) {
        map.set(r.material, {
          material: r.material, inQty: 0, outQty: 0,
          inValue: 0, unit: r.unit ?? "lbs", lots: new Map(),
        });
      }
      const cur = map.get(r.material)!;
      if (r.type === "In") {
        cur.inQty += qty;
        cur.inValue += valDelta;
      } else {
        cur.outQty += qty;
      }

      const lotCur = cur.lots.get(lot) ?? { qty: 0, value: 0, unit: r.unit ?? "lbs" };
      lotCur.qty += delta;
      lotCur.value += valDelta;
      cur.lots.set(lot, lotCur);
    }

    return [...map.values()]
      .map(m => ({ ...m, netQty: m.inQty - m.outQty }))
      .filter(m => m.netQty > 0)
      .sort((a, b) => a.material.localeCompare(b.material));
  }, [movements]);

  const shown = filterMaterial === "all"
    ? inventory
    : inventory.filter(m => m.material === filterMaterial);

  // Actual monetized value per lot: sum of real $ flows (In − Out), not qty × single price.
  // Matches Excel logic: "$/unidad = $ en stock ÷ unidades en stock".
  const lotValue = (m: { lots: Map<string, { qty: number; value: number; unit: string }> }) =>
    [...m.lots.values()].reduce((s, l) => s + (l.qty > 0 ? l.value : 0), 0);
  const totalValue = shown.reduce((s, m) => s + lotValue(m), 0);

  const totalIn  = movements.filter(r => r.type === "In").length;
  const totalOut = movements.filter(r => r.type === "Out").length;

  return (
    <div className="space-y-5">
      <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
        <div className="rounded-2xl border border-border bg-card p-4 shadow-sm">
          <p className="text-[10px] uppercase tracking-wide text-muted-foreground font-semibold mb-1">Active materials</p>
          <p className="text-2xl font-bold font-mono" style={{ color:"#1C2340" }}>{inventory.length}</p>
        </div>
        <div className="rounded-2xl border border-border bg-card p-4 shadow-sm">
          <p className="text-[10px] uppercase tracking-wide text-muted-foreground font-semibold mb-1">Total movements</p>
          <p className="text-2xl font-bold font-mono" style={{ color:"#1C2340" }}>{movements.length.toLocaleString()}</p>
          <p className="text-[10px] text-muted-foreground">{totalIn} in · {totalOut} out</p>
        </div>
        <div className="rounded-2xl border border-border bg-card p-4 shadow-sm">
          <p className="text-[10px] uppercase tracking-wide text-muted-foreground font-semibold mb-1">Pending received</p>
          <p className="text-2xl font-bold font-mono text-orange-600">
            {movements.filter(r => !(r as any).received && (r as any).estimated_receive_date).length}
          </p>
          <p className="text-[10px] text-muted-foreground">with est. date, not yet ticked</p>
        </div>
        <div className="rounded-2xl border border-border bg-card p-4 shadow-sm">
          <p className="text-[10px] uppercase tracking-wide text-muted-foreground font-semibold mb-1">Inventory value (est.)</p>
          <p className="text-2xl font-bold font-mono" style={{ color:"#A3224A" }}>
            ${Math.round(totalValue).toLocaleString()}
          </p>
          <p className="text-[10px] text-muted-foreground">where COGS available</p>
        </div>
      </div>

      <div className="flex items-center gap-2">
        <select value={filterMaterial} onChange={e => setFilterMaterial(e.target.value)}
          className="rounded-lg border border-border bg-background px-2 py-1 text-xs focus:outline-none">
          <option value="all">All materials</option>
          {materials.map(m => <option key={m} value={m}>{m}</option>)}
        </select>
        <span className="text-xs text-muted-foreground">{shown.length} materials with stock</span>
      </div>

      {/* ── Payment tracking ── */}
      {(() => {
        const allMovs = movements as any[];
        // Payment bucket date: paid → actual (fallback movement), pending → estimated (fallback movement)
        const payDate = (m:any): string =>
          (m.paid ? (m.actual_payment_date ?? m.movement_date) : (m.estimated_payment_date ?? m.movement_date)) ?? '';
        // Only payments from 2026 onwards (older I&P history is kept in the DB but hidden here)
        const rr = allMovs.filter(m => payDate(m) >= '2026-01');
        // Monthly paid vs pending (bucketed by payment date)
        const monthly: Record<string,{paid:number;pending:number}> = {};
        for (const m of rr) {
          const mon = payDate(m).slice(0,7);
          if (!mon) continue;
          const cost = (Number(m.total_price ?? 0)) + (Number(m.shipping_price ?? 0)) + (Number(m.other_costs ?? 0));
          if (!monthly[mon]) monthly[mon] = {paid:0,pending:0};
          if (m.paid) monthly[mon].paid += cost;
          else monthly[mon].pending += cost;
        }
        const months = Object.keys(monthly).sort().reverse();
        // Pending: unpaid with est. payment date
        const pending = rr
          .filter(m => !m.paid && m.estimated_payment_date)
          .sort((a,b) => a.estimated_payment_date.localeCompare(b.estimated_payment_date));
        const totalPending = rr.filter(m => !m.paid).reduce((s,m) => s + Number(m.total_price ?? 0) + Number(m.shipping_price ?? 0) + Number(m.other_costs ?? 0), 0);
        const totalPaid    = rr.filter(m =>  m.paid).reduce((s,m) => s + Number(m.total_price ?? 0) + Number(m.shipping_price ?? 0) + Number(m.other_costs ?? 0), 0);
        return (
          <div className="space-y-4">
            {/* KPIs */}
            <div className="grid grid-cols-3 gap-3">
              <div className="rounded-2xl border border-border bg-card p-4 shadow-sm">
                <p className="text-[10px] uppercase tracking-wide text-muted-foreground font-semibold mb-1">Total Paid <span className="normal-case">(2026+)</span></p>
                <p className="text-xl font-bold font-mono text-emerald-600">${Math.round(totalPaid).toLocaleString()}</p>
              </div>
              <div className="rounded-2xl border border-orange-200 bg-orange-50 p-4 shadow-sm">
                <p className="text-[10px] uppercase tracking-wide text-muted-foreground font-semibold mb-1">Pending Payment <span className="normal-case">(2026+)</span></p>
                <p className="text-xl font-bold font-mono text-orange-600">${Math.round(totalPending).toLocaleString()}</p>
                <p className="text-[10px] text-muted-foreground">{rr.filter(m=>!m.paid).length} movements</p>
              </div>
              <div className="rounded-2xl border border-border bg-card p-4 shadow-sm">
                <p className="text-[10px] uppercase tracking-wide text-muted-foreground font-semibold mb-1">Next due</p>
                <p className="text-sm font-bold font-mono" style={{color:"#1C2340"}}>
                  {pending[0]?.estimated_payment_date ?? "—"}
                </p>
              </div>
            </div>
            {/* Monthly paid vs pending */}
            <div className="rounded-2xl border border-border bg-card shadow-sm overflow-hidden">
              <div className="px-5 py-3 border-b border-border bg-muted/30">
                <p className="text-sm font-bold" style={{color:"#1C2340"}}>Monthly payments — paid vs pending</p>
                <p className="text-[11px] text-muted-foreground">From 2026 onwards · bucketed by payment date</p>
              </div>
              <table className="w-full text-xs">
                <thead>
                  <tr className="text-[11px] uppercase tracking-wide text-muted-foreground bg-muted/20 border-b border-border">
                    <th className="px-4 py-2.5 text-left">Month</th>
                    <th className="px-4 py-2.5 text-right text-emerald-700">Paid</th>
                    <th className="px-4 py-2.5 text-right text-orange-600">Pending</th>
                    <th className="px-4 py-2.5 text-right">Total</th>
                  </tr>
                </thead>
                <tbody>
                  {months.length === 0 && (
                    <tr><td colSpan={4} className="px-4 py-6 text-center text-muted-foreground">No payments recorded from 2026 onwards yet.</td></tr>
                  )}
                  {months.map(mon => (
                    <tr key={mon} className="border-t border-border/60 hover:bg-muted/20">
                      <td className="px-4 py-1.5 font-semibold" style={{color:"#1C2340"}}>{mon}</td>
                      <td className="px-4 py-1.5 text-right font-mono text-emerald-600">
                        {monthly[mon].paid > 0 ? `$${Math.round(monthly[mon].paid).toLocaleString()}` : "—"}
                      </td>
                      <td className="px-4 py-1.5 text-right font-mono text-orange-600">
                        {monthly[mon].pending > 0 ? `$${Math.round(monthly[mon].pending).toLocaleString()}` : "—"}
                      </td>
                      <td className="px-4 py-1.5 text-right font-mono text-muted-foreground">
                        ${Math.round(monthly[mon].paid + monthly[mon].pending).toLocaleString()}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            {/* Weekly pending */}
            {pending.length > 0 && (
              <div className="rounded-2xl border border-orange-200 bg-card shadow-sm overflow-hidden">
                <div className="px-5 py-3 border-b border-orange-200 bg-orange-50/40">
                  <p className="text-sm font-bold text-orange-700">Pending payments — by due date ({pending.length} movements)</p>
                </div>
                <table className="w-full text-xs">
                  <thead>
                    <tr className="text-[11px] uppercase tracking-wide text-muted-foreground bg-muted/20 border-b border-border">
                      <th className="px-4 py-2.5 text-left">Due date</th>
                      <th className="px-4 py-2.5 text-left">Material</th>
                      <th className="px-4 py-2.5 text-left">Vendor</th>
                      <th className="px-4 py-2.5 text-right">Qty</th>
                      <th className="px-4 py-2.5 text-right">Amount</th>
                    </tr>
                  </thead>
                  <tbody>
                    {pending.slice(0,20).map((m:any) => {
                      const daysLeft = Math.ceil((new Date(m.estimated_payment_date).getTime()-Date.now())/86400000);
                      const color = daysLeft < 0 ? "text-red-600" : daysLeft <= 7 ? "text-orange-600" : "text-muted-foreground";
                      return (
                        <tr key={m.id} className="border-t border-border/60 hover:bg-muted/20">
                          <td className={`px-4 py-1.5 font-mono font-semibold ${color}`}>
                            {m.estimated_payment_date}
                            {daysLeft < 0 && <span className="ml-1 text-[9px]">({Math.abs(daysLeft)}d late)</span>}
                            {daysLeft >= 0 && daysLeft <= 7 && <span className="ml-1 text-[9px]">({daysLeft}d)</span>}
                          </td>
                          <td className="px-4 py-1.5 font-semibold" style={{color:"#1C2340"}}>{m.material}</td>
                          <td className="px-4 py-1.5 text-muted-foreground">{m.vendor ?? "—"}</td>
                          <td className="px-4 py-1.5 text-right font-mono">{Number(m.quantity).toLocaleString()} {m.unit}</td>
                          <td className="px-4 py-1.5 text-right font-mono text-orange-700">
                            {(m.total_price || m.shipping_price || m.other_costs)
                            ? `$${Math.round(Number(m.total_price??0)+Number(m.shipping_price??0)+Number(m.other_costs??0)).toLocaleString()}`
                            : "—"}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        );
      })()}

      <div className="overflow-x-auto rounded-2xl border border-border bg-card shadow-sm">
        <div className="px-5 py-3 border-b border-border bg-muted/30">
          <p className="text-sm font-bold" style={{ color:"#1C2340" }}>Stock por material y lote</p>
          <p className="text-xs text-muted-foreground">Saldo neto de movimientos recibidos · solo lotes con unidades &gt; 0</p>
        </div>
        <table className="w-full text-xs min-w-max">
          <thead>
            <tr className="text-[11px] uppercase tracking-wide text-muted-foreground bg-muted/20 border-b border-border">
              <th className="px-4 py-2.5 text-left">Material</th>
              <th className="px-4 py-2.5 text-left">Lote</th>
              <th className="px-4 py-2.5 text-right">Cantidad</th>
              <th className="px-4 py-2.5 text-right">Monetizado</th>
              <th className="px-4 py-2.5 text-right">Precio / unidad</th>
            </tr>
          </thead>
          <tbody>
            {shown.length === 0 ? (
              <tr><td colSpan={5} className="p-8 text-center text-muted-foreground">No stock data yet</td></tr>
            ) : shown.map(m => {
              const value   = lotValue(m);
              const effCogs = m.netQty > 0 ? value / m.netQty : 0;
              const lots    = [...m.lots.entries()].filter(([, v]) => v.qty > 0);
              return (
                <React.Fragment key={m.material}>
                  <tr className="border-t-2 border-border bg-muted/10 font-semibold">
                    <td className="px-4 py-2" style={{ color:"#1C2340" }}>{m.material}</td>
                    <td className="px-4 py-2 text-muted-foreground text-[10px]">
                      {lots.length} lote{lots.length !== 1 ? "s" : ""}
                    </td>
                    <td className="px-4 py-2 text-right font-mono">{m.netQty.toLocaleString()} <span className="text-[10px] text-muted-foreground">{m.unit}</span></td>
                    <td className="px-4 py-2 text-right font-mono font-bold" style={{ color:"#A3224A" }}>
                      {value > 0 ? `$${Math.round(value).toLocaleString()}` : "—"}
                    </td>
                    <td className="px-4 py-2 text-right font-mono">
                      {effCogs > 0 ? `$${effCogs.toFixed(4)}` : "—"}
                    </td>
                  </tr>
                  {lots.map(([lot, v]) => {
                    const ppu = v.qty > 0 ? v.value / v.qty : 0;
                    return (
                    <tr key={`${m.material}|${lot}`} className="border-t border-border/40 hover:bg-muted/20">
                      <td className="px-4 py-1.5 text-muted-foreground pl-8 text-[10px]">↳</td>
                      <td className="px-4 py-1.5 font-mono" style={{ color:"#A3224A" }}>{lot}</td>
                      <td className="px-4 py-1.5 text-right font-mono">{v.qty.toLocaleString()} <span className="text-[10px] text-muted-foreground">{v.unit}</span></td>
                      <td className="px-4 py-1.5 text-right font-mono text-muted-foreground">
                        {v.value !== 0 ? `$${Math.round(v.value).toLocaleString()}` : "—"}
                      </td>
                      <td className="px-4 py-1.5 text-right font-mono text-muted-foreground">
                        {ppu > 0 ? `$${ppu.toFixed(4)}` : "—"}
                      </td>
                    </tr>
                    );
                  })}
                </React.Fragment>
              );
            })}
          </tbody>
          <tfoot>
            <tr style={{ backgroundColor:"#1C2340", color:"#fff" }}>
              <td className="px-4 py-2 font-semibold text-xs" colSpan={3}>TOTAL INVENTORY VALUE</td>
              <td className="px-4 py-2 text-right font-mono font-bold text-emerald-400">
                ${Math.round(totalValue).toLocaleString()}
              </td>
              <td></td>
            </tr>
          </tfoot>
        </table>
      </div>

      <IPHistoryTable movements={movements} />
    </div>
  );
}
// ─── BOM constants (from COGS Simulator · Source: Super BOM Consolidado) ─────
const UNITS_PER_CASE = 8;
// ─── FP Transfer Form ─────────────────────────────────────────────────────────
function FPTransferForm({ fpMovements, onAdded }: { fpMovements: FPRow[]; onAdded: () => void }) {
  const [form, setForm] = useState({
    date: ymd(), sku: "XD" as SKU, lot: "", cases: "",
    from_wh: "Heinlein", to_wh: "Lineage Newark", freight_per_case: "", notes: "",
  });
  const [saving, setSaving] = useState(false);
  const inp = "rounded-lg border border-border bg-background px-3 py-1.5 text-sm w-full focus:outline-none focus:ring-2 focus:ring-primary/30";
  const Lbl = ({ children }: { children: React.ReactNode }) => (
    <label className="text-[10px] uppercase tracking-wide text-muted-foreground font-semibold">{children}</label>
  );

  const lotCogs = useMemo(() => {
    if (!form.lot) return null;
    const match = fpMovements.find(m => m.lot_number === form.lot && m.type === "In");
    return (match as any)?.cogs_per_case ?? null;
  }, [form.lot, fpMovements]);

  const freight = parseFloat(form.freight_per_case) || 0;
  const newCogs = lotCogs != null ? lotCogs + freight : null;

  async function save() {
    if (!form.sku || !form.cases || !form.lot) { toast.error("SKU, lot and cases required"); return; }
    if (!form.from_wh || !form.to_wh) { toast.error("From and To warehouses required"); return; }
    if (form.from_wh === form.to_wh) { toast.error("From and To warehouses must be different"); return; }
    setSaving(true);

    const cases = Number(form.cases);
    const noteBase = `Transfer ${form.from_wh} → ${form.to_wh}${form.notes ? " · " + form.notes : ""}`;

    const { error: e1 } = await supabase.from("fp_movements").insert({
      movement_date: form.date, type: "Out" as const, sku: form.sku, cases,
      warehouse: form.from_wh as Warehouse, lot_number: form.lot,
      concept: "Transfer" as const, cogs_per_case: lotCogs ?? null, notes: noteBase,
    });
    if (e1) { toast.error(e1.message); setSaving(false); return; }

    const { error: e2 } = await supabase.from("fp_movements").insert({
      movement_date: form.date, type: "In" as const, sku: form.sku, cases,
      warehouse: form.to_wh as Warehouse, lot_number: form.lot,
      concept: "Transfer" as const, cogs_per_case: newCogs ?? lotCogs ?? null,
      notes: noteBase + (freight > 0 ? ` · freight $${freight.toFixed(2)}/case` : ""),
    });
    if (e2) { toast.error(e2.message); setSaving(false); return; }

    setSaving(false);
    toast.success(`Transfer saved · ${cases} cases ${form.sku} · ${form.from_wh} → ${form.to_wh}`);
    setForm(f => ({ ...f, lot: "", cases: "", freight_per_case: "", notes: "" }));
    onAdded();
  }

  const FP_WAREHOUSES_ALL = ["Heinlein","Lineage Newark","Cold Chain","Empire","OOE","FreezPak"];

  return (
    <div className="rounded-2xl border border-border bg-card shadow-sm p-5">
      <h3 className="text-sm font-bold mb-1" style={{ color:"#1C2340" }}>FP Transfer between warehouses</h3>
      <p className="text-xs text-muted-foreground mb-4">Creates one OUT + one IN movement · COGS carries over (+ freight if entered)</p>
      <div className="grid grid-cols-2 md:grid-cols-4 gap-3 mb-3">
        <div><Lbl>Date</Lbl>
          <input type="date" className={`${inp} mt-1`} value={form.date}
            onChange={e => setForm(f => ({ ...f, date: e.target.value }))} /></div>
        <div><Lbl>SKU</Lbl>
          <select className={`${inp} mt-1`} value={form.sku}
            onChange={e => setForm(f => ({ ...f, sku: e.target.value as SKU, lot: "" }))}>
            {SKUS.map(s => <option key={s} value={s}>{s}</option>)}
          </select></div>
        <div><Lbl>Lot #</Lbl>
          <input className={`${inp} mt-1 font-mono`} value={form.lot}
            onChange={e => setForm(f => ({ ...f, lot: e.target.value }))}
            placeholder="Type or paste lot" /></div>
        <div><Lbl>Cases *</Lbl>
          <input type="number" className={`${inp} mt-1 font-mono`} value={form.cases}
            onChange={e => setForm(f => ({ ...f, cases: e.target.value }))} /></div>
      </div>
      <div className="grid grid-cols-2 md:grid-cols-4 gap-3 mb-3">
        <div><Lbl>From warehouse</Lbl>
          <select className={`${inp} mt-1`} value={form.from_wh}
            onChange={e => setForm(f => ({ ...f, from_wh: e.target.value }))}>
            {FP_WAREHOUSES_ALL.map(w => <option key={w} value={w}>{w}</option>)}
          </select></div>
        <div><Lbl>To warehouse</Lbl>
          <select className={`${inp} mt-1`} value={form.to_wh}
            onChange={e => setForm(f => ({ ...f, to_wh: e.target.value }))}>
            {FP_WAREHOUSES_ALL.map(w => <option key={w} value={w}>{w}</option>)}
          </select></div>
        <div><Lbl>Freight/case ($) · optional</Lbl>
          <input type="number" step="0.01" className={`${inp} mt-1 font-mono`}
            value={form.freight_per_case} placeholder="0.00"
            onChange={e => setForm(f => ({ ...f, freight_per_case: e.target.value }))} /></div>
        <div><Lbl>Notes</Lbl>
          <input className={`${inp} mt-1`} value={form.notes}
            onChange={e => setForm(f => ({ ...f, notes: e.target.value }))} placeholder="Optional" /></div>
      </div>
      {form.lot && (
        <div className="mb-4 rounded-xl bg-muted/30 border border-border px-4 py-2.5 flex gap-6 text-xs">
          <span>Source COGS: <span className="font-mono font-bold" style={{ color:"#1C2340" }}>
            {lotCogs != null ? `$${lotCogs.toFixed(2)}/case` : "—"}
          </span></span>
          {freight > 0 && <span>+ Freight: <span className="font-mono font-bold text-orange-600">${freight.toFixed(2)}/case</span></span>}
          {newCogs != null && <span className="ml-auto font-semibold">COGS at destination: <span className="font-mono text-emerald-700">${newCogs.toFixed(2)}/case</span></span>}
        </div>
      )}
      <button onClick={save} disabled={saving}
        className="rounded-lg px-5 py-2 text-sm font-semibold text-white disabled:opacity-50"
        style={{ backgroundColor:"#1C2340" }}>
        {saving ? "Saving…" : `→ Transfer ${form.cases || "?"} cases ${form.sku} · ${form.from_wh} → ${form.to_wh}`}
      </button>
    </div>
  );
}

// ─── IP Historical Inventory ─────────────────────────────────────────────────
/** Shared computation: closing stock per month from ip_movements.
 *  Used by IPHistoryTable AND ipHistoricalStock so they produce IDENTICAL results.
 *  stockView: "ordered" counts all In, "received" only received, etc. */
function computeIpMonthlyStock(
  movements: IPRow[],
  stockView: "ordered" | "received" | "paid" | "both" = "ordered",
): { month: string; units: Record<string, number>; value: Record<string, number> }[] {
  const allMats = [...new Set(movements.map(r => r.material))];
  const mList = [...new Set(movements.map(m => m.movement_date.slice(0, 7)))].sort();
  const balance: Record<string, number> = {};
  const valueBalance: Record<string, number> = {};
  allMats.forEach(s => { balance[s] = 0; valueBalance[s] = 0; });

  const passes = (mv: any) => {
    if (stockView === "ordered" || mv.type !== "In") return true;
    const rc = mv.received ?? false, pd = mv.paid ?? false;
    if (stockView === "received") return rc;
    if (stockView === "paid") return pd;
    return rc && pd;
  };

  const sorted = [...movements].sort((a, b) => a.movement_date.localeCompare(b.movement_date));
  let mi = 0;
  const snaps: { month: string; units: Record<string, number>; value: Record<string, number> }[] = [];

  for (const mv of sorted) {
    const mo = mv.movement_date.slice(0, 7);
    while (mi < mList.length && mList[mi] < mo) {
      snaps.push({ month: mList[mi], units: { ...balance }, value: { ...valueBalance } });
      mi++;
    }
    if (!passes(mv)) continue;
    const qty = Number(mv.quantity);
    const delta = mv.type === "In" ? qty : -qty;
    balance[mv.material] = (balance[mv.material] || 0) + delta;
    // Actual $ flow: prefer total_price, fallback to qty*cogs
    const tp   = Math.abs(Number((mv as any).total_price ?? 0));
    const cogs = Math.abs(Number((mv as any).cogs_per_unit ?? 0));
    let valDelta: number;
    if (tp > 0) { valDelta = mv.type === "In" ? tp : -tp; }
    else if (cogs > 0) { valDelta = delta * cogs; }
    else { valDelta = 0; }
    valueBalance[mv.material] = (valueBalance[mv.material] || 0) + valDelta;
  }
  if (mi < mList.length) {
    snaps.push({ month: mList[mi] ?? "", units: { ...balance }, value: { ...valueBalance } });
  }
  return snaps;
}

function IPHistoryTable({ movements }: { movements: IPRow[] }) {
  const [viewMode, setViewMode] = useState<"units"|"value">("units");
  const [filterMaterial, setFilterMaterial] = useState("all");
  const [stockView, setStockView] = useState<"ordered"|"received"|"paid"|"both">("ordered");

  const materials = useMemo(() => [...new Set(movements.map(r => r.material))].sort(), [movements]);

  const { monthList, history } = useMemo(() => {
    const allSnaps = computeIpMonthlyStock(movements, stockView);
    // Filter by material if needed
    const shown = filterMaterial === "all" ? null : [filterMaterial];
    const filtered = shown ? allSnaps.map(s => ({
      month: s.month,
      units: Object.fromEntries(Object.entries(s.units).filter(([k]) => shown.includes(k))),
      value: Object.fromEntries(Object.entries(s.value).filter(([k]) => shown.includes(k))),
    })) : allSnaps;
    const visible = filtered.filter(s => s.month >= "2025-07");
    return { monthList: visible.map(s => s.month), history: visible };
  }, [movements, filterMaterial, stockView]);

  const shownMaterials = filterMaterial === "all" ? materials : [filterMaterial];

  return (
    <div className="rounded-2xl border border-border bg-card shadow-sm overflow-hidden">
      <div className="px-5 py-3 border-b border-border bg-muted/30 flex items-center justify-between flex-wrap gap-3">
        <div>
          <p className="text-sm font-bold" style={{color:"#1C2340"}}>Inventory history — closing stock by month</p>
          <p className="text-xs text-muted-foreground">
            End-of-month balance · from Jul 2025 · {
              stockView === "ordered" ? "all ordered" :
              stockView === "received" ? "only received" :
              stockView === "paid" ? "only paid" : "received & paid"}
          </p>
          <div className="mt-2 flex gap-1 rounded-xl bg-muted p-1 w-fit">
            {([["ordered","Ordered"],["received","Received"],["paid","Paid"],["both","Recv+Paid"]] as const).map(([v,label])=>(
              <button key={v} onClick={()=>setStockView(v)}
                className={`rounded-lg px-2.5 py-1 text-[11px] font-semibold ${stockView===v?"text-white":"text-muted-foreground"}`}
                style={stockView===v?{backgroundColor:"#1C2340"}:{}}>{label}</button>
            ))}
          </div>
        </div>
        <div className="flex gap-2 flex-wrap">
          <select value={filterMaterial} onChange={e => setFilterMaterial(e.target.value)}
            className="rounded-lg border border-border bg-background px-2 py-1 text-xs focus:outline-none">
            <option value="all">All materials</option>
            {materials.map(m => <option key={m} value={m}>{m}</option>)}
          </select>
          <div className="flex gap-1 rounded-xl bg-muted p-1">
            {(["units","value"] as const).map(m => (
              <button key={m} onClick={() => setViewMode(m)}
                className={`rounded-lg px-3 py-1 text-xs font-semibold transition-colors ${viewMode===m ? "text-white shadow-sm" : "text-muted-foreground"}`}
                style={viewMode===m ? {backgroundColor:"#1C2340"} : {}}>
                {m === "units" ? "Units" : "$ Value"}
              </button>
            ))}
          </div>
        </div>
      </div>
      <div className="overflow-x-auto">
        <table className="w-full text-xs min-w-max">
          <thead>
            <tr className="text-[10px] uppercase tracking-wide text-muted-foreground bg-muted/20 border-b border-border">
              <th className="px-4 py-2 text-left sticky left-0 bg-muted/20">Material</th>
              {monthList.map(m => (
                <th key={m} className="px-3 py-2 text-right whitespace-nowrap">{m.slice(2).replace("-","/")}</th>
              ))}
            </tr>
          </thead>
          <tbody>
            {shownMaterials.map(mat => (
              <tr key={mat} className="border-t border-border/40 hover:bg-muted/20">
                <td className="px-4 py-1.5 font-semibold sticky left-0 bg-card" style={{color:"#1C2340"}}>{mat}</td>
                {history.map(snap => {
                  const val = viewMode === "units" ? snap.units[mat] || 0 : snap.value[mat] || 0;
                  return (
                    <td key={snap.month} className={`px-3 py-1.5 text-right font-mono ${val < 0 ? "text-red-600 font-semibold" : ""}`}>
                      {viewMode === "units"
                        ? (val || 0).toLocaleString()
                        : val ? `$${Math.round(val).toLocaleString()}` : "—"
                      }
                    </td>
                  );
                })}
              </tr>
            ))}
          </tbody>
          {filterMaterial === "all" && (
            <tfoot>
              <tr style={{backgroundColor:"#1C2340", color:"#fff"}}>
                <td className="px-4 py-2 font-semibold text-xs sticky left-0" style={{backgroundColor:"#1C2340"}}>TOTAL VALUE</td>
                {history.map(snap => {
                  const total = materials.reduce((s, m) => s + (snap.value[m] || 0), 0);
                  return (
                    <td key={snap.month} className="px-3 py-2 text-right font-mono font-bold text-emerald-400">
                      {total ? `$${Math.round(total).toLocaleString()}` : "—"}
                    </td>
                  );
                })}
              </tr>
            </tfoot>
          )}
        </table>
      </div>
    </div>
  );
}
// ─── Production Tab ───────────────────────────────────────────────────────────

// ─── Production Tab (v3 · por SKU / global · BOM ops_bom · lotes reales + costo editable) ─
const prodBatchId = () => "b" + Date.now().toString(36);
const prodBatchOf = (notes: string | null): string | null => { const m = (notes || "").match(/#(b[a-z0-9]+)/i); return m ? m[1] : null; };
// BOM/Procurement material name (ops_bom) → I&P inventory name (ip_movements). Only differing names.
const IP_ALIAS: Record<string, string> = {
  "IQF Raspberries": "IQF Rasp",
  "Choc Extra Dark (Revere 70%)": "Choc Ex Dark",
  "Choc Dark (Duluth)": "Choc Dark",
  "Choc Milk (Valcour)": "Choc Milk",
  "Choc White (Corinthian)": "Choc White",
  "Matcha Powder": "Matcha",
  "Sealers (Momar)": "Sealers",
  "Master Cases (8u)": "Cases",
  "Cup - Extra Dark": "Cup ED",
  "Cup - Pistachio & White": "Cup P&W",
  "Cup - Hazelnut & Milk": "Cup H&M",
  "Cup - White & Milk": "Cup W&M",
  "Cup - White & Dark": "Cup W&D",
  "Cup - Matcha & White": "Cup Matcha",
  "Lid - Extra Dark": "Lid ED",
  "Lid - Pistachio & White": "Lid P&W",
  "Lid - Hazelnut & Milk": "Lid H&M",
  "Lid - White & Milk": "Lid W&M",
  "Lid - White & Dark": "Lid W&D",
  "Lid - Matcha & White": "Lid Matcha",
};
const PROD_INP = "rounded-lg border border-border bg-background px-2 py-1 text-sm focus:outline-none focus:ring-2 focus:ring-primary/30";
const PACK_RE = /(cup|lid|sealer|case)/i;

type LotAlloc = { lot: string; qty: number; cost: number };
type MixRow = { lot: string; qty: string; cost: string };
type MatLine = {
  material: string; unit: string; bomPerCase: number;
  realQty: string;
  lotMode: "single" | "mix";
  singleLot: string; singleCost: string;
  mixRows: MixRow[];
  comment: string;
};
type LotInfo = { lot: string; qty: number; cost: number | null; firstDate: string | null };

function blankLine(material: string, unit: string, bomPerCase: number): MatLine {
  return { material, unit, bomPerCase, realQty: "", lotMode: "single",
    singleLot: "", singleCost: "", mixRows: [{ lot: "", qty: "", cost: "" }], comment: "" };
}
function lineAllocs(l: MatLine, autoCost: (m: string, lot: string) => number | null): LotAlloc[] {
  if (l.lotMode === "single") {
    if (!l.singleLot) return [];
    const qty = Number(l.realQty) || 0;
    const cost = l.singleCost !== "" ? Number(l.singleCost) : (autoCost(l.material, l.singleLot) ?? 0);
    return [{ lot: l.singleLot, qty, cost }];
  }
  return l.mixRows.filter(r => r.lot && Number(r.qty) > 0).map(r => ({
    lot: r.lot, qty: Number(r.qty),
    cost: r.cost !== "" ? Number(r.cost) : (autoCost(l.material, r.lot) ?? 0),
  }));
}
const allocsValue = (a: LotAlloc[]) => a.reduce((s, x) => s + x.qty * x.cost, 0);
const allocsQty = (a: LotAlloc[]) => a.reduce((s, x) => s + x.qty, 0);

function LotPicker({ value, lots, onChange, placeholder }: {
  value: string; lots: LotInfo[]; onChange: (lot: string) => void; placeholder?: string;
}) {
  const [open, setOpen] = useState(false);
  const sel = lots.find(l => l.lot === value);
  const label = value ? `${value}${sel && sel.cost != null ? ` · $${sel.cost.toFixed(4)}` : ""}` : (placeholder ?? "— elegí lote —");
  return (
    <div className="relative">
      <button type="button" onClick={() => setOpen(o => !o)}
        className={`${PROD_INP} min-w-[190px] text-left flex items-center justify-between gap-2`}>
        <span className={value ? "font-mono text-xs" : "text-muted-foreground"}>{label}</span>
        <span className="text-muted-foreground text-[10px]">▾</span>
      </button>
      {open && (
        <div className="mt-1 rounded-lg border border-border bg-card shadow-lg max-h-56 overflow-y-auto">
          {lots.length === 0 && <div className="px-3 py-2 text-xs text-muted-foreground">Sin lotes con stock</div>}
          {value && <button type="button" onClick={() => { onChange(""); setOpen(false); }} className="w-full text-left px-3 py-1.5 text-[11px] hover:bg-muted text-muted-foreground border-b border-border/40">— limpiar —</button>}
          {lots.map((v, i) => (
            <button type="button" key={v.lot} onClick={() => { onChange(v.lot); setOpen(false); }}
              className={`w-full text-left px-3 py-1.5 text-[11px] hover:bg-muted flex justify-between gap-3 ${v.lot === value ? "bg-muted/60 font-semibold" : ""}`}>
              <span className="font-mono">{i + 1}. {v.lot}</span>
              <span className="text-muted-foreground font-mono">{v.qty.toLocaleString()} · {v.cost != null ? `$${v.cost.toFixed(4)}` : "s/cogs"}{v.firstDate ? ` · ${v.firstDate}` : ""}</span>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

function MatLineHead() {
  return (
    <thead>
      <tr className="text-[10px] uppercase tracking-wide text-muted-foreground border-b border-border/60">
        <th className="pb-1.5 text-left">Material</th>
        <th className="pb-1.5 px-1 text-right">Teórico</th>
        <th className="pb-1.5 px-1 text-right">Teó. c/scrap</th>
        <th className="pb-1.5 px-1 text-left">Real consumido</th>
        <th className="pb-1.5 px-1 text-right">Scrap real</th>
        <th className="pb-1.5 px-1 text-left">Lote</th>
        <th className="pb-1.5 px-1 text-left">Asignación</th>
        <th className="pb-1.5 px-1 text-right">$/unit</th>
        <th className="pb-1.5 px-1 text-right">Valor</th>
        <th className="pb-1.5 px-1 text-right">$/pote</th>
        <th className="pb-1.5 px-1 text-left">Coment.</th>
      </tr>
    </thead>
  );
}

function MatLineEditor({ line, teorico, teoricoScrap, potesTotal, onChange, lotsFor, autoCost }: {
  line: MatLine; teorico: number; teoricoScrap: number; potesTotal: number;
  onChange: (l: MatLine) => void; lotsFor: (m: string) => LotInfo[]; autoCost: (m: string, lot: string) => number | null;
}) {
  const lots = lotsFor(line.material);
  const allocs = lineAllocs(line, autoCost);
  const value = allocsValue(allocs);
  const sumQty = allocsQty(allocs);
  const real = Number(line.realQty) || 0;
  const scrap = real - teorico;
  const scrapPct = teorico > 0 ? (scrap / teorico) * 100 : 0;
  const unitCost = line.lotMode === "single" ? (allocs[0]?.cost ?? 0) : (sumQty > 0 ? value / sumQty : 0);
  const perPote = potesTotal > 0 ? value / potesTotal : 0;
  const set = (patch: Partial<MatLine>) => onChange({ ...line, ...patch });
  const pickSingle = (lot: string) => { const c = autoCost(line.material, lot); set({ singleLot: lot, singleCost: c != null ? String(c) : "" }); };
  const pickMix = (i: number, lot: string) => { const c = autoCost(line.material, lot); const m = [...line.mixRows]; m[i] = { ...m[i], lot, cost: c != null ? String(c) : "" }; set({ mixRows: m }); };
  const costMissing = line.singleLot !== "" && line.lotMode === "single" && line.singleCost === "";
  return (
    <tr className="border-t border-border/40 align-top">
      <td className="py-1 pr-2 font-semibold" style={{ color: "#1C2340" }}>{line.material}<div className="text-[10px] text-muted-foreground font-normal">{line.unit}</div></td>
      <td className="py-1 px-1 text-right font-mono text-xs text-muted-foreground">{teorico > 0 ? teorico.toFixed(1) : "—"}</td>
      <td className="py-1 px-1 text-right font-mono text-xs text-muted-foreground">{teoricoScrap > 0 ? teoricoScrap.toFixed(1) : "—"}</td>
      <td className="py-1 px-1"><input type="number" className={`${PROD_INP} w-24 text-right font-mono`} value={line.realQty} onChange={e => set({ realQty: e.target.value })} placeholder="0" /></td>
      <td className="py-1 px-1 text-right font-mono text-[11px]">
        {real > 0 && teorico > 0
          ? <span className={scrap > 0 ? "text-orange-600" : "text-emerald-600"}>{scrap > 0 ? "+" : ""}{scrap.toFixed(0)}<div className="text-[10px]">{scrap > 0 ? "+" : ""}{scrapPct.toFixed(1)}%</div></span>
          : <span className="text-muted-foreground">—</span>}
      </td>
      <td className="py-1 px-1">
        <select className={`${PROD_INP} w-24`} value={line.lotMode} onChange={e => set({ lotMode: e.target.value as any })}>
          <option value="single">Un lote</option><option value="mix">Mix</option>
        </select>
      </td>
      <td className="py-1 px-1">
        {line.lotMode === "single" && <LotPicker value={line.singleLot} lots={lots} onChange={pickSingle} />}
        {line.lotMode === "mix" && (
          <div className="space-y-1">
            {line.mixRows.map((r, i) => (
              <div key={i} className="flex gap-1 items-start">
                <LotPicker value={r.lot} lots={lots} placeholder="— lote —" onChange={lot => pickMix(i, lot)} />
                <input type="number" className={`${PROD_INP} w-16 text-right font-mono`} value={r.qty} onChange={e => { const m = [...line.mixRows]; m[i] = { ...m[i], qty: e.target.value }; set({ mixRows: m }); }} placeholder="qty" />
                <input type="number" step="0.0001" className={`${PROD_INP} w-20 text-right font-mono ${r.lot && r.cost === "" ? "border-red-400" : ""}`} value={r.cost} onChange={e => { const m = [...line.mixRows]; m[i] = { ...m[i], cost: e.target.value }; set({ mixRows: m }); }} placeholder="$/u" />
                <button onClick={() => { const m = line.mixRows.filter((_, j) => j !== i); set({ mixRows: m.length ? m : [{ lot: "", qty: "", cost: "" }] }); }} className="text-muted-foreground hover:text-red-600 text-xs mt-1.5">✕</button>
              </div>
            ))}
            <button onClick={() => set({ mixRows: [...line.mixRows, { lot: "", qty: "", cost: "" }] })} className="text-[10px] text-muted-foreground hover:text-foreground">+ lote</button>
            {real > 0 && Math.abs(sumQty - real) > 0.5 && <div className="text-[10px] text-orange-600">Σ lotes {sumQty.toLocaleString()} ≠ real {real.toLocaleString()}</div>}
          </div>
        )}
      </td>
      <td className="py-1 px-1 text-right">
        {line.lotMode === "single"
          ? <input type="number" step="0.0001" disabled={!line.singleLot} className={`${PROD_INP} w-20 text-right font-mono ${costMissing ? "border-red-400" : ""}`} value={line.singleCost} onChange={e => set({ singleCost: e.target.value })} placeholder="$/u" />
          : <span className="font-mono text-xs text-muted-foreground">{unitCost > 0 ? `$${unitCost.toFixed(4)}` : "—"}</span>}
      </td>
      <td className="py-1 px-1 text-right font-mono font-semibold" style={{ color: "#A3224A" }}>{value > 0 ? `$${value.toFixed(2)}` : "—"}</td>
      <td className="py-1 px-1 text-right font-mono text-xs text-emerald-700">{perPote > 0 ? `$${perPote.toFixed(4)}` : "—"}</td>
      <td className="py-1 px-1"><input className={`${PROD_INP} w-24`} value={line.comment} onChange={e => set({ comment: e.target.value })} placeholder="—" /></td>
    </tr>
  );
}

// ── Modo A · Producción por SKU ──
function BySkuForm({ bomQty, matsForSku, lotsFor, autoCost, unitFor, invName, factorFor, potes, tolling, onAdded, initial, editBatch, onCancelEdit }: {
  bomQty: Record<string, Record<string, number>>;
  matsForSku: (sku: string) => string[];
  lotsFor: (m: string) => LotInfo[]; autoCost: (m: string, lot: string) => number | null;
  unitFor: (m: string) => string; invName: (m: string) => string; factorFor: (m: string) => number;
  potes: number; tolling: number; onAdded: () => void;
  initial?: any; editBatch?: string | null; onCancelEdit?: () => void;
}) {
  const [runDate, setRunDate] = useState(ymd());
  const [sku, setSku] = useState<SKU>("XD");
  const [cases, setCases] = useState("");
  const [warehouse, setWarehouse] = useState<Warehouse>("Lineage Linden");
  const [mocs, setMocs] = useState<{ moc: string; cases: string; lot: string }[]>([{ moc: "", cases: "", lot: "" }]);
  const [tollingFee, setTollingFee] = useState(String(tolling));
  const [lines, setLines] = useState<MatLine[]>([]);
  const [saving, setSaving] = useState(false);
  const appliedRef = useRef<string | null>(null);
  const skipRebuild = useRef(false);

  useEffect(() => {
    if (skipRebuild.current) { skipRebuild.current = false; return; }
    if (editBatch) return;
    setLines(matsForSku(sku).map(m => blankLine(m, unitFor(m), Number(bomQty[sku]?.[m]) || 0)));
  }, [sku, bomQty, editBatch]);

  useEffect(() => {
    if (initial && initial.batch !== appliedRef.current) {
      appliedRef.current = initial.batch;
      skipRebuild.current = true;
      setRunDate(initial.runDate); setSku(initial.sku); setCases(initial.cases);
      setWarehouse(initial.warehouse); setMocs(initial.mocs); setLines(initial.lines);
    }
  }, [initial]);

  const nCases = Number(cases) || 0;
  const toll = Number(tollingFee) || 0;
  const potesTotal = nCases * potes;
  const mpTotal = useMemo(() => lines.reduce((s, l) => s + allocsValue(lineAllocs(l, autoCost)), 0), [lines, autoCost]);
  const cogsPerCase = nCases > 0 ? mpTotal / nCases + toll * potes : 0;
  const cogsPerPote = potes > 0 ? cogsPerCase / potes : 0;

  async function save() {
    if (nCases <= 0) { toast.error("Cargá cases producidas"); return; }
    const active = lines.filter(l => lineAllocs(l, autoCost).length > 0);
    if (!active.length) { toast.error("Cargá al menos un material consumido"); return; }
    setSaving(true);
    if (editBatch) {
      await supabase.from("fp_movements").delete().ilike("notes", `%#${editBatch}%`);
      await supabase.from("ip_movements").delete().ilike("notes", `%#${editBatch}%`);
      await supabase.from("production_runs").delete().ilike("notes", `%#${editBatch}%`);
    }
    const batch = prodBatchId();
    const facility: Facility = (FACILITIES as string[]).includes(warehouse) ? (warehouse as Facility) : "Heinlein";
    const mocRows = mocs.filter(m => Number(m.cases) > 0);
    const batches = mocRows.length ? mocRows.map(m => ({ moc: m.moc.trim(), cases: Number(m.cases), lot: m.lot.trim() })) : [{ moc: "", cases: nCases, lot: "" }];
    for (const b of batches) {
      const { error: runErr } = await supabase.from("production_runs").insert({
        run_date: runDate, facility, sku, cases_produced: b.cases,
        cogs_per_case: cogsPerCase, lot_number: (b.moc || null) as unknown as string,
        wh_lot: (b.lot || null) as any,
        notes: `${b.moc ? `MOC ${b.moc} · ` : ""}${b.lot ? `LOT ${b.lot} · ` : ""}#${batch}`,
      });
      if (runErr) { toast.error(runErr.message); setSaving(false); return; }
      const { error: fpErr } = await supabase.from("fp_movements").insert({
        movement_date: runDate, type: "In", sku, cases: b.cases, warehouse,
        lot_number: b.lot || b.moc || `MOC-${sku}-${batch}`, moc: b.moc || null, concept: "Production",
        cogs_per_case: cogsPerCase, notes: `Producción · ${sku} · ${b.cases} cases · #${batch}`,
      } as any);
      if (fpErr) { toast.error(fpErr.message); setSaving(false); return; }
    }
    const ipRows: any[] = [];
    for (const l of active) for (const a of lineAllocs(l, autoCost)) {
      if (a.qty <= 0) continue;
      ipRows.push({
        movement_date: runDate, type: "Out", material: invName(l.material),
        quantity: Math.round(a.qty * 100) / 100, unit: l.unit, warehouse,
        lot_number: a.lot, concept: "Consumption", cogs_per_unit: a.cost,
        notes: `Consumo · ${sku} · ${nCases} cases${l.comment ? ` · ${l.comment}` : ""} · #${batch}`,
      });
    }
    if (ipRows.length) { const { error } = await supabase.from("ip_movements").insert(ipRows); if (error) { toast.error(error.message); setSaving(false); return; } }
    toast.success(`${editBatch ? "Producción actualizada" : "Producción guardada"} · ${nCases} cases ${sku} · ${ipRows.length} IP OUT · $${cogsPerPote.toFixed(4)}/pote`);
    appliedRef.current = null;
    setCases(""); setMocs([{ moc: "", cases: "", lot: "" }]); setSaving(false);
    setLines(matsForSku(sku).map(m => blankLine(m, unitFor(m), Number(bomQty[sku]?.[m]) || 0)));
    onAdded();
  }

  return (
    <div className="rounded-2xl border border-border bg-card shadow-sm p-5 space-y-4">
      <p className="text-sm font-bold" style={{ color: "#1C2340" }}>Nueva producción · por SKU</p>
      <div className="grid grid-cols-2 md:grid-cols-5 gap-3">
        <div><label className="text-[10px] uppercase tracking-wide text-muted-foreground font-semibold">Fecha</label>
          <input type="date" className={`${PROD_INP} mt-1 w-full`} value={runDate} onChange={e => setRunDate(e.target.value)} /></div>
        <div><label className="text-[10px] uppercase tracking-wide text-muted-foreground font-semibold">SKU</label>
          <select className={`${PROD_INP} mt-1 w-full`} value={sku} onChange={e => setSku(e.target.value as SKU)}>
            {SKUS.map(s => <option key={s} value={s}>{s} ({SKU_ITEMS[s]})</option>)}
          </select></div>
        <div><label className="text-[10px] uppercase tracking-wide text-muted-foreground font-semibold">Cases producidas *</label>
          <input type="number" className={`${PROD_INP} mt-1 w-full font-mono`} value={cases} onChange={e => setCases(e.target.value)} /></div>
        <div><label className="text-[10px] uppercase tracking-wide text-muted-foreground font-semibold">Warehouse</label>
          <select className={`${PROD_INP} mt-1 w-full`} value={warehouse} onChange={e => setWarehouse(e.target.value as Warehouse)}>
            {WAREHOUSES.map(w => <option key={w} value={w}>{w}</option>)}
          </select></div>
        <div><label className="text-[10px] uppercase tracking-wide text-muted-foreground font-semibold">Tolling ($/pote)</label>
          <input type="number" step="0.01" className={`${PROD_INP} mt-1 w-full font-mono`} value={tollingFee} onChange={e => setTollingFee(e.target.value)} /></div>
      </div>

      <div>
        <p className="text-[10px] uppercase tracking-wide text-muted-foreground font-semibold mb-1">MOC (opcional · repartí las cases en uno o varios)</p>
        <div className="space-y-1">
          {mocs.map((m, i) => (
            <div key={i} className="flex items-center gap-2">
              <input className={`${PROD_INP} w-44`} value={m.moc} onChange={e => setMocs(p => p.map((x, j) => j === i ? { ...x, moc: e.target.value } : x))} placeholder="nombre MOC" />
              <input type="number" className={`${PROD_INP} w-28 text-right font-mono`} value={m.cases} onChange={e => setMocs(p => p.map((x, j) => j === i ? { ...x, cases: e.target.value } : x))} placeholder="cases" />
              <input className={`${PROD_INP} w-36 font-mono`} value={m.lot} onChange={e => setMocs(p => p.map((x, j) => j === i ? { ...x, lot: e.target.value } : x))} placeholder="LOT (warehouse)" />
              <button onClick={() => setMocs(p => { const n = p.filter((_, j) => j !== i); return n.length ? n : [{ moc: "", cases: "", lot: "" }]; })} className="text-muted-foreground hover:text-red-600 text-xs">✕</button>
            </div>
          ))}
          <button onClick={() => setMocs(p => [...p, { moc: "", cases: "", lot: "" }])} className="text-[10px] text-muted-foreground hover:text-foreground">+ MOC</button>
          {(() => { const sum = mocs.reduce((s, m) => s + (Number(m.cases) || 0), 0); return sum > 0 && Math.abs(sum - nCases) > 0.5 ? <span className="ml-2 text-[10px] text-orange-600">Σ MOC {sum.toLocaleString()} ≠ cases {nCases.toLocaleString()}</span> : null; })()}
        </div>
      </div>

      {nCases > 0 && (
        <div className="rounded-xl border border-border bg-muted/20 p-3 overflow-x-auto">
          <table className="w-full text-xs">
            <MatLineHead />
            <tbody>
              {lines.map((l, i) => (
                <MatLineEditor key={l.material} line={l} teorico={l.bomPerCase * nCases} teoricoScrap={l.bomPerCase * nCases * factorFor(l.material)} potesTotal={potesTotal}
                  onChange={nl => setLines(prev => prev.map((x, j) => j === i ? nl : x))} lotsFor={lotsFor} autoCost={autoCost} />
              ))}
              <tr className="border-t-2 border-border font-semibold bg-muted/10">
                <td className="py-1.5" colSpan={9} style={{ color: "#1C2340" }}>MP total + tolling (${toll.toFixed(2)}/pote × {potes})</td>
                <td className="py-1.5 px-1 text-right font-mono text-emerald-700">${cogsPerPote.toFixed(4)}/pote</td>
                <td></td>
              </tr>
            </tbody>
          </table>
        </div>
      )}

      <div className="flex items-center gap-3">
        <button onClick={save} disabled={saving} className="rounded-lg px-5 py-2 text-sm font-semibold text-white disabled:opacity-50" style={{ backgroundColor: "#A3224A" }}>
          {saving ? "Guardando…" : editBatch ? `✎ Actualizar · ${nCases || "?"} cases ${sku}` : `+ Guardar · ${nCases || "?"} cases ${sku} · $${cogsPerPote > 0 ? cogsPerPote.toFixed(4) : "?"}/pote`}
        </button>
        {editBatch && <button onClick={() => { appliedRef.current = null; onCancelEdit && onCancelEdit(); }} className="rounded-lg border border-border px-4 py-2 text-sm font-semibold hover:bg-muted">Cancelar</button>}
        <span className="text-xs text-muted-foreground">{editBatch ? "↳ Reemplaza los FP/IP de esta producción" : "↳ Crea 1 FP IN por MOC + N IP OUT (Consumption)"}</span>
      </div>
    </div>
  );
}

// ── Modo B · Producción global (absorción) ──
function GlobalForm({ bomQty, matsForSku, lotsFor, autoCost, unitFor, invName, factorFor, potes, tolling, onAdded, initial, editBatch, onCancelEdit }: {
  bomQty: Record<string, Record<string, number>>;
  matsForSku: (sku: string) => string[];
  lotsFor: (m: string) => LotInfo[]; autoCost: (m: string, lot: string) => number | null;
  unitFor: (m: string) => string; invName: (m: string) => string; factorFor: (m: string) => number;
  potes: number; tolling: number; onAdded: () => void;
  initial?: any; editBatch?: string | null; onCancelEdit?: () => void;
}) {
  const [runDate, setRunDate] = useState(ymd());
  const [warehouse, setWarehouse] = useState<Warehouse>("Lineage Linden");
  const [moc, setMoc] = useState("");
  const [tollingFee, setTollingFee] = useState(String(tolling));
  const [skuCases, setSkuCases] = useState<Record<string, string>>({});
  const [lineMap, setLineMap] = useState<Record<string, MatLine>>({});
  const [saving, setSaving] = useState(false);
  const appliedRef = useRef<string | null>(null);

  useEffect(() => {
    if (initial && initial.batch !== appliedRef.current) {
      appliedRef.current = initial.batch;
      setRunDate(initial.runDate); setWarehouse(initial.warehouse); setMoc(initial.moc);
      setSkuCases(initial.skuCases); setLineMap(initial.lineMap);
    }
  }, [initial]);

  const activeSkus = SKUS.filter(s => (Number(skuCases[s]) || 0) > 0);
  const skuCasesKey = activeSkus.map(s => `${s}:${skuCases[s]}`).join(",");
  const matsUnion = useMemo(() => { const set = new Set<string>(); activeSkus.forEach(s => matsForSku(s).forEach(m => set.add(m))); return [...set]; }, [skuCasesKey, bomQty]);
  const getLine = (m: string) => lineMap[m] ?? blankLine(m, unitFor(m), 0);
  const setLine = (m: string, nl: MatLine) => setLineMap(prev => ({ ...prev, [m]: nl }));
  const teoTotal = (m: string) => activeSkus.reduce((s, sk) => s + (Number(bomQty[sk]?.[m]) || 0) * (Number(skuCases[sk]) || 0), 0);
  const potesTotalAll = activeSkus.reduce((s, sk) => s + (Number(skuCases[sk]) || 0) * potes, 0);
  const toll = Number(tollingFee) || 0;

  const perSku = useMemo(() => {
    const out: Record<string, { absorbed: number; cases: number; cogsPerCase: number; cogsPerPote: number }> = {};
    for (const sk of activeSkus) {
      const cs = Number(skuCases[sk]) || 0;
      let absorbed = 0;
      for (const m of matsForSku(sk)) {
        const allocs = lineAllocs(getLine(m), autoCost);
        const realQ = allocsQty(allocs); const val = allocsValue(allocs);
        const wavg = realQ > 0 ? val / realQ : 0;
        const tt = teoTotal(m); const factor = tt > 0 ? realQ / tt : 0;
        absorbed += (Number(bomQty[sk]?.[m]) || 0) * cs * wavg * factor;
      }
      const cogsPerCase = cs > 0 ? absorbed / cs + toll * potes : 0;
      out[sk] = { absorbed, cases: cs, cogsPerCase, cogsPerPote: potes > 0 ? cogsPerCase / potes : 0 };
    }
    return out;
  }, [skuCasesKey, lineMap, bomQty, autoCost, tollingFee]);
  const grandMP = Object.values(perSku).reduce((s, x) => s + x.absorbed, 0);

  async function save() {
    if (!activeSkus.length) { toast.error("Cargá cases en al menos un SKU"); return; }
    const usedLines = matsUnion.map(getLine).filter(l => lineAllocs(l, autoCost).length > 0);
    if (!usedLines.length) { toast.error("Cargá al menos un material consumido"); return; }
    setSaving(true);
    if (editBatch) {
      await supabase.from("fp_movements").delete().ilike("notes", `%#${editBatch}%`);
      await supabase.from("ip_movements").delete().ilike("notes", `%#${editBatch}%`);
      await supabase.from("production_runs").delete().ilike("notes", `%#${editBatch}%`);
    }
    const batch = prodBatchId();
    const facility: Facility = (FACILITIES as string[]).includes(warehouse) ? (warehouse as Facility) : "Heinlein";
    for (const sk of activeSkus) {
      const info = perSku[sk];
      const { error: runErr } = await supabase.from("production_runs").insert({
        run_date: runDate, facility, sku: sk, cases_produced: info.cases,
        cogs_per_case: info.cogsPerCase, lot_number: (moc || null) as unknown as string,
        notes: `Global${moc ? ` · MOC ${moc}` : ""} · #${batch}`,
      });
      if (runErr) { toast.error(runErr.message); setSaving(false); return; }
      const { error: fpErr } = await supabase.from("fp_movements").insert({
        movement_date: runDate, type: "In", sku: sk, cases: info.cases, warehouse,
        lot_number: moc || `MOC-${sk}-${batch}`, moc: moc || null, concept: "Production",
        cogs_per_case: info.cogsPerCase, notes: `Producción global · ${sk} · ${info.cases} cases · #${batch}`,
      } as any);
      if (fpErr) { toast.error(fpErr.message); setSaving(false); return; }
    }
    const ipRows: any[] = [];
    for (const l of usedLines) for (const a of lineAllocs(l, autoCost)) {
      if (a.qty <= 0) continue;
      ipRows.push({
        movement_date: runDate, type: "Out", material: invName(l.material),
        quantity: Math.round(a.qty * 100) / 100, unit: l.unit, warehouse,
        lot_number: a.lot, concept: "Consumption", cogs_per_unit: a.cost,
        notes: `Consumo global${l.comment ? ` · ${l.comment}` : ""} · #${batch}`,
      });
    }
    if (ipRows.length) { const { error } = await supabase.from("ip_movements").insert(ipRows); if (error) { toast.error(error.message); setSaving(false); return; } }
    toast.success(`${editBatch ? "Producción global actualizada" : "Producción global"} · ${activeSkus.length} SKU · ${ipRows.length} IP OUT`);
    appliedRef.current = null;
    setSkuCases({}); setLineMap({}); setMoc(""); setSaving(false);
    onAdded();
  }

  return (
    <div className="rounded-2xl border border-border bg-card shadow-sm p-5 space-y-4">
      <p className="text-sm font-bold" style={{ color: "#1C2340" }}>Nueva producción · global (absorción)</p>
      <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
        <div><label className="text-[10px] uppercase tracking-wide text-muted-foreground font-semibold">Fecha</label>
          <input type="date" className={`${PROD_INP} mt-1 w-full`} value={runDate} onChange={e => setRunDate(e.target.value)} /></div>
        <div><label className="text-[10px] uppercase tracking-wide text-muted-foreground font-semibold">Warehouse</label>
          <select className={`${PROD_INP} mt-1 w-full`} value={warehouse} onChange={e => setWarehouse(e.target.value as Warehouse)}>
            {WAREHOUSES.map(w => <option key={w} value={w}>{w}</option>)}
          </select></div>
        <div><label className="text-[10px] uppercase tracking-wide text-muted-foreground font-semibold">MOC</label>
          <input className={`${PROD_INP} mt-1 w-full`} value={moc} onChange={e => setMoc(e.target.value)} placeholder="nombre MOC" /></div>
        <div><label className="text-[10px] uppercase tracking-wide text-muted-foreground font-semibold">Tolling ($/pote)</label>
          <input type="number" step="0.01" className={`${PROD_INP} mt-1 w-full font-mono`} value={tollingFee} onChange={e => setTollingFee(e.target.value)} /></div>
      </div>

      <div>
        <p className="text-[10px] uppercase tracking-wide text-muted-foreground font-semibold mb-1">Cases por SKU</p>
        <div className="flex flex-wrap gap-2">
          {SKUS.map(s => (
            <div key={s} className="flex items-center gap-1">
              <span className="text-xs font-semibold w-10" style={{ color: "#1C2340" }}>{s}</span>
              <input type="number" className={`${PROD_INP} w-24 text-right font-mono`} value={skuCases[s] ?? ""} onChange={e => setSkuCases(p => ({ ...p, [s]: e.target.value }))} placeholder="0" />
            </div>
          ))}
        </div>
      </div>

      {matsUnion.length > 0 && (
        <div className="rounded-xl border border-border bg-muted/20 p-3 overflow-x-auto">
          <table className="w-full text-xs">
            <MatLineHead />
            <tbody>
              {matsUnion.map(m => (
                <MatLineEditor key={m} line={getLine(m)} teorico={teoTotal(m)} teoricoScrap={teoTotal(m) * factorFor(m)} potesTotal={potesTotalAll}
                  onChange={nl => setLine(m, nl)} lotsFor={lotsFor} autoCost={autoCost} />
              ))}
            </tbody>
          </table>
        </div>
      )}

      {activeSkus.length > 0 && (
        <div className="rounded-xl border border-border bg-muted/10 p-3 overflow-x-auto">
          <p className="text-[10px] uppercase tracking-wide text-muted-foreground font-semibold mb-2">COGS por SKU (absorción)</p>
          <table className="w-full text-xs">
            <thead><tr className="text-[10px] uppercase tracking-wide text-muted-foreground border-b border-border/60">
              <th className="text-left pb-1">SKU</th><th className="text-right pb-1 px-2">Cases</th>
              <th className="text-right pb-1 px-2">MP absorbido</th><th className="text-right pb-1 px-2">COGS/pote</th><th className="text-right pb-1 px-2">COGS total</th>
            </tr></thead>
            <tbody>
              {activeSkus.map(s => { const i = perSku[s]; return (
                <tr key={s} className="border-t border-border/40">
                  <td className="py-1 font-semibold" style={{ color: "#1C2340" }}>{s}</td>
                  <td className="py-1 px-2 text-right font-mono">{i.cases.toLocaleString()}</td>
                  <td className="py-1 px-2 text-right font-mono">${Math.round(i.absorbed).toLocaleString()}</td>
                  <td className="py-1 px-2 text-right font-mono" style={{ color: "#A3224A" }}>${i.cogsPerPote.toFixed(4)}</td>
                  <td className="py-1 px-2 text-right font-mono text-emerald-700">${Math.round(i.cogsPerCase * i.cases).toLocaleString()}</td>
                </tr>); })}
              <tr className="border-t-2 border-border font-semibold">
                <td className="py-1.5" style={{ color: "#1C2340" }}>Total MP</td><td></td>
                <td className="py-1.5 px-2 text-right font-mono">${Math.round(grandMP).toLocaleString()}</td><td></td><td></td>
              </tr>
            </tbody>
          </table>
        </div>
      )}

      <div className="flex items-center gap-3">
        <button onClick={save} disabled={saving} className="rounded-lg px-5 py-2 text-sm font-semibold text-white disabled:opacity-50" style={{ backgroundColor: "#A3224A" }}>
          {saving ? "Guardando…" : editBatch ? `✎ Actualizar global · ${activeSkus.length} SKU` : `+ Guardar global · ${activeSkus.length} SKU`}
        </button>
        {editBatch && <button onClick={() => { appliedRef.current = null; onCancelEdit && onCancelEdit(); }} className="rounded-lg border border-border px-4 py-2 text-sm font-semibold hover:bg-muted">Cancelar</button>}
        <span className="text-xs text-muted-foreground">{editBatch ? "↳ Reemplaza los FP/IP de esta producción" : "↳ Crea N FP IN (1 por SKU) + IP OUT por material"}</span>
      </div>
    </div>
  );
}

// ── Historial ──
function ProductionHistory({ onEdit, reloadSignal }: { onEdit: (r: any) => void; reloadSignal: number }) {
  const [runs, setRuns] = useState<any[]>([]);
  const [loading, setLoading] = useState(true);
  const [confirmId, setConfirmId] = useState<string | null>(null);
  useEffect(() => { load(); }, [reloadSignal]);
  async function load() {
    const { data } = await supabase.from("production_runs").select("*").order("run_date", { ascending: false });
    setRuns(data ?? []); setLoading(false);
  }
  async function removeRun(r: any) {
    const batch = prodBatchOf(r.notes);
    if (batch) {
      await supabase.from("fp_movements").delete().ilike("notes", `%#${batch}%`);
      await supabase.from("ip_movements").delete().ilike("notes", `%#${batch}%`);
      await supabase.from("production_runs").delete().ilike("notes", `%#${batch}%`);
    } else {
      await supabase.from("fp_movements").delete().eq("lot_number", r.lot_number).eq("sku", r.sku).eq("movement_date", r.run_date).eq("type", "In");
      await supabase.from("production_runs").delete().eq("id", r.id);
    }
    setConfirmId(null); toast.success("Producción eliminada · FP + IP linkeados removidos"); load();
  }
  return (
    <div className="rounded-2xl border border-border bg-card shadow-sm overflow-hidden">
      <div className="px-5 py-3 border-b border-border bg-muted/30"><p className="text-sm font-semibold" style={{ color: "#1C2340" }}>Historial de producción</p></div>
      <table className="w-full text-sm">
        <thead><tr className="text-[11px] uppercase tracking-wide text-muted-foreground bg-muted/20 border-b border-border">
          <th className="px-4 py-2.5 text-left">Fecha</th><th className="px-4 py-2.5 text-left">Facility</th><th className="px-4 py-2.5 text-left">SKU</th>
          <th className="px-4 py-2.5 text-right">Cases</th><th className="px-4 py-2.5 text-right">COGS/pote</th><th className="px-4 py-2.5 text-right">Total COGS</th>
          <th className="px-4 py-2.5 text-left">MOC</th><th className="px-4 py-2.5 text-left">LOT</th><th className="px-4 py-2.5 text-left">Notas</th><th className="px-4 py-2.5 text-right">Acción</th>
        </tr></thead>
        <tbody>
          {loading ? <tr><td colSpan={10} className="p-8 text-center text-muted-foreground">Cargando…</td></tr>
            : runs.length === 0 ? <tr><td colSpan={10} className="p-8 text-center text-muted-foreground">Sin producciones aún</td></tr>
            : runs.map(r => (
              <tr key={r.id} className="border-t border-border/60 hover:bg-muted/20">
                <td className="px-4 py-1.5 font-mono text-xs">{r.run_date}</td>
                <td className="px-4 py-1.5 text-xs">{r.facility}</td>
                <td className="px-4 py-1.5 font-semibold" style={{ color: "#1C2340" }}>{r.sku}</td>
                <td className="px-4 py-1.5 text-right font-mono font-semibold">{Number(r.cases_produced).toLocaleString()}</td>
                <td className="px-4 py-1.5 text-right font-mono text-muted-foreground">${(Number(r.cogs_per_case) / 8).toFixed(4)}</td>
                <td className="px-4 py-1.5 text-right font-mono text-emerald-600">${Math.round(Number(r.cases_produced) * Number(r.cogs_per_case)).toLocaleString()}</td>
                <td className="px-4 py-1.5 font-mono text-xs" style={{ color: "#A3224A" }}>{r.lot_number ?? "—"}</td>
                <td className="px-4 py-1.5 font-mono text-xs" style={{ color: "#2563EB" }}>{(r as any).wh_lot ?? "—"}</td>
                <td className="px-4 py-1.5 text-xs text-muted-foreground">{r.notes ?? "—"}</td>
                <td className="px-4 py-1.5 text-right">
                  {confirmId === r.id ? (
                    <span className="flex items-center justify-end gap-1.5 text-xs">¿Borrar?
                      <button onClick={() => removeRun(r)} className="rounded bg-red-600 px-2 py-0.5 text-[10px] font-semibold text-white">Sí</button>
                      <button onClick={() => setConfirmId(null)} className="rounded border border-border px-2 py-0.5 text-[10px]">No</button>
                    </span>
                  ) : (
                    <span className="flex items-center justify-end gap-2">
                      <button onClick={() => onEdit(r)} className="text-muted-foreground hover:text-foreground" title="Editar">✎</button>
                      <button onClick={() => setConfirmId(r.id)} className="text-muted-foreground hover:text-red-600" title="Eliminar">🗑</button>
                    </span>
                  )}
                </td>
              </tr>
            ))}
        </tbody>
      </table>
    </div>
  );
}

function ProductionTab({ fpMovements, ipMovements, onAdded }: {
  fpMovements: FPRow[]; ipMovements: IPRow[]; onAdded: () => void;
}) {
  const [activeForm, setActiveForm] = useState<"A" | "B" | "transfer">("A");

  const [bomQty, setBomQty] = useState<Record<string, Record<string, number>>>(BOM_QTY);
  useEffect(() => {
    (async () => {
      try {
        const { data } = await (supabase.from("ops_bom" as any) as any).select("*");
        if (data && (data as any[]).length) {
          const b: Record<string, Record<string, number>> = JSON.parse(JSON.stringify(BOM_QTY));
          for (const row of data as any[]) { const sk = NEW_SKU_NAME_TO_CODE[row.sku] ?? row.sku; if (!b[sk]) b[sk] = {}; b[sk][row.material] = Number(row.qty_per_case) || 0; }
          setBomQty(b);
        }
      } catch { /* fallback BOM_QTY */ }
    })();
  }, []);

  const [matScrap, setMatScrap] = useState<Record<string, number>>({});
  const [matOverfill, setMatOverfill] = useState<Record<string, number>>({});
  useEffect(() => {
    (async () => {
      try {
        const { data } = await (supabase.from("ops_raw_materials" as any) as any).select("material,scrap_pct,overfill_pct");
        if (data) { const sc: Record<string, number> = {}, ov: Record<string, number> = {}; for (const r of data as any[]) { sc[r.material] = Number(r.scrap_pct) || 0; ov[r.material] = Number(r.overfill_pct) || 0; } setMatScrap(sc); setMatOverfill(ov); }
      } catch { /* fallback defaults */ }
    })();
  }, []);
  const factorFor = (material: string): number => {
    const s = (matScrap[material] ?? DEFAULT_SCRAP[material] ?? 0) / 100;
    const o = (matOverfill[material] ?? DEFAULT_OVERFILL[material] ?? 0) / 100;
    return (s < 1 ? 1 / (1 - s) : 1) * (1 + o);
  };

  const ipStock = useMemo(() => {
    const map = new Map<string, LotInfo & { unit: string; material: string }>();
    for (const r of ipMovements) {
      const rr = r as any;
      const lot = r.lot_number ?? "—";
      const key = `${r.material}|${lot}`;
      const cur = map.get(key) ?? { lot, qty: 0, cost: null as number | null, unit: r.unit ?? "lbs", material: r.material, firstDate: null as string | null } as any;
      cur.qty += r.type === "In" ? Number(r.quantity) : -Number(r.quantity);
      if (cur.cost == null && rr.cogs_per_unit != null) cur.cost = Number(rr.cogs_per_unit);
      if (r.type === "In" && r.movement_date && (!cur.firstDate || r.movement_date < cur.firstDate)) cur.firstDate = r.movement_date;
      cur.material = r.material;
      map.set(key, cur);
    }
    return map;
  }, [ipMovements]);

  const ipMaterials = useMemo(() => new Set([...ipStock.values()].map(v => (v as any).material as string)), [ipStock]);
  const invName = (material: string): string => (ipMaterials.has(material) ? material : (IP_ALIAS[material] ?? material));
  const lotsFor = (material: string): LotInfo[] => {
    const inv = invName(material);
    return [...ipStock.entries()].filter(([, v]) => (v as any).material === inv && v.qty > 0)
      .map(([, v]) => ({ lot: v.lot, qty: v.qty, cost: v.cost, firstDate: (v as any).firstDate ?? null }))
      .sort((a, b) => (a.firstDate ?? "0000-00-00").localeCompare(b.firstDate ?? "0000-00-00") || a.lot.localeCompare(b.lot));
  };
  const autoCost = (material: string, lot: string): number | null => ipStock.get(`${invName(material)}|${lot}`)?.cost ?? null;
  const unitFor = (material: string): string => { const inv = invName(material); for (const v of ipStock.values()) if ((v as any).material === inv) return v.unit; return PACK_RE.test(material) ? "Piece" : "lbs"; };
  const matsForSku = (sku: string): string[] => Object.entries(bomQty[sku] ?? {}).filter(([, q]) => Number(q) > 0).map(([m]) => m);

  const potes = UNITS_PER_CASE;
  const tolling = DEFAULT_PROD_COSTS.tolling_per_unit;

  const [edit, setEdit] = useState<any | null>(null);
  const [bump, setBump] = useState(0);
  const afterSave = () => { onAdded(); setBump(b => b + 1); setEdit(null); };

  function reconstruct(batch: string) {
    const fps = fpMovements.filter(r => r.type === "In" && r.concept === "Production" && (r.notes || "").includes(`#${batch}`));
    const ips = ipMovements.filter(r => r.type === "Out" && r.concept === "Consumption" && (r.notes || "").includes(`#${batch}`));
    if (!fps.length) return null;
    const skus = [...new Set(fps.map(f => f.sku))];
    const isGlobal = skus.length > 1 || fps.some(f => (f.notes || "").toLowerCase().includes("global"));
    const runDate = fps[0].movement_date;
    const warehouse = (fps[0] as any).warehouse ?? "Lineage Linden";
    const byMat = new Map<string, { lot: string; qty: number; cost: number }[]>();
    for (const r of ips) {
      const rr = r as any;
      const arr = byMat.get(r.material) ?? [];
      arr.push({ lot: r.lot_number ?? "", qty: Number(r.quantity) || 0, cost: Number(rr.cogs_per_unit) || 0 });
      byMat.set(r.material, arr);
    }
    const matLine = (material: string, bomPerCase: number): MatLine => {
      const inv = invName(material);
      const allocs = byMat.get(inv) ?? [];
      const unit = (ips.find(r => r.material === inv) as any)?.unit ?? (PACK_RE.test(material) ? "Piece" : "lbs");
      const base = blankLine(material, unit, bomPerCase);
      if (!allocs.length) return base;
      if (allocs.length === 1) return { ...base, lotMode: "single", singleLot: allocs[0].lot, singleCost: String(allocs[0].cost), realQty: String(allocs[0].qty) };
      return { ...base, lotMode: "mix", mixRows: allocs.map(a => ({ lot: a.lot, qty: String(a.qty), cost: String(a.cost) })), realQty: String(allocs.reduce((s, a) => s + a.qty, 0)) };
    };
    if (isGlobal) {
      const skuCases: Record<string, string> = {};
      for (const f of fps) skuCases[f.sku] = String(f.cases);
      const lineMap: Record<string, MatLine> = {};
      const usedInv = new Set<string>();
      for (const sk of Object.keys(skuCases)) for (const m of matsForSku(sk)) { const inv = invName(m); if (byMat.has(inv) && !(m in lineMap)) { lineMap[m] = matLine(m, 0); usedInv.add(inv); } }
      for (const invM of byMat.keys()) if (!usedInv.has(invM)) lineMap[invM] = matLine(invM, 0);
      return { mode: "B", batch, runDate, warehouse, moc: (fps[0] as any).moc ?? "", skuCases, lineMap };
    }
    const sku = skus[0];
    const mocs = fps.map(f => ({ moc: (f as any).moc ?? "", cases: String(f.cases), lot: f.lot_number ?? "" }));
    const totalCases = fps.reduce((s, f) => s + (Number(f.cases) || 0), 0);
    const mats = matsForSku(sku);
    const lines = mats.map(m => matLine(m, Number(bomQty[sku]?.[m]) || 0));
    const coveredInv = new Set(mats.map(m => invName(m)));
    for (const invM of byMat.keys()) if (!coveredInv.has(invM)) lines.push(matLine(invM, 0));
    return { mode: "A", batch, runDate, warehouse, sku, cases: String(totalCases), mocs: mocs.length ? mocs : [{ moc: "", cases: "", lot: "" }], lines };
  }

  function startEdit(r: any) {
    const batch = prodBatchOf(r.notes);
    if (!batch) { toast.error("Producción sin batch id — borrala y recargala para editar"); return; }
    const rec = reconstruct(batch);
    if (!rec) { toast.error("No pude reconstruir la producción desde los movimientos"); return; }
    setEdit(rec); setActiveForm(rec.mode as any);
  }

  return (
    <div className="space-y-4">
      <div className="flex gap-2">
        {([["A", "Producción por SKU"], ["B", "Producción global"], ["transfer", "Warehouse transfer"]] as const).map(([m, label]) => (
          <button key={m} onClick={() => setActiveForm(m as any)}
            className={`rounded-lg px-4 py-1.5 text-sm font-semibold ${activeForm === m ? "text-white" : "border border-border hover:bg-muted"}`}
            style={activeForm === m ? { backgroundColor: m === "transfer" ? "#1C2340" : "#A3224A" } : {}}>{label}</button>
        ))}
      </div>

      {activeForm === "A" && <BySkuForm bomQty={bomQty} matsForSku={matsForSku} lotsFor={lotsFor} autoCost={autoCost} unitFor={unitFor} invName={invName} factorFor={factorFor} potes={potes} tolling={tolling} onAdded={afterSave} initial={edit?.mode === "A" ? edit : undefined} editBatch={edit?.mode === "A" ? edit.batch : null} onCancelEdit={() => setEdit(null)} />}
      {activeForm === "B" && <GlobalForm bomQty={bomQty} matsForSku={matsForSku} lotsFor={lotsFor} autoCost={autoCost} unitFor={unitFor} invName={invName} factorFor={factorFor} potes={potes} tolling={tolling} onAdded={afterSave} initial={edit?.mode === "B" ? edit : undefined} editBatch={edit?.mode === "B" ? edit.batch : null} onCancelEdit={() => setEdit(null)} />}
      {activeForm === "transfer" && <FPTransferForm fpMovements={fpMovements} onAdded={onAdded} />}

      <ProductionHistory onEdit={startEdit} reloadSignal={bump} />
    </div>
  );
}


// ─── COGS Simulator Tab ───────────────────────────────────────────────────────
const BOM_DATA: Record<string, { lbs_per_case: number; ingredients: Record<string, number> }> = {
  PW:     { lbs_per_case: 2.5, ingredients: { "IQF Raspberry": 0.825, "Chocolate": 1.428, "Pistachio Paste": 0.200, "Cocoa Butter": 0.042, "Spirulina": 0.001 } },
  XD:     { lbs_per_case: 2.5, ingredients: { "IQF Raspberry": 1.125, "Chocolate": 1.375 } },
  HM:     { lbs_per_case: 2.5, ingredients: { "IQF Raspberry": 0.825, "Chocolate": 1.398, "Hazelnut Butter": 0.250, "Cocoa Butter": 0.024 } },
  WD:     { lbs_per_case: 2.5, ingredients: { "IQF Raspberry": 0.750, "Chocolate": 1.719, "Cocoa Butter": 0.029 } },
  WM:     { lbs_per_case: 2.5, ingredients: { "IQF Raspberry": 0.750, "Chocolate": 1.719, "Cocoa Butter": 0.029 } },
  Matcha: { lbs_per_case: 2.5, ingredients: { "IQF Raspberry": 1.125, "Chocolate": 1.322, "Matcha Powder": 0.022, "Cocoa Butter": 0.025 } },
  DS:     { lbs_per_case: 2.5, ingredients: { "IQF Raspberry": 1.25, "Chocolate": 1.32 } },
  VS:     { lbs_per_case: 2.5, ingredients: { "IQF Raspberry": 1.25, "Chocolate": 1.31 } },
  CS:     { lbs_per_case: 2.5, ingredients: { "IQF Raspberry": 1.25, "Chocolate": 1.13 } },
};

const DEFAULT_PRICES: Record<string, number> = {
  "IQF Raspberry":   2.89,
  "Chocolate":       3.80,
  "Pistachio Paste": 14.34,
  "Hazelnut Butter": 6.53,
  "Matcha Powder":   19.50,
  "Cocoa Butter":    6.59,
  "Sea Salt":        8.45,
  "Soy Lecithin":    3.10,
  "Spirulina":       11.88,
};

const DEFAULT_TOLLING = 5.20;
const DEFAULT_PACKAGING = 2.52;

function COGSSimulatorTab() {
  const [prices, setPrices] = useState({ ...DEFAULT_PRICES });
  const [tolling, setTolling] = useState(DEFAULT_TOLLING);
  const [packaging, setPackaging] = useState(DEFAULT_PACKAGING);
  const [selectedSku, setSelectedSku] = useState<string>("XD");

  function setPrice(ingredient: string, val: string) {
    setPrices(p => ({ ...p, [ingredient]: parseFloat(val) || 0 }));
  }

  function calcCOGS(sku: string) {
    const bom = BOM_DATA[sku];
    if (!bom) return { rm: 0, total: 0, breakdown: [] };
    const breakdown = Object.entries(bom.ingredients).map(([ing, lbs]) => ({
      ingredient: ing, lbs,
      price: prices[ing] ?? DEFAULT_PRICES[ing] ?? 3.0,
      cost: lbs * (prices[ing] ?? DEFAULT_PRICES[ing] ?? 3.0),
    }));
    const rm = breakdown.reduce((s, b) => s + b.cost, 0);
    return { rm, total: rm + tolling + packaging, breakdown };
  }

  const allIngredients = [...new Set(Object.values(BOM_DATA).flatMap(b => Object.keys(b.ingredients)))].sort();
  const detail = calcCOGS(selectedSku);

  return (
    <div className="space-y-6">
      <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
        <div className="rounded-2xl border border-border bg-card shadow-sm overflow-hidden">
          <div className="px-5 py-3 border-b border-border bg-muted/30 flex items-center justify-between">
            <p className="text-sm font-bold" style={{color:"#1C2340"}}>Ingredient Prices ($/lb)</p>
            <button onClick={() => setPrices({...DEFAULT_PRICES})}
              className="rounded-lg px-3 py-1 text-xs border border-border hover:bg-muted">↺ Reset</button>
          </div>
          <div className="divide-y divide-border/60">
            {allIngredients.map(ing => {
              const current = prices[ing] ?? DEFAULT_PRICES[ing] ?? 0;
              const def = DEFAULT_PRICES[ing] ?? 0;
              const diff = def > 0 ? ((current - def) / def * 100) : 0;
              return (
                <div key={ing} className="flex items-center justify-between px-5 py-2.5 hover:bg-muted/20">
                  <span className="text-sm">{ing}</span>
                  <div className="flex items-center gap-3">
                    {Math.abs(diff) > 0.5 && (
                      <span className={`text-[10px] font-semibold ${diff > 0 ? "text-red-500" : "text-emerald-600"}`}>
                        {diff > 0 ? "+" : ""}{diff.toFixed(1)}%
                      </span>
                    )}
                    <input type="number" step="0.01" min="0" value={current}
                      onChange={e => setPrice(ing, e.target.value)}
                      className="w-20 text-right rounded-lg border border-border bg-background px-2 py-1 text-sm font-mono focus:outline-none focus:ring-2 focus:ring-primary/30" />
                  </div>
                </div>
              );
            })}
            <div className="flex items-center justify-between px-5 py-2.5 bg-muted/10">
              <span className="text-sm text-muted-foreground">Tolling ($/case)</span>
              <input type="number" step="0.01" value={tolling} onChange={e => setTolling(parseFloat(e.target.value)||0)}
                className="w-20 text-right rounded-lg border border-border bg-background px-2 py-1 text-sm font-mono focus:outline-none" />
            </div>
            <div className="flex items-center justify-between px-5 py-2.5 bg-muted/10">
              <span className="text-sm text-muted-foreground">Packaging ($/case)</span>
              <input type="number" step="0.01" value={packaging} onChange={e => setPackaging(parseFloat(e.target.value)||0)}
                className="w-20 text-right rounded-lg border border-border bg-background px-2 py-1 text-sm font-mono focus:outline-none" />
            </div>
          </div>
        </div>

        <div className="space-y-4">
          <div className="rounded-2xl border border-border bg-card shadow-sm overflow-hidden">
            <div className="px-5 py-3 border-b border-border bg-muted/30 flex items-center gap-3">
              <p className="text-sm font-bold" style={{color:"#1C2340"}}>COGS Breakdown</p>
              <div className="flex gap-1 ml-auto">
                {SKUS.map(s => (
                  <button key={s} onClick={() => setSelectedSku(s)}
                    className={`rounded-full px-2.5 py-0.5 text-xs font-semibold ${selectedSku === s ? "text-white" : "bg-muted text-muted-foreground"}`}
                    style={selectedSku === s ? {backgroundColor:"#A3224A"} : {}}>
                    {s}
                  </button>
                ))}
              </div>
            </div>
            <div className="divide-y divide-border/60">
              {detail.breakdown.map(b => (
                <div key={b.ingredient} className="flex items-center justify-between px-5 py-2 hover:bg-muted/20">
                  <div>
                    <span className="text-sm">{b.ingredient}</span>
                    <span className="ml-2 text-xs text-muted-foreground font-mono">{b.lbs.toFixed(3)} lbs × ${b.price.toFixed(2)}</span>
                  </div>
                  <span className="font-mono text-sm font-semibold">${b.cost.toFixed(2)}</span>
                </div>
              ))}
              <div className="flex items-center justify-between px-5 py-2 bg-muted/10">
                <span className="text-sm text-muted-foreground">Tolling</span>
                <span className="font-mono text-sm">${tolling.toFixed(2)}</span>
              </div>
              <div className="flex items-center justify-between px-5 py-2 bg-muted/10">
                <span className="text-sm text-muted-foreground">Packaging</span>
                <span className="font-mono text-sm">${packaging.toFixed(2)}</span>
              </div>
              <div className="flex items-center justify-between px-5 py-3" style={{backgroundColor:"#1C2340"}}>
                <span className="text-sm font-bold text-white">Total COGS / case</span>
                <span className="font-mono text-lg font-bold text-emerald-400">${detail.total.toFixed(2)}</span>
              </div>
            </div>
          </div>

          <div className="rounded-2xl border border-border bg-card shadow-sm p-4">
            <p className="text-xs font-semibold text-muted-foreground uppercase tracking-wide mb-3">Gross Margin preview at standard price</p>
            {[["UNFI/KeHe", 36.96], ["RFD", 38.50]].map(([dist, price]) => {
              const net = (price as number) * 0.82;
              const gm = ((net - detail.total) / net * 100);
              return (
                <div key={dist as string} className="flex items-center justify-between py-1.5 border-b border-border/40 last:border-0">
                  <span className="text-sm">{dist as string} · ${price as number}/case</span>
                  <span className={`font-mono text-sm font-bold ${gm > 30 ? "text-emerald-600" : gm > 15 ? "text-orange-500" : "text-red-500"}`}>
                    {gm.toFixed(1)}% GM
                  </span>
                </div>
              );
            })}
          </div>
        </div>
      </div>

      <div className="rounded-2xl border border-border bg-card shadow-sm overflow-hidden">
        <div className="px-5 py-3 border-b border-border bg-muted/30">
          <p className="text-sm font-bold" style={{color:"#1C2340"}}>All SKUs COGS Comparison</p>
          <p className="text-xs text-muted-foreground">Based on current prices above · Source: Super BOM 04/20/2026</p>
        </div>
        <table className="w-full text-sm">
          <thead>
            <tr className="text-[11px] uppercase tracking-wide text-muted-foreground bg-muted/20 border-b border-border">
              <th className="px-4 py-2.5 text-left">SKU</th>
              <th className="px-4 py-2.5 text-right">RM Cost</th>
              <th className="px-4 py-2.5 text-right">Tolling</th>
              <th className="px-4 py-2.5 text-right">Packaging</th>
              <th className="px-4 py-2.5 text-right font-bold">Total COGS</th>
              <th className="px-4 py-2.5 text-right">vs Default</th>
              <th className="px-4 py-2.5 text-right">GM @ $36.96</th>
            </tr>
          </thead>
          <tbody>
            {SKUS.map(sku => {
              const r = calcCOGS(sku);
              const defaultRM = Object.entries(BOM_DATA[sku]?.ingredients ?? {})
                .reduce((s, [ing, lbs]) => s + lbs * (DEFAULT_PRICES[ing] ?? 3), 0);
              const defaultTotal = defaultRM + DEFAULT_TOLLING + DEFAULT_PACKAGING;
              const delta = r.total - defaultTotal;
              const net = 36.96 * 0.82;
              const gm = ((net - r.total) / net * 100);
              return (
                <tr key={sku} className="border-t border-border/60 hover:bg-muted/20">
                  <td className="px-4 py-2 font-semibold" style={{color:"#1C2340"}}>{sku}</td>
                  <td className="px-4 py-2 text-right font-mono">${r.rm.toFixed(2)}</td>
                  <td className="px-4 py-2 text-right font-mono text-muted-foreground">${tolling.toFixed(2)}</td>
                  <td className="px-4 py-2 text-right font-mono text-muted-foreground">${packaging.toFixed(2)}</td>
                  <td className="px-4 py-2 text-right font-mono font-bold" style={{color:"#1C2340"}}>${r.total.toFixed(2)}</td>
                  <td className={`px-4 py-2 text-right font-mono text-xs ${Math.abs(delta) < 0.01 ? "text-muted-foreground" : delta > 0 ? "text-red-500" : "text-emerald-600"}`}>
                    {Math.abs(delta) < 0.01 ? "—" : (delta > 0 ? "+" : "") + delta.toFixed(2)}
                  </td>
                  <td className={`px-4 py-2 text-right font-mono font-semibold ${gm > 30 ? "text-emerald-600" : gm > 15 ? "text-orange-500" : "text-red-500"}`}>
                    {gm.toFixed(1)}%
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </div>
  );
}
// ─── Procurement Planning Tab (full) ─────────────────────────────────────────
const LBS_PER_CASE_BOM = 2.5;   // legacy reference basis
const UNITS_PER_CASE_BOM = 8;
const DEFAULT_PROD_COSTS = { tolling_per_unit:0.65, cup_per_unit:0.095, lid_per_unit:0.092, sealer_per_unit:0.030, case_per_case:0.36 };

// ─── Procurement material master + BOM (quantities are PER CASE of 8 units) ───
const PROC_SKUS: string[] = ["XD","PW","HM","WM","WD","Matcha","DS","VS","CS"];
const PROC_SKU_LABEL: Record<string,string> = {
  XD:"Extra Dark", PW:"Pistachio & White", HM:"Hazelnut & Milk",
  WM:"White & Milk", WD:"White & Dark", Matcha:"Matcha & White",
  DS:"Extra Dark Straw", VS:"Vanilla Straw", CS:"Caramel Straw",
};
const RAW_MATS = [
  "IQF Raspberries","Choc Extra Dark (Revere 70%)","Choc Dark (Duluth)","Choc Milk (Valcour)",
  "Choc White (Corinthian)","Cocoa Butter","Hazelnut Butter","Pistachio Paste",
  "Matcha Powder","Spirulina","Sea Salt","Soy Lecithin",
  "Strawberry","Caramel coating","Vanilla","Coconut Oil",
];
// Only SKUs with confirmed packaging get Cup/Lid entries
const PACK_SKUS = PROC_SKUS;
const PACK_MATS = [
  ...PACK_SKUS.map(s=>`Cup - ${PROC_SKU_LABEL[s]}`),
  ...PACK_SKUS.map(s=>`Lid - ${PROC_SKU_LABEL[s]}`),
  "Sealers (Momar)","Master Cases (8u)",
];
const ALL_INGS = [...RAW_MATS, ...PACK_MATS];
const RAW_SET = new Set(RAW_MATS);
const isRawMat = (m:string)=>RAW_SET.has(m);

// Per-case BOM (lbs for raw, units for packaging). Packaging filled programmatically.
const BOM_QTY: Record<string, Record<string, number>> = (()=>{
  const b: Record<string, Record<string, number>> = {
    XD:     { "IQF Raspberries":1.159794, "Choc Extra Dark (Revere 70%)":1.417526 },
    PW:     { "IQF Raspberries":0.850515, "Choc White (Corinthian)":1.472552, "Cocoa Butter":0.043428, "Pistachio Paste":0.206186, "Spirulina":0.000747, "Sea Salt":0.001289, "Soy Lecithin":0.002655 },
    HM:     { "IQF Raspberries":0.850515, "Choc Milk (Valcour)":0.850515, "Choc White (Corinthian)":0.602835, "Cocoa Butter":0.012062, "Hazelnut Butter":0.257732, "Sea Salt":0.002577, "Soy Lecithin":0.001082 },
    WM:     { "IQF Raspberries":0.773196, "Choc Milk (Valcour)":0.773196, "Choc White (Corinthian)":0.998892, "Cocoa Butter":0.030232, "Soy Lecithin":0.001804 },
    WD:     { "IQF Raspberries":0.773196, "Choc White (Corinthian)":0.999149, "Cocoa Butter":0.029974, "Soy Lecithin":0.001804 },
    Matcha: { "IQF Raspberries":1.159794, "Choc White (Corinthian)":1.363067, "Cocoa Butter":0.025773, "Matcha Powder":0.022680, "Sea Salt":0.003557, "Soy Lecithin":0.002448 },
    // Confirmed new flavors — recipe not finalized yet, starts at 0 (editable in BOM + COGS, or via
    // "Upload new BOM for everyone" once the real recipe is ready).
    DS: { "Strawberry":1.25, "Choc Extra Dark (Revere 70%)":1.32 },
    VS: { "Strawberry":1.25, "Choc White (Corinthian)":1.31, "Vanilla":0.01 },
    CS: { "Strawberry":1.25, "Caramel coating":1.13, "Coconut Oil":0.19 },
  };
  for (const s of PACK_SKUS) {
    b[s] = b[s] || {};
    b[s][`Cup - ${PROC_SKU_LABEL[s]}`] = 8;
    b[s][`Lid - ${PROC_SKU_LABEL[s]}`] = 8;
    b[s]["Sealers (Momar)"] = 8;
    b[s]["Master Cases (8u)"] = 1;
  }
  return b;
})();

const DEFAULT_SCRAP: Record<string,number> = (()=>{
  const o:Record<string,number>={};
  for (const m of RAW_MATS) o[m] = ["IQF Raspberries","Strawberry"].includes(m) ? 20
    : ["Hazelnut Butter","Pistachio Paste"].includes(m) ? 30 : 10;
  for (const m of PACK_MATS) o[m] = 2;
  return o;
})();
const DEFAULT_OVERFILL: Record<string,number> = Object.fromEntries(
  ALL_INGS.map(m=>[m, isRawMat(m)?5:0]));
const DEFAULT_LEAD_MAT: Record<string,number> = (()=>{
  const o:Record<string,number>={};
  for (const m of RAW_MATS) o[m] = m==="IQF Raspberries" ? 12
    : ["Choc Extra Dark (Revere 70%)","Choc Dark (Duluth)","Choc Milk (Valcour)","Choc White (Corinthian)"].includes(m) ? 10 : 6;
  for (const s of PACK_SKUS){ o[`Cup - ${PROC_SKU_LABEL[s]}`]=12; o[`Lid - ${PROC_SKU_LABEL[s]}`]=12; }
  o["Sealers (Momar)"]=6; o["Master Cases (8u)"]=6;
  return o;
})();
const RAW_PRICES: Record<string,number> = {
  "IQF Raspberries":2.89,"Choc Extra Dark (Revere 70%)":4.40,"Choc Dark (Duluth)":3.544,
  "Choc Milk (Valcour)":3.70,"Choc White (Corinthian)":3.40,"Cocoa Butter":6.59,
  "Hazelnut Butter":6.527,"Pistachio Paste":14.34,"Matcha Powder":19.50,
  "Spirulina":11.88,"Sea Salt":8.45,"Soy Lecithin":3.10,
  "Strawberry":1.50,"Caramel coating":6.381,"Vanilla":54.668,"Coconut Oil":2.00,
};
const DEFAULT_ING_PRICES: Record<string,number> = (()=>{
  const o:Record<string,number>={...RAW_PRICES};
  for (const s of PACK_SKUS){ o[`Cup - ${PROC_SKU_LABEL[s]}`]=0.095; o[`Lid - ${PROC_SKU_LABEL[s]}`]=0.092; }
  o["Sealers (Momar)"]=0.030; o["Master Cases (8u)"]=0.36;
  return o;
})();
const RAW_PACK: Record<string,number> = {
  "IQF Raspberries":22,"Choc Extra Dark (Revere 70%)":1100,"Choc Dark (Duluth)":1100,
  "Choc Milk (Valcour)":1100,"Choc White (Corinthian)":1100,"Cocoa Butter":1100,
  "Hazelnut Butter":550,"Pistachio Paste":550,"Matcha Powder":44,
  "Spirulina":55,"Sea Salt":55,"Soy Lecithin":55,
  "Strawberry":22,"Caramel coating":550,"Vanilla":55,"Coconut Oil":55,
};
const ING_PACK_SIZES: Record<string,number> = (()=>{
  const o:Record<string,number>={...RAW_PACK};
  for (const m of PACK_MATS) o[m] = 1;
  return o;
})();
const SKU_MIX_PCT: Record<string,number> = {XD:0.27,PW:0.20,HM:0.19,WM:0.06,WD:0.05,Matcha:0.01,DS:0.08,VS:0.00,CS:0.08};

// Budget 2027 production schedule (cases per month, Jan-Dec)
const BUDGET_2027_PROD_SCHEDULE: Record<string, number[]> = {
  XD:     [8670, 0, 3060, 0, 4500, 0, 0, 5000, 0, 5100, 0, 5100],
  PW:     [0, 0, 0, 3315, 0, 3315, 0, 0, 4590, 0, 0, 0],
  HM:     [0, 5100, 0, 4590, 0, 0, 4590, 0, 0, 5250, 0, 0],
  WM:     [0, 3570, 0, 0, 0, 0, 0, 0, 2550, 0, 0, 0],
  WD:     [0, 3315, 0, 0, 0, 0, 0, 2550, 0, 0, 0, 0],
  Matcha: [0, 0, 0, 0, 0, 0, 2550, 0, 0, 0, 0, 0],
  CS:     [6120, 0, 0, 0, 4590, 0, 4590, 0, 0, 0, 5100, 0],
  DS:     [6120, 0, 3570, 0, 0, 4500, 0, 0, 0, 0, 3000, 0],
  VS:     [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
};

// Budget 2027 IP Forecast POs (51 purchase orders from Master Budget)
const BUDGET_2027_IP_POS: Omit<IPForecastPO, "id">[] = [
  { material:"Choc White (Corinthian)", qty:29590, matCost:88188.9, freight:0, mBuy:"2026-12", mRecv:"2026-12", mPay:"2026-12", ordered:true },
  { material:"Choc Extra Dark (Revere 70%)", qty:20000, matCost:66400, freight:0, mBuy:"2026-12", mRecv:"2026-12", mPay:"2026-12", ordered:true },
  { material:"Choc Milk (Valcour)", qty:10000, matCost:30100, freight:0, mBuy:"2026-12", mRecv:"2026-12", mPay:"2026-12", ordered:true },
  { material:"Caramel coating", qty:11023, matCost:70337.76, freight:0, mBuy:"2026-12", mRecv:"2026-12", mPay:"2027-01", ordered:true },
  { material:"Choc White (Corinthian)", qty:12000, matCost:36820, freight:0, mBuy:"2026-12", mRecv:"2027-01", mPay:"2027-01", ordered:true },
  { material:"Choc Dark (Duluth)", qty:4000, matCost:14175, freight:0, mBuy:"2026-12", mRecv:"2027-01", mPay:"2027-02", ordered:true },
  { material:"Choc Extra Dark (Revere 70%)", qty:10000, matCost:42937.5, freight:0, mBuy:"2026-12", mRecv:"2027-01", mPay:"2027-02", ordered:true },
  { material:"Choc Milk (Valcour)", qty:2000, matCost:6007.5, freight:0, mBuy:"2026-12", mRecv:"2027-01", mPay:"2027-02", ordered:true },
  { material:"Cocoa Butter", qty:2200, matCost:13398, freight:0, mBuy:"2026-12", mRecv:"2026-12", mPay:"2026-12", ordered:true },
  { material:"Hazelnut Butter", qty:3168, matCost:20677.6, freight:0, mBuy:"2026-12", mRecv:"2026-12", mPay:"2027-01", ordered:true },
  { material:"Coconut Oil", qty:4400, matCost:8800, freight:0, mBuy:"2026-12", mRecv:"2026-12", mPay:"2027-01", ordered:true },
  { material:"Pistachio Paste", qty:2880, matCost:41300, freight:0, mBuy:"2026-12", mRecv:"2027-01", mPay:"2027-02", ordered:true },
  { material:"Vanilla", qty:88, matCost:4810.81, freight:0, mBuy:"2026-12", mRecv:"2026-12", mPay:"2026-12", ordered:true },
  { material:"IQF Raspberries", qty:36000, matCost:96840, freight:0, mBuy:"2026-12", mRecv:"2026-12", mPay:"2027-01", ordered:true },
  { material:"Strawberry", qty:39600, matCost:54604, freight:0, mBuy:"2026-12", mRecv:"2026-12", mPay:"2027-01", ordered:true },
  { material:"Sealers (Momar)", qty:405000, matCost:8741, freight:0, mBuy:"2026-12", mRecv:"2026-12", mPay:"2026-12", ordered:true },
  { material:"Master Cases (8u)", qty:30000, matCost:16800, freight:0, mBuy:"2026-12", mRecv:"2026-12", mPay:"2026-12", ordered:true },
  { material:"Cup - Extra Dark", qty:8900, matCost:775.19, freight:0, mBuy:"2026-12", mRecv:"2026-12", mPay:"2026-11", ordered:true },
  { material:"Cup - White & Dark", qty:6550, matCost:570.51, freight:0, mBuy:"2026-12", mRecv:"2026-12", mPay:"2026-11", ordered:true },
  { material:"Cup - White & Milk", qty:7000, matCost:609.7, freight:0, mBuy:"2026-12", mRecv:"2026-12", mPay:"2026-11", ordered:true },
  { material:"Cup - Hazelnut & Milk", qty:31650, matCost:2756.72, freight:0, mBuy:"2026-12", mRecv:"2026-12", mPay:"2026-11", ordered:true },
  { material:"Cup - Pistachio & White", qty:8000, matCost:696.8, freight:0, mBuy:"2026-12", mRecv:"2026-12", mPay:"2026-11", ordered:true },
  { material:"Cup - Matcha & White", qty:12000, matCost:1045.2, freight:0, mBuy:"2026-12", mRecv:"2026-12", mPay:"2026-11", ordered:true },
  { material:"Lid - Extra Dark", qty:18150, matCost:1617.17, freight:0, mBuy:"2026-12", mRecv:"2026-12", mPay:"2026-11", ordered:true },
  { material:"Lid - White & Dark", qty:3300, matCost:294.03, freight:0, mBuy:"2026-12", mRecv:"2026-12", mPay:"2026-11", ordered:true },
  { material:"Lid - White & Milk", qty:3300, matCost:294.03, freight:0, mBuy:"2026-12", mRecv:"2026-12", mPay:"2026-11", ordered:true },
  { material:"Lid - Hazelnut & Milk", qty:21450, matCost:1911.2, freight:0, mBuy:"2026-12", mRecv:"2026-12", mPay:"2026-11", ordered:true },
  { material:"Lid - Pistachio & White", qty:16500, matCost:1470.15, freight:0, mBuy:"2026-12", mRecv:"2026-12", mPay:"2026-11", ordered:true },
  { material:"Lid - Matcha & White", qty:23100, matCost:2058.21, freight:0, mBuy:"2026-12", mRecv:"2026-12", mPay:"2026-11", ordered:true },
  { material:"Cup - Extra Dark", qty:61000, matCost:5507.48, freight:0, mBuy:"2026-12", mRecv:"2026-12", mPay:"2027-01", ordered:true },
  { material:"Cup - Pistachio & White", qty:36000, matCost:3250.32, freight:0, mBuy:"2026-12", mRecv:"2026-12", mPay:"2027-01", ordered:true },
  { material:"Cup - Hazelnut & Milk", qty:36000, matCost:3250.32, freight:0, mBuy:"2026-12", mRecv:"2026-12", mPay:"2027-01", ordered:true },
  { material:"Cup - White & Milk", qty:30800, matCost:2780.83, freight:0, mBuy:"2026-12", mRecv:"2026-12", mPay:"2027-01", ordered:true },
  { material:"Cup - White & Dark", qty:30800, matCost:2780.83, freight:0, mBuy:"2026-12", mRecv:"2026-12", mPay:"2027-01", ordered:true },
  { material:"Cup - Extra Dark Straw", qty:61000, matCost:5507.48, freight:0, mBuy:"2026-12", mRecv:"2026-12", mPay:"2027-01", ordered:true },
  { material:"Cup - Caramel Straw", qty:61000, matCost:5507.48, freight:0, mBuy:"2026-12", mRecv:"2026-12", mPay:"2027-01", ordered:true },
  { material:"Cup - Vanilla Straw", qty:46200, matCost:4171.24, freight:0, mBuy:"2026-12", mRecv:"2026-12", mPay:"2027-01", ordered:true },
  { material:"Lid - Extra Dark Straw", qty:56000, matCost:4729.19, freight:0, mBuy:"2026-12", mRecv:"2026-12", mPay:"2027-01", ordered:true },
  { material:"Lid - Caramel Straw", qty:56000, matCost:4729.19, freight:0, mBuy:"2026-12", mRecv:"2026-12", mPay:"2027-01", ordered:true },
  { material:"Lid - Vanilla Straw", qty:50000, matCost:4222.49, freight:0, mBuy:"2026-12", mRecv:"2026-12", mPay:"2027-01", ordered:true },
  { material:"Lid - Extra Dark", qty:54000, matCost:4560.29, freight:0, mBuy:"2026-12", mRecv:"2026-12", mPay:"2027-01", ordered:true },
  { material:"Lid - White & Milk", qty:24000, matCost:2026.8, freight:0, mBuy:"2026-12", mRecv:"2026-12", mPay:"2027-01", ordered:true },
  { material:"Lid - White & Dark", qty:24000, matCost:2026.8, freight:0, mBuy:"2026-12", mRecv:"2026-12", mPay:"2027-01", ordered:true },
  { material:"IQF Raspberries", qty:20000, matCost:57800, freight:0, mBuy:"2027-01", mRecv:"2027-02", mPay:"2027-02", ordered:false },
  { material:"IQF Raspberries", qty:20000, matCost:57800, freight:0, mBuy:"2027-01", mRecv:"2027-02", mPay:"2027-03", ordered:false },
  { material:"IQF Raspberries", qty:20000, matCost:57800, freight:0, mBuy:"2027-05", mRecv:"2027-06", mPay:"2027-05", ordered:false },
  { material:"IQF Raspberries", qty:20000, matCost:57800, freight:0, mBuy:"2027-05", mRecv:"2027-06", mPay:"2027-07", ordered:false },
  { material:"Strawberry", qty:26250, matCost:42000, freight:0, mBuy:"2027-05", mRecv:"2027-06", mPay:"2027-05", ordered:false },
  { material:"Strawberry", qty:26250, matCost:42000, freight:0, mBuy:"2027-05", mRecv:"2027-06", mPay:"2027-07", ordered:false },
  { material:"IQF Raspberries", qty:80000, matCost:231200, freight:0, mBuy:"2027-01", mRecv:"2027-02", mPay:"2027-03", ordered:true },
  { material:"Strawberry", qty:48000, matCost:72000, freight:0, mBuy:"2027-01", mRecv:"2027-02", mPay:"2027-03", ordered:true },
];

// Maps an IP Summary material name → Procurement material name (to pull current stock from I&P).
const IP_TO_PROC_MAT: Record<string,string> = {
  "IQF Rasp":"IQF Raspberries",
  "Choc Ex Dark":"Choc Extra Dark (Revere 70%)",
  "Choc Dark":"Choc Dark (Duluth)",
  "Choc Milk":"Choc Milk (Valcour)",
  "Choc White":"Choc White (Corinthian)",
  "Cocoa Butter":"Cocoa Butter",
  "Hazelnut Butter":"Hazelnut Butter",
  "Pistachio Paste":"Pistachio Paste",
  "Matcha":"Matcha Powder",
  "Spirulina":"Spirulina",
  "Sea Salt":"Sea Salt",
  "Soy Lecithin":"Soy Lecithin",
  "Strawberry":"Strawberry",
  "Caramel coating":"Caramel coating",
  "Vanilla":"Vanilla",
  "Coconut Oil":"Coconut Oil",
  "Choc White (all)":"Choc White (all)",
  "Cup ED":"Cup - Extra Dark",
  "Cup P&W":"Cup - Pistachio & White",
  "Cup H&M":"Cup - Hazelnut & Milk",
  "Cup W&M":"Cup - White & Milk",
  "Cup W&D":"Cup - White & Dark",
  "Cup Matcha":"Cup - Matcha & White",
  "Cup SV":"Cup - Strawberry Vainilla",
  "Cup SC":"Cup - Strawberry Caramel",
  "Lid ED":"Lid - Extra Dark",
  "Lid P&W":"Lid - Pistachio & White",
  "Lid H&M":"Lid - Hazelnut & Milk",
  "Lid W&M":"Lid - White & Milk",
  "Lid W&D":"Lid - White & Dark",
  "Lid Matcha":"Lid - Matcha & White",
  "Lid SV":"Lid - Strawberry Vainilla",
  "Lid SC":"Lid - Strawberry Caramel",
  "Sealers":"Sealers (Momar)",
  "Cases":"Master Cases (8u)",
};
// Reverse mapping: procurement material name → IP movement material name
const PROC_TO_IP_MAT: Record<string,string> = Object.fromEntries(
  Object.entries(IP_TO_PROC_MAT).map(([ip, proc]) => [proc, ip])
);
// Resolve any material name (short IP name OR full proc name) → proc name
// Handles cases where ip_movements entries use the full name instead of the short name
const _PROC_NAME_SET = new Set(Object.values(IP_TO_PROC_MAT));
function resolveToProc(material: string): string | undefined {
  if (IP_TO_PROC_MAT[material]) return IP_TO_PROC_MAT[material];
  if (_PROC_NAME_SET.has(material)) return material; // already a proc name
  return undefined;
}
type PayTerm = "t0"|"lead"|"lead1m";
const PAY_TERM_LABEL: Record<PayTerm,string> = { t0:"On order (t=0)", lead:"On arrival (t=lead)", lead1m:"30d after receipt" };
const PAY_TERM_KEY = "baris.ops.payTerms.v1";


// Fixed forecast horizon: Sep 2026 → Dec 2028
// FORECAST_MONTHS_OPS_FULL uses "Sep 2026" to match DB monthLabel keys (dbSkuByMonth).
// FORECAST_MONTHS_OPS uses "Sep 26" for compact column headers.
const FORECAST_MONTHS_OPS: string[] = [];
const FORECAST_MONTHS_OPS_FULL: string[] = [];
const FORECAST_KEYS_OPS: string[] = [];
(() => {
  const MONTHS_EN = ["","Jan","Feb","Mar","Apr","May","Jun","Jul","Aug","Sep","Oct","Nov","Dec"];
  let y = 2026, m = 9;
  while (y < 2029) {
    FORECAST_MONTHS_OPS.push(`${MONTHS_EN[m]} ${String(y).slice(-2)}`);
    FORECAST_MONTHS_OPS_FULL.push(`${MONTHS_EN[m]} ${y}`);
    FORECAST_KEYS_OPS.push(`${y}-${String(m).padStart(2, "0")}`);
    m++; if (m > 12) { m = 1; y++; }
  }
})();

// Index of the current month inside FORECAST_KEYS_OPS (skip past months in displays & calc)
const CURRENT_OPS_MONTH_IDX = (() => {
  const now = new Date();
  const cmk = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}`;
  const idx = FORECAST_KEYS_OPS.findIndex(k => k >= cmk);
  return idx >= 0 ? idx : 0;
})();

function buildOpsForecast(bySkuMonthKey: Record<string, Record<string, number>>, procSkuList?: string[]): Record<string, number[]> {
  const skuList = procSkuList ?? SKUS;
  return Object.fromEntries(skuList.map(sku => [
    sku,
    FORECAST_KEYS_OPS.map(k => bySkuMonthKey[sku]?.[k] ?? 0),
  ]));
}
// First-of-month Date for forecast month index i (production month)
function opsMonthDate(i: number): Date {
  const k = FORECAST_KEYS_OPS[i] ?? FORECAST_KEYS_OPS[0];
  const [y, m] = k.split("-").map(Number);
  return new Date(y, m - 1, 1);
}
function shiftWeeks(d: Date, weeks: number): Date {
  const x = new Date(d); x.setDate(x.getDate() - Math.round(weeks * 7)); return x;
}
function fmtMonthShort(d: Date): string { return d.toLocaleString("en-US", { month: "short", year: "2-digit" }); }
function monthKeyOf(d: Date): string { return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`; }
/** Extract "YYYY-MM" from a date string like "2026-11-02" WITHOUT timezone shift */
function monthKeyFromStr(dateStr: string): string {
  const parts = dateStr.split("-");
  return `${parts[0]}-${parts[1]}`;
}
// When a purchase is paid, given production month date, its lead time, and payment terms.
function payDateFor(prodDate: Date, leadWeeks: number, term: PayTerm): Date {
  if (term === "t0") return shiftWeeks(prodDate, leadWeeks);              // pay when ordered (production − lead)
  if (term === "lead") return new Date(prodDate);                        // pay on arrival (≈ production month)
  return new Date(prodDate.getFullYear(), prodDate.getMonth() + 1, 1);   // 30d after receipt (next month)
}

type ProcSubTab = "forecast_dash"|"schedule"|"stock_proj"|"bom_cogs"|"shopping"|"raw_materials"|"payments"|"ip_forecast"|"ip_stock_fcst"|"fp_stock_fcst";

// ─── Forecast IP Purchase Order type ───
type IPForecastPO = {
  id: number;
  material: string;        // procurement material name
  qty: number;             // lbs or units
  matCost: number;         // material cost $
  freight: number;         // freight/logistics cost $
  mBuy: string;            // YYYY-MM
  mRecv: string;           // YYYY-MM
  mPay: string;            // YYYY-MM
  ordered: boolean;        // "Pedido?" — whether the PO has been ordered
};
const IP_FORECAST_KEY = "baris.ops.ipForecastPOs.v1";

// Normalize month string: "Nov 2026" or "2026-11" → "2026-11"
function normalizeMonth(v: string): string {
  if (!v) return "";
  // Already YYYY-MM
  if (/^\d{4}-\d{2}$/.test(v)) return v;
  // "Nov 2026" style
  const mn = ["jan","feb","mar","apr","may","jun","jul","aug","sep","oct","nov","dec"];
  const parts = v.trim().split(/\s+/);
  if (parts.length === 2) {
    const mi = mn.indexOf(parts[0].toLowerCase().slice(0,3));
    if (mi >= 0 && /^\d{4}$/.test(parts[1])) return `${parts[1]}-${String(mi+1).padStart(2,"0")}`;
    const mi2 = mn.indexOf(parts[1].toLowerCase().slice(0,3));
    if (mi2 >= 0 && /^\d{4}$/.test(parts[0])) return `${parts[0]}-${String(mi2+1).padStart(2,"0")}`;
  }
  return v;
}

// ─── FP COGS assumptions: fixed $/unit per SKU per quarter ───
const UNITS_PER_CASE_COGS = 8;
function monthToQuarter(mk: string): string {
  const [y, m] = mk.split("-").map(Number);
  const q = m <= 3 ? 1 : m <= 6 ? 2 : m <= 9 ? 3 : 4;
  return `${y}-Q${q}`;
}
type CogsAssumption = { sku: string; quarter: string; cogs_per_unit: number };
function lookupCogs(assumptions: CogsAssumption[], sku: string, mk: string): number {
  const q = monthToQuarter(mk);
  const row = assumptions.find(a => a.sku === sku && a.quarter === q);
  return row ? row.cogs_per_unit * UNITS_PER_CASE_COGS : 0;
}

// ─── FIFO Forecast simulation engine ───
// Generates month-by-month IP & FP stock with lot-level tracking.
// 13-month horizon: current month + 12 forward.
const FORECAST_HORIZON_MONTHS = (() => {
  const out: { key: string; label: string }[] = [];
  const MONTHS_EN = ["","Jan","Feb","Mar","Apr","May","Jun","Jul","Aug","Sep","Oct","Nov","Dec"];
  let y = 2026, m = 8; // Start from Aug 2026 (previous month anchor)
  while (y < 2029) {
    out.push({ key: `${y}-${String(m).padStart(2,"0")}`, label: `${MONTHS_EN[m]} ${String(y).slice(-2)}` });
    m++; if (m > 12) { m = 1; y++; }
  }
  return out;
})();
// Reverse lookup: month-key → full label for DB matching
const MK_TO_FULL_LABEL: Record<string,string> = Object.fromEntries(
  FORECAST_KEYS_OPS.map((mk, i) => [mk, FORECAST_MONTHS_OPS_FULL[i]])
);

type FifoLot = { id: string; qty: number; remaining: number; costPerUnit: number; monthArrived: string; label: string };
type ForecastMonthResult = {
  mk: string; ml: string;
  ipStock: Record<string, { qty: number; value: number }>;
  ipReceived: Record<string, number>;
  ipConsumed: Record<string, number>;
  ipReceivedValue: Record<string, number>;  // $ value of received materials
  ipConsumedValue: Record<string, number>;  // $ value of consumed materials (FIFO cost)
  fpStock: Record<string, { cases: number; value: number }>;
  fpProduced: Record<string, number>;
  fpSold: Record<string, number>;
  fpCogs: Record<string, number>;
  ipPayments: number;
  tollPayments: number;
  totalPayments: number;
  ipLots: Record<string, FifoLot[]>;
  fpLots: Record<string, FifoLot[]>;
};

function runFifoForecast(
  ipStartStock: Record<string, { qty: number; costPerUnit: number }>,
  fpStartStock: Record<string, { cases: number; totalValue: number }>,
  ipPOs: IPForecastPO[],
  prodPlan: { sku: string; cases: number; month: string }[],
  salesFcst: Record<string, Record<string, number>>,
  bomQty: Record<string, Record<string, number>>,
  tollingPerCase: number,
  allMaterials: string[],
  skuList: string[],
  realConsumption?: { material: string; qty: number; month: string }[],
  monthsOverride?: { key: string; label: string }[],
): ForecastMonthResult[] {
  const MONTHS = monthsOverride ?? FORECAST_HORIZON_MONTHS;
  // Initialize IP lots
  const ipLots: Record<string, FifoLot[]> = {};
  for (const mat of allMaterials) {
    const s = ipStartStock[mat];
    ipLots[mat] = (s && s.qty > 0)
      ? [{ id: "s0", qty: s.qty, remaining: s.qty, costPerUnit: s.costPerUnit, monthArrived: MONTHS[0].key, label: "Starting" }]
      : [];
  }
  // Initialize FP lots
  const fpLots: Record<string, FifoLot[]> = {};
  for (const sku of skuList) {
    const s = fpStartStock[sku];
    if (s && s.cases > 0) {
      const cpc = s.totalValue / s.cases;
      fpLots[sku] = [{ id: "s0", qty: s.cases, remaining: s.cases, costPerUnit: cpc, monthArrived: MONTHS[0].key, label: "Starting" }];
    } else {
      fpLots[sku] = [];
    }
  }

  return MONTHS.map((m) => {
    const r: ForecastMonthResult = {
      mk: m.key, ml: m.label,
      ipStock: {}, ipReceived: {}, ipConsumed: {}, ipReceivedValue: {}, ipConsumedValue: {},
      fpStock: {}, fpProduced: {}, fpSold: {}, fpCogs: {},
      ipPayments: 0, tollPayments: 0, totalPayments: 0,
      ipLots: {}, fpLots: {},
    };

    // 1) Receive IP POs
    for (const po of ipPOs) {
      if (po.mRecv === m.key && po.qty > 0) {
        const cpu = (po.matCost + po.freight) / po.qty;
        if (!ipLots[po.material]) ipLots[po.material] = [];
        ipLots[po.material].push({ id: `PO${po.id}`, qty: po.qty, remaining: po.qty, costPerUnit: cpu, monthArrived: m.key, label: `PO#${po.id}` });
        r.ipReceived[po.material] = (r.ipReceived[po.material] ?? 0) + po.qty;
        r.ipReceivedValue[po.material] = (r.ipReceivedValue[po.material] ?? 0) + (po.matCost + po.freight);
      }
    }

    // 1.5) Real IP consumption from ip_movements (Out) — consume FIFO lots
    if (realConsumption) {
      for (const rc of realConsumption) {
        if (rc.month !== m.key || rc.qty <= 0) continue;
        let rem = rc.qty;
        let consumedCost = 0;
        for (const lot of (ipLots[rc.material] ?? [])) {
          if (rem <= 0) break;
          const take = Math.min(lot.remaining, rem);
          consumedCost += take * lot.costPerUnit;
          lot.remaining -= take;
          rem -= take;
        }
        r.ipConsumed[rc.material] = (r.ipConsumed[rc.material] ?? 0) + (rc.qty - rem);
        r.ipConsumedValue[rc.material] = (r.ipConsumedValue[rc.material] ?? 0) + consumedCost;
      }
    }

    // 2) Production: consume IP FIFO → create FP lots
    for (const pr of prodPlan) {
      if (pr.month !== m.key || pr.cases <= 0) continue;
      const bom = bomQty[pr.sku] ?? {};
      let ingredientCost = 0;
      for (const [mat, qtyPerCase] of Object.entries(bom)) {
        if (qtyPerCase <= 0) continue;
        const totalNeed = pr.cases * qtyPerCase;
        let rem = totalNeed, cost = 0;
        for (const lot of (ipLots[mat] ?? [])) {
          if (rem <= 0) break;
          const take = Math.min(lot.remaining, rem);
          cost += take * lot.costPerUnit;
          lot.remaining -= take;
          rem -= take;
        }
        r.ipConsumed[mat] = (r.ipConsumed[mat] ?? 0) + (totalNeed - rem);
        r.ipConsumedValue[mat] = (r.ipConsumedValue[mat] ?? 0) + cost;
        ingredientCost += cost;
      }
      const cpc = (ingredientCost / pr.cases) + tollingPerCase;
      if (!fpLots[pr.sku]) fpLots[pr.sku] = [];
      fpLots[pr.sku].push({ id: `PR${pr.sku}${m.key}`, qty: pr.cases, remaining: pr.cases, costPerUnit: cpc, monthArrived: m.key, label: `Prod ${m.label}` });
      r.fpProduced[pr.sku] = (r.fpProduced[pr.sku] ?? 0) + pr.cases;
      r.fpCogs[pr.sku] = cpc;
    }

    // 3) Sales: consume FP FIFO
    for (const sku of skuList) {
      const qty = salesFcst[sku]?.[m.key] ?? 0;
      if (qty <= 0) continue;
      let rem = qty;
      for (const lot of (fpLots[sku] ?? [])) {
        if (rem <= 0) break;
        const take = Math.min(lot.remaining, rem);
        lot.remaining -= take;
        rem -= take;
      }
      r.fpSold[sku] = qty - rem;
    }

    // 4) Payments
    for (const po of ipPOs) {
      if (po.mPay === m.key) r.ipPayments += (po.matCost + po.freight);
    }
    for (const pr of prodPlan) {
      if (pr.month === m.key && pr.cases > 0) r.tollPayments += pr.cases * tollingPerCase;
    }
    r.totalPayments = r.ipPayments + r.tollPayments;

    // 5) Stock snapshots
    for (const mat of allMaterials) {
      const lots = ipLots[mat] ?? [];
      const rawQ = lots.reduce((s, l) => s + l.remaining, 0);
      const rawV = lots.reduce((s, l) => s + l.remaining * l.costPerUnit, 0);
      r.ipStock[mat] = { qty: Math.max(0, Math.round(rawQ)), value: Math.max(0, Math.round(rawV)) };
    }
    for (const sku of skuList) {
      const lots = fpLots[sku] ?? [];
      r.fpStock[sku] = { cases: lots.reduce((s, l) => s + l.remaining, 0), value: lots.reduce((s, l) => s + l.remaining * l.costPerUnit, 0) };
    }
    // Deep-copy lot state
    for (const mat of allMaterials) r.ipLots[mat] = (ipLots[mat] ?? []).filter(l => l.remaining > 0.01).map(l => ({ ...l }));
    for (const sku of skuList) r.fpLots[sku] = (fpLots[sku] ?? []).filter(l => l.remaining > 0.5).map(l => ({ ...l }));

    return r;
  });
}

const MANUAL_PROD_KEY = "baris.ops.manualProd.v1";
const SKU_MINS_KEY = "baris.ops.skuMins.v1";
const BOM_PCT_KEY = "baris.ops.bomPct.v1";
const LEAD_KEY = "baris.ops.leadTimes.v1";
const DEFAULT_LEAD_WEEKS = 4;

const OPS_SKU_COLORS: Record<string,string> = {
  XD:"#1C2340",PW:"#A3224A",HM:"#3B82F6",WM:"#10B981",WD:"#F59E0B",Matcha:"#8B5CF6",
  DS:"#EC4899",VS:"#FB7185",CS:"#F97316",
};

/** Forecast sales by SKU — mirrors the Sales → By SKU table exactly. */
function CommittedRequirements({ planScenario, onPlanScenarioChange, forecast, months }: { planScenario: SalesScenario; onPlanScenarioChange: (s: SalesScenario) => void; forecast: Record<string,number[]>; months: string[] }) {
  const SKUS_ORDER = PROC_SKUS;
  const skuData = useMemo(() => SKUS_ORDER.map(sku => {
    const vals = months.map((_,i) => Math.round(forecast[sku]?.[i] ?? 0));
    return { sku, months: vals, total: vals.reduce((a,b) => a+b, 0) };
  }), [forecast, months]);
  const grandTotal = skuData.reduce((s,d) => s+d.total, 0);
  const mixSlices = SKUS_ORDER.map(sku => ({ key:sku, color:OPS_SKU_COLORS[sku]??"#888", cases:skuData.find(d=>d.sku===sku)?.total??0 }));

  function exportCsv(){
    const head = ["SKU","MIX",...months,"TOTAL"];
    const rows = skuData.map(s=>[s.sku,grandTotal>0?Math.round(s.total/grandTotal*100)+"%":"0%",...s.months,s.total]);
    const csv=[head,...rows].map(r=>r.join(",")).join("\n");
    const url=URL.createObjectURL(new Blob([csv],{type:"text/csv"}));
    const a=document.createElement("a"); a.href=url; a.download="forecast-by-sku.csv"; a.click();
    URL.revokeObjectURL(url);
  }

  return (
    <div className="space-y-5">
      <div className="rounded-2xl border border-border bg-card p-5 shadow-sm">
        <div className="flex flex-wrap items-center justify-between gap-3 mb-3">
          <div>
            <h3 className="text-sm font-bold" style={{color:"#1C2340"}}>Forecast sales by SKU — {planScenario} scenario</h3>
            <p className="text-xs text-muted-foreground">Monthly forecast driving this whole tab. Switch scenario to recalculate schedule, stock, shopping &amp; payments.</p>
          </div>
          <div className="flex items-center gap-2">
            <div className="flex gap-1 rounded-xl bg-muted p-1">
              {(["Pessimistic","Normal","Optimistic"] as const).map(s=>(
                <button key={s} onClick={()=>onPlanScenarioChange(s)}
                  className={`rounded-lg px-2.5 py-1 text-xs font-semibold ${planScenario===s?"text-white":"text-muted-foreground"}`}
                  style={planScenario===s?{backgroundColor:s==="Pessimistic"?"#EF4444":s==="Normal"?"#1C2340":"#10B981"}:{}}>
                  {s}
                </button>
              ))}
            </div>
            <button onClick={exportCsv} className="rounded-full border border-border px-3 py-1 text-xs font-semibold text-muted-foreground hover:text-foreground">Export CSV</button>
          </div>
        </div>
        <div className="flex gap-2 flex-wrap mb-3">
          {mixSlices.map(s=>(
            <div key={s.key} className="flex items-center gap-1.5 rounded-xl border border-border px-3 py-2">
              <span className="w-3 h-3 rounded-sm" style={{backgroundColor:s.color}}/>
              <span className="text-xs font-semibold">{s.key}</span>
              <span className="text-xs text-muted-foreground">{grandTotal>0?Math.round(s.cases/grandTotal*100):0}%</span>
            </div>
          ))}
        </div>
        <div className="h-3 rounded-full overflow-hidden flex">
          {mixSlices.map(s=>(
            <div key={s.key} style={{width:`${grandTotal>0?s.cases/grandTotal*100:0}%`,backgroundColor:s.color}} title={`${s.key}: ${grandTotal>0?Math.round(s.cases/grandTotal*100):0}%`}/>
          ))}
        </div>
      </div>
      <div className="overflow-x-auto rounded-2xl border border-border bg-card shadow-sm">
        <table className="w-full text-xs min-w-max">
          <thead>
            <tr className="text-[11px] uppercase tracking-wide text-muted-foreground bg-muted/40 border-b border-border">
              <th className="px-4 py-2.5 text-left">SKU</th>
              <th className="px-4 py-2.5 text-center">Mix</th>
              {months.map(label=><th key={label} className="px-3 py-2.5 text-right w-16">{label}</th>)}
              <th className="px-4 py-2.5 text-right font-bold">Total</th>
            </tr>
          </thead>
          <tbody>
            {skuData.map(s=>(
              <tr key={s.sku} className="border-t border-border/60 hover:bg-muted/20">
                <td className="px-4 py-1.5 font-semibold">
                  <div className="flex items-center gap-2">
                    <span className="w-2 h-2 rounded-sm" style={{backgroundColor:OPS_SKU_COLORS[s.sku]}}/>
                    {s.sku}
                  </div>
                </td>
                <td className="px-4 py-1.5 text-center text-muted-foreground">{grandTotal>0?Math.round(s.total/grandTotal*100):0}%</td>
                {s.months.map((v,i)=><td key={i} className="px-3 py-1.5 text-right font-mono">{v.toLocaleString()}</td>)}
                <td className="px-4 py-1.5 text-right font-mono font-bold">{s.total.toLocaleString()}</td>
              </tr>
            ))}
            <tr className="border-t-2 border-border font-bold" style={{backgroundColor:"#1C2340",color:"#fff"}}>
              <td className="px-4 py-2">TOTAL</td>
              <td className="px-4 py-2 text-center">100%</td>
              {months.map((label,i)=><td key={label} className="px-3 py-2 text-right font-mono">{skuData.reduce((a,s)=>a+(s.months[i]??0),0).toLocaleString()}</td>)}
              <td className="px-4 py-2 text-right font-mono">{grandTotal.toLocaleString()}</td>
            </tr>
          </tbody>
        </table>
      </div>
    </div>
  );
}

function calcCOGSFull(prices: Record<string,number>, costs: typeof DEFAULT_PROD_COSTS, matScrap: Record<string,number>, matOverfill: Record<string,number>, bomQty: Record<string, Record<string, number>>, skuList?: string[]) {
  const skus = skuList ?? PROC_SKUS;
  return Object.fromEntries(skus.map(sku => {
    const bom = bomQty[sku]??{};
    let berries=0,choc=0,other=0,pkg=0;
    for (const [mat,qty] of Object.entries(bom)) {
      if (!qty) continue;
      const price=prices[mat]??0;
      const factor=(()=>{const s=(matScrap[mat]??0)/100;const o=(matOverfill[mat]??0)/100;return (s<1?1/(1-s):1)*(1+o);})();
      const cost=qty*price*factor;   // per case
      if (isRawMat(mat) || !mat.startsWith("Cup") && !mat.startsWith("Lid") && !mat.startsWith("Sealer") && !mat.startsWith("Master")) {
        if (mat === "IQF Raspberries" || mat === "Strawberry") berries += cost;
        else if (mat.startsWith("Choc")) choc+=cost;
        else other+=cost;
      } else {
        pkg+=cost;
      }
    }
    const tollingCase=(costs.tolling_per_unit??0)*UNITS_PER_CASE_BOM;
    const per_case=berries+choc+other+pkg+tollingCase;
    const per_unit=per_case/UNITS_PER_CASE_BOM;
    return [sku,{berries:berries/UNITS_PER_CASE_BOM,choc:choc/UNITS_PER_CASE_BOM,other:other/UNITS_PER_CASE_BOM,pkg:pkg/UNITS_PER_CASE_BOM,tolling:costs.tolling_per_unit,per_unit,per_case}];
  }));
}

/** ─── Production schedule: purely manual. User enters all production values. ── */
function calcProdSchedule(
  stockBySku: Record<string,number>,
  orders: any[],
  _safetyWoh: number,
  _minRun: number,
  _freqMonths: number,
  FORECAST_SKU_OPS: Record<string,number[]>,
  wipBySku: Record<string,number>,
  _skuMinRuns: Record<string,number>,
  manualProd: Record<string,number[]>,
  _optimizeTruck: boolean,
  bomQty: Record<string, Record<string, number>>,
  matScrap: Record<string,number>,
  matOverfill: Record<string,number>,
  procSkuList?: string[],
) {
  const skuList = procSkuList ?? PROC_SKUS;
  const SK: Record<string,string>={XD:"xd_cases",PW:"pw_cases",HM:"hm_cases",WM:"wm_cases",WD:"wd_cases",Matcha:"matcha_cases"};
  const committed: Record<string,number>={};
  const openOrders = orders.filter(o => COMMITTED_STATUSES.includes(o.status));
  for(const sku of SKUS) committed[sku]=openOrders.reduce((s,o)=>s+(Number(o[SK[sku]])||0),0);
  const plan: Record<string,number[]>={};
  const stockProj: Record<string,number[]>={};
  const ingNeeded: Record<string,number>={};
  const ingByMonth: Record<string,number[]>={};
  for(const sku of skuList) {
    let running=Math.max(0,(stockBySku[sku]??0)-(committed[sku]??0))+(wipBySku[sku]??0);
    plan[sku]=[]; stockProj[sku]=[];
    for(let i=0;i<FORECAST_MONTHS_OPS.length;i++) {
      // Skip past months: today's stock already reflects those sales
      const fcst = i >= CURRENT_OPS_MONTH_IDX ? (FORECAST_SKU_OPS[sku]?.[i]??0) : 0;
      const produce = i >= CURRENT_OPS_MONTH_IDX ? (manualProd[sku]?.[i] ?? 0) : 0;
      plan[sku].push(produce);
      running=running+produce-fcst;
      stockProj[sku].push(Math.round(running));
      if(produce>0) {
        const bom=bomQty[sku]??{};
        for(const [mat,q] of Object.entries(bom)) {
          if(!q) continue;
          const factor=(()=>{const s=(matScrap[mat]??0)/100;const o=(matOverfill[mat]??0)/100;return (s<1?1/(1-s):1)*(1+o);})();
          const qty=q*produce*factor;
          ingNeeded[mat]=(ingNeeded[mat]??0)+qty;
          if(!ingByMonth[mat]) ingByMonth[mat]=FORECAST_MONTHS_OPS.map(()=>0);
          ingByMonth[mat][i]+=qty;
        }
      }
    }
  }
  return {plan,stockProj,ingNeeded,ingByMonth};
}
function ProcurementTab({ movements, orders, baseline, ipMovements, onAdded }: { movements: FPRow[]; orders: any[]; baseline: BaselineRow[]; ipMovements: IPRow[]; onAdded: () => void }) {
  const [procTab, setProcTab] = useState<ProcSubTab>("schedule");
  const [ipMovView, setIpMovView] = useState<"units"|"value">("units");

  // ─── FP COGS Assumptions: per SKU per quarter, stored in Supabase ───
  const [cogsAssumptions, setCogsAssumptions] = useState<CogsAssumption[]>([]);
  const [cogsLoading, setCogsLoading] = useState(true);
  useEffect(() => {
    supabase.from("fp_cogs_assumptions").select("sku,quarter,cogs_per_unit")
      .then(({ data }) => { if (data) setCogsAssumptions(data); setCogsLoading(false); });
  }, []);
  const saveCogsAssumption = async (sku: string, quarter: string, val: number) => {
    const rounded = Math.round(val * 100) / 100;
    setCogsAssumptions(prev => {
      const idx = prev.findIndex(a => a.sku === sku && a.quarter === quarter);
      if (idx >= 0) { const next = [...prev]; next[idx] = { ...next[idx], cogs_per_unit: rounded }; return next; }
      return [...prev, { sku, quarter, cogs_per_unit: rounded }];
    });
    await supabase.from("fp_cogs_assumptions").upsert(
      { sku, quarter, cogs_per_unit: rounded, updated_at: new Date().toISOString() },
      { onConflict: "sku,quarter" }
    );
  };

  const [safetyWoh,  setSafetyWoh]  = useState(()=>{
    try { const v = window.localStorage.getItem("baris.ops.safetyWoh.v1"); if (v) return Number(v); } catch {} return 6;
  });
  const [minRun,     setMinRun]     = useState(()=>{
    try { const v = window.localStorage.getItem("baris.ops.minRun.v1"); if (v) return Number(v); } catch {} return 2000;
  });
  const [freqMonths, setFreqMonths] = useState(()=>{
    try { const v = window.localStorage.getItem("baris.ops.freqMonths.v1"); if (v) return Number(v); } catch {} return 3;
  });
  useEffect(()=>{ try { window.localStorage.setItem("baris.ops.safetyWoh.v1", String(safetyWoh)); } catch {} },[safetyWoh]);
  useEffect(()=>{ try { window.localStorage.setItem("baris.ops.minRun.v1", String(minRun)); } catch {} },[minRun]);
  useEffect(()=>{ try { window.localStorage.setItem("baris.ops.freqMonths.v1", String(freqMonths)); } catch {} },[freqMonths]);
  // ─── Ingredient Prices: draft in localStorage, publish to Supabase ───
  const [ingPrices, setIngPrices] = useState<Record<string,number>>(() => {
    try { const raw = window.localStorage.getItem("baris.ops.ingPrices.v2"); if (raw) return {...DEFAULT_ING_PRICES, ...JSON.parse(raw)}; } catch {}
    return {...DEFAULT_ING_PRICES};
  });
  const [ingPricesPublished, setIngPricesPublished] = useState<Record<string,number>>({});
  const [ingPricesDirty, setIngPricesDirty] = useState(false);
  useEffect(() => { try { window.localStorage.setItem("baris.ops.ingPrices.v2", JSON.stringify(ingPrices)); } catch {} }, [ingPrices]);
  // Load published prices from Supabase on mount
  useEffect(() => {
    (async () => {
      try {
        const { data } = await (supabase.from("ops_published" as any) as any).select("value").eq("key", "ingredient_prices").maybeSingle();
        if (data?.value && typeof data.value === "object" && Object.keys(data.value).length > 0) {
          const pub = data.value as Record<string, number>;
          setIngPricesPublished(pub);
          try { if (!window.localStorage.getItem("baris.ops.ingPrices.v2")) setIngPrices(prev => ({...prev, ...pub})); } catch {}
        }
      } catch (e) { console.error("Failed to load published prices:", e); }
    })();
  }, []);
  async function publishIngPrices() {
    const { error } = await supabase.from("ops_published" as any).upsert({ key: "ingredient_prices", value: ingPrices, published_at: new Date().toISOString() });
    if (error) { toast.error("Failed to publish prices: " + error.message); return; }
    setIngPricesPublished(ingPrices); setIngPricesDirty(false);
    toast.success("✅ Ingredient prices published for all users");
  }
  function handleIngPriceChange(mat: string, val: number) {
    setIngPrices(p => ({...p, [mat]: val}));
    setIngPricesDirty(true);
  }

  // ─── Production Costs: draft in localStorage, publish to Supabase ───
  const [prodCosts, setProdCosts] = useState(() => {
    try { const raw = window.localStorage.getItem("baris.ops.prodCosts.v2"); if (raw) return {...DEFAULT_PROD_COSTS, ...JSON.parse(raw)}; } catch {}
    return {...DEFAULT_PROD_COSTS};
  });
  const [prodCostsDirty, setProdCostsDirty] = useState(false);
  useEffect(() => { try { window.localStorage.setItem("baris.ops.prodCosts.v2", JSON.stringify(prodCosts)); } catch {} }, [prodCosts]);
  useEffect(() => {
    (async () => {
      try {
        const { data } = await (supabase.from("ops_published" as any) as any).select("value").eq("key", "production_costs").maybeSingle();
        if (data?.value && typeof data.value === "object" && Object.keys(data.value).length > 0) {
          const pub = data.value as Record<string, number>;
          try { if (!window.localStorage.getItem("baris.ops.prodCosts.v2")) setProdCosts((prev: any) => ({...prev, ...pub})); } catch {}
        }
      } catch (e) { console.error("Failed to load published costs:", e); }
    })();
  }, []);
  // ── Current raw-material stock: defaults live from I&P Summary (net on-hand), editable override ──
  // From I&P: stock = only RECEIVED purchases minus consumption; ordered = In not yet received.
  const { ipOnHand, ipOrdered } = useMemo(() => {
    const stock: Record<string, number> = {};
    const ordered: Record<string, number> = {};
    for (const m of (ipMovements ?? [])) {
      const proc = resolveToProc((m as any).material);
      if (!proc) continue;
      const q = Number(m.quantity || 0);
      const received = (m as any).received ?? false;
      if (m.type === "In") {
        if (received) stock[proc] = (stock[proc] ?? 0) + q;   // arrived → counts as stock
        else if (m.concept === "Procurement") ordered[proc] = (ordered[proc] ?? 0) + q;  // only Procurement on the way counts as "Ordered"
      } else {
        stock[proc] = (stock[proc] ?? 0) - q;                 // consumption reduces stock
      }
    }
    return { ipOnHand: stock, ipOrdered: ordered };
  }, [ipMovements]);
  const [ingInvOverride, setIngInvOverride] = useState<Record<string,string>>(() => {
    try { const raw = window.localStorage.getItem("baris.ops.ingInvOverride.v1"); if (raw) return JSON.parse(raw); } catch {}
    return {};
  });
  useEffect(()=>{ try { window.localStorage.setItem("baris.ops.ingInvOverride.v1", JSON.stringify(ingInvOverride)); } catch {} },[ingInvOverride]);
  // ─── Raw material stock: draft override (per-browser) → published fixed baseline (Supabase, shared) → live I&P on-hand ───
  const [ingStockPublished, setIngStockPublished] = useState<Record<string, number>>({});
  useEffect(() => {
    (async () => {
      try {
        const { data } = await (supabase.from("ops_published" as any) as any).select("value").eq("key", "raw_material_stock").maybeSingle();
        if (data?.value && typeof data.value === "object" && Object.keys(data.value).length > 0) {
          setIngStockPublished(data.value as Record<string, number>);
        }
      } catch (e) { console.error("Failed to load published raw material stock:", e); }
    })();
  }, []);
  async function publishIngStock() {
    const snapshot: Record<string, number> = {};
    for (const k of ALL_INGS) snapshot[k] = parseInt(ingInv[k]) || 0;
    const { error } = await supabase.from("ops_published" as any).upsert({ key: "raw_material_stock", value: snapshot, published_at: new Date().toISOString() });
    if (error) { toast.error("Failed to publish stock: " + error.message); return; }
    setIngStockPublished(snapshot);
    toast.success("🔒 Stock values fijados para todos los usuarios");
  }
  // Effective inventory: manual (per-browser) override wins; then the published shared baseline; otherwise the live I&P on-hand.
  const ingInv: Record<string,string> = useMemo(() => {
    const o: Record<string,string> = {};
    for (const k of ALL_INGS) {
      o[k] = (ingInvOverride[k] !== undefined && ingInvOverride[k] !== "")
        ? ingInvOverride[k]
        : (ingStockPublished[k] != null ? String(Math.round(ingStockPublished[k])) : (ipOnHand[k] != null ? String(Math.round(ipOnHand[k])) : ""));
    }
    // Also include any overridden extra materials (from Supabase)
    for (const k of Object.keys(ingInvOverride)) {
      if (!o[k] && ingInvOverride[k] !== undefined && ingInvOverride[k] !== "") {
        o[k] = ingInvOverride[k];
      }
    }
    return o;
  }, [ingInvOverride, ipOnHand, ingStockPublished]);
  const setIngInv = (updater: any) => {
    setIngInvOverride(prev => {
      const cur: Record<string,string> = {};
      for (const k of ALL_INGS) cur[k] = prev[k] ?? "";
      for (const k of Object.keys(prev)) cur[k] = prev[k] ?? "";
      const next = typeof updater === "function" ? updater(cur) : updater;
      return next;
    });
  };
  const resetIngInv = (mat: string) => setIngInvOverride(prev => { const n = {...prev}; delete n[mat]; return n; });
  const resetAllIngInv = () => { setIngInvOverride({}); toast.success("Stock reset to IP Summary values"); };
  // ── Payment terms per material (drives Shopping "Paid by" & Payments timing) ──
  const [payTerms, setPayTerms] = useState<Record<string,PayTerm>>(() =>
    Object.fromEntries(ALL_INGS.map(k=>[k,"lead" as PayTerm]))
  );
  // ─── Editable BOM — Supabase: ops_bom. Falls back to hardcoded BOM_QTY. ───
  const [bomQty, setBomQty] = useState<Record<string, Record<string, number>>>(
    () => JSON.parse(JSON.stringify(BOM_QTY))
  );
  const [bomFromDb, setBomFromDb] = useState(false);
  useEffect(() => {
    (async () => {
      try {
        const { data } = await (supabase.from("ops_bom" as any) as any).select("*");
        if (data && data.length > 0) {
          const bom: Record<string, Record<string, number>> = JSON.parse(JSON.stringify(BOM_QTY));
          for (const row of data) {
            const sku = NEW_SKU_NAME_TO_CODE[row.sku] ?? row.sku;
            if (!bom[sku]) bom[sku] = {};
            bom[sku][row.material] = Number(row.qty_per_case) || 0;
          }
          setBomQty(bom);
          setBomFromDb(true);
        }
      } catch (e) { console.error("Failed to load BOM:", e); }
    })();
  }, []);
  function setBomQtyCell(sku:string, mat:string, val:number){
    setBomQty(prev=>({...prev,[sku]:{...(prev[sku]??{}),[mat]:val}}));
    // Save to Supabase
    supabase.from("ops_bom" as any).upsert(
      { sku, material: mat, qty_per_case: val },
      { onConflict: "sku,material" }
    ).then(({ error }) => { if (error) console.error("BOM save error:", error); });
  }
  // Editing the % re-derives qty using the SKU's current total raw lbs as basis
  function setBomPctCell(sku:string, mat:string, pct:number){
    setBomQty(prev=>{
      const row=prev[sku]??{};
      const rawTotal=RAW_MATS.reduce((s,m)=>s+(row[m]??0),0);
      const basis = rawTotal>0 ? rawTotal : LBS_PER_CASE_BOM;
      const newVal = (pct/100)*basis;
      // Save to Supabase
      supabase.from("ops_bom" as any).upsert({ sku, material: mat, qty_per_case: newVal }, { onConflict: "sku,material" })
        .then(({ error }) => { if (error) console.error("BOM save error:", error); });
      return {...prev,[sku]:{...row,[mat]:newVal}};
    });
  }
  async function resetBom(){
    const defaults = JSON.parse(JSON.stringify(BOM_QTY));
    setBomQty(defaults);
    // Overwrite all BOM rows in Supabase
    const rows: {sku:string;material:string;qty_per_case:number}[] = [];
    for (const [sku, mats] of Object.entries(defaults)) {
      for (const [mat, qty] of Object.entries(mats as Record<string,number>)) {
        rows.push({ sku, material: mat, qty_per_case: qty });
      }
    }
    if (rows.length > 0) await supabase.from("ops_bom" as any).upsert(rows, { onConflict: "sku,material" });
    toast.success("BOM reset to defaults (Supabase updated)");
  }
  // ─── Bulk BOM upload (CSV): sku,material,qty_per_case — overwrites Supabase ops_bom for everyone ───
  const bomUploadRef = useRef<HTMLInputElement>(null);
  const [bomUploading, setBomUploading] = useState(false);
  function parseBomCsv(text: string): { sku: string; material: string; qty_per_case: number }[] {
    const lines = text.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
    if (lines.length === 0) return [];
    const splitLine = (l: string) => l.split(",").map(c => c.trim().replace(/^"|"$/g, ""));
    let start = 0;
    const firstCols = splitLine(lines[0]).map(c => c.toLowerCase());
    if (firstCols.includes("sku") && firstCols.includes("material")) start = 1; // header row present
    const out: { sku: string; material: string; qty_per_case: number }[] = [];
    for (let i = start; i < lines.length; i++) {
      const cols = splitLine(lines[i]);
      if (cols.length < 3) continue;
      const [sku, material, qtyStr] = cols;
      const qty = Number(qtyStr.replace(/,/g, ""));
      if (!sku || !material || Number.isNaN(qty)) continue;
      out.push({ sku, material, qty_per_case: qty });
    }
    return out;
  }
  async function handleBomUpload(file: File) {
    setBomUploading(true);
    try {
      const text = await file.text();
      const rows = parseBomCsv(text);
      if (rows.length === 0) {
        toast.error("No se pudieron leer filas del archivo. Formato esperado: sku,material,qty_per_case");
        return;
      }
      const { error } = await supabase.from("ops_bom" as any).upsert(rows, { onConflict: "sku,material" });
      if (error) throw error;
      // Reflect immediately in local state for every SKU touched
      setBomQty(prev => {
        const next = { ...prev };
        for (const r of rows) {
          next[r.sku] = { ...(next[r.sku] ?? {}), [r.material]: r.qty_per_case };
        }
        return next;
      });
      setBomFromDb(true);
      toast.success(`BOM actualizado para todos los usuarios (${rows.length} filas) — Supabase`);
    } catch (e: any) {
      console.error("BOM upload error:", e);
      toast.error("Error al subir el BOM: " + (e?.message ?? "desconocido"));
    } finally {
      setBomUploading(false);
      if (bomUploadRef.current) bomUploadRef.current.value = "";
    }
  }
  // ─── Editable material master: scrap %, overfill %, lead weeks, payment terms (Supabase: ops_raw_materials) ───
  const [dbMaterials, setDbMaterials] = useState<{pack_size?:number;material:string;scrap_pct:number;overfill_pct:number;lead_time_weeks:number;payment_terms:string;default_price:number;unit:string;active:boolean;sort_order:number}[]>([]);
  const [rmLoaded, setRmLoaded] = useState(false);
  useEffect(() => {
    (async () => {
      try {
        const { data } = await (supabase.from("ops_raw_materials" as any) as any).select("*").order("sort_order");
        if (data && data.length > 0) {
        setDbMaterials(data as any);
        // Merge DB values into state
        const sc: Record<string,number> = {...DEFAULT_SCRAP};
        const ov: Record<string,number> = {...DEFAULT_OVERFILL};
        const lt: Record<string,number> = {...DEFAULT_LEAD_MAT};
        const pt: Record<string,PayTerm> = {};
        for (const r of data) {
          sc[r.material] = Number(r.scrap_pct) || 0;
          ov[r.material] = Number(r.overfill_pct) || 0;
          lt[r.material] = Number(r.lead_time_weeks) || 4;
          pt[r.material] = (r.payment_terms ?? "lead") as PayTerm;
        }
        setMatScrap(prev => ({...prev, ...sc}));
        setMatOverfill(prev => ({...prev, ...ov}));
        setLeadTimes(prev => ({...prev, ...lt}));
        setPayTerms(prev => ({...prev, ...pt}));
      }
      } catch (e) { console.error("Failed to load raw materials:", e); }
      setRmLoaded(true);
    })();
  }, []);

  // Dynamic materials list = hardcoded + any extra from Supabase
  const extraMaterials = useMemo(() => {
    const hardcoded = new Set(ALL_INGS);
    return dbMaterials.filter(m => m.active && !hardcoded.has(m.material)).map(m => m.material);
  }, [dbMaterials]);
  // Hidden materials — persisted so deletes survive reload
  const [hiddenMaterials, setHiddenMaterials] = useState<Set<string>>(() => {
    try { const v = window.localStorage.getItem("baris.ops.hiddenMats"); if (v) return new Set(JSON.parse(v)); } catch {}
    return new Set();
  });
  // Live material lists used by ALL tabs — extras classified by their UOM
  const extraRaw = useMemo(() => extraMaterials.filter(m => {
    const db = dbMaterials.find(d => d.material === m);
    return !db?.unit || db.unit !== "units"; // lbs/kg/gal → raw
  }), [extraMaterials, dbMaterials]);
  const extraPack = useMemo(() => extraMaterials.filter(m => {
    const db = dbMaterials.find(d => d.material === m);
    return db?.unit === "units"; // units → packaging
  }), [extraMaterials, dbMaterials]);
  const rawMatsLive = useMemo(() =>
    [...RAW_MATS, ...extraRaw].filter(m => !hiddenMaterials.has(m)),
    [extraRaw, hiddenMaterials]);
  const packMatsLive = useMemo(() =>
    [...PACK_MATS, ...extraPack].filter(m => !hiddenMaterials.has(m)),
    [extraPack, hiddenMaterials]);
  const allMaterialsList = useMemo(() => [...rawMatsLive, ...packMatsLive], [rawMatsLive, packMatsLive]);
  const isRawMatLive = (m: string) => rawMatsLive.includes(m);

  const [matScrap, setMatScrap] = useState<Record<string,number>>(() => ({...DEFAULT_SCRAP}));
  const [matOverfill, setMatOverfill] = useState<Record<string,number>>(() => ({...DEFAULT_OVERFILL}));
  const [leadTimes, setLeadTimes] = useState<Record<string,number>>(() => ({...DEFAULT_LEAD_MAT}));

  // Save material setting to Supabase
  function saveRawMatField(material: string, field: string, value: any) {
    supabase.from("ops_raw_materials" as any).upsert(
      { material, [field]: value },
      { onConflict: "material" }
    ).then(({ error }) => { if (error) console.error("Raw mat save error:", error); });
  }
  function setMatScrapAndSave(mat: string, val: number) {
    setMatScrap(m => ({...m, [mat]: val}));
    saveRawMatField(mat, "scrap_pct", val);
  }
  function setMatOverfillAndSave(mat: string, val: number) {
    setMatOverfill(m => ({...m, [mat]: val}));
    saveRawMatField(mat, "overfill_pct", val);
  }
  function setLeadTimeAndSave(mat: string, val: number) {
    setLeadTimes(l => ({...l, [mat]: val}));
    saveRawMatField(mat, "lead_time_weeks", val);
  }
  function setPayTermAndSave(mat: string, val: PayTerm) {
    setPayTerms(p => ({...p, [mat]: val}));
    saveRawMatField(mat, "payment_terms", val);
  }

  // Add new material
  const [showAddMat, setShowAddMat] = useState(false);
  const [newMatName, setNewMatName] = useState("");
  const [newMatUom, setNewMatUom] = useState("lbs");
  const [newMatPackSize, setNewMatPackSize] = useState("");
  async function addNewMaterial() {
    const name = newMatName.trim();
    if (!name) return;
    if (allMaterialsList.includes(name)) { toast.error("Material already exists"); return; }
    const nextOrder = dbMaterials.length > 0 ? Math.max(...dbMaterials.map(m => m.sort_order)) + 1 : 100;
    const uom = newMatUom || "lbs";
    const packSize = parseFloat(newMatPackSize) || 0;
    const { error } = await supabase.from("ops_raw_materials" as any).insert({
      material: name, unit: uom, scrap_pct: 0, overfill_pct: 0,
      lead_time_weeks: 4, payment_terms: "lead", default_price: 0, active: true, sort_order: nextOrder,
    });
    if (error) { toast.error("Failed to add material: " + error.message); return; }
    setDbMaterials(prev => [...prev, { material: name, scrap_pct: 0, overfill_pct: 0, lead_time_weeks: 4, payment_terms: "lead", default_price: 0, unit: uom, active: true, sort_order: nextOrder }]);
    // Set pack size in ING_PACK_SIZES for this session
    ING_PACK_SIZES[name] = packSize;
    setNewMatName(""); setNewMatUom("lbs"); setNewMatPackSize(""); setShowAddMat(false);
    toast.success(`✅ "${name}" added`);
  }

  // Rename material
  const [renamingMat, setRenamingMat] = useState<string|null>(null);
  const [renameValue, setRenameValue] = useState("");
  async function renameMaterial() {
    if (!renamingMat || !renameValue.trim()) return;
    const oldName = renamingMat;
    const newName = renameValue.trim();
    if (oldName === newName) { setRenamingMat(null); return; }
    if (allMaterialsList.includes(newName)) { toast.error(`"${newName}" already exists`); return; }
    const old = dbMaterials.find(m => m.material === oldName);
    // Delete old row first, then insert new (PK is material name, can't update it)
    await supabase.from("ops_raw_materials" as any).delete().eq("material", oldName);
    const { error: e1 } = await supabase.from("ops_raw_materials" as any).insert({
      material: newName, unit: old?.unit ?? "lbs", scrap_pct: old?.scrap_pct ?? 0,
      overfill_pct: old?.overfill_pct ?? 0, lead_time_weeks: old?.lead_time_weeks ?? 4,
      payment_terms: old?.payment_terms ?? "lead", default_price: old?.default_price ?? 0,
      active: true, sort_order: old?.sort_order ?? 100,
    });
    if (e1) { toast.error("Failed to rename: " + e1.message); return; }
    // Update BOM references
    const { data: bomRows } = await (supabase.from("ops_bom" as any) as any).select("*").eq("material", oldName);
    if (bomRows && bomRows.length > 0) {
      for (const row of bomRows) {
        await supabase.from("ops_bom" as any).upsert({ sku: row.sku, material: newName, qty_per_case: row.qty_per_case }, { onConflict: "sku,material" });
      }
      await supabase.from("ops_bom" as any).delete().eq("material", oldName);
    }
    // Update forecast PO references
    await supabase.from("ops_forecast_po" as any).update({ material: newName }).eq("material", oldName);
    setIpForecastPOs(prev => prev.map(p => p.material === oldName ? {...p, material: newName} : p));
    // Update local state
    setDbMaterials(prev => prev.map(m => m.material === oldName ? { ...m, material: newName } : m));
    setMatScrap(prev => { const n = {...prev}; n[newName] = n[oldName] ?? 0; delete n[oldName]; return n; });
    setMatOverfill(prev => { const n = {...prev}; n[newName] = n[oldName] ?? 0; delete n[oldName]; return n; });
    setLeadTimes(prev => { const n = {...prev}; n[newName] = n[oldName] ?? 4; delete n[oldName]; return n; });
    setPayTerms(prev => { const n = {...prev}; n[newName] = (n[oldName] ?? "lead") as PayTerm; delete n[oldName]; return n; });
    setIngPrices(prev => { const n = {...prev}; if (n[oldName] != null) { n[newName] = n[oldName]; delete n[oldName]; } return n; });
    setBomQty(prev => {
      const out = {...prev};
      for (const sku of Object.keys(out)) { if (out[sku][oldName] != null) { out[sku][newName] = out[sku][oldName]; delete out[sku][oldName]; } }
      return out;
    });
    setRenamingMat(null);
    toast.success(`✅ "${oldName}" renamed to "${newName}"`);
  }

  async function deleteMaterial(mat: string) {
    if (!confirm(`Delete "${mat}"? This removes it from Raw Materials, BOM, and all tabs.`)) return;
    await supabase.from("ops_raw_materials" as any).delete().eq("material", mat);
    await supabase.from("ops_bom" as any).delete().eq("material", mat);
    const affectedPOs = ipForecastPOs.filter(p => p.material === mat);
    if (affectedPOs.length > 0) toast("⚠️ " + affectedPOs.length + " Forecast PO(s) still reference this material");
    setDbMaterials(prev => prev.filter(m => m.material !== mat));
    setHiddenMaterials(prev => {
      const next = new Set([...prev, mat]);
      try { window.localStorage.setItem("baris.ops.hiddenMats", JSON.stringify([...next])); } catch {}
      return next;
    });
    setBomQty(prev => {
      const out = { ...prev };
      for (const sku of Object.keys(out)) delete out[sku][mat];
      return out;
    });
    setIngPrices(prev => { const n = { ...prev }; delete n[mat]; return n; });
    setMatScrap(prev => { const n = { ...prev }; delete n[mat]; return n; });
    setMatOverfill(prev => { const n = { ...prev }; delete n[mat]; return n; });
    setLeadTimes(prev => { const n = { ...prev }; delete n[mat]; return n; });
    setPayTerms(prev => { const n = { ...prev }; delete n[mat]; return n; });
    toast.success(`🗑️ "${mat}" deleted`);
  }
  const WIP_KEY="baris.ops.wip.v1";
  const [wip, setWip] = useState<Record<string,{cases:string;due:string}>>(
    Object.fromEntries(SKUS.map(s=>[s,{cases:"",due:""}])));
  const [shopScope, setShopScope] = useState<"3m"|"6m"|"9m"|"12m"|"15m"|"18m"|"custom">(()=>{
    try { const v = window.localStorage.getItem("baris.ops.shopScope.v1"); if (v && ["3m","6m","9m","12m","15m","18m","custom"].includes(v)) return v as any; } catch {} return "3m";
  });
  const [customScopeFrom, setCustomScopeFrom] = useState("");
  const [customScopeTo, setCustomScopeTo] = useState("");
  // Payment tab date filters — default: Aug 2026 onward
  const [payFrom, setPayFrom] = useState("2026-08");
  const [payTo, setPayTo] = useState("");
  const [bomView, setBomView] = useState<"qty"|"pct">("qty");
  // ─── NEW: truck optimization ───
  const [optimizeTruck, setOptimizeTruck] = useState(()=>{
    try { const v = window.localStorage.getItem("baris.ops.optimizeTruck.v1"); if (v) return v === "true"; } catch {} return false;
  });
  useEffect(()=>{ try { window.localStorage.setItem("baris.ops.shopScope.v1", shopScope); } catch {} },[shopScope]);
  useEffect(()=>{ try { window.localStorage.setItem("baris.ops.optimizeTruck.v1", String(optimizeTruck)); } catch {} },[optimizeTruck]);
  // ─── NEW: per-SKU minimum runs ───
  const [skuMinRuns, setSkuMinRuns] = useState<Record<string,number>>(
    () => {
      try { const raw = window.localStorage.getItem(SKU_MINS_KEY); if (raw) return JSON.parse(raw); } catch {}
      return Object.fromEntries(SKUS.map(s=>[s,0]));
    }
  );
  const [showSkuMins, setShowSkuMins] = useState(false);
  // ─── Production Plan: Supabase is source of truth, localStorage is unsaved draft ───
  const [manualProd, setManualProd] = useState<Record<string,number[]>>(
    () => Object.fromEntries(PROC_SKUS.map(s => {
      const budgetMonths = BUDGET_2027_PROD_SCHEDULE[s];
      return [s, FORECAST_KEYS_OPS.map((mk) => {
        if (!budgetMonths) return 0;
        const [yr, mo] = mk.split("-").map(Number);
        if (yr === 2027 && mo >= 1 && mo <= 12) return budgetMonths[mo - 1] || 0;
        return 0;
      })];
    }))
  );
  const [prodPlanDirty, setProdPlanDirty] = useState(false);
  const [prodPlanLoaded, setProdPlanLoaded] = useState(false);

  // Persist per-SKU mins
  useEffect(()=>{
    try { window.localStorage.setItem(SKU_MINS_KEY, JSON.stringify(skuMinRuns)); } catch {}
  },[skuMinRuns]);

  // On mount: load from Supabase first, then check for unsaved localStorage draft
  useEffect(() => {
    (async () => {
      try {
        // Pre-fill with Budget 2027 production schedule as default
        let base = Object.fromEntries(PROC_SKUS.map(s => {
          const budgetMonths = BUDGET_2027_PROD_SCHEDULE[s];
          return [s, FORECAST_KEYS_OPS.map((mk) => {
            if (!budgetMonths) return 0;
            // Extract year and month from "2027-01" key
            const [yr, mo] = mk.split("-").map(Number);
            if (yr === 2027 && mo >= 1 && mo <= 12) return budgetMonths[mo - 1] || 0;
            return 0;
          })];
        }));
        const { data } = await (supabase.from("ops_published" as any) as any).select("value, published_at").eq("key", "production_plan").maybeSingle();
        if (data?.value && typeof data.value === "object" && Object.keys(data.value).length > 0) {
          const raw = data.value as Record<string, number[]>;
          // Migrate old full-name keys → short codes and pad arrays to current horizon length
          for (const [k, v] of Object.entries(raw)) {
            const code = NEW_SKU_NAME_TO_CODE[k] ?? k;
            const padded = [...(v ?? []), ...Array(Math.max(0, FORECAST_MONTHS_OPS.length - (v?.length ?? 0))).fill(0)];
            base[code] = padded.slice(0, FORECAST_MONTHS_OPS.length);
          }
        }
        const hasDraft = window.localStorage.getItem("baris.ops.prodPlanDraft") === "true";
        const serverTs = data?.published_at ? new Date(data.published_at).getTime() : 0;
        const localTs = parseInt(window.localStorage.getItem("baris.ops.prodPlanVersion") ?? "0") || 0;
        // If server is newer than local draft, discard draft
        if (hasDraft && serverTs > localTs) {
          try { window.localStorage.removeItem("baris.ops.prodPlanDraft"); window.localStorage.removeItem(MANUAL_PROD_KEY);
            window.localStorage.setItem("baris.ops.prodPlanVersion", String(serverTs)); } catch {}
        }
        if (hasDraft && serverTs <= localTs) {
          try {
            const raw = window.localStorage.getItem(MANUAL_PROD_KEY);
            if (raw) {
              const rawParsed = JSON.parse(raw);
              // Migrate old names and pad arrays
              const local: Record<string, number[]> = {};
              for (const [k, v] of Object.entries(rawParsed)) {
                const code = NEW_SKU_NAME_TO_CODE[k] ?? k;
                const arr = v as number[];
                local[code] = [...arr, ...Array(Math.max(0, FORECAST_MONTHS_OPS.length - arr.length)).fill(0)].slice(0, FORECAST_MONTHS_OPS.length);
              }
              const localHasData = Object.values(local).some((arr: any) => Array.isArray(arr) && arr.some((v: number) => v > 0));
              if (localHasData) {
                setManualProd({...base, ...local});
                setProdPlanDirty(true);
                setProdPlanLoaded(true);
                return;
              }
            }
          } catch {}
        }
        setManualProd(base);
      } catch (e) { console.error("Failed to load production plan:", e); }
      setProdPlanLoaded(true);
    })();
  }, []);

  async function publishProdPlan() {
    const version = Date.now();
    const { error } = await supabase.from("ops_published" as any).upsert({
      key: "production_plan", value: manualProd, published_at: new Date().toISOString(),
    });
    if (error) { toast.error("Failed to publish plan: " + error.message); return; }
    try {
      window.localStorage.setItem("baris.ops.prodPlanVersion", String(version));
      window.localStorage.removeItem("baris.ops.prodPlanDraft");
      window.localStorage.removeItem(MANUAL_PROD_KEY);
    } catch {}
    setProdPlanDirty(false);
    toast.success("✅ Production plan published — other users will see it on next reload");
  }
  async function publishProdCosts() {
    const { error } = await supabase.from("ops_published" as any).upsert({
      key: "production_costs", value: prodCosts, published_at: new Date().toISOString(),
    });
    if (error) { toast.error("Failed to publish costs: " + error.message); return; }
    setProdCostsDirty(false);
    toast.success("✅ Production costs published for all users");
  }

  // ─── IP Forecast Purchase Orders (Supabase: ops_forecast_po) ───
  const [ipForecastPOs, setIpForecastPOs] = useState<IPForecastPO[]>([]);
  const [ipPoLoading, setIpPoLoading] = useState(true);
  useEffect(() => {
    (async () => {
      try {
        const { data } = await supabase.from("ops_forecast_po" as any).select("*").order("id");
        if (data && data.length > 0) {
          setIpForecastPOs(data.map((r: any) => ({
            id: r.id, material: r.material, qty: Number(r.qty) || 0,
            matCost: Number(r.mat_cost) || 0, freight: Number(r.freight) || 0,
            mBuy: r.month_buy ?? "", mRecv: r.month_receive ?? "", mPay: r.month_pay ?? "",
            ordered: !!r.ordered,
          })));
        } else {
          // No saved POs — load Budget 2027 defaults with synthetic IDs
          setIpForecastPOs(BUDGET_2027_IP_POS.map((po, i) => ({ ...po, id: -(i + 1) })));
        }
      } catch (e) { console.error("Failed to load forecast POs:", e); }
      setIpPoLoading(false);
    })();
  }, []);

  async function addIpForecastPO() {
    const firstRawMat = rawMatsLive[0] ?? RAW_MATS[0];
    const lt = leadTimes[firstRawMat] ?? 4;
    const now = new Date(); now.setDate(1);
    const buyKey = `${now.getFullYear()}-${String(now.getMonth()+1).padStart(2,"0")}`;
    const rcvD = new Date(now); rcvD.setDate(rcvD.getDate() + lt * 7);
    const rcvKey = `${rcvD.getFullYear()}-${String(rcvD.getMonth()+1).padStart(2,"0")}`;
    const payD = new Date(rcvD); payD.setMonth(payD.getMonth() + 1);
    const payKey = `${payD.getFullYear()}-${String(payD.getMonth()+1).padStart(2,"0")}`;
    const { data, error }: any = await (supabase.from("ops_forecast_po" as any) as any)
      .insert({ material: firstRawMat, qty: 0, mat_cost: 0, freight: 0, month_buy: buyKey, month_receive: rcvKey, month_pay: payKey, ordered: false })
      .select().single();
    if (error) { toast.error("Failed to add PO: " + error.message); return; }
    setIpForecastPOs(prev => [...prev, {
      id: data.id, material: data.material, qty: Number(data.qty) || 0,
      matCost: Number(data.mat_cost) || 0, freight: Number(data.freight) || 0,
      mBuy: data.month_buy ?? "", mRecv: data.month_receive ?? "", mPay: data.month_pay ?? "",
      ordered: false,
    }]);
    setEditingPOId(data.id);
  }
  async function removeIpForecastPO(id: number) {
    const { error } = await supabase.from("ops_forecast_po" as any).delete().eq("id", id);
    if (error) { toast.error("Failed to delete PO: " + error.message); return; }
    setIpForecastPOs(prev => prev.filter(p => p.id !== id));
  }

  // ─── Confirm forecast PO → create real IP movement ───
  const [confirmingPO, setConfirmingPO] = useState<IPForecastPO | null>(null);
  const [poFilter, setPoFilter] = useState<{field:""|"mBuy"|"mRecv"|"mPay";month:string}>({field:"",month:""});
  const [editingPOId, setEditingPOId] = useState<number|null>(null);
  const [confirmSaving, setConfirmSaving] = useState(false);
  // Sort state for IP Forecast PO table
  const [poSort, setPoSort] = useState<{col:keyof IPForecastPO|"totalCost"|"cpu";dir:"asc"|"desc"}>({col:"id",dir:"asc"});
  // Import modal state
  const [ipPoImportOpen, setIpPoImportOpen] = useState(false);
  async function confirmIpForecastPO() {
    if (!confirmingPO) return;
    const po = confirmingPO;
    const ipMat = PROC_TO_IP_MAT[po.material] ?? po.material;
    const isRaw = isRawMatLive(po.material);
    const cpu = po.qty > 0 ? (po.matCost + po.freight) / po.qty : 0;
    const estRecv = po.mRecv ? `${po.mRecv}-01` : null;
    const estPay = po.mPay ? `${po.mPay}-01` : null;
    const payload: any = {
      movement_date: po.mBuy ? `${po.mBuy}-01` : ymd(),
      material: ipMat, vendor: null, type: "In", quantity: po.qty,
      unit: isRaw ? "lbs" : "units", lot_number: null, concept: "Procurement",
      notes: `Confirmed from Forecast PO #${po.id}`, warehouse: "Heinlein",
      total_price: po.matCost || null, shipping_price: po.freight || null, other_costs: null,
      price_per_unit: po.qty > 0 ? po.matCost / po.qty : null, cogs_per_unit: cpu || null,
      estimated_receive_date: estRecv, estimated_payment_date: estPay,
    };
    setConfirmSaving(true);
    const { error } = await supabase.from("ip_movements").insert(payload);
    setConfirmSaving(false);
    if (error) { toast.error("Failed to create IP movement: " + error.message); return; }
    toast.success(`✅ PO #${po.id} confirmed → IP movement created for ${po.qty.toLocaleString()} ${isRaw?"lbs":"units"} of ${ipMat}`);
    // Remove from Supabase forecast table
    await supabase.from("ops_forecast_po" as any).delete().eq("id", po.id);
    setIpForecastPOs(prev => prev.filter(p => p.id !== po.id));
    setConfirmingPO(null);
    onAdded();
  }

  async function updateIpForecastPO(id: number, field: string, value: any) {
    setIpForecastPOs(prev => prev.map(p => {
      if (p.id !== id) return p;
      const updated = { ...p, [field]: value };
      if (field === "material" || field === "mBuy") {
        const mat = field === "material" ? value : p.material;
        const buyM = field === "mBuy" ? value : p.mBuy;
        const lt = leadTimes[mat] ?? 4;
        const [by,bm] = buyM.split("-").map(Number);
        const rcvD = new Date(by, bm - 1, 1); rcvD.setDate(rcvD.getDate() + lt * 7);
        updated.mRecv = `${rcvD.getFullYear()}-${String(rcvD.getMonth()+1).padStart(2,"0")}`;
        const pt = payTerms[mat] ?? "lead";
        if (pt === "t0") updated.mPay = buyM;
        else if (pt === "lead") updated.mPay = updated.mRecv;
        else { const pd = new Date(rcvD); pd.setMonth(pd.getMonth()+1); updated.mPay = `${pd.getFullYear()}-${String(pd.getMonth()+1).padStart(2,"0")}`; }
      }
      return updated;
    }));
    // Debounced save to Supabase
    const po = ipForecastPOs.find(p => p.id === id);
    if (!po) return;
    const merged = { ...po, [field]: value };
    // Re-compute auto-fill for the save
    if (field === "material" || field === "mBuy") {
      const mat = field === "material" ? value : po.material;
      const buyM = field === "mBuy" ? value : po.mBuy;
      const lt = leadTimes[mat] ?? 4;
      const [by,bm] = buyM.split("-").map(Number);
      const rcvD = new Date(by, bm - 1, 1); rcvD.setDate(rcvD.getDate() + lt * 7);
      merged.mRecv = `${rcvD.getFullYear()}-${String(rcvD.getMonth()+1).padStart(2,"0")}`;
      const pt = payTerms[mat] ?? "lead";
      if (pt === "t0") merged.mPay = buyM;
      else if (pt === "lead") merged.mPay = merged.mRecv;
      else { const pd = new Date(rcvD); pd.setMonth(pd.getMonth()+1); merged.mPay = `${pd.getFullYear()}-${String(pd.getMonth()+1).padStart(2,"0")}`; }
    }
    supabase.from("ops_forecast_po" as any).update({
      material: merged.material, qty: merged.qty, mat_cost: merged.matCost,
      freight: merged.freight, month_buy: merged.mBuy, month_receive: merged.mRecv, month_pay: merged.mPay,
      ordered: merged.ordered ?? false,
    }).eq("id", id).then(({ error }) => { if (error) console.error("PO save error:", error); });
  }

  // ─── IP PO Sort helper ───
  function togglePoSort(col: typeof poSort.col) {
    setPoSort(prev => prev.col === col ? { col, dir: prev.dir === "asc" ? "desc" : "asc" } : { col, dir: "asc" });
  }
  const sortedFilteredPOs = useMemo(() => {
    const base = ipForecastPOs.filter(po => {
      if (!poFilter.field || !poFilter.month) return true;
      return po[poFilter.field] === poFilter.month;
    });
    return [...base].sort((a, b) => {
      const { col, dir } = poSort;
      let av: any, bv: any;
      if (col === "totalCost") { av = a.matCost + a.freight; bv = b.matCost + b.freight; }
      else if (col === "cpu") { av = a.qty > 0 ? (a.matCost + a.freight) / a.qty : 0; bv = b.qty > 0 ? (b.matCost + b.freight) / b.qty : 0; }
      else { av = a[col]; bv = b[col]; }
      if (typeof av === "string") { const cmp = av.localeCompare(bv as string); return dir === "asc" ? cmp : -cmp; }
      if (typeof av === "boolean") { return dir === "asc" ? (av === bv ? 0 : av ? 1 : -1) : (av === bv ? 0 : av ? -1 : 1); }
      return dir === "asc" ? (av as number) - (bv as number) : (bv as number) - (av as number);
    });
  }, [ipForecastPOs, poFilter, poSort]);

  // ─── IP PO Export data builder ───
  function buildIpPoExcel(pos: IPForecastPO[]): Sheet[] {
    const fmtMonth = (v: string) => { if (!v) return ""; const [y, m] = v.split("-"); const mn = ["", "Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"]; return `${mn[+m]} ${y}`; };
    const headers = ["Material", "Qty", "Mat. Cost", "Freight", "Total Cost", "$/unit", "Buy", "Receive", "Pay", "Ordered?"];
    const rows = pos.map(po => {
      const total = po.matCost + po.freight;
      const cpu = po.qty > 0 ? total / po.qty : 0;
      return [po.material, po.qty, po.matCost, po.freight, total, Math.round(cpu * 100) / 100, fmtMonth(po.mBuy), fmtMonth(po.mRecv), fmtMonth(po.mPay), po.ordered ? "Yes" : "No"] as (string | number)[];
    });
    return [{ name: "IP Purchase Orders", rows: [headers, ...rows] }];
  }

  // ─── IP PO Import handler ───
  async function handleIpPoImport(rows: ParsedRow[], mode: ImportMode) {
    // Column mapping: headers could be Material/material, Qty/qty, Mat. Cost/mat_cost, etc.
    const mapCol = (r: ParsedRow, keys: string[]): any => { for (const k of keys) { if (r[k] != null && r[k] !== "") return r[k]; } const rk = Object.keys(r); for (const k of keys) { const kl = k.toLowerCase(); const m = rk.find(x => x.toLowerCase() === kl); if (m && r[m] != null && r[m] !== "") return r[m]; } return null; };
    const parsed: Omit<IPForecastPO, "id">[] = rows.map(r => {
      const material = String(mapCol(r, ["Material", "material"]) ?? "");
      const qty = Number(mapCol(r, ["Qty", "qty", "Quantity", "quantity"]) ?? 0) || 0;
      const matCost = Number(mapCol(r, ["Mat. Cost", "mat_cost", "MatCost", "Mat Cost", "material_cost"]) ?? 0) || 0;
      const freight = Number(mapCol(r, ["Freight", "freight"]) ?? 0) || 0;
      const mBuy = normalizeMonth(String(mapCol(r, ["Buy", "month_buy", "mBuy"]) ?? ""));
      const mRecv = normalizeMonth(String(mapCol(r, ["Receive", "month_receive", "mRecv"]) ?? ""));
      const mPay = normalizeMonth(String(mapCol(r, ["Pay", "month_pay", "mPay"]) ?? ""));
      const orderedRaw = mapCol(r, ["Ordered?", "ordered", "Pedido?"]);
      const ordered = orderedRaw === true || orderedRaw === 1 || String(orderedRaw ?? "").toLowerCase() === "yes" || String(orderedRaw ?? "").toLowerCase() === "si" || String(orderedRaw ?? "").toLowerCase() === "sí";
      return { material, qty, matCost, freight, mBuy, mRecv, mPay, ordered };
    }).filter(p => p.material);

    if (!parsed.length) { toast.error("No valid rows to import"); return; }

    if (mode === "replace") {
      // Delete all existing POs
      const { error: delErr } = await supabase.from("ops_forecast_po" as any).delete().gte("id", 0);
      if (delErr) throw new Error("Failed to clear existing POs: " + delErr.message);
    }

    // Insert all rows
    const inserts = parsed.map(p => ({
      material: p.material, qty: p.qty, mat_cost: p.matCost, freight: p.freight,
      month_buy: p.mBuy, month_receive: p.mRecv, month_pay: p.mPay, ordered: p.ordered,
    }));
    const { data, error } = await (supabase.from("ops_forecast_po" as any) as any).insert(inserts).select();
    if (error) throw new Error("Failed to insert POs: " + error.message);
    // Reload from Supabase
    const { data: fresh } = await supabase.from("ops_forecast_po" as any).select("*").order("id");
    if (fresh) setIpForecastPOs(fresh.map((r: any) => ({
      id: r.id, material: r.material, qty: Number(r.qty) || 0,
      matCost: Number(r.mat_cost) || 0, freight: Number(r.freight) || 0,
      mBuy: r.month_buy ?? "", mRecv: r.month_receive ?? "", mPay: r.month_pay ?? "",
      ordered: !!r.ordered,
    })));
    toast.success(`✅ Imported ${parsed.length} POs (${mode === "replace" ? "replaced all" : "added new"})`);
  }

  // ─── WIP "In production now" (Supabase: ops_wip) ───
  useEffect(() => {
    (async () => {
      try {
        const { data } = await (supabase.from("ops_wip" as any) as any).select("*");
        if (data && data.length > 0) {
          const w: Record<string, { cases: string; due: string }> = {};
          for (const r of data) w[r.sku] = { cases: String(r.cases ?? ""), due: r.due_date ?? "" };
          setWip(prev => ({ ...prev, ...w }));
        }
      } catch (e) { console.error("Failed to load WIP:", e); }
    })();
  }, []);
  function updateWip(sku:string, patch:Partial<{cases:string;due:string}>){
    setWip(w=>{
      const next={...w,[sku]:{...(w[sku]??{cases:"",due:""}),...patch}};
      // Save to Supabase
      const entry = next[sku];
      supabase.from("ops_wip" as any).upsert({
        sku, cases: parseInt(entry.cases) || 0, due_date: entry.due || null, updated_at: new Date().toISOString(),
      }).then(({ error }) => { if (error) console.error("WIP save error:", error); });
      return next;
    });
  }
  function updateSkuMin(sku:string, val:number){
    setSkuMinRuns(prev=>({...prev,[sku]:val}));
  }
  function updateManualProd(sku:string, monthIdx:number, val:number){
    setManualProd(prev=>{
      const arr=[...(prev[sku]??FORECAST_MONTHS_OPS.map(()=>0))];
      arr[monthIdx]=val;
      const next = {...prev,[sku]:arr};
      // Save as unsaved draft
      try {
        window.localStorage.setItem(MANUAL_PROD_KEY, JSON.stringify(next));
        window.localStorage.setItem("baris.ops.prodPlanDraft", "true");
      } catch {}
      return next;
    });
    setProdPlanDirty(true);
  }
  function clearAllManual(){
    setManualProd(Object.fromEntries(dynamicProcSkus.map(s => {
      const budgetMonths = BUDGET_2027_PROD_SCHEDULE[s];
      return [s, FORECAST_KEYS_OPS.map((mk) => {
        if (!budgetMonths) return 0;
        const [yr, mo] = mk.split("-").map(Number);
        if (yr === 2027 && mo >= 1 && mo <= 12) return budgetMonths[mo - 1] || 0;
        return 0;
      })];
    })));
    try { window.localStorage.removeItem("baris.ops.prodPlanDraft"); window.localStorage.removeItem(MANUAL_PROD_KEY); } catch {}
    setProdPlanDirty(true);
    toast.success("All production cleared");
  }

  const hasAnyManual = useMemo(()=>PROC_SKUS.some(sku=>(manualProd[sku]??[]).some(v=>v>0)),[manualProd]);

  const wipBySku = useMemo(()=>Object.fromEntries(SKUS.map(s=>[s,parseInt(wip[s]?.cases??"")||0])),[wip]);
  const salesForecastHook = useSalesForecast();
  const { bySkuMonthKey, production: salesProduction } = salesForecastHook;
  const { byLabel: invoicedByLabel } = useInvoicedActuals();
  const [planScenario, setPlanScenario] = useState<SalesScenario>("Normal");

  // ── Promo Calendar: same data source as Sales → By SKU ──
  const [dbAccounts, setDbAccounts] = useState<SalesAccount[]>([]);
  const [dbPromo, setDbPromo] = useState<PromoCalendarRow[]>([]);
  useEffect(() => {
    (async () => {
      try {
        const [accs, rows] = await Promise.all([fetchSalesAccounts(supabase), fetchPromoCalendar(supabase)]);
        setDbAccounts(accs); setDbPromo(rows);
      } catch (e) { console.error("Promo calendar load error:", e); }
    })();
  }, []);
  const displayPromo = useMemo(() => shiftPromoOneMonthEarlier(dbPromo), [dbPromo]);
  const dbAgg = useMemo(() => aggregatePromoCalendar(displayPromo, dbAccounts), [displayPromo, dbAccounts]);
  const dbSkuByMonth = useMemo(() => dbSkuByMonthFromAgg(dbAgg), [dbAgg]);
  const scenarioPct = useMemo(() => {
    try { const v = window.localStorage.getItem("baris.sales.scenarioPct"); if (v) return parseFloat(v) || 25; } catch {} return 25;
  }, []);
  const scenarioFactor = planScenario === "Pessimistic" ? 1 - scenarioPct / 100
    : planScenario === "Optimistic" ? 1 + scenarioPct / 100 : 1;

  // SKU list locked to the 10 canonical codes — derived from PROC_SKUS, nothing else enters
  const dynamicProcSkus = PROC_SKUS;

  // Build forecast EXACTLY matching Sales → By SKU: use Promo Calendar DB as primary,
  // formula forecast as fallback for months not in the DB.
  const planSkuByMonthKey = useMemo(() => {
    // Formula-based forecast (2026 months not covered by Promo Calendar)
    const state = salesForecastHook.state;
    const modState = { ...state, scenario: planScenario };
    const committed = committedForecastFromState(modState);
    const formulaForecast = committed ?? forecastFromState(modState);
    const newSkus = (modState.newSkus ?? []).map((s: any, i: number) =>
      committed ? { ...s, active: s.active && !!(modState.skuCommitted ?? [])[i] } : s);
    const prod = productionRequirements(formulaForecast, newSkus, modState.mixOverrides ?? {}, !!modState.mixOverrideActive && !!modState.mixCommitted);

    // Build per-SKU per-monthKey from formula
    const formula: Record<string, Record<string, number>> = {};
    for (const pm of prod) {
      const mk = `${pm.year}-${String(pm.month).padStart(2, "0")}`;
      for (const [sku, cases] of Object.entries(pm.skuBreakdown)) {
        if (!formula[sku]) formula[sku] = {};
        formula[sku][mk] = cases;
      }
      for (const ns of pm.newSkuBreakdown) {
        const code = NEW_SKU_NAME_TO_CODE[ns.name] ?? ns.name;
        if (!formula[code]) formula[code] = {};
        formula[code][mk] = (formula[code][mk] ?? 0) + ns.cases;
      }
    }

    // Merge: DB wins when it has data for a month-label, formula is fallback
    const out: Record<string, Record<string, number>> = {};
    for (const sku of dynamicProcSkus) {
      out[sku] = {};
      for (let i = 0; i < FORECAST_KEYS_OPS.length; i++) {
        const mk = FORECAST_KEYS_OPS[i];
        const label = FORECAST_MONTHS_OPS_FULL[i]; // "Aug 2026" — matches DB monthLabel
        const dbRow = dbSkuByMonth[label];
        if (dbRow && Object.keys(dbRow).length > 0) {
          // DB has data for this month — use it (with scenario factor)
          out[sku][mk] = Math.round((dbRow[sku] ?? 0) * scenarioFactor);
        } else {
          // Fallback to formula
          out[sku][mk] = Math.round(formula[sku]?.[mk] ?? 0);
        }
      }
    }
    return out;
  }, [salesForecastHook.state, planScenario, dbSkuByMonth, scenarioFactor, dynamicProcSkus]);
  const fcstOps = useMemo(()=>buildOpsForecast(planSkuByMonthKey, dynamicProcSkus),[planSkuByMonthKey, dynamicProcSkus]);

  // Stock from Lot Master (all warehouses) — same source as FP Stock, so Schedule "available"
  // = total stock (Newark + Cold Chain + Linden) − committed, matching FP Stock exactly.
  const [procLots, setProcLots] = useState<any[]>([]);
  useEffect(()=>{ (async()=>{ const { data } = await supabase.from("lot_master").select("sku,warehouse,cases_initial,lot_number,cogs_per_case").limit(10000); setProcLots(data ?? []); })(); },[]);
  const bySku = useMemo(()=>{
    const delta: Record<string,number> = {};
    for (const m of (movements ?? [])) {
      const lot=(m.lot_number ?? "").trim();
      if(!lot || m.movement_date <= LOT_BASELINE_DATE) continue;
      const k=`${lot}||${m.warehouse ?? "—"}`;
      delta[k]=(delta[k]??0)+(m.type==="In"?Number(m.cases):-Number(m.cases));
    }
    const casesSku: Record<string,number> = {};
    const seen=new Set<string>();
    for (const r of procLots){ const k=`${r.lot_number}||${r.warehouse ?? "—"}`; seen.add(k); casesSku[r.sku]=(casesSku[r.sku]??0)+(Number(r.cases_initial)||0)+(delta[k]??0); }
    for (const m of (movements ?? [])){ const lot=(m.lot_number??"").trim(); const k=`${lot}||${m.warehouse??"—"}`; if(!lot||seen.has(k)||m.movement_date<=LOT_BASELINE_DATE) continue; seen.add(k); casesSku[m.sku]=(casesSku[m.sku]??0)+(delta[k]??0); }
    const out: Record<string,number> = {};
    for (const sku of SKUS) out[sku]=Math.max(0,Math.round(casesSku[sku]??0));
    return out;
  },[procLots, movements]);

  const {plan,stockProj,ingNeeded,ingByMonth} = useMemo(
    ()=>calcProdSchedule(bySku,orders,safetyWoh,minRun,freqMonths,fcstOps,wipBySku,skuMinRuns,manualProd,optimizeTruck,bomQty,matScrap,matOverfill,dynamicProcSkus),
    [bySku,orders,safetyWoh,minRun,freqMonths,fcstOps,wipBySku,skuMinRuns,manualProd,optimizeTruck,bomQty,matScrap,matOverfill,dynamicProcSkus]
  );
  const cogs = useMemo(()=>calcCOGSFull(ingPrices,prodCosts,matScrap,matOverfill,bomQty,dynamicProcSkus),[ingPrices,prodCosts,matScrap,matOverfill,bomQty,dynamicProcSkus]);

  // ─── Payments forecast — from IP Forecast POs (by payment month) + Heinlein tolling (30d after production) ───
  // Real ingredient purchases from ip_movements (In, concept=Procurement/Purchase, any status)
  const ipRealPayments = useMemo(() => {
    const byMonth: Record<string, number> = {};
    const meta: Record<string, string> = {};
    for (const m of (ipMovements ?? [])) {
      if (m.type !== "In") continue;
      const tp = Number((m as any).total_price || 0);
      const sp = Number((m as any).shipping_price || 0);
      const oc = Number((m as any).other_costs || 0);
      const cost = tp + sp + oc;
      if (cost <= 0) continue;
      // Use estimated_payment_date if available, else movement_date
      const payDate = (m as any).estimated_payment_date || m.movement_date;
      if (!payDate) continue;
      const mk = monthKeyFromStr(payDate);
      byMonth[mk] = (byMonth[mk] ?? 0) + cost;
      const [y2,m2] = mk.split("-").map(Number);
      meta[mk] = new Date(y2, m2-1, 1).toLocaleDateString("en",{month:"short",year:"2-digit"});
    }
    return { byMonth, meta };
  }, [ipMovements]);

  const payments = useMemo(()=>{
    const ing: Record<string,number> = {};      // payMonthKey -> $
    const toll: Record<string,number> = {};      // payMonthKey -> $
    const meta: Record<string,string> = {};      // monthKey -> label
    const addToMonth = (bucket:Record<string,number>, monthKey:string, amt:number) => {
      bucket[monthKey] = (bucket[monthKey]??0) + amt;
      const [y,m] = monthKey.split("-").map(Number);
      meta[monthKey] = new Date(y, m-1, 1).toLocaleDateString("en",{month:"short",year:"2-digit"});
    };
    // IP Purchases from forecast POs — grouped by payment month
    for (const po of ipForecastPOs) {
      if (po.matCost + po.freight > 0 && po.mPay) {
        addToMonth(ing, po.mPay, po.matCost + po.freight);
      }
    }
    // Heinlein tolling: cases produced month i -> units×tolling, paid 30 days later (next month)
    for (let i=0;i<FORECAST_MONTHS_OPS.length;i++){
      const cases = PROC_SKUS.reduce((s,sku)=>s+(plan[sku]?.[i]??0),0);
      if (cases<=0) continue;
      const amt = cases * UNITS_PER_CASE_BOM * (prodCosts.tolling_per_unit ?? 0);
      const prod = opsMonthDate(i);
      const payD = new Date(prod.getFullYear(), prod.getMonth()+1, 1);
      addToMonth(toll, `${payD.getFullYear()}-${String(payD.getMonth()+1).padStart(2,"0")}`, amt);
    }
    // Merge real payment months into meta
    for (const [mk, lbl] of Object.entries(ipRealPayments.meta)) meta[mk] = lbl;
    const keys = [...new Set([...Object.keys(ing),...Object.keys(toll),...Object.keys(ipRealPayments.byMonth)])].sort();
    return { ing, toll, meta, keys };
  },[ipForecastPOs, plan, prodCosts, ipRealPayments]);

  // ── Auto-sync Payments → localStorage for Runway cashflow (instant, no RLS issues) ──
  useEffect(()=>{
    const rows = payments.keys.map(k=>({
      payment_month: k.length<=7 ? k+"-01" : k,
      ingredient_purchases_real: ipRealPayments.byMonth[k]??0,
      ingredient_purchases: payments.ing[k]??0,
      heinlein_tolling: payments.toll[k]??0,
    }));
    try { window.localStorage.setItem("baris.runway.procPayments", JSON.stringify(rows)); } catch {}
  },[payments, ipRealPayments]);


  const totalByMonth = FORECAST_MONTHS_OPS.map((_,i)=>dynamicProcSkus.reduce((s,sku)=>s+(plan[sku]?.[i]??0),0));
  const nextRunIdx = totalByMonth.findIndex(t=>t>0);
  const shopRange = useMemo(()=>{
    const months = shopScope==="3m"?3:shopScope==="6m"?6:shopScope==="9m"?9:shopScope==="12m"?12:shopScope==="15m"?15:shopScope==="18m"?18:FORECAST_MONTHS_OPS.length;
    return [0, Math.min(months-1, FORECAST_MONTHS_OPS.length-1)] as const;
  },[shopScope]);
  const ingWindow = useMemo(()=>{
    const out:Record<string,number>={};
    if(!shopRange) return out;
    for(const [ing,arr] of Object.entries(ingByMonth)){
      let s=0; for(let i=shopRange[0];i<=shopRange[1];i++) s+=arr[i]??0;
      if(s>0) out[ing]=s;
    }
    return out;
  },[ingByMonth,shopRange]);
  const shopCasesWindow = shopRange
    ? totalByMonth.slice(shopRange[0],shopRange[1]+1).reduce((a,b)=>a+b,0) : 0;
  const totalProduce = dynamicProcSkus.reduce((s,sku)=>s+(plan[sku]??[]).reduce((a,b)=>a+b,0),0);
  const weightedCOGS = SKUS.reduce((s,sku)=>s+(cogs[sku]?.per_case??0)*(SKU_MIX_PCT[sku]??0),0);

  // ─── NEW: compute WoH coverage per SKU when manual overrides exist ───
  const manualCoverage = useMemo(()=>{
    if (!hasAnyManual) return null;
    const result: Record<string,{woh:number;monthsCovered:number}> = {};
    for (const sku of SKUS) {
      const finalStock = stockProj[sku]?.[stockProj[sku].length-1] ?? 0;
      const avgMonthlyFcst = (fcstOps[sku]??[]).reduce((a,b)=>a+b,0) / 12;
      const woh = avgMonthlyFcst > 0 ? (finalStock / avgMonthlyFcst) * 4 : 99;
      // Count months until stock goes negative
      let monthsCov = 0;
      for (const s of (stockProj[sku]??[])) {
        if (s <= 0) break;
        monthsCov++;
      }
      result[sku] = { woh: Math.round(woh*10)/10, monthsCovered: monthsCov };
    }
    return result;
  },[hasAnyManual,stockProj,fcstOps]);

  // ─── FIFO Forecast simulation ───
  // Build IP starting stock from I&P Summary (on-hand) with average cost
  // Build FP starting stock: bySku (lot master stock) + WIP (in production now)
  // This matches what the Schedule uses as starting point: stock + WIP
  const fpStartForForecast = useMemo(() => {
    const out: Record<string, { cases: number; totalValue: number }> = {};
    for (const sku of dynamicProcSkus) {
      const stock = bySku[sku] ?? 0;
      const wipCases = wipBySku[sku] ?? 0;
      const cases = stock + wipCases;
      const avgCogs = cogs[sku]?.per_case ?? 0;
      out[sku] = { cases, totalValue: cases * avgCogs };
    }
    return out;
  }, [bySku, wipBySku, cogs, dynamicProcSkus]);

  // Build production plan from schedule for FIFO simulation
  const prodPlanForForecast = useMemo(() => {
    const out: { sku: string; cases: number; month: string }[] = [];
    for (const sku of dynamicProcSkus) {
      for (let i = 0; i < FORECAST_MONTHS_OPS.length; i++) {
        const cases = plan[sku]?.[i] ?? 0;
        if (cases > 0) {
          const fk = FORECAST_KEYS_OPS[i];
          // Convert YYYY-M to YYYY-MM
          const [y, m] = fk.split("-");
          out.push({ sku, cases, month: `${y}-${m.padStart(2, "0")}` });
        }
      }
    }
    return out;
  }, [plan]);

  // Build sales forecast map for FIFO
  // Current-month adjustment: lot_master stock already reflects actual sales that
  // happened this month, so subtracting the FULL forecast would double-count.
  // Instead, for the current month only subtract the remaining forecast:
  //   remaining = max(0, forecast − invoiced actuals from Real Monthly)
  const salesFcstForForecast = useMemo(() => {
    const out: Record<string, Record<string, number>> = {};
    const now = new Date();
    const cmk = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}`;
    const MO = ["","Jan","Feb","Mar","Apr","May","Jun","Jul","Aug","Sep","Oct","Nov","Dec"];
    const cmLabel = `${MO[now.getMonth() + 1]} ${now.getFullYear()}`; // e.g. "Sep 2026"
    const cmActual = invoicedByLabel[cmLabel];
    const skuLower: Record<string, string> = {
      XD: "xd", PW: "pw", HM: "hm", WM: "wm", WD: "wd", Matcha: "matcha",
    };
    for (const sku of dynamicProcSkus) {
      out[sku] = {};
      for (let i = 0; i < FORECAST_KEYS_OPS.length; i++) {
        const fk = FORECAST_KEYS_OPS[i];
        const [y, m] = fk.split("-");
        const mk = `${y}-${m.padStart(2, "0")}`;
        let cases = fcstOps[sku]?.[i] ?? 0;
        // Current month: only subtract what hasn't been sold yet
        if (mk === cmk && cmActual) {
          const lk = skuLower[sku];
          const sold = lk ? ((cmActual.sku as any)[lk] ?? 0) : 0;
          cases = Math.max(0, cases - sold);
        }
        out[sku][mk] = cases;
      }
    }
    return out;
  }, [fcstOps, dynamicProcSkus, invoicedByLabel]);

  // Tolling per case
  const tollingPerCase = (prodCosts.tolling_per_unit ?? 0) * UNITS_PER_CASE_BOM;

  // Build IP ordered items (not yet received) from IP movements with estimated receive dates
  // IP movements that are ordered (In, not yet received) → become POs in FIFO
  const ipOrderedAsPOs = useMemo(() => {
    const items: IPForecastPO[] = [];
    let nextId = -1;
    for (const m of (ipMovements ?? [])) {
      const proc = resolveToProc((m as any).material);
      if (!proc) continue;
      const received = (m as any).received ?? false;
      if (m.type === "In" && !received) {
        const q = Number(m.quantity || 0);
        if (q <= 0) continue;
        const mk = monthKeyFromStr(m.movement_date);
        items.push({
          id: nextId--,
          material: proc, qty: q,
          matCost: q * (ingPrices[proc] ?? 0), freight: 0,
          mBuy: mk, mRecv: mk,
          mPay: "9999-12", // won't affect payments calculation
          ordered: false,
        });
      }
    }
    return items;
  }, [ipMovements, ingPrices]);

  // IP movements that ARE received (In, received=true) from FIFO start month onward
  // These are "real purchases" that need to appear as POs in the FIFO simulation
  // so they show up as movements in the correct month (instead of being lumped into starting stock).
  const NOW_MK = monthKeyOf(new Date()); // e.g. "2026-09"
  // FIFO starts NEXT month; current + past months use historical ip_movements data
  const NEXT_MK = (() => {
    const [y, m] = NOW_MK.split("-").map(Number);
    const nm = m === 12 ? 1 : m + 1;
    const ny = m === 12 ? y + 1 : y;
    return `${ny}-${String(nm).padStart(2, "0")}`;
  })();
  const FIFO_START_KEY = NEXT_MK;
  const ipReceivedAsPOs = useMemo(() => {
    const items: IPForecastPO[] = [];
    let nextId = -10000;
    for (const m of (ipMovements ?? [])) {
      const proc = resolveToProc((m as any).material);
      if (!proc) continue;
      const received = (m as any).received ?? false;
      if (m.type === "In" && received) {
        const q = Number(m.quantity || 0);
        if (q <= 0) continue;
        const mk = monthKeyFromStr(m.movement_date);
        if (mk < FIFO_START_KEY) continue; // only from Aug 2026 onward
        const tp = Number((m as any).total_price || 0);
        const sp = Number((m as any).shipping_price || 0);
        const oc = Number((m as any).other_costs || 0);
        const cost = (tp + sp + oc) > 0 ? (tp + sp + oc) : q * (ingPrices[proc] ?? 0);
        items.push({
          id: nextId--,
          material: proc, qty: q,
          matCost: cost, freight: 0,
          mBuy: mk, mRecv: mk,
          mPay: "9999-12",
          ordered: false,
        });
      }
    }
    return items;
  }, [ipMovements, ingPrices]);

  // Qty of received purchases from FIFO start onward per material — subtract from starting stock
  // so we don't double-count (starting stock = current, which already includes these)
  // Extract real IP consumption from ip_movements (Out) from FIFO start month onward
  // These represent actual production consumption that should appear in the FIFO
  const ipRealConsumption = useMemo(() => {
    const out: { material: string; qty: number; month: string }[] = [];
    for (const m of (ipMovements ?? [])) {
      const proc = resolveToProc((m as any).material);
      if (!proc) continue;
      if (m.type === "Out") {
        const q = Number(m.quantity || 0);
        if (q <= 0) continue;
        const mk = monthKeyFromStr(m.movement_date);
        if (mk < FIFO_START_KEY) continue;
        out.push({ material: proc, qty: q, month: mk });
      }
    }
    return out;
  }, [ipMovements]);

  // ── Historical IP monthly stock from ip_movements ──
  // Simple approach: group movements by month, accumulate running balance.
  const ipHistoricalStock = useMemo(() => {
    // Use the EXACT same function as IP Summary (computeIpMonthlyStock)
    const snaps = computeIpMonthlyStock(ipMovements ?? [], "ordered");
    const pastMonths = FORECAST_HORIZON_MONTHS.filter(m => m.key <= NOW_MK);

    // ── FP running balance from fp_movements (accumulated inventory) ──
    const fpSorted = [...(movements ?? [])].sort((a, b) => a.movement_date.localeCompare(b.movement_date));
    const fpBalCases: Record<string, number> = {};
    const fpBalValue: Record<string, number> = {};
    const fpSnapshots: Record<string, Record<string, { cases: number; value: number }>> = {};
    let fpIdx = 0;
    for (const pm of pastMonths) {
      // Accumulate all fp_movements up to end of this month
      while (fpIdx < fpSorted.length) {
        const mv = fpSorted[fpIdx];
        const mo = mv.movement_date.slice(0, 7);
        if (mo > pm.key) break; // this movement belongs to a future month
        const signed = mv.type === "In" ? Number(mv.cases) : -Number(mv.cases);
        const cogsPerPot = Number(mv.cogs_per_case) || 0;
        fpBalCases[mv.sku] = (fpBalCases[mv.sku] ?? 0) + signed;
        fpBalValue[mv.sku] = (fpBalValue[mv.sku] ?? 0) + signed * cogsPerPot * 8;
        fpIdx++;
      }
      // Snapshot
      const snap: Record<string, { cases: number; value: number }> = {};
      for (const sku of dynamicProcSkus) {
        const c = Math.max(0, Math.round(fpBalCases[sku] ?? 0));
        const v = Math.max(0, fpBalValue[sku] ?? 0);
        if (c > 0 || v > 0) snap[sku] = { cases: c, value: v };
      }
      fpSnapshots[pm.key] = snap;
    }

    const results: ForecastMonthResult[] = [];

    for (const pm of pastMonths) {
      // Find the snap for this month (exact same lookup as IP Summary)
      let snap: (typeof snaps)[0] | null = null;
      for (let i = snaps.length - 1; i >= 0; i--) {
        if (snaps[i].month <= pm.key) { snap = snaps[i]; break; }
      }

      // Stock: merge raw names → proc names so duplicates consolidate
      const ipStock: Record<string, { qty: number; value: number }> = {};
      if (snap) {
        for (const rawMat of Object.keys(snap.units)) {
          const procName = resolveToProc(rawMat) ?? rawMat;
          const qty = Math.round(snap.units[rawMat] ?? 0);
          const val = Math.round(snap.value[rawMat] ?? 0);
          if (qty !== 0 || val !== 0) {
            const ex = ipStock[procName];
            if (ex) { ex.qty += qty; ex.value += val; }
            else ipStock[procName] = { qty, value: val };
          }
        }
      }

      // Monthly recv/consumed — also merge raw → proc names
      const ipReceived: Record<string, number> = {};
      const ipConsumed: Record<string, number> = {};
      const ipReceivedValue: Record<string, number> = {};
      const ipConsumedValue: Record<string, number> = {};
      for (const mv of (ipMovements ?? [])) {
        const mo = mv.movement_date.slice(0, 7);
        if (mo !== pm.key) continue;
        const mat = resolveToProc(mv.material) ?? mv.material;
        const q = Number(mv.quantity || 0);
        const cogs = Number((mv as any).cogs_per_unit || 0);
        if (mv.type === "In") {
          ipReceived[mat] = (ipReceived[mat] ?? 0) + q;
          if (cogs) ipReceivedValue[mat] = (ipReceivedValue[mat] ?? 0) + q * cogs;
        }
        if (mv.type === "Out") {
          ipConsumed[mat] = (ipConsumed[mat] ?? 0) + q;
          if (cogs) ipConsumedValue[mat] = (ipConsumedValue[mat] ?? 0) + q * cogs;
        }
      }

      // FP stock from accumulated fp_movements
      const fpStock = fpSnapshots[pm.key] ?? {};

      results.push({
        mk: pm.key, ml: pm.label,
        ipStock, ipReceived, ipConsumed, ipReceivedValue, ipConsumedValue,
        fpStock, fpProduced: {}, fpSold: {}, fpCogs: {},
        ipPayments: 0, tollPayments: 0, totalPayments: 0,
        ipLots: {}, fpLots: {},
      });
    }
    return results;
  }, [ipMovements, movements, dynamicProcSkus]);

  // ── Starting stock for FIFO = end of last past month from ip_movements ──
  const ipStartForForecast = useMemo(() => {
    const out: Record<string, { qty: number; costPerUnit: number }> = {};
    const lastHist = ipHistoricalStock.length > 0 ? ipHistoricalStock[ipHistoricalStock.length - 1] : null;
    if (!lastHist) return out;
    // Map raw IP names → procurement names for FIFO (BOM uses proc names)
    for (const [rawMat, data] of Object.entries(lastHist.ipStock)) {
      const proc = resolveToProc(rawMat);
      const mat = proc ?? rawMat;
      const qty = data.qty;
      const value = data.value;
      const costPerUnit = qty > 0 ? value / qty : 0;
      if (qty > 0) {
        const ex = out[mat];
        if (ex) {
          // Merge: weighted average cost
          const totalVal = ex.qty * ex.costPerUnit + qty * costPerUnit;
          ex.qty += qty;
          ex.costPerUnit = ex.qty > 0 ? totalVal / ex.qty : 0;
        } else {
          out[mat] = { qty, costPerUnit };
        }
      }
    }
    return out;
  }, [ipHistoricalStock]);

  // Combine all POs for FIFO simulation: received real + ordered (pending) + forecast
  const allPOsForFifo = useMemo(() => [...ipReceivedAsPOs, ...ipOrderedAsPOs, ...ipForecastPOs], [ipReceivedAsPOs, ipOrderedAsPOs, ipForecastPOs]);

  // Only process future months (Oct 2026+) in the FIFO — past/current use historical data
  const futureMonths = useMemo(() => FORECAST_HORIZON_MONTHS.filter(m => m.key >= FIFO_START_KEY), []);

  // Run FIFO only for future months, starting from end-of-current-month stock
  const fifoRaw = useMemo(() => runFifoForecast(
    ipStartForForecast, fpStartForForecast, allPOsForFifo,
    prodPlanForForecast, salesFcstForForecast, bomQty,
    tollingPerCase, allMaterialsList, dynamicProcSkus, ipRealConsumption, futureMonths,
  ), [ipStartForForecast, fpStartForForecast, allPOsForFifo, prodPlanForForecast, salesFcstForForecast, bomQty, tollingPerCase, allMaterialsList, dynamicProcSkus, ipRealConsumption, futureMonths]);

  // Merge: historical past/current months + FIFO future months
  const fifoResults = useMemo(() => {
    return [...ipHistoricalStock, ...fifoRaw];
  }, [ipHistoricalStock, fifoRaw]);

  // ─── Bridge: write FIFO inventory & payments to localStorage for Finance ───
  useEffect(() => {
    try {
      const inv: Record<string, { ip: number; fp: number; total: number }> = {};
      const pay: Record<string, { ipPurchases: number; tolling: number; total: number }> = {};
      for (const r of fifoResults) {
        const ipVal = allMaterialsList.reduce((s, g) => s + (r.ipStock[g]?.value ?? 0), 0);
        const fpVal = SKUS.reduce((s, sk) => {
          const c = r.fpStock[sk]?.cases ?? 0;
          const cogsCase = lookupCogs(cogsAssumptions, sk, r.mk);
          return s + (c > 0 && cogsCase > 0 ? c * cogsCase : (r.fpStock[sk]?.value ?? 0));
        }, 0);
        inv[r.mk] = { ip: Math.round(ipVal), fp: Math.round(fpVal), total: Math.round(ipVal + fpVal) };
        pay[r.mk] = { ipPurchases: Math.round(r.ipPayments), tolling: Math.round(r.tollPayments), total: Math.round(r.totalPayments) };
      }
      window.localStorage.setItem("baris.ops.fifoInventory.v1", JSON.stringify(inv));
      window.localStorage.setItem("baris.ops.fifoPayments.v1", JSON.stringify(pay));
    } catch { /* ignore */ }
  }, [fifoResults, allMaterialsList, cogsAssumptions]);

  // Shopping list: PO forecast totals per material
  const poForecastByMat = useMemo(() => {
    const out: Record<string, number> = {};
    for (const po of ipForecastPOs) { out[po.material] = (out[po.material] ?? 0) + po.qty; }
    return out;
  }, [ipForecastPOs]);

  const inp="rounded border border-border bg-background px-2 py-1 text-xs font-mono focus:outline-none focus:ring-1 focus:ring-primary/30";
  const SUBTABS: {id:ProcSubTab;label:string}[] = [
    {id:"schedule",label:"📅 Schedule"},
    {id:"ip_forecast",label:"🛒 IP Purchases"},
    {id:"ip_stock_fcst",label:"🧪 IP Stock Fcst"},
    {id:"fp_stock_fcst",label:"📦 FP Stock Fcst"},
    {id:"bom_cogs",label:"🧪 BOM + COGS"},
    {id:"raw_materials",label:"📦 Raw Materials"},
    {id:"payments",label:"💵 Payments"},
  ];

  return (
    <div className="space-y-4">
      <CommittedRequirements planScenario={planScenario} onPlanScenarioChange={setPlanScenario}
        forecast={Object.fromEntries(Object.entries(fcstOps).map(([sku, arr]) => [sku, arr.slice(CURRENT_OPS_MONTH_IDX)]))}
        months={FORECAST_MONTHS_OPS.slice(CURRENT_OPS_MONTH_IDX)} />

      {/* Summary bar */}
      <div className="rounded-2xl border border-border bg-card p-4 shadow-sm">
        <div className="flex flex-wrap items-center gap-6 justify-between">
          <div className="flex items-center gap-2">
            <span className="text-xs text-muted-foreground">🛠️ "In production now" = cases currently being manufactured, counted as available stock.</span>
          </div>
          <div className="flex gap-6 items-center">
            <button onClick={clearAllManual} className="rounded border border-border px-3 py-1 text-[10px] text-muted-foreground hover:bg-muted">↺ Clear all</button>
            {prodPlanDirty ? (
              <button onClick={publishProdPlan} className="rounded-lg px-4 py-1.5 text-[10px] font-semibold text-white" style={{backgroundColor:"#16a34a"}}>
                📤 Publish plan for all
              </button>
            ) : (
              <button onClick={publishProdPlan} className="rounded-lg border border-border px-4 py-1.5 text-[10px] font-semibold text-muted-foreground hover:bg-muted">
                📤 Publish plan
              </button>
            )}
            <div className="text-center"><p className="text-[10px] text-muted-foreground uppercase tracking-wide">Total to produce</p>
              <p className="text-xl font-bold font-mono" style={{color:"#A3224A"}}>{totalProduce.toLocaleString()} cases</p></div>
            <div><p className="text-[10px] text-muted-foreground uppercase tracking-wide">COGS ponderado</p>
              <p className="text-xl font-bold font-mono" style={{color:"#1C2340"}}>${weightedCOGS.toFixed(2)}/case</p></div>
          </div>
        </div>
      </div>

      {/* Sub-tabs */}
      <div className="flex gap-1 overflow-x-auto border-b border-border">
        {SUBTABS.map(t=>(
          <button key={t.id} onClick={()=>setProcTab(t.id)}
            className={`px-3 py-2 text-xs font-semibold whitespace-nowrap border-b-2 -mb-px transition-colors ${procTab===t.id?"border-primary text-primary":"border-transparent text-muted-foreground"}`}
            style={procTab===t.id?{borderColor:"#A3224A",color:"#A3224A"}:{}}>
            {t.label}
          </button>
        ))}
      </div>

      {/* ── SCHEDULE ── */}
      {procTab==="schedule" && (
        <div className="space-y-3">
          <div className="rounded-xl border border-blue-200 bg-blue-50 px-4 py-2 text-xs text-blue-700">
            ✏️ Enter production quantities per SKU per month. Stock and WoH recalculate automatically.
          </div>
          <div className="overflow-x-auto rounded-2xl border border-border bg-card shadow-sm">
            <table className="text-xs min-w-max w-full">
              <thead>
                <tr style={{backgroundColor:"#1C2340",color:"#fff"}}>
                  <th className="px-4 py-2.5 text-left sticky left-0" style={{backgroundColor:"#1C2340"}}>SKU</th>
                  <th className="px-3 py-2.5 text-right">Stock avail.</th>
                  <th className="px-3 py-2.5 text-center min-w-[150px]">In production now</th>
                  <th className="px-3 py-2.5 text-right">Avail + WIP</th>
                  <th className="px-3 py-2.5 text-center min-w-[60px]">SKU min</th>
                  {FORECAST_MONTHS_OPS.map((m,i)=> i >= CURRENT_OPS_MONTH_IDX ? <th key={m} className="px-3 py-2.5 text-center min-w-[85px]">{m}</th> : null)}
                  <th className="px-4 py-2.5 text-right">Total</th>
                  <th className="px-3 py-2.5 text-right">End WoH</th>
                </tr>
              </thead>
              <tbody>
                {dynamicProcSkus.map(sku=>{
                  const SK: Record<string,string>={XD:"xd_cases",PW:"pw_cases",HM:"hm_cases",WM:"wm_cases",WD:"wd_cases",Matcha:"matcha_cases"};
                  const comm=orders.filter(o=>COMMITTED_STATUSES.includes(o.status)).reduce((s,o)=>s+(Number(o[SK[sku]])||0),0);
                  const avail=Math.max(0,(bySku[sku]??0)-comm);
                  const w=wip[sku]??{cases:"",due:""};
                  const wipCases=parseInt(w.cases)||0;
                  const skuTotal=(plan[sku]??[]).reduce((a,b)=>a+b,0);
                  const endStock = stockProj[sku]?.[stockProj[sku].length-1] ?? 0;
                  const avgFcst = (fcstOps[sku]??[]).reduce((a,b)=>a+b,0)/FORECAST_MONTHS_OPS.length;
                  const endWoh = avgFcst>0?(endStock/avgFcst)*4:99;
                  const skuMinVal = skuMinRuns[sku] ?? 0;
                  return (
                    <tr key={sku} className="border-t border-border/60 hover:bg-muted/20">
                      <td className="px-4 py-1.5 font-semibold sticky left-0 bg-card" style={{color:"#1C2340"}}>{sku} <span className="text-muted-foreground font-normal text-[10px]">({SKU_ITEMS[sku as SKU] ?? "new"})</span></td>
                      <td className="px-3 py-1.5 text-right font-mono">{avail.toLocaleString()}</td>
                      <td className="px-3 py-1.5">
                        <div className="flex items-center justify-center gap-1">
                          <input type="number" min={0} value={w.cases} placeholder="0"
                            onChange={e=>updateWip(sku,{cases:e.target.value})}
                            className={`${inp} w-20 text-right ${wipCases>0?"bg-emerald-50":""}`}/>
                          <input type="date" value={w.due} title="Ready date"
                            onChange={e=>updateWip(sku,{due:e.target.value})}
                            className={`${inp} w-[124px]`}/>
                        </div>
                      </td>
                      <td className="px-3 py-1.5 text-right font-mono font-semibold" style={{color:wipCases>0?"#10B981":undefined}}>
                        {(avail+wipCases).toLocaleString()}
                      </td>
                      <td className="px-3 py-1.5 text-center">
                        <input type="number" min={0} step={500} value={skuMinVal||""} placeholder="—"
                          onChange={e=>updateSkuMin(sku, parseInt(e.target.value)||0)}
                          className={`${inp} w-16 text-center ${skuMinVal>0?"bg-blue-50 border-blue-300":""}`}
                          title={`Per-SKU minimum for ${sku} (0 = use global min ${minRun})`}/>
                      </td>
                      {(plan[sku]??[]).map((prod,i)=>{
                        if (i < CURRENT_OPS_MONTH_IDX) return null;
                        const isManual = (manualProd[sku]?.[i] ?? 0) > 0;
                        const isAuto = !isManual && prod > 0;
                        return (
                          <td key={i} className="px-1 py-1 text-center">
                            <input type="number" min={0} step={500}
                              value={(manualProd[sku]?.[i] ?? 0) > 0 ? (manualProd[sku]?.[i] ?? 0) : ""}
                              placeholder="—"
                              onChange={e=>{
                                const val = parseInt(e.target.value) || 0;
                                updateManualProd(sku, i, val);
                              }}
                              className={`w-full text-center border rounded px-1 py-1 text-xs font-mono font-semibold focus:outline-none focus:ring-1 focus:ring-primary/30
                                ${prod > 0
                                  ? "border-blue-400 bg-blue-50 text-blue-900"
                                  : "border-transparent bg-transparent text-muted-foreground"
                                }`}
                              title={prod > 0 ? `${prod.toLocaleString()} cases` : "No production (enter value)"}
                            />
                          </td>
                        );
                      })}
                      <td className="px-4 py-1.5 text-right font-mono font-bold" style={{color:skuTotal>0?"#A3224A":"#10B981"}}>
                        {skuTotal>0?skuTotal.toLocaleString():"✓"}
                      </td>
                      <td className={`px-3 py-1.5 text-right font-mono text-xs font-semibold ${endWoh<4?"text-red-600":endWoh<safetyWoh?"text-orange-500":"text-emerald-600"}`}>
                        {endWoh<99?`${endWoh.toFixed(1)}w`:"∞"}
                      </td>
                    </tr>
                  );
                })}
                <tr style={{backgroundColor:"#1C2340",color:"#fff"}}>
                  <td className="px-4 py-2 font-semibold sticky left-0 text-xs" style={{backgroundColor:"#1C2340"}}>Total cases</td>
                  <td className="px-3 py-2 text-right font-mono text-xs">{SKUS.reduce((s,sku)=>s+Math.max(0,(bySku[sku]??0)-orders.filter(o=>COMMITTED_STATUSES.includes(o.status)).reduce((a,o)=>a+(Number(o[SKU_KEYS[sku]])||0),0)),0).toLocaleString()}</td>
                  <td className="px-3 py-2 text-center font-mono text-xs text-emerald-300">
                    {SKUS.reduce((s,sku)=>s+(wipBySku[sku]??0),0).toLocaleString()}
                  </td>
                  <td className="px-3 py-2 text-right font-mono text-xs">
                    {SKUS.reduce((s,sku)=>s+Math.max(0,(bySku[sku]??0)-orders.filter(o=>COMMITTED_STATUSES.includes(o.status)).reduce((a,o)=>a+(Number(o[SKU_KEYS[sku]])||0),0))+(wipBySku[sku]??0),0).toLocaleString()}
                  </td>
                  <td className="px-3 py-2"></td>
                  {totalByMonth.map((t,i)=>{
                    if (i < CURRENT_OPS_MONTH_IDX) return null;
                    return (
                      <td key={i} className="px-3 py-2 text-center font-mono font-bold"
                        style={t>0?{backgroundColor:"rgba(191,219,254,0.3)",color:"#93C5FD"}:{}}>
                        {t>0?t.toLocaleString():"—"}
                      </td>
                    );
                  })}
                  <td className="px-4 py-2 text-right font-mono font-bold text-emerald-400">{totalProduce.toLocaleString()}</td>
                  <td className="px-3 py-2"></td>
                </tr>
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* ── STOCK PROJECTION ── */}
      {procTab==="stock_proj" && (
        <div className="space-y-3">
          <div className="overflow-x-auto rounded-2xl border border-border bg-card shadow-sm">
            <table className="text-xs min-w-max w-full">
              <thead>
                <tr style={{backgroundColor:"#1C2340",color:"#fff"}}>
                  <th className="px-4 py-2.5 text-left sticky left-0" style={{backgroundColor:"#1C2340"}}>SKU</th>
                  {FORECAST_MONTHS_OPS.map((m,i)=> i >= CURRENT_OPS_MONTH_IDX ? <th key={m} className="px-3 py-2.5 text-center min-w-[80px]">{m}</th> : null)}
                </tr>
              </thead>
              <tbody>
                {dynamicProcSkus.map(sku=>(
                  <tr key={sku} className="border-t border-border/60">
                    <td className="px-4 py-1.5 font-semibold sticky left-0 bg-card" style={{color:"#1C2340"}}>{sku}</td>
                    {(stockProj[sku]??[]).map((stock,i)=>{
                      if (i < CURRENT_OPS_MONTH_IDX) return null;
                      const fcst=fcstOps[sku]?.[i]??0;
                      const woh=fcst>0?(stock/fcst)*4:99;
                      const isCrit=stock<0||woh<4;
                      const isLow=!isCrit&&woh<=8;
                      const isOver=!isCrit&&!isLow&&woh<99&&woh>17.5;
                      const isProd=(plan[sku]?.[i]??0)>0;
                      const isManual=(manualProd[sku]?.[i]??0)>0;
                      return (
                        <td key={i} className="px-3 py-1.5 text-center font-mono text-xs"
                          style={{backgroundColor:isCrit?"#FEE2E2":isLow?"#FEF3C7":isOver?"#EDE9FE":isManual?"#DBEAFE":isProd?"#DCFCE7":undefined,
                            color:isCrit?"#DC2626":isLow?"#92400E":isOver?"#6D28D9":"#1C2340",fontWeight:isProd||isManual?"bold":undefined}}>
                          {stock.toLocaleString()}
                          {woh<99&&<div className="text-[9px] opacity-60">{woh.toFixed(1)}w</div>}
                        </td>
                      );
                    })}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <div className="flex gap-3 text-xs flex-wrap">
            {[["bg-red-100","🔴 Critical (< 4w or negative)"],["bg-yellow-100","🟡 Low (4–8w)"],["bg-violet-100","🟣 Overstocked (> 17.5w)"],["bg-green-100","🟢 Auto production month"],["bg-blue-100","🔵 Manual override month"]].map(([cls,label])=>(
              <div key={label} className={`flex items-center gap-1.5 rounded px-3 py-1 ${cls}`}><span>{label}</span></div>
            ))}
          </div>
        </div>
      )}

      {/* ── BOM + COGS ── */}
      {procTab==="bom_cogs" && (
        <div className="space-y-5">
          <div className="overflow-x-auto rounded-2xl border border-border bg-card shadow-sm">
            <div className="px-5 py-3 border-b border-border bg-muted/30 flex flex-wrap items-center justify-between gap-3">
              <div>
                <p className="text-sm font-bold" style={{color:"#1C2340"}}>Formula (BOM) per case (8 units)</p>
                <p className="text-xs text-muted-foreground">Editable in <strong>{bomView==="qty"?"quantity per case":"% of recipe"}</strong>. Both stay in sync. Scrap/overfill/lead live in Raw Materials.</p>
              </div>
              <div className="flex items-center gap-2">
                <div className="flex gap-1 rounded-xl bg-muted p-1">
                  {(["qty","pct"] as const).map(v=>(
                    <button key={v} onClick={()=>setBomView(v)}
                      className={`rounded-lg px-3 py-1 text-xs font-semibold ${bomView===v?"text-white":"text-muted-foreground"}`}
                      style={bomView===v?{backgroundColor:"#1C2340"}:{}}>
                      {v==="qty"?"Qty / case":"% receta"}
                    </button>
                  ))}
                </div>
                <button onClick={resetBom} className="rounded border border-border px-3 py-1 text-[10px] text-muted-foreground hover:bg-muted">Reset BOM</button>
                <input ref={bomUploadRef} type="file" accept=".csv,text/csv" className="hidden"
                  onChange={(e) => { const f = e.target.files?.[0]; if (f) handleBomUpload(f); }} />
                <button onClick={() => bomUploadRef.current?.click()} disabled={bomUploading}
                  className="rounded px-3 py-1 text-[10px] font-semibold text-white disabled:opacity-50"
                  style={{backgroundColor:"#A3224A"}}>
                  {bomUploading ? "Subiendo…" : "⬆️ Upload new BOM for everyone"}
                </button>
              </div>
            </div>
            <p className="px-5 pb-2 text-[10px] text-muted-foreground -mt-2">
              CSV con columnas <code>sku,material,qty_per_case</code> (con o sin header). Sobreescribe el BOM en Supabase para todos los usuarios.
            </p>
            <table className="text-xs min-w-max w-full">
              <thead>
                <tr className="text-[11px] uppercase tracking-wide text-muted-foreground bg-muted/20 border-b border-border">
                  <th className="px-4 py-2.5 text-left sticky left-0 bg-muted/20">Material</th>
                  <th className="px-2 py-2.5 text-center">UOM</th>
                  {dynamicProcSkus.map(s=><th key={s} className="px-3 py-2.5 text-center" title={PROC_SKU_LABEL[s]}>{s}</th>)}
                  <th className="px-4 py-2.5 text-right">$/unit</th>
                  <th className="px-4 py-2.5 text-right font-bold" style={{color:"#1C2340"}}>Total</th>
                </tr>
              </thead>
              <tbody>
                {allMaterialsList.map(mat=>{
                  const raw=isRawMatLive(mat);
                  return (
                    <tr key={mat} className="border-t border-border/60 hover:bg-muted/20">
                      <td className="px-4 py-1.5 font-medium sticky left-0 bg-card">{mat}</td>
                      <td className="px-2 py-1.5 text-center text-[10px] text-muted-foreground">{raw?"lbs":"units"}</td>
                      {dynamicProcSkus.map(sku=>{
                        const qty=bomQty[sku]?.[mat]??0;
                        const rawTotal=rawMatsLive.reduce((s,m)=>s+(bomQty[sku]?.[m]??0),0);
                        const pct = raw && rawTotal>0 ? (qty/rawTotal)*100 : 0;
                        if (bomView==="pct" && !raw) {
                          return <td key={sku} className="px-2 py-1 text-center text-muted-foreground">{qty>0?qty:"—"}</td>;
                        }
                        const showVal = bomView==="qty" ? qty : pct;
                        return <td key={sku} className="px-2 py-1 text-center">
                          <input type="number" step={bomView==="qty"?"0.0001":"0.1"} min={0} value={showVal?Number(showVal.toFixed(bomView==="qty"?4:2)):""} placeholder="—"
                            onChange={e=>{ const v=parseFloat(e.target.value)||0; bomView==="qty"?setBomQtyCell(sku,mat,v):setBomPctCell(sku,mat,v); }}
                            className={`${inp} w-[70px] text-center ${qty>0?"font-semibold":"text-muted-foreground"}`}/>
                        </td>;
                      })}
                      <td className="px-4 py-1.5 text-right">
                        <input type="number" step="0.001" value={ingPrices[mat]??0}
                          onChange={e=>handleIngPriceChange(mat, parseFloat(e.target.value)||0)}
                          className={`${inp} w-20 text-right`}/>
                      </td>
                      <td className="px-4 py-1.5 text-right font-mono font-bold" style={{color:"#1C2340"}}>
                        {(()=>{
                          const t = dynamicProcSkus.reduce((s, sku) => s + (bomQty[sku]?.[mat] ?? 0), 0);
                          if (!t) return "—";
                          if (!raw) {
                            const cost = t * (ingPrices[mat] ?? 0);
                            return cost > 0 ? `$${cost.toFixed(2)}` : "—";
                          }
                          return t.toFixed(3);
                        })()}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
              <tfoot>
                <tr className="border-t-2 border-border font-bold" style={{backgroundColor:"#1C2340",color:"#fff"}}>
                  <td className="px-4 py-2 text-xs uppercase tracking-wide" colSpan={2}>Total lbs</td>
                  {dynamicProcSkus.map(sku=>{
                    const total=rawMatsLive.reduce((s,m)=>s+(bomQty[sku]?.[m]??0),0);
                    return <td key={sku} className="px-2 py-2 text-center font-mono">{total>0?total.toFixed(3):"—"}</td>;
                  })}
                  <td/>
                  <td className="px-4 py-2 text-right font-mono">
                    {(()=>{const gt=dynamicProcSkus.reduce((s,sku)=>s+rawMatsLive.reduce((s2,m)=>s2+(bomQty[sku]?.[m]??0),0),0);return gt>0?gt.toFixed(3):"—";})()}
                  </td>
                </tr>
                {bomView==="pct" && (
                  <tr className="border-t border-border bg-muted/10">
                    <td className="px-4 py-1.5 text-[10px] uppercase tracking-wide text-muted-foreground" colSpan={2}>Σ % (raw)</td>
                    {dynamicProcSkus.map(sku=>{
                      const rawTotal=rawMatsLive.reduce((s,m)=>s+(bomQty[sku]?.[m]??0),0);
                      const sum=rawTotal>0?100:0;
                      return <td key={sku} className={`px-2 py-1.5 text-center font-mono text-[10px] ${sum>0?"text-emerald-600":"text-muted-foreground"}`}>{sum?sum.toFixed(0)+"%":"—"}</td>;
                    })}
                    <td/>
                    <td/>
                  </tr>
                )}
              </tfoot>
            </table>
          </div>

          <div className="rounded-2xl border border-border bg-card p-4 shadow-sm">
            <p className="text-xs font-semibold text-muted-foreground mb-3 uppercase tracking-wide">Heinlein tolling ($/unit)</p>
            <div className="w-40">
              <input type="number" step="0.001" value={prodCosts.tolling_per_unit}
                onChange={e=>setProdCosts((c: any)=>({...c,tolling_per_unit:parseFloat(e.target.value)||0}))}
                className={`${inp} w-full`}/>
            </div>
            <p className="text-[11px] text-muted-foreground mt-2">Packaging (cups, lids, sealers, cases) now lives in the BOM above with its own price. COGS below applies each material's scrap % + overfill % from Raw Materials.</p>
          </div>

          <div className="rounded-2xl border border-border bg-card shadow-sm overflow-hidden">
            <div className="px-5 py-3 border-b border-border bg-muted/30">
              <p className="text-sm font-bold" style={{color:"#1C2340"}}>COGS calculado (incluye scrap + overfill)</p>
            </div>
            <table className="w-full text-sm">
              <thead>
                <tr className="text-[11px] uppercase tracking-wide text-muted-foreground bg-muted/20 border-b border-border">
                  <th className="px-4 py-2.5 text-left">SKU</th>
                  <th className="px-4 py-2.5 text-right">Berry</th>
                  <th className="px-4 py-2.5 text-right">Choc/Flavor</th>
                  <th className="px-4 py-2.5 text-right">Otros ing.</th>
                  <th className="px-4 py-2.5 text-right">Packaging</th>
                  <th className="px-4 py-2.5 text-right">Tolling</th>
                  <th className="px-4 py-2.5 text-right font-bold">$/unit</th>
                  <th className="px-4 py-2.5 text-right font-bold">$/case</th>
                </tr>
              </thead>
              <tbody>
                {dynamicProcSkus.map(sku=>{
                  const c=cogs[sku]; if(!c) return null;
                  return (
                    <tr key={sku} className="border-t border-border/60 hover:bg-muted/20">
                      <td className="px-4 py-2 font-semibold" style={{color:"#1C2340"}}>{sku}</td>
                      <td className="px-4 py-2 text-right font-mono text-xs">${c.berries.toFixed(3)}</td>
                      <td className="px-4 py-2 text-right font-mono text-xs">${c.choc.toFixed(3)}</td>
                      <td className="px-4 py-2 text-right font-mono text-xs">${c.other.toFixed(3)}</td>
                      <td className="px-4 py-2 text-right font-mono text-xs">${c.pkg.toFixed(3)}</td>
                      <td className="px-4 py-2 text-right font-mono text-xs">${c.tolling.toFixed(3)}</td>
                      <td className="px-4 py-2 text-right font-mono font-bold" style={{color:"#1C2340"}}>${c.per_unit.toFixed(2)}</td>
                      <td className="px-4 py-2 text-right font-mono font-bold" style={{color:"#A3224A"}}>${c.per_case.toFixed(2)}</td>
                    </tr>
                  );
                })}
              </tbody>
              <tfoot>
                <tr style={{backgroundColor:"#1C2340",color:"#fff"}}>
                  <td className="px-4 py-2 font-semibold text-xs" colSpan={6}>COGS PONDERADO (portfolio mix)</td>
                  <td className="px-4 py-2 text-right font-mono font-bold text-emerald-400">${(weightedCOGS/UNITS_PER_CASE_BOM).toFixed(2)}</td>
                  <td className="px-4 py-2 text-right font-mono font-bold text-emerald-400">${weightedCOGS.toFixed(2)}</td>
                </tr>
              </tfoot>
            </table>
          </div>
        </div>
      )}

      {/* ── SHOPPING LIST ── */}
      {procTab==="shopping" && (
        <div className="space-y-3">
          <div className="flex flex-wrap items-center gap-2 rounded-2xl border border-border bg-card px-4 py-3 shadow-sm">
            <span className="text-xs font-semibold text-muted-foreground">Buy for:</span>
            {([["next","Next run only"],["3m","Next 3 months"],["all","Full horizon (12 mo)"]] as const).map(([id,label])=>(
              <button key={id} onClick={()=>setShopScope(id as unknown as typeof shopScope)}
                className="rounded-full border px-3 py-1 text-xs font-semibold transition-colors"
                style={shopScope===id
                  ?{backgroundColor:"#A3224A",borderColor:"#A3224A",color:"#fff"}
                  :{borderColor:"hsl(var(--border))",color:"hsl(var(--muted-foreground))"}}>
                {label}
              </button>
            ))}
            <div className="ml-auto text-right">
              <p className="text-[10px] uppercase tracking-wide text-muted-foreground">Covers</p>
              <p className="text-sm font-bold font-mono" style={{color:"#1C2340"}}>
                {shopRange
                  ? `${FORECAST_MONTHS_OPS[shopRange[0]]}${shopRange[0]===shopRange[1]?"":` → ${FORECAST_MONTHS_OPS[shopRange[1]]}`} · ${shopCasesWindow.toLocaleString()} cases`
                  : "No production planned"}
              </p>
            </div>
          </div>
          <div className="rounded-xl border border-blue-200 bg-blue-50 px-4 py-2 text-xs text-blue-700">
            {false && nextRunIdx>=0
              ? `📅 Next production run: ${FORECAST_MONTHS_OPS[nextRunIdx]} — ${shopCasesWindow.toLocaleString()} cases. `
              : ""}
            💡 Inventory (lbs) = pedido Y recibido en I&P (stock real). Pedido (lbs) = pedido en I&P pero aún no recibido. To Acquire = Needed − Inventory − Pedido. "Paid by" = según los payment terms.
          </div>
          <div className="rounded-2xl border border-border bg-card shadow-sm overflow-hidden">
            <table className="w-full text-sm">
              <thead>
                <tr className="text-[11px] uppercase tracking-wide text-muted-foreground bg-muted/20 border-b border-border">
                  <th className="px-4 py-2.5 text-left">Material</th>
                  <th className="px-4 py-2.5 text-right">Needed (lbs)</th>
                  <th className="px-4 py-2.5 text-right">Inventory (lbs)</th>
                  <th className="px-4 py-2.5 text-right">Pedido (lbs)</th>
                  <th className="px-4 py-2.5 text-right">To Acquire</th>
                  <th className="px-4 py-2.5 text-right">Pack size</th>
                  <th className="px-4 py-2.5 text-right">Final amount</th>
                  <th className="px-4 py-2.5 text-center">Lead</th>
                  <th className="px-4 py-2.5 text-center">Need by</th>
                  <th className="px-4 py-2.5 text-center">Order by</th>
                  <th className="px-4 py-2.5 text-center">Paid by</th>
                  <th className="px-4 py-2.5 text-right">$/lb</th>
                  <th className="px-4 py-2.5 text-right font-bold">Total cost</th>
                </tr>
              </thead>
              <tbody>
                {ALL_INGS.filter(ing=>(ingWindow[ing]??0)>0).map(ing=>{
                  const needed=Math.round(ingWindow[ing]??0);
                  const inv=parseInt(ingInv[ing])||0;
                  const ordered=Math.round(ipOrdered[ing]??0);   // ordered in I&P, not yet received
                  const toAcq=Math.max(0,needed-inv-ordered);
                  const ps=ING_PACK_SIZES[ing]??1;
                  const finalAmt=Math.max(0, toAcq>0?Math.ceil(toAcq/ps)*ps:0);
                  const price=ingPrices[ing]??0;
                  const cost=finalAmt*price;
                  const lead=leadTimes[ing]??DEFAULT_LEAD_WEEKS;
                  // earliest production month in the window that needs this material
                  let needIdx=shopRange?shopRange[0]:0;
                  if(shopRange){ for(let i=shopRange[0];i<=shopRange[1];i++){ if((ingByMonth[ing]?.[i]??0)>0){ needIdx=i; break; } } }
                  const needBy=opsMonthDate(needIdx);
                  const orderBy=shiftWeeks(needBy,lead);
                  const orderLate = orderBy < new Date();
                  const term=payTerms[ing]??"lead";
                  const paidBy=payDateFor(needBy,lead,term);
                  return (
                    <tr key={ing} className="border-t border-border/60 hover:bg-muted/20">
                      <td className="px-4 py-2 font-medium">{ing}</td>
                      <td className="px-4 py-2 text-right font-mono">{needed.toLocaleString()}</td>
                      <td className="px-4 py-2 text-right font-mono text-muted-foreground">{inv>0?inv.toLocaleString():"—"}</td>
                      <td className="px-4 py-2 text-right font-mono text-blue-600" title="Ordered in I&P, not yet received">{ordered>0?ordered.toLocaleString():"—"}</td>
                      <td className={`px-4 py-2 text-right font-mono ${toAcq>0?"font-semibold text-orange-600":""}`}>{toAcq>0?toAcq.toLocaleString():"✓"}</td>
                      <td className="px-4 py-2 text-right font-mono text-muted-foreground">{ps.toLocaleString()}</td>
                      <td className="px-4 py-2 text-right font-mono font-bold" style={{color:"#1C2340"}}>{finalAmt>0?finalAmt.toLocaleString():"—"}</td>
                      <td className="px-4 py-2 text-center font-mono text-muted-foreground">{lead}w</td>
                      <td className="px-4 py-2 text-center font-mono">{fmtMonthShort(needBy)}</td>
                      <td className={`px-4 py-2 text-center font-mono font-semibold ${orderLate?"text-red-600":"text-blue-700"}`} title={orderLate?"Order date is in the past — order ASAP":""}>
                        {fmtMonthShort(orderBy)}{orderLate?" ⚠":""}
                      </td>
                      <td className="px-4 py-2 text-center font-mono font-semibold text-emerald-700" title={PAY_TERM_LABEL[term]}>{fmtMonthShort(paidBy)}</td>
                      <td className="px-4 py-2 text-right font-mono text-muted-foreground">${price.toFixed(2)}</td>
                      <td className="px-4 py-2 text-right font-mono font-bold" style={{color:cost>0?"#A3224A":"#10B981"}}>{cost>0?`$${cost.toLocaleString()}`:"$0"}</td>
                    </tr>
                  );
                })}
              </tbody>
              <tfoot>
                <tr style={{backgroundColor:"#1C2340",color:"#fff"}}>
                  <td className="px-4 py-2 font-semibold text-xs" colSpan={12}>TOTAL INGREDIENTS</td>
                  <td className="px-4 py-2 text-right font-mono font-bold text-emerald-400">
                    ${ALL_INGS.filter(ing=>(ingWindow[ing]??0)>0).reduce((s,ing)=>{
                      const needed=Math.round(ingWindow[ing]??0);
                      const inv=parseInt(ingInv[ing])||0;
                      const ordered=Math.round(ipOrdered[ing]??0);
                      const toAcq=Math.max(0,needed-inv-ordered);
                      const ps=ING_PACK_SIZES[ing]??1;
                      return s+(toAcq>0?Math.ceil(toAcq/ps)*ps*(ingPrices[ing]??0):0);
                    },0).toLocaleString()}
                  </td>
                </tr>
              </tfoot>
            </table>
          </div>
        </div>
      )}

      {/* ── RAW MATERIALS ── */}
      {procTab==="raw_materials" && (
        <div className="space-y-3">
          <div className="rounded-xl border border-blue-200 bg-blue-50 px-4 py-2 text-xs text-blue-700 flex items-center justify-between">
            <span>💡 Material master — shared across all users (Supabase). Click a name to rename. Add new materials below.</span>
            <div className="flex gap-2 flex-wrap">
              <button onClick={resetAllIngInv} className="rounded border border-blue-300 bg-white px-3 py-1 text-[10px] font-semibold text-blue-700 hover:bg-blue-100 whitespace-nowrap">↻ Reset stock to IP Summary</button>
              <button onClick={publishIngStock} className="rounded px-3 py-1 text-[10px] font-semibold text-white whitespace-nowrap" style={{backgroundColor:"#A3224A"}} title="Fija los valores de Stock actuales para que todos los usuarios vean los mismos números">
                🔒 Fijar valores de stock
              </button>
              {ingPricesDirty && (
                <button onClick={publishIngPrices} className="rounded px-3 py-1 text-[10px] font-semibold text-white whitespace-nowrap" style={{backgroundColor:"#16a34a"}}>
                  📤 Publish prices
                </button>
              )}
              {prodCostsDirty && (
                <button onClick={publishProdCosts} className="rounded px-3 py-1 text-[10px] font-semibold text-white whitespace-nowrap" style={{backgroundColor:"#16a34a"}}>
                  📤 Publish costs
                </button>
              )}
              <button onClick={() => setShowAddMat(true)} className="rounded px-3 py-1 text-[10px] font-semibold text-white whitespace-nowrap" style={{backgroundColor:"#A3224A"}}>+ Add material</button>
            </div>
          </div>

          {/* Add material form */}
          {showAddMat && (
            <div className="rounded-xl border-2 border-emerald-300 bg-emerald-50 px-4 py-3 flex flex-wrap items-center gap-3">
              <span className="text-xs font-semibold text-emerald-800">New material:</span>
              <input type="text" value={newMatName} onChange={e => setNewMatName(e.target.value)}
                placeholder="e.g. Coconut Oil" className={`${inp} w-48`}
                onKeyDown={e => { if (e.key === "Enter") addNewMaterial(); }} autoFocus />
              <select value={newMatUom} onChange={e => setNewMatUom(e.target.value)} className={`${inp} w-20`}>
                <option value="lbs">lbs</option><option value="units">units</option><option value="kg">kg</option><option value="gal">gal</option>
              </select>
              <div className="flex items-center gap-1">
                <span className="text-[10px] text-emerald-700">Pack:</span>
                <input type="number" min={0} step={1} value={newMatPackSize} onChange={e => setNewMatPackSize(e.target.value)}
                  placeholder="0" className={`${inp} w-20 text-right`} />
              </div>
              <button onClick={addNewMaterial} className="rounded bg-emerald-600 px-3 py-1 text-[10px] font-semibold text-white">Add</button>
              <button onClick={() => { setShowAddMat(false); setNewMatName(""); setNewMatUom("lbs"); setNewMatPackSize(""); }} className="rounded border border-border px-3 py-1 text-[10px] text-muted-foreground">Cancel</button>
            </div>
          )}

          {/* Rename modal */}
          {renamingMat && (
            <div className="rounded-xl border-2 border-amber-300 bg-amber-50 px-4 py-3 flex items-center gap-3">
              <span className="text-xs font-semibold text-amber-800">Rename "{renamingMat}" to:</span>
              <input type="text" value={renameValue} onChange={e => setRenameValue(e.target.value)}
                className={`${inp} w-48`} onKeyDown={e => { if (e.key === "Enter") renameMaterial(); }} autoFocus />
              <button onClick={renameMaterial} className="rounded bg-amber-600 px-3 py-1 text-[10px] font-semibold text-white">Rename</button>
              <button onClick={() => setRenamingMat(null)} className="rounded border border-border px-3 py-1 text-[10px] text-muted-foreground">Cancel</button>
              <span className="text-[10px] text-amber-600">⚠ Also updates BOM references</span>
            </div>
          )}

          <div className="overflow-x-auto rounded-2xl border border-border bg-card shadow-sm">
            <table className="w-full text-sm min-w-max">
              <thead>
                <tr className="text-[11px] uppercase tracking-wide text-muted-foreground bg-muted/20 border-b border-border">
                  <th className="px-4 py-2.5 text-left sticky left-0 bg-muted/20">Material</th>
                  <th className="px-3 py-2.5 text-center">Cat</th>
                  <th className="px-3 py-2.5 text-center">UOM</th>
                  <th className="px-3 py-2.5 text-center">Scrap %</th>
                  <th className="px-3 py-2.5 text-center">Overfill %</th>
                  <th className="px-3 py-2.5 text-center">Factor</th>
                  <th className="px-3 py-2.5 text-center">Lead (wks)</th>
                  <th className="px-3 py-2.5 text-center">Payment terms</th>
                  <th className="px-3 py-2.5 text-right">Pack size</th>
                  <th className="px-3 py-2.5 text-right">$/unit</th>
                  <th className="px-3 py-2.5 text-right">Stock</th>
                  <th className="px-3 py-2.5 text-right">Valor ($)</th>
                  <th className="px-2 py-2.5 text-center w-8"></th>
                </tr>
              </thead>
              <tbody>
                {allMaterialsList.map(ing=>{
                  const inv=parseInt(ingInv[ing])||0;
                  const price=ingPrices[ing]??0;
                  const raw=isRawMatLive(ing);
                  const sc=matScrap[ing]??0, ov=matOverfill[ing]??0;
                  const factor=(1+sc/100)*(1+ov/100);
                  const isExtra = !RAW_MATS.includes(ing) && !PACK_MATS.includes(ing);
                  return (
                    <tr key={ing} className="border-t border-border/60 hover:bg-muted/20">
                      <td className="px-4 py-2 font-medium sticky left-0 bg-card">
                        <button onClick={() => { setRenamingMat(ing); setRenameValue(ing); }}
                          className="text-left hover:underline hover:text-blue-600 transition-colors"
                          title="Click to rename">{ing}</button>
                        {isExtra && <span className="ml-1 rounded px-1.5 py-0.5 text-[9px] font-semibold bg-emerald-100 text-emerald-700">NEW</span>}
                      </td>
                      <td className="px-3 py-2 text-center text-[10px] text-muted-foreground">{raw?"Raw":"Pack"}</td>
                      <td className="px-3 py-2 text-center">
                        <select value={dbMaterials.find(m=>m.material===ing)?.unit ?? (raw?"lbs":"units")}
                          onChange={e=>{saveRawMatField(ing,"unit",e.target.value);setDbMaterials(prev=>prev.map(m=>m.material===ing?{...m,unit:e.target.value}:m));}}
                          className={`${inp} text-[10px] w-16`}>
                          <option value="lbs">lbs</option><option value="units">units</option><option value="kg">kg</option><option value="gal">gal</option>
                        </select>
                      </td>
                      <td className="px-3 py-2 text-center">
                        <input type="number" min={0} step={1} value={sc}
                          onChange={e=>setMatScrapAndSave(ing, parseFloat(e.target.value)||0)} className={`${inp} w-14 text-center`}/>
                      </td>
                      <td className="px-3 py-2 text-center">
                        <input type="number" min={0} step={1} value={ov}
                          onChange={e=>setMatOverfillAndSave(ing, parseFloat(e.target.value)||0)} className={`${inp} w-14 text-center`}/>
                      </td>
                      <td className="px-3 py-2 text-center font-mono text-[11px] text-muted-foreground">{factor.toFixed(3)}</td>
                      <td className="px-3 py-2 text-center">
                        <input type="number" min={0} step={1} value={leadTimes[ing]??DEFAULT_LEAD_WEEKS}
                          onChange={e=>setLeadTimeAndSave(ing, parseInt(e.target.value)||0)} className={`${inp} w-14 text-center`}/>
                      </td>
                      <td className="px-3 py-2 text-center">
                        <select value={payTerms[ing]??"lead"} onChange={e=>setPayTermAndSave(ing, e.target.value as PayTerm)}
                          className={`${inp} text-[11px]`}>
                          <option value="t0">On order (t=0)</option>
                          <option value="lead">On arrival (t=lead)</option>
                          <option value="lead1m">30d after receipt</option>
                        </select>
                      </td>
                      <td className="px-3 py-2 text-right">
                        <input type="number" min={0} step={1}
                          value={dbMaterials.find(m=>m.material===ing)?.pack_size ?? ING_PACK_SIZES[ing] ?? 0}
                          onChange={e=>{const v=parseFloat(e.target.value)||0;saveRawMatField(ing,"pack_size",v);setDbMaterials(prev=>prev.map(m=>m.material===ing?{...m,pack_size:v}:m));ING_PACK_SIZES[ing]=v;}}
                          className={`${inp} w-20 text-right`}/>
                      </td>
                      <td className="px-3 py-2 text-right">
                        <input type="number" step="0.001" value={price}
                          onChange={e=>handleIngPriceChange(ing, parseFloat(e.target.value)||0)} className={`${inp} w-20 text-right`}/>
                      </td>
                      <td className="px-3 py-2 text-right">
                        <div className="flex items-center justify-end gap-1">
                          <input type="number" min={0} value={ingInv[ing]??""}
                            onChange={e=>setIngInv((v:any)=>({...v,[ing]:e.target.value}))}
                            placeholder="0" className={`${inp} w-24 text-right ${inv>0?"bg-emerald-50":""}`}
                            title={ingInvOverride[ing]!==undefined&&ingInvOverride[ing]!==""?"Manual override — ↻ to use I&P":"Live from I&P Summary"}/>
                          {ingInvOverride[ing]!==undefined&&ingInvOverride[ing]!==""
                            ? <button onClick={()=>resetIngInv(ing)} className="text-[10px] text-muted-foreground hover:text-foreground" title="Reset to I&P on-hand">↻</button>
                            : ipOnHand[ing]!=null ? <span className="text-[9px] text-emerald-600" title="From I&P Summary">IP</span> : null}
                        </div>
                      </td>
                      <td className="px-3 py-2 text-right font-mono text-muted-foreground">{inv>0?`$${Math.round(inv*price).toLocaleString()}`:"—"}</td>
                      <td className="px-2 py-2 text-center">
                        <button onClick={() => deleteMaterial(ing)} className="text-[10px] text-muted-foreground hover:text-red-600 transition-colors" title={`Delete ${ing}`}>🗑️</button>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
              <tfoot>
                <tr style={{backgroundColor:"#1C2340",color:"#fff"}}>
                  <td className="px-4 py-2 font-semibold text-xs sticky left-0" style={{backgroundColor:"#1C2340"}} colSpan={10}>TOTAL INVENTORY VALUE</td>
                  <td className="px-3 py-2 text-right font-mono">{allMaterialsList.reduce((s,ing)=>s+(parseInt(ingInv[ing])||0),0).toLocaleString()}</td>
                  <td className="px-3 py-2 text-right font-mono font-bold text-emerald-400">${Math.round(allMaterialsList.reduce((s,ing)=>{const inv=parseInt(ingInv[ing])||0;return s+inv*(ingPrices[ing]??0);},0)).toLocaleString()}</td>
                  <td></td>
                </tr>
              </tfoot>
            </table>
          </div>
        </div>
      )}

      {/* ── PAYMENTS ── */}
      {procTab==="payments" && (() => {
        // Build all month keys that exist in the system (payments + real) for the dropdown
        const allPayKeys = [...new Set([...payments.keys, ...Object.keys(ipRealPayments.byMonth)])].sort();
        // Filter keys by payFrom / payTo
        const filteredPayKeys = payments.keys.filter(k => {
          if (payFrom && k < payFrom) return false;
          if (payTo && k > payTo) return false;
          return true;
        });
        // Filtered totals
        const fTotalReal = filteredPayKeys.reduce((s,k) => s + (ipRealPayments.byMonth[k]??0), 0);
        const fTotalIng = filteredPayKeys.reduce((s,k) => s + (payments.ing[k]??0), 0);
        const fTotalToll = filteredPayKeys.reduce((s,k) => s + (payments.toll[k]??0), 0);
        const fmtMonth = (mk:string) => { const [y,m]=mk.split("-").map(Number); return new Date(y,m-1,1).toLocaleDateString("en",{month:"short",year:"2-digit"}); };
        return (
        <div className="space-y-3">
          <div className="rounded-xl border border-blue-200 bg-blue-50 px-4 py-2 text-xs text-blue-700">
            💵 Cash-out forecast: ingredient purchases are timed by each material's <strong>lead time</strong> (you pay when you order — production month minus lead time), and Heinlein <strong>tolling</strong> is booked <strong>30 days after production</strong> ({UNITS_PER_CASE_BOM} units/case × ${(prodCosts.tolling_per_unit??0).toFixed(2)}/unit). Ingredient inventory on hand is netted against the earliest runs.
          </div>
          {/* Date range filter */}
          <div className="flex flex-wrap items-center gap-2 px-1">
            <span className="text-[10px] font-semibold text-muted-foreground uppercase tracking-wide">Date range:</span>
            <select value={payFrom} onChange={e=>setPayFrom(e.target.value)} className="rounded border text-[11px] px-2 py-1">
              <option value="">All (start)</option>
              {allPayKeys.map(k=><option key={k} value={k}>{fmtMonth(k)}</option>)}
            </select>
            <span className="text-[10px] text-muted-foreground">→</span>
            <select value={payTo} onChange={e=>setPayTo(e.target.value)} className="rounded border text-[11px] px-2 py-1">
              <option value="">All (end)</option>
              {allPayKeys.map(k=><option key={k} value={k}>{fmtMonth(k)}</option>)}
            </select>
            {(payFrom || payTo) && (
              <button onClick={()=>{setPayFrom("");setPayTo("");}} className="text-[10px] text-red-500 hover:underline ml-1">Clear</button>
            )}
            <span className="text-[10px] text-muted-foreground ml-1">{filteredPayKeys.length} months shown</span>
          </div>
          <div className="rounded-2xl border border-border bg-card shadow-sm overflow-hidden">
            <table className="w-full text-sm">
              <thead>
                <tr className="text-[11px] uppercase tracking-wide text-muted-foreground bg-muted/20 border-b border-border">
                  <th className="px-4 py-2.5 text-left">Payment month</th>
                  <th className="px-4 py-2.5 text-right">Ingredient purchase real</th>
                  <th className="px-4 py-2.5 text-right">Ingredient purchase plan</th>
                  <th className="px-4 py-2.5 text-right">Heinlein tolling</th>
                  <th className="px-4 py-2.5 text-right font-bold">Total cash out</th>
                </tr>
              </thead>
              <tbody>
                {filteredPayKeys.length===0 && (
                  <tr><td colSpan={5} className="px-4 py-6 text-center text-muted-foreground">No payments in this date range.</td></tr>
                )}
                {filteredPayKeys.map(k=>{
                  const realAmt=ipRealPayments.byMonth[k]??0;
                  const ingAmt=payments.ing[k]??0;
                  const tollAmt=payments.toll[k]??0;
                  const total=realAmt+ingAmt+tollAmt;
                  const past = k < monthKeyOf(new Date());
                  return (
                    <tr key={k} className="border-t border-border/60 hover:bg-muted/20">
                      <td className={`px-4 py-2 font-semibold ${past?"text-red-600":""}`}>{payments.meta[k]??k}{past?" ⚠":""}</td>
                      <td className="px-4 py-2 text-right font-mono">{realAmt>0?`$${Math.round(realAmt).toLocaleString()}`:"—"}</td>
                      <td className="px-4 py-2 text-right font-mono">{ingAmt>0?`$${Math.round(ingAmt).toLocaleString()}`:"—"}</td>
                      <td className="px-4 py-2 text-right font-mono">{tollAmt>0?`$${Math.round(tollAmt).toLocaleString()}`:"—"}</td>
                      <td className="px-4 py-2 text-right font-mono font-bold" style={{color:"#A3224A"}}>${Math.round(total).toLocaleString()}</td>
                    </tr>
                  );
                })}
              </tbody>
              <tfoot>
                <tr style={{backgroundColor:"#1C2340",color:"#fff"}}>
                  <td className="px-4 py-2 font-semibold text-xs">TOTAL ({payFrom || payTo ? "filtered" : "horizon"})</td>
                  <td className="px-4 py-2 text-right font-mono">${Math.round(fTotalReal).toLocaleString()}</td>
                  <td className="px-4 py-2 text-right font-mono">${Math.round(fTotalIng).toLocaleString()}</td>
                  <td className="px-4 py-2 text-right font-mono">${Math.round(fTotalToll).toLocaleString()}</td>
                  <td className="px-4 py-2 text-right font-mono font-bold text-emerald-400">${Math.round(fTotalReal+fTotalIng+fTotalToll).toLocaleString()}</td>
                </tr>
              </tfoot>
            </table>
          </div>
          <p className="text-[11px] text-muted-foreground">Payments are driven by IP Purchase forecast POs (payment month) and Heinlein tolling (30d after production, {UNITS_PER_CASE_BOM} units/case × ${(prodCosts.tolling_per_unit??0).toFixed(2)}/unit). Add purchase orders in the "IP Purchases" tab to see them here.</p>

          {/* IP PO detail */}
          {ipForecastPOs.length > 0 && (
            <div className="rounded-2xl border border-border bg-card shadow-sm overflow-hidden">
              <div className="px-5 py-3 border-b border-border bg-muted/30">
                <p className="text-sm font-bold" style={{color:"#1C2340"}}>IP Purchase Payment Detail</p>
              </div>
              <table className="w-full text-xs">
                <thead>
                  <tr className="text-[10px] uppercase tracking-wide text-muted-foreground bg-muted/20 border-b border-border">
                    <th className="px-4 py-2 text-left">Material</th>
                    <th className="px-4 py-2 text-right">Qty</th>
                    <th className="px-4 py-2 text-right">Mat. Cost</th>
                    <th className="px-4 py-2 text-right">Freight</th>
                    <th className="px-4 py-2 text-right font-bold">Total</th>
                    <th className="px-4 py-2 text-left">Buy</th>
                    <th className="px-4 py-2 text-left">Receive</th>
                    <th className="px-4 py-2 text-left font-bold">Pay</th>
                    <th className="px-4 py-2 text-right">$/unit</th>
                  </tr>
                </thead>
                <tbody>
                  {ipForecastPOs.map(po => {
                    const cpu = po.qty > 0 ? (po.matCost + po.freight) / po.qty : 0;
                    const fmtMo = (k:string) => { const [y,m]=k.split("-").map(Number); return new Date(y,m-1,1).toLocaleDateString("en",{month:"short",year:"2-digit"}); };
                    return (
                      <tr key={po.id} className="border-t border-border/60 hover:bg-muted/20">
                        <td className="px-4 py-1.5 font-semibold" style={{color:"#1C2340"}}>{po.material}</td>
                        <td className="px-4 py-1.5 text-right font-mono">{po.qty.toLocaleString()}</td>
                        <td className="px-4 py-1.5 text-right font-mono">${Math.round(po.matCost).toLocaleString()}</td>
                        <td className="px-4 py-1.5 text-right font-mono">${Math.round(po.freight).toLocaleString()}</td>
                        <td className="px-4 py-1.5 text-right font-mono font-bold">${Math.round(po.matCost + po.freight).toLocaleString()}</td>
                        <td className="px-4 py-1.5">{fmtMo(po.mBuy)}</td>
                        <td className="px-4 py-1.5">{fmtMo(po.mRecv)}</td>
                        <td className="px-4 py-1.5 font-bold">{fmtMo(po.mPay)}</td>
                        <td className="px-4 py-1.5 text-right font-mono" style={{color:"#7C3AED"}}>{cpu > 0 ? `$${cpu.toFixed(4)}` : "—"}</td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </div>
        );
      })()}

      {/* ── FORECAST DASHBOARD ── */}
      {procTab==="forecast_dash" && (() => {
        const FR = fifoResults.filter(r => r.mk >= NOW_MK);
        const last = FR[FR.length - 1];
        const tIPv = ALL_INGS.reduce((s, g) => s + (last?.ipStock[g]?.value ?? 0), 0);
        const tFPv = dynamicProcSkus.reduce((s, sk) => {
          const c = last?.fpStock[sk]?.cases ?? 0;
          const cogsCase = last ? lookupCogs(cogsAssumptions, sk, last.mk) : 0;
          return s + (c > 0 && cogsCase > 0 ? c * cogsCase : (last?.fpStock[sk]?.value ?? 0));
        }, 0);
        const tFPc = dynamicProcSkus.reduce((s, sk) => s + (last?.fpStock[sk]?.cases ?? 0), 0);
        const tPay = FR.reduce((s, r) => s + r.totalPayments, 0);
        return (
          <div className="space-y-4">
            <div className="flex gap-3 flex-wrap">
              <div className="rounded-2xl border border-border bg-card p-4 shadow-sm text-center min-w-[120px]">
                <p className="text-[10px] uppercase tracking-wide text-muted-foreground font-semibold mb-1">IP Value (End)</p>
                <p className="text-xl font-bold font-mono" style={{color:"#7C3AED"}}>${Math.round(tIPv).toLocaleString()}</p>
              </div>
              <div className="rounded-2xl border border-border bg-card p-4 shadow-sm text-center min-w-[120px]">
                <p className="text-[10px] uppercase tracking-wide text-muted-foreground font-semibold mb-1">FP Value (End)</p>
                <p className="text-xl font-bold font-mono" style={{color:"#7C3AED"}}>${Math.round(tFPv).toLocaleString()}</p>
              </div>
              <div className="rounded-2xl border border-border bg-card p-4 shadow-sm text-center min-w-[120px]">
                <p className="text-[10px] uppercase tracking-wide text-muted-foreground font-semibold mb-1">FP Cases (End)</p>
                <p className="text-xl font-bold font-mono" style={{color:"#1C2340"}}>{tFPc.toLocaleString()}</p>
              </div>
              <div className="rounded-2xl border border-border bg-card p-4 shadow-sm text-center min-w-[120px]">
                <p className="text-[10px] uppercase tracking-wide text-muted-foreground font-semibold mb-1">Total Payments</p>
                <p className="text-xl font-bold font-mono text-red-600">${Math.round(tPay).toLocaleString()}</p>
              </div>
            </div>

            {/* FP Stock with WoH */}
            <div className="rounded-2xl border border-border bg-card shadow-sm overflow-hidden">
              <div className="px-5 py-3 border-b border-border bg-muted/30">
                <p className="text-sm font-bold" style={{color:"#1C2340"}}>FP Stock & Weeks on Hand (FIFO Forecast)</p>
              </div>
              <div className="overflow-x-auto">
                <table className="w-full text-xs min-w-max">
                  <thead>
                    <tr className="text-[10px] uppercase tracking-wide text-muted-foreground bg-muted/20 border-b border-border">
                      <th className="px-4 py-2 text-left sticky left-0 bg-muted/20">SKU</th>
                      {FR.map(r => <th key={r.mk} className="px-3 py-2 text-right">{r.ml}</th>)}
                    </tr>
                  </thead>
                  <tbody>
                    {dynamicProcSkus.map(sk => (
                      <tr key={sk} className="border-t border-border/60">
                        <td className="px-4 py-1.5 font-semibold sticky left-0 bg-card" style={{color:"#1C2340"}}>{sk}</td>
                        {FR.map(r => {
                          const c = r.fpStock[sk]?.cases ?? 0;
                          const fcst = salesFcstForForecast[sk]?.[r.mk] ?? 0;
                          const woh = fcst > 0 ? (c / fcst) * 4 : 99;
                          const isCrit = c <= 0 || woh < 4;
                          const isLow = !isCrit && woh < 8;
                          const isOver = woh > 17.5;
                          const isProd = (r.fpProduced[sk] ?? 0) > 0;
                          return (
                            <td key={r.mk} className="px-3 py-1.5 text-right font-mono"
                              style={{
                                backgroundColor: isCrit ? "#FEE2E2" : isLow ? "#FEF3C7" : isOver ? "#EDE9FE" : undefined,
                                color: isCrit ? "#DC2626" : isLow ? "#92400E" : isOver ? "#7C3AED" : "#1C2340",
                                fontWeight: isProd ? "bold" : undefined,
                                borderLeft: isProd ? "3px solid #16a34a" : undefined,
                              }}>
                              {Math.round(c).toLocaleString()}
                              <div className="text-[8px] opacity-60">{woh < 99 ? `${woh.toFixed(1)}w` : "∞"}</div>
                            </td>
                          );
                        })}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              <div className="px-4 py-2 flex gap-3 text-[10px] flex-wrap border-t border-border">
                <span className="rounded px-2 py-0.5 bg-red-100 text-red-700">🔴 Critical &lt;4w</span>
                <span className="rounded px-2 py-0.5 bg-yellow-100 text-yellow-800">🟡 Low 4-8w</span>
                <span className="rounded px-2 py-0.5 bg-purple-100 text-purple-700">🟣 Over &gt;17.5w</span>
                <span className="rounded px-2 py-0.5 bg-emerald-100 text-emerald-700">🟢 OK</span>
              </div>
            </div>

            {/* IP Stock evolution */}
            <div className="rounded-2xl border border-border bg-card shadow-sm overflow-hidden">
              <div className="px-5 py-3 border-b border-border bg-muted/30">
                <p className="text-sm font-bold" style={{color:"#1C2340"}}>IP Stock (Lbs) — FIFO Forecast</p>
              </div>
              <div className="overflow-x-auto">
                <table className="w-full text-xs min-w-max">
                  <thead>
                    <tr className="text-[10px] uppercase tracking-wide text-muted-foreground bg-muted/20 border-b border-border">
                      <th className="px-4 py-2 text-left sticky left-0 bg-muted/20">Material</th>
                      {FR.map(r => <th key={r.mk} className="px-3 py-2 text-right">{r.ml}</th>)}
                    </tr>
                  </thead>
                  <tbody>
                    {allMaterialsList.map(g => (
                      <tr key={g} className="border-t border-border/60">
                        <td className="px-4 py-1.5 font-semibold sticky left-0 bg-card" style={{color:"#1C2340"}}>{g}</td>
                        {FR.map(r => {
                          const q = r.ipStock[g]?.qty ?? 0;
                          return <td key={r.mk} className={`px-3 py-1.5 text-right font-mono ${q < 100 ? "text-red-600 font-semibold" : ""}`}>{Math.round(q).toLocaleString()}</td>;
                        })}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>

            {/* Payments timeline */}
            <div className="rounded-2xl border border-border bg-card shadow-sm overflow-hidden">
              <div className="px-5 py-3 border-b border-border bg-muted/30">
                <p className="text-sm font-bold" style={{color:"#1C2340"}}>Payments Timeline (FIFO Forecast)</p>
              </div>
              <div className="overflow-x-auto">
                <table className="w-full text-xs min-w-max">
                  <thead>
                    <tr className="text-[10px] uppercase tracking-wide text-muted-foreground bg-muted/20 border-b border-border">
                      <th className="px-4 py-2 text-left sticky left-0 bg-muted/20">Category</th>
                      {FR.map(r => <th key={r.mk} className="px-3 py-2 text-right">{r.ml}</th>)}
                      <th className="px-4 py-2 text-right font-bold">TOTAL</th>
                    </tr>
                  </thead>
                  <tbody>
                    <tr className="border-t border-border/60">
                      <td className="px-4 py-1.5 font-semibold sticky left-0 bg-card">IP Purchases</td>
                      {FR.map(r => <td key={r.mk} className="px-3 py-1.5 text-right font-mono">{r.ipPayments > 0 ? `$${Math.round(r.ipPayments).toLocaleString()}` : "—"}</td>)}
                      <td className="px-4 py-1.5 text-right font-mono font-bold">${Math.round(FR.reduce((s,r)=>s+r.ipPayments,0)).toLocaleString()}</td>
                    </tr>
                    <tr className="border-t border-border/60">
                      <td className="px-4 py-1.5 font-semibold sticky left-0 bg-card">Tolling</td>
                      {FR.map(r => <td key={r.mk} className="px-3 py-1.5 text-right font-mono">{r.tollPayments > 0 ? `$${Math.round(r.tollPayments).toLocaleString()}` : "—"}</td>)}
                      <td className="px-4 py-1.5 text-right font-mono font-bold">${Math.round(FR.reduce((s,r)=>s+r.tollPayments,0)).toLocaleString()}</td>
                    </tr>
                    <tr className="border-t-2 border-border" style={{backgroundColor:"#FEF2F2"}}>
                      <td className="px-4 py-1.5 font-bold sticky left-0" style={{backgroundColor:"#FEF2F2"}}>TOTAL</td>
                      {FR.map(r => <td key={r.mk} className="px-3 py-1.5 text-right font-mono font-bold text-red-600">{r.totalPayments > 0 ? `$${Math.round(r.totalPayments).toLocaleString()}` : "—"}</td>)}
                      <td className="px-4 py-1.5 text-right font-mono font-bold text-red-600">${Math.round(tPay).toLocaleString()}</td>
                    </tr>
                  </tbody>
                </table>
              </div>
            </div>
          </div>
        );
      })()}

      {/* ── IP FORECAST PURCHASES ── */}
      {procTab==="ip_forecast" && (() => {
        // Compute "needed" filtered by shopScope
        const scopeMonths = shopScope === "3m" ? 3 : shopScope === "6m" ? 6 : shopScope === "9m" ? 9 : shopScope === "12m" ? 12 : shopScope === "15m" ? 15 : shopScope === "18m" ? 18 : 0;
        const scopeLabel = shopScope === "custom"
          ? `${customScopeFrom || "?"} → ${customScopeTo || "?"}`
          : `${scopeMonths} months`;
        const scopeRange: [number,number] | null = (() => {
          if (shopScope === "custom" && customScopeFrom && customScopeTo) {
            const fi = FORECAST_KEYS_OPS.indexOf(customScopeFrom);
            const ti = FORECAST_KEYS_OPS.indexOf(customScopeTo);
            if (fi >= 0 && ti >= 0) return [fi, ti];
            return null;
          }
          return [0, Math.min(scopeMonths - 1, FORECAST_MONTHS_OPS.length - 1)];
        })();
        const neededFiltered: Record<string, number> = {};
        if (scopeRange) {
          for (const [mat, arr] of Object.entries(ingByMonth)) {
            let s = 0; for (let i = scopeRange[0]; i <= scopeRange[1]; i++) s += arr[i] ?? 0;
            neededFiltered[mat] = s;
          }
        }
        const scopeCases = scopeRange ? totalByMonth.slice(scopeRange[0], scopeRange[1]+1).reduce((a,b)=>a+b,0) : 0;

        // Scope-filtered: IP Ordered (not-received purchases with receive date in scope range)
        const scopeKeyFrom = scopeRange ? FORECAST_KEYS_OPS[scopeRange[0]] : null;
        const scopeKeyTo = scopeRange ? FORECAST_KEYS_OPS[scopeRange[1]] : null;
        const ipOrderedFiltered: Record<string, number> = {};
        for (const m of (ipMovements ?? [])) {
          const proc = resolveToProc((m as any).material);
          if (!proc) continue;
          const received = (m as any).received ?? false;
          if (m.type !== "In" || received) continue;
          if (m.concept !== "Procurement") continue;        // only Procurement counts as ordered
          const q = Number(m.quantity || 0);
          if (q <= 0) continue;
          // Use estimated_receive_date if available, else movement_date
          const recvDate = (m as any).estimated_receive_date || m.movement_date;
          if (!recvDate) continue;
          const mk = monthKeyFromStr(recvDate);
          if (scopeKeyFrom && mk < scopeKeyFrom) continue;
          if (scopeKeyTo && mk > scopeKeyTo) continue;
          ipOrderedFiltered[proc] = (ipOrderedFiltered[proc] ?? 0) + q;
        }
        // Scope-filtered: PO Forecast (forecast POs with receive month in scope range)
        const poForecastByMatFiltered: Record<string, number> = {};
        for (const po of ipForecastPOs) {
          if (scopeKeyFrom && po.mRecv < scopeKeyFrom) continue;
          if (scopeKeyTo && po.mRecv > scopeKeyTo) continue;
          poForecastByMatFiltered[po.material] = (poForecastByMatFiltered[po.material] ?? 0) + po.qty;
        }

        // All raw materials to show (hardcoded + extras)
        const rawMatsToShow = allMaterialsList;

        return (
        <div className="space-y-4">
          {/* Shopping list helper */}
          <div className="rounded-2xl border-2 border-blue-200 bg-blue-50 shadow-sm p-4">
            <div className="flex items-center justify-between mb-2">
              <div>
                <p className="text-sm font-bold text-blue-900">🛒 What you need vs what you have</p>
                <p className="text-[10px] text-blue-600">Scope: <strong>{scopeLabel}</strong> · {scopeCases.toLocaleString()} cases to produce</p>
              </div>
              <div className="flex flex-wrap items-center gap-1">
                {([["3m","3m"],["6m","6m"],["9m","9m"],["12m","12m"],["15m","15m"],["18m","18m"]] as const).map(([id,label])=>(
                  <button key={id}
                    className={`rounded-full px-2.5 py-1 text-[10px] font-semibold transition-colors ${shopScope===id?"bg-blue-700 text-white":"bg-white text-blue-700 border border-blue-300 hover:bg-blue-100"}`}
                    onClick={()=>setShopScope(id as any)}>
                    {label}
                  </button>
                ))}
                <button className={`rounded-full px-2.5 py-1 text-[10px] font-semibold transition-colors ${shopScope==="custom"?"bg-blue-700 text-white":"bg-white text-blue-700 border border-blue-300 hover:bg-blue-100"}`}
                  onClick={()=>setShopScope("custom")}>Custom</button>
                {shopScope === "custom" && (
                  <div className="flex items-center gap-1 ml-1">
                    <select value={customScopeFrom} onChange={e=>setCustomScopeFrom(e.target.value)} className="rounded border text-[10px] px-1 py-0.5">
                      <option value="">From</option>
                      {FORECAST_KEYS_OPS.map((k,i)=><option key={k} value={k}>{FORECAST_MONTHS_OPS[i]}</option>)}
                    </select>
                    <span className="text-[10px]">→</span>
                    <select value={customScopeTo} onChange={e=>setCustomScopeTo(e.target.value)} className="rounded border text-[10px] px-1 py-0.5">
                      <option value="">To</option>
                      {FORECAST_KEYS_OPS.map((k,i)=><option key={k} value={k}>{FORECAST_MONTHS_OPS[i]}</option>)}
                    </select>
                  </div>
                )}
              </div>
            </div>
            <div className="overflow-x-auto">
              <table className="w-full text-xs">
                <thead>
                  <tr className="text-[10px] uppercase tracking-wide text-blue-700 border-b-2 border-blue-200">
                    <th className="px-3 py-2 text-left">Material</th>
                    <th className="px-3 py-2 text-right">Needed</th>
                    <th className="px-3 py-2 text-right">IP Stock</th>
                    <th className="px-3 py-2 text-right">IP Ordered</th>
                    <th className="px-3 py-2 text-right" style={{color:"#7C3AED"}}>PO Forecast</th>
                    <th className="px-3 py-2 text-right">Have (total)</th>
                    <th className="px-3 py-2 text-right font-bold">Balance</th>
                  </tr>
                </thead>
                <tbody>
                  {rawMatsToShow.map(mat => {
                    const needed = Math.round(neededFiltered[mat] ?? 0);
                    const stock = Math.max(0, Math.round(ipOnHand[mat] ?? 0));  // live from IP Summary, floor 0
                    const ordered = Math.round(ipOrderedFiltered[mat] ?? 0);
                    const poFcst = Math.round(poForecastByMatFiltered[mat] ?? 0);
                    const have = stock + ordered + poFcst;
                    const balance = needed - stock - ordered - poFcst; // positive = deficit (need to buy), negative = surplus
                    const show = needed > 0 || have > 0; // show row values if material is relevant
                    return (
                      <tr key={mat} className="border-t border-blue-100">
                        <td className="px-3 py-1.5 font-semibold text-blue-900">{mat}</td>
                        <td className="px-3 py-1.5 text-right font-mono">{needed > 0 ? needed.toLocaleString() : "—"}</td>
                        <td className="px-3 py-1.5 text-right font-mono">{show ? stock.toLocaleString() : "—"}</td>
                        <td className="px-3 py-1.5 text-right font-mono text-emerald-700">{show ? ordered.toLocaleString() : "—"}</td>
                        <td className="px-3 py-1.5 text-right font-mono" style={{color:"#7C3AED"}}>{show ? poFcst.toLocaleString() : "—"}</td>
                        <td className="px-3 py-1.5 text-right font-mono">{show ? have.toLocaleString() : "—"}</td>
                        <td className={`px-3 py-1.5 text-right font-mono font-bold ${!show ? "text-muted-foreground" : balance <= 0 ? "text-emerald-600" : "text-red-600"}`}>
                          {!show ? "—" : balance <= 0 ? `✓ (+${Math.abs(balance).toLocaleString()})` : `-${balance.toLocaleString()}`}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </div>

          {/* IP Forecast POs table */}
          <div className="rounded-2xl border border-border bg-card shadow-sm overflow-hidden">
            <div className="px-5 py-3 border-b border-border bg-muted/30 flex flex-wrap items-center gap-3 justify-between">
              <div className="flex-1 min-w-0">
                <p className="text-sm font-bold" style={{color:"#1C2340"}}>IP Purchase Orders — Forecast</p>
                <p className="text-xs text-muted-foreground">Each PO creates a lot with its own $/unit. Lead time & payment terms auto-fill from Raw Materials settings.</p>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <span className="text-[10px] font-semibold text-muted-foreground">Filter:</span>
                <select value={poFilter.field} onChange={e=>setPoFilter(p=>({...p,field:e.target.value as any}))}
                  className="rounded border text-[10px] px-2 py-1">
                  <option value="">All POs</option>
                  <option value="mBuy">By Buy month</option>
                  <option value="mRecv">By Receive month</option>
                  <option value="mPay">By Pay month</option>
                </select>
                {poFilter.field && (
                  <select value={poFilter.month} onChange={e=>setPoFilter(p=>({...p,month:e.target.value}))}
                    className="rounded border text-[10px] px-2 py-1">
                    <option value="">All months</option>
                    {FORECAST_KEYS_OPS.map((k,i)=><option key={k} value={k}>{FORECAST_MONTHS_OPS[i]}</option>)}
                  </select>
                )}
                {(poFilter.field || poFilter.month) && (
                  <button onClick={()=>setPoFilter({field:"",month:""})} className="text-[10px] text-red-500 hover:underline">Clear</button>
                )}
              </div>
              <div className="flex items-center gap-2">
                <ExportButton filename="IP_Purchase_Orders" excelData={() => buildIpPoExcel(sortedFilteredPOs)} excelAllData={() => buildIpPoExcel(ipForecastPOs)} excelLabel="Excel — Filtrado" excelAllLabel="Excel — Todo" />
                <button onClick={() => setIpPoImportOpen(true)} className="flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-bold text-white" style={{backgroundColor:"#1C2340"}}>📥 IMPORT</button>
                <button onClick={addIpForecastPO} className="rounded-lg px-4 py-1.5 text-xs font-semibold text-white" style={{backgroundColor:"#A3224A"}}>+ Add Purchase</button>
              </div>
            </div>
            <table className="w-full text-xs">
              <thead>
                <tr className="text-[10px] uppercase tracking-wide text-muted-foreground bg-muted/20 border-b border-border">
                  {([["material","Material","text-left"],["qty","Qty","text-right"],["matCost","Mat. Cost","text-right"],["freight","Freight","text-right"],["totalCost","Total Cost","text-right"],["cpu","$/unit","text-right"],["mBuy","Buy","text-left"],["mRecv","Receive","text-left"],["mPay","Pay","text-left"],["ordered","Pedido?","text-center"]] as [string,string,string][]).map(([col,label,align]) => (
                    <th key={col} className={`px-3 py-2 ${align} cursor-pointer hover:text-foreground select-none ${col==="totalCost"?"font-bold":""}`}
                      style={col==="totalCost"?{color:"#DC2626"}:undefined}
                      onClick={() => togglePoSort(col as any)}>
                      {label} {poSort.col === col ? (poSort.dir === "asc" ? "↑" : "↓") : ""}
                    </th>
                  ))}
                  <th className="px-3 py-2"></th>
                </tr>
              </thead>
              <tbody>
                {ipForecastPOs.length === 0 && (
                  <tr><td colSpan={11} className="px-4 py-6 text-center text-muted-foreground">No forecast POs yet. Click "+ Add Purchase" to start planning.</td></tr>
                )}
                {sortedFilteredPOs.map(po => {
                  const cpu = po.qty > 0 ? (po.matCost + po.freight) / po.qty : 0;
                  const totalCost = po.matCost + po.freight;
                  const editing = editingPOId === po.id;
                  const fmtMonth = (v:string) => { if(!v) return "—"; const [y,m]=v.split("-"); const mn=["","Jan","Feb","Mar","Apr","May","Jun","Jul","Aug","Sep","Oct","Nov","Dec"]; return `${mn[+m]} ${y}`; };
                  return (
                    <tr key={po.id} className={`border-t border-border/60 ${editing?"bg-amber-50":"hover:bg-muted/20"}`}>
                      {editing ? (<>
                        <td className="px-3 py-1.5">
                          <select value={po.material} onChange={e => updateIpForecastPO(po.id, "material", e.target.value)} className={`${inp} w-full`}>
                            {allMaterialsList.map(m => <option key={m} value={m}>{m}</option>)}
                          </select>
                        </td>
                        <td className="px-3 py-1.5"><input type="number" value={po.qty || ""} onChange={e => updateIpForecastPO(po.id, "qty", Number(e.target.value) || 0)} className={`${inp} w-20 text-right`} placeholder="0" /></td>
                        <td className="px-3 py-1.5"><div className="flex items-center gap-0.5"><span className="text-[10px] text-muted-foreground">$</span><input type="number" value={po.matCost || ""} onChange={e => updateIpForecastPO(po.id, "matCost", Number(e.target.value) || 0)} className={`${inp} w-24 text-right`} placeholder="0" /></div></td>
                        <td className="px-3 py-1.5"><div className="flex items-center gap-0.5"><span className="text-[10px] text-muted-foreground">$</span><input type="number" value={po.freight || ""} onChange={e => updateIpForecastPO(po.id, "freight", Number(e.target.value) || 0)} className={`${inp} w-20 text-right`} placeholder="0" /></div></td>
                        <td className="px-3 py-1.5 text-right font-mono font-bold" style={{color:"#DC2626"}}>${totalCost > 0 ? totalCost.toLocaleString() : "0"}</td>
                        <td className="px-3 py-1.5 text-right font-mono font-semibold" style={{color:"#7C3AED"}}>{cpu > 0 ? `$${cpu.toFixed(2)}` : "—"}</td>
                        <td className="px-3 py-1.5"><input type="month" value={po.mBuy} onChange={e => updateIpForecastPO(po.id, "mBuy", e.target.value)} className={`${inp} w-36`} /></td>
                        <td className="px-3 py-1.5"><input type="month" value={po.mRecv} onChange={e => updateIpForecastPO(po.id, "mRecv", e.target.value)} className={`${inp} w-36`} /></td>
                        <td className="px-3 py-1.5"><input type="month" value={po.mPay} onChange={e => updateIpForecastPO(po.id, "mPay", e.target.value)} className={`${inp} w-36`} /></td>
                        <td className="px-3 py-1.5 text-center">
                          <button onClick={() => updateIpForecastPO(po.id, "ordered", !po.ordered)} className={`rounded-full px-2.5 py-0.5 text-[10px] font-bold ${po.ordered ? "bg-emerald-100 text-emerald-700" : "bg-gray-100 text-gray-500"}`}>{po.ordered ? "Yes" : "No"}</button>
                        </td>
                      </>) : (<>
                        <td className="px-3 py-1.5 font-medium">{po.material}</td>
                        <td className="px-3 py-1.5 text-right font-mono">{po.qty.toLocaleString()}</td>
                        <td className="px-3 py-1.5 text-right font-mono">${po.matCost.toLocaleString()}</td>
                        <td className="px-3 py-1.5 text-right font-mono">${po.freight.toLocaleString()}</td>
                        <td className="px-3 py-1.5 text-right font-mono font-bold" style={{color:"#DC2626"}}>${totalCost > 0 ? totalCost.toLocaleString() : "0"}</td>
                        <td className="px-3 py-1.5 text-right font-mono font-semibold" style={{color:"#7C3AED"}}>{cpu > 0 ? `$${cpu.toFixed(2)}` : "—"}</td>
                        <td className="px-3 py-1.5 text-[11px]">{fmtMonth(po.mBuy)}</td>
                        <td className="px-3 py-1.5 text-[11px]">{fmtMonth(po.mRecv)}</td>
                        <td className="px-3 py-1.5 text-[11px]">{fmtMonth(po.mPay)}</td>
                        <td className="px-3 py-1.5 text-center">
                          <button onClick={() => updateIpForecastPO(po.id, "ordered", !po.ordered)} className={`rounded-full px-2.5 py-0.5 text-[10px] font-bold ${po.ordered ? "bg-emerald-100 text-emerald-700" : "bg-gray-100 text-gray-500"}`}>{po.ordered ? "Yes" : "No"}</button>
                        </td>
                      </>)}
                      <td className="px-3 py-1.5">
                        <div className="flex gap-1">
                          <button onClick={() => setEditingPOId(editing ? null : po.id)}
                            className={`rounded px-2 py-0.5 text-[10px] font-semibold text-white ${editing?"bg-amber-500":"bg-amber-400 hover:bg-amber-500"}`}
                            title={editing ? "Done editing" : "Edit PO"}>✏️</button>
                          <button onClick={() => setConfirmingPO(po)} className="rounded bg-emerald-600 px-2 py-0.5 text-[10px] font-semibold text-white" title="Confirm PO → create real IP movement">✓</button>
                          <button onClick={() => removeIpForecastPO(po.id)} className="rounded bg-red-600 px-2 py-0.5 text-[10px] font-semibold text-white" title="Delete forecast PO">✕</button>
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
              {ipForecastPOs.length > 0 && (
                <tfoot>
                  <tr style={{backgroundColor:"#1C2340",color:"#fff"}}>
                    <td className="px-3 py-2 font-semibold text-xs">TOTAL</td>
                    <td className="px-3 py-2 text-right font-mono">{ipForecastPOs.reduce((s,p)=>s+p.qty,0).toLocaleString()}</td>
                    <td className="px-3 py-2 text-right font-mono">${Math.round(ipForecastPOs.reduce((s,p)=>s+p.matCost,0)).toLocaleString()}</td>
                    <td className="px-3 py-2 text-right font-mono">${Math.round(ipForecastPOs.reduce((s,p)=>s+p.freight,0)).toLocaleString()}</td>
                    <td className="px-3 py-2 text-right font-mono font-bold" style={{color:"#FF6B6B"}}>${Math.round(ipForecastPOs.reduce((s,p)=>s+p.matCost+p.freight,0)).toLocaleString()}</td>
                    <td className="px-3 py-2"></td>
                    <td colSpan={5}></td>
                  </tr>
                </tfoot>
              )}
            </table>
          </div>

          {/* ── Confirm PO modal ── */}
          <ImportModal
            open={ipPoImportOpen}
            onClose={() => setIpPoImportOpen(false)}
            onImport={handleIpPoImport}
            title="Import IP Purchase Orders"
            partialLabel="Add new POs — keeps existing data"
            replaceLabel="Replace all — overwrites all existing POs"
            columnHints={["Material","Qty","Mat. Cost","Freight","Buy","Receive","Pay","Ordered?"]}
          />

          {confirmingPO && (
            <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50" onClick={() => setConfirmingPO(null)}>
              <div className="rounded-2xl border border-border bg-card shadow-2xl w-[480px] max-w-[90vw]" onClick={e => e.stopPropagation()}>
                <div className="px-5 py-4 border-b border-border" style={{backgroundColor:"#1C2340",borderRadius:"16px 16px 0 0"}}>
                  <p className="text-sm font-bold text-white">✅ Confirm PO #{confirmingPO.id} → Create IP Movement</p>
                  <p className="text-xs text-white/60 mt-1">Review and adjust values before confirming. This creates a real IP movement (ordered, not yet received).</p>
                </div>
                <div className="p-5 space-y-3">
                  <div className="grid grid-cols-2 gap-3">
                    <div className="flex flex-col gap-1">
                      <label className="text-[10px] font-semibold uppercase tracking-wide text-muted-foreground">Material</label>
                      <select value={confirmingPO.material} onChange={e => setConfirmingPO({...confirmingPO, material: e.target.value})} className={inp}>
                        {allMaterialsList.map(m => <option key={m} value={m}>{m}</option>)}
                      </select>
                    </div>
                    <div className="flex flex-col gap-1">
                      <label className="text-[10px] font-semibold uppercase tracking-wide text-muted-foreground">Quantity ({isRawMatLive(confirmingPO.material) ? "lbs" : "units"})</label>
                      <input type="number" value={confirmingPO.qty || ""} onChange={e => setConfirmingPO({...confirmingPO, qty: Number(e.target.value)||0})} className={`${inp} text-right`} />
                    </div>
                    <div className="flex flex-col gap-1">
                      <label className="text-[10px] font-semibold uppercase tracking-wide text-muted-foreground">Material Cost ($)</label>
                      <input type="number" value={confirmingPO.matCost || ""} onChange={e => setConfirmingPO({...confirmingPO, matCost: Number(e.target.value)||0})} className={`${inp} text-right`} />
                    </div>
                    <div className="flex flex-col gap-1">
                      <label className="text-[10px] font-semibold uppercase tracking-wide text-muted-foreground">Freight ($)</label>
                      <input type="number" value={confirmingPO.freight || ""} onChange={e => setConfirmingPO({...confirmingPO, freight: Number(e.target.value)||0})} className={`${inp} text-right`} />
                    </div>
                    <div className="flex flex-col gap-1">
                      <label className="text-[10px] font-semibold uppercase tracking-wide text-muted-foreground">Buy Date (order date)</label>
                      <input type="month" value={confirmingPO.mBuy} onChange={e => setConfirmingPO({...confirmingPO, mBuy: e.target.value})} className={inp} />
                    </div>
                    <div className="flex flex-col gap-1">
                      <label className="text-[10px] font-semibold uppercase tracking-wide text-muted-foreground">Est. Receive Date</label>
                      <input type="month" value={confirmingPO.mRecv} onChange={e => setConfirmingPO({...confirmingPO, mRecv: e.target.value})} className={inp} />
                    </div>
                    <div className="flex flex-col gap-1">
                      <label className="text-[10px] font-semibold uppercase tracking-wide text-muted-foreground">Est. Payment Date</label>
                      <input type="month" value={confirmingPO.mPay} onChange={e => setConfirmingPO({...confirmingPO, mPay: e.target.value})} className={inp} />
                    </div>
                    <div className="flex flex-col gap-1">
                      <label className="text-[10px] font-semibold uppercase tracking-wide text-muted-foreground">$/unit (all-in)</label>
                      <p className="font-mono text-sm font-bold" style={{color:"#7C3AED", padding:"4px 8px"}}>
                        {confirmingPO.qty > 0 ? `$${((confirmingPO.matCost + confirmingPO.freight) / confirmingPO.qty).toFixed(4)}` : "—"}
                      </p>
                    </div>
                  </div>
                  <div className="rounded-lg bg-emerald-50 border border-emerald-200 px-4 py-2 text-xs text-emerald-800">
                    <strong>IP movement material name:</strong> {PROC_TO_IP_MAT[confirmingPO.material] ?? confirmingPO.material}<br/>
                    <strong>Will create:</strong> In · Procurement · {confirmingPO.qty.toLocaleString()} {isRawMatLive(confirmingPO.material) ? "lbs" : "units"} · ${(confirmingPO.matCost + confirmingPO.freight).toLocaleString()} total · Ordered (not received, not paid)
                  </div>
                </div>
                <div className="px-5 py-3 border-t border-border flex justify-end gap-2">
                  <button onClick={() => setConfirmingPO(null)} className="rounded-lg border border-border px-4 py-1.5 text-xs font-semibold text-muted-foreground hover:bg-muted">Cancel</button>
                  <button onClick={confirmIpForecastPO} disabled={confirmSaving || confirmingPO.qty <= 0}
                    className="rounded-lg px-4 py-1.5 text-xs font-semibold text-white disabled:opacity-50" style={{backgroundColor:"#16a34a"}}>
                    {confirmSaving ? "Creating…" : "✅ Confirm & Create IP Movement"}
                  </button>
                </div>
              </div>
            </div>
          )}
        </div>
        );
      })()}

      {/* ── IP STOCK FORECAST (FIFO) ── */}
      {procTab==="ip_stock_fcst" && (() => {
        const FR = fifoResults.filter(r => r.mk >= NOW_MK);
        const last = FR[FR.length - 1];
        // Dynamic material list: all materials that have stock or movements in any month
        const displayMats = allMaterialsList;
        return (
          <div className="space-y-4">
            <div className="rounded-2xl border border-border bg-card shadow-sm overflow-hidden">
              <div className="px-5 py-3 border-b border-border bg-muted/30">
                <p className="text-sm font-bold" style={{color:"#1C2340"}}>IP Stock Forecast — End of Month (FIFO)</p>
                <p className="text-xs text-muted-foreground">Stock = Starting + Received POs − Consumed in Production. Lot-level FIFO tracking.</p>
              </div>
              <div className="overflow-x-auto">
                <table className="w-full text-xs min-w-max">
                  <thead>
                    <tr className="text-[10px] uppercase tracking-wide text-muted-foreground bg-muted/20 border-b border-border">
                      <th className="px-4 py-2 text-left sticky left-0 bg-muted/20">Material</th>
                      {FR.map(r => <th key={r.mk} className="px-3 py-2 text-right">{r.ml}</th>)}
                    </tr>
                  </thead>
                  <tbody>
                    {displayMats.map(g => (
                      <tr key={g} className="border-t border-border/60">
                        <td className="px-4 py-1.5 font-semibold sticky left-0 bg-card" style={{color:"#1C2340"}}>{g}</td>
                        {FR.map((r, ri) => {
                          const q = r.ipStock[g]?.qty ?? 0;
                          const consumed = r.ipConsumed[g] ?? 0;
                          const received = r.ipReceived[g] ?? 0;
                          const hasProduction = consumed > 0;
                          const hasPurchase = received > 0;
                          const stockShort = hasProduction && q < 0;
                          // Styling: red cell if stock insufficient, green cell if purchase, red text if production
                          let cellBg = "";
                          let cellColor = "#000";
                          if (stockShort) { cellBg = "#DC2626"; cellColor = "#fff"; }
                          else if (hasPurchase) { cellBg = "#DCFCE7"; cellColor = hasProduction ? "#DC2626" : "#000"; }
                          else if (hasProduction) { cellColor = "#DC2626"; }
                          return <td key={r.mk} className="px-3 py-1.5 text-right font-mono font-semibold"
                            style={{backgroundColor:cellBg||undefined, color:cellColor}}>{Math.round(q).toLocaleString()}</td>;
                        })}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>

            {/* IP Value */}
            <div className="rounded-2xl border border-border bg-card shadow-sm overflow-hidden">
              <div className="px-5 py-3 border-b border-border bg-muted/30">
                <p className="text-sm font-bold" style={{color:"#1C2340"}}>IP Stock Value ($)</p>
              </div>
              <div className="overflow-x-auto">
                <table className="w-full text-xs min-w-max">
                  <thead>
                    <tr className="text-[10px] uppercase tracking-wide text-muted-foreground bg-muted/20 border-b border-border">
                      <th className="px-4 py-2 text-left sticky left-0 bg-muted/20">Material</th>
                      {FR.map(r => <th key={r.mk} className="px-3 py-2 text-right">{r.ml}</th>)}
                    </tr>
                  </thead>
                  <tbody>
                    {displayMats.map(g => (
                      <tr key={g} className="border-t border-border/60">
                        <td className="px-4 py-1.5 font-semibold sticky left-0 bg-card" style={{color:"#1C2340"}}>{g}</td>
                        {FR.map(r => {
                          const val = r.ipStock[g]?.value ?? 0;
                          const consumed = r.ipConsumed[g] ?? 0;
                          const received = r.ipReceived[g] ?? 0;
                          const hasProduction = consumed > 0;
                          const hasPurchase = received > 0;
                          const qty = r.ipStock[g]?.qty ?? 0;
                          const stockShort = hasProduction && qty < 0;
                          let cellBg = "";
                          let cellColor = "#000";
                          if (stockShort) { cellBg = "#DC2626"; cellColor = "#fff"; }
                          else if (hasPurchase) { cellBg = "#DCFCE7"; cellColor = hasProduction ? "#DC2626" : "#000"; }
                          else if (hasProduction) { cellColor = "#DC2626"; }
                          return <td key={r.mk} className="px-3 py-1.5 text-right font-mono font-semibold"
                            style={{backgroundColor:cellBg||undefined, color:cellColor}}>${Math.round(val).toLocaleString()}</td>;
                        })}
                      </tr>
                    ))}
                    <tr style={{backgroundColor:"#1C2340",color:"#fff"}}>
                      <td className="px-4 py-2 font-semibold text-xs sticky left-0" style={{backgroundColor:"#1C2340"}}>TOTAL</td>
                      {FR.map(r => <td key={r.mk} className="px-3 py-2 text-right font-mono font-bold text-emerald-400">${Math.round(allMaterialsList.reduce((s,g)=>s+(r.ipStock[g]?.value??0),0)).toLocaleString()}</td>)}
                    </tr>
                  </tbody>
                </table>
              </div>
            </div>

            {/* IP Movements */}
            <div className="rounded-2xl border border-border bg-card shadow-sm overflow-hidden">
              <div className="px-5 py-3 border-b border-border bg-muted/30 flex items-center justify-between">
                <p className="text-sm font-bold" style={{color:"#1C2340"}}>IP Monthly Movements</p>
                <div className="flex rounded-lg overflow-hidden border border-border">
                  <button onClick={() => setIpMovView("units")}
                    className={`px-3 py-1 text-[10px] font-bold transition-colors ${ipMovView==="units" ? "bg-[#1C2340] text-white" : "bg-white text-muted-foreground hover:bg-muted/50"}`}>Units</button>
                  <button onClick={() => setIpMovView("value")}
                    className={`px-3 py-1 text-[10px] font-bold transition-colors ${ipMovView==="value" ? "bg-[#1C2340] text-white" : "bg-white text-muted-foreground hover:bg-muted/50"}`}>$ Value</button>
                </div>
              </div>
              <div className="overflow-x-auto">
                <table className="w-full text-xs min-w-max">
                  <thead>
                    <tr className="text-[10px] uppercase tracking-wide text-muted-foreground bg-muted/20 border-b border-border">
                      <th className="px-4 py-2 text-left sticky left-0 bg-muted/20">Material</th>
                      <th className="px-3 py-2 text-left">Flow</th>
                      {FR.map(r => <th key={r.mk} className="px-3 py-2 text-right">{r.ml}</th>)}
                    </tr>
                  </thead>
                  <tbody>
                    {displayMats.map(g => {
                      return (
                      <React.Fragment key={g}>
                        <tr className="border-t border-border/60">
                          <td className="px-4 py-1 font-semibold sticky left-0 bg-card" style={{color:"#1C2340"}} rowSpan={2}>{g}</td>
                          <td className="px-3 py-1 text-emerald-600 font-semibold">+ Recv</td>
                          {FR.map(r => {
                            const qty = r.ipReceived[g] ?? 0;
                            if (qty <= 0) return <td key={r.mk} className="px-3 py-1 text-right font-mono text-emerald-600">—</td>;
                            const val = r.ipReceivedValue?.[g] ?? 0;
                            const display = ipMovView === "value" ? `+$${Math.round(val).toLocaleString()}` : `+${Math.round(qty).toLocaleString()}`;
                            return <td key={r.mk} className="px-3 py-1 text-right font-mono text-emerald-600">{display}</td>;
                          })}
                        </tr>
                        <tr>
                          <td className="px-3 py-1 text-red-600 font-semibold">− Used</td>
                          {FR.map(r => {
                            const qty = r.ipConsumed[g] ?? 0;
                            if (qty <= 0) return <td key={r.mk} className="px-3 py-1 text-right font-mono text-red-600">—</td>;
                            const val = r.ipConsumedValue?.[g] ?? 0;
                            const display = ipMovView === "value" ? `−$${Math.round(val).toLocaleString()}` : `−${Math.round(qty).toLocaleString()}`;
                            return <td key={r.mk} className="px-3 py-1 text-right font-mono text-red-600">{display}</td>;
                          })}
                        </tr>
                      </React.Fragment>
                      );
                    })}
                  </tbody>
                  <tfoot>
                    <tr className="border-t-2 border-border" style={{backgroundColor:"#f0fdf4"}}>
                      <td className="px-4 py-1.5 font-bold sticky left-0" style={{color:"#059669",backgroundColor:"#f0fdf4"}} rowSpan={1}>TOTAL</td>
                      <td className="px-3 py-1.5 text-emerald-700 font-bold">+ Recv</td>
                      {FR.map(r => {
                        const total = allMaterialsList.reduce((s, g) => {
                          return s + (ipMovView === "value" ? (r.ipReceivedValue?.[g] ?? 0) : (r.ipReceived[g] ?? 0));
                        }, 0);
                        return <td key={r.mk} className="px-3 py-1.5 text-right font-mono font-bold text-emerald-700">{total > 0 ? (ipMovView === "value" ? `+$${Math.round(total).toLocaleString()}` : `+${Math.round(total).toLocaleString()}`) : "—"}</td>;
                      })}
                    </tr>
                    <tr style={{backgroundColor:"#fef2f2"}}>
                      <td className="px-4 py-1.5 font-bold sticky left-0" style={{backgroundColor:"#fef2f2"}}></td>
                      <td className="px-3 py-1.5 text-red-700 font-bold">− Used</td>
                      {FR.map(r => {
                        const total = allMaterialsList.reduce((s, g) => {
                          return s + (ipMovView === "value" ? (r.ipConsumedValue?.[g] ?? 0) : (r.ipConsumed[g] ?? 0));
                        }, 0);
                        return <td key={r.mk} className="px-3 py-1.5 text-right font-mono font-bold text-red-700">{total > 0 ? (ipMovView === "value" ? `−$${Math.round(total).toLocaleString()}` : `−${Math.round(total).toLocaleString()}`) : "—"}</td>;
                      })}
                    </tr>
                    <tr style={{backgroundColor:"#1C2340"}}>
                      <td className="px-4 py-1.5 font-bold sticky left-0 text-white" style={{backgroundColor:"#1C2340"}}>NET</td>
                      <td className="px-3 py-1.5 text-white font-bold">Δ</td>
                      {FR.map(r => {
                        const recv = allMaterialsList.reduce((s, g) => {
                          return s + (ipMovView === "value" ? (r.ipReceivedValue?.[g] ?? 0) : (r.ipReceived[g] ?? 0));
                        }, 0);
                        const used = allMaterialsList.reduce((s, g) => {
                          return s + (ipMovView === "value" ? (r.ipConsumedValue?.[g] ?? 0) : (r.ipConsumed[g] ?? 0));
                        }, 0);
                        const net = recv - used;
                        const prefix = ipMovView === "value" ? "$" : "";
                        return <td key={r.mk} className={`px-3 py-1.5 text-right font-mono font-bold ${net >= 0 ? "text-emerald-400" : "text-red-400"}`}>
                          {net === 0 ? "—" : `${net > 0 ? "+" : "−"}${prefix}${Math.abs(Math.round(net)).toLocaleString()}`}
                        </td>;
                      })}
                    </tr>
                  </tfoot>
                </table>
              </div>
            </div>

            {/* Lot detail */}
            <div className="rounded-2xl border border-border bg-card shadow-sm overflow-hidden">
              <div className="px-5 py-3 border-b border-border bg-muted/30">
                <p className="text-sm font-bold" style={{color:"#1C2340"}}>IP Lot Detail — End of Period ({last?.ml})</p>
              </div>
              <table className="w-full text-xs">
                <thead>
                  <tr className="text-[10px] uppercase tracking-wide text-muted-foreground bg-muted/20 border-b border-border">
                    <th className="px-4 py-2 text-left">Material</th>
                    <th className="px-4 py-2 text-left">Lot</th>
                    <th className="px-4 py-2 text-right">Original</th>
                    <th className="px-4 py-2 text-right">Remaining</th>
                    <th className="px-4 py-2 text-right">$/unit</th>
                    <th className="px-4 py-2 text-right">Value</th>
                  </tr>
                </thead>
                <tbody>
                  {displayMats.map(g => {
                    const lots = last?.ipLots[g] ?? [];
                    if (lots.length === 0) return null;
                    return lots.map((l, i) => (
                      <tr key={`${g}-${l.id}`} className="border-t border-border/60 hover:bg-muted/20">
                        <td className="px-4 py-1.5 font-semibold" style={{color:"#1C2340"}}>{i === 0 ? g : ""}</td>
                        <td className="px-4 py-1.5"><span className="rounded px-2 py-0.5 text-[9px] font-semibold bg-purple-100 text-purple-700">{l.label}</span></td>
                        <td className="px-4 py-1.5 text-right font-mono">{Math.round(l.qty).toLocaleString()}</td>
                        <td className={`px-4 py-1.5 text-right font-mono ${l.remaining < l.qty * 0.1 ? "text-red-600 font-bold" : ""}`}>{Math.round(l.remaining).toLocaleString()}</td>
                        <td className="px-4 py-1.5 text-right font-mono">${l.costPerUnit.toFixed(4)}</td>
                        <td className="px-4 py-1.5 text-right font-mono">${Math.round(l.remaining * l.costPerUnit).toLocaleString()}</td>
                      </tr>
                    ));
                  })}
                </tbody>
              </table>
            </div>
          </div>
        );
      })()}

      {/* ── FP STOCK FORECAST (FIFO) ── */}
      {procTab==="fp_stock_fcst" && (() => {
        const FR = fifoResults.filter(r => r.mk >= NOW_MK);
        const last = FR[FR.length - 1];
        return (
          <div className="space-y-4">
            {/* Stock with WoH */}
            <div className="rounded-2xl border border-border bg-card shadow-sm overflow-hidden">
              <div className="px-5 py-3 border-b border-border bg-muted/30">
                <p className="text-sm font-bold" style={{color:"#1C2340"}}>FP Stock Forecast — End of Month (FIFO)</p>
                <p className="text-xs text-muted-foreground">Stock = Starting + Produced − Sold. COGS per lot from FIFO ingredient costs + tolling.</p>
              </div>
              <div className="overflow-x-auto">
                <table className="w-full text-xs min-w-max">
                  <thead>
                    <tr className="text-[10px] uppercase tracking-wide text-muted-foreground bg-muted/20 border-b border-border">
                      <th className="px-4 py-2 text-left sticky left-0 bg-muted/20">SKU</th>
                      {FR.map(r => <th key={r.mk} className="px-3 py-2 text-right">{r.ml}</th>)}
                    </tr>
                  </thead>
                  <tbody>
                    {dynamicProcSkus.map(sk => (
                      <tr key={sk} className="border-t border-border/60">
                        <td className="px-4 py-1.5 font-semibold sticky left-0 bg-card" style={{color:"#1C2340"}}>{sk}</td>
                        {FR.map(r => {
                          const c = r.fpStock[sk]?.cases ?? 0;
                          const fcst = salesFcstForForecast[sk]?.[r.mk] ?? 0;
                          const woh = fcst > 0 ? (c / fcst) * 4 : 99;
                          const isCrit = c <= 0 || woh < 4;
                          const isLow = !isCrit && woh < 8;
                          const isOver = woh > 17.5;
                          return (
                            <td key={r.mk} className="px-3 py-1.5 text-right font-mono"
                              style={{
                                backgroundColor: isCrit ? "#FEE2E2" : isLow ? "#FEF3C7" : isOver ? "#EDE9FE" : undefined,
                                color: isCrit ? "#DC2626" : isLow ? "#92400E" : isOver ? "#7C3AED" : "#1C2340",
                              }}>
                              {Math.round(c).toLocaleString()}
                              <div className="text-[8px] opacity-60">{woh < 99 ? `${woh.toFixed(1)}w` : "∞"}</div>
                            </td>
                          );
                        })}
                      </tr>
                    ))}
                    <tr style={{backgroundColor:"#1C2340",color:"#fff"}}>
                      <td className="px-4 py-2 font-semibold text-xs sticky left-0" style={{backgroundColor:"#1C2340"}}>TOTAL</td>
                      {FR.map(r => <td key={r.mk} className="px-3 py-2 text-right font-mono font-bold">{Math.round(dynamicProcSkus.reduce((s,sk)=>s+(r.fpStock[sk]?.cases??0),0)).toLocaleString()}</td>)}
                    </tr>
                  </tbody>
                </table>
              </div>
            </div>

            {/* FP Value (assumption-based COGS) */}
            <div className="rounded-2xl border border-border bg-card shadow-sm overflow-hidden">
              <div className="px-5 py-3 border-b border-border bg-muted/30">
                <p className="text-sm font-bold" style={{color:"#1C2340"}}>FP Stock Value ($)</p>
                <p className="text-xs text-muted-foreground">Value = Cases × COGS/case from quarterly assumptions</p>
              </div>
              <div className="overflow-x-auto">
                <table className="w-full text-xs min-w-max">
                  <thead>
                    <tr className="text-[10px] uppercase tracking-wide text-muted-foreground bg-muted/20 border-b border-border">
                      <th className="px-4 py-2 text-left sticky left-0 bg-muted/20">SKU</th>
                      {FR.map(r => <th key={r.mk} className="px-3 py-2 text-right">{r.ml}</th>)}
                    </tr>
                  </thead>
                  <tbody>
                    {dynamicProcSkus.map(sk => (
                      <tr key={sk} className="border-t border-border/60">
                        <td className="px-4 py-1.5 font-semibold sticky left-0 bg-card" style={{color:"#1C2340"}}>{sk}</td>
                        {FR.map(r => {
                          const c = r.fpStock[sk]?.cases ?? 0;
                          const cogsCase = lookupCogs(cogsAssumptions, sk, r.mk);
                          const val = c > 0 && cogsCase > 0 ? c * cogsCase : (r.fpStock[sk]?.value ?? 0);
                          return <td key={r.mk} className="px-3 py-1.5 text-right font-mono">${Math.round(val).toLocaleString()}</td>;
                        })}
                      </tr>
                    ))}
                    <tr style={{backgroundColor:"#1C2340",color:"#fff"}}>
                      <td className="px-4 py-2 font-semibold text-xs sticky left-0" style={{backgroundColor:"#1C2340"}}>TOTAL</td>
                      {FR.map(r => {
                        const total = dynamicProcSkus.reduce((s, sk) => {
                          const c = r.fpStock[sk]?.cases ?? 0;
                          const cogsCase = lookupCogs(cogsAssumptions, sk, r.mk);
                          return s + (c > 0 && cogsCase > 0 ? c * cogsCase : (r.fpStock[sk]?.value ?? 0));
                        }, 0);
                        return <td key={r.mk} className="px-3 py-2 text-right font-mono font-bold text-emerald-400">${Math.round(total).toLocaleString()}</td>;
                      })}
                    </tr>
                  </tbody>
                </table>
              </div>
            </div>

            {/* COGS per case (from assumptions) */}
            <div className="rounded-2xl border border-border bg-card shadow-sm overflow-hidden">
              <div className="px-5 py-3 border-b border-border bg-muted/30">
                <p className="text-sm font-bold" style={{color:"#1C2340"}}>COGS / Case ($) — from assumptions</p>
                <p className="text-xs text-muted-foreground">Quarterly assumption × 8 units/case · Edit below</p>
              </div>
              <div className="overflow-x-auto">
                <table className="w-full text-xs min-w-max">
                  <thead>
                    <tr className="text-[10px] uppercase tracking-wide text-muted-foreground bg-muted/20 border-b border-border">
                      <th className="px-4 py-2 text-left sticky left-0 bg-muted/20">SKU</th>
                      {FR.map(r => <th key={r.mk} className="px-3 py-2 text-right">{r.ml}</th>)}
                    </tr>
                  </thead>
                  <tbody>
                    {dynamicProcSkus.map(sk => (
                      <tr key={sk} className="border-t border-border/60">
                        <td className="px-4 py-1.5 font-semibold sticky left-0 bg-card" style={{color:"#1C2340"}}>{sk}</td>
                        {FR.map(r => {
                          const cogsCase = lookupCogs(cogsAssumptions, sk, r.mk);
                          if (cogsCase <= 0) return <td key={r.mk} className="px-3 py-1.5 text-right font-mono text-muted-foreground">—</td>;
                          return <td key={r.mk} className="px-3 py-1.5 text-right font-mono" style={{color:"#1C2340"}}>${cogsCase.toFixed(2)}</td>;
                        })}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>

            {/* Editable COGS Assumptions by Quarter */}
            {(() => {
              const quarters = [...new Set(FORECAST_HORIZON_MONTHS.map(m => monthToQuarter(m.key)))].sort();
              const qLabels: Record<string,string> = {};
              for (const q of quarters) { const [y, qn] = q.split("-"); qLabels[q] = `${qn} ${y.slice(-2)}`; }
              return (
                <div className="rounded-2xl border border-border bg-card shadow-sm overflow-hidden">
                  <div className="px-5 py-3 border-b border-border bg-muted/30">
                    <p className="text-sm font-bold" style={{color:"#1C2340"}}>COGS Assumptions ($/unit)</p>
                    <p className="text-xs text-muted-foreground">Click any cell to edit · ×8 = $/case · Saved to Supabase</p>
                  </div>
                  <div className="overflow-x-auto">
                    <table className="w-full text-xs min-w-max">
                      <thead>
                        <tr className="text-[10px] uppercase tracking-wide text-muted-foreground bg-muted/20 border-b border-border">
                          <th className="px-4 py-2 text-left sticky left-0 bg-muted/20">SKU</th>
                          {quarters.map(q => <th key={q} className="px-3 py-2 text-right">{qLabels[q]}</th>)}
                        </tr>
                      </thead>
                      <tbody>
                        {[...SKUS].map(sk => (
                          <tr key={sk} className="border-t border-border/60">
                            <td className="px-4 py-1.5 font-semibold sticky left-0 bg-card" style={{color:"#1C2340"}}>{sk}</td>
                            {quarters.map(q => {
                              const row = cogsAssumptions.find(a => a.sku === sk && a.quarter === q);
                              const val = row?.cogs_per_unit ?? 0;
                              return (
                                <td key={q} className="px-1 py-0.5 text-right">
                                  <input
                                    type="number" step="0.01" min="0"
                                    className="w-16 text-right font-mono text-xs rounded border border-border bg-background px-1.5 py-1 focus:outline-none focus:ring-1 focus:ring-primary/30"
                                    value={val || ""}
                                    onChange={e => {
                                      const n = parseFloat(e.target.value);
                                      if (!isNaN(n) && n >= 0) saveCogsAssumption(sk, q, n);
                                    }}
                                    placeholder="—"
                                  />
                                </td>
                              );
                            })}
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </div>
              );
            })()}

            {/* FP Movements */}
            <div className="rounded-2xl border border-border bg-card shadow-sm overflow-hidden">
              <div className="px-5 py-3 border-b border-border bg-muted/30">
                <p className="text-sm font-bold" style={{color:"#1C2340"}}>FP Monthly Movements</p>
              </div>
              <div className="overflow-x-auto">
                <table className="w-full text-xs min-w-max">
                  <thead>
                    <tr className="text-[10px] uppercase tracking-wide text-muted-foreground bg-muted/20 border-b border-border">
                      <th className="px-4 py-2 text-left sticky left-0 bg-muted/20">SKU</th>
                      <th className="px-3 py-2 text-left">Flow</th>
                      {FR.map(r => <th key={r.mk} className="px-3 py-2 text-right">{r.ml}</th>)}
                    </tr>
                  </thead>
                  <tbody>
                    {dynamicProcSkus.map(sk => (
                      <React.Fragment key={sk}>
                        <tr className="border-t border-border/60">
                          <td className="px-4 py-1 font-semibold sticky left-0 bg-card" style={{color:"#1C2340"}} rowSpan={2}>{sk}</td>
                          <td className="px-3 py-1 text-emerald-600 font-semibold">+ Prod</td>
                          {FR.map(r => <td key={r.mk} className="px-3 py-1 text-right font-mono text-emerald-600">{(r.fpProduced[sk] ?? 0) > 0 ? `+${Math.round(r.fpProduced[sk]!).toLocaleString()}` : "—"}</td>)}
                        </tr>
                        <tr>
                          <td className="px-3 py-1 text-red-600 font-semibold">− Sold</td>
                          {FR.map(r => <td key={r.mk} className="px-3 py-1 text-right font-mono text-red-600">{(r.fpSold[sk] ?? 0) > 0 ? `−${Math.round(r.fpSold[sk]!).toLocaleString()}` : "—"}</td>)}
                        </tr>
                      </React.Fragment>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>

            {/* FP Lot detail */}
            <div className="rounded-2xl border border-border bg-card shadow-sm overflow-hidden">
              <div className="px-5 py-3 border-b border-border bg-muted/30">
                <p className="text-sm font-bold" style={{color:"#1C2340"}}>FP Lot Detail — End of Period ({last?.ml})</p>
              </div>
              <table className="w-full text-xs">
                <thead>
                  <tr className="text-[10px] uppercase tracking-wide text-muted-foreground bg-muted/20 border-b border-border">
                    <th className="px-4 py-2 text-left">SKU</th>
                    <th className="px-4 py-2 text-left">Lot</th>
                    <th className="px-4 py-2 text-right">Produced</th>
                    <th className="px-4 py-2 text-right">Remaining</th>
                    <th className="px-4 py-2 text-right">COGS/Case</th>
                    <th className="px-4 py-2 text-right">Value</th>
                  </tr>
                </thead>
                <tbody>
                  {dynamicProcSkus.map(sk => {
                    const lots = last?.fpLots[sk] ?? [];
                    if (lots.length === 0) return (
                      <tr key={sk} className="border-t border-border/60">
                        <td className="px-4 py-1.5 font-semibold" style={{color:"#1C2340"}}>{sk}</td>
                        <td colSpan={5} className="px-4 py-1.5 text-red-600">No stock remaining</td>
                      </tr>
                    );
                    return lots.map((l, i) => (
                      <tr key={`${sk}-${l.id}`} className="border-t border-border/60 hover:bg-muted/20">
                        <td className="px-4 py-1.5 font-semibold" style={{color:"#1C2340"}}>{i === 0 ? sk : ""}</td>
                        <td className="px-4 py-1.5"><span className="rounded px-2 py-0.5 text-[9px] font-semibold bg-purple-100 text-purple-700">{l.label}</span></td>
                        <td className="px-4 py-1.5 text-right font-mono">{Math.round(l.qty).toLocaleString()}</td>
                        <td className="px-4 py-1.5 text-right font-mono">{Math.round(l.remaining).toLocaleString()}</td>
                        <td className="px-4 py-1.5 text-right font-mono" style={{color:"#7C3AED"}}>${l.costPerUnit.toFixed(2)}</td>
                        <td className="px-4 py-1.5 text-right font-mono">${Math.round(l.remaining * l.costPerUnit).toLocaleString()}</td>
                      </tr>
                    ));
                  })}
                </tbody>
              </table>
            </div>
          </div>
        );
      })()}
    </div>
  );
}
// ─── Main Operations Page ─────────────────────────────────────────────────────
function OperationsPage() {
  const [tab, setTab] = useState<OpsTab>("stock");
  const contentRef = useRef<HTMLDivElement>(null);
  const [fpMovements, setFpMovements] = useState<FPRow[]>([]);
  const [ipMovements, setIpMovements] = useState<IPRow[]>([]);
  const [orders, setOrders] = useState<any[]>([]);
  const [baseline, setBaseline] = useState<BaselineRow[]>([]);
  const [lots, setLots] = useState<any[]>([]);
  const lotMap = useMemo(() => buildLotMap(lots), [lots]);
  const [loadingFP, setLoadingFP] = useState(true);
  const [loadingIP, setLoadingIP] = useState(true);

  async function loadFP() {
    const all: FPRow[] = [];
    let from = 0;
    const PAGE = 1000;
    while (true) {
      const { data } = await supabase.from("fp_movements").select("*").order("movement_date", { ascending: false }).range(from, from + PAGE - 1);
      if (!data || data.length === 0) break;
      all.push(...data);
      if (data.length < PAGE) break;
      from += PAGE;
    }
    setFpMovements(all);
    setLoadingFP(false);
  }
  async function loadIP() {
    const all: IPRow[] = [];
    let from = 0;
    const PAGE = 1000;
    while (true) {
      const { data } = await supabase.from("ip_movements").select("*").order("movement_date", { ascending: false }).range(from, from + PAGE - 1);
      if (!data || data.length === 0) break;
      all.push(...data);
      if (data.length < PAGE) break;
      from += PAGE;
    }
    setIpMovements(all);
    setLoadingIP(false);
  }
  async function loadOrders() {
    const { data } = await supabase.from("customer_orders").select("*");
    setOrders(data ?? []);
  }
  async function loadBaseline() {
    const { data } = await supabase
      .from("fp_stock_baseline")
      .select("*")
      .order("baseline_date", { ascending: false });
    setBaseline((data ?? []) as BaselineRow[]);
  }
  async function loadLots() {
    const { data } = await supabase
      .from("lot_master")
      .select("lot_number,sku,cogs_per_case,cogs_status,expiry_date");
    setLots(data ?? []);
  }

  useEffect(() => { loadFP(); loadIP(); loadOrders(); loadBaseline(); loadLots(); }, []);

  function reload() { loadFP(); loadIP(); loadOrders(); loadBaseline(); loadLots(); }

  const TABS: { id: OpsTab; label: string; emoji: string }[] = [
    { id: "stock",       label: "FP Stock",             emoji: "📊" },
    { id: "summary",     label: "FP Summary",           emoji: "📋" },
    { id: "lots",        label: "Lot Master",           emoji: "📦" },
    { id: "fp",          label: "FP Movements",         emoji: "📥" },
    { id: "ipsummary",   label: "I&P Summary",          emoji: "🧪" },
    { id: "ip",          label: "I&P Movements",        emoji: "🧴" },
    { id: "production",  label: "Production",           emoji: "🏭" },
    { id: "procurement", label: "Procurement Planning", emoji: "📅" },
  ];

  return (
    <div>
      <PageHeader
        title="Operations"
        subtitle="Inventory, production, and procurement planning"
      />

      <div className="flex items-end justify-between border-b border-border mb-6 gap-2">
        <div className="flex gap-1 overflow-x-auto pb-0">
        {TABS.map(t => (
          <button
            key={t.id}
            onClick={() => setTab(t.id)}
            className={`flex items-center gap-1.5 px-3 py-2.5 text-xs font-semibold whitespace-nowrap border-b-2 -mb-px transition-colors ${
              tab === t.id
                ? "border-primary text-primary"
                : "border-transparent text-muted-foreground hover:text-foreground"
            }`}
            style={tab === t.id ? { borderColor: "#A3224A", color: "#A3224A" } : {}}
          >
            <span>{t.emoji}</span>
            {t.label}
          </button>
        ))}
        </div>
        <div className="pb-1">
          <ExportButton
            filename={`BARIS_${(TABS.find(t => t.id === tab)?.label ?? "Operations").replace(/[^\w]+/g, "_")}`}
            targetRef={contentRef}
            excelAllData={tab === "fp" ? (() => [{
              name: "FP Movements (all)",
              rows: [
                ["Date", "Type", "SKU", "Cases", "Warehouse", "Lot", "MOC", "Concept", "Notes"],
                ...fpMovements.map((r: any) => [
                  r.movement_date, r.type, r.sku, Number(r.cases) || 0,
                  r.warehouse, r.lot_number ?? "", (r as any).moc ?? "", r.concept, r.notes ?? "",
                ]),
              ],
            }]) : undefined}
          />
        </div>
      </div>

      <div ref={contentRef}>
      {tab === "stock"       && <FPStockTab movements={fpMovements} orders={orders} loading={loadingFP} baseline={baseline} lotMap={lotMap} />}
      {tab === "summary"     && <FPSummaryTab />}
      {tab === "lots"        && <LotMasterTab />}
      {tab === "fp"          && <FPInputTab movements={fpMovements} loading={loadingFP} onAdded={reload} lotMap={lotMap} />}
      {tab === "ipsummary"   && <IPSummaryTab movements={ipMovements} />}
      {tab === "ip"          && <IPInputTab movements={ipMovements} loading={loadingIP} onAdded={reload} />}
      {tab === "production"  && <ProductionTab fpMovements={fpMovements} ipMovements={ipMovements} onAdded={reload} />}
      {tab === "procurement" && <ProcurementTab movements={fpMovements} orders={orders} baseline={baseline} ipMovements={ipMovements} onAdded={reload} />}
      </div>
    </div>
  );
}

export const Route = createFileRoute("/_authenticated/operations")({
  component: OperationsPage,
  head: () => ({ meta: [
    { title: "Operations · BARIS" },
    { name: "description", content: "Plan BARIS production, procurement, ingredients and finished product inventory." },
    { property: "og:title", content: "Operations · BARIS" },
    { property: "og:description", content: "Plan BARIS production, procurement, ingredients and finished product inventory." },
    { property: "og:type", content: "website" },
    { name: "twitter:card", content: "summary" },
  ] }),
});
