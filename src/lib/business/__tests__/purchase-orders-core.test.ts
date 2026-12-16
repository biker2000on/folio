import { describe, expect, it } from 'vitest';
import {
  canTransitionPurchaseOrder,
  hasAtMostDecimals,
  nextPurchaseOrderNo,
  parsePurchaseOrderId,
  purchaseOrderLineAmount,
  purchaseOrderPrintHtml,
  purchaseOrderState,
  purchaseOrderTotal,
  remainingQuantity,
  type PurchaseOrderDocument,
} from '../purchase-orders-core';

describe('nextPurchaseOrderNo', () => {
  it.each([
    [[], 'PO-0001'],
    [['2001', '2041'], '2042'],
    [['PO-0007'], 'PO-0008'],
    [['PO-0099', 'PO-0100'], 'PO-0101'],
    [['PO-9999'], 'PO-10000'],
    // The newest prefix wins, and only its own numbers count.
    [['9000', 'PO-0002'], 'PO-0003'],
    // An older, higher number in the same series is never reissued.
    [['2026-050', '2026-010'], '2026-051'],
    // A one-off name does not derail the sequence.
    [['2041', 'Rush order'], '2042'],
  ])('%j -> %s', (existing, expected) => {
    expect(nextPurchaseOrderNo(existing)).toBe(expected);
  });
});

describe('purchaseOrderState', () => {
  const line = (quantity: number, billedQuantity: number) => ({ quantity, billedQuantity });

  it('derives billing progress only for sent orders', () => {
    expect(purchaseOrderState('sent', [line(2, 0), line(1, 0)])).toBe('sent');
    expect(purchaseOrderState('sent', [line(2, 2), line(1, 0)])).toBe('partial');
    expect(purchaseOrderState('sent', [line(2, 2), line(1, 1)])).toBe('billed');
    expect(purchaseOrderState('closed', [line(2, 1)])).toBe('closed');
    expect(purchaseOrderState('draft', [line(2, 0)])).toBe('draft');
  });

  it('is not fooled by float residue in summed quantities', () => {
    expect(purchaseOrderState('sent', [line(0.3, 0.1 + 0.2)])).toBe('billed');
    expect(remainingQuantity(0.3, 0.1 + 0.2)).toBe(0);
  });
});

describe('canTransitionPurchaseOrder', () => {
  it('follows the order lifecycle', () => {
    expect(canTransitionPurchaseOrder('draft', 'sent', false)).toBe(true);
    expect(canTransitionPurchaseOrder('sent', 'cancelled', false)).toBe(true);
    expect(canTransitionPurchaseOrder('closed', 'sent', true)).toBe(true);
    expect(canTransitionPurchaseOrder('cancelled', 'draft', false)).toBe(true);
    expect(canTransitionPurchaseOrder('cancelled', 'sent', false)).toBe(false);
    expect(canTransitionPurchaseOrder('draft', 'closed', false)).toBe(false);
  });

  it('will not cancel or un-send an order that has a bill', () => {
    expect(canTransitionPurchaseOrder('sent', 'cancelled', true)).toBe(false);
    expect(canTransitionPurchaseOrder('sent', 'draft', true)).toBe(false);
    expect(canTransitionPurchaseOrder('sent', 'closed', true)).toBe(true);
  });
});

describe('amounts', () => {
  it('rounds each line, then adds, like the bill does', () => {
    expect(purchaseOrderLineAmount(3, 0.333333)).toBe(1);
    expect(purchaseOrderTotal([{ quantity: 1, unitCost: 0.005 }, { quantity: 1, unitCost: 0.005 }])).toBe(0.02);
  });

  it('uses the currency fraction', () => {
    expect(purchaseOrderLineAmount(1, 1234.6, 1)).toBe(1235);
  });

  it('counts decimals without float surprises', () => {
    expect(hasAtMostDecimals(0.29, 2)).toBe(true);
    expect(hasAtMostDecimals(1.005, 2)).toBe(false);
    expect(hasAtMostDecimals(0.000001, 6)).toBe(true);
    expect(hasAtMostDecimals(0.0000001, 6)).toBe(false);
    expect(hasAtMostDecimals(0.0000015, 6)).toBe(false);
    expect(hasAtMostDecimals(123456789.01, 2)).toBe(true);
    expect(hasAtMostDecimals(123456789.015, 2)).toBe(false);
  });
});

describe('parsePurchaseOrderId', () => {
  it('accepts only positive integers', () => {
    expect(parsePurchaseOrderId('12')).toBe(12);
    for (const bad of ['0', '-1', '1.5', '1e3', 'new', '', '99999999999']) {
      expect(parsePurchaseOrderId(bad)).toBeNull();
    }
  });
});

describe('purchaseOrderPrintHtml', () => {
  const doc: PurchaseOrderDocument = {
    companyName: 'A & B <Co>',
    poNo: '2042',
    state: 'sent',
    orderDate: '2026-12-01',
    expectedDate: null,
    vendor: { name: 'Vendor "X"', lines: ['1 Main St'], email: null },
    shipTo: '<script>alert(1)</script>',
    terms: 'Net 30',
    notes: null,
    currency: 'USD',
    lines: [{ description: '<b>Bolt</b>', quantity: 2, unitCost: 0.125, amount: 0.25 }],
    total: 0.25,
  };

  it('escapes every value', () => {
    const html = purchaseOrderPrintHtml(doc);
    expect(html).not.toContain('<script>');
    expect(html).not.toContain('<b>Bolt');
    expect(html).toContain('A &amp; B &lt;Co&gt;');
    expect(html).toContain('Vendor &quot;X&quot;');
  });

  it('keeps sub-cent unit costs and flags drafts', () => {
    expect(purchaseOrderPrintHtml(doc)).toContain('$0.125');
    expect(purchaseOrderPrintHtml(doc)).not.toContain('(DRAFT)');
    expect(purchaseOrderPrintHtml({ ...doc, state: 'draft' })).toContain('(DRAFT)');
  });
});
