# Flutter User App and Driver App integration

Backend only: no Flutter source was changed. Existing API aliases, rupee-valued `fare`/`finalFare` and payment flows remain. New `*Paise` fields are integers. Never calculate customer tax or commission on-device.

## User App

### Profile screen

Use `Authorization: Bearer <rider token>` for all `/api/user` calls and business quotes/bookings. Load `GET /api/user/business-profile`; null means no profile. Show legal company name, GSTIN, registered billing address, state, two-digit state code, six-digit PIN and business email. Save all seven fields with PUT. The profile initially stays disabled; enable explicitly with `PATCH /api/user/business-profile/status {"enabled":true}`. Disable uses false and does not alter prior rides.

Display verification as separate states: unverified, verified, rejected. A successful save means format/checksum validation only. `POST /api/user/business-profile/verify-gstin {}` uses the saved profile. A 503 means the optional provider is not configured; do not show a verified badge. A 502 can be retried later. Changing details resets verification. Avoid sending verification/enabled fields to PUT.

```dart
Future<Map<String, dynamic>> saveBusinessProfile(
  Dio dio, String token, Map<String, dynamic> details,
) async {
  final response = await dio.put('/api/user/business-profile',
    data: details,
    options: Options(headers: {'Authorization': 'Bearer $token'}));
  return Map<String, dynamic>.from(response.data['data']);
}
```

Use the project's existing authenticated Dio/http client. Keep company/GSTIN data out of analytics, crash breadcrumbs and public logs.

### Quotes and bookings

Add a Personal/Business selector, default Personal. Business requires an enabled, complete profile. Changing it requotes; never assume business means GST applies and personal means tax-free.

Submit `billingType`, `pickupStateCode` and, when applicable to the approved rule, `recipientStateCode` with the existing `POST /api/rides/calculate-fare`, `/calculate-all-fares` and booking request. Use a trusted location/state selection flow agreed with operations; do not guess from phone numbers, PAN or GPS strings. The backend validates codes but does not independently geocode them.

Normal booking retains the existing pickup/dropoff, service/category, duration and payment fields. Rental booking retains `rideType:rental`, package code, category, schedule type and ISO scheduled timestamp. Quote rentals with `calculate-fare` for each vehicle category. Server time is UTC; display scheduled times in the user's locale. The approved tax version is pinned at booking, using scheduled time where present.

Render existing `fareBreakdown.finalFare` as payable rupees and `fareBreakdown.gst` as the optional tax explanation. `fareBeforeGst` means the existing input-price basis: it already contains tax when the approved prices are inclusive. Do not add taxes again. Absent GST fields represent legacy/non-enabled pricing, not an error.

```dart
final breakdown = Map<String, dynamic>.from(response.data['data']['fareBreakdown']);
final payableRupees = (breakdown['finalFare'] as num).toDouble();
final gst = breakdown['gst'] as Map<String, dynamic>?;
String formatPaise(int paise) => (paise / 100).toStringAsFixed(2);
// Label and render cgstPaise, sgstPaise, utgstPaise or igstPaise when nonzero.
```

Business booking bodies contain only `billingType`; never send a profile snapshot. The server reads it from the authenticated account. Booking response includes the billing type and tax amounts but not GSTIN/address/email. Historical invoice details come from the invoice API, not from the current profile.

Use canonical REST booking for GST-enabled rentals/scheduled special bookings. Legacy immediate socket booking accepts a bearer token in `socket.handshake.auth.token` (or Authorization header) for business. Socket-supplied rider IDs do not establish business authorization. Continue the existing socket matching and trip event subscriptions after REST booking.

### History, invoices and notes

- History: `GET /api/user/payments/history?billingType=business&page=1&limit=20`; omit filter for all, or use personal. Existing date/paymentStatus filters still work. Personal includes old rides without billingType.
- Details: `GET /api/user/rides/:rideId/invoice`. Response `data` adds `billingType`, `business`, `gst`, `rental`, `supplierStateCode`, `irp`, `emailStatus` and `notes`. Existing customer/company/trip/fare/payment objects remain. Notes are corrections; do not mutate the original total in local storage.
- Download: authenticated GET `/api/user/rides/:rideId/invoice/download` with `ResponseType.bytes`. Save to app-private temporary storage and invoke the platform share sheet only after user action. There is no permanent public PDF URL.
- Resend: POST `/api/user/rides/:rideId/invoice/resend {}`. A 202 means queued. Disable the button briefly; respect 429 and explain the 15-minute per-invoice cooldown. Delivery goes to the invoice's original saved email, even if the profile email has since changed.
- Note PDF: GET `/api/user/rides/:rideId/invoice/notes/:noteId/download`. `noteId` comes from the original invoice's notes list.

```dart
final pdf = await dio.get<List<int>>(
  '/api/user/rides/$rideId/invoice/download',
  options: Options(responseType: ResponseType.bytes,
    headers: {'Authorization': 'Bearer $token'}),
);
final bytes = Uint8List.fromList(pdf.data!);
// Write bytes to the existing private download flow; never log them.
```

Payment status can change after invoice issue; show the API's current payment summary. An invoice is available for completed cash rides before cash confirmation and for online rides while payment is pending. Display PDF as a tax invoice only when `gst` exists; `irp.registered` is false, so never label it “IRP e-invoice” or invent an IRN/QR.

### Error handling and rollout

401: refresh/re-authenticate. 403/404: do not expose another rider's document. 400: fix field validation. 409 `BUSINESS_PROFILE_REQUIRED`: prompt profile completion/enabling. 409 `GST_CONFIGURATION_REQUIRED`: show that a quote is unavailable and contact support; do not locally calculate a fallback tax. 429: respect cooldown. 502/503 verification: retain unverified state. Email trouble must not reopen or fail the completed trip UI.

Ship fields behind a mobile feature flag, test with GST disabled first, then approved staging configuration. Old apps may continue personal booking while GST is off. Before enabling GST for passenger transport, clients must supply required state data; therefore enable only after the installed-app rollout is acceptable. Test cash and post-ride Razorpay, rental overages, profile changes after booking, scheduled trips, destination updates, partial/refunded payment display and expired tokens.

## Driver App

No rider GSTIN, company billing address or email is needed. Generic ride/socket payloads deliberately omit them. `ride.fare` remains customer gross payable in rupees. Optional `ride.taxSnapshot.taxPaise` is customer tax, not driver earning. Display server-reported driver earnings and company dues from the existing earnings/settlement APIs; never derive earnings as gross payable minus a local commission formula.

For approved company-collected GST, an INR 105 cash ride with INR 100 net and 20% commission yields INR 80 driver earnings, INR 20 commission and INR 5 tax held for the company. Company dues are INR 25. Label that distinction if displaying tax details. Existing automatic offset of cash dues against online earnings continues; no new driver action or duplicate settlement API is needed.

Continue existing stop-OTP/completion and cash-confirmation flows. Razorpay payment requests use the server gross amount and existing payment order/verification APIs. On retried completion/payment events, refresh existing ride/earnings state; do not create a new invoice or financial entry from the driver app. Supplier/customer invoices remain in the User App; driver payout/tax documents are a separate accounting domain.

Correction notes do not automatically change driver payout or generate refunds. Escalate such adjustments to the existing support/accounting workflow until an approved adjustment integration exists.
