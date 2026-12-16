// src/app/api/business/purchase-orders/route.ts
//
// Purchase orders: list + create. Book-scoped in the service.

import { NextRequest, NextResponse } from 'next/server';
import { requireRole } from '@/lib/auth';
import { mapInvoiceError } from '@/lib/business/api-errors';
import { createPurchaseOrder, listPurchaseOrders } from '@/lib/business/purchase-orders.service';

/** GET /api/business/purchase-orders?vendorGuid=&billGuid= */
export async function GET(request: NextRequest) {
  try {
    const roleResult = await requireRole('readonly');
    if (roleResult instanceof NextResponse) return roleResult;

    const params = new URL(request.url).searchParams;
    const purchaseOrders = await listPurchaseOrders(roleResult.bookGuid, {
      vendorGuid: params.get('vendorGuid') ?? undefined,
      billGuid: params.get('billGuid') ?? undefined,
    });
    return NextResponse.json({ purchaseOrders });
  } catch (error) {
    return mapInvoiceError(error);
  }
}

/**
 * POST /api/business/purchase-orders: create a draft order.
 * Body: { vendorGuid, poNo?, orderDate?, expectedDate?, shipTo?, terms?, notes?,
 *         internalMemo?, lines: [{ itemId?, description?, quantity, unitCost, accountGuid? }] }
 */
export async function POST(request: NextRequest) {
  try {
    const roleResult = await requireRole('edit');
    if (roleResult instanceof NextResponse) return roleResult;

    const body = await request.json().catch(() => null);
    if (!body || !Array.isArray(body.lines)) {
      return NextResponse.json({ error: 'lines array is required' }, { status: 400 });
    }
    const purchaseOrder = await createPurchaseOrder(roleResult.bookGuid, {
      poNo: body.poNo,
      vendorGuid: body.vendorGuid,
      orderDate: body.orderDate,
      expectedDate: body.expectedDate,
      shipTo: body.shipTo,
      terms: body.terms,
      notes: body.notes,
      internalMemo: body.internalMemo,
      lines: body.lines,
    });
    return NextResponse.json({ purchaseOrder }, { status: 201 });
  } catch (error) {
    return mapInvoiceError(error);
  }
}
