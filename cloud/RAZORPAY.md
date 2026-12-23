# RunAtlas payment checkout

RunAtlas creates one-time hosted Razorpay Payment Links. Indian checkout uses INR and supports UPI when the account has it enabled. International checkout uses USD and requires international card payments to be active. The console uses ₹1,399 by default and $15. A confirmed payment adds one calendar month to an account, extending any current paid time. Customers return to Pricing and can see the paid-through date. RunAtlas does not collect card details or UPI PINs.

## Configure production

1. Complete Razorpay merchant activation and confirm UPI is available. Enable international card payments if you need USD checkout.
2. Generate Live Mode API keys. In `/opt/atlas/cedar/cloud/.env` set `RAZORPAY_KEY_ID` and `RAZORPAY_KEY_SECRET`. Keep the file mode at 600. Set `RAZORPAY_INTERNATIONAL=true` after Razorpay confirms international payments. Set `RAZORPAY_TEST_MODE=false` for live checkout.
3. Add a Razorpay webhook at `https://api.runatlas.tech/billing/razorpay/webhook`. Set `RAZORPAY_WEBHOOK_SECRET` in the private environment file to the same webhook secret. Subscribe to `payment_link.paid`, `payment_link.expired`, and `payment_link.cancelled`.
4. Restart `atlas-control` when no deployment or build is in progress. Open Pricing and verify which payment methods appear. Use a separate staging database and test keys for sandbox payments.

The controller holds monthly capacity for one pending checkout until Razorpay reports the outcome. It verifies signed webhooks and reconciles missed events using the provider API. A browser redirect alone never activates a plan. Keep Razorpay connected while checkouts are outstanding. Review refunds and disputes in the Razorpay Dashboard and update the customer's access as needed. Legacy manual UPI remains available until hosted checkout is configured. Existing manual submissions remain visible for admin review.

## Preview checkout on the live site

Use test API keys with `RAZORPAY_TEST_MODE=true` to show a simulated checkout to configured RunAtlas administrators. A confirmed test payment unlocks up to three active apps for one calendar month for the administrator who checked out. After a switch to Live Mode, existing test access keeps its original expiry. Test payments use separate records and do not create paid subscriptions. Confirmation is fetched from Razorpay Test Mode every 30 seconds. A Test Mode webhook secret is optional for preview and enables faster confirmation through the same webhook endpoint. Use Razorpay's test payment details in the hosted checkout.

- [Razorpay Payment Links API](https://razorpay.com/docs/api/payments/payment-links/)
- [Razorpay international card payments](https://razorpay.com/accept-international-payments/cards/)
- [Pricing](https://razorpay.com/pricing/)
