// ═══════════════════════════════════════════════════════════════════════════
// BARIS Master Budget 2027 — data layer
// Auto-generated from Master Budget 2027 HTML model (Dec 2026)
// ═══════════════════════════════════════════════════════════════════════════

export const SKU_CODES: Record<string, string> = {
  "Extra Dark Rasp": "ED",
  "Pistachio Rasp": "PW",
  "Hazelnut Rasp": "HM",
  "Milk Rasp": "WM",
  "Dark Rasp": "WD",
  "Matcha Rasp": "MT",
  "Caramel Straw": "CS",
  "Extra Dark Straw": "DS",
  "Vanilla Straw": "VS"
};

export const BUDGET_SKUS = ["Extra Dark Rasp", "Pistachio Rasp", "Hazelnut Rasp", "Milk Rasp", "Dark Rasp", "Matcha Rasp", "Caramel Straw", "Extra Dark Straw", "Vanilla Straw"] as const;
export type BudgetSku = typeof BUDGET_SKUS[number];

export const BOM_SKU_ORDER = ["XD", "PW", "HM", "WM", "WD", "MT", "DS", "VS", "CS"] as const;

export const WEEKS_2027 = [4.5, 4, 4.5, 4.25, 4.5, 4.25, 4.5, 4.5, 4.25, 4.5, 4.25, 4];

export const SEASONALITY_CURVES: Record<string, number[]> = {
  "General": [
    0.8,
    0.9,
    1,
    1,
    1.05,
    1.15,
    1.15,
    1.1,
    1.05,
    1,
    0.9,
    0.85
  ],
  "Sprouts": [
    0.73,
    0.88,
    0.94,
    1.04,
    1.07,
    1.18,
    1.27,
    1.18,
    1.07,
    0.98,
    0.9,
    0.75
  ],
  "BARIS original": [
    0.56,
    0.67,
    0.84,
    1.01,
    1.12,
    1.29,
    1.4,
    1.29,
    1.12,
    1.01,
    0.9,
    0.79
  ],
  "Plana": [
    1,
    1,
    1,
    1,
    1,
    1,
    1,
    1,
    1,
    1,
    1,
    1
  ]
};

export type DistTerms = {
  price: number; fwd: number; fee: number; allow: number;
  terms: number; ret: number; frt: number; lag: number;
};
export const DIST_TERMS: Record<string, DistTerms> = {
  "UNFI": {
    "price": 4.62,
    "fwd": 1,
    "fee": 0.015,
    "allow": 0.025,
    "terms": 0.02,
    "ret": 0.005,
    "frt": 2.39,
    "lag": 1
  },
  "KEHE": {
    "price": 4.62,
    "fwd": 1,
    "fee": 0.015,
    "allow": 0.02,
    "terms": 0.02,
    "ret": 0.005,
    "frt": 3.26,
    "lag": 1
  },
  "Rainforest": {
    "price": 4.8125,
    "fwd": 0,
    "fee": 0,
    "allow": 0.17,
    "terms": 0,
    "ret": 0.005,
    "frt": 1.14,
    "lag": 2
  }
};

export type AccTerms = {
  cost: number; edlp: number; rec: number; oi: boolean;
};
export const ACC_TERMS: Record<string, AccTerms> = {
  "Sprouts": {
    "cost": 4.9896,
    "edlp": 0.6372,
    "rec": 1.08,
    "oi": false
  },
  "WFM": {
    "cost": 4.9896,
    "edlp": 0.5,
    "rec": 1,
    "oi": false
  },
  "GoPuff": {
    "cost": 4.9896,
    "edlp": 0,
    "rec": 1,
    "oi": true
  },
  "RF Ind": {
    "cost": 5.29375,
    "edlp": 0,
    "rec": 1,
    "oi": false
  },
  "UNFI Ind": {
    "cost": 5.4054,
    "edlp": 0,
    "rec": 1,
    "oi": true
  },
  "KEHE Ind": {
    "cost": 5.4054,
    "edlp": 0,
    "rec": 1.08,
    "oi": true
  },
  "Kowalski": {
    "cost": 5.1744,
    "edlp": 0,
    "rec": 1,
    "oi": true
  },
  "Bristol Farms": {
    "cost": 5.082,
    "edlp": 0,
    "rec": 1,
    "oi": true
  },
  "Harmons": {
    "cost": 5.0358,
    "edlp": 0,
    "rec": 1,
    "oi": true
  },
  "Nugget": {
    "cost": 5.1282,
    "edlp": 0,
    "rec": 1,
    "oi": true
  },
  "Raleys": {
    "cost": 5.1282,
    "edlp": 0,
    "rec": 1,
    "oi": true
  },
  "Big Y": {
    "cost": 5.6826,
    "edlp": 0.909216,
    "rec": 1,
    "oi": true
  },
  "Plum": {
    "cost": 5.2206,
    "edlp": 0,
    "rec": 1,
    "oi": true
  },
  "NW Grocers": {
    "cost": 5.4054,
    "edlp": 0,
    "rec": 1.08,
    "oi": true
  },
  "Earth Fare": {
    "cost": 5.29375,
    "edlp": 0,
    "rec": 1,
    "oi": false
  },
  "NewSeasons": {
    "cost": 5.1282,
    "edlp": 0,
    "rec": 1,
    "oi": true
  },
  "MOC": {
    "cost": 5.1282,
    "edlp": 0,
    "rec": 1,
    "oi": true
  },
  "Busch's": {
    "cost": 5.4516,
    "edlp": 0,
    "rec": 1,
    "oi": true
  },
  "Fresh Direct": {
    "cost": 5.1975,
    "edlp": 0.35,
    "rec": 1,
    "oi": false
  },
  "MOMs": {
    "cost": 5.29375,
    "edlp": 0,
    "rec": 1,
    "oi": false
  },
  "Kings": {
    "cost": 5.29375,
    "edlp": 0,
    "rec": 1,
    "oi": false
  },
  "Balducci's": {
    "cost": 5.29375,
    "edlp": 0,
    "rec": 1,
    "oi": false
  },
  "D'Agostinos": {
    "cost": 5.313,
    "edlp": 0,
    "rec": 1.08,
    "oi": true
  },
  "Yokes": {
    "cost": 5.1744,
    "edlp": 0,
    "rec": 1,
    "oi": true
  },
  "Strack & Van Til": {
    "cost": 5.313,
    "edlp": 0,
    "rec": 1.08,
    "oi": true
  },
  "Good Eggs": {
    "cost": 5.313,
    "edlp": 0,
    "rec": 1.08,
    "oi": true
  },
  "Woodman's": {
    "cost": 5.313,
    "edlp": 0,
    "rec": 1,
    "oi": true
  },
  "WFM Florida": {
    "cost": 4.9896,
    "edlp": 0.5,
    "rec": 1,
    "oi": false
  }
};

export const WFM_CONTAGION = {"pct": 0.11, "from_": 5};

export const OI_SCHEDULE = {
  "unfi": [
    0,
    0,
    0,
    0,
    0,
    0.15,
    0,
    0,
    0,
    0,
    0,
    0
  ],
  "kehe": [
    0,
    0,
    0,
    0,
    0,
    0.2,
    0,
    0,
    0,
    0.2,
    0,
    0
  ],
  "adU": [
    1500,
    0,
    0,
    1500,
    0,
    5000,
    1500,
    0,
    0,
    1500,
    0,
    0
  ],
  "adK": [
    0,
    0,
    0,
    0,
    0,
    3500,
    0,
    0,
    0,
    3500,
    0,
    0
  ]
};

export type CogsSku = {
  cn: number; st19: number; val19: number; estsale: number;
};
export const COGS_DATA: Record<string, CogsSku> = {
  "Extra Dark Rasp": {
    "cn": 2.46424242424242,
    "st19": 7159,
    "val19": 136197,
    "estsale": 1930
  },
  "Pistachio Rasp": {
    "cn": 2.55424242424242,
    "st19": 9148,
    "val19": 197906,
    "estsale": 525
  },
  "Hazelnut Rasp": {
    "cn": 2.43324242424242,
    "st19": 6503,
    "val19": 138521,
    "estsale": 860
  },
  "Milk Rasp": {
    "cn": 2.30324242424242,
    "st19": 2493,
    "val19": 52254,
    "estsale": 700
  },
  "Dark Rasp": {
    "cn": 2.27624242424242,
    "st19": 2059,
    "val19": 37479,
    "estsale": 610
  },
  "Matcha Rasp": {
    "cn": 2.26024242424242,
    "st19": 2092,
    "val19": 43189,
    "estsale": 150
  },
  "Caramel Straw": {
    "cn": 2.47624242424242,
    "st19": 0,
    "val19": 0,
    "estsale": 0
  },
  "Extra Dark Straw": {
    "cn": 2.12724242424242,
    "st19": 0,
    "val19": 0,
    "estsale": 0
  },
  "Vanilla Straw": {
    "cn": 1.94924242424242,
    "st19": 0,
    "val19": 0,
    "estsale": 0
  }
};

export const PRODUCTION_SCHEDULE: Record<string, number[]> = {
  "Extra Dark Rasp": [
    8670,
    0,
    3060,
    0,
    4500,
    0,
    0,
    5000,
    0,
    5100,
    0,
    5100
  ],
  "Pistachio Rasp": [
    0,
    0,
    0,
    3315,
    0,
    3315,
    0,
    0,
    4590,
    0,
    0,
    0
  ],
  "Hazelnut Rasp": [
    0,
    5100,
    0,
    4590,
    0,
    0,
    4590,
    0,
    0,
    5250,
    0,
    0
  ],
  "Milk Rasp": [
    0,
    3570,
    0,
    0,
    0,
    0,
    0,
    0,
    2550,
    0,
    0,
    0
  ],
  "Dark Rasp": [
    0,
    3315,
    0,
    0,
    0,
    0,
    0,
    2550,
    0,
    0,
    0,
    0
  ],
  "Matcha Rasp": [
    0,
    0,
    0,
    0,
    0,
    0,
    2550,
    0,
    0,
    0,
    0,
    0
  ],
  "Caramel Straw": [
    6120,
    0,
    0,
    0,
    4590,
    0,
    4590,
    0,
    0,
    0,
    5100,
    0
  ],
  "Extra Dark Straw": [
    6120,
    0,
    3570,
    0,
    0,
    4500,
    0,
    0,
    0,
    0,
    3000,
    0
  ],
  "Vanilla Straw": [
    0,
    0,
    0,
    0,
    0,
    0,
    0,
    0,
    0,
    0,
    0,
    0
  ]
};

export const PRODUCE_FLAGS: Record<string, number> = {"Extra Dark Rasp": 1, "Pistachio Rasp": 1, "Hazelnut Rasp": 1, "Milk Rasp": 1, "Dark Rasp": 1, "Matcha Rasp": 0, "Caramel Straw": 1, "Extra Dark Straw": 1, "Vanilla Straw": 0};

export const LOGISTICS = {
  "stor": 0.101499423298731,
  "rec": 0.16156862745098,
  "fi_cost": 4000,
  "fi_cases": 6600
};

export const BROKER = {
  "min": 10000,
  "pct": 0.05
};

export type GastoLine = { g: string; l: string; v: number[] };
export const GASTOS: GastoLine[] = [
  {
    "g": "Selling",
    "l": "Slotting",
    "v": [
      0,
      0,
      57750,
      20250,
      21000,
      0,
      0,
      0,
      13500,
      0,
      900,
      0
    ]
  },
  {
    "g": "Marketing",
    "l": "Demos y merchandising",
    "v": [
      2750,
      2750,
      2750,
      22750,
      2750,
      17750,
      17750,
      2750,
      2750,
      2750,
      2750,
      2750
    ]
  },
  {
    "g": "Marketing",
    "l": "Digital, social y retail media",
    "v": [
      10000,
      10000,
      10000,
      26000,
      10000,
      26000,
      10000,
      10000,
      10000,
      10000,
      10000,
      10000
    ]
  },
  {
    "g": "Marketing",
    "l": "Eventos y ferias",
    "v": [
      5000,
      0,
      15000,
      0,
      8000,
      10000,
      0,
      0,
      5000,
      8000,
      0,
      0
    ]
  },
  {
    "g": "Marketing",
    "l": "Muestras de producto",
    "v": [
      2000,
      2000,
      2000,
      2000,
      2000,
      2000,
      2000,
      2000,
      2000,
      2000,
      2000,
      2000
    ]
  },
  {
    "g": "Equipo",
    "l": "Equipo (people cost)",
    "v": [
      25173.49,
      25173.49,
      30739.54,
      28239.54,
      28239.54,
      28239.54,
      28239.54,
      28239.54,
      33805.59,
      31305.59,
      31305.59,
      31305.59
    ]
  },
  {
    "g": "G&A",
    "l": "Cargos bancarios",
    "v": [
      200,
      200,
      200,
      200,
      200,
      200,
      200,
      200,
      200,
      200,
      200,
      200
    ]
  },
  {
    "g": "G&A",
    "l": "Suscripciones",
    "v": [
      1500,
      1500,
      1500,
      1500,
      1500,
      1500,
      1500,
      1500,
      1500,
      1500,
      1500,
      1500
    ]
  },
  {
    "g": "G&A",
    "l": "Oficina / facility",
    "v": [
      1000,
      1000,
      1000,
      1000,
      1000,
      1000,
      1000,
      1000,
      1000,
      1000,
      1000,
      1000
    ]
  },
  {
    "g": "G&A",
    "l": "Seguros",
    "v": [
      1000,
      1000,
      1000,
      6000,
      1000,
      1000,
      1000,
      5000,
      1000,
      1000,
      1000,
      1000
    ]
  },
  {
    "g": "G&A",
    "l": "Servicios profesionales",
    "v": [
      4166.67,
      4166.67,
      4166.67,
      4166.67,
      4166.67,
      4166.67,
      4166.67,
      4166.67,
      4166.67,
      4166.67,
      4166.67,
      4166.67
    ]
  },
  {
    "g": "G&A",
    "l": "Calidad e I+D",
    "v": [
      11000,
      0,
      1500,
      11000,
      0,
      0,
      11000,
      0,
      5000,
      11000,
      0,
      0
    ]
  },
  {
    "g": "G&A",
    "l": "Impuestos y licencias",
    "v": [
      0,
      2500,
      0,
      0,
      0,
      0,
      0,
      0,
      0,
      0,
      0,
      0
    ]
  },
  {
    "g": "G&A",
    "l": "Viajes",
    "v": [
      2000,
      10000,
      6000,
      6000,
      2000,
      10000,
      6000,
      6000,
      6000,
      6000,
      6000,
      6000
    ]
  }
];

export const BS_ASSUMPTIONS = {
  "dso": {
    "KEHE": 15,
    "UNFI": 25,
    "Rainforest": 45
  },
  "toll": 0.65,
  "tolldays": 30,
  "wc": 0.24,
  "ir": 0.04,
  "inv": 0.8,
  "eq": [
    500000,
    0,
    0,
    2000000,
    0,
    0,
    0,
    0,
    0,
    0,
    0,
    0,
    0
  ],
  "lt": [
    0,
    500000,
    0,
    0,
    0,
    0,
    0,
    0,
    0,
    0,
    0,
    0,
    0
  ],
  "lr": [
    0,
    0,
    0,
    500000,
    0,
    0,
    0,
    0,
    0,
    0,
    0,
    0,
    0
  ]
};

export const OCT26_BALANCE = {
  "cash": 210073.39,
  "ar": 173108.92,
  "fg": 23765.84,
  "rm": 776321.93,
  "oca": 12961.14,
  "fa": 6264.93,
  "oa": 996.75,
  "cc": 9343.34,
  "acc": 10340,
  "cap": 3457565,
  "oeq": -1723.92,
  "re": -2272031.52
};

export const NOVDEC_BRIDGE = {
  "gross": [
    100000,
    130000
  ],
  "trade": 0.1946,
  "cogs": 0.6039,
  "log": 0.099,
  "opex": [
    60000,
    60000
  ],
  "sepoct": [
    156419.34,
    113652
  ]
};

export const REAL_2026_CASH = [650000, 950000, 770000, 830000, 730000, 650000, 500000, 280000, 240000, 210073];

export const DEFAULT_SCENARIO = {
  "sales": 0,
  "cost": 0,
  "opex": 0,
  "gm": 0,
  "gmMode": "pts"
};

export const CAPACITY = ["", "", 4000, "", 16000, 16000, 16000, 16000, 16000, 16000, 16000, 16000];
export const CAPACITY_MIN = ["", "", "", "", 8000, 8000, 8000, 8000, 8000, 8000, 8000, 8000];

export const WFMFL_DEFAULT = {
  "on": false,
  "stores": 30,
  "start": 5,
  "velf": 0.5
};
