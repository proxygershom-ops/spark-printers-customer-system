# SPARK PRINTERS Customer Communication & Services System v0.4

A responsive web/PWA client and Node.js backend for quotation requests, invoices, payment records and customer communication.

## Included in v0.4
- Customer/admin login with bcrypt + JWT
- Customer registration
- Customer and admin dashboards
- Quotation requests and admin pricing
- Customer accept/reject quotation
- Invoice creation and status tracking
- Printable invoices
- Payment records for TNM Mpamba, Airtel Money, National Bank of Malawi and Standard Bank
- Admin payment confirmation
- Customer/admin chat
- PostgreSQL support through `DATABASE_URL`
- Local JSON fallback when PostgreSQL is not configured
- Responsive mobile-first interface
- Installable PWA shell

## Demo
- Admin: `admin` / `password`
- Customer: `customer` / `password`

Change demo credentials and set a strong `JWT_SECRET` before production use.

## Environment
`DATABASE_URL=postgresql://...`
`JWT_SECRET=replace-with-a-long-random-secret`
`NODE_ENV=production`
`PORT=10000`

## Run
```bash
npm install
npm start
```

Open `http://localhost:10000`.

## Important
Payment methods in this MVP are payment-record workflows only. Real-money integration requires official merchant/API credentials and provider-specific APIs from TNM Mpamba, Airtel Money, National Bank of Malawi and Standard Bank. Never collect or store customer PINs in this application.
