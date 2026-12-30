# Admin Panel integration

All routes below are rooted at `/admin/gst`, require the existing admin bearer token and role `ADMIN`, and return private/no-store responses. Do not expose this data through public Settings APIs. Existing generic `/admin/settings` cannot write `gstInvoicing`; use the append-only configuration API.

## Configuration screen

GET `/configuration` returns `{success:true,data:{revision,versions},runtimeEnabled}`. Show saved version history, effective timestamps, approval references and runtime gate separately. A saved version may be future-effective; publishing does not itself enable `GST_CALCULATIONS_ENABLED`.

POST `/configuration` requires a future ISO timestamp and the revision read from GET. A 409 means another update won or the effective date is not later than all prior versions: reload, review and submit again. Published versions cannot be edited/deleted. Disable future bookings by appending `{enabled:false}` at a later effective time; existing rides keep their snapshots.

Example below uses **test-only illustrative values**. Replace every business/rate/classification/declaration decision with the CA-approved values. `rateBps=500` means 5%; `1800` means 18%. Every component needs an explicit treatment, even if currently unused.

```json
{
  "expectedRevision": 0,
  "effectiveFrom": "2027-01-15T00:00:00.000Z",
  "config": {
    "enabled": true,
    "approvalReference": "CA-APPROVAL-REFERENCE",
    "supplier": {
      "legalName": "Example CERCA Entity",
      "gstin": "27ABCDE1234F1Z0",
      "address": "Registered address",
      "state": "Maharashtra",
      "stateCode": "27",
      "pinCode": "400001"
    },
    "liabilityModel": "company_collects",
    "commissionBasis": "net_of_gst",
    "cashTaxCollectionApproved": true,
    "irp": {"status":"exempt","reason":"CA-confirmed classification and exemption"},
    "invoiceDeclaration": "Replace with the required CA-approved declaration.",
    "utgstStateCodes": ["04","26","31","35","38"],
    "numbering": {"prefix":"CER","digits":6},
    "email": {"automatic":true},
    "rules": {
      "normal": {
        "rateBps":500,
        "sac":"996412",
        "pricing":"exclusive",
        "placeOfSupplyRule":"passenger_transport",
        "components": {
          "baseFare":{"taxable":true},
          "distanceFare":{"taxable":true},
          "timeFare":{"taxable":true},
          "rentalBase":{"taxable":true},
          "extraKm":{"taxable":true},
          "extraMinutes":{"taxable":true},
          "pickupWaitCharge":{"taxable":true},
          "tollCharges":{"taxable":false},
          "parkingCharges":{"taxable":false},
          "driverAllowance":{"taxable":true},
          "otherCharges":{"taxable":true},
          "adjustment":{"taxable":true},
          "discount":{"taxable":true}
        }
      },
      "rental": {
        "rateBps":500,
        "sac":"996412",
        "pricing":"exclusive",
        "placeOfSupplyRule":"recipient_or_supplier",
        "components": {
          "baseFare":{"taxable":true},
          "distanceFare":{"taxable":true},
          "timeFare":{"taxable":true},
          "rentalBase":{"taxable":true},
          "extraKm":{"taxable":true},
          "extraMinutes":{"taxable":true},
          "pickupWaitCharge":{"taxable":true},
          "tollCharges":{"taxable":false},
          "parkingCharges":{"taxable":false},
          "driverAllowance":{"taxable":true},
          "otherCharges":{"taxable":true},
          "adjustment":{"taxable":true},
          "discount":{"taxable":true}
        }
      }
    }
  }
}
```

Success: 201 `{success:true,data:{...normalizedConfig,version:1,effectiveFrom,approvedBy,createdAt}}`. Disable example: `{expectedRevision:1,effectiveFrom:"2027-02-01T00:00:00.000Z",config:{enabled:false}}`.

Fields to explain in UI:

- `passenger_transport`: registered business recipient state; otherwise pickup state. `recipient_or_supplier`: business state, otherwise recorded recipient state, otherwise supplier state. These are supported rule choices, not an automatic determination of the correct legal rule.
- `pricing`: inclusive extracts tax from existing price; exclusive adds it. Never change price mode without confirming the existing tariff basis.
- Component objects accept `taxable`, optional `rateBps`, optional `sac`. A zero rate is explicit, not a default.
- The existing legacy `gst.enabled/percentage` is not the source for this engine.
- `irp.status=required` is rejected. Stop activation and arrange an IRP implementation if applicable.
- No provider credentials belong in these forms or Settings; infrastructure manages environment variables.

## Invoice list and reports

GET `/invoices?page=1&limit=50&billingType=business&from=2027-01-01&to=2027-02-01&emailStatus=failed`. Filters are optional; `from` is inclusive and `to` exclusive, based on invoice issue date. `limit` max 100. Response `{success,data,pagination:{page,limit,total}}`.

Show invoice number, issue date, ride/customer references, billing type, recipient GSTIN, taxable amount, CGST/SGST/UTGST/IGST, customer total and delivery status. All paise values are integers; format by dividing by 100 for display. Treat GSTIN/email/address as restricted administrative information. Do not use raw snapshots in client analytics.

GET `/report` supports issue-date/billing/email filters. `data` groups originals by version/place of supply and sums paise fields. `collectedTaxPaise` separately counts tax from rides whose current payment status is completed. This is not a GST return or fully reconciled cash ledger: partial payments, refunds and notes require accounting reconciliation. `notes` groups credit/debit notes by their own issue dates, without the invoice billing/email filters; `noteFilterScope` explicitly reports this. Do not subtract every note from collected cash automatically.

GET `/export.csv` uses the same invoice filters. It downloads invoice number/date, billing type, recipient GSTIN and tax amounts in paise, with CSV formula escaping. Above 10,000 rows it returns 400: narrow the date window. Export originals and reconcile note report separately. Store downloaded CSV only in authorized accounting storage.

## Failed email monitoring

Filter `/invoices?emailStatus=failed` and `/invoices?emailStatus=ambiguous`. Display `email.attempts`, `claimedAt`, `nextAttemptAt`, `sentAt`, `failureReason`, `messageId`, `to` and `generation`. Sent means SMTP accepted, not final inbox delivery. `disabled` can mean automatic email was off or no saved address.

POST `/invoices/:invoiceId/email/retry {}` returns 202 and resets attempts for a new generation. The same persisted cooldown applies as for riders. For an ambiguous delivery, first check the SES/mail logs; only if acceptance did not occur send `{"confirmDeliveryUnsent":true}`. This is an explicit operator assertion, not an automatic bypass. Never allow front-end retries to loop on a 429. No API permits replacing the saved invoice recipient.

## Credit/debit notes

GET `/invoices/:invoiceId/notes` lists notes. POST requires a stable caller-generated idempotency key, kind, reason and positive integer input-basis paise components. Rates, supplier and place of supply come from the original invoice, never current Settings.

```json
{
  "kind":"credit",
  "reason":"Approved excess-distance correction, support case CASE-123",
  "idempotencyKey":"CASE-123-credit-v1",
  "lines":[{"code":"distanceFare","amountPaise":1000}]
}
```

At an exclusive 5% fixture rate this issues an INR 10 net / INR 0.50 tax credit (1050 paise). At inclusive pricing, `amountPaise` is the tax-inclusive adjustment. The response is 201 `{success:true,data:{number,invoice,kind,reason,taxSnapshot,issuedAt,issuedBy,reconciliationStatus}}`.

Idempotent identical retries return the existing note. Changed payload with the same key returns 409. MongoDB transactions serialize note issuance against the original invoice. Credit total and per-component balance cannot exceed original plus debit notes less prior credits. The original invoice's monetary/supplier/recipient fields are immutable. Note sequences use the existing financial-year counter with separate credit/debit series.

GET `/invoices/:invoiceId/notes/:noteId/download` returns a private note PDF referring to the original number and correction reason. The User App can view notes linked to its own original invoice.

`reconciliationStatus=manual_action_required` is intentional: issuing a note does not refund a Razorpay payment, debit a driver or rewrite a payout. Finish the approved accounting/refund process separately and retain the case reference. Automated note emails, replacement recipient details, note-level tax-return filing and automatic payout adjustments are not part of this release.

## Acceptance checklist

Exercise non-admin denial; version CAS conflict; future effective dates; both price modes; non-taxable components; invoice pagination/CSV; cash and online reports; failed/ambiguous delivery; note idempotency and overcredit rejection. Have the CA approve a rendered normal, rental and correction-note PDF, and verify commission/dues against the existing settlement UI before activating production GST.
