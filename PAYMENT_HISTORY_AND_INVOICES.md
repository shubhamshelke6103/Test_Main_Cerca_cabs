# Ride Payment History and Invoices

## Existing implementation analysis

- `Models/Driver/ride.model.js` is the authoritative customer ride/payment record. It stores the rider, driver, completed status, final `fare`, persisted `fareBreakdown`, trip timestamps/distance, payment method/status, transaction identifiers, collection amounts, and refund fields.
- Ride completion recalculates and persists the fare in `utils/ride_booking_functions.js`. `utils/paymentOrchestrator/finalizeRidePayment.js` is called after completion and handles wallet settlement and cash collection initialization.
- Customer online payments become paid only through the existing Razorpay verification/webhook paths. Cash becomes paid through the existing driver collection confirmation path. The invoice endpoints do not accept payment-state changes.
- Driver-to-CERCA earnings, commissions, dues, and payouts are stored separately (including `AdminEarnings` and driver settlement models). Invoice payment status is sourced only from the customer `Ride` record and its refund/collection fields.
- There was no invoice or customer payment model, no invoice/PDF API, and no existing PDF library. The new invoice snapshot preserves the ride's stored fare and trip details; it does not rerun pricing.

## Files

Created:

- `Models/User/invoice.model.js` — immutable ride, fare, company, customer, and driver invoice snapshot.
- `Models/User/invoiceCounter.model.js` — atomic invoice-number sequence.
- `utils/userAuth.js` — customer bearer-token middleware sharing the user JWT secret.
- `utils/invoice.service.js` — idempotent invoice creation and current customer-payment summary.
- `utils/invoicePdf.js` — PDFKit invoice PDF generator.
- `Controllers/User/paymentHistory.controller.js` — history, invoice-detail, and download handlers.
- `Routes/User/paymentHistory.routes.js` — authenticated endpoints.
- `scripts/backfill-invoices.js` — optional dry-run/apply historical invoice backfill.
- `tests/invoiceHistory.test.js` — focused authentication, invoice, payment, pagination, and PDF tests.
- `PAYMENT_HISTORY_AND_INVOICES.md` — API, Postman, Flutter, migration, and deployment guide.

Modified:

- `Controllers/User/user.controller.js` — imports the shared user JWT secret.
- `Models/Driver/ride.model.js` — adds the customer/payment-history query index.
- `index.js` — mounts the new router at `/api/user`.
- `utils/paymentOrchestrator/finalizeRidePayment.js` — attempts invoice creation after ride finalization; invoice failures are logged and do not break ride completion/payment.
- `utils/razorpayWebhook.service.js` — persists verified refund amount/status on the customer ride record after Razorpay refund confirmation.
- `package.json`, `package-lock.json` — add PDFKit.

## Database schema and indexes

The new `Invoice` collection stores:

- Unique `invoiceNumber`, unique `ride`, indexed `customer`, and a compound `{ customer: 1, issuedAt: -1 }` index.
- Ride history uses `{ rider: 1, status: 1, actualEndTime: -1 }`.
- Ride/customer/driver references and optional payment transaction reference.
- Snapshots of company identity, customer name, driver/vehicle, trip details, available fare components, final amount, currency, and issue date.
- Mongoose timestamps (`createdAt`, `updatedAt`).

`InvoiceCounter` stores one uniquely keyed sequence record. Invoice creation uses an atomic counter increment and an upsert protected by the unique ride index; repeated or concurrent requests return the same invoice. Sequence gaps from concurrent requests are acceptable.

Indexes are declared on the Mongoose models. The backfill command explicitly creates the invoice/counter unique indexes and the customer-history ride index before scanning, including deployments where automatic index creation is disabled.

## Endpoints

All endpoints require `Authorization: Bearer <customer-jwt>`. Customer identity comes from the verified token; no user ID is accepted from a request parameter or body.

### `GET /api/user/payments/history`

Query parameters:

| Parameter | Default | Validation / behavior |
|---|---:|---|
| `page` | `1` | Positive integer |
| `limit` | `20` | Positive integer, maximum `100` |
| `paymentStatus` | — | `pending`, `paid`/`completed`, `failed`, `partial`, `refunded`, or `partially_refunded` |
| `startDate` | — | Inclusive ISO date or datetime |
| `endDate` | — | Inclusive ISO date or datetime; a date-only value includes the full UTC day |

Returns only completed rides for the authenticated customer, newest ride first. A ride without sufficient historical fare/customer data remains in history with `invoiceAvailable: false` and a null invoice number/fare where appropriate.

Example:

```http
GET /api/user/payments/history?page=1&limit=20&paymentStatus=paid&startDate=2026-01-01&endDate=2026-12-31
Authorization: Bearer <customer-jwt>
```

```json
{
  "success": true,
  "data": [
    {
      "rideId": "65f000000000000000000001",
      "bookingId": "65f000000000000000000001",
      "invoiceNumber": "CERCA-2026-00000001",
      "rideDate": "2026-04-01T10:00:00.000Z",
      "pickup": "Pickup address",
      "dropoff": "Drop address",
      "vehicleType": "cercaGlide",
      "totalRideFare": 500,
      "currency": "INR",
      "paymentMethod": "CASH",
      "paymentStatus": "paid",
      "rideStatus": "completed",
      "invoiceAvailable": true
    }
  ],
  "pagination": {
    "page": 1,
    "limit": 20,
    "total": 1,
    "totalPages": 1
  }
}
```

### `GET /api/user/rides/:rideId/invoice`

Returns the stored invoice snapshot and the latest payment status from the customer ride record. A customer can access only their own completed ride. Historical invoice generation is attempted when sufficient source data exists.

```http
GET /api/user/rides/65f000000000000000000001/invoice
Authorization: Bearer <customer-jwt>
```

```json
{
  "success": true,
  "data": {
    "invoiceNumber": "CERCA-2026-00000001",
    "invoiceDate": "2026-04-01T10:05:00.000Z",
    "bookingId": "65f000000000000000000001",
    "rideId": "65f000000000000000000001",
    "currency": "INR",
    "company": {
      "name": "CERCA",
      "logoUrl": null,
      "registeredAddress": null,
      "contact": null,
      "gstin": null
    },
    "customer": { "name": "Customer Name" },
    "driver": {
      "name": "Driver Name",
      "vehicleNumber": "MH00AB0000",
      "vehicleType": "cercaGlide"
    },
    "trip": {
      "rideDate": "2026-04-01T10:00:00.000Z",
      "pickup": "Pickup address",
      "dropoff": "Drop address",
      "startedAt": "2026-04-01T09:30:00.000Z",
      "completedAt": "2026-04-01T10:00:00.000Z",
      "distanceInKm": 12,
      "durationInMinutes": 30
    },
    "fareBreakdown": {
      "baseFare": 100,
      "distanceCharges": 350,
      "timeCharges": 50,
      "waitingCharges": null,
      "tollCharges": null,
      "parkingCharges": null,
      "additionalCharges": null,
      "bookingPlatformFees": null,
      "discount": null,
      "taxes": null,
      "finalPayableAmount": 500
    },
    "payment": {
      "method": "CASH",
      "status": "paid",
      "transactionReference": null,
      "amountPaid": 500,
      "outstandingAmount": 0,
      "refundAmount": 0,
      "refundReference": null
    }
  }
}
```

Fare components unavailable in the stored ride are `null`; they are not derived from current pricing. Payment status values include `pending`, `paid`, `failed`, `partial`, `refunded`, and `partially_refunded`.

### `GET /api/user/rides/:rideId/invoice/download`

Returns a generated PDF with `Content-Type: application/pdf`, a `Content-Disposition: attachment` filename, and private/no-store caching. The route has the same customer ownership and completion checks as invoice details.

```http
GET /api/user/rides/65f000000000000000000001/invoice/download
Authorization: Bearer <customer-jwt>
```

Expected errors include `401` for missing/invalid authentication, `404` for a ride not owned by the customer or not completed, `400` for invalid query filters, and `409` (`INVOICE_DATA_UNAVAILABLE`) when a historical ride lacks a recorded total fare.

## Postman testing

1. Obtain a customer bearer JWT using the existing user login flow.
2. Set `baseUrl` and `customerToken` environment values.
3. Add a request for `GET {{baseUrl}}/api/user/payments/history`; try page/limit, each status filter, date bounds, invalid status, invalid dates, and `limit=101`.
4. Choose a completed ride returned for that token and request `GET {{baseUrl}}/api/user/rides/{{rideId}}/invoice`.
5. Change to a different customer token and repeat the invoice request; the ride should not be disclosed.
6. Request the download route. In Postman use **Send and Download** and verify a PDF opens with the returned invoice number.
7. Test a completed unpaid cash/online ride, confirm cash collection or verify online payment through the existing payment flow, then reload invoice details and verify the current customer payment status updates.
8. Use a completed historical ride with missing fare data to verify `invoiceAvailable: false` in history and `409 INVOICE_DATA_UNAVAILABLE` for invoice detail.
9. Verify driver commission/dues independently; they must not alter customer invoice amount/status.

## Flutter integration

Use the existing logged-in customer's bearer token for all three endpoints. A history model can map `rideId`, `bookingId`, `invoiceNumber`, `rideDate`, `pickup`, `dropoff`, `totalRideFare`, `currency`, `paymentMethod`, `paymentStatus`, `rideStatus`, and `invoiceAvailable`. Use `invoiceAvailable` to enable/disable the row's **View Invoice** action.

Suggested flow:

1. Payments tab calls history with `page` and `limit` and appends pages using `pagination.totalPages`.
2. Selecting **View Invoice** calls `/api/user/rides/{rideId}/invoice` and renders `company`, `trip`, `fareBreakdown`, and `payment`.
3. Download/share calls `/api/user/rides/{rideId}/invoice/download` with the same bearer token. Save the response bytes to a temporary `.pdf` and pass that path to the app's preferred sharing plugin. Do not construct invoice PDFs or calculate fare/payment status in Flutter.
4. For a `401`, use the normal app re-authentication flow. For `409 INVOICE_DATA_UNAVAILABLE`, display that the invoice is unavailable rather than generating values client-side.

The PDF uses the same invoice snapshot as the JSON endpoint and can be downloaded or shared as an attachment.

## Historical backfill

On-demand backfill occurs when a customer requests history/details. No mandatory data migration is needed. For a bulk backfill:

```powershell
node scripts\backfill-invoices.js
node scripts\backfill-invoices.js --limit 100
node scripts\backfill-invoices.js --apply
node scripts\backfill-invoices.js --apply --limit 100
```

The default mode is a dry run (it creates/verifies the required indexes but does not create invoice records). `--apply` creates invoices only for completed rides with a rider reference and a stored `fare` or `fareBreakdown.finalFare`. It does not use `fareAtBooking`, reprice trips, infer payment references, or alter payment statuses. Review the dry-run counts first and run `--apply` with a production database backup and appropriate database permissions.

## Production deployment

1. Configure `INVOICE_COMPANY_NAME` (defaults to `CERCA`), `INVOICE_COMPANY_ADDRESS`, `INVOICE_COMPANY_CONTACT`, and `INVOICE_COMPANY_GSTIN` where applicable. These are snapshotted for each invoice. Set `INVOICE_COMPANY_LOGO_PATH` to an absolute/local readable image path for PDF embedding; optionally set `INVOICE_COMPANY_LOGO_URL` for the JSON response. A missing logo file is logged and the PDF falls back to the CERCA wordmark.
2. Deploy on Node.js 20.19+ and install locked dependencies with `npm ci`; PDFKit is included in `package.json` and `package-lock.json` (its current transitive dependencies require this runtime baseline).
3. Deploy the application with MongoDB index-creation permissions. Run the backfill command in dry-run mode to create/verify the unique invoice indexes and ride-history index; verify uniqueness on `invoiceNumber`, `ride`, and `InvoiceCounter.key`.
4. Review the backfill dry-run counts, then optionally apply invoices as described above.
5. Confirm the application can read the configured logo file. Verify a PDF download and the error logs before enabling the Payments tab for all customers.
6. Roll out Flutter using the endpoints and bearer authentication described above. Existing ride, wallet, commission, payout, and settlement data is not migrated or rewritten.

## Verification and limitations

- `node --test tests/invoiceHistory.test.js` — 9 tests pass, including snapshot idempotency, ownership, cash/online/refund summaries, filters, and PDF generation.
- Focused regression command covering cash collection, payment disputes, ride-payment resolution/completion, and user OTP authentication — 34 tests pass.
- The complete `npm.cmd test` suite did not finish in this environment: a Redis-dependent test repeatedly received `ECONNREFUSED ::1:6379`; the run was stopped after the reconnect loop. No MongoDB-backed integration test was run.
- This repository does not persist separate customer-charged platform-fee or tax fields in the ride fare breakdown. Those invoice lines remain null unless the ride actually stores them; do not infer them from current settings. No GST is calculated.
- Older rides do not contain a historical vehicle/driver profile snapshot. Driver name and vehicle number therefore remain null unless the ride already carries a snapshot; current customer profile name may be used. New invoices capture driver and active vehicle details at completion.
- Refund status/amount is refreshed from verified Razorpay refund webhooks and the ride's stored refund fields. Refunds not recorded on the ride by an authoritative backend flow cannot be reconstructed by this feature.
- The repository does not include a live MongoDB integration test for simultaneous writes. Idempotency is enforced by MongoDB unique indexes plus an upsert and tested at service level; verify indexes are present before production traffic.
