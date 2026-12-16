/**
 * Purchase orders: types and pure rules shared by the server
 * (purchase-orders.service.ts) and the pages. Keep this free of server imports.
 *
 * Stored status is what a person decided: draft, sent, closed, cancelled.
 * How much has been billed is never stored on the order. It is derived from the
 * bills that still exist (`purchaseOrderState`), so deleting a draft bill frees
 * its quantities without anything having to be kept in step.
 */

import { roundCurrency } from './invoice-totals';

export const PURCHASE_ORDER_STATUSES = ['draft', 'sent', 'closed', 'cancelled'] as const;
export type PurchaseOrderStatus = (typeof PURCHASE_ORDER_STATUSES)[number];

/** What the user sees: the stored status refined by billing progress. */
export const PURCHASE_ORDER_STATES = [
  'draft', 'sent', 'partial', 'billed', 'closed', 'cancelled',
] as const;
export type PurchaseOrderState = (typeof PURCHASE_ORDER_STATES)[number];

export const PURCHASE_ORDER_STATE_LABELS: Record<PurchaseOrderState, string> = {
  draft: 'Draft',
  sent: 'Sent',
  partial: 'Partly billed',
  billed: 'Billed',
  closed: 'Closed',
  cancelled: 'Cancelled',
};

const EPSILON = 1e-9;

/** The invoice engine stores quantities in hundredths and prices in millionths. */
export const QUANTITY_DECIMALS = 2;
export const UNIT_COST_DECIMALS = 6;

export function hasAtMostDecimals(value: number, decimals: number): boolean {
  const scaled = value * 10 ** decimals;
  return Math.abs(scaled - Math.round(scaled)) < 1e-6 * Math.max(1, Math.abs(scaled) * 1e-6);
}

/** Line amount, rounded exactly as the bill it becomes will be. */
export function purchaseOrderLineAmount(quantity: number, unitCost: number, fraction = 100): number {
  return roundCurrency(quantity * unitCost, fraction);
}

export function purchaseOrderTotal(
  lines: Array<{ quantity: number; unitCost: number }>,
  fraction = 100,
): number {
  return lines.reduce(
    (sum, l) => roundCurrency(sum + purchaseOrderLineAmount(l.quantity, l.unitCost, fraction), fraction),
    0,
  );
}

export function remainingQuantity(quantity: number, billed: number): number {
  return Math.max(0, Math.round((quantity - billed) * 10000) / 10000);
}

export function purchaseOrderState(
  status: PurchaseOrderStatus,
  lines: Array<{ quantity: number; billedQuantity: number }>,
): PurchaseOrderState {
  if (status !== 'sent') return status;
  if (!lines.some((l) => l.billedQuantity > EPSILON)) return 'sent';
  return lines.every((l) => remainingQuantity(l.quantity, l.billedQuantity) <= EPSILON) ? 'billed' : 'partial';
}

/**
 * Manual status changes. Once something is billed, an order can be closed but
 * not cancelled or returned to draft: the bill is evidence it was placed.
 */
export function canTransitionPurchaseOrder(
  from: PurchaseOrderStatus,
  to: PurchaseOrderStatus,
  hasBills: boolean,
): boolean {
  if (from === to) return true;
  if (hasBills && (to === 'cancelled' || to === 'draft')) return false;
  const allowed: Record<PurchaseOrderStatus, PurchaseOrderStatus[]> = {
    draft: ['sent', 'cancelled'],
    sent: ['draft', 'closed', 'cancelled'],
    closed: ['sent'],
    cancelled: ['draft'],
  };
  return allowed[from].includes(to);
}

/**
 * Next order number. It continues the book's own numbering: the newest number's
 * prefix and zero padding are kept, so 2041 is followed by 2042 and PO-0007 by
 * PO-0008. `existing` is oldest first. A book with no orders starts at PO-0001.
 */
export function nextPurchaseOrderNo(existing: string[]): string {
  const parsed = existing
    .map((no) => /^(.*?)(\d{1,15})$/.exec(no.trim()))
    .filter((m): m is RegExpExecArray => m !== null);
  const latest = parsed.at(-1);
  if (!latest) return 'PO-0001';
  const prefix = latest[1];
  let max = 0;
  let width = latest[2].length;
  for (const m of parsed) {
    if (m[1].toLowerCase() !== prefix.toLowerCase()) continue;
    const n = Number(m[2]);
    if (n >= max) {
      max = n;
      width = m[2].length;
    }
  }
  return `${prefix}${String(max + 1).padStart(width, '0')}`;
}

/** Route parameter to id; null for anything but a positive integer. */
export function parsePurchaseOrderId(raw: string): number | null {
  return /^[1-9]\d{0,8}$/.test(raw) ? Number(raw) : null;
}

// ---------------------------------------------------------------------------
// DTOs
// ---------------------------------------------------------------------------

export interface PurchaseOrderLineView {
  id: number;
  itemId: number | null;
  description: string;
  quantity: number;
  unitCost: number;
  accountGuid: string | null;
  amount: number;
  billedQuantity: number;
  remainingQuantity: number;
}

export interface PurchaseOrderBillRef {
  guid: string;
  id: string;
  date: string | null;
  posted: boolean;
}

export interface PurchaseOrderView {
  id: number;
  poNo: string;
  vendorGuid: string;
  vendorName: string | null;
  orderDate: string;
  expectedDate: string | null;
  status: PurchaseOrderStatus;
  state: PurchaseOrderState;
  shipTo: string | null;
  terms: string | null;
  /** Shown to the vendor. */
  notes: string | null;
  /** Never leaves the app. */
  internalMemo: string | null;
  currency: string;
  currencyFraction: number;
  lines: PurchaseOrderLineView[];
  total: number;
  /** Value of the quantities not yet on a bill; 0 unless the order is sent. */
  openAmount: number;
  bills: PurchaseOrderBillRef[];
}

export interface PurchaseOrderLineInput {
  /** Existing line id on update; omitted for a new line. */
  id?: number;
  itemId?: number | null;
  description?: string | null;
  quantity: number;
  unitCost: number;
  accountGuid?: string | null;
}

export interface CreatePurchaseOrderInput {
  /** Omitted or blank: the next number in the book's own sequence. */
  poNo?: string | null;
  vendorGuid: string;
  orderDate?: string;
  expectedDate?: string | null;
  shipTo?: string | null;
  terms?: string | null;
  notes?: string | null;
  internalMemo?: string | null;
  lines: PurchaseOrderLineInput[];
}

export interface UpdatePurchaseOrderInput extends Partial<CreatePurchaseOrderInput> {
  status?: PurchaseOrderStatus;
}

export interface BillPurchaseOrderInput {
  /** Quantities to bill; omitted bills everything that remains. */
  lines?: Array<{ lineId: number; quantity: number }>;
  /** The vendor's own bill number; omitted uses the next bill number. */
  billNo?: string | null;
  /** Bill date (YYYY-MM-DD); defaults to today. */
  billDate?: string;
}

/** The part of an order a vendor may see. */
export interface PurchaseOrderDocument {
  companyName: string | null;
  poNo: string;
  state: PurchaseOrderState;
  orderDate: string;
  expectedDate: string | null;
  vendor: { name: string; lines: string[]; email: string | null } | null;
  shipTo: string | null;
  terms: string | null;
  notes: string | null;
  currency: string;
  lines: Array<{ description: string; quantity: number; unitCost: number; amount: number }>;
  total: number;
}

// ---------------------------------------------------------------------------
// Print
// ---------------------------------------------------------------------------

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function formatDocumentMoney(n: number, currency: string, maximumFractionDigits?: number): string {
  try {
    return new Intl.NumberFormat('en-US', {
      style: 'currency',
      currency,
      ...(maximumFractionDigits === undefined ? {} : { maximumFractionDigits }),
    }).format(n);
  } catch {
    return `${n.toFixed(2)} ${currency}`;
  }
}

/** Self-contained printable page, black on white. Every value is escaped. */
export function purchaseOrderPrintHtml(doc: PurchaseOrderDocument): string {
  const block = (label: string, body: string) =>
    `<div class="party"><div class="label">${label}</div><div class="pre">${body}</div></div>`;
  const vendor = doc.vendor
    ? [doc.vendor.name, ...doc.vendor.lines, doc.vendor.email].filter(Boolean).map((l) => escapeHtml(l!)).join('\n')
    : '';
  const rows = doc.lines.map((l) => `<tr>
      <td class="pre">${escapeHtml(l.description)}</td>
      <td class="num">${l.quantity}</td>
      <td class="num">${escapeHtml(formatDocumentMoney(l.unitCost, doc.currency, UNIT_COST_DECIMALS))}</td>
      <td class="num">${escapeHtml(formatDocumentMoney(l.amount, doc.currency))}</td>
    </tr>`).join('');
  const flag = doc.state === 'draft' || doc.state === 'cancelled'
    ? ` <span class="flag">(${PURCHASE_ORDER_STATE_LABELS[doc.state].toUpperCase()})</span>` : '';
  return `<!DOCTYPE html>
<html><head><meta charset="utf-8"><title>${escapeHtml(`Purchase order ${doc.poNo}`)}</title>
<style>
  * { box-sizing: border-box; color: #000; }
  body { font-family: 'Segoe UI', Arial, sans-serif; font-size: 12px; margin: 0; padding: 1cm; }
  h1 { font-size: 22px; letter-spacing: 0.1em; margin: 0; }
  .company { font-size: 15px; font-weight: 700; margin-bottom: 4px; }
  .head, .parties { display: flex; justify-content: space-between; gap: 24px; margin-bottom: 24px; }
  .party { flex: 1; }
  .meta { text-align: right; }
  .meta .id { font-size: 15px; font-weight: 700; }
  .label { font-size: 10px; text-transform: uppercase; letter-spacing: 0.1em; color: #555; margin-bottom: 4px; }
  .pre { white-space: pre-wrap; }
  .flag { color: #777; font-weight: 400; }
  table { width: 100%; border-collapse: collapse; margin-bottom: 16px; }
  th { text-align: left; font-size: 10px; text-transform: uppercase; letter-spacing: 0.08em; border-bottom: 1.5px solid #333; padding: 6px 8px; }
  td { padding: 6px 8px; border-bottom: 1px solid #ddd; vertical-align: top; }
  .num { text-align: right; font-variant-numeric: tabular-nums; white-space: nowrap; }
  .total { text-align: right; font-size: 14px; font-weight: 700; padding: 0 8px; margin-bottom: 24px; }
  @media print { @page { margin: 0; size: auto; } }
</style></head>
<body>
  <div class="head">
    <div>${doc.companyName ? `<div class="company">${escapeHtml(doc.companyName)}</div>` : ''}<h1>PURCHASE ORDER${flag}</h1></div>
    <div class="meta">
      <div class="id"># ${escapeHtml(doc.poNo)}</div>
      <div>Date: ${escapeHtml(doc.orderDate)}</div>
      ${doc.expectedDate ? `<div>Expected: ${escapeHtml(doc.expectedDate)}</div>` : ''}
    </div>
  </div>
  <div class="parties">
    ${vendor ? block('Vendor', vendor) : ''}
    ${doc.shipTo ? block('Ship to', escapeHtml(doc.shipTo)) : ''}
  </div>
  <table>
    <thead><tr><th>Description</th><th class="num">Qty</th><th class="num">Unit cost</th><th class="num">Amount</th></tr></thead>
    <tbody>${rows}</tbody>
  </table>
  <div class="total">Total ${escapeHtml(formatDocumentMoney(doc.total, doc.currency))}</div>
  ${doc.terms ? block('Terms', escapeHtml(doc.terms)) : ''}
  ${doc.notes ? block('Notes', escapeHtml(doc.notes)) : ''}
</body></html>`;
}
