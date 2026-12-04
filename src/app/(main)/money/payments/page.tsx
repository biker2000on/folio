'use client';

import Link from 'next/link';
import { useEffect, useMemo, useState } from 'react';
import { formatCurrency } from '@/lib/format';
import { COMBINED_GUID } from '@/lib/forecast';
import { MONEY_DISPLAY_EPSILON } from '@/lib/tolerances';
import {
    addDays,
    daysBetween,
    projectPayments,
    type AmountBasis,
    type CardChoice,
    type UpcomingPaymentsData,
} from '@/lib/upcoming-payments';
import { PageHeader } from '@/components/ui/PageHeader';
import { StatCard, StatGrid } from '@/components/ui/StatCard';
import { Tip } from '@/components/ui/Tooltip';
import { inputClass } from '@/components/ui/form';
import { Panel, Segmented } from '@/components/investments/ui';
import ForecastChart from '../../tools/cash-flow-forecast/ForecastChart';

const TNUM = { fontFeatureSettings: "'tnum'" } as const;
const STALE_DAYS = 7;

const BASIS: Record<AmountBasis, { label: string; hint: string }> = {
    statement: { label: 'statement', hint: 'Card balance on the estimated closing date, less payments since.' },
    projected: { label: 'estimate', hint: 'This statement has not closed yet. Balance today plus typical spending until it does.' },
    typical: { label: 'typical', hint: 'Based on the last three payments.' },
};

function shortDate(date: string): string {
    const [y, m, d] = date.split('-').map(Number);
    return new Date(y, m - 1, d).toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
}

export default function UpcomingPaymentsPage() {
    const [data, setData] = useState<UpcomingPaymentsData | null>(null);
    const [error, setError] = useState<string | null>(null);
    const [choices, setChoices] = useState<Record<string, CardChoice>>({});
    const [minimumInput, setMinimumInput] = useState('0');
    const [chartAccount, setChartAccount] = useState<string | null>(null);

    useEffect(() => {
        let cancelled = false;
        fetch('/api/money/payments')
            .then(async res => {
                const body = await res.json().catch(() => null);
                if (!res.ok) throw new Error(body?.error || `Request failed (${res.status})`);
                if (!cancelled) setData(body);
            })
            .catch(err => {
                if (!cancelled) setError(err instanceof Error ? err.message : 'Request failed');
            });
        return () => { cancelled = true; };
    }, []);

    const minimum = Number.parseFloat(minimumInput) || 0;
    const projection = useMemo(
        () => (data ? projectPayments(data, choices, minimum) : null),
        [data, choices, minimum],
    );

    const header = (
        <PageHeader
            title="Upcoming Payments"
            subtitle="Card autopays and bills for the next 60 days, and what they leave in the account."
        />
    );

    if (error || !data || !projection) {
        return (
            <div className="mx-auto max-w-[1400px] space-y-6">
                {header}
                {error ? (
                    <p className="rounded-lg border border-error/30 bg-surface p-4 text-sm text-error">
                        Failed to load upcoming payments: {error}
                    </p>
                ) : (
                    <p className="text-sm text-foreground-muted">Loading payments…</p>
                )}
            </div>
        );
    }

    const { payments, forecasts } = projection;
    const cards = new Map(data.cards.map(card => [card.guid, card]));
    const accountNames = new Map(data.accounts.map(account => [account.guid, account.name]));
    const monthEnd = addDays(data.today, 30);
    const dueSoon = payments.filter(p => p.date <= monthEnd).reduce((sum, p) => sum + p.amount, 0);
    const extra = payments.filter(p => p.adjustable).reduce((sum, p) => sum + p.amount - p.baseAmount, 0);
    const warnings = Object.values(forecasts)
        .flatMap(forecast => forecast.warnings)
        .filter((w, i, all) => w.accountGuid !== COMBINED_GUID
            && all.findIndex(other => other.accountGuid === w.accountGuid) === i);
    const stale = data.accounts.filter(a => daysBetween(a.lastActivity, data.today) > STALE_DAYS);

    // Chart the account with the most leaving it until another is picked.
    const outflow = (guid: string) =>
        payments.reduce((sum, p) => (p.accountGuid === guid ? sum + p.amount : sum), 0);
    const charted = data.accounts.find(a => a.guid === chartAccount)
        ?? [...data.accounts].sort((a, b) => outflow(b.guid) - outflow(a.guid))[0];
    const forecast = charted ? forecasts[charted.guid] : undefined;
    const lowest = forecast?.series.reduce((low, point) => (point.combined < low.combined ? point : low));

    const setChoice = (cardGuid: string, choice: CardChoice) =>
        setChoices(current => ({ ...current, [cardGuid]: choice }));

    return (
        <div className="mx-auto max-w-[1400px] space-y-6">
            {header}

            {payments.length === 0 || !charted || !forecast || !lowest ? (
                <Panel>
                    <p className="text-sm text-foreground-secondary">
                        No regular payments found. A card or bill appears here after three payments on about the same
                        day each month.
                    </p>
                </Panel>
            ) : (
                <>
                    <StatGrid cols={4}>
                        <StatCard label="Due in 30 days" value={formatCurrency(dueSoon)} />
                        <StatCard
                            label="Extra planned"
                            value={formatCurrency(extra)}
                            sub="Beyond autopay"
                        />
                        <StatCard label="Balance now" value={formatCurrency(charted.balance)} sub={charted.name} />
                        <StatCard
                            label="Lowest balance"
                            value={formatCurrency(lowest.combined)}
                            sub={`${charted.name}, ${shortDate(lowest.date)}`}
                            tone={lowest.combined < 0 ? 'negative' : lowest.combined < minimum ? 'warning' : undefined}
                        />
                    </StatGrid>

                    {(warnings.length > 0 || stale.length > 0) && (
                        <ul className="space-y-1.5 rounded-lg border border-warning/40 bg-surface p-4 text-sm text-foreground">
                            {warnings.map(w => (
                                <li key={w.accountGuid}>
                                    <span className="font-medium">{w.accountName}</span>{' '}
                                    {w.alreadyBelow ? 'is below' : 'drops below'} {formatCurrency(minimum)} on{' '}
                                    {shortDate(w.date)} ({formatCurrency(w.projectedBalance)}).
                                </li>
                            ))}
                            {stale.map(a => (
                                <li key={a.guid} className="text-foreground-secondary">
                                    {a.name} has nothing recorded since {shortDate(a.lastActivity)}, so its balance may
                                    be out of date.
                                </li>
                            ))}
                        </ul>
                    )}

                    <Panel
                        title="Projected balance"
                        subtitle="Includes regular deposits and everyday spending"
                        actions={
                            <>
                                {data.accounts.length > 1 && (
                                    <Segmented
                                        ariaLabel="Account"
                                        options={data.accounts.map(a => ({ value: a.guid, label: a.name }))}
                                        value={charted.guid}
                                        onChange={setChartAccount}
                                    />
                                )}
                                <label className="flex items-center gap-2 whitespace-nowrap text-xs text-foreground-secondary">
                                    Warn below $
                                    <input
                                        type="number"
                                        step="100"
                                        value={minimumInput}
                                        onChange={e => setMinimumInput(e.target.value)}
                                        className={inputClass({ extra: 'max-w-28 font-mono' })}
                                        style={TNUM}
                                    />
                                </label>
                            </>
                        }
                    >
                        <ForecastChart
                            series={forecast.series}
                            accounts={forecast.accounts}
                            threshold={minimum}
                            showPerAccount={false}
                            label={charted.name}
                        />
                    </Panel>

                    <Panel
                        title="Payments"
                        subtitle="Change a card's next payment to see the effect. This only plans: make the extra payment with the card issuer."
                        flush
                    >
                        <div className="overflow-x-auto">
                            <table className="w-full text-sm max-sm:block">
                                <thead className="max-sm:hidden">
                                    <tr className="border-b border-border text-left text-xs uppercase tracking-wide text-foreground-muted">
                                        <th className="px-4 py-2 font-medium sm:px-5">Date</th>
                                        <th className="px-4 py-2 font-medium">Payment</th>
                                        <th className="px-4 py-2 font-medium">From</th>
                                        <th className="px-4 py-2 text-right font-medium">Amount</th>
                                        <th className="px-4 py-2 text-right font-medium sm:px-5">Balance after</th>
                                    </tr>
                                </thead>
                                <tbody className="max-sm:block">
                                    {payments.map(payment => {
                                        const card = payment.cardGuid ? cards.get(payment.cardGuid) : undefined;
                                        const choice = card ? choices[card.guid] ?? 'statement' : 'statement';
                                        const payExtra = payment.amount - payment.baseAmount;
                                        return (
                                            <tr key={payment.key} className="border-b border-border/50 align-top last:border-b-0 max-sm:grid max-sm:grid-cols-2 max-sm:py-2">
                                                <td className="whitespace-nowrap px-4 py-3 font-mono text-foreground-secondary max-sm:order-1 max-sm:py-1 sm:px-5" style={TNUM}>
                                                    {shortDate(payment.date)}
                                                    {payment.pending && (
                                                        <span className="block font-sans text-xs text-warning">not recorded yet</span>
                                                    )}
                                                </td>
                                                <td className="px-4 py-3 text-foreground max-sm:order-3 max-sm:col-span-2 max-sm:py-1">
                                                    {card ? (
                                                        <Link href={`/accounts/${card.guid}`} className="hover:text-primary">
                                                            {payment.description}
                                                        </Link>
                                                    ) : payment.description}
                                                    {card && payment.adjustable && (
                                                        <div className="mt-2 flex flex-wrap items-center gap-2">
                                                            <Segmented
                                                                ariaLabel={`Amount to pay on ${card.name}`}
                                                                options={[
                                                                    { value: 'statement', label: 'Autopay' },
                                                                    ...(card.typicalAmount === null
                                                                        ? [{ value: 'balance', label: 'Full balance' }]
                                                                        : []),
                                                                    { value: 'custom', label: 'Other' },
                                                                ]}
                                                                value={typeof choice === 'number' ? 'custom' : choice}
                                                                onChange={value => setChoice(
                                                                    card.guid,
                                                                    value === 'custom' ? payment.amount : value as CardChoice,
                                                                )}
                                                            />
                                                            {typeof choice === 'number' && (
                                                                <input
                                                                    type="number"
                                                                    min="0"
                                                                    step="any"
                                                                    aria-label={`Total to pay on ${card.name}`}
                                                                    value={choice || ''}
                                                                    onChange={e => setChoice(card.guid, Number(e.target.value) || 0)}
                                                                    className={inputClass({ extra: 'max-w-32 font-mono' })}
                                                                    style={TNUM}
                                                                />
                                                            )}
                                                        </div>
                                                    )}
                                                </td>
                                                <td className="px-4 py-3 text-foreground-secondary max-sm:order-4 max-sm:py-1">
                                                    {accountNames.get(payment.accountGuid)}
                                                    {card && !card.fundingKnown && (
                                                        <span className="block text-xs text-foreground-muted">assumed</span>
                                                    )}
                                                </td>
                                                <td className="whitespace-nowrap px-4 py-3 text-right font-mono text-foreground max-sm:order-2 max-sm:py-1" style={TNUM}>
                                                    {formatCurrency(payment.amount)}
                                                    <span className="block font-sans text-xs text-foreground-muted">
                                                        {Math.abs(payExtra) >= MONEY_DISPLAY_EPSILON ? (
                                                            `${formatCurrency(Math.abs(payExtra))} ${payExtra > 0 ? 'extra' : 'less'}`
                                                        ) : (
                                                            <Tip content={BASIS[payment.basis].hint}>
                                                                <span tabIndex={0}>{BASIS[payment.basis].label}</span>
                                                            </Tip>
                                                        )}
                                                    </span>
                                                </td>
                                                <td
                                                    className={`whitespace-nowrap px-4 py-3 text-right font-mono max-sm:order-5 max-sm:py-1 sm:px-5 ${
                                                        payment.balanceAfter < 0 ? 'text-negative' : 'text-foreground-secondary'
                                                    }`}
                                                    style={TNUM}
                                                >
                                                    <span className="font-sans text-xs text-foreground-muted sm:hidden">leaves </span>
                                                    {formatCurrency(payment.balanceAfter)}
                                                </td>
                                            </tr>
                                        );
                                    })}
                                </tbody>
                            </table>
                        </div>
                    </Panel>
                </>
            )}

            {data.unscheduledCards.length > 0 && (
                <Panel title="Cards with no regular payment" subtitle="These balances are not in the projection">
                    <ul className="space-y-1.5 text-sm">
                        {data.unscheduledCards.map(card => (
                            <li key={card.guid} className="flex justify-between gap-4">
                                <Link href={`/accounts/${card.guid}`} className="text-foreground hover:text-primary">
                                    {card.name}
                                </Link>
                                <span className="font-mono text-foreground-secondary" style={TNUM}>
                                    {formatCurrency(card.owedToday)}
                                </span>
                            </li>
                        ))}
                    </ul>
                </Panel>
            )}
        </div>
    );
}
