/**
 * BARIS Budget 2027 — unified entry point
 *
 * Assembles the base-data input for runModel() from the extracted constants,
 * runs the engine, and exposes typed results for Sales, Finance, and Operations.
 *
 * Usage:
 *   import { runBudget, BASE_INPUT } from "@/lib/budget-2027";
 *   const result = runBudget();            // with base assumptions
 *   const result = runBudget(overrides);   // with user tweaks
 */

// @ts-nocheck — engine is JS ported verbatim from the HTML model
import { runModel } from "./engine";
import { DEMAND_ROWS } from "./demand-rows";
import { PROMOS_2027 } from "./promos-2027";
import { PIPELINE_2027 } from "./pipeline-2027";
import { MATERIALS as MATERIALS_2027, MATERIAL_GROUPS, PURCHASE_ORDERS, MP_RULES } from "./materials-2027";
import {
  WEEKS_2027, SEASONALITY_CURVES,
  DIST_TERMS as DISTRIBUTOR_TERMS,
  ACC_TERMS as ACCOUNT_TERMS,
  OI_SCHEDULE,
  COGS_DATA,
  PRODUCTION_SCHEDULE,
  PRODUCE_FLAGS as PRODUCTION_ACTIVE,
  LOGISTICS as LOGISTICS_CONSTANTS,
  BROKER as BROKER_TERMS,
  GASTOS as OPEX_LINES,
  BS_ASSUMPTIONS as BALANCE_ASSUMPTIONS,
  OCT26_BALANCE as OCTOBER_BALANCE,
  NOVDEC_BRIDGE as NOVDEC_ESTIMATES,
  REAL_2026_CASH,
  CAPACITY, CAPACITY_MIN,
  WFMFL_DEFAULT as WFM_FLORIDA_DEFAULTS,
  WFM_CONTAGION,
  BOM_SKU_ORDER,
} from "./constants";

// ─── Assemble the full input that runModel() expects ─────────────────────────
export const BASE_INPUT = {
  rows: DEMAND_ROWS,
  wfm: WFM_CONTAGION,
  weeks: WEEKS_2027,
  curves: SEASONALITY_CURVES,
  dist: DISTRIBUTOR_TERMS,
  acc: ACCOUNT_TERMS,
  oi: OI_SCHEDULE,
  promos: PROMOS_2027,
  pipe: PIPELINE_2027,
  skus: [
    "Extra Dark Rasp", "Pistachio Rasp", "Hazelnut Rasp",
    "Milk Rasp", "Dark Rasp", "Matcha Rasp",
    "Caramel Straw", "Extra Dark Straw", "Vanilla Straw",
  ],
  code: {
    "Extra Dark Rasp": "ED", "Pistachio Rasp": "PW", "Hazelnut Rasp": "HM",
    "Milk Rasp": "WM", "Dark Rasp": "WD", "Matcha Rasp": "MT",
    "Caramel Straw": "CS", "Extra Dark Straw": "DS", "Vanilla Straw": "VS",
  },
  cogs: COGS_DATA,
  log: LOGISTICS_CONSTANTS,
  broker: BROKER_TERMS,
  gastos: OPEX_LINES,
  sched: PRODUCTION_SCHEDULE,
  produce: PRODUCTION_ACTIVE,
  bomSku: [...BOM_SKU_ORDER],
  mats: MATERIALS_2027,
  mp: MP_RULES,
  groups: MATERIAL_GROUPS,
  pos: PURCHASE_ORDERS,
  bs: BALANCE_ASSUMPTIONS,
  oct: OCTOBER_BALANCE,
  novdec: NOVDEC_ESTIMATES,
  real26: REAL_2026_CASH,
  scen: { sales: 0, cost: 0, opex: 0, gm: 0, gmMode: "pts" },
  cap: CAPACITY,
  capMin: CAPACITY_MIN,
  wfmfl: WFM_FLORIDA_DEFAULTS,
};

// ─── Deep-clone helper ───────────────────────────────────────────────────────
function deepClone<T>(obj: T): T {
  return JSON.parse(JSON.stringify(obj));
}

// ─── Run the budget model (with optional overrides) ──────────────────────────
export type BudgetOverrides = Partial<typeof BASE_INPUT>;

export function runBudget(overrides?: BudgetOverrides) {
  const input = deepClone(BASE_INPUT);
  if (overrides) {
    Object.assign(input, overrides);
  }
  return runModel(input);
}

// ─── Convenience: monthly P&L arrays ─────────────────────────────────────────
export function budgetPnL(result?: any) {
  const R = result ?? runBudget();
  const pl = R.pl;
  const sum = (a: number[]) => a.reduce((x: number, y: number) => x + y, 0);
  return {
    months: ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"],
    units: pl.units as number[],
    grossSales: pl.gross as number[],
    trade: pl.trade as number[],
    netSales: pl.ns as number[],
    cogs: pl.cogs as number[],
    logistics: pl.log as number[],
    grossProfit: pl.gp as number[],
    opex: pl.opex as number[],
    ebitda: pl.ebitda as number[],
    intIncome: pl.intInc as number[],
    intLoan: pl.intLoan as number[],
    netIncome: pl.ni as number[],
    // Totals
    totalGross: sum(pl.gross),
    totalNet: sum(pl.ns),
    totalCogs: sum(pl.cogs),
    totalGP: sum(pl.gp),
    totalEbitda: sum(pl.ebitda),
    totalNI: sum(pl.ni),
    gmPctNS: sum(pl.gp) / sum(pl.ns),
  };
}

// ─── Convenience: balance sheet & cash flow ──────────────────────────────────
export function budgetBS(result?: any) {
  const R = result ?? runBudget();
  return {
    cash: R.bs.cash as number[],
    ar: R.bs.ar as number[],
    fg: R.bs.fg as number[],
    rm: R.bs.rm as number[],
    cashMin: R.run.cashMin as number,
    cashMinMonth: R.run.cashMinM as number,
    cashDec27: R.bs.cash[11] as number,
    runway: R.run.months as number,
    cfo: R.bs.cfo as number[],
  };
}

// ─── Convenience: production summary ─────────────────────────────────────────
export function budgetProduction(result?: any) {
  const R = result ?? runBudget();
  return {
    productionCases: R.prodC as number[],
    salesCases: R.saleC as number[],
    stockCases: R.stkC as number[],
    avgStock: R.avgC as number[],
    fifo: R.fifo,
  };
}

// ─── Convenience: P&L by account ─────────────────────────────────────────────
export function budgetByAccount(result?: any) {
  const R = result ?? runBudget();
  return R.pacc as Record<string, {
    acc: string; dist: string; units: number; gross: number;
    trade: number; ns: number; cogs: number; log: number; contrib: number;
  }>;
}

// Re-export types and data for direct access
export { DEMAND_ROWS } from "./demand-rows";
export { PROMOS_2027 } from "./promos-2027";
export { PIPELINE_2027 } from "./pipeline-2027";
export * from "./constants";
