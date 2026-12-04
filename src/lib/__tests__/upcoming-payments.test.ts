import { describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/prisma', () => ({ default: {} }));

import { projectCardPayments, projectPayments, type CardPlan } from '../upcoming-payments';
import {
    detectPattern,
    detectUpcomingPayments,
    monthlyDay,
    type PaymentSplit,
    type SourceAccount,
} from '../upcoming-payments-data';

const TODAY = '2026-12-03';
let nextTx = 0;

function split(accountGuid: string, date: string, amount: number, over: Partial<PaymentSplit> = {}): PaymentSplit {
    return {
        txGuid: `tx${nextTx++}`, accountGuid, date, amount,
        description: 'Store', bankGuid: null, unmatched: false, ...over,
    };
}

/** A card charged $500 on the 8th and paid by autopay on the 5th of the next month. */
function history(link: 'linked' | 'unmatched' = 'linked') {
    const splits: PaymentSplit[] = [];
    for (const month of ['07', '08', '09', '10', '11']) {
        splits.push(split('card', `2026-${month}-08`, -500));
    }
    for (const month of ['08', '09', '10', '11']) {
        const date = `2026-${month}-05`;
        if (link === 'linked') {
            const txGuid = `pay${month}`;
            splits.push(split('card', date, 500, { txGuid, description: 'CARD AUTOPAY', bankGuid: 'bank' }));
            splits.push(split('bank', date, -500, { txGuid, description: 'CARD AUTOPAY' }));
        } else {
            splits.push(split('card', date, 500, { description: 'AUTOMATIC PAYMENT - THANK YOU', unmatched: true }));
            splits.push(split('bank', date, -500, { description: 'CARD AUTOPAY', unmatched: true }));
        }
    }
    for (const date of ['2026-08-14', '2026-08-31', '2026-09-15', '2026-09-30', '2026-10-15', '2026-10-30', '2026-11-13', '2026-11-30']) {
        splits.push(split('bank', date, 2000, { description: 'ACME PAYROLL' }));
    }
    return splits;
}

const SOURCES: SourceAccount[] = [
    { guid: 'bank', name: 'Checking', type: 'BANK', balance: 3000 },
    { guid: 'card', name: 'Visa', type: 'CREDIT', balance: -500 },
];

const CARD: CardPlan = {
    guid: 'card', name: 'Visa', fundingAccountGuid: 'bank', fundingKnown: true,
    dueDates: ['2026-12-05', '2027-01-05'], closingLagDays: 25,
    owedToday: 1200, statementBalance: 500, typicalAmount: null, dailySpend: 10,
};

describe('patterns', () => {
    it('finds the autopay day despite weekend shifts and a skipped month', () => {
        expect(monthlyDay(['2026-05-01', '2026-07-01', '2026-08-03', '2026-11-02'])).toBe(1);
    });

    it('ignores irregular dates', () => {
        expect(monthlyDay(['2026-05-01', '2026-06-12', '2026-07-22', '2026-08-06'])).toBeNull();
        expect(detectPattern(['2026-05-01', '2026-05-04', '2026-07-20', '2026-09-28'])).toBeNull();
    });

    it('tells twice-monthly pay from biweekly pay', () => {
        expect(detectPattern(['2026-08-14', '2026-08-31', '2026-09-15', '2026-09-30', '2026-10-15']))
            .toEqual({ kind: 'days', days: [15, 31] });
        expect(detectPattern(['2026-09-04', '2026-09-18', '2026-10-02', '2026-10-16']))
            .toEqual({ kind: 'every', step: 14 });
    });
});

describe('detectUpcomingPayments', () => {
    it('finds the next autopay, its statement amount and the paying account', () => {
        const data = detectUpcomingPayments(SOURCES, history(), TODAY);
        expect(data.cards).toHaveLength(1);
        expect(data.cards[0]).toMatchObject({
            dueDates: ['2026-12-05', '2027-01-05'],
            fundingAccountGuid: 'bank',
            statementBalance: 500,
            typicalAmount: null,
        });
        expect(data.recurring).toMatchObject([{ accountGuid: 'bank', description: 'ACME PAYROLL', amount: 2000 }]);
        expect(data.recurring[0].dates.length).toBeGreaterThanOrEqual(4);
    });

    it('pairs the two halves of an unmatched payment instead of counting a second bill', () => {
        const data = detectUpcomingPayments(SOURCES, history('unmatched'), TODAY);
        expect(data.cards[0]).toMatchObject({ fundingAccountGuid: 'bank', fundingKnown: true });
        expect(data.recurring.filter(flow => flow.amount < 0)).toEqual([]);
    });

    it('credits a payment recorded only at the bank to the card that payee always paid', () => {
        const splits = [...history(), split('bank', '2026-12-03', -500, { description: 'CARD AUTOPAY', unmatched: true })];
        const card = detectUpcomingPayments(SOURCES, splits, TODAY).cards[0];
        expect(card.owedToday).toBe(0);
        expect(card.dueDates[0].slice(0, 7)).toBe('2027-01');
    });

    it('uses the typical payment when the recorded balance cannot explain past ones', () => {
        const sources = [SOURCES[0], { ...SOURCES[1], balance: -15000 }];
        expect(detectUpcomingPayments(sources, history(), TODAY).cards[0].typicalAmount).toBe(500);
    });

    it('lists a card with a balance but no regular payment', () => {
        const data = detectUpcomingPayments(SOURCES, [split('card', '2026-11-20', -500)], TODAY);
        expect(data.cards).toEqual([]);
        expect(data.unscheduledCards).toEqual([{ guid: 'card', name: 'Visa', owedToday: 500 }]);
    });
});

describe('projection', () => {
    it('takes the statement now and leaves newer charges for next month', () => {
        // The next statement closes Dec 11: 1200 owed + 8 days x 10 - 500 paid.
        expect(projectCardPayments(CARD, 'statement', TODAY).map(p => p.amount)).toEqual([500, 780]);
    });

    it('paying extra now shrinks next month by the same amount', () => {
        expect(projectCardPayments(CARD, 'balance', TODAY).map(p => p.amount)).toEqual([1200, 80]);
        expect(projectCardPayments(CARD, 900, TODAY).map(p => p.amount)).toEqual([900, 380]);
    });

    it('warns when paying extra empties the account before payday', () => {
        const data = {
            today: TODAY, horizonDays: 60, cards: [CARD], unscheduledCards: [],
            accounts: [{ guid: 'bank', name: 'Checking', balance: 1000, lastActivity: TODAY, dailyRate: 0 }],
            recurring: [{ accountGuid: 'bank', description: 'PAY', amount: 2000, dates: ['2026-12-15'] }],
        };
        expect(projectPayments(data, {}, 0).forecasts.bank.warnings).toEqual([]);
        const extra = projectPayments(data, { card: 'balance' }, 0);
        expect(extra.forecasts.bank.warnings[0]).toMatchObject({ date: '2026-12-05', projectedBalance: -200 });
        expect(extra.payments[0]).toMatchObject({ amount: 1200, baseAmount: 500, balanceAfter: -200 });
    });

    it('still deducts a payment that is due but not recorded', () => {
        const data = {
            today: TODAY, horizonDays: 60, unscheduledCards: [], recurring: [],
            cards: [{ ...CARD, dueDates: ['2026-12-02'] }],
            accounts: [{ guid: 'bank', name: 'Checking', balance: 1000, lastActivity: TODAY, dailyRate: 0 }],
        };
        expect(projectPayments(data, {}, 0).payments[0]).toMatchObject({ pending: true, balanceAfter: 500 });
    });
});
