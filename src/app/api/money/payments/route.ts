import { NextResponse } from 'next/server';
import { requireRole } from '@/lib/auth';
import { getAccountGuidsForBook } from '@/lib/book-scope';
import { loadUpcomingPayments } from '@/lib/upcoming-payments-data';

/**
 * @openapi
 * /api/money/payments:
 *   get:
 *     description: Card autopays, recurring bills and deposits expected in the next 60 days, detected from payment history.
 *     responses:
 *       200:
 *         description: Paying accounts, card payment plans, and recurring cash flows.
 */
export async function GET() {
    try {
        const roleResult = await requireRole('readonly');
        if (roleResult instanceof NextResponse) return roleResult;

        const accountGuids = await getAccountGuidsForBook(roleResult.bookGuid);
        return NextResponse.json(await loadUpcomingPayments(accountGuids));
    } catch (error) {
        console.error('Error loading upcoming payments:', error);
        return NextResponse.json({ error: 'Failed to load upcoming payments' }, { status: 500 });
    }
}
