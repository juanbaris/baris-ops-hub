/**
 * BARIS Budget 2027 — Operations Data
 * Extracted from Master Budget 2027 HTML model (base-data JSON)
 * Ready to drop into operations.tsx
 */

// ─── Production Schedule 2027 (cases per month, Jan–Dec) ───
export const BUDGET_2027_SCHEDULE: Record<string, number[]> = {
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

// Production capacity (max cases per month)
export const BUDGET_2027_CAPACITY: (number | null)[] = [
  null, null, 4000, null, 16000, 16000, 16000, 16000, 16000, 16000, 16000, 16000
];
export const BUDGET_2027_MIN_RUN: (number | null)[] = [
  null, null, null, null, 8000, 8000, 8000, 8000, 8000, 8000, 8000, 8000
];

// ─── COGS per unit (new production, $/cup) ───
export const BUDGET_2027_COGS_PER_UNIT: Record<string, number> = {
  XD: 2.46424242424242,
  PW: 2.55424242424242,
  HM: 2.43324242424242,
  WM: 2.30324242424242,
  WD: 2.27624242424242,
  Matcha: 2.26024242424242,
  CS: 2.47624242424242,
  DS: 2.12724242424242,
  VS: 1.94924242424242,
};

// ─── Starting stock (cases) as of ~Jan 1 2027 ───
// Computed as: st19 (cases at Nov 19) - estsale (estimated Nov 19 → Dec 31)
export const BUDGET_2027_STARTING_STOCK: Record<string, { cases: number; valuePer: number; newCostPer: number }> = {
  XD:     { cases: 7159 - 1930,  valuePer: 136197 / (7159*8), newCostPer: 2.464 },  // ~5229 cases
  PW:     { cases: 9148 - 525,   valuePer: 197906 / (9148*8), newCostPer: 2.554 },  // ~8623
  HM:     { cases: 6503 - 860,   valuePer: 138521 / (6503*8), newCostPer: 2.433 },  // ~5643
  WM:     { cases: 2493 - 700,   valuePer: 52254 / (2493*8),  newCostPer: 2.303 },  // ~1793
  WD:     { cases: 2059 - 610,   valuePer: 37479 / (2059*8),  newCostPer: 2.276 },  // ~1449
  Matcha: { cases: 2092 - 150,   valuePer: 43189 / (2092*8),  newCostPer: 2.260 },  // ~1942 (but produce=0)
  CS:     { cases: 0,            valuePer: 0,                  newCostPer: 2.476 },
  DS:     { cases: 0,            valuePer: 0,                  newCostPer: 2.127 },
  VS:     { cases: 0,            valuePer: 0,                  newCostPer: 1.949 },
};

// ─── Updated BOM (qty per case of 8 cups, before scrap/overfill) ───
// bomSku order in budget: XD, PW, HM, WM, WD, MT, DS, VS, CS
export const BUDGET_2027_BOM: Record<string, Record<string, number>> = {
  XD: {
    "IQF Raspberries": 1.159,
    "Choc Extra Dark (Revere 70%)": 1.417,
  },
  PW: {
    "IQF Raspberries": 0.85,
    "Choc White (Corinthian)": 1.472,
    "Cocoa Butter": 0.043,
    "Pistachio Paste": 0.206,
    "Spirulina": 0.001,
    "Sea Salt": 0.001,
    "Soy Lecithin": 0.002,
  },
  HM: {
    "IQF Raspberries": 0.85,
    "Choc Milk (Valcour)": 0.85,
    "Choc White (Corinthian)": 0.602,
    "Cocoa Butter": 0.012,
    "Hazelnut Butter": 0.257,
    "Sea Salt": 0.002,
    "Soy Lecithin": 0.001,
  },
  WM: {
    "IQF Raspberries": 0.773,
    "Choc Milk (Valcour)": 0.773,
    "Choc White (Corinthian)": 0.998,
    "Cocoa Butter": 0.030,
    "Soy Lecithin": 0.001,
  },
  WD: {
    "IQF Raspberries": 0.773,
    "Choc Dark (Duluth)": 0.773,
    "Choc White (Corinthian)": 0.999,
    "Cocoa Butter": 0.030,
    "Soy Lecithin": 0.001,
  },
  Matcha: {
    "IQF Raspberries": 1.159,
    "Choc White (Corinthian)": 1.363,
    "Cocoa Butter": 0.025,
    "Matcha Powder": 0.022,
    "Sea Salt": 0.003,
    "Soy Lecithin": 0.002,
  },
  DS: {  // Extra Dark Straw
    "Strawberry": 1.25,
    "Choc Extra Dark (Revere 70%)": 1.32,
  },
  VS: {  // Vanilla Straw
    "Strawberry": 1.25,
    "Choc White (Corinthian)": 1.31,
    "Vanilla": 0.01,
  },
  CS: {  // Caramel Straw
    "Strawberry": 1.25,
    "Caramel coating": 1.13,
    "Coconut Oil": 0.19,
  },
};

// ─── Updated Material Prices ($/unit as listed in budget) ───
export const BUDGET_2027_RAW_PRICES: Record<string, number> = {
  "IQF Raspberries": 2.89,
  "Choc Extra Dark (Revere 70%)": 4.40,
  "Choc Dark (Duluth)": 3.544,
  "Choc Milk (Valcour)": 3.70,
  "Choc White (Corinthian)": 3.40,  // Corinthian / Accent
  "Cocoa Butter": 6.59,
  "Hazelnut Butter": 6.527,
  "Pistachio Paste": 14.34,
  "Matcha Powder": 19.50,
  "Spirulina": 11.88,
  "Sea Salt": 8.45,
  "Soy Lecithin": 3.10,
  "Strawberry": 1.50,
  "Caramel coating": 6.381,
  "Vanilla": 54.668,
  "Coconut Oil": 2.00,
};

// Scrap % per material (budget mats[].scrap)
export const BUDGET_2027_SCRAP: Record<string, number> = {
  "IQF Raspberries": 20,
  "Choc Extra Dark (Revere 70%)": 10,
  "Choc Dark (Duluth)": 10,
  "Choc Milk (Valcour)": 10,
  "Choc White (Corinthian)": 10,
  "Cocoa Butter": 10,
  "Hazelnut Butter": 30,
  "Pistachio Paste": 30,
  "Matcha Powder": 10,
  "Spirulina": 10,
  "Sea Salt": 10,
  "Soy Lecithin": 10,
  "Strawberry": 20,
  "Caramel coating": 10,
  "Vanilla": 10,
  "Coconut Oil": 10,
};

// Overfill % per material (budget mats[].over)
export const BUDGET_2027_OVERFILL: Record<string, number> = {
  "IQF Raspberries": 5,
  "Choc Extra Dark (Revere 70%)": 5,
  "Choc Dark (Duluth)": 5,
  "Choc Milk (Valcour)": 5,
  "Choc White (Corinthian)": 0,  // White choc has 0 overfill
  "Cocoa Butter": 5,
  "Hazelnut Butter": 5,
  "Pistachio Paste": 5,
  "Matcha Powder": 5,
  "Spirulina": 5,
  "Sea Salt": 5,
  "Soy Lecithin": 5,
  "Strawberry": 5,
  "Caramel coating": 5,
  "Vanilla": 5,
  "Coconut Oil": 5,
};

// MOQ per material (budget mats[].moq)
export const BUDGET_2027_MOQ: Record<string, number> = {
  "IQF Raspberries": 36000,
  "Choc Extra Dark (Revere 70%)": 2000,
  "Choc Dark (Duluth)": 2000,
  "Choc Milk (Valcour)": 2000,
  "Choc White (Corinthian)": 2000,
  "Cocoa Butter": 2200,
  "Hazelnut Butter": 1584,
  "Pistachio Paste": 1440,
  "Strawberry": 40000,
  "Caramel coating": 2000,
  "Coconut Oil": 2200,
};

// Pack sizes (budget mats[].pack) — when > 0, orders must be multiples
export const BUDGET_2027_PACK_SIZE: Record<string, number> = {
  "Choc Extra Dark (Revere 70%)": 2000,
  "Choc Dark (Duluth)": 2000,
  "Choc Milk (Valcour)": 2000,
  "Choc White (Corinthian)": 2000,
  "Sealers (Momar)": 120000,
  "Master Cases (8u)": 20000,
};

// Starting inventory (budget mats[].stk, mats[].val — as of model start ~Dec 2026)
export const BUDGET_2027_STARTING_IP: Record<string, { qty: number; value: number }> = {
  "IQF Raspberries":              { qty: 16622,  value: 50153 },
  "Choc Extra Dark (Revere 70%)": { qty: 0,      value: 0 },
  "Choc Dark (Duluth)":           { qty: 176,    value: 519 },
  "Choc Milk (Valcour)":          { qty: 4000,   value: 12379 },
  "Choc White (Corinthian)":      { qty: 4000,   value: 13584 },
  "Cocoa Butter":                 { qty: 110,    value: 715 },
  "Hazelnut Butter":              { qty: 484,    value: 3419 },
  "Pistachio Paste":              { qty: 0,      value: 0 },
  "Matcha Powder":                { qty: 132,    value: 2582 },
  "Spirulina":                    { qty: 22,     value: 259 },
  "Sea Salt":                     { qty: 136,    value: 488 },
  "Soy Lecithin":                 { qty: 0,      value: 0 },
  "Strawberry":                   { qty: 0,      value: 0 },
  "Caramel coating":              { qty: 0,      value: 0 },
  "Vanilla":                      { qty: 0,      value: 0 },
  "Coconut Oil":                  { qty: 0,      value: 0 },
};

// Cup/Lid starting stock (units)
export const BUDGET_2027_STARTING_PACKAGING: Record<string, { qty: number; value: number }> = {
  "Cup - Extra Dark":         { qty: 34000,  value: 2961 },
  "Cup - Pistachio & White":  { qty: 64000,  value: 5448 },
  "Cup - Hazelnut & Milk":    { qty: 40500,  value: 3641 },
  "Cup - White & Milk":       { qty: 2080,   value: 182 },
  "Cup - White & Dark":       { qty: 10850,  value: 945 },
  "Cup - Matcha & White":     { qty: 67000,  value: 5836 },
  "Cup - Dark Straw":         { qty: 0,      value: 0 },
  "Cup - Strawberry Vanilla": { qty: 0,      value: 0 },
  "Cup - Strawberry Caramel": { qty: 0,      value: 0 },
  "Lid - Extra Dark":         { qty: 33600,  value: 2995 },
  "Lid - Pistachio & White":  { qty: 71702,  value: 6262 },
  "Lid - Hazelnut & Milk":    { qty: 64696,  value: 5830 },
  "Lid - White & Milk":       { qty: 12150,  value: 1082 },
  "Lid - White & Dark":       { qty: 19250,  value: 1715 },
  "Lid - Matcha & White":     { qty: 61600,  value: 5489 },
  "Lid - Dark Straw":         { qty: 0,      value: 0 },
  "Lid - Strawberry Vanilla": { qty: 0,      value: 0 },
  "Lid - Strawberry Caramel": { qty: 0,      value: 0 },
  "Sealers (Momar)":          { qty: 150000, value: 3434 },
  "Master Cases (8u)":        { qty: 5792,   value: 2538 },
};

// Packaging prices (budget mats[].price for cups/lids)
export const BUDGET_2027_PACKAGING_PRICES: Record<string, number> = {
  "Cup": 0.12,       // all cups
  "Lid": 0.11,       // all lids (budget says 0.11)
  "Sealers (Momar)": 0.022,
  "Master Cases (8u)": 0.56,
};

// ─── Tolling & Logistics ───
export const BUDGET_2027_TOLLING_PER_UNIT = 0.65;  // $/unit (Heinlein)
export const BUDGET_2027_TOLLING_PER_CASE = 0.65 * 8;  // $5.20/case

export const BUDGET_2027_LOGISTICS = {
  storage_per_case_month: 0.101499423298731,
  receiving_per_case: 0.16156862745098,
  freight_in_cost: 4000,     // $/truck
  freight_in_cases: 6600,    // cases/truck
  freight_in_per_case: 4000 / 6600,  // $0.606/case
};

// ─── Purchase Orders (from budget `pos` array) ───
// ma = month of arrival (0=Dec-26, 1=Jan-27, ..., 12=Dec-27; -1=Nov-26)
// mp = month of payment (same encoding)
export type BudgetPO = {
  material: string;
  qty: number;
  cost: number;
  arrivalMonth: number;   // 0=Dec-26, 1=Jan-27
  paymentMonth: number;
  on: boolean;
  note: string;
};

export const BUDGET_2027_POS: BudgetPO[] = [
  // ── Dec 2026 arrivals (ma=0) ──
  { material: "Choc White (Corinthian)", qty: 29590, cost: 88188.9, arrivalMonth: 0, paymentMonth: 0, on: true, note: "PO 1745 · Blommer · Programado · 21-Dec" },
  { material: "Choc Extra Dark (Revere 70%)", qty: 20000, cost: 66400, arrivalMonth: 0, paymentMonth: 0, on: true, note: "PO 1744 · Blommer · Programado · 18-Dec" },
  { material: "Choc Milk (Valcour)", qty: 10000, cost: 30100, arrivalMonth: 0, paymentMonth: 0, on: true, note: "PO 1744 · Blommer · Programado · 18-Dec" },
  { material: "Caramel coating", qty: 11023, cost: 70337.763, arrivalMonth: 0, paymentMonth: 1, on: true, note: "PO 9618 · Barry Callebaut · Programado · 17-Dec" },
  { material: "Cocoa Butter", qty: 2200, cost: 13398, arrivalMonth: 0, paymentMonth: 0, on: true, note: "PO 9604 · AIFI · Recibido · 02-Dec" },
  { material: "Hazelnut Butter", qty: 3168, cost: 20677.6, arrivalMonth: 0, paymentMonth: 1, on: true, note: "PO 9609 · Bedemco" },
  { material: "Coconut Oil", qty: 4400, cost: 8800, arrivalMonth: 0, paymentMonth: 1, on: true, note: "PO 9622 · AIFI · Programado · 28-Dec" },
  { material: "Vanilla", qty: 88, cost: 4810.81, arrivalMonth: 0, paymentMonth: 0, on: true, note: "PO 9620 · ADM / Rodelle · Programado · 21-Dec" },
  { material: "IQF Raspberries", qty: 36000, cost: 96840, arrivalMonth: 0, paymentMonth: 1, on: true, note: "PO 9613 · BB 18 Trading (Barzilay)" },
  { material: "Strawberry", qty: 39600, cost: 54604, arrivalMonth: 0, paymentMonth: 1, on: true, note: "PO 9624 · SP Sourcing (VBP) · Programado · 29-Dec" },
  { material: "Sealers (Momar)", qty: 405000, cost: 8741, arrivalMonth: 0, paymentMonth: 0, on: true, note: "PO 9612 · Momar" },
  { material: "Master Cases (8u)", qty: 30000, cost: 16800, arrivalMonth: 0, paymentMonth: 0, on: true, note: "PO 9617 · Maya Packaging" },

  // ── Jan 2027 arrivals (ma=1) ──
  { material: "Choc White (Corinthian)", qty: 12000, cost: 36820, arrivalMonth: 1, paymentMonth: 1, on: true, note: "PO 9607 · Barry Callebaut · Programado · 12-Jan" },
  { material: "Choc Dark (Duluth)", qty: 4000, cost: 14175, arrivalMonth: 1, paymentMonth: 2, on: true, note: "PO 9610 · Blommer · Programado · 11-Jan" },
  { material: "Choc Extra Dark (Revere 70%)", qty: 10000, cost: 42937.5, arrivalMonth: 1, paymentMonth: 2, on: true, note: "PO 9610 · Blommer · Programado · 11-Jan" },
  { material: "Choc Milk (Valcour)", qty: 2000, cost: 6007.5, arrivalMonth: 1, paymentMonth: 2, on: true, note: "PO 9610 · Blommer · Programado · 11-Jan" },
  { material: "Pistachio Paste", qty: 2880, cost: 41300, arrivalMonth: 1, paymentMonth: 2, on: true, note: "PO 9603 · Fiddyment Farms · Programado · 11-Jan" },

  // ── Feb 2027 (ma=2) — Fruit bulk buy ──
  { material: "IQF Raspberries", qty: 80000, cost: 231200, arrivalMonth: 2, paymentMonth: 3, on: true, note: "Compra feb-27 (toda la fruta 2027 se compra ene–feb) · precio lista" },
  { material: "Strawberry", qty: 48000, cost: 72000, arrivalMonth: 2, paymentMonth: 3, on: true, note: "Compra feb-27 (toda la fruta 2027 se compra ene–feb) · precio lista" },

  // Note: Cups and Lids POs omitted for brevity — they are numerous small orders
  // from Interpress. Can be loaded from the full budget model if needed.
];

// ─── Logistics: freight out per distributor ($/case) ───
export const BUDGET_2027_FREIGHT_OUT: Record<string, number> = {
  UNFI: 2.39,
  KEHE: 3.26,
  Rainforest: 1.14,
};

// ─── Purchase groups (chocolate must be bought together) ───
export const BUDGET_2027_PURCHASE_GROUPS = [
  { name: "Chocolate Blommer", min: 8000, horizonMonths: 2, topUpMaterial: "Choc Extra Dark (Revere 70%)" },
  { name: "Corinthian", min: 8000, horizonMonths: 2, topUpMaterial: "Choc White (Corinthian)" },
  { name: "Cups & lids", min: 0, horizonMonths: 5, topUpMaterial: "" },
];

// Material → group mapping
export const BUDGET_2027_MAT_GROUP: Record<string, string> = {
  "Choc Extra Dark (Revere 70%)": "Chocolate Blommer",
  "Choc Dark (Duluth)": "Chocolate Blommer",
  "Choc Milk (Valcour)": "Chocolate Blommer",
  "Choc White (Corinthian)": "Corinthian",
};
