// Master data for a fresh database. Rates come from docs/spec.md §5.1 (open question 1).
export const RATES_EFFECTIVE_FROM = '2026-06-01';

export const OPERATIONS = [
  { code: 'hovership', name: 'Hovership', driverSource: 'report_code', weeklySettlementKind: 'invoice', payCycle: 'biweekly', cycleAnchor: '2026-06-07', paymentTermsDays: 21 },
  { code: 'tforce', name: 'T-Force', driverSource: 'daily_list', weeklySettlementKind: 'weekly_statement', payCycle: 'weekly', cycleAnchor: '2026-06-14', paymentTermsDays: 30 },
] as const;

type Unit = 'package' | 'stop' | 'piece' | 'job';
export const SERVICE_TYPES: {
  operation: 'hovership' | 'tforce'; code: string; name: string; nameEs: string; unit: Unit;
  fromReport: boolean; requiresOrderNumber?: boolean; requiresNote?: boolean;
}[] = [
  { operation: 'hovership', code: 'hovership_packages', nameEs: 'Paquetes Hovership', name: 'Hovership packages', unit: 'package', fromReport: true },
  { operation: 'hovership', code: 'stat', nameEs: 'Parada stat', name: 'Stat stop', unit: 'stop', fromReport: true },
  { operation: 'hovership', code: 'pharma_pickup', nameEs: 'Recogida de farmacia', name: 'Pharma pickup', unit: 'job', fromReport: false },
  { operation: 'hovership', code: 'other', nameEs: 'Otro', name: 'Other', unit: 'job', fromReport: false, requiresNote: true },
  { operation: 'tforce', code: 'ecommerce', nameEs: 'E-commerce', name: 'E-commerce', unit: 'piece', fromReport: true },
  { operation: 'tforce', code: 'pickup', nameEs: 'Pickup', name: 'Pickup', unit: 'job', fromReport: false },
  { operation: 'tforce', code: 'grainger', nameEs: 'Grainger', name: 'Grainger', unit: 'job', fromReport: false },
  { operation: 'tforce', code: 'recovery_route', nameEs: 'Ruta de recuperación', name: 'Recovery route', unit: 'job', fromReport: false, requiresOrderNumber: true },
  { operation: 'tforce', code: 'other', nameEs: 'Otro', name: 'Other', unit: 'job', fromReport: false, requiresNote: true },
];

/** Levels of a service (premise 2). Hovership's report has Tier 1 to Tier 4. */
export const SERVICE_TIERS: Record<string, { code: string; name: string }[]> = {
  hovership_packages: [{ code: 'T1', name: 'Tier 1' }, { code: 'T2', name: 'Tier 2' }, { code: 'T3', name: 'Tier 3' }, { code: 'T4', name: 'Tier 4' }],
};

/** Rates from the June 2026 file; `tiers` lists the levels that share the amount (T1–T3 pay the same today). */
export const RATES: { service: string; tiers: string[] | null; client: number | null; driver: number | null }[] = [
  { service: 'hovership_packages', tiers: ['T1', 'T2', 'T3'], client: 300, driver: 250 },
  { service: 'hovership_packages', tiers: ['T4'], client: 200, driver: 175 },
  { service: 'stat', tiers: null, client: 1000, driver: 500 },
  { service: 'pharma_pickup', tiers: null, client: 5000, driver: null }, // driver rate to confirm
];

export const CONTRACTORS = ['Puma'];

// Sort codes (routes a driver runs on a day), from Aarisa, Nov 23, 2026. Migration 0012 loads the same lists.
export const SORT_CODES: Record<'tforce' | 'hovership', string[]> = {
  tforce: ['211', '211A', '212', '213', '214', '215', '215A', '301', '302', '303', '304', '305', '306', '307', 'CVS007', 'CVS008', 'Truck Route1', 'Truck Route2'],
  hovership: ['200', '202', '203', '205', '210', '212', '220', '225', '230', '232', '233', '235', '237', '240', '245', '247', '255', '270', '280', '283', '285', '287', '801', '804', '814', '820', '957'],
};

/** How each client's report is read (premise 1). Services, tiers and revenue types are named by code. */
export interface LayoutSeed {
  sourceName: string;
  aliases: string[];
  meaning: 'work_date' | 'driver_code' | 'driver_name' | 'route_code' | 'quantity' | 'bonus' | 'other_revenue' | 'other_revenue_reason' | 'expected_pay' | 'client_amount' | 'ignore';
  required: boolean;
  service?: string;
  tier?: string;
  revenueType?: string;
}

export const REPORT_LAYOUTS: Record<string, LayoutSeed[]> = {
  // Hovership sends POD Date, DriverCode, DriverNameCode, Tier 1–4, Stat, Stem, Stem Reason. Bonus,
  // Total Route and Total Profit only exist in Aarisa's own workbook (the June 2026 sample).
  hovership: [
    { sourceName: 'POD Date', aliases: ['date', 'service date'], meaning: 'work_date', required: true },
    { sourceName: 'DriverCode', aliases: ['code'], meaning: 'driver_code', required: true },
    { sourceName: 'DriverNameCode', aliases: ['driver name', 'name'], meaning: 'driver_name', required: false },
    { sourceName: 'Tier 1', aliases: ['t1'], meaning: 'quantity', required: true, service: 'hovership_packages', tier: 'T1' },
    { sourceName: 'Tier 2', aliases: ['t2'], meaning: 'quantity', required: true, service: 'hovership_packages', tier: 'T2' },
    { sourceName: 'Tier 3', aliases: ['t3'], meaning: 'quantity', required: true, service: 'hovership_packages', tier: 'T3' },
    { sourceName: 'Tier 4', aliases: ['t4'], meaning: 'quantity', required: true, service: 'hovership_packages', tier: 'T4' },
    { sourceName: 'Stat', aliases: ['stats', 'stat stops'], meaning: 'quantity', required: true, service: 'stat' },
    { sourceName: 'Stem', aliases: [], meaning: 'other_revenue', required: true, revenueType: 'stem' },
    { sourceName: 'Stem Reason', aliases: [], meaning: 'other_revenue_reason', required: false },
    { sourceName: 'Bonus', aliases: [], meaning: 'bonus', required: false },
    { sourceName: 'Total Route', aliases: [], meaning: 'expected_pay', required: false },
    { sourceName: 'Total Profit', aliases: [], meaning: 'ignore', required: false },
  ],
  // T-Force sends Order Date, Paid Driver # (the route letter, not the driver), Pieces and Payment (what it pays
  // per stop, Dec 13 2026); Stop # and Payment per Stop stay unread.
  tforce: [
    { sourceName: 'Order Date', aliases: ['date'], meaning: 'work_date', required: true },
    { sourceName: 'Paid Driver #', aliases: ['paid driver number', 'route'], meaning: 'route_code', required: true },
    { sourceName: 'Pieces', aliases: ['pcs', 'piece count'], meaning: 'quantity', required: true, service: 'ecommerce' },
    { sourceName: 'Payment', aliases: ['pay', 'amount'], meaning: 'client_amount', required: false },
  ],
};
