# CERCA – Driver Company Dues & Automatic Settlement System

Complete backend architecture, schema, API, Socket.IO, webhook, migration, security, and frontend integration documentation.

---

## 1. Architecture & Complete Backend Implementation

The Driver Company Dues & Automatic Settlement System implements an integer-paise, transactionally atomic ledger over CERCA's existing `AdminEarnings`, `Payout`, `Settings`, `Driver`, and `Razorpay` infrastructure, following the settlement priority:

1. **Automatic Earnings Adjustment** (`AUTO_ADJUSTMENT`): Confirmed online driver earnings (`RAZORPAY`, `WALLET`, `HYBRID`, `ONLINE`, plus eligible cancellation settlements) are automatically netted against oldest outstanding cash company dues (FIFO by `rideDate`, `_id`) in both directions.
2. **Manual Razorpay Dues Payment** (`RAZORPAY_PAYMENT`): Drivers pay remaining company dues through CERCA's existing Razorpay merchant integration (`create-order` → `verify` + webhook recovery).
3. **Authorized Admin Offline Collection** (`MANUAL_COLLECTION`): Main `ADMIN` users record offline cash collections idempotently through the centralized settlement service.

### Core Design Guarantees
- **Integer Paise Arithmetic**: All settlement math (`utils/driverSettlementMath.js`) runs in safe integer paise before converting to INR for API responses.
- **MongoDB Replica-Set Transactions**: `withDriverTransaction` (`utils/driverAutoSettlement.service.js`) verifies replica-set / `mongos` transaction support (`assertTransactionSupport`) and rejects standalone MongoDB rather than falling back to non-atomic updates.
- **Per-Driver Serialization**: Every financial operation increments `driver.settlementRevision` inside a snapshot-isolated transaction (`readConcern: 'snapshot'`, `writeConcern: { w: 'majority' }`) to prevent concurrent races between auto-adjustment, Razorpay verification, webhooks, manual admin collection, and payout reservation.
- **Immutable Audit Ledger**: Every adjustment, gateway payment, manual collection, refund, and reversal creates a permanent `DriverSettlement` document (`Models/Driver/driverSettlement.model.js`) with explicit `debitAllocations` and `creditAllocations`.
- **Purpose Isolation**: `utils/customerPaymentPurpose.js` prevents driver dues payments (`DRIVER_DUES_SETTLEMENT`) from being redeemed as customer ride or wallet payments, and customer payment endpoints verify `captured` status, INR currency, and exact paise amounts.

---

## 2. Newly Created Files

| File | Purpose |
| --- | --- |
| `Models/Driver/driverSettlement.model.js` | Permanent audit ledger model for driver dues, auto-adjustments, Razorpay dues payments, manual collections, reversals, and refunds |
| `Models/Admin/razorpayWebhook.model.js` | Idempotent webhook attempt/status tracking model keyed by SHA-256 of raw request bytes |
| `utils/driverSettlementMath.js` | Integer-paise conversion (`paise`, `paymentPaise`), FIFO allocation (`allocateSettlementFIFO`), and balance aggregation (`calculateDriverSettlementBalance`) |
| `utils/driverAutoSettlement.service.js` | Centralized transactional settlement engine (`processAutomaticAdjustment`, `collectManual`, `reservePayout`, `transitionPayout`, `loadAndReconcile`, `reverseInTransaction`) |
| `utils/razorpayWebhook.service.js` | Raw-body HMAC-SHA256 webhook verification and idempotent routing for driver dues and customer events |
| `utils/customerPaymentPurpose.js` | Cross-purpose guard (`assertCustomerPayment`, `verifyCustomerPayment`, atomic `creditCapturedWalletTopup`) |
| `utils/driverSettlementNotifications.js` | Authenticated Socket.IO financial rooms (`financial:driver:{driverId}`, `financial:admin`) and post-commit socket + FCM delivery |
| `middleware/driverFinancialAuth.js` | `financialDriverAuth` & `requireDriverOwner` (JWT verification + `:driverId` ownership enforcement) |
| `Controllers/Driver/settlement.controller.js` | Driver and Admin settlement HTTP handlers (`summary`, `history`, `detail`, `receipt`, `manual`, `adminSummary`, `outstanding`, CSV exports) |
| `Routes/Driver/settlement.routes.js` | Driver settlement endpoints mounted under `/drivers` |
| `src/workers/driverSettlement.worker.js` | Periodic reconciliation, overdue reminder notifications, Razorpay order/refund recovery, and notification delivery |
| `scripts/migrateDriverSettlements.js` | Idempotent historical backfill/migration CLI (`--apply` optional; dry-run by default) |
| `tests/driverAutoSettlement.test.js` | Replica-set integration tests covering all 30+ settlement, concurrency, webhook, refund, payout, and migration scenarios |
| `tests/driverSettlementController.test.js` | Controller unit tests for filters, pagination, summary, receipt, admin summary, outstanding, manual collection, and CSV export |

---

## 3. Modified Files

| File | Summary of Changes |
| --- | --- |
| `Models/Admin/adminEarnings.model.js` | Added `settlement` subdocument (paise balances, `sourceFingerprint`, `reviewReason`), `settlementDirty`, and `ONLINE_NETTED` in `cashPlatformReceivable.paymentMethod` |
| `Models/Admin/settings.modal.js` | Added `driverSettlementConfigurations` defaults |
| `Models/Driver/driver.model.js` | Added `settlementRevision` (write lock) and `settlementReminderAt` |
| `Models/Driver/payout.model.js` | Added `allocationVersion`, `idempotencyKey` (unique partial index), and per-earning `allocations` array |
| `Models/Driver/ride.model.js` | Removed obsolete/conflicting field adjustment so ride model stays aligned |
| `Models/User/walletTransaction.model.js` | Added unique partial index `unique_completed_wallet_topup_payment` for idempotent wallet top-ups |
| `Controllers/Driver/earnings.controller.js` | Integrated `processAutomaticAdjustment` into `getCashOwedSummary`, `idempotency-key` support on `create-order`, and added `availableOnlineEarnings`/`reservedPayoutAmount` to `getDriverEarnings` |
| `Controllers/Driver/payout.controller.js` | Routed `requestPayout` through `reservePayout` and `getAvailableBalance` through reconciled settlement balance |
| `Controllers/Driver/driver.controller.js` | Delegated `markCashCollected` earnings sync to `syncAdminEarningsAfterRidePaid` |
| `Controllers/Admin/driverEarnings.controller.js` | Routed `collectCashPlatformReceivable` through `collectManual`; triggered settlement reconciliation on `updateEarningStatus` / `bulkUpdateEarningStatus` |
| `Controllers/Admin/payments.controller.js` | Routed `processPayout` through `transitionPayout` and `refundPayment` through `syncAdminEarningsAfterRidePaid` |
| `Controllers/adminSettings.controller.js` | Added merge/validation for `driverSettlementConfigurations` (blocks `restrictNewRidesOnOverdue: true` without approved enforcement policy) |
| `Controllers/payment.controller.js` | Wired `handleRazorpayWebhook` to `utils/razorpayWebhook.service`, enforced `captured` status, `INR`, order matching, and excluded driver settlement orders from ride verification |
| `Controllers/User/wallet.controller.js` | Secured `topUpWallet` and `processHybridPayment` with `verifyCustomerPayment`, atomic transactions, and `syncAdminEarningsAfterRidePaid` |
| `Controllers/User/paymentDispute.controller.js` | Added `assertCustomerPayment` guard on dispute Razorpay verification |
| `Routes/Driver/driver.routes.js` | Protected `PATCH /:driverId/rides/:rideId/mark-cash-collected` with `financialDriverAuth` |
| `Routes/Driver/earnings.routes.js` | Applied `financialDriverAuth` and 15-minute `express-rate-limit` (10 req) on `pay-cash-dues/create-order` |
| `Routes/Driver/payout.routes.js` | Applied `financialDriverAuth` and added `POST /:driverId/payout/:payoutId/cancel` |
| `Routes/admin.routes.js` | Mounted `/admin/driver-settlements*` and `/admin/drivers/:driverId/settlements/history` with `authenticateAdmin` + `requireRole(['ADMIN'])` |
| `Routes/Admin/payments.routes.js` | Restricted `PATCH /admin/payments/payouts/:id/process` to `requireRole(['ADMIN'])` |
| `utils/driverCashSettlement.service.js` | Removed hardcoded Razorpay keys; implemented atomic order creation, signature/capture/amount/currency/ownership validation, FIFO allocation, webhook handling, and refund reconciliation |
| `utils/driverNetSettlementBalance.js` | Updated ledger calculations to prefer `settlement.version === 1` paise balances and delegate `fetchDriverNetSettlement` to `processAutomaticAdjustment` |
| `utils/adminEarningsSettlement.js` | Added transactional `syncAdminEarningsAfterRidePaid` with legacy invalid split repair |
| `utils/rideEarningsSplit.js` | Supported settings-driven commission percentages in paise |
| `utils/beforeStartCancelSettlement.js` | Passed `pricingConfigurations` to `computeRideEarningsSplit` |
| `utils/backfillEarnings.js` | Updated backfill helper compatibility with settings-driven split |
| `utils/ride_booking_functions.js` | Removed hardcoded Razorpay keys; triggered `processAutomaticAdjustment` on cancellation earnings; added `assertCustomerPayment` and `captured` checks |
| `utils/socket.js` | Registered financial sockets (`registerFinancialSocket`), removed hardcoded Razorpay keys, passed settings to `computeRideEarningsSplit`, used `$setOnInsert` + `syncAdminEarningsAfterRidePaid` in `storeRideEarnings` |
| `utils/driverAuth.js` | Removed hardcoded `LEGACY_JWT_SECRET` fallback |
| `utils/paymentDispute/gatewayReconcile.service.js` | Added `assertCustomerPayment` guard |
| `db.js` | Removed hardcoded fallback MongoDB URI; requires `process.env.MONGODB_URI` |
| `index.js` | Preserved raw body buffer (`req.rawBody`) for `/api/v1/payment/webhook`, mounted `/drivers` settlement routes, started `driverSettlement.worker` |
| `.gitignore` | Ignored `*.pem`, `*-key`, `*.key`, `.settlement-test/`, `settlement-migration-report*.json` |
| `API_ROUTES_DOCUMENTATION.json` | Added driver settlement, dues payment, payout cancellation, and admin settlement endpoints |
| `SOCKET_EVENTS_DOCUMENTATION.json` | Added settlement socket events and `financial:driver:{driverId}` / `financial:admin` rooms |
| `tests/*.test.js` | Updated existing tests for strict env vars / atomic services and added comprehensive settlement test suites |

---

## 4. Database Schema Changes

### `DriverSettlement` (`Models/Driver/driverSettlement.model.js`)
- `driverId` (`ObjectId`, ref `Driver`, required)
- `settlementNumber` (`String`, required, unique)
- `idempotencyKey` (`String`, required, unique)
- `settlementType`: `['AUTO_ADJUSTMENT', 'RAZORPAY_PAYMENT', 'MANUAL_COLLECTION', 'REVERSAL', 'REFUND']`
- `amountPaise`, `previousDuesPaise`, `remainingDuesPaise`, `previousAvailableEarningsPaise`, `remainingAvailableEarningsPaise`, `unallocatedPaise`, `refundedPaise` (non-negative safe integers)
- `currency`: `'INR'`
- `paymentMethod`: `String` (`'ONLINE_NETTED'`, `'RAZORPAY'`, `'MANUAL_CASH'`)
- `paymentStatus`: `['PENDING', 'PROCESSING', 'SUCCESS', 'FAILED', 'CANCELLED', 'REFUNDED', 'REVERSED']`
- `razorpayOrderId`, `razorpayPaymentId`, `gatewayRefundId`: unique partial string indexes (`{ $type: 'string' }`)
- `targetEarningId`, `processedBy`, `reversalOf`
- `debitAllocations`, `creditAllocations`: `[{ earningId, rideId, amountPaise }]`
- `reconciliationRequired` (`Boolean`), `failureReason` (`String`), `notes` (`String`, max 1000), `settledAt` (`Date`), `notifiedAt` (`Date`)
- Indexes: `{ driverId: 1, createdAt: -1 }`, `{ paymentStatus: 1, settlementType: 1, createdAt: -1 }`

### `AdminEarnings` (`Models/Admin/adminEarnings.model.js`)
- `settlement`: `{ version, recognized, creditedPaise, availablePaise, adjustedPaise, reservedPaise, paidPaise, originalDuesPaise, duesPaise, recoveryReviewPaise, reviewReason, sourceFingerprint }`
- `settlementDirty`: `Boolean` (indexed, default `true`)
- `cashPlatformReceivable.paymentMethod`: enum `['MANUAL_CASH', 'RAZORPAY', 'ONLINE_NETTED']`

### `Payout` (`Models/Driver/payout.model.js`)
- `allocationVersion` (`Number`)
- `idempotencyKey` (`String`, unique partial index)
- `allocations`: `[{ earningId, rideId, amountPaise }]`

### `Driver` (`Models/Driver/driver.model.js`)
- `settlementRevision` (`Number`, default `0`)
- `settlementReminderAt` (`Date`)

### `Settings` (`Models/Admin/settings.modal.js`)
- `driverSettlementConfigurations`:
  - `enabled` (default `true`)
  - `autoAdjustmentEnabled` (default `true`)
  - `onlinePaymentEnabled` (default `true`)
  - `partialPaymentAllowed` (default `true`)
  - `minimumPaymentAmount` (default `1`, min `1`)
  - `reminderThreshold` (default `500`, min `0`)
  - `outstandingLimit` (default `1000`, min `0`)
  - `gracePeriodDays` (default `3`, min `0`)
  - `reminderIntervalHours` (default `24`, min `1`)
  - `restrictNewRidesOnOverdue` (default `false`)

### `RazorpayWebhook` (`Models/Admin/razorpayWebhook.model.js`)
- `eventId` (`String`, unique SHA-256 of raw body), `event`, `entityId`, `status` (`['PROCESSING', 'SUCCESS', 'FAILED']`), `attempts`, `errorCode`

### `WalletTransaction` (`Models/User/walletTransaction.model.js`)
- Added unique partial index `unique_completed_wallet_topup_payment` on `paymentGatewayTransactionId` where `transactionType: 'TOP_UP'`, `status: 'COMPLETED'`.

---

## 5. Complete API Documentation

All driver endpoints require `Authorization: Bearer <DRIVER_JWT>` where JWT `id === :driverId`.
All admin settlement endpoints require `Authorization: Bearer <ADMIN_JWT>` with role `ADMIN`.

### Driver Endpoints (Mounted under `/drivers`)

| Method | Endpoint | Purpose |
| --- | --- | --- |
| `GET` | `/drivers/:driverId/earnings` | Earnings dashboard (includes reconciled `netSettlementBalance`, `payoutableAmount`, `cashOwedToPlatformAllTime`, `availableOnlineEarnings`, `reservedPayoutAmount`) |
| `GET` | `/drivers/:driverId/earnings/cash-owed-summary` | Reconciles auto-adjustments and lists remaining outstanding cash fee items |
| `POST` | `/drivers/:driverId/earnings/pay-cash-dues/create-order` | Creates Razorpay order for remaining dues (rate-limited: 10 req / 15 min per driver; supports `Idempotency-Key`) |
| `POST` | `/drivers/:driverId/earnings/pay-cash-dues/verify` | Verifies Razorpay signature & captured payment and allocates FIFO against dues |
| `GET` | `/drivers/:driverId/settlements/summary` | Complete settlement summary (balances, lifetime totals, ride-wise dues) |
| `GET` | `/drivers/:driverId/settlements/history` | Paginated settlement transaction history (`page`, `limit`, `settlementType`, `paymentStatus`, `startDate`, `endDate`) |
| `GET` | `/drivers/:driverId/settlements/:settlementId` | Single settlement transaction details |
| `GET` | `/drivers/:driverId/settlements/:settlementId/receipt` | Structured settlement receipt data |
| `GET` | `/drivers/:driverId/payout/available-balance` | Payoutable balance after automatic adjustment & reservations |
| `POST` | `/drivers/:driverId/payout/request` | Reserve eligible online earnings FIFO for bank payout (supports `Idempotency-Key`) |
| `POST` | `/drivers/:driverId/payout/:payoutId/cancel` | Cancel `PENDING` payout and release reserved balance (re-evaluates dues) |

### Admin Endpoints (Mounted under `/admin`)

| Method | Endpoint | Purpose |
| --- | --- | --- |
| `GET` | `/admin/driver-settlements` | Paginated/filterable settlement ledger across all drivers (`?format=csv` for export) |
| `GET` | `/admin/driver-settlements/summary` | Aggregated settlement report by type and status with INR totals |
| `GET` | `/admin/driver-settlements/outstanding` | Driver-wise outstanding dues & ride-wise fee breakdown (`?format=csv` for export) |
| `GET` | `/admin/driver-settlements/:settlementId` | Single settlement transaction detail |
| `GET` | `/admin/drivers/:driverId/settlements/history` | Driver-specific paginated settlement history |
| `POST` | `/admin/driver-settlements/manual` | Authorized offline dues collection (requires `Idempotency-Key` header) |
| `PATCH` | `/admin/drivers/earnings/:earningId/cash-platform-collect` | Legacy per-earning admin collection (routed through centralized `collectManual`) |
| `PATCH` | `/admin/payments/payouts/:id/process` | Transition payout (`PROCESSING`, `COMPLETED`, `FAILED`, `CANCELLED`) atomically |

---

## 6. Request & Response Examples

### `GET /drivers/:driverId/settlements/summary`
**Response (`200 OK`)**
```json
{
  "success": true,
  "data": {
    "currency": "INR",
    "outstandingDuesPaise": 30000,
    "availableOnlineEarningsPaise": 0,
    "reservedPayoutPaise": 0,
    "paidOutPaise": 0,
    "recoveryReviewPaise": 0,
    "payoutableAmountPaise": 0,
    "outstandingCompanyDues": 300,
    "availableForPayout": 0,
    "reservedPayoutAmount": 0,
    "availableOnlineEarnings": 0,
    "netSettlementBalance": -300,
    "reconciliationRequired": false,
    "legacyPayouts": [],
    "canPayDues": true,
    "canRequestPayout": false,
    "totalCashCollected": 5000,
    "totalPlatformFees": 1000,
    "totalOnlineEarnings": 800,
    "totalAutoAdjusted": 600,
    "totalManualPayments": 100,
    "lifetime": {
      "totalCashCollected": 5000,
      "totalPlatformFees": 1000,
      "totalOnlineEarnings": 800,
      "totalAutoAdjusted": 600,
      "totalManualPayments": 100,
      "transactions": []
    },
    "rides": [
      {
        "earningId": "676000000000000000000101",
        "rideId": "676000000000000000000201",
        "platformFee": 300,
        "outstandingCompanyDues": 300
      }
    ]
  }
}
```

### `POST /drivers/:driverId/earnings/pay-cash-dues/create-order`
**Headers**: `Authorization: Bearer <DRIVER_JWT>`, `Idempotency-Key: <UUID>`  
**Request**:
```json
{
  "amount": 300
}
```
*(Omit `amount` to pay full remaining dues; pass `earningId` to target a single ride earning.)*  
**Response (`200 OK`)**:
```json
{
  "success": true,
  "message": "Razorpay order created successfully",
  "data": {
    "settlementId": "676000000000000000000301",
    "orderId": "order_ExampleOrder123",
    "amount": 300,
    "amountInPaise": 30000,
    "currency": "INR",
    "key": "rzp_test_xxxxxxxxxx",
    "receipt": "676000000000000000000301",
    "earningId": null,
    "targetEarningIds": []
  }
}
```

### `POST /drivers/:driverId/earnings/pay-cash-dues/verify`
**Request**:
```json
{
  "razorpay_order_id": "order_ExampleOrder123",
  "razorpay_payment_id": "pay_ExamplePay123",
  "razorpay_signature": "<hmac_sha256_hex>"
}
```
**Response (`200 OK`)**:
```json
{
  "success": true,
  "message": "Driver dues payment recorded",
  "data": {
    "success": true,
    "settlementId": "676000000000000000000301",
    "paymentId": "pay_ExamplePay123",
    "orderId": "order_ExampleOrder123",
    "totalSettled": 300,
    "unallocatedAmount": 0,
    "refundedAmount": 0,
    "remainingOutstanding": 0,
    "settledEarnings": [
      { "earningId": "676000000000000000000101", "settledAmount": 300 }
    ],
    "paymentStatus": "SUCCESS"
  }
}
```

### `POST /admin/driver-settlements/manual`
**Headers**: `Authorization: Bearer <ADMIN_JWT>`, `Idempotency-Key: <UUID>`  
**Request**:
```json
{
  "driverId": "676000000000000000000011",
  "amount": 200,
  "notes": "Collected in office cash receipt #4421"
}
```

### `GET /drivers/:driverId/settlements/:settlementId/receipt`
**Response (`200 OK`)**:
```json
{
  "success": true,
  "data": {
    "_id": "676000000000000000000301",
    "settlementNumber": "DS-...",
    "amount": 300,
    "receiptAvailable": true,
    "receipt": {
      "receiptNumber": "DS-...",
      "settlementId": "676000000000000000000301",
      "driver": { "id": "...", "name": "...", "phone": "...", "email": "..." },
      "settlementType": "RAZORPAY_PAYMENT",
      "paymentMethod": "RAZORPAY",
      "paymentStatus": "SUCCESS",
      "currency": "INR",
      "amountPaid": 300,
      "allocatedToDues": 300,
      "unallocatedAmount": 0,
      "refundedAmount": 0,
      "previousDues": 300,
      "remainingDues": 0,
      "razorpayOrderId": "order_ExampleOrder123",
      "razorpayPaymentId": "pay_ExamplePay123",
      "issuedAt": "2026-12-17T08:00:00.000Z",
      "creditAllocations": [],
      "debitAllocations": []
    }
  }
}
```

---

## 7. Error Codes & Validation Rules

| Code | HTTP | Cause |
| --- | --- | --- |
| `INVALID_ID` / `INVALID_DRIVER_ID` | 400 | Non-ObjectId route/query/body identifier |
| `DRIVER_ACCESS_DENIED` | 403 | Authenticated driver JWT `id` does not match `:driverId` |
| `ADMIN_ACCESS_DENIED` / `INVALID_OR_EXPIRED_TOKEN` | 401/403 | Missing/invalid JWT or non-`ADMIN` role |
| `INVALID_AMOUNT` | 400 | Non-positive amount, NaN, or more than 2 decimal places |
| `INVALID_FILTER` / `INVALID_DATE` / `INVALID_PAGINATION` | 400 | Unsupported `settlementType`/`paymentStatus`, invalid date range, or `page < 1` / `limit` outside `1..100` |
| `IDEMPOTENCY_KEY_REQUIRED` / `INVALID_IDEMPOTENCY_KEY` | 400 | Missing or >120-char `Idempotency-Key` on manual collection or invalid key on order/payout |
| `IDEMPOTENCY_CONFLICT` | 409 | Reused `Idempotency-Key` with different amount, target, or bank details |
| `NO_OUTSTANDING_DUES` | 400 | No dues remain after automatic adjustment |
| `AMOUNT_EXCEEDS_DUES` | 400 | Payment/collection exceeds remaining eligible dues |
| `AMOUNT_BELOW_MINIMUM` | 400 | Payment below `driverSettlementConfigurations.minimumPaymentAmount` |
| `PARTIAL_PAYMENT_DISABLED` | 400 | Partial payment attempted when `partialPaymentAllowed === false` |
| `ORDER_PENDING` | 409 | Another `PENDING`/`PROCESSING` order exists with a different amount or target |
| `ORDER_RECONCILIATION_REQUIRED` | 503 | Order creation timed out or pending gateway reconciliation |
| `ORDER_NOT_FOUND` / `SETTLEMENT_NOT_FOUND` | 404 | Settlement/order missing or does not belong to driver |
| `INVALID_SIGNATURE` | 400 | Razorpay checkout or webhook HMAC-SHA256 mismatch |
| `PAYMENT_NOT_CAPTURED` | 400/503 | Razorpay payment is not `captured` (or `refunded`) |
| `PAYMENT_AMOUNT_MISMATCH` / `PAYMENT_CURRENCY_MISMATCH` / `PAYMENT_ORDER_MISMATCH` | 400 | Gateway payment amount, INR currency, or `order_id` mismatch |
| `PAYMENT_PURPOSE_MISMATCH` | 400 | Attempted to use a driver dues payment on a customer ride/wallet endpoint |
| `RECONCILIATION_REQUIRED` | 409 | Legacy payout, final fare mismatch, or recovery review blocks automatic transfers |
| `TRANSACTIONS_REQUIRED` / `SETTLEMENT_UNAVAILABLE` | 503 | MongoDB not connected or not running as a replica set / sharded cluster |
| `GATEWAY_UNAVAILABLE` / `WEBHOOK_UNAVAILABLE` | 503 | Missing `RAZORPAY_ID` / `RAZORPAY_SECRET` / `RAZORPAY_WEBHOOK_SECRET` |

---

## 8. API & Socket Documentation Updates

- Updated `API_ROUTES_DOCUMENTATION.json` under `routes.drivers.endpoints` and `routes.admin.endpoints` with all driver/admin settlement, dues payment, and payout cancel endpoints.
- Updated `SOCKET_EVENTS_DOCUMENTATION.json` with financial handshake/notification events and `financial:driver:{driverId}` / `financial:admin` rooms.

---

## 9. Socket Event Documentation

### Client → Server Auth Events
- `driverSettlementConnect` `{ token }`: Verifies Driver JWT, joins `financial:driver:{driverId}`, replies with `driverSettlementConnected` or `driverSettlementAuthFailed`.
- `adminSettlementConnect` `{ token }`: Verifies Admin JWT (`role === 'ADMIN'`), joins `financial:admin`, replies with `adminSettlementConnected` or `driverSettlementAuthFailed`.

### Server → Client Post-Commit Events
Delivered **only after MongoDB transaction commit** by `utils/driverSettlementNotifications.js`:
- `driverAutoSettlementCompleted` (driver + admin rooms)
- `driverSettlementPaymentSuccess` (driver + admin rooms)
- `driverSettlementPaymentFailed` (driver + admin rooms)
- `companyDuesUpdated` (driver room)
- `driverPayoutBalanceUpdated` (driver room)
- `cashDuesSettled` (driver room, on `RAZORPAY_PAYMENT` / `MANUAL_COLLECTION`)
- `driverCashDuesSettled` (admin room, on `RAZORPAY_PAYMENT` / `MANUAL_COLLECTION`)
- `driverSettlementReminder` (driver room + FCM push when dues `>= reminderThreshold` for `>= gracePeriodDays`)

Payload shape:
```json
{
  "driverId": "DRIVER_ID",
  "settlementId": "SETTLEMENT_ID",
  "settlementType": "AUTO_ADJUSTMENT",
  "adjustedAmount": 200,
  "remainingDues": 100,
  "availableForPayout": 0,
  "currency": "INR",
  "paymentStatus": "SUCCESS",
  "timestamp": "2026-12-17T08:00:00.000Z"
}
```

---

## 10. Razorpay Webhook Configuration Instructions

1. Endpoint URL: `POST https://<your-api-domain>/api/v1/payment/webhook`
2. Enable events in Razorpay Dashboard → Webhooks:
   - `payment.captured`
   - `payment.failed`
   - `order.paid`
   - `refund.processed`
3. Configure `RAZORPAY_WEBHOOK_SECRET` in the backend environment to match the Razorpay webhook secret.
4. Ensure any reverse proxy / Nginx / ALB forwards the exact request body unmodified (the Express JSON parser captures `req.rawBody` for `/api/v1/payment/webhook` in `index.js`).

---

## 11. Environment Variable Requirements

| Variable | Required | Purpose |
| --- | --- | --- |
| `MONGODB_URI` | Yes | MongoDB replica set / Atlas URI (transactions required; no hardcoded fallback) |
| `JWT_SECRET` | Yes | JWT signing/verification secret for drivers, users, and admins (no fallback) |
| `RAZORPAY_ID` | Yes | Razorpay key ID for customer and driver dues orders |
| `RAZORPAY_SECRET` | Yes | Razorpay key secret for API calls & checkout signature verification |
| `RAZORPAY_WEBHOOK_SECRET` | Yes | Razorpay webhook HMAC-SHA256 verification secret |
| `DRIVER_SETTLEMENT_WORKER_ENABLED` | Optional | Set `'false'` to disable background reconciliation worker in web-only instances |
| `SETTLEMENT_MIGRATION_URI` | Migration CLI | Explicit MongoDB replica-set URI for `scripts/migrateDriverSettlements.js` |

---

## 12. Migration & Rollback Instructions

### Dry-Run (Default — No Writes)
```bash
SETTLEMENT_MIGRATION_URI="mongodb+srv://<user>:<pass>@<cluster>/<db>?retryWrites=true&w=majority" \
  node scripts/migrateDriverSettlements.js --report=settlement-migration-report.json
```
Review `settlement-migration-report.json` for `MISSING_EARNING_REFERENCE`, `DUPLICATE_EARNING_REFERENCE`, `AMBIGUOUS_PARTIAL_OR_NETTED_PAYOUT`, or `OVERLAPPING_HISTORICAL_PAYOUTS`.

### Apply (Only After Reviewing Dry-Run Report)
```bash
SETTLEMENT_MIGRATION_URI="mongodb+srv://<user>:<pass>@<cluster>/<db>?retryWrites=true&w=majority" \
  node scripts/migrateDriverSettlements.js --apply --report=settlement-migration-report-applied.json
```
- Creates required unique indexes (`DriverSettlement`, `Payout`, `RazorpayWebhook`).
- Converts unambiguous full legacy payouts into `allocationVersion: 1` paise allocations.
- Preserves historical `settled`/`waived`/`netted_in_payout` cash receivables and holds ambiguous drivers for manual review (`reconciliationRequired: true`) without auto-charging drivers.

### Rollback
- Before deployment: take a MongoDB snapshot/backup.
- If rolling back before new transactions occur: restore the snapshot, or disable new settlement features via `Settings.driverSettlementConfigurations.enabled = false` while leaving historical `DriverSettlement` audit records intact (never delete committed financial records).

---

## 13. Automated Test Results

Executed locally with `node --test --test-force-exit tests\*.test.js` (using an isolated local MongoDB 8.0 replica set in `tests/driverAutoSettlement.test.js` and mocked Razorpay gateway responses — zero live transactions):
- **38 test files executed**
- **182 tests / 15 suites: 182 passed, 0 failed, 0 skipped, 0 cancelled**
- Covers all 30 scenarios in Section 20: cash dues, online earnings, all 5 adjustment matrix cases, sequential two-direction FIFO, Razorpay full/partial dues payment, signature/amount/currency/status/ownership/order/target checks, duplicate callbacks & webhooks, concurrent order creation, concurrent payout reservation + auto-adjustment + failed payout release, concurrent admin manual collection + Razorpay capture (preserving excess liability), dues refund & reversal, invalidated earnings recovery review, cancellation settlements, migration dry-run & apply, authorization, customer payment regression guards, vendor earnings utility regression tests, and controller filter/pagination/CSV/receipt tests.

---

## 14. Security Findings & Credential Rotation Checklist

### Findings Identified & Remediated in Code
- Removed hardcoded live/test Razorpay credentials from `utils/driverCashSettlement.service.js`, `utils/ride_booking_functions.js`, `utils/socket.js`, and `Controllers/payment.controller.js`.
- Removed hardcoded `MONGODB_URI` fallback in `db.js`.
- Removed hardcoded `LEGACY_JWT_SECRET` fallback in `utils/driverAuth.js`.
- Fixed missing ownership, order-ID, INR currency, exact paise amount, and `captured` status checks in driver dues & customer ride payment verification.
- Fixed webhook signature verification bypass (`req.rawBody` HMAC-SHA256 now strictly required).
- Updated `.gitignore` to ignore `*.pem`, `*-key`, `*.key`, `.settlement-test/`, and `settlement-migration-report*.json`.

### Tracked Sensitive Files Found in Git Repository (Contents Not Printed)
The following sensitive files are currently tracked in git history / index (`git ls-files`) and must be removed from git tracking (`git rm --cached ...` + history purge if remote was exposed) and rotated:
- `.env`
- `cerca-main-key`
- `cerca-main-key.pub`
- `cerca-redis.pem`
- `cercaawskey.pem`

Also note hardcoded client/server `GOOGLE_MAPS_API_KEY` fallbacks exist outside the settlement scope in `Controllers/googleMaps.controller.js`, `utils/goToRoute.service.js`, `utils/proximityRide.service.js`, `public/js/shared-ride.js`, and `public/views/shared-ride.html`.

### Credential Rotation Checklist
- [ ] Rotate Razorpay live API keys (`RAZORPAY_ID`, `RAZORPAY_SECRET`) and regenerate `RAZORPAY_WEBHOOK_SECRET` in Razorpay Dashboard.
- [ ] Rotate MongoDB Atlas / database user password and update `MONGODB_URI`.
- [ ] Rotate `JWT_SECRET` (schedule planned re-login window for active sessions).
- [ ] Rotate SSH/AWS/Redis keypairs (`cerca-main-key`, `cercaawskey.pem`, `cerca-redis.pem`) and revoke old keys.
- [ ] Rotate any third-party keys present in `.env` (Firebase, MSG91, SMTP, Google Maps API keys with referrer/IP restrictions).
- [ ] Untrack `.env`, `*.pem`, and `*-key` from git (`git rm --cached`) and verify CI/CD injects secrets via environment/secret manager.

---

## 15. Production Deployment Checklist

- [ ] Confirm MongoDB deployment is a replica set or Atlas cluster supporting multi-document transactions.
- [ ] Rotate and set all required environment variables (`MONGODB_URI`, `JWT_SECRET`, `RAZORPAY_ID`, `RAZORPAY_SECRET`, `RAZORPAY_WEBHOOK_SECRET`).
- [ ] Run `scripts/migrateDriverSettlements.js` in dry-run mode against staging/production copy and resolve any flagged ambiguous legacy payouts.
- [ ] Run `scripts/migrateDriverSettlements.js --apply` during maintenance window and verify indexes on `DriverSettlement`, `Payout`, `RazorpayWebhook`, and `WalletTransaction`.
- [ ] Verify reverse proxy preserves raw body for `/api/v1/payment/webhook` and forwards `Idempotency-Key` header (`Access-Control-Allow-Headers` already includes `Idempotency-Key`).
- [ ] Configure Razorpay webhook events (`payment.captured`, `payment.failed`, `order.paid`, `refund.processed`).
- [ ] Ensure `driverSettlement.worker.js` runs on a single designated worker instance (set `DRIVER_SETTLEMENT_WORKER_ENABLED=false` on extra horizontal replicas).
- [ ] Confirm `Settings.driverSettlementConfigurations` defaults in DB (`restrictNewRidesOnOverdue: false`).

---

## 16. Frontend Integration Guide (APIs & Sockets Only)

- **Driver Earnings & Dues Flow**:
  1. Call `GET /drivers/:driverId/settlements/summary` (or `GET /drivers/:driverId/earnings`) to display `outstandingCompanyDues`, `availableForPayout`, `reservedPayoutAmount`, `canPayDues`, `canRequestPayout`.
  2. If `canPayDues === true`, call `POST /drivers/:driverId/earnings/pay-cash-dues/create-order` with a unique `Idempotency-Key` header (UUID per checkout attempt) and optional `{ amount, earningId }`.
  3. Open Razorpay Checkout using returned `{ orderId, amountInPaise, currency, key }`.
  4. On checkout success, call `POST /drivers/:driverId/earnings/pay-cash-dues/verify` with `{ razorpay_order_id, razorpay_payment_id, razorpay_signature }`.
  5. Listen to Socket.IO after emitting `driverSettlementConnect` `{ token }` for real-time `driverAutoSettlementCompleted`, `driverSettlementPaymentSuccess`, `companyDuesUpdated`, `driverPayoutBalanceUpdated`, and `driverSettlementReminder`.
  6. Use `GET /drivers/:driverId/settlements/history` and `GET /drivers/:driverId/settlements/:settlementId/receipt` for ledger & receipts.
- **Driver Payout Flow**:
  - Use `GET /drivers/:driverId/payout/available-balance`, `POST /drivers/:driverId/payout/request` (with `Idempotency-Key`), and `POST /drivers/:driverId/payout/:payoutId/cancel`.
- **Admin Panel Flow**:
  - Use `GET /admin/driver-settlements/summary`, `GET /admin/driver-settlements/outstanding` (supports `?format=csv`), `GET /admin/driver-settlements` (supports filters + `?format=csv`), `GET /admin/driver-settlements/:settlementId`, and `POST /admin/driver-settlements/manual` (requires `Idempotency-Key` header).

---

## 17. Remaining Limitations & Unresolved Business Decisions

1. **Automated Ride Restriction Enforcement**: `driverSettlementConfigurations.restrictNewRidesOnOverdue` defaults to `false` and `updateSettings` rejects enabling it until an approved operational policy (grace period, warning UX, dispute override) is finalized.
2. **Recovery of Paid-Out Invalidated Earnings**: If an online ride earning was already paid out via bank transfer and is later refunded/disputed, `recoveryReviewPaise` and `reconciliationRequired: true` hold further automatic transfers for admin review rather than automatically debiting future cash/online balances without explicit policy approval.
3. **Excess Gateway Capture Refunds**: When a concurrent admin collection settles dues just before a Razorpay capture arrives, the unallocated excess is tracked via `unallocatedPaise` and `reconciliationRequired: true` for controlled refund/reconciliation rather than auto-initiating an unreviewed bank/gateway refund.
4. **Hybrid Ride Post-Completion Fare Deltas**: `utils/walletRideSettlement.js` intentionally skips `WALLET`+`RAZORPAY` hybrid rides (`walletAmountUsed > 0`) for automatic post-completion wallet delta adjustments; fare adjustments on hybrid rides require explicit gateway capture/refund orchestration.
5. **Single-Worker Scheduling**: `driverSettlement.worker.js` uses an in-process `setInterval`; multi-instance deployments should keep `DRIVER_SETTLEMENT_WORKER_ENABLED=false` on non-primary API pods or move it to a BullMQ repeatable job with distributed locking.
