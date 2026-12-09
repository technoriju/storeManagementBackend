# Stock-to-payment flow fixes (branch `fix/stock-payment-flow`)

Fixes for the defects in the audit report (BUG-xx ids refer to that report).

## Deploy notes
1. Run the new migration: `npx prisma migrate deploy` (adds `Sale.clientRequestId`, unique, nullable).
2. Optional: set `STRICT_STOCK=true` to reject sales / purchase-returns / cancellations that would make stock negative.
   Default is `false` (old behaviour: negative stock allowed) so offline sales already made on a device can still sync.
3. Ship the frontend from the same branch name so sales send `clientRequestId`.

## Fixed
| Bug | Change |
|---|---|
| BUG-01 | Sale edit/delete no longer deletes or edits an older customer advance applied to the sale. Only the receipt taken with the sale (reference = invoice) is changed; advances are un-linked and stay as customer credit. Payments are soft-deleted, not hard-deleted. |
| BUG-02 | Deleting a sale return now takes the restocked quantity back out of stock and writes a `SALE_RETURN_CANCELLED` stock transaction. |
| BUG-03 | Customer ledger ignores soft-deleted sale returns (same as the supplier ledger). |
| BUG-04 (partly) | Sale returns now use the same unit factor as the original sale line; purchase returns prefer the unit of the original purchase line. A single shared unit service is NOT done yet. |
| BUG-05 | Stock moves only for COMPLETED / RECEIVED documents on create; status-only updates move stock on entering/leaving a stocked status; no double deduction for Pending -> Completed. |
| BUG-06 | Opt-in `STRICT_STOCK=true` rejects negative stock with HTTP 409. |
| BUG-07 | All stock movements use atomic `increment` (new `stock-ledger.helper.ts`) instead of read-modify-write. |
| BUG-08 | Sale delete restocks only for stocked sales and only the quantity not already returned. |
| BUG-09 | Returns: sale must exist, not be deleted/cancelled, product must be on the invoice, quantity cannot exceed sold minus already returned; restock goes to the sale's warehouse (no hard-coded id 1). Same over-return check for purchase returns. |
| BUG-10 (partly) | Negative / zero amounts rejected (DTO + service), empty item list rejected, `/payments/sync` validates amounts. NOTE: totals are still taken from the client, and `paid > grandTotal` is intentionally still allowed because the POS includes previous-due payments in `paid`. |
| BUG-12 | Editing/deleting a payment adjusts the paid/due/status of the single invoice it paid; update/remove run in a transaction; re-assigning a payment recalculates both old and new customer/supplier. |
| BUG-14 (partly) | Frontend no longer forces warehouse/branch id 1 or payment method CASH when the entity carries its own values; otherwise ids are omitted so the server default is used. The POS screens do not yet store a chosen warehouse/payment method locally - that needs a local DB migration and UI work. |
| BUG-15 | `Sale.clientRequestId` idempotency (server) + stable key sent by the app; outbox retries of FAILED items are bounded (10 attempts) instead of infinite. |
| BUG-16 (partly) | `sync()` logs failures instead of swallowing them. Receipt splitting is unchanged. |

## Not changed (needs a product decision or larger work)
BUG-11 role/permission guards, BUG-13 balance-adjustment redesign, server-side price recalculation,
BUG-17 silent foreign-key fallbacks, BUG-18 local SQLite transactions, BUG-19 inventory adjust/costing,
BUG-20 incremental ledger, BUG-21 single unit-resolution service, BUG-22 Decimal math.

## Tests
`npm test` - 30+ new tests (stock helper, ledger, sale returns, sales fixes, payments, purchase status gating).
The new tests fail on the original code and pass on this branch. Existing specs were updated only where they
asserted the old read-modify-write stock behaviour.
