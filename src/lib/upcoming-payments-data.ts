/**
 * Upcoming Payments: detection and data loading.
 *
 * Nothing in GnuCash records a card's autopay date or statement balance, so
 * both are read out of the payment history:
 * - the autopay day is the day of the month past payments cluster on;
 * - the closing day is the lag at which the card's balance equalled the
 *   payment that followed (25 days when history does not show one);
 * - recurring bills and paychecks are the bank flows that repeat on a pattern.
 */

import { Prisma } from '@prisma/client';
import prisma from '@/lib/prisma';
import { normalizeMerchant } from './recurring-detection';
import { toDateKey } from './forecast';
import { MONEY_DISPLAY_EPSILON } from './tolerances';
import {
    addDays,
    dayInMonth,
    daysBetween,
    patternDates,
    type CardPlan,
    type DayPattern,
    type PaymentAccount,
    type RecurringFlow,
    type UpcomingPaymentsData,
} from './upcoming-payments';

const HORIZON_DAYS = 60;
const LOOKBACK_DAYS = 400;
const DEFAULT_CLOSING_LAG = 25;
/** How long after its date an unrecorded payment still counts as on its way. */
const PENDING_DAYS = 5;
const PAYMENT_TEXT = /\b(auto\s?pay|pay(ment|mt)?|pymt|thank you)\b/i;

/** One split on a bank or card account, with what the other side of it was. */
export interface PaymentSplit {
    txGuid: string;
    accountGuid: string;
    /** YYYY-MM-DD */
    date: string;
    /** GnuCash sign: positive increases the account. */
    amount: number;
    description: string;
    /** A real bank account on the other side, if any. */
    bankGuid: string | null;
    /** The other side is an Imbalance/Orphan holding account (not categorized yet). */
    unmatched: boolean;
}

export interface SourceAccount {
    guid: string;
    name: string;
    type: string;
    balance: number;
}

interface Payment {
    date: string;
    amount: number;
    fundingGuid: string | null;
}

/* ------------------------------------------------------------------ */
/* Pattern detection                                                   */
/* ------------------------------------------------------------------ */

function median(values: number[]): number {
    if (values.length === 0) return 0;
    const sorted = [...values].sort((a, b) => a - b);
    const mid = sorted.length >> 1;
    return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

/** Days `date` falls after the nearest occurrence of `day`; null when it is not near one. */
function offsetFromDay(date: string, day: number): number | null {
    for (const month of [0, -1, 1]) {
        const offset = daysBetween(dayInMonth(date, month, day), date);
        // Weekends and holidays push a payment later, rarely earlier.
        if (offset >= -1 && offset <= 4) return offset;
    }
    return null;
}

/** The day of the month that most of these dates land on. */
export function monthlyDay(dates: string[]): number | null {
    let best = { day: 0, hits: 0, exact: 0 };
    for (let day = 1; day <= 31; day++) {
        const offsets = dates.map(d => offsetFromDay(d, day)).filter(o => o !== null);
        const exact = offsets.filter(o => o === 0).length;
        if (offsets.length > best.hits || (offsets.length === best.hits && exact > best.exact)) {
            best = { day, hits: offsets.length, exact };
        }
    }
    return best.hits >= 3 && best.hits / dates.length >= 0.5 ? best.day : null;
}

/** Weekly, biweekly, twice-monthly or monthly pattern of a series, from its recent dates. */
export function detectPattern(allDates: string[]): DayPattern | null {
    const dates = [...new Set(allDates)].sort().slice(-8);
    if (dates.length < 3) return null;
    const gaps = dates.slice(1).map((d, i) => daysBetween(dates[i], d));
    const gap = median(gaps);
    const regular = (slack: number) => gaps.filter(g => Math.abs(g - gap) <= slack).length / gaps.length >= 0.7;

    if (gap >= 6 && gap <= 8) return regular(2) ? { kind: 'every', step: 7 } : null;
    if (gap >= 13 && gap <= 17) {
        if (!regular(3)) return null;
        if (gap === 14) return { kind: 'every', step: 14 };
        const days = dates.map(d => Number(d.slice(8)));
        const thirds = [days.filter(d => d <= 12), days.filter(d => d > 12 && d <= 20), days.filter(d => d > 20)]
            .sort((a, b) => b.length - a.length)
            .slice(0, 2)
            .filter(group => group.length > 0)
            .map(group => Math.round(median(group)));
        return { kind: 'days', days: thirds.map(d => (d >= 28 ? 31 : d)) };
    }
    if (gap >= 26 && gap <= 35) {
        const day = monthlyDay(dates);
        return day === null ? null : { kind: 'days', days: [day] };
    }
    return null;
}

/** Typical daily total: the median week, so one large purchase does not set the pace. */
function typicalDaily(splits: PaymentSplit[], end: string): number {
    const weeks = new Array<number>(13).fill(0);
    for (const split of splits) {
        const week = Math.floor(daysBetween(split.date, end) / 7);
        if (week >= 0 && week < weeks.length) weeks[week] += split.amount;
    }
    return median(weeks) / 7;
}

/* ------------------------------------------------------------------ */
/* Detection                                                           */
/* ------------------------------------------------------------------ */

export function detectUpcomingPayments(
    sources: SourceAccount[],
    splits: PaymentSplit[],
    today: string,
): UpcomingPaymentsData {
    const until = addDays(today, HORIZON_DAYS);
    const byAccount = new Map<string, PaymentSplit[]>(sources.map(a => [a.guid, []]));
    for (const split of splits) byAccount.get(split.accountGuid)?.push(split);
    for (const list of byAccount.values()) list.sort((a, b) => a.date.localeCompare(b.date));

    const cards = sources.filter(a => a.type === 'CREDIT');
    const banks = sources.filter(a => a.type !== 'CREDIT');
    const bankGuids = new Set(banks.map(a => a.guid));

    // Until an import is matched, a card payment is two unrelated transactions:
    // pair the halves by amount and date so it is not also counted as a bill.
    const unmatchedOut = splits.filter(s => s.unmatched && s.amount < 0 && bankGuids.has(s.accountGuid));
    const cardPaymentTx = new Set<string>();
    const paymentsByCard = new Map<string, Payment[]>();
    /** Bank payee -> the cards its payments went to, one entry per payment. */
    const cardsByPayee = new Map<string, string[]>();
    for (const card of cards) {
        const payments: Payment[] = [];
        for (const split of byAccount.get(card.guid)!) {
            if (split.amount <= 0) continue;
            if (!split.bankGuid && !(split.unmatched && PAYMENT_TEXT.test(split.description))) continue;
            cardPaymentTx.add(split.txGuid);
            const half = split.bankGuid ? undefined : unmatchedOut.find(out =>
                !cardPaymentTx.has(out.txGuid)
                && Math.abs(out.amount + split.amount) < MONEY_DISPLAY_EPSILON
                && Math.abs(daysBetween(out.date, split.date)) <= 5);
            if (half) cardPaymentTx.add(half.txGuid);
            const payee = split.bankGuid ? split.description : half?.description;
            if (payee) {
                const key = normalizeMerchant(payee);
                cardsByPayee.set(key, [...(cardsByPayee.get(key) ?? []), card.guid]);
            }
            payments.push({
                date: half?.date ?? split.date,
                amount: split.amount,
                fundingGuid: split.bankGuid ?? half?.accountGuid ?? null,
            });
        }
        paymentsByCard.set(card.guid, payments);
    }

    // A payment recorded only at the bank belongs to the card its payee always
    // paid before. Put it on the card too, so the balance owed reflects it.
    const unrecorded = new Map<string, number>();
    for (const out of unmatchedOut) {
        if (cardPaymentTx.has(out.txGuid) || !PAYMENT_TEXT.test(out.description)) continue;
        const paidCards = cardsByPayee.get(normalizeMerchant(out.description)) ?? [];
        const cardGuid = paidCards[0];
        if (paidCards.length < 2 || paidCards.some(guid => guid !== cardGuid)) continue;

        cardPaymentTx.add(out.txGuid);
        const payments = paymentsByCard.get(cardGuid)!;
        const duplicate = payments.some(p =>
            Math.abs(p.amount + out.amount) < MONEY_DISPLAY_EPSILON && Math.abs(daysBetween(p.date, out.date)) <= 5);
        if (duplicate) continue;
        payments.push({ date: out.date, amount: -out.amount, fundingGuid: out.accountGuid });
        byAccount.get(cardGuid)!.push({ ...out, accountGuid: cardGuid, amount: -out.amount });
        unrecorded.set(cardGuid, (unrecorded.get(cardGuid) ?? 0) - out.amount);
    }
    for (const card of cards) {
        paymentsByCard.get(card.guid)!.sort((a, b) => a.date.localeCompare(b.date));
        byAccount.get(card.guid)!.sort((a, b) => a.date.localeCompare(b.date));
    }

    const usualFunding = (payments: Payment[]): string | null => {
        const counts = new Map<string, number>();
        for (const { fundingGuid } of payments.slice(-12)) {
            if (fundingGuid && bankGuids.has(fundingGuid)) {
                counts.set(fundingGuid, (counts.get(fundingGuid) ?? 0) + 1);
            }
        }
        return [...counts].sort((a, b) => b[1] - a[1])[0]?.[0] ?? null;
    };
    const defaultFunding = usualFunding(
        [...paymentsByCard.values()].flat().sort((a, b) => a.date.localeCompare(b.date)),
    );

    const plans: CardPlan[] = [];
    const unscheduledCards: UpcomingPaymentsData['unscheduledCards'] = [];
    for (const card of cards) {
        const ledger = byAccount.get(card.guid)!;
        const owedToday = -card.balance - (unrecorded.get(card.guid) ?? 0);
        const owedOn = (date: string) =>
            owedToday + ledger.reduce((sum, s) => (s.date > date ? sum + s.amount : sum), 0);

        const payments = paymentsByCard.get(card.guid)!;
        const recent = payments.slice(-8);
        const day = monthlyDay(recent.map(p => p.date));
        const autopays = day === null ? [] : recent.filter(p => offsetFromDay(p.date, day) !== null);
        const last = autopays.at(-1);
        const ownFunding = usualFunding(payments);
        const fundingAccountGuid = ownFunding ?? defaultFunding;

        if (day === null || !last || daysBetween(last.date, today) > 100 || !fundingAccountGuid) {
            const active = ledger.length > 0 && daysBetween(ledger.at(-1)!.date, today) <= 90;
            if (active && owedToday > MONEY_DISPLAY_EPSILON) {
                unscheduledCards.push({ guid: card.guid, name: card.name, owedToday });
            }
            continue;
        }

        // The closing date is where the balance equalled the payment that followed.
        let closingLagDays = DEFAULT_CLOSING_LAG;
        let bestHits = 1;
        for (let lag = 18; lag <= 30; lag++) {
            const hits = autopays.filter(p => Math.abs(owedOn(addDays(p.date, -lag)) - p.amount) < MONEY_DISPLAY_EPSILON).length;
            const closer = Math.abs(lag - DEFAULT_CLOSING_LAG) < Math.abs(closingLagDays - DEFAULT_CLOSING_LAG);
            if (hits > bestHits || (hits === bestHits && hits > 1 && closer)) {
                bestHits = hits;
                closingLagDays = lag;
            }
        }

        /** Closed statement balance still unpaid going into `due`. */
        const statementFor = (due: string) => {
            const closed = addDays(due, -closingLagDays);
            return owedOn(closed)
                - payments.reduce((sum, p) => (p.date > closed && p.date < due ? sum + p.amount : sum), 0);
        };
        // Paying more than the statement is normal. Paying much less, or paying
        // when nothing was owed, means the card is carried or its history is
        // incomplete: use what it usually pays instead.
        const expected = statementFor(last.date);
        const explained = expected > 0 && expected <= last.amount * 1.25;
        const typicalAmount = explained ? null : median(autopays.slice(-3).map(p => p.amount));

        const after = [addDays(last.date, 15), addDays(today, -PENDING_DAYS - 1)].sort()[1];
        const dueDates = patternDates({ kind: 'days', days: [day] }, last.date, after, until);
        if (dueDates.length === 0) continue;
        plans.push({
            guid: card.guid,
            name: card.name,
            fundingAccountGuid,
            fundingKnown: ownFunding !== null,
            dueDates,
            closingLagDays,
            owedToday,
            statementBalance: addDays(dueDates[0], -closingLagDays) <= today
                ? Math.max(0, statementFor(dueDates[0]))
                : null,
            typicalAmount,
            dailySpend: Math.max(0, -typicalDaily(
                ledger.filter(s => !cardPaymentTx.has(s.txGuid)),
                ledger.at(-1)!.date,
            )),
        });
    }

    const recurring: RecurringFlow[] = [];
    const accounts: PaymentAccount[] = [];
    for (const bank of banks) {
        const flows = byAccount.get(bank.guid)!.filter(s => !cardPaymentTx.has(s.txGuid));
        const lastActivity = byAccount.get(bank.guid)!.at(-1)?.date;
        const funds = plans.some(p => p.fundingAccountGuid === bank.guid);
        // An account nobody uses any more has no upcoming bills.
        if (!lastActivity || (!funds && daysBetween(lastActivity, today) > 60)) continue;

        const series = new Map<string, PaymentSplit[]>();
        for (const split of flows) {
            const key = `${split.amount < 0 ? '-' : '+'}${normalizeMerchant(split.description)}`;
            if (key.length > 1) series.set(key, [...(series.get(key) ?? []), split]);
        }
        const dated = new Set<PaymentSplit>();
        let hasPayment = funds;
        for (const group of series.values()) {
            const pattern = detectPattern(group.map(s => s.date));
            if (!pattern) continue;
            const last = group.at(-1)!;
            const amount = median(group.slice(-3).map(s => s.amount));
            const staleAfter = pattern.kind === 'days' && pattern.days.length === 1 ? 50 : 30;
            if (Math.abs(amount) < 5 || daysBetween(last.date, lastActivity) > staleAfter) continue;

            const after = [addDays(last.date, 4), addDays(today, -PENDING_DAYS - 1)].sort()[1];
            const dates = patternDates(pattern, last.date, after, until);
            // Some banks append "~ Future Amount: ..." to the payee.
            const description = last.description.split('~')[0].trim();
            recurring.push({ accountGuid: bank.guid, description, amount, dates });
            group.forEach(split => dated.add(split));
            if (amount < 0) hasPayment = true;
        }
        if (!hasPayment) continue;

        accounts.push({
            guid: bank.guid,
            name: bank.name,
            balance: bank.balance,
            lastActivity,
            // Moves to the user's other bank accounts are one-off decisions, not spending.
            dailyRate: Math.min(0, typicalDaily(
                flows.filter(s => s.amount < 0 && !s.bankGuid && !dated.has(s)),
                lastActivity,
            )),
        });
    }

    const shown = new Set(accounts.map(a => a.guid));
    return {
        today,
        horizonDays: HORIZON_DAYS,
        accounts,
        cards: plans,
        recurring: recurring.filter(flow => shown.has(flow.accountGuid)),
        unscheduledCards,
    };
}

/* ------------------------------------------------------------------ */
/* Loading                                                             */
/* ------------------------------------------------------------------ */

export async function loadUpcomingPayments(bookAccountGuids: string[]): Promise<UpcomingPaymentsData> {
    const today = toDateKey(new Date());
    const rows = bookAccountGuids.length === 0 ? [] : await prisma.accounts.findMany({
        where: {
            guid: { in: bookAccountGuids },
            account_type: { in: ['BANK', 'CASH', 'CREDIT'] },
            hidden: 0,
            NOT: [{ name: { startsWith: 'Imbalance' } }, { name: { startsWith: 'Orphan' } }],
        },
        select: { guid: true, name: true, account_type: true },
        orderBy: { name: 'asc' },
    });
    if (rows.length === 0) return detectUpcomingPayments([], [], today);

    const guids = Prisma.join(rows.map(a => a.guid));
    const [balances, splits] = await Promise.all([
        prisma.$queryRaw<Array<{ account_guid: string; balance: number }>>`
            SELECT s.account_guid,
                   SUM(s.quantity_num::numeric / NULLIF(s.quantity_denom, 0))::float8 AS balance
            FROM splits s
            JOIN transactions t ON t.guid = s.tx_guid
            WHERE s.account_guid IN (${guids}) AND t.post_date::date <= ${today}::date
            GROUP BY s.account_guid
        `,
        prisma.$queryRaw<PaymentSplit[]>`
            SELECT s.tx_guid AS "txGuid",
                   s.account_guid AS "accountGuid",
                   to_char(t.post_date, 'YYYY-MM-DD') AS date,
                   (s.quantity_num::numeric / NULLIF(s.quantity_denom, 0))::float8 AS amount,
                   COALESCE(t.description, '') AS description,
                   other.bank_guid AS "bankGuid",
                   COALESCE(other.unmatched, false) AS unmatched
            FROM splits s
            JOIN transactions t ON t.guid = s.tx_guid
            LEFT JOIN LATERAL (
                SELECT MIN(a.guid) FILTER (
                           WHERE a.account_type IN ('BANK', 'CASH') AND a.name !~ '^(Imbalance|Orphan)'
                       ) AS bank_guid,
                       BOOL_OR(a.name ~ '^(Imbalance|Orphan)') AS unmatched
                FROM splits o
                JOIN accounts a ON a.guid = o.account_guid
                WHERE o.tx_guid = s.tx_guid AND o.guid <> s.guid
            ) other ON true
            WHERE s.account_guid IN (${guids})
              AND s.quantity_num <> 0
              AND t.post_date::date <= ${today}::date
              AND t.post_date::date > ${addDays(today, -LOOKBACK_DAYS)}::date
        `,
    ]);

    const balanceByGuid = new Map(balances.map(row => [row.account_guid, row.balance]));
    return detectUpcomingPayments(
        rows.map(a => ({
            guid: a.guid,
            name: a.name,
            type: a.account_type,
            balance: balanceByGuid.get(a.guid) ?? 0,
        })),
        splits,
        today,
    );
}
