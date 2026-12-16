/**
 * Purchase orders against REAL PostgreSQL and the real invoice engine: billing
 * in parts, quantities that free up when a draft bill is deleted, two people
 * billing at once, book isolation, and what the vendor link reveals.
 *
 * Rows are tagged with a per-run id and removed in afterAll.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { getTestPool } from '@/__tests__/integration/db';

const RUN = randomUUID().replace(/-/g, '').slice(0, 10);
const guid = () => randomUUID().replace(/-/g, '');
const CURRENCY = guid();
const MNEMONIC = `Z${RUN.slice(0, 6).toUpperCase()}`;
const BOOK = { book: guid(), root: guid(), template: guid() };
const OTHER = { book: guid(), root: guid(), template: guid() };
const A = { supplies: guid(), stock: guid(), otherExpense: guid() };

let svc: typeof import('../purchase-orders.service');
let shares: typeof import('../invoice-shares.service');
let engine: typeof import('../invoice-engine');
let business: typeof import('@/lib/services/business.service');
let prisma: typeof import('@/lib/prisma').default;
let vendor = '';
let vendor2 = '';
let vendorOther = '';

const line = (quantity: number, unitCost: number, description = 'Widget') =>
  ({ description, quantity, unitCost, accountGuid: A.supplies });

const sentOrder = async (...lines: ReturnType<typeof line>[]) => {
  const po = await svc.createPurchaseOrder(BOOK.book, { vendorGuid: vendor, lines });
  return svc.updatePurchaseOrder(BOOK.book, po.id, { status: 'sent' });
};

beforeAll(async () => {
  const pool = getTestPool();
  await pool.query(
    `INSERT INTO commodities (guid, namespace, mnemonic, fullname, fraction, quote_flag) VALUES ($1, 'CURRENCY', $2, 'Order test currency', 100, 0)`,
    [CURRENCY, MNEMONIC],
  );
  const acct = (g: string, name: string, type: string, parent: string | null) =>
    pool.query(
      `INSERT INTO accounts (guid, name, account_type, commodity_guid, commodity_scu, non_std_scu, parent_guid, code, description, hidden, placeholder)
       VALUES ($1, $2, $3, $4, 100, 0, $5, '', '', 0, 0)`,
      [g, name, type, CURRENCY, parent],
    );
  for (const b of [BOOK, OTHER]) {
    await acct(b.root, 'Root Account', 'ROOT', null);
    await acct(b.template, 'Template Root', 'ROOT', null);
    await pool.query(`INSERT INTO books (guid, root_account_guid, root_template_guid, name) VALUES ($1, $2, $3, $4)`, [
      b.book, b.root, b.template, `Orders ${RUN}`,
    ]);
  }
  await acct(A.supplies, 'Supplies', 'EXPENSE', BOOK.root);
  await acct(A.stock, 'Inventory', 'ASSET', BOOK.root);
  await acct(A.otherExpense, 'Other Supplies', 'EXPENSE', OTHER.root);

  svc = await import('../purchase-orders.service');
  shares = await import('../invoice-shares.service');
  engine = await import('../invoice-engine');
  business = await import('@/lib/services/business.service');
  prisma = (await import('@/lib/prisma')).default;
  const mk = async (book: string, name: string) =>
    (await business.createVendor(book, {
      name, notes: '', active: true, currency: MNEMONIC, taxOverride: false, taxIncluded: false, address: {},
    })).guid;
  vendor = await mk(BOOK.book, `Supplier ${RUN}`);
  vendor2 = await mk(BOOK.book, `Second ${RUN}`);
  vendorOther = await mk(OTHER.book, `Foreign ${RUN}`);
});

afterAll(async () => {
  const pool = getTestPool();
  const books = [BOOK.book, OTHER.book];
  await pool.query(`DELETE FROM gnucash_web_purchase_orders WHERE book_guid = ANY($1)`, [books]);
  await pool.query(`DELETE FROM gnucash_web_invoice_shares WHERE book_guid = ANY($1)`, [books]);
  await pool.query(`DELETE FROM gnucash_web_audit WHERE book_guid = ANY($1)`, [books]).catch(() => undefined);
  const all = await pool.query(
    `WITH RECURSIVE t AS (SELECT guid FROM accounts WHERE guid = ANY($1) UNION SELECT a.guid FROM accounts a JOIN t ON a.parent_guid = t.guid) SELECT guid FROM t`,
    [[BOOK.root, OTHER.root]],
  );
  const accounts = [...new Set([...all.rows.map((r) => r.guid), BOOK.template, OTHER.template])];
  const txs = (await pool.query(`SELECT DISTINCT tx_guid FROM splits WHERE account_guid = ANY($1)`, [accounts])).rows.map((r) => r.tx_guid);
  await pool.query(`DELETE FROM slots WHERE obj_guid = ANY($1)`, [txs]);
  await pool.query(`DELETE FROM splits WHERE tx_guid = ANY($1)`, [txs]);
  await pool.query(`DELETE FROM transactions WHERE guid = ANY($1)`, [txs]);
  const vendors = [vendor, vendor2, vendorOther].filter(Boolean);
  const invoices = (await pool.query(`SELECT guid FROM invoices WHERE owner_guid = ANY($1)`, [vendors])).rows.map((r) => r.guid);
  await pool.query(`DELETE FROM slots WHERE obj_guid = ANY($1)`, [invoices]);
  await pool.query(`DELETE FROM entries WHERE bill = ANY($1)`, [invoices]);
  await pool.query(`DELETE FROM lots WHERE account_guid = ANY($1)`, [accounts]);
  await pool.query(`DELETE FROM invoices WHERE guid = ANY($1)`, [invoices]);
  await pool.query(`DELETE FROM gnucash_web_business_entity_ownership WHERE book_guid = ANY($1)`, [books]);
  await pool.query(`DELETE FROM vendors WHERE guid = ANY($1)`, [vendors]);
  await pool.query(`DELETE FROM slots WHERE obj_guid = ANY($1)`, [books]);
  await pool.query(`DELETE FROM books WHERE guid = ANY($1)`, [books]);
  await pool.query(`DELETE FROM accounts WHERE guid = ANY($1)`, [accounts]);
  await pool.query(`DELETE FROM commodities WHERE guid = $1`, [CURRENCY]);
  await prisma?.$disconnect();
});

describe('purchase orders (real PostgreSQL)', () => {
  it('numbers orders from PO-0001, then continues whatever number the user sets', async () => {
    const create = (poNo?: string) =>
      svc.createPurchaseOrder(BOOK.book, { vendorGuid: vendor, poNo, lines: [line(1, 1)] });
    expect((await create()).poNo).toBe('PO-0001');
    await create('2041');
    expect((await create()).poNo).toBe('2042');
    await expect(create('2041')).rejects.toThrow(/already used/);

    // Simultaneous saves never share a number.
    const burst = await Promise.all(Array.from({ length: 5 }, () => create()));
    expect(new Set(burst.map((p) => p.poNo)).size).toBe(5);
  });

  it('bills in parts, then in full, and the bills match the order', async () => {
    const po = await sentOrder(line(10, 2.5, 'Bolts'), line(3, 0.333333, 'Washers'));
    expect(po).toMatchObject({ state: 'sent', total: 26, openAmount: 26 });

    const first = await svc.billPurchaseOrder(BOOK.book, po.id, {
      lines: [{ lineId: po.lines[0].id, quantity: 4 }],
      billNo: `V-${RUN}`,
      billDate: '2026-12-01',
    });
    expect(first.purchaseOrder).toMatchObject({ state: 'partial', openAmount: 16 });
    expect(first.purchaseOrder.lines[0]).toMatchObject({ billedQuantity: 4, remainingQuantity: 6 });
    expect(first.purchaseOrder.bills).toMatchObject([
      { guid: first.billGuid, id: `V-${RUN}`, date: '2026-12-01', posted: false },
    ]);

    const second = await svc.billPurchaseOrder(BOOK.book, po.id);
    expect(second.purchaseOrder).toMatchObject({ state: 'billed', openAmount: 0 });
    const bills = await Promise.all(
      [first.billGuid, second.billGuid].map((g) => engine.getInvoiceWithStatus(BOOK.book, g)),
    );
    expect(bills.map((b) => b!.totals.total)).toEqual([10, 16]);
    expect(bills[0]).toMatchObject({ type: 'bill', posted: false, billingId: po.poNo });

    await expect(svc.billPurchaseOrder(BOOK.book, po.id)).rejects.toThrow(/Nothing is left/);
    expect((await svc.listPurchaseOrders(BOOK.book, { billGuid: second.billGuid })).map((o) => o.id)).toEqual([po.id]);
  });

  it('posts a bill with a stock line to the asset account', async () => {
    const po = await svc.createPurchaseOrder(BOOK.book, {
      vendorGuid: vendor,
      lines: [{ description: 'Stock', quantity: 2, unitCost: 5, accountGuid: A.stock }],
    });
    const { billGuid, purchaseOrder } = await svc.billPurchaseOrder(BOOK.book, po.id, { billDate: '2026-12-02' });
    expect(purchaseOrder.status).toBe('sent'); // billing a draft means it was placed
    await engine.postInvoice(BOOK.book, billGuid, { postDate: '2026-12-02', dueDate: '2026-12-31' });
    const { rows } = await getTestPool().query(
      `SELECT SUM(value_num::numeric / value_denom)::float AS v FROM splits WHERE account_guid = $1`,
      [A.stock],
    );
    expect(rows[0].v).toBe(10);
    expect((await svc.getPurchaseOrder(BOOK.book, po.id)).bills[0].posted).toBe(true);
  });

  it('frees the quantity when a draft bill is deleted', async () => {
    const po = await sentOrder(line(5, 1));
    const { billGuid } = await svc.billPurchaseOrder(BOOK.book, po.id);
    await engine.deleteInvoice(BOOK.book, billGuid);
    expect(await svc.getPurchaseOrder(BOOK.book, po.id)).toMatchObject({ state: 'sent', openAmount: 5, bills: [] });
  });

  it('never bills the same quantity twice when two people bill at once', async () => {
    const po = await sentOrder(line(5, 1));
    const before = await prisma.invoices.count({ where: { owner_guid: vendor } });
    const results = await Promise.allSettled([1, 2, 3].map(() => svc.billPurchaseOrder(BOOK.book, po.id)));
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    // The losers' bills were rolled back, not left behind.
    expect(await prisma.invoices.count({ where: { owner_guid: vendor } })).toBe(before + 1);
    expect((await svc.getPurchaseOrder(BOOK.book, po.id)).lines[0].billedQuantity).toBe(5);
  });

  it('rejects over-billing, fractions the bill cannot hold, and lines without an account', async () => {
    const po = await svc.createPurchaseOrder(BOOK.book, {
      vendorGuid: vendor,
      lines: [line(2, 1), { description: 'No account', quantity: 1, unitCost: 1 }],
    });
    const bill = (lineId: number, quantity: number) =>
      svc.billPurchaseOrder(BOOK.book, po.id, { lines: [{ lineId, quantity }] });
    await expect(bill(po.lines[0].id, 2.01)).rejects.toThrow(/only 2 left/);
    await expect(bill(po.lines[0].id, 0.005)).rejects.toThrow(/decimals/);
    await expect(bill(po.lines[0].id, 0)).rejects.toThrow(/more than zero/);
    await expect(bill(po.lines[1].id, 1)).rejects.toThrow(/no account/);
    await expect(bill(-1, 1)).rejects.toThrow(/not on this order/);
    expect((await svc.getPurchaseOrder(BOOK.book, po.id)).bills).toEqual([]);
  });

  it('protects what has been billed from later edits', async () => {
    const po = await sentOrder(line(4, 1, 'Billed'), line(1, 1, 'Open'));
    await svc.billPurchaseOrder(BOOK.book, po.id, { lines: [{ lineId: po.lines[0].id, quantity: 3 }] });
    const [billed, open] = po.lines;
    const update = (input: Parameters<typeof svc.updatePurchaseOrder>[2]) =>
      svc.updatePurchaseOrder(BOOK.book, po.id, input);

    await expect(update({ lines: [{ ...line(1, 1), id: open.id }] })).rejects.toThrow(/cannot be removed/);
    await expect(update({ lines: [{ ...line(2, 1), id: billed.id }] })).rejects.toThrow(/already billed/);
    await expect(update({ vendorGuid: vendor2 })).rejects.toThrow(/vendor cannot change/);
    await expect(update({ status: 'cancelled' })).rejects.toThrow(/already has a bill/);
    await expect(svc.deletePurchaseOrder(BOOK.book, po.id)).rejects.toThrow(/cannot be deleted/);
    // A failed edit leaves the order exactly as it was.
    expect((await svc.getPurchaseOrder(BOOK.book, po.id)).lines.map((l) => l.quantity)).toEqual([4, 1]);

    // Dropping the open line and trimming to what was billed completes it.
    expect((await update({ lines: [{ ...line(3, 1), id: billed.id }] })).state).toBe('billed');
    expect((await update({ status: 'closed' })).state).toBe('closed');
    await expect(update({ notes: 'x' })).rejects.toThrow(/Reopen it first/);
    await expect(svc.billPurchaseOrder(BOOK.book, po.id)).rejects.toThrow(/Reopen it first/);
  });

  it('keeps books apart', async () => {
    const po = await sentOrder(line(1, 1));
    await expect(svc.getPurchaseOrder(OTHER.book, po.id)).rejects.toThrow(/not found/);
    await expect(svc.updatePurchaseOrder(OTHER.book, po.id, { notes: 'x' })).rejects.toThrow(/not found/);
    await expect(svc.deletePurchaseOrder(OTHER.book, po.id)).rejects.toThrow(/not found/);
    await expect(svc.billPurchaseOrder(OTHER.book, po.id)).rejects.toThrow(/not found/);
    await expect(shares.findOrCreatePurchaseOrderShare(OTHER.book, po.id)).rejects.toThrow(/not found/);
    expect(await svc.listPurchaseOrders(OTHER.book)).toEqual([]);

    const create = (input: object) =>
      svc.createPurchaseOrder(BOOK.book, { vendorGuid: vendor, lines: [line(1, 1)], ...input });
    await expect(create({ vendorGuid: vendorOther })).rejects.toThrow(/Vendor not found/);
    await expect(create({ lines: [{ ...line(1, 1), accountGuid: A.otherExpense }] })).rejects.toThrow(/not in this book/);
    await expect(create({ lines: [{ ...line(1, 1), itemId: 2147483000 }] })).rejects.toThrow(/item/);
    await expect(create({ orderDate: '2026-02-30' })).rejects.toThrow(/order date/);
  });

  it('shows the vendor the order and nothing internal', async () => {
    const created = await svc.createPurchaseOrder(BOOK.book, {
      vendorGuid: vendor,
      shipTo: 'Dock 4',
      notes: 'Call ahead',
      internalMemo: 'SECRET margin note',
      lines: [line(2, 3)],
    });
    const share = await shares.findOrCreatePurchaseOrderShare(BOOK.book, created.id);
    expect((await shares.findOrCreatePurchaseOrderShare(BOOK.book, created.id)).token).toBe(share.token);

    const view = await shares.resolveShareToken(share.token);
    expect(view).toMatchObject({ type: 'purchase_order', poNo: created.poNo, shipTo: 'Dock 4', notes: 'Call ahead', total: 6 });
    const text = JSON.stringify(view);
    for (const hidden of ['SECRET', 'internalMemo', A.supplies, vendor, BOOK.book]) expect(text).not.toContain(hidden);

    expect(await shares.revokePurchaseOrderShares(BOOK.book, created.id)).toBe(1);
    expect(await shares.resolveShareToken(share.token)).toBeNull();

    const next = await shares.findOrCreatePurchaseOrderShare(BOOK.book, created.id);
    expect(next.token).not.toBe(share.token);
    await svc.deletePurchaseOrder(BOOK.book, created.id);
    expect(await shares.resolveShareToken(next.token)).toBeNull();
  });

  it('keeps a vendor that has orders', async () => {
    await svc.createPurchaseOrder(BOOK.book, { vendorGuid: vendor2, lines: [line(1, 1)] });
    await business.deleteVendor(BOOK.book, vendor2);
    expect(await prisma.vendors.findUnique({ where: { guid: vendor2 } })).toMatchObject({ active: 0 });
  });
});
