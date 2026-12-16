'use client';

import { use, useCallback, useEffect, useMemo, useState } from 'react';
import { useRouter } from 'next/navigation';
import Link from 'next/link';
import { PageHeader } from '@/components/ui/PageHeader';
import type { ActionMenuItem } from '@/components/ui/ActionMenu';
import { AccountSelector } from '@/components/ui/AccountSelector';
import { ConfirmationDialog } from '@/components/ui/ConfirmationDialog';
import { Tip } from '@/components/ui/Tooltip';
import { Field, FieldGrid, INPUT, LABEL, TEXTAREA, TNUM } from '@/components/ui/form';
import { BillPurchaseOrderModal } from '@/components/business/BillPurchaseOrderModal';
import { ItemSelector } from '@/components/business/ItemSelector';
import { OwnerSelector } from '@/components/business/OwnerSelector';
import { PurchaseOrderStateBadge } from '@/components/business/PurchaseOrderStateBadge';
import { todayIso, type ItemDTO } from '@/components/business/inventory-ui';
import { useToast } from '@/contexts/ToastContext';
import { useCurrentUser, READONLY_TOOLTIP } from '@/hooks/useCurrentUser';
import { extractErrorMessage } from '@/lib/api-error';
import { formatCurrency } from '@/lib/format';
import {
    nextPurchaseOrderNo,
    purchaseOrderLineAmount,
    purchaseOrderPrintHtml,
    purchaseOrderTotal,
    type PurchaseOrderDocument,
    type PurchaseOrderStatus,
    type PurchaseOrderView,
} from '@/lib/business/purchase-orders-core';

const CELL = 'w-full rounded-md border border-border bg-background px-2 py-1 text-[13px] leading-4 text-foreground outline-none transition-colors hover:border-border-hover focus:border-primary disabled:opacity-60';
const SECONDARY = 'whitespace-nowrap rounded-lg border border-border px-4 py-2 text-sm text-foreground transition-colors hover:bg-surface-hover disabled:cursor-not-allowed disabled:opacity-50';
const PRIMARY = 'whitespace-nowrap rounded-lg bg-primary px-4 py-2 text-sm text-primary-foreground transition-colors hover:bg-primary-hover disabled:cursor-not-allowed disabled:bg-primary/50';

/** Purchases land on an expense, or on an asset for stock and equipment. */
const LINE_ACCOUNT_TYPES = ['EXPENSE', 'ASSET'];

interface LineDraft {
    key: string;
    id?: number;
    itemId: number | null;
    description: string;
    quantity: string;
    unitCost: string;
    accountGuid: string;
    billedQuantity: number;
}

interface FormState {
    poNo: string;
    vendorGuid: string;
    orderDate: string;
    expectedDate: string;
    shipTo: string;
    terms: string;
    notes: string;
    internalMemo: string;
    lines: LineDraft[];
}

let lineSeq = 0;
const emptyLine = (): LineDraft => ({
    key: `new-${++lineSeq}`,
    itemId: null,
    description: '',
    quantity: '1',
    unitCost: '',
    accountGuid: '',
    billedQuantity: 0,
});

const emptyForm = (): FormState => ({
    poNo: '',
    vendorGuid: '',
    orderDate: todayIso(),
    expectedDate: '',
    shipTo: '',
    terms: '',
    notes: '',
    internalMemo: '',
    lines: [emptyLine()],
});

const formFromOrder = (po: PurchaseOrderView): FormState => ({
    poNo: po.poNo,
    vendorGuid: po.vendorGuid,
    orderDate: po.orderDate,
    expectedDate: po.expectedDate ?? '',
    shipTo: po.shipTo ?? '',
    terms: po.terms ?? '',
    notes: po.notes ?? '',
    internalMemo: po.internalMemo ?? '',
    lines: po.lines.map((l) => ({
        key: `line-${l.id}`,
        id: l.id,
        itemId: l.itemId,
        description: l.description,
        quantity: String(l.quantity),
        unitCost: String(l.unitCost),
        accountGuid: l.accountGuid ?? '',
        billedQuantity: l.billedQuantity,
    })),
});

const isBlank = (l: LineDraft) =>
    l.id === undefined && l.itemId === null && !l.description.trim() && !l.accountGuid && !l.unitCost.trim();

const num = (s: string) => {
    const n = Number(s);
    return s.trim() !== '' && Number.isFinite(n) ? n : 0;
};

async function request(url: string, init: RequestInit | undefined, fallback: string) {
    const res = await fetch(url, init);
    const data = await res.json().catch(() => null);
    if (!res.ok) throw new Error(extractErrorMessage(data, fallback));
    return data;
}

const json = (method: string, body: unknown): RequestInit => ({
    method,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
});

export default function PurchaseOrderPage({ params }: { params: Promise<{ id: string }> }) {
    const { id } = use(params);
    const isNew = id === 'new';
    const router = useRouter();
    const { success, error } = useToast();
    const { isReadonly } = useCurrentUser();

    const [order, setOrder] = useState<PurchaseOrderView | null>(null);
    const [form, setForm] = useState<FormState>(emptyForm);
    const [dirty, setDirty] = useState(false);
    const [loading, setLoading] = useState(!isNew);
    const [loadError, setLoadError] = useState<string | null>(null);
    const [busy, setBusy] = useState(false);
    const [items, setItems] = useState<ItemDTO[]>([]);
    const [vendorCurrency, setVendorCurrency] = useState('USD');
    const [nextNo, setNextNo] = useState('');
    const [billing, setBilling] = useState(false);
    const [shareUrl, setShareUrl] = useState<string | null>(null);
    const [confirm, setConfirm] = useState<'delete' | 'cancel' | 'unshare' | null>(null);

    const show = useCallback((po: PurchaseOrderView) => {
        setOrder(po);
        setForm(formFromOrder(po));
        setVendorCurrency(po.currency);
        setDirty(false);
    }, []);

    useEffect(() => {
        let cancelled = false;
        if (isNew) {
            // Continue the book's own numbering, and ship to the same place as last time.
            fetch('/api/business/purchase-orders')
                .then((res) => (res.ok ? res.json() : { purchaseOrders: [] }))
                .then((data: { purchaseOrders?: PurchaseOrderView[] }) => {
                    if (cancelled) return;
                    const byAge = [...(data.purchaseOrders ?? [])].sort((a, b) => a.id - b.id);
                    setNextNo(nextPurchaseOrderNo(byAge.map((po) => po.poNo)));
                    const shipTo = byAge.at(-1)?.shipTo;
                    if (shipTo) setForm((f) => (f.shipTo ? f : { ...f, shipTo }));
                })
                .catch(() => {});
        } else {
            request(`/api/business/purchase-orders/${id}`, undefined, 'Failed to load the purchase order')
                .then((data) => { if (!cancelled) show(data.purchaseOrder); })
                .catch((err) => { if (!cancelled) setLoadError(err.message); })
                .finally(() => { if (!cancelled) setLoading(false); });
        }
        return () => { cancelled = true; };
    }, [id, isNew, show]);

    // The item column only appears for books that keep items.
    useEffect(() => {
        let cancelled = false;
        fetch('/api/inventory/items')
            .then((res) => (res.ok ? res.json() : { items: [] }))
            .then((data: { items?: ItemDTO[] }) => {
                if (!cancelled) setItems(Array.isArray(data.items) ? data.items : []);
            })
            .catch(() => {});
        return () => { cancelled = true; };
    }, []);

    // Unsaved edits are easy to lose to a closed tab.
    useEffect(() => {
        if (!dirty) return;
        const warn = (e: BeforeUnloadEvent) => e.preventDefault();
        window.addEventListener('beforeunload', warn);
        return () => window.removeEventListener('beforeunload', warn);
    }, [dirty]);

    const editable = !isReadonly && (isNew || order?.status === 'draft' || order?.status === 'sent');
    const hasBills = (order?.bills.length ?? 0) > 0;
    const showItems = items.length > 0;
    const fraction = order?.currencyFraction ?? 100;
    const money = (n: number) => formatCurrency(n, vendorCurrency);

    const total = useMemo(
        () => purchaseOrderTotal(
            form.lines.map((l) => ({ quantity: num(l.quantity), unitCost: num(l.unitCost) })),
            fraction,
        ),
        [form.lines, fraction],
    );

    const patch = (p: Partial<FormState>) => {
        setForm((f) => ({ ...f, ...p }));
        setDirty(true);
    };
    const patchLine = (key: string, p: Partial<LineDraft>) => {
        setForm((f) => ({ ...f, lines: f.lines.map((l) => (l.key === key ? { ...l, ...p } : l)) }));
        setDirty(true);
    };
    const removeLine = (key: string) => {
        setForm((f) => {
            const lines = f.lines.filter((l) => l.key !== key);
            return { ...f, lines: lines.length > 0 ? lines : [emptyLine()] };
        });
        setDirty(true);
    };
    const pickItem = (line: LineDraft, item: ItemDTO) => patchLine(line.key, {
        itemId: item.id,
        description: item.name,
        unitCost: line.unitCost || (item.avgCost > 0 ? String(Math.round(item.avgCost * 1e6) / 1e6) : ''),
        // Receiving stock does not post to the ledger, so the bill itself has to
        // land on the item's inventory asset.
        accountGuid: item.assetAccountGuid ?? line.accountGuid,
    });

    const run = async (action: () => Promise<void>) => {
        setBusy(true);
        try {
            await action();
        } catch (err) {
            error(err instanceof Error ? err.message : 'Something went wrong');
        } finally {
            setBusy(false);
        }
    };

    const save = () => run(async () => {
        const lines = form.lines.filter((l) => !isBlank(l));
        if (!form.vendorGuid) throw new Error('Choose a vendor');
        if (lines.length === 0) throw new Error('Add at least one line');
        const payload = {
            poNo: form.poNo || undefined,
            vendorGuid: form.vendorGuid,
            orderDate: form.orderDate || undefined,
            expectedDate: form.expectedDate || null,
            shipTo: form.shipTo,
            terms: form.terms,
            notes: form.notes,
            internalMemo: form.internalMemo,
            lines: lines.map((l) => ({
                id: l.id,
                itemId: l.itemId,
                description: l.description,
                quantity: num(l.quantity),
                unitCost: num(l.unitCost),
                accountGuid: l.accountGuid || null,
            })),
        };
        const data = await request(
            isNew ? '/api/business/purchase-orders' : `/api/business/purchase-orders/${id}`,
            json(isNew ? 'POST' : 'PUT', payload),
            'Failed to save the purchase order',
        );
        success(isNew ? `Purchase order ${data.purchaseOrder.poNo} created` : 'Purchase order saved');
        show(data.purchaseOrder);
        if (isNew) router.replace(`/business/purchase-orders/${data.purchaseOrder.id}`);
    });

    const setStatus = (status: PurchaseOrderStatus, message: string) => run(async () => {
        const data = await request(
            `/api/business/purchase-orders/${id}`,
            json('PUT', { status }),
            'Failed to change the status',
        );
        success(message);
        show(data.purchaseOrder);
    });

    const copyLink = () => run(async () => {
        const data = await request(
            `/api/business/purchase-orders/${id}/share`, { method: 'POST' }, 'Failed to create the link',
        );
        const url = `${window.location.origin}${data.share.path}`;
        setShareUrl(url);
        // The clipboard is unavailable over plain http; the link stays on screen either way.
        const copied = await navigator.clipboard?.writeText(url).then(() => true, () => false);
        if (copied) success('Vendor link copied');
    });

    const unshare = () => run(async () => {
        await request(
            `/api/business/purchase-orders/${id}/share`, { method: 'DELETE' }, 'Failed to turn off the link',
        );
        setShareUrl(null);
        success('The vendor link no longer works');
    });

    const remove = () => run(async () => {
        await request(`/api/business/purchase-orders/${id}`, { method: 'DELETE' }, 'Failed to delete the order');
        success(`Purchase order ${order?.poNo} deleted`);
        router.push('/business/purchase-orders');
    });

    const print = () => {
        // Opened before the fetch: browsers block windows opened after an await.
        const win = window.open('', '_blank', 'width=800,height=900');
        if (!win) {
            error('Allow pop-ups for this site to print');
            return;
        }
        run(async () => {
            try {
                const data: { document: PurchaseOrderDocument } = await request(
                    `/api/business/purchase-orders/${id}?document=1`, undefined, 'Failed to prepare the document',
                );
                win.document.write(purchaseOrderPrintHtml(data.document));
                win.document.close();
                win.focus();
                win.print();
            } finally {
                win.close();
            }
        });
    };

    if (loading) {
        return (
            <div className="flex items-center justify-center gap-3 p-12">
                <div className="h-5 w-5 animate-spin rounded-full border-2 border-primary/30 border-t-primary" />
                <span className="text-foreground-secondary">Loading purchase order...</span>
            </div>
        );
    }
    if (loadError || (!isNew && !order)) {
        return (
            <div className="space-y-3 p-12 text-center">
                <p className="text-error" role="alert">{loadError ?? 'Purchase order not found'}</p>
                <Link href="/business/purchase-orders" className="text-sm text-primary hover:text-primary-hover">
                    All purchase orders
                </Link>
            </div>
        );
    }

    const blocked = isReadonly ? READONLY_TOOLTIP : dirty ? 'Save your changes first' : undefined;
    const menu: ActionMenuItem[] = [];
    if (order) {
        const locked = busy || dirty;
        menu.push({ label: 'Print or save as PDF', onSelect: print, disabled: locked });
        if (!isReadonly) {
            menu.push({ label: 'Copy vendor link', onSelect: copyLink, disabled: locked });
            menu.push({ label: 'Turn off vendor link', onSelect: () => setConfirm('unshare'), disabled: locked });
            if (order.status === 'sent') {
                if (!hasBills) {
                    menu.push({ label: 'Back to draft', onSelect: () => setStatus('draft', 'Moved back to draft'), disabled: locked });
                }
                menu.push({ label: 'Close order', onSelect: () => setStatus('closed', 'Order closed'), disabled: locked });
            }
            if ((order.status === 'draft' || order.status === 'sent') && !hasBills) {
                menu.push({ label: 'Cancel order', onSelect: () => setConfirm('cancel'), disabled: locked });
            }
            if (!hasBills) {
                menu.push({ label: 'Delete', onSelect: () => setConfirm('delete'), destructive: true, disabled: locked });
            }
        }
    }

    const reopen = order?.status === 'closed'
        ? () => setStatus('sent', 'Order reopened')
        : order?.status === 'cancelled'
            ? () => setStatus('draft', 'Order reopened as a draft')
            : null;

    return (
        <div className="space-y-4">
            <div className="flex items-center gap-3">
                <Link
                    href="/business/purchase-orders"
                    className="text-sm text-foreground-secondary transition-colors hover:text-foreground"
                >
                    ← Purchase orders
                </Link>
                {order && <PurchaseOrderStateBadge state={order.state} />}
            </div>
            <PageHeader
                title={order ? `Purchase order ${order.poNo}` : 'New purchase order'}
                subtitle={order?.vendorName ?? undefined}
                menuActions={menu}
                actions={
                    <>
                        {editable && (isNew || dirty) && (
                            <button type="button" onClick={save} disabled={busy} className={PRIMARY}>
                                {busy ? 'Saving...' : isNew ? 'Create order' : 'Save changes'}
                            </button>
                        )}
                        {order?.status === 'draft' && (
                            <Tip content={blocked}>
                                <button
                                    type="button"
                                    onClick={() => setStatus('sent', 'Marked as sent')}
                                    disabled={busy || Boolean(blocked)}
                                    className={SECONDARY}
                                >
                                    Mark as sent
                                </button>
                            </Tip>
                        )}
                        {(order?.state === 'sent' || order?.state === 'partial') && (
                            <Tip content={blocked}>
                                <button
                                    type="button"
                                    onClick={() => setBilling(true)}
                                    disabled={busy || Boolean(blocked)}
                                    className={dirty ? SECONDARY : PRIMARY}
                                >
                                    Create bill
                                </button>
                            </Tip>
                        )}
                        {reopen && (
                            <Tip content={isReadonly ? READONLY_TOOLTIP : undefined}>
                                <button type="button" onClick={reopen} disabled={busy || isReadonly} className={SECONDARY}>
                                    Reopen
                                </button>
                            </Tip>
                        )}
                    </>
                }
            />

            {shareUrl && (
                <div className="rounded-lg border border-border bg-surface p-4">
                    <Field label="Vendor link">
                        <input
                            type="text"
                            readOnly
                            value={shareUrl}
                            onFocus={(e) => e.target.select()}
                            className={`${INPUT} font-mono`}
                        />
                    </Field>
                    <p className="mt-2 text-xs text-foreground-muted">
                        Anyone with this link can see the order. It always shows the latest saved version.
                    </p>
                </div>
            )}

            {/* min-w-0: a fieldset otherwise grows to fit the line table and pushes the page sideways on phones. */}
            <fieldset disabled={!editable || busy} className="min-w-0 space-y-4">
                <div className="rounded-lg border border-border bg-surface p-4">
                    <FieldGrid>
                        <div>
                            <span className={LABEL}>Vendor</span>
                            <OwnerSelector
                                kind="vendor"
                                value={form.vendorGuid}
                                onChange={(guid, owner) => {
                                    patch({ vendorGuid: guid });
                                    setVendorCurrency(owner.currency);
                                }}
                                disabled={!editable || hasBills}
                            />
                        </div>
                        <Field label="Order date">
                            <input
                                type="date"
                                value={form.orderDate}
                                onChange={(e) => patch({ orderDate: e.target.value })}
                                className={`${INPUT} font-mono`}
                                style={TNUM}
                            />
                        </Field>
                        <Field label="Expected by">
                            <input
                                type="date"
                                value={form.expectedDate}
                                onChange={(e) => patch({ expectedDate: e.target.value })}
                                className={`${INPUT} font-mono`}
                                style={TNUM}
                            />
                        </Field>
                        <Field label="Order number">
                            <input
                                type="text"
                                value={form.poNo}
                                maxLength={50}
                                onChange={(e) => patch({ poNo: e.target.value })}
                                placeholder={isNew ? nextNo || 'Automatic' : undefined}
                                className={`${INPUT} font-mono`}
                                style={TNUM}
                            />
                        </Field>
                        <Field label="Terms">
                            <input
                                type="text"
                                value={form.terms}
                                onChange={(e) => patch({ terms: e.target.value })}
                                placeholder="e.g. Net 30"
                                className={INPUT}
                            />
                        </Field>
                        <Field label="Ship to">
                            <textarea
                                rows={3}
                                value={form.shipTo}
                                onChange={(e) => patch({ shipTo: e.target.value })}
                                className={TEXTAREA}
                            />
                        </Field>
                    </FieldGrid>
                </div>

                <div className="overflow-hidden rounded-lg border border-border bg-surface">
                    {/* relative: contains the visually hidden header label, which would otherwise widen the page. */}
                    <div className="relative overflow-x-auto">
                        <table className="w-full min-w-[1000px] text-left text-[13px]">
                            <thead>
                                <tr className="bg-background-secondary/50 text-xs uppercase tracking-widest text-foreground-secondary">
                                    {showItems && <th className="w-40 px-2 py-2 font-semibold">Item</th>}
                                    <th className="px-2 py-2 font-semibold">Description</th>
                                    <th className="w-52 px-2 py-2 font-semibold">Account</th>
                                    <th className="w-24 px-2 py-2 text-right font-semibold">Qty</th>
                                    <th className="w-28 px-2 py-2 text-right font-semibold">Unit cost</th>
                                    <th className="w-28 px-2 py-2 text-right font-semibold">Amount</th>
                                    {hasBills && <th className="w-20 px-2 py-2 text-right font-semibold">Billed</th>}
                                    {editable && <th className="w-10 px-1 py-2"><span className="sr-only">Remove</span></th>}
                                </tr>
                            </thead>
                            <tbody className="divide-y divide-border">
                                {form.lines.map((l, i) => (
                                    <tr key={l.key} className="align-top">
                                        {showItems && (
                                            <td className="px-2 py-1.5">
                                                <ItemSelector
                                                    value={l.itemId}
                                                    onChange={(_, item) => pickItem(l, item)}
                                                    items={items}
                                                    placeholder="None"
                                                    disabled={!editable}
                                                    compact
                                                />
                                            </td>
                                        )}
                                        <td className="px-2 py-1.5">
                                            <input
                                                type="text"
                                                value={l.description}
                                                onChange={(e) => patchLine(l.key, { description: e.target.value })}
                                                aria-label={`Line ${i + 1} description`}
                                                className={CELL}
                                            />
                                        </td>
                                        <td className="px-2 py-1.5">
                                            <AccountSelector
                                                value={l.accountGuid}
                                                onChange={(guid) => patchLine(l.key, { accountGuid: guid })}
                                                accountTypes={LINE_ACCOUNT_TYPES}
                                                ariaLabel={`Line ${i + 1} account`}
                                                disabled={!editable}
                                                compact
                                            />
                                        </td>
                                        <td className="px-2 py-1.5">
                                            <input
                                                type="number"
                                                min={l.billedQuantity || 0}
                                                step="any"
                                                value={l.quantity}
                                                onChange={(e) => patchLine(l.key, { quantity: e.target.value })}
                                                aria-label={`Line ${i + 1} quantity`}
                                                className={`${CELL} text-right font-mono`}
                                                style={TNUM}
                                            />
                                        </td>
                                        <td className="px-2 py-1.5">
                                            <input
                                                type="number"
                                                step="any"
                                                value={l.unitCost}
                                                onChange={(e) => patchLine(l.key, { unitCost: e.target.value })}
                                                placeholder="0.00"
                                                aria-label={`Line ${i + 1} unit cost`}
                                                className={`${CELL} text-right font-mono`}
                                                style={TNUM}
                                            />
                                        </td>
                                        <td className="whitespace-nowrap px-2 py-2.5 text-right font-mono text-foreground" style={TNUM}>
                                            {money(purchaseOrderLineAmount(num(l.quantity), num(l.unitCost), fraction))}
                                        </td>
                                        {hasBills && (
                                            <td className="whitespace-nowrap px-2 py-2.5 text-right font-mono text-foreground-secondary" style={TNUM}>
                                                {l.billedQuantity}
                                            </td>
                                        )}
                                        {editable && (
                                            <td className="px-1 py-1.5 text-center">
                                                <Tip content={l.billedQuantity > 0 ? 'Already on a bill' : 'Remove line'}>
                                                    <button
                                                        type="button"
                                                        onClick={() => removeLine(l.key)}
                                                        disabled={l.billedQuantity > 0}
                                                        aria-label={`Remove line ${i + 1}`}
                                                        className="rounded-md px-2 text-lg leading-6 text-foreground-muted transition-colors hover:text-error disabled:opacity-30"
                                                    >
                                                        ×
                                                    </button>
                                                </Tip>
                                            </td>
                                        )}
                                    </tr>
                                ))}
                            </tbody>
                        </table>
                    </div>
                    <div className="flex flex-wrap items-center justify-between gap-3 border-t border-border px-4 py-3">
                        {editable ? (
                            <button
                                type="button"
                                onClick={() => { setForm((f) => ({ ...f, lines: [...f.lines, emptyLine()] })); setDirty(true); }}
                                className="text-sm text-primary transition-colors hover:text-primary-hover"
                            >
                                + Add line
                            </button>
                        ) : <span />}
                        <div className="text-sm text-foreground-secondary">
                            Total{' '}
                            <span className="ml-2 font-mono text-base font-semibold text-foreground" style={TNUM}>{money(total)}</span>
                        </div>
                    </div>
                </div>

                <div className="rounded-lg border border-border bg-surface p-4">
                    <FieldGrid cols={2}>
                        <Field label="Notes for the vendor">
                            <textarea rows={3} value={form.notes} onChange={(e) => patch({ notes: e.target.value })} className={TEXTAREA} />
                        </Field>
                        <Field label="Internal memo (never shown to the vendor)">
                            <textarea rows={3} value={form.internalMemo} onChange={(e) => patch({ internalMemo: e.target.value })} className={TEXTAREA} />
                        </Field>
                    </FieldGrid>
                </div>
            </fieldset>

            {order && hasBills && (
                <section className="rounded-lg border border-border bg-surface p-4">
                    <h2 className="text-sm font-semibold text-foreground">Bills from this order</h2>
                    <ul className="mt-2 divide-y divide-border">
                        {order.bills.map((b) => (
                            <li key={b.guid} className="flex flex-wrap items-center gap-x-4 gap-y-1 py-2 text-sm">
                                <Link href={`/business/invoices/${b.guid}`} className="font-mono text-primary hover:text-primary-hover">
                                    {b.id}
                                </Link>
                                <span className="font-mono text-foreground-secondary" style={TNUM}>{b.date ?? '—'}</span>
                                <span className="text-foreground-secondary">{b.posted ? 'Posted' : 'Draft'}</span>
                            </li>
                        ))}
                    </ul>
                    {order.state === 'partial' && (
                        <p className="mt-2 text-sm text-foreground-secondary">
                            Still to be billed:{' '}
                            <span className="font-mono text-foreground" style={TNUM}>{money(order.openAmount)}</span>
                        </p>
                    )}
                </section>
            )}

            {order && billing && (
                <BillPurchaseOrderModal
                    order={order}
                    onClose={() => setBilling(false)}
                    onCreated={(billGuid) => {
                        success('Draft bill created. Check it, then post it.');
                        router.push(`/business/invoices/${billGuid}`);
                    }}
                />
            )}

            <ConfirmationDialog
                isOpen={confirm !== null}
                title={confirm === 'delete' ? 'Delete purchase order' : confirm === 'cancel' ? 'Cancel purchase order' : 'Turn off vendor link'}
                message={
                    confirm === 'delete'
                        ? `Delete purchase order ${order?.poNo}? This cannot be undone.`
                        : confirm === 'cancel'
                            ? `Cancel purchase order ${order?.poNo}? It stays in the list and you can reopen it. The vendor is not told automatically.`
                            : 'Anyone who already has the link will stop seeing this order. You can create a new link later.'
                }
                confirmLabel={confirm === 'delete' ? 'Delete' : confirm === 'cancel' ? 'Cancel order' : 'Turn off'}
                cancelLabel="Keep it"
                confirmVariant={confirm === 'delete' ? 'danger' : 'warning'}
                defaultFocus="cancel"
                isLoading={busy}
                onCancel={() => setConfirm(null)}
                onConfirm={async () => {
                    const action = confirm;
                    if (action === 'delete') await remove();
                    else if (action === 'cancel') await setStatus('cancelled', 'Order cancelled');
                    else await unshare();
                    setConfirm(null);
                }}
            />
        </div>
    );
}
