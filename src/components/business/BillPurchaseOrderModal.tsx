'use client';

import { useState } from 'react';
import { Modal } from '@/components/ui/Modal';
import { Field, FieldGrid, INPUT, TNUM } from '@/components/ui/form';
import { todayIso } from '@/components/business/inventory-ui';
import { extractErrorMessage } from '@/lib/api-error';
import { formatCurrency } from '@/lib/format';
import { purchaseOrderTotal, type PurchaseOrderView } from '@/lib/business/purchase-orders-core';

interface BillPurchaseOrderModalProps {
    order: PurchaseOrderView;
    onClose: () => void;
    onCreated: (billGuid: string) => void;
}

/** Pick how much of each line the vendor has billed; everything left is preselected. */
export function BillPurchaseOrderModal({ order, onClose, onCreated }: BillPurchaseOrderModalProps) {
    const lines = order.lines.filter((l) => l.remainingQuantity > 0);
    const [quantities, setQuantities] = useState<Record<number, string>>(
        () => Object.fromEntries(lines.map((l) => [l.id, String(l.remainingQuantity)])),
    );
    const [billNo, setBillNo] = useState('');
    const [billDate, setBillDate] = useState(todayIso);
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState<string | null>(null);

    const quantityOf = (id: number) => Number(quantities[id]) || 0;
    const total = purchaseOrderTotal(
        lines.map((l) => ({ quantity: quantityOf(l.id), unitCost: l.unitCost })),
        order.currencyFraction,
    );

    const submit = async () => {
        const chosen = lines
            .map((l) => ({ lineId: l.id, quantity: quantityOf(l.id) }))
            .filter((l) => l.quantity !== 0);
        if (chosen.length === 0) {
            setError('Enter a quantity for at least one line');
            return;
        }
        setBusy(true);
        setError(null);
        try {
            const res = await fetch(`/api/business/purchase-orders/${order.id}/bill`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ lines: chosen, billNo, billDate }),
            });
            const data = await res.json().catch(() => null);
            if (!res.ok) throw new Error(extractErrorMessage(data, 'Failed to create the bill'));
            onCreated(data.billGuid);
        } catch (err) {
            setError(err instanceof Error ? err.message : 'Failed to create the bill');
            setBusy(false);
        }
    };

    return (
        <Modal isOpen onClose={busy ? () => {} : onClose} title={`Bill purchase order ${order.poNo}`} size="lg">
            <form className="space-y-4 p-6" onSubmit={(e) => { e.preventDefault(); submit(); }}>
                <FieldGrid cols={2}>
                    <Field label="Vendor's bill number">
                        <input
                            type="text"
                            value={billNo}
                            onChange={(e) => setBillNo(e.target.value)}
                            placeholder="Automatic"
                            className={`${INPUT} font-mono`}
                        />
                    </Field>
                    <Field label="Bill date">
                        <input
                            type="date"
                            required
                            value={billDate}
                            onChange={(e) => setBillDate(e.target.value)}
                            className={`${INPUT} font-mono`}
                            style={TNUM}
                        />
                    </Field>
                </FieldGrid>

                <div className="overflow-x-auto rounded-md border border-border">
                    <table className="w-full text-left text-[13px]">
                        <thead>
                            <tr className="bg-background-secondary/50 text-xs uppercase tracking-widest text-foreground-secondary">
                                <th className="px-3 py-2 font-semibold">Line</th>
                                <th className="px-3 py-2 text-right font-semibold">Left</th>
                                <th className="w-32 px-3 py-2 text-right font-semibold">On this bill</th>
                            </tr>
                        </thead>
                        <tbody className="divide-y divide-border">
                            {lines.map((l) => (
                                <tr key={l.id}>
                                    <td className="px-3 py-2 text-foreground">{l.description || '—'}</td>
                                    <td className="px-3 py-2 text-right font-mono text-foreground-secondary" style={TNUM}>
                                        {l.remainingQuantity}
                                    </td>
                                    <td className="px-3 py-1.5">
                                        <input
                                            type="number"
                                            min={0}
                                            max={l.remainingQuantity}
                                            step="any"
                                            value={quantities[l.id]}
                                            onChange={(e) => setQuantities((q) => ({ ...q, [l.id]: e.target.value }))}
                                            aria-label={`Quantity to bill for ${l.description || 'line'}`}
                                            className={`${INPUT} py-1.5 text-right font-mono`}
                                            style={TNUM}
                                        />
                                    </td>
                                </tr>
                            ))}
                        </tbody>
                    </table>
                </div>

                <p className="text-right text-sm text-foreground-secondary">
                    Bill total{' '}
                    <span className="ml-2 font-mono font-semibold text-foreground" style={TNUM}>
                        {formatCurrency(total, order.currency)}
                    </span>
                </p>
                <p className="text-xs text-foreground-muted">
                    This makes a draft. You can add sales tax or change prices on the bill before posting it.
                </p>
                {error && <p className="text-sm text-error" role="alert">{error}</p>}

                <div className="flex justify-end gap-2">
                    <button
                        type="button"
                        onClick={onClose}
                        disabled={busy}
                        className="rounded-lg border border-border px-4 py-2 text-sm text-foreground transition-colors hover:bg-surface-hover disabled:opacity-50"
                    >
                        Not now
                    </button>
                    <button
                        type="submit"
                        disabled={busy}
                        className="rounded-lg bg-primary px-4 py-2 text-sm text-primary-foreground transition-colors hover:bg-primary-hover disabled:bg-primary/50"
                    >
                        {busy ? 'Creating...' : 'Create draft bill'}
                    </button>
                </div>
            </form>
        </Modal>
    );
}
