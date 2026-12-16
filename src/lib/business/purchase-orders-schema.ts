/**
 * Purchase order tables, created by initializeDatabase() (src/lib/db-init.ts)
 * and modelled in prisma/schema.prisma.
 *
 * gnucash_web_purchase_order_bill_lines records how much of each order line
 * was put on which bill. bill_guid points at the native `invoices` table, which
 * GnuCash owns, so there is no foreign key: a link whose bill is gone simply
 * stops counting, and the quantity becomes billable again.
 */
export const PURCHASE_ORDERS_SCHEMA_SQL = `
DO $$
BEGIN
    PERFORM pg_advisory_xact_lock(hashtext('gnucash_web_purchase_orders_schema'));

    CREATE TABLE IF NOT EXISTS gnucash_web_purchase_orders (
        id SERIAL PRIMARY KEY,
        book_guid VARCHAR(32) NOT NULL,
        po_no VARCHAR(50) NOT NULL,
        vendor_guid VARCHAR(32) NOT NULL,
        order_date DATE NOT NULL,
        expected_date DATE,
        status VARCHAR(20) NOT NULL DEFAULT 'draft',
        ship_to TEXT,
        terms TEXT,
        notes TEXT,
        internal_memo TEXT,
        created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_purchase_orders_book_no
        ON gnucash_web_purchase_orders(book_guid, po_no);
    CREATE INDEX IF NOT EXISTS idx_purchase_orders_vendor
        ON gnucash_web_purchase_orders(vendor_guid);

    CREATE TABLE IF NOT EXISTS gnucash_web_purchase_order_lines (
        id SERIAL PRIMARY KEY,
        purchase_order_id INTEGER NOT NULL
            REFERENCES gnucash_web_purchase_orders(id) ON DELETE CASCADE,
        item_id INTEGER,
        description TEXT,
        quantity NUMERIC(18, 4) NOT NULL DEFAULT 1,
        unit_cost NUMERIC(18, 6) NOT NULL DEFAULT 0,
        account_guid VARCHAR(32),
        sort_order INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS idx_purchase_order_lines_order
        ON gnucash_web_purchase_order_lines(purchase_order_id);

    CREATE TABLE IF NOT EXISTS gnucash_web_purchase_order_bill_lines (
        id SERIAL PRIMARY KEY,
        line_id INTEGER NOT NULL
            REFERENCES gnucash_web_purchase_order_lines(id) ON DELETE CASCADE,
        bill_guid VARCHAR(32) NOT NULL,
        quantity NUMERIC(18, 4) NOT NULL,
        created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    CREATE INDEX IF NOT EXISTS idx_purchase_order_bill_lines_line
        ON gnucash_web_purchase_order_bill_lines(line_id);
    CREATE INDEX IF NOT EXISTS idx_purchase_order_bill_lines_bill
        ON gnucash_web_purchase_order_bill_lines(bill_guid);
END $$;
`;
