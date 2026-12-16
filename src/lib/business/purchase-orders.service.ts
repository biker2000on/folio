/**
 * Purchase orders: CRUD, numbering, status changes and billing.
 *
 * An order lives in app tables and never touches the ledger. It reaches GnuCash
 * only as a DRAFT vendor bill made by the invoice engine, which is then
 * reviewed, posted, paid and received against like any other bill. One order
 * can be billed in several parts.
 *
 * Concurrency: every write locks the order row first (lockOrder). Billing does
 * it inside the bill's own transaction (createInvoice's onCreated), so two
 * people billing the same order cannot both take the last quantity.
 */

import prisma from '@/lib/prisma';
import { getAccountGuidsForBook } from '@/lib/book-scope';
import { ensureInventoryTables } from '@/lib/services/inventory.service';
import { isEntityOwnedByBook } from './entity-ownership';
import {
  createInvoice,
  InvoiceNotFoundError,
  InvoiceStateError,
  InvoiceValidationError,
  type InvoiceEntryInput,
  type PrismaTx,
} from './invoice-engine';
import {
  canTransitionPurchaseOrder,
  hasAtMostDecimals,
  nextPurchaseOrderNo,
  purchaseOrderLineAmount,
  purchaseOrderState,
  purchaseOrderTotal,
  remainingQuantity,
  PURCHASE_ORDER_STATUSES,
  QUANTITY_DECIMALS,
  UNIT_COST_DECIMALS,
  type BillPurchaseOrderInput,
  type CreatePurchaseOrderInput,
  type PurchaseOrderBillRef,
  type PurchaseOrderDocument,
  type PurchaseOrderLineInput,
  type PurchaseOrderLineView,
  type PurchaseOrderStatus,
  type PurchaseOrderView,
  type UpdatePurchaseOrderInput,
} from './purchase-orders-core';

type Db = PrismaTx | typeof prisma;
type OrderRow = NonNullable<Awaited<ReturnType<typeof prisma.gnucash_web_purchase_orders.findFirst>>>;
type LineRow = Awaited<ReturnType<typeof prisma.gnucash_web_purchase_order_lines.findMany>>[number];

const MAX_PO_NO = 50;
const EPSILON = 1e-9;
const CHANGED = 'This order was changed by someone else. Reload it and try again.';

// ---------------------------------------------------------------------------
// Input checks
// ---------------------------------------------------------------------------

function parseDateOnly(value: unknown, field: string): Date {
  const d = typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value)
    ? new Date(`${value}T00:00:00Z`) : null;
  // The round trip rejects days the Date parser would roll over, e.g. Feb 30.
  if (!d || isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== value) {
    throw new InvoiceValidationError(`Invalid ${field}: expected a date as YYYY-MM-DD`);
  }
  return d;
}

function todayUtc(): Date {
  return new Date(`${new Date().toISOString().slice(0, 10)}T00:00:00Z`);
}

function text(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

function checkPoNo(value: string): string {
  if (value.length > MAX_PO_NO) {
    throw new InvoiceValidationError(`Order number can be at most ${MAX_PO_NO} characters`);
  }
  return value;
}

function checkQuantity(quantity: unknown, label: string): void {
  if (typeof quantity !== 'number' || !isFinite(quantity) || quantity <= 0 || quantity > 1e9) {
    throw new InvoiceValidationError(`${label}: quantity must be more than zero`);
  }
  if (!hasAtMostDecimals(quantity, QUANTITY_DECIMALS)) {
    throw new InvoiceValidationError(`${label}: quantity can have at most ${QUANTITY_DECIMALS} decimals`);
  }
}

async function validateLines(bookGuid: string, lines: PurchaseOrderLineInput[]): Promise<void> {
  if (!Array.isArray(lines) || lines.length === 0) {
    throw new InvoiceValidationError('At least one line is required');
  }
  const seen = new Set<number>();
  lines.forEach((l, i) => {
    const label = `Line ${i + 1}`;
    if (!l || typeof l !== 'object') throw new InvoiceValidationError(`${label} is invalid`);
    checkQuantity(l.quantity, label);
    if (typeof l.unitCost !== 'number' || !isFinite(l.unitCost) || Math.abs(l.unitCost) > 1e9) {
      throw new InvoiceValidationError(`${label}: unit cost must be a number`);
    }
    if (!hasAtMostDecimals(l.unitCost, UNIT_COST_DECIMALS)) {
      throw new InvoiceValidationError(`${label}: unit cost can have at most ${UNIT_COST_DECIMALS} decimals`);
    }
    if (l.id !== undefined) {
      if (!Number.isInteger(l.id) || seen.has(l.id)) throw new InvoiceValidationError(`${label} is invalid`);
      seen.add(l.id);
    }
  });

  const accountGuids = [...new Set(lines.map((l) => l.accountGuid).filter((g): g is string => Boolean(g)))];
  if (accountGuids.length > 0) {
    const inBook = new Set(await getAccountGuidsForBook(bookGuid));
    if (accountGuids.some((g) => !inBook.has(g))) {
      throw new InvoiceValidationError('A line uses an account that is not in this book');
    }
  }

  const itemIds = [...new Set(lines.map((l) => l.itemId).filter((id): id is number => id != null))];
  if (itemIds.some((id) => !Number.isInteger(id))) {
    throw new InvoiceValidationError('A line has an invalid item');
  }
  if (itemIds.length > 0) {
    await ensureInventoryTables();
    const found = await prisma.$queryRaw<Array<{ id: number }>>`
      SELECT id FROM gnucash_web_inventory_items
      WHERE book_guid = ${bookGuid} AND id = ANY(${itemIds}::int[])
    `;
    if (found.length !== itemIds.length) {
      throw new InvoiceValidationError('A line uses an item that is not in this book');
    }
  }
}

async function validateVendor(bookGuid: string, vendorGuid: unknown): Promise<string> {
  if (typeof vendorGuid !== 'string' || !vendorGuid) throw new InvoiceValidationError('Choose a vendor');
  if (!(await isEntityOwnedByBook('vendor', vendorGuid, bookGuid))) {
    throw new InvoiceValidationError('Vendor not found');
  }
  return vendorGuid;
}

// ---------------------------------------------------------------------------
// Reading
// ---------------------------------------------------------------------------

/** Quantity billed per line, counting only bills that still exist. */
async function loadBilling(db: Db, lineIds: number[]): Promise<{
  billed: Map<number, number>;
  billsByLine: Map<number, PurchaseOrderBillRef[]>;
}> {
  const billed = new Map<number, number>();
  const billsByLine = new Map<number, PurchaseOrderBillRef[]>();
  if (lineIds.length === 0) return { billed, billsByLine };

  const links = await db.gnucash_web_purchase_order_bill_lines.findMany({
    where: { line_id: { in: lineIds } },
    orderBy: { id: 'asc' },
  });
  if (links.length === 0) return { billed, billsByLine };

  const bills = await db.invoices.findMany({
    where: { guid: { in: [...new Set(links.map((l) => l.bill_guid))] } },
    select: { guid: true, id: true, date_opened: true, date_posted: true, post_txn: true },
  });
  const byGuid = new Map(bills.map((b) => [b.guid, b]));
  for (const link of links) {
    const bill = byGuid.get(link.bill_guid);
    if (!bill) continue;
    const sum = (billed.get(link.line_id) ?? 0) + Number(link.quantity);
    billed.set(link.line_id, Math.round(sum * 1e4) / 1e4);
    const refs = billsByLine.get(link.line_id) ?? [];
    refs.push({
      guid: bill.guid,
      id: bill.id,
      date: (bill.date_posted ?? bill.date_opened)?.toISOString().slice(0, 10) ?? null,
      posted: Boolean(bill.post_txn),
    });
    billsByLine.set(link.line_id, refs);
  }
  return { billed, billsByLine };
}

async function toViews(rows: Array<OrderRow & { lines: LineRow[] }>): Promise<PurchaseOrderView[]> {
  if (rows.length === 0) return [];
  const [vendors, { billed, billsByLine }] = await Promise.all([
    prisma.vendors.findMany({
      where: { guid: { in: [...new Set(rows.map((r) => r.vendor_guid))] } },
      select: { guid: true, name: true, currency: true },
    }),
    loadBilling(prisma, rows.flatMap((r) => r.lines.map((l) => l.id))),
  ]);
  const currencies = await prisma.commodities.findMany({
    where: { guid: { in: [...new Set(vendors.map((v) => v.currency))] } },
    select: { guid: true, mnemonic: true, fraction: true },
  });
  const vendorByGuid = new Map(vendors.map((v) => [v.guid, v]));
  const currencyByGuid = new Map(currencies.map((c) => [c.guid, c]));

  return rows.map((r) => {
    const vendor = vendorByGuid.get(r.vendor_guid);
    const currency = vendor ? currencyByGuid.get(vendor.currency) : undefined;
    const fraction = currency?.fraction || 100;
    const lines: PurchaseOrderLineView[] = r.lines.map((l) => {
      const quantity = Number(l.quantity);
      const unitCost = Number(l.unit_cost);
      const billedQuantity = billed.get(l.id) ?? 0;
      return {
        id: l.id,
        itemId: l.item_id,
        description: l.description ?? '',
        quantity,
        unitCost,
        accountGuid: l.account_guid,
        amount: purchaseOrderLineAmount(quantity, unitCost, fraction),
        billedQuantity,
        remainingQuantity: remainingQuantity(quantity, billedQuantity),
      };
    });
    const status = r.status as PurchaseOrderStatus;
    const bills = new Map(
      r.lines.flatMap((l) => billsByLine.get(l.id) ?? []).map((b) => [b.guid, b]),
    );
    const open = lines.map((l) => ({ quantity: l.remainingQuantity, unitCost: l.unitCost }));
    return {
      id: r.id,
      poNo: r.po_no,
      vendorGuid: r.vendor_guid,
      vendorName: vendor?.name ?? null,
      orderDate: r.order_date.toISOString().slice(0, 10),
      expectedDate: r.expected_date?.toISOString().slice(0, 10) ?? null,
      status,
      state: purchaseOrderState(status, lines),
      shipTo: r.ship_to,
      terms: r.terms,
      notes: r.notes,
      internalMemo: r.internal_memo,
      currency: currency?.mnemonic ?? 'USD',
      currencyFraction: fraction,
      lines,
      total: purchaseOrderTotal(lines, fraction),
      openAmount: status === 'sent' ? purchaseOrderTotal(open, fraction) : 0,
      bills: [...bills.values()],
    };
  });
}

const WITH_LINES = {
  lines: { orderBy: [{ sort_order: 'asc' as const }, { id: 'asc' as const }] },
};

export async function listPurchaseOrders(
  bookGuid: string,
  filters: { vendorGuid?: string; billGuid?: string } = {},
): Promise<PurchaseOrderView[]> {
  const rows = await prisma.gnucash_web_purchase_orders.findMany({
    where: {
      book_guid: bookGuid,
      ...(filters.vendorGuid ? { vendor_guid: filters.vendorGuid } : {}),
      ...(filters.billGuid
        ? { lines: { some: { bill_lines: { some: { bill_guid: filters.billGuid } } } } }
        : {}),
    },
    include: WITH_LINES,
    orderBy: [{ order_date: 'desc' }, { id: 'desc' }],
  });
  return toViews(rows);
}

export async function getPurchaseOrder(bookGuid: string, id: number): Promise<PurchaseOrderView> {
  const row = await prisma.gnucash_web_purchase_orders.findFirst({
    where: { id, book_guid: bookGuid },
    include: WITH_LINES,
  });
  if (!row) throw new InvoiceNotFoundError('Purchase order not found');
  return (await toViews([row]))[0];
}

/** Everything a vendor may see, and nothing else (no internal memo, accounts or bills). */
export async function getPurchaseOrderDocument(
  bookGuid: string,
  id: number,
): Promise<PurchaseOrderDocument> {
  const po = await getPurchaseOrder(bookGuid, id);
  const [profile, vendor] = await Promise.all([
    prisma.gnucash_web_entity_profiles.findUnique({
      where: { book_guid: bookGuid },
      select: { entity_name: true },
    }),
    prisma.vendors.findUnique({
      where: { guid: po.vendorGuid },
      select: {
        name: true,
        addr_name: true,
        addr_addr1: true,
        addr_addr2: true,
        addr_addr3: true,
        addr_addr4: true,
        addr_email: true,
      },
    }),
  ]);
  const contact = vendor?.addr_name?.trim();
  return {
    companyName: profile?.entity_name?.trim() || null,
    poNo: po.poNo,
    state: po.state,
    orderDate: po.orderDate,
    expectedDate: po.expectedDate,
    vendor: vendor && {
      name: vendor.name,
      lines: [
        contact && contact !== vendor.name ? contact : null,
        vendor.addr_addr1,
        vendor.addr_addr2,
        vendor.addr_addr3,
        vendor.addr_addr4,
      ].map((l) => l?.trim() ?? '').filter(Boolean),
      email: vendor.addr_email?.trim() || null,
    },
    shipTo: po.shipTo,
    terms: po.terms,
    notes: po.notes,
    currency: po.currency,
    lines: po.lines.map(({ description, quantity, unitCost, amount }) => ({
      description,
      quantity,
      unitCost,
      amount,
    })),
    total: po.total,
  };
}

// ---------------------------------------------------------------------------
// Writing
// ---------------------------------------------------------------------------

/** Lock the order for the rest of the transaction and return its current row. */
async function lockOrder(tx: PrismaTx, bookGuid: string, id: number): Promise<OrderRow> {
  await tx.$queryRaw`
    SELECT id FROM gnucash_web_purchase_orders
    WHERE id = ${id} AND book_guid = ${bookGuid} FOR UPDATE
  `;
  const row = await tx.gnucash_web_purchase_orders.findFirst({ where: { id, book_guid: bookGuid } });
  if (!row) throw new InvoiceNotFoundError('Purchase order not found');
  return row;
}

/** Strictly later than the last change, so a reader can detect any change by comparing. */
function nextVersion(row: OrderRow): Date {
  return new Date(Math.max(Date.now(), row.updated_at.getTime() + 1));
}

/** Serialize numbering within a book, then pick a number or reject one in use. */
async function claimPoNo(
  tx: PrismaTx,
  bookGuid: string,
  requested: string | null,
  exceptId?: number,
): Promise<string> {
  // ::text because a void result cannot be deserialized by $queryRaw.
  await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtext(${`gncwebPurchaseOrderNo:${bookGuid}`}::text))::text AS locked`;
  const existing = await tx.gnucash_web_purchase_orders.findMany({
    where: { book_guid: bookGuid },
    select: { id: true, po_no: true },
    orderBy: { id: 'asc' },
  });
  if (!requested) return checkPoNo(nextPurchaseOrderNo(existing.map((e) => e.po_no)));
  if (existing.some((e) => e.id !== exceptId && e.po_no.toLowerCase() === requested.toLowerCase())) {
    throw new InvoiceStateError(`Order number ${requested} is already used`);
  }
  return requested;
}

function lineData(l: PurchaseOrderLineInput, sortOrder: number) {
  return {
    item_id: l.itemId ?? null,
    description: text(l.description),
    quantity: l.quantity,
    unit_cost: l.unitCost,
    account_guid: l.accountGuid || null,
    sort_order: sortOrder,
  };
}

export async function createPurchaseOrder(
  bookGuid: string,
  input: CreatePurchaseOrderInput,
): Promise<PurchaseOrderView> {
  const vendorGuid = await validateVendor(bookGuid, input.vendorGuid);
  await validateLines(bookGuid, input.lines);
  const orderDate = input.orderDate ? parseDateOnly(input.orderDate, 'order date') : todayUtc();
  const expectedDate = input.expectedDate ? parseDateOnly(input.expectedDate, 'expected date') : null;
  const requested = text(input.poNo);
  if (requested) checkPoNo(requested);

  const id = await prisma.$transaction(async (tx) => {
    const row = await tx.gnucash_web_purchase_orders.create({
      data: {
        book_guid: bookGuid,
        po_no: await claimPoNo(tx, bookGuid, requested),
        vendor_guid: vendorGuid,
        order_date: orderDate,
        expected_date: expectedDate,
        ship_to: text(input.shipTo),
        terms: text(input.terms),
        notes: text(input.notes),
        internal_memo: text(input.internalMemo),
        lines: { create: input.lines.map(lineData) },
      },
    });
    return row.id;
  });
  return getPurchaseOrder(bookGuid, id);
}

export async function updatePurchaseOrder(
  bookGuid: string,
  id: number,
  input: UpdatePurchaseOrderInput,
): Promise<PurchaseOrderView> {
  const { status, ...fields } = input;
  const editsContent = Object.values(fields).some((v) => v !== undefined);
  if (status !== undefined && !PURCHASE_ORDER_STATUSES.includes(status)) {
    throw new InvoiceValidationError(`Invalid status: ${status}`);
  }
  if (input.lines !== undefined) await validateLines(bookGuid, input.lines);
  const vendorGuid = input.vendorGuid !== undefined
    ? await validateVendor(bookGuid, input.vendorGuid)
    : undefined;
  const orderDate = input.orderDate ? parseDateOnly(input.orderDate, 'order date') : undefined;
  const expectedDate = input.expectedDate
    ? parseDateOnly(input.expectedDate, 'expected date')
    : input.expectedDate === undefined ? undefined : null;
  const poNo = text(input.poNo);
  if (poNo) checkPoNo(poNo);
  const optional = (v: string | null | undefined) => (v === undefined ? undefined : text(v));

  await prisma.$transaction(async (tx) => {
    const row = await lockOrder(tx, bookGuid, id);
    const current = row.status as PurchaseOrderStatus;
    const lines = await tx.gnucash_web_purchase_order_lines.findMany({
      where: { purchase_order_id: id },
    });
    const { billed } = await loadBilling(tx, lines.map((l) => l.id));
    const hasBills = billed.size > 0;

    if (status !== undefined && !canTransitionPurchaseOrder(current, status, hasBills)) {
      throw new InvoiceStateError(
        hasBills && (status === 'cancelled' || status === 'draft')
          ? 'This order already has a bill. Close it instead, or delete the bill first.'
          : `Cannot change status from ${current} to ${status}`,
      );
    }
    if (editsContent && current !== 'draft' && current !== 'sent') {
      throw new InvoiceStateError(`A ${current} order cannot be edited. Reopen it first.`);
    }
    if (vendorGuid && vendorGuid !== row.vendor_guid && hasBills) {
      throw new InvoiceStateError('The vendor cannot change once the order has a bill');
    }

    await tx.gnucash_web_purchase_orders.update({
      where: { id },
      data: {
        po_no: poNo && poNo !== row.po_no ? await claimPoNo(tx, bookGuid, poNo, id) : undefined,
        vendor_guid: vendorGuid,
        order_date: orderDate,
        expected_date: expectedDate,
        ship_to: optional(input.shipTo),
        terms: optional(input.terms),
        notes: optional(input.notes),
        internal_memo: optional(input.internalMemo),
        status,
        updated_at: nextVersion(row),
      },
    });

    if (input.lines === undefined) return;
    // Lines keep their ids across edits: bills point at them.
    const existing = new Set(lines.map((l) => l.id));
    const kept = new Set(input.lines.map((l) => l.id).filter((v): v is number => v !== undefined));
    if ([...kept].some((lineId) => !existing.has(lineId))) throw new InvoiceStateError(CHANGED);
    const removed = [...existing].filter((lineId) => !kept.has(lineId));
    if (removed.some((lineId) => billed.has(lineId))) {
      throw new InvoiceStateError('A line that is already on a bill cannot be removed');
    }
    if (removed.length > 0) {
      await tx.gnucash_web_purchase_order_lines.deleteMany({ where: { id: { in: removed } } });
    }
    for (const [i, l] of input.lines.entries()) {
      if (l.id === undefined) {
        await tx.gnucash_web_purchase_order_lines.create({
          data: { purchase_order_id: id, ...lineData(l, i) },
        });
        continue;
      }
      const done = billed.get(l.id) ?? 0;
      if (l.quantity < done - EPSILON) {
        throw new InvoiceStateError(`Line ${i + 1}: ${done} already billed, so the quantity cannot be lower`);
      }
      await tx.gnucash_web_purchase_order_lines.update({ where: { id: l.id }, data: lineData(l, i) });
    }
  });
  return getPurchaseOrder(bookGuid, id);
}

export async function deletePurchaseOrder(bookGuid: string, id: number): Promise<void> {
  await prisma.$transaction(async (tx) => {
    await lockOrder(tx, bookGuid, id);
    const lines = await tx.gnucash_web_purchase_order_lines.findMany({
      where: { purchase_order_id: id },
      select: { id: true },
    });
    const { billed } = await loadBilling(tx, lines.map((l) => l.id));
    if (billed.size > 0) {
      throw new InvoiceStateError('An order with a bill cannot be deleted. Close it instead.');
    }
    await tx.gnucash_web_purchase_orders.delete({ where: { id } });
  });
}

// ---------------------------------------------------------------------------
// Billing
// ---------------------------------------------------------------------------

/**
 * Create a DRAFT vendor bill for some or all of what is left on the order.
 * Billing a draft order marks it sent: the vendor has evidently acted on it.
 */
export async function billPurchaseOrder(
  bookGuid: string,
  id: number,
  input: BillPurchaseOrderInput = {},
): Promise<{ purchaseOrder: PurchaseOrderView; billGuid: string }> {
  if (input.billDate) parseDateOnly(input.billDate, 'bill date');
  // Read the version BEFORE the order: a change in between is then caught below.
  const version = await prisma.gnucash_web_purchase_orders.findFirst({
    where: { id, book_guid: bookGuid },
    select: { updated_at: true },
  });
  const po = await getPurchaseOrder(bookGuid, id);
  if (po.status === 'closed' || po.status === 'cancelled') {
    throw new InvoiceStateError(`A ${po.status} order cannot be billed. Reopen it first.`);
  }

  const requested = input.lines
    ?? po.lines
      .filter((l) => l.remainingQuantity > 0)
      .map((l) => ({ lineId: l.id, quantity: l.remainingQuantity }));
  if (!Array.isArray(requested) || requested.length === 0) {
    throw new InvoiceStateError('Nothing is left to bill on this order');
  }

  const quantities = new Map<number, number>();
  for (const r of requested) {
    const index = po.lines.findIndex((l) => l.id === r?.lineId);
    if (index < 0 || quantities.has(r.lineId)) {
      throw new InvoiceValidationError('A line to bill is not on this order');
    }
    const line = po.lines[index];
    const label = `Line ${index + 1}`;
    checkQuantity(r.quantity, label);
    if (r.quantity > line.remainingQuantity + EPSILON) {
      throw new InvoiceStateError(`${label}: only ${line.remainingQuantity} left to bill`);
    }
    if (!line.accountGuid) {
      throw new InvoiceValidationError(`${label} has no account. Choose one before billing.`);
    }
    quantities.set(r.lineId, r.quantity);
  }

  const entries: InvoiceEntryInput[] = po.lines
    .filter((l) => quantities.has(l.id))
    .map((l) => ({
      description: l.description,
      quantity: quantities.get(l.id)!,
      price: l.unitCost,
      accountGuid: l.accountGuid!,
    }));

  const bill = await createInvoice(
    bookGuid,
    {
      ownerType: 'vendor',
      ownerGuid: po.vendorGuid,
      id: text(input.billNo) ?? undefined,
      dateOpened: input.billDate,
      billingId: po.poNo,
      notes: `From purchase order ${po.poNo}`,
      entries,
    },
    {
      // Everything above was read without a lock. If the order has moved since,
      // throwing here undoes the bill.
      onCreated: async (tx, billGuid) => {
        const row = await lockOrder(tx, bookGuid, id);
        if (row.updated_at.getTime() !== version?.updated_at.getTime()) {
          throw new InvoiceStateError(CHANGED);
        }
        await tx.gnucash_web_purchase_order_bill_lines.createMany({
          data: [...quantities].map(([line_id, quantity]) => ({
            line_id,
            quantity,
            bill_guid: billGuid,
          })),
        });
        await tx.gnucash_web_purchase_orders.update({
          where: { id },
          data: { status: 'sent', updated_at: nextVersion(row) },
        });
      },
    },
  );
  return { purchaseOrder: await getPurchaseOrder(bookGuid, id), billGuid: bill.guid };
}
