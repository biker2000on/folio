import { PURCHASE_ORDER_STATE_LABELS, type PurchaseOrderState } from '@/lib/business/purchase-orders-core';

const STATE_CLASS: Record<PurchaseOrderState, string> = {
    draft: 'bg-surface-hover text-foreground-muted',
    sent: 'bg-secondary-light text-secondary',
    partial: 'bg-warning/10 text-warning',
    billed: 'bg-positive/10 text-positive',
    closed: 'bg-surface-hover text-foreground-secondary',
    cancelled: 'bg-surface-hover text-foreground-muted line-through',
};

export function PurchaseOrderStateBadge({ state }: { state: PurchaseOrderState }) {
    return (
        <span className={`inline-block whitespace-nowrap rounded-md px-2 py-0.5 text-xs ${STATE_CLASS[state]}`}>
            {PURCHASE_ORDER_STATE_LABELS[state]}
        </span>
    );
}
