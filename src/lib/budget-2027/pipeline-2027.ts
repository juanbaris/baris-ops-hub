// ═══════════════════════════════════════════════════════════════════════════
// Pipeline fill events 2027: 29 entries
// ═══════════════════════════════════════════════════════════════════════════

export type PipelineEvent = {
  acc: string;
  sku: string;
  m: number;
  ns: number;
  ups: number;
  wk: number;
  vel: number;
  note: string;
  bvel?: number;
  tog?: string;
};

export const PIPELINE_2027: PipelineEvent[] = [
  {
    "acc": "Sprouts",
    "sku": "Caramel Straw",
    "m": 2,
    "ns": 500,
    "ups": 8,
    "wk": 3,
    "vel": 2.83,
    "note": "Orden de stock fin ene/ppio feb"
  },
  {
    "acc": "Sprouts",
    "sku": "Extra Dark Straw",
    "m": 2,
    "ns": 500,
    "ups": 8,
    "wk": 3,
    "vel": 2.83,
    "note": "Orden de stock fin ene/ppio feb"
  },
  {
    "acc": "WFM",
    "sku": "Extra Dark Rasp",
    "m": 4,
    "ns": 60,
    "ups": 8,
    "wk": 3,
    "vel": 6.5,
    "note": "Juan 24-nov: 60 \u2192 120 tiendas desde mayo (compra UNFI en abril)"
  },
  {
    "acc": "WFM",
    "sku": "Hazelnut Rasp",
    "m": 4,
    "ns": 60,
    "ups": 8,
    "wk": 3,
    "vel": 6.34,
    "note": "Juan 24-nov: 60 \u2192 120 tiendas desde mayo (compra UNFI en abril)"
  },
  {
    "acc": "WFM",
    "sku": "Caramel Straw",
    "m": 4,
    "ns": 120,
    "ups": 8,
    "wk": 3,
    "vel": 4,
    "note": "Entran en mayo en 120 tiendas (compra UNFI en abril)"
  },
  {
    "acc": "WFM",
    "sku": "Extra Dark Straw",
    "m": 4,
    "ns": 120,
    "ups": 8,
    "wk": 3,
    "vel": 4,
    "note": "Entran en mayo en 120 tiendas (compra UNFI en abril)"
  },
  {
    "acc": "RF Ind",
    "sku": "Caramel Straw",
    "m": 3,
    "ns": 294,
    "ups": 0,
    "wk": 4,
    "vel": 0.581,
    "note": "Stock en dep\u00f3sito RF"
  },
  {
    "acc": "RF Ind",
    "sku": "Extra Dark Straw",
    "m": 3,
    "ns": 294,
    "ups": 0,
    "wk": 4,
    "vel": 0.581,
    "note": "Juan 24-nov: reemplaza Vanilla; stock en dep\u00f3sito RF"
  },
  {
    "acc": "Raleys",
    "sku": "Extra Dark Rasp",
    "m": 3,
    "ns": 100,
    "ups": 8,
    "wk": 3,
    "vel": 1.439,
    "note": "Cuenta nueva"
  },
  {
    "acc": "Raleys",
    "sku": "Hazelnut Rasp",
    "m": 3,
    "ns": 100,
    "ups": 8,
    "wk": 3,
    "vel": 0.912,
    "note": "Cuenta nueva"
  },
  {
    "acc": "Raleys",
    "sku": "Pistachio Rasp",
    "m": 3,
    "ns": 100,
    "ups": 8,
    "wk": 3,
    "vel": 0.912,
    "note": "Cuenta nueva"
  },
  {
    "acc": "NewSeasons",
    "sku": "Extra Dark Rasp",
    "m": 1,
    "ns": 20,
    "ups": 8,
    "wk": 3,
    "vel": 1.439,
    "note": "Cuenta nueva"
  },
  {
    "acc": "NewSeasons",
    "sku": "Hazelnut Rasp",
    "m": 1,
    "ns": 20,
    "ups": 8,
    "wk": 3,
    "vel": 0.912,
    "note": "Cuenta nueva"
  },
  {
    "acc": "NewSeasons",
    "sku": "Pistachio Rasp",
    "m": 1,
    "ns": 20,
    "ups": 8,
    "wk": 3,
    "vel": 0.912,
    "note": "Cuenta nueva"
  },
  {
    "acc": "D'Agostinos",
    "sku": "Extra Dark Rasp",
    "m": 1,
    "ns": 20,
    "ups": 8,
    "wk": 3,
    "vel": 1.047,
    "note": "Cuenta nueva"
  },
  {
    "acc": "D'Agostinos",
    "sku": "Hazelnut Rasp",
    "m": 1,
    "ns": 20,
    "ups": 8,
    "wk": 3,
    "vel": 1.416,
    "note": "Cuenta nueva"
  },
  {
    "acc": "D'Agostinos",
    "sku": "Pistachio Rasp",
    "m": 1,
    "ns": 20,
    "ups": 8,
    "wk": 3,
    "vel": 0.801,
    "note": "Cuenta nueva"
  },
  {
    "acc": "Strack & Van Til",
    "sku": "Extra Dark Rasp",
    "m": 1,
    "ns": 17,
    "ups": 8,
    "wk": 3,
    "vel": 1.501,
    "note": "Cuenta nueva (Strack: +17 sobre las 6 actuales)"
  },
  {
    "acc": "Strack & Van Til",
    "sku": "Milk Rasp",
    "m": 1,
    "ns": 17,
    "ups": 8,
    "wk": 3,
    "vel": 0.95,
    "note": "Cuenta nueva (Strack: +17 sobre las 6 actuales)"
  },
  {
    "acc": "Strack & Van Til",
    "sku": "Dark Rasp",
    "m": 1,
    "ns": 17,
    "ups": 8,
    "wk": 3,
    "vel": 0.95,
    "note": "Cuenta nueva (Strack: +17 sobre las 6 actuales)"
  },
  {
    "acc": "Yokes",
    "sku": "Hazelnut Rasp",
    "m": 1,
    "ns": 14,
    "ups": 8,
    "wk": 3,
    "vel": 0.144,
    "note": "SKU nuevo en Yokes (Green Spoon 15-oct-26): 14 tiendas"
  },
  {
    "acc": "Yokes",
    "sku": "Pistachio Rasp",
    "m": 1,
    "ns": 14,
    "ups": 8,
    "wk": 3,
    "vel": 0.144,
    "note": "SKU nuevo en Yokes (Green Spoon 15-oct-26): 14 tiendas"
  },
  {
    "acc": "Woodman's",
    "sku": "Extra Dark Rasp",
    "m": 2,
    "ns": 20,
    "ups": 8,
    "wk": 3,
    "vel": 1.439,
    "note": "Cuenta nueva Woodman's: KeHE compra en feb"
  },
  {
    "acc": "Woodman's",
    "sku": "Milk Rasp",
    "m": 2,
    "ns": 20,
    "ups": 8,
    "wk": 3,
    "vel": 0.912,
    "note": "Cuenta nueva Woodman's: KeHE compra en feb"
  },
  {
    "acc": "Woodman's",
    "sku": "Pistachio Rasp",
    "m": 2,
    "ns": 20,
    "ups": 8,
    "wk": 3,
    "vel": 0.912,
    "note": "Cuenta nueva Woodman's: KeHE compra en feb"
  },
  {
    "acc": "WFM Florida",
    "sku": "Extra Dark Rasp",
    "m": 4,
    "ns": 0,
    "ups": 8,
    "wk": 3,
    "vel": 3.25,
    "bvel": 6.5,
    "tog": "wfmfl",
    "note": "WFM Florida: llenado de g\u00f3ndola + 3 semanas DC el mes anterior al arranque"
  },
  {
    "acc": "WFM Florida",
    "sku": "Hazelnut Rasp",
    "m": 4,
    "ns": 0,
    "ups": 8,
    "wk": 3,
    "vel": 3.17,
    "bvel": 6.34,
    "tog": "wfmfl",
    "note": "WFM Florida: llenado de g\u00f3ndola + 3 semanas DC el mes anterior al arranque"
  },
  {
    "acc": "WFM Florida",
    "sku": "Caramel Straw",
    "m": 4,
    "ns": 0,
    "ups": 8,
    "wk": 3,
    "vel": 2.0,
    "bvel": 4,
    "tog": "wfmfl",
    "note": "WFM Florida: llenado de g\u00f3ndola + 3 semanas DC el mes anterior al arranque"
  },
  {
    "acc": "WFM Florida",
    "sku": "Extra Dark Straw",
    "m": 4,
    "ns": 0,
    "ups": 8,
    "wk": 3,
    "vel": 2.0,
    "bvel": 4,
    "tog": "wfmfl",
    "note": "WFM Florida: llenado de g\u00f3ndola + 3 semanas DC el mes anterior al arranque"
  }
];
