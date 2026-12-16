// src/app/api/business/purchase-orders/[id]/route.ts
//
// One purchase order: read, update (fields, lines, status), delete.

import { NextRequest, NextResponse } from 'next/server';
import { requireRole } from '@/lib/auth';
import { mapInvoiceError } from '@/lib/business/api-errors';
import { parsePurchaseOrderId } from '@/lib/business/purchase-orders-core';
import {
  deletePurchaseOrder,
  getPurchaseOrder,
  getPurchaseOrderDocument,
  updatePurchaseOrder,
} from '@/lib/business/purchase-orders.service';

type Params = { params: Promise<{ id: string }> };

const invalidId = () => NextResponse.json({ error: 'Invalid purchase order id' }, { status: 400 });

/**
 * GET /api/business/purchase-orders/[id]
 * `?document=1` returns the vendor-facing document instead, for printing.
 */
export async function GET(request: NextRequest, { params }: Params) {
  try {
    const roleResult = await requireRole('readonly');
    if (roleResult instanceof NextResponse) return roleResult;
    const id = parsePurchaseOrderId((await params).id);
    if (!id) return invalidId();

    if (new URL(request.url).searchParams.get('document') === '1') {
      return NextResponse.json({ document: await getPurchaseOrderDocument(roleResult.bookGuid, id) });
    }
    return NextResponse.json({ purchaseOrder: await getPurchaseOrder(roleResult.bookGuid, id) });
  } catch (error) {
    return mapInvoiceError(error);
  }
}

/**
 * PUT /api/business/purchase-orders/[id]: any of the create fields, and/or
 * `status` (draft | sent | closed | cancelled). Send each existing line's `id`
 * to keep it; a line left out is removed.
 */
export async function PUT(request: NextRequest, { params }: Params) {
  try {
    const roleResult = await requireRole('edit');
    if (roleResult instanceof NextResponse) return roleResult;
    const id = parsePurchaseOrderId((await params).id);
    if (!id) return invalidId();

    const body = await request.json().catch(() => null);
    if (!body || typeof body !== 'object') {
      return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 });
    }
    const purchaseOrder = await updatePurchaseOrder(roleResult.bookGuid, id, {
      poNo: body.poNo,
      vendorGuid: body.vendorGuid,
      orderDate: body.orderDate,
      expectedDate: body.expectedDate,
      shipTo: body.shipTo,
      terms: body.terms,
      notes: body.notes,
      internalMemo: body.internalMemo,
      lines: body.lines,
      status: body.status,
    });
    return NextResponse.json({ purchaseOrder });
  } catch (error) {
    return mapInvoiceError(error);
  }
}

/** DELETE /api/business/purchase-orders/[id]: only while nothing is billed. */
export async function DELETE(request: NextRequest, { params }: Params) {
  try {
    const roleResult = await requireRole('edit');
    if (roleResult instanceof NextResponse) return roleResult;
    const id = parsePurchaseOrderId((await params).id);
    if (!id) return invalidId();

    await deletePurchaseOrder(roleResult.bookGuid, id);
    return NextResponse.json({ deleted: true });
  } catch (error) {
    return mapInvoiceError(error);
  }
}
