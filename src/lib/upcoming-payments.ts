/**
 * Upcoming Payments: pure projection (client-safe, no database access).
 *
 * Detection and loading live in `upcoming-payments-data.ts`. This module turns
 * the detected autopays, bills and deposits into dated cash events and runs
 * them through the shared forecast engine, so the page can re-project
 * instantly when the user plans to pay extra on a card.
 */

import {
    computeForecast,
    parseLocalDate,
    type ForecastEvent,
    type ForecastResult,
} from './forecast';

const DAY_MS = 86_400_000;

/** Days of the month (31 = month end), or a fixed step in days. */
export type DayPattern = { kind: 'days'; days: number[] } | { kind: 'every'; step: number };

export interface CardPlan {
    guid: string;
    name: string;
    fundingAccountGuid: string;
    /** False when no past payment identified the account and the usual one was assumed. */
    fundingKnown: boolean;
    /** Upcoming autopay dates (YYYY-MM-DD). The first may be a few days past: due, not yet recorded. */
    dueDates: string[];
    /** Days from statement close to autopay. */
    closingLagDays: number;
    owedToday: number;
    /** What is left of the closed statement the first due date pays, or null when it has not closed yet. */
    statementBalance: number | null;
    /** Set when the ledger balance does not explain past autopays; used instead of it. */
    typicalAmount: number | null;
    dailySpend: number;
}

export interface RecurringFlow {
    accountGuid: string;
    description: string;
    /** Signed: money out is negative. */
    amount: number;
    dates: string[];
}

export interface PaymentAccount {
    guid: string;
    name: string;
    balance: number;
    /** Date of the newest recorded transaction. */
    lastActivity: string;
    /** Everyday spending outside the dated events, per day (zero or negative). */
    dailyRate: number;
}

export interface UpcomingPaymentsData {
    today: string;
    horizonDays: number;
    accounts: PaymentAccount[];
    cards: CardPlan[];
    recurring: RecurringFlow[];
    /** Cards carrying a balance with no regular payment to project. */
    unscheduledCards: Array<{ guid: string; name: string; owedToday: number }>;
}

/** What to pay on a card's next due date. A number is a custom total. */
export type CardChoice = 'statement' | 'balance' | number;

export type AmountBasis = 'statement' | 'projected' | 'typical';

export interface UpcomingPayment {
    key: string;
    date: string;
    description: string;
    accountGuid: string;
    /** Money leaving the account (positive). */
    amount: number;
    /** Amount the autopay would take with no extra. */
    baseAmount: number;
    basis: AmountBasis;
    cardGuid: string | null;
    /** True on the card's next payment, the one whose amount can be changed. */
    adjustable: boolean;
    /** The due date has passed but no payment is recorded yet. */
    pending: boolean;
    /** Projected end-of-day balance of the paying account. */
    balanceAfter: number;
}

export interface PaymentsProjection {
    payments: UpcomingPayment[];
    forecasts: Record<string, ForecastResult>;
}

/* ------------------------------------------------------------------ */
/* Dates                                                               */
/* ------------------------------------------------------------------ */

export function addDays(date: string, days: number): string {
    return new Date(Date.parse(date) + days * DAY_MS).toISOString().slice(0, 10);
}

export function daysBetween(from: string, to: string): number {
    return Math.round((Date.parse(to) - Date.parse(from)) / DAY_MS);
}

/** The given day in a month offset from `date`'s month, clamped to month end. */
export function dayInMonth(date: string, monthOffset: number, day: number): string {
    const [y, m] = date.split('-').map(Number);
    const lastDay = new Date(Date.UTC(y, m + monthOffset, 0)).getUTCDate();
    return new Date(Date.UTC(y, m - 1 + monthOffset, Math.min(day, lastDay)))
        .toISOString()
        .slice(0, 10);
}

/** Occurrences strictly after `after`, through `until`. `anchor` starts fixed-step patterns. */
export function patternDates(pattern: DayPattern, anchor: string, after: string, until: string): string[] {
    const dates = new Set<string>();
    if (pattern.kind === 'every') {
        for (let d = addDays(anchor, pattern.step); d <= until; d = addDays(d, pattern.step)) dates.add(d);
    } else {
        for (let month = 0; dayInMonth(after, month, 1) <= until; month++) {
            for (const day of pattern.days) dates.add(dayInMonth(after, month, day));
        }
    }
    return [...dates].filter(d => d > after && d <= until).sort();
}

/* ------------------------------------------------------------------ */
/* Projection                                                          */
/* ------------------------------------------------------------------ */

const cents = (value: number) => Math.round(value * 100) / 100;

type CardPayment = Pick<UpcomingPayment, 'date' | 'amount' | 'baseAmount' | 'basis'>;

/** Amount of each upcoming autopay on one card, given what is paid on the next one. */
export function projectCardPayments(card: CardPlan, choice: CardChoice, today: string): CardPayment[] {
    const payments: CardPayment[] = [];
    let paid = 0;
    let extra = 0;

    card.dueDates.forEach((date, index) => {
        let base: number;
        let basis: AmountBasis;
        if (card.typicalAmount !== null) {
            base = card.typicalAmount - extra;
            basis = 'typical';
        } else if (index === 0 && card.statementBalance !== null) {
            base = card.statementBalance;
            basis = 'statement';
        } else {
            const spendingDays = Math.max(0, daysBetween(today, addDays(date, -card.closingLagDays)));
            base = card.owedToday + card.dailySpend * spendingDays - paid;
            basis = 'projected';
        }
        base = cents(Math.max(0, base));

        let amount = base;
        if (index === 0 && choice === 'balance') amount = cents(Math.max(base, card.owedToday));
        if (index === 0 && typeof choice === 'number') amount = cents(Math.max(0, choice));
        // What one payment over- or under-pays carries into the next one.
        extra = index === 0 ? amount - base : Math.max(0, extra - (card.typicalAmount ?? 0));
        paid += amount;
        payments.push({ date, amount, baseAmount: base, basis });
    });
    return payments;
}

export function projectPayments(
    data: UpcomingPaymentsData,
    choices: Record<string, CardChoice>,
    threshold: number,
): PaymentsProjection {
    const { today } = data;
    const payments: UpcomingPayment[] = [];
    const events: ForecastEvent[] = [];
    const nameByGuid = new Map(data.accounts.map(a => [a.guid, a.name]));
    const addEvent = (date: string, accountGuid: string, amount: number, description: string) => events.push({
        // A payment that is due but not recorded yet still has to leave the account.
        date: date < today ? today : date,
        accountGuid,
        accountName: nameByGuid.get(accountGuid) ?? '',
        amount,
        description,
    });

    for (const card of data.cards) {
        projectCardPayments(card, choices[card.guid] ?? 'statement', today).forEach((payment, index) => {
            if (index > 0 && payment.amount === 0) return;
            payments.push({
                ...payment,
                key: `${card.guid}:${payment.date}`,
                description: card.name,
                accountGuid: card.fundingAccountGuid,
                cardGuid: card.guid,
                adjustable: index === 0,
                pending: payment.date < today,
                balanceAfter: 0,
            });
            addEvent(payment.date, card.fundingAccountGuid, -payment.amount, card.name);
        });
    }

    for (const flow of data.recurring) {
        for (const date of flow.dates) {
            addEvent(date, flow.accountGuid, flow.amount, flow.description);
            if (flow.amount >= 0) continue;
            payments.push({
                key: `${flow.accountGuid}:${flow.description}:${date}`,
                date,
                description: flow.description,
                accountGuid: flow.accountGuid,
                amount: -flow.amount,
                baseAmount: -flow.amount,
                basis: 'typical',
                cardGuid: null,
                adjustable: false,
                pending: date < today,
                balanceAfter: 0,
            });
        }
    }

    const forecasts: Record<string, ForecastResult> = {};
    const balances = new Map<string, number>();
    for (const account of data.accounts) {
        const forecast = computeForecast({
            accounts: [{ guid: account.guid, name: account.name, currentBalance: account.balance }],
            events,
            runRates: { [account.guid]: account.dailyRate },
            horizonDays: data.horizonDays,
            threshold,
            startDate: parseLocalDate(today),
        });
        forecasts[account.guid] = forecast;
        for (const point of forecast.series) balances.set(`${account.guid}:${point.date}`, point.combined);
    }

    for (const payment of payments) {
        const date = payment.date < today ? today : payment.date;
        payment.balanceAfter = balances.get(`${payment.accountGuid}:${date}`) ?? 0;
    }
    payments.sort((a, b) => a.date.localeCompare(b.date) || b.amount - a.amount);
    return { payments, forecasts };
}
