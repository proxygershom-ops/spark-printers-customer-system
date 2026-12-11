# SPARK PRINTERS v0.5–v0.8 build status

## v0.5 Production backend
- PostgreSQL-ready Render Blueprint retained and hardened.
- Production JWT secret is now mandatory.
- Helmet security headers added.
- Global rate limiting added.
- CORS can be restricted with `CORS_ORIGINS`.
- JSON request body limit reduced to 1 MB.
- Health endpoint remains `/api/health`.

## v0.6 Payment integration architecture
The existing payment records and confirmation workflow are preserved. Live money movement is intentionally not faked. Provider adapters require official merchant/API credentials and current specifications for TNM Mpamba, Airtel Money, National Bank of Malawi and Standard Bank Malawi.

Required production fields/controls should be added only after provider documentation is obtained: merchant ID, callback/webhook URL, API credentials, signature verification and transaction reconciliation.

## v0.7 Customer Android app
A separate Android project is included at `customer-android/`. It is a secure HTTPS WebView shell over the customer-capable SPARK PRINTERS web application. The server URL must be set after the Render deployment URL is known.

## v0.8 Admin Android app
A separate Android project is included at `admin-android/`. It uses a distinct application ID and presents the same backend with admin role enforcement. The server URL must be set after deployment.

### Important
The environment used to assemble this package does not contain the Android SDK/Gradle toolchain, so APK/AAB binaries could not be compiled here. The Android source projects are ready for Android Studio/Gradle build after the production URL is inserted.
