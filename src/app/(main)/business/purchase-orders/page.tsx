'use client';

import { useCallback, useEffect, useMemo, useState } from 'react';
import { useRouter } from 'next/navigation';
import Link from 'next/link';
import { PageHeader } from '@/components/ui/PageHeader';
import { FilterBar } from '@/components/ui/FilterBar';
import { Tip } from '@/components/ui/Tooltip';
import { INPUT, SELECT, TNUM } from '@/components/ui/form';
import { PurchaseOrderStateBadge } from '@/components/business/PurchaseOrderStateBadge';
import { todayIso } from '@/components/business/inventory-ui';
import { useCurrentUser, READONLY_TOOLTIP } from '@/hooks/useCurrentUser';
import { formatCurrency } from '@/lib/format';
import {
    PURCHASE_ORDER_STATES,
    PURCHASE_ORDER_STATE_LABELS,
    type PurchaseOrderState,
    type PurchaseOrderView,
} from '@/lib/business/purchase-orders-core';

type Filter = 'all' | 'open' | PurchaseOrderState;

const isOpen = (po: PurchaseOrderView) => po.state === 'sent' || po.state === 'partial';

export default function PurchaseOrdersPage() {
    const router = useRouter();
    const { isReadonly } = useCurrentUser();

    const [orders, setOrders] = useState<PurchaseOrderView[]>([]);
    const [loading, setLoading] = useState(true);
    const [loadError, setLoadError] = useState<string | null>(null);
    const [filter, setFilter] = useState<Filter>('all');
    const [search, setSearch] = useState('');

    const load = useCallback(async () => {
        setLoading(true);
        setLoadError(null);
        try {
            const res = await fetch('/api/business/purchase-orders');
            const data = await res.json().catch(() => null);
            if (!res.ok) throw new Error(data?.error || 'Failed to load purchase orders');
            setOrders(data.purchaseOrders ?? []);
        } catch (err) {
            setLoadError(err instanceof Error ? err.message : 'Failed to load purchase orders');
        } finally {
            setLoading(false);
        }
    }, []);

    useEffect(() => { load(); }, [load]);

    const filtered = useMemo(() => {
        const q = search.trim().toLowerCase();
        return orders.filter((po) => {
            if (filter === 'open' ? !isOpen(po) : filter !== 'all' && po.state !== filter) return false;
            return !q
                || po.poNo.toLowerCase().includes(q)
                || (po.vendorName ?? '').toLowerCase().includes(q)
                || po.lines.some((l) => l.description.toLowerCase().includes(q));
        });
    }, [orders, filter, search]);

    // Orders can be in different currencies, which must never be added together.
    const openTotals = useMemo(() => {
        const totals = new Map<string, number>();
        for (const po of orders.filter(isOpen)) {
            totals.set(po.currency, (totals.get(po.currency) ?? 0) + po.openAmount);
        }
        return [...totals];
    }, [orders]);

    const today = todayIso();

    return (
        <div className="space-y-4">
            <PageHeader
                title="Purchase Orders"
                subtitle="What you have ordered from vendors, and how much of it has been billed."
                actions={
                    <Tip content={isReadonly ? READONLY_TOOLTIP : undefined}>
                        <button
                            type="button"
                            onClick={() => router.push('/business/purchase-orders/new')}
                            disabled={isReadonly}
                            className="whitespace-nowrap rounded-lg bg-primary px-4 py-2 text-sm text-primary-foreground transition-colors hover:bg-primary-hover disabled:cursor-not-allowed disabled:bg-primary/50"
                        >
                            + New order
                        </button>
                    </Tip>
                }
                toolbar={
                    <FilterBar
                        primary={
                            <input
                                type="search"
                                value={search}
                                onChange={(e) => setSearch(e.target.value)}
                                placeholder="Search number, vendor or line..."
                                aria-label="Search purchase orders"
                                className={`${INPUT} md:w-80`}
                            />
                        }
                        activeCount={filter !== 'all' ? 1 : 0}
                    >
                        <select
                            value={filter}
                            onChange={(e) => setFilter(e.target.value as Filter)}
                            aria-label="Status"
                            className={`${SELECT} md:w-48`}
                        >
                            <option value="all">All statuses</option>
                            <option value="open">Open (not fully billed)</option>
                            {PURCHASE_ORDER_STATES.map((s) => (
                                <option key={s} value={s}>{PURCHASE_ORDER_STATE_LABELS[s]}</option>
                            ))}
                        </select>
                    </FilterBar>
                }
            />

            {openTotals.length > 0 && (
                <p className="text-sm text-foreground-secondary">
                    Still to be billed:{' '}
                    <span className="font-mono text-foreground" style={TNUM}>
                        {openTotals.map(([currency, total]) => formatCurrency(total, currency)).join(' + ')}
                    </span>
                </p>
            )}

            <div className="overflow-hidden rounded-lg border border-border bg-surface">
                {loading ? (
                    <div className="flex items-center justify-center gap-3 p-12">
                        <div className="h-5 w-5 animate-spin rounded-full border-2 border-primary/30 border-t-primary" />
                        <span className="text-foreground-secondary">Loading purchase orders...</span>
                    </div>
                ) : loadError ? (
                    <div className="space-y-3 p-12 text-center">
                        <p className="text-error" role="alert">{loadError}</p>
                        <button type="button" onClick={load} className="text-sm text-primary hover:text-primary-hover">
                            Try again
                        </button>
                    </div>
                ) : filtered.length === 0 ? (
                    <div className="p-12 text-center text-foreground-muted">
                        {orders.length === 0
                            ? 'No purchase orders yet. Create one to order from a vendor.'
                            : 'No purchase orders match.'}
                    </div>
                ) : (
                    <div className="overflow-x-auto">
                        <table className="w-full text-left text-[13px]">
                            <thead>
                                <tr className="bg-background-secondary/50 text-xs uppercase tracking-widest text-foreground-secondary">
                                    <th className="px-4 py-2 font-semibold">#</th>
                                    <th className="px-4 py-2 font-semibold">Vendor</th>
                                    <th className="px-4 py-2 font-semibold">Ordered</th>
                                    <th className="px-4 py-2 font-semibold">Expected</th>
                                    <th className="px-4 py-2 font-semibold">Status</th>
                                    <th className="px-4 py-2 text-right font-semibold">Total</th>
                                    <th className="px-4 py-2 text-right font-semibold">To be billed</th>
                                </tr>
                            </thead>
                            <tbody className="divide-y divide-border">
                                {filtered.map((po) => {
                                    const late = isOpen(po) && po.expectedDate !== null && po.expectedDate < today;
                                    const href = `/business/purchase-orders/${po.id}`;
                                    return (
                                        <tr
                                            key={po.id}
                                            onClick={() => router.push(href)}
                                            className="cursor-pointer transition-colors hover:bg-surface-hover/50"
                                        >
                                            <td className="px-4 py-2 font-mono" style={TNUM}>
                                                <Link
                                                    href={href}
                                                    onClick={(e) => e.stopPropagation()}
                                                    className="text-primary hover:text-primary-hover"
                                                >
                                                    {po.poNo}
                                                </Link>
                                            </td>
                                            <td className="max-w-xs truncate px-4 py-2 text-foreground">{po.vendorName ?? '—'}</td>
                                            <td className="whitespace-nowrap px-4 py-2 font-mono text-foreground-secondary" style={TNUM}>{po.orderDate}</td>
                                            <td className="whitespace-nowrap px-4 py-2 font-mono text-foreground-secondary" style={TNUM}>
                                                {po.expectedDate ?? '—'}
                                                {late && <span className="ml-2 font-sans text-xs text-warning">Late</span>}
                                            </td>
                                            <td className="px-4 py-2"><PurchaseOrderStateBadge state={po.state} /></td>
                                            <td className="px-4 py-2 text-right font-mono text-foreground" style={TNUM}>
                                                {formatCurrency(po.total, po.currency)}
                                            </td>
                                            <td className="px-4 py-2 text-right font-mono text-foreground-secondary" style={TNUM}>
                                                {isOpen(po) ? formatCurrency(po.openAmount, po.currency) : '—'}
                                            </td>
                                        </tr>
                                    );
                                })}
                            </tbody>
                        </table>
                    </div>
                )}
            </div>
        </div>
    );
}
