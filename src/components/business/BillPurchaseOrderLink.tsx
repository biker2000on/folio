'use client';

import { useEffect, useState } from 'react';
import Link from 'next/link';
import type { PurchaseOrderView } from '@/lib/business/purchase-orders-core';

/** "From purchase order PO-0001" on a bill that was made from one; otherwise nothing. */
export function BillPurchaseOrderLink({ billGuid }: { billGuid: string }) {
    const [orders, setOrders] = useState<PurchaseOrderView[]>([]);

    useEffect(() => {
        let cancelled = false;
        fetch(`/api/business/purchase-orders?billGuid=${encodeURIComponent(billGuid)}`)
            .then((res) => (res.ok ? res.json() : { purchaseOrders: [] }))
            .then((data: { purchaseOrders?: PurchaseOrderView[] }) => {
                if (!cancelled) setOrders(data.purchaseOrders ?? []);
            })
            .catch(() => {});
        return () => { cancelled = true; };
    }, [billGuid]);

    if (orders.length === 0) return null;
    return (
        <p className="text-sm text-foreground-secondary">
            From purchase order{' '}
            {orders.map((po) => (
                <Link
                    key={po.id}
                    href={`/business/purchase-orders/${po.id}`}
                    className="font-mono text-primary hover:text-primary-hover transition-colors"
                >
                    {po.poNo}
                </Link>
            ))}
        </p>
    );
}
