// src/app/api/business/purchase-orders/[id]/bill/route.ts
//
// Turn some or all of a purchase order into a DRAFT vendor bill.

import { NextRequest, NextResponse } from 'next/server';
import { requireRole } from '@/lib/auth';
import { mapInvoiceError } from '@/lib/business/api-errors';
import { parsePurchaseOrderId } from '@/lib/business/purchase-orders-core';
import { billPurchaseOrder } from '@/lib/business/purchase-orders.service';

/**
 * POST /api/business/purchase-orders/[id]/bill
 * Body: { lines?: [{ lineId, quantity }], billNo?, billDate? }
 * Without `lines`, everything not yet billed goes on the bill.
 */
export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  try {
    const roleResult = await requireRole('edit');
    if (roleResult instanceof NextResponse) return roleResult;
    const id = parsePurchaseOrderId((await params).id);
    if (!id) return NextResponse.json({ error: 'Invalid purchase order id' }, { status: 400 });

    const body = await request.json().catch(() => null);
    const result = await billPurchaseOrder(roleResult.bookGuid, id, {
      lines: body?.lines,
      billNo: body?.billNo,
      billDate: body?.billDate,
    });
    return NextResponse.json(result, { status: 201 });
  } catch (error) {
    return mapInvoiceError(error);
  }
}
