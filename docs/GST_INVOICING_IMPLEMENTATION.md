# Business profiles and GST invoicing

Implemented in the existing Node.js/Express/Mongoose backend. GST is OFF by default. No production deployment, live gateway request, email delivery or production migration was performed.

## Repository review and implementation plan

Reviewed user authentication and profile updates; both REST and socket booking; hourly rental package/overage calculations; destination changes and completion; invoice model, counter, service, PDF and payment history; Razorpay and wallet finalization; `AdminEarnings`, company dues and transactional automatic settlement; Settings/public settings; existing Nodemailer and BullMQ workers.

The implementation extends these modules. It does not add a second fare calculator, invoice collection, payment gateway integration or payout ledger. The additional note collection stores correction documents; invoice email metadata is a MongoDB outbox feeding the existing Redis/BullMQ infrastructure.

Plan executed: authenticated profiles and private booking snapshots; versioned tax settings and integer tax engine; fare/commission integration; invoice numbering and delivery; admin reporting/notes; additive migration; regression and MongoDB integration tests; mobile/admin/deployment guides.

## Production gates and unresolved decisions

`GST_CALCULATIONS_ENABLED=false` is the initial setting. Publishing a version does not enable runtime GST. Before enabling it, obtain written CA/accounting approval for:

- Supplier identity and whether CERCA is the supplier/e-commerce operator liable to collect GST for each service. Only `company_collects` is implemented. Reverse charge, driver-liable GST, multiple supplier registrations, commission-service GST and ITC accounting need separate approved implementations.
- Normal/intercity and rental SACs, rates, inclusive/exclusive pricing, component treatment, discount attribution, toll/parking pass-throughs, minimum fare/quote adjustments and rounding. No rate is seeded. Example 5% rates in tests/docs are arithmetic fixtures, not tax advice.
- `net_of_gst` commission basis and cash GST remittance. An enabled version requires `cashTaxCollectionApproved: true` and an approval reference. This is the explicit authorization to include collected customer tax in company dues; it is separate from CERCA revenue.
- The place-of-supply rule for rentals versus passenger transport, UTGST jurisdictions and source of location evidence. `pickupStateCode`/`recipientStateCode` are validated jurisdiction codes supplied by the app; this release does not independently geocode them. Validate this evidence process before enabling production calculations.
- Timing: new bookings select the version effective at their scheduled start, or booking time for immediate rides. The chosen version is pinned through completion. Rate transitions, rescheduling across effective dates, statutory time-of-supply exceptions and rate changes affecting already-booked rides require CA review. Old rides are never retroactively taxed.
- IRP applicability based on the actual supplier, turnover history, service classification and exemptions. An enabled configuration requires an explicit `exempt` or `not_applicable` assessment and reason; exemption also requires an invoice declaration. IRP-required supplies are blocked because IRP registration is not implemented.
- Required declarations, supplier signature/electronic-ticket treatment, recipient state evidence, document retention and notes/refunds reconciliation.

The GSTN publication describes the turnover threshold and passenger-transport exemption, but that alone cannot establish CERCA's treatment, especially for rental or platform supplies. See [GSTN e-invoice brochure](https://www.gstn.org.in/assets/mainDashboard/Pdf/IITF%202026/e-Invoice%20Brochure%20Design_5th%20Nov%2026.pdf) and [IRP exemption declaration guidance](https://einvoice6.gst.gov.in/content/e-invoice-exemption-declaration-functionality-made-available/). Place-of-supply and invoice particulars must be assessed against [the IGST Act](https://cbic-gst.gov.in/hindi/IGST-bill-e.html) and [CBIC invoice rules](https://cbic-gst.gov.in/gst-invoice-rules.html).

## Workflow

1. Rider saves a complete business profile, optionally requests provider verification, then enables the profile. Format/checksum validation leaves it `unverified`.
2. Quote/booking uses `billingType`, defaulting to `personal`. Business requests require a validated rider bearer token. The server reads the profile; client-supplied billing snapshots and verification flags are never trusted.
3. Existing fare/rental modules calculate their normal amounts. The GST adapter converts components to integer paise, applies the approved version and returns gross payable plus tax breakdown. Personal trips can also be taxable.
4. Booking persists immutable business/configuration/place-of-supply snapshots. Existing rupee fields remain compatible; `taxSnapshot` contains authoritative paise totals. `fareAtBooking` remains the pre-tax input-price basis for existing quote-floor calculations.
5. Completion claims the existing atomic completion lock, recalculates actual fare/overage, calculates GST and persists gross fare and tax together. GST fare recalculation errors fail completion for retry instead of silently using an inaccurate tax total.
6. Existing wallet/Razorpay/cash finalization remains responsible for collection. The invoice is issued for completed rides regardless of whether payment is pending or paid. Payment updates are displayed separately; invoice financial snapshots are not rewritten.
7. Existing invoice service atomically upserts one original per ride. The PDF is generated privately on download or in the email worker. The invoice row holds durable email intent; background recovery issues missing invoices for new completed rides.
8. BullMQ workers claim the Mongo email state atomically, generate the PDF in memory and send via Nodemailer SMTP. Background errors do not interrupt trip completion. Recovery runs every 30 seconds when the worker is enabled.

## APIs

All `/api/user` endpoints require the existing rider bearer token. `/admin/gst` requires authenticated `ADMIN`. Errors use the existing `AppError`/error handler conventions.

| Method | Endpoint | Purpose |
|---|---|---|
| GET | `/api/user/business-profile` | Own profile or null |
| PUT | `/api/user/business-profile` | Create/replace complete details; keeps enabled status; changed details reset verification |
| PATCH | `/api/user/business-profile/status` | Enable/disable |
| POST | `/api/user/business-profile/verify-gstin` | Verify saved GSTIN through configured HTTPS adapter |
| POST | `/api/rides/calculate-fare` | Existing fare estimate plus GST |
| POST | `/api/rides/calculate-all-fares` | Existing all-category normal estimates plus GST |
| POST | `/api/rides` | Existing normal/intercity/rental/scheduled booking plus billing snapshot |
| GET | `/api/user/payments/history?billingType=business` | Existing pagination/date/payment filters plus billing filter |
| GET | `/api/user/rides/:rideId/invoice` | Own invoice, tax, rental details and correction notes |
| GET | `/api/user/rides/:rideId/invoice/download` | Private PDF |
| POST | `/api/user/rides/:rideId/invoice/resend` | Queue delivery to original saved billing email |
| GET | `/api/user/rides/:rideId/invoice/notes/:noteId/download` | Private correction-note PDF |
| GET, POST | `/admin/gst/configuration` | Read history / append approved effective-dated version |
| GET | `/admin/gst/invoices` | Invoice and delivery monitoring with filters |
| GET | `/admin/gst/report` | Invoiced GST and fully paid GST separately; notes separately |
| GET | `/admin/gst/export.csv` | CSV, integer paise columns, max 10,000 rows |
| POST | `/admin/gst/invoices/:invoiceId/email/retry` | Operator retry |
| GET, POST | `/admin/gst/invoices/:invoiceId/notes` | List/issue credit or debit note |
| GET | `/admin/gst/invoices/:invoiceId/notes/:noteId/download` | Private note PDF |

Existing `/rides` aliases remain. Destination quote/update uses the same pinned tax configuration. Existing generic user/settings updates reject protected billing fields and Mongo operator injection; generic ride updates cannot alter financial state. Legacy socket immediate bookings use the same GST adapter and require handshake authentication for business. GST-enabled rentals/scheduled special booking types must use the canonical REST endpoint, which supports current rental packages instead of the legacy socket's fixed-price package logic.

### Request/response examples

The GSTIN below is a checksum-valid synthetic fixture, not a verified registration.

```json
PUT /api/user/business-profile
{
  "legalName": "Example Company",
  "gstin": "27ABCDE1234F1Z0",
  "billingAddress": "10 Example Road",
  "state": "Maharashtra",
  "stateCode": "27",
  "pinCode": "400001",
  "email": "billing@example.com"
}
```

Response: `200 {"success":true,"data":{...submittedFields,"enabled":false,"verification":{"status":"unverified"}}}`. Enable with `PATCH .../status {"enabled":true}`. Verification takes no client identity fields and returns `{formatValid:true,verification:{status,checkedAt,provider,reference}}`. Missing provider returns 503; provider failure returns 502 and never promotes verification.

Add these fields to the existing valid quote/booking body:

```json
{
  "billingType": "business",
  "pickupStateCode": "27",
  "recipientStateCode": "27",
  "rideType": "rental",
  "scheduleType": "scheduled",
  "scheduledAt": "2027-01-15T04:30:00.000Z",
  "packageCode": "4H_40KM",
  "vehicleType": "cercaZip",
  "paymentMethod": "CASH",
  "pickupLocation": {"type":"Point","coordinates":[72.8777,19.0760]},
  "pickupAddress": "Mumbai"
}
```

Quote shape remains `{success:true,data:{fareBreakdown:{baseFare,...,finalFare,fareBeforeGst,gst}}}`. For a test-only exclusive 5% rate and INR 100 input: `gst={version:1,placeOfSupply:"27",taxablePaise:10000,cgstPaise:250,sgstPaise:250,utgstPaise:0,igstPaise:0,taxPaise:500,netFarePaise:10000,totalPaise:10500,...}`. `finalFare=105`. Business snapshots are deliberately absent from generic booking/ride/socket responses. Fetch own invoice to display full billing details.

Resend returns `202 {"success":true,"data":{"status":"pending"}}`. A distributed per-invoice 15-minute cooldown and existing process-level user limiter (five/hour) apply. Pending/sending jobs cannot be duplicated. Admin configuration and note examples are in the admin guide.

## Schema and indexes

| Model | Additions / semantics |
|---|---|
| User | `businessProfile` Mixed, `select:false`; legal details, enabled and provider verification |
| Ride | immutable `billingType`, hidden immutable `businessBillingSnapshot`, hidden immutable `gstConfigSnapshot`, immutable place/state codes; `fareBeforeGst`, `taxSnapshot`; `invoiceAutomation`, `invoiceId` recovery pointer |
| Settings | `gstInvoicing.revision`, append-only `versions[]`; no seeded GST rate |
| Invoice | immutable business/tax/config/rental/payment snapshots, financial year; durable email status/attempt/generation/timestamps/failure metadata; `noteRevision` concurrency lock |
| InvoiceCounter | Existing atomic counter reused, key per prefix/document kind/financial year |
| InvoiceNote | New immutable credit/debit documents linked to original, globally unique number/idempotency key, reason, tax snapshot, issuer and reconciliation status |
| AdminEarnings | `customerGstPaise`, `customerTotalPaise`, `gstLiabilityModel`; existing grossFare is the net commissionable fare |

Existing unique invoice ride/number indexes remain. Added invoice billing/date and email status/next-attempt indexes; ride billing/history and recovery indexes; note invoice/date and unique number/key indexes. `createIndexes` is additive; migration refuses duplicate keys and multiple Settings rows. No historical monetary record is modified.

Invoice format: `CERI/2627/000001`; credit/debit series use `C`/`D`. Prefix length 1–3 and sequence digits 4–6 keep numbers within 16 characters. Financial year starts April 1 in IST, based on issue date. Counters never reset in place; a new FY uses a new key. Concurrent losing requests may consume numbers (gaps are possible); issued numbers cannot collide or be reused. Keep the prefix stable within a registration/year unless the CA approves another series.

## Calculation examples (illustrative, not approved rates)

| Inputs | Result in paise |
|---|---|
| INR 100, exclusive 5%, intra-state | net 10000; CGST 250; SGST 250; payable 10500 |
| INR 105, inclusive 5%, inter-state | net 10000; IGST 500; payable 10500 |
| INR 100.10, exclusive 5%, approved UT | tax 501; CGST 250; UTGST 251; payable 10511 |
| Rental INR 1000 + INR 80 km overage + INR 20 minute overage, exclusive 5% | net 110000; tax 5500; payable 115500 |

Each line specifies taxable/non-taxable treatment, optional rate/SAC override. Discounts are signed negative lines. Minimum-fare/quote residuals are explicit `adjustment` lines. The aggregate of original components always equals the existing fare before tax. Tax uses BigInt ratios, half-away-from-zero rounding to paise; an odd intra-state tax paise goes to SGST/UTGST. Existing distance/time calculations retain their established rupee-based behavior; the tax boundary converts amounts to paise. Mixed-rate discount allocation must be explicitly approved; the engine does not infer an allocation across different supplies.

## Commission and settlement impact

The existing percentage commission settings and rental base/overage commission percentages are preserved. New GST rides split `netFarePaise / 100`, so tax is neither driver earning nor platform revenue. Rental base uses its own net tax line; overage uses the remaining net fare. Legacy untaxed records retain existing behavior.

Example with approved 20% commission: INR 100 net + INR 5 GST gives driver INR 80, CERCA revenue INR 20 and tax liability INR 5. For cash, the driver collects INR 105 and owes INR 25 (20 commission + 5 collected tax). For Razorpay, the existing automatic settlement gets INR 80 of eligible online earnings; GST never becomes payout credit. Against INR 25 prior cash dues, INR 55 remains available. Unique earning-per-ride and existing driver transactions/idempotency remain in effect.

Legacy earnings backfill explicitly skips GST rides because it cannot safely repair tax allocations. Corrections use notes and an accounting review; no automatic refund, additional driver deduction or settlement rewrite is performed by issuing a note.

## Email and security

Existing Nodemailer is reused; SES SMTP requires no new dependency. States: `disabled`, `pending`, `sending`, `sent`, `failed`, `ambiguous`. Five automatic attempts per generation with exponential delays; rejected SMTP requests or PDF/setup failures retry. Uncertain SMTP acceptance or stale sending claims become `ambiguous`; an operator must verify non-delivery before retrying. SMTP cannot provide exactly-once acceptance across network/process failures, so the service avoids blind retries in this case. `sent` means SMTP acceptance, not inbox delivery. Bounce/complaint feedback is not integrated.

PDFs are generated in memory; there is no public upload/S3 URL. Downloads check authenticated ride ownership and send `private, no-store`. Business profile fields are hidden from ordinary user queries; ride business/config snapshots are hidden from queries and generic serialization. Stored invoices/notes protect financial fields from normal Mongoose updates/replacement/deletion. Direct database administrator writes remain outside application enforcement.

## Validation and known limits

Tests cover GSTIN checks, profile auth/validation, profile changes/disable, pinned normal/rental/scheduled booking adapters, rental overages, tax modes/jurisdictions, atomic invoice creation, immutable snapshots, unauthorized invoice/download/resend, email retry/deduplication/ambiguity, historical compatibility, admin config CAS, correction-note idempotency/overcredit and real MongoDB automatic settlement. External verification, SMTP and Razorpay network calls are mocked or disabled; no credentials were used. The tests use disposable local MongoDB replica sets. See the validation results appended below.

Limitations: no IRP integration; no automatic note refund/ledger adjustment; no bounce ingestion; no independently verified pickup jurisdiction; no full live mobile/socket/SES acceptance test; no immutable stored PDF byte artifact (financial snapshots are immutable and PDFs are rendered on demand); no multi-registration supplier selection; no tax on cancellation charges or tax-return filing automation. Report `collectedTaxPaise` includes fully paid originals only; partial payments/refunds and notes need separate reconciliation. All-category rental quoting retains the existing normal-only endpoint behavior; use rental `calculate-fare` per vehicle category.

See [Flutter integration](GST_FLUTTER_INTEGRATION.md), [admin integration](GST_ADMIN_INTEGRATION.md), and [deployment/SES/migration](GST_DEPLOYMENT_GUIDE.md).
