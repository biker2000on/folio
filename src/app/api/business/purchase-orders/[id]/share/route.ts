// src/app/api/business/purchase-orders/[id]/share/route.ts
//
// The vendor-facing link for a purchase order. Same public route family as
// invoice shares (/share/invoice/[token]), payload type 'purchase_order'.

import { NextRequest, NextResponse } from 'next/server';
import { requireRole } from '@/lib/auth';
import { mapInvoiceError } from '@/lib/business/api-errors';
import { parsePurchaseOrderId } from '@/lib/business/purchase-orders-core';
import {
  findOrCreatePurchaseOrderShare,
  revokePurchaseOrderShares,
} from '@/lib/business/invoice-shares.service';

type Params = { params: Promise<{ id: string }> };

const invalidId = () => NextResponse.json({ error: 'Invalid purchase order id' }, { status: 400 });

/** POST: the order's link, created on first use and stable after that. */
export async function POST(request: NextRequest, { params }: Params) {
  try {
    const roleResult = await requireRole('edit');
    if (roleResult instanceof NextResponse) return roleResult;
    const id = parsePurchaseOrderId((await params).id);
    if (!id) return invalidId();

    const share = await findOrCreatePurchaseOrderShare(roleResult.bookGuid, id);
    return NextResponse.json({ share }, { status: 201 });
  } catch (error) {
    return mapInvoiceError(error);
  }
}

/** DELETE: turn off every link to this order. */
export async function DELETE(request: NextRequest, { params }: Params) {
  try {
    const roleResult = await requireRole('edit');
    if (roleResult instanceof NextResponse) return roleResult;
    const id = parsePurchaseOrderId((await params).id);
    if (!id) return invalidId();

    const revoked = await revokePurchaseOrderShares(roleResult.bookGuid, id);
    return NextResponse.json({ revoked });
  } catch (error) {
    return mapInvoiceError(error);
  }
}
