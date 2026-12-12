# infinity general dealers and suppliers Customer Communication & Services System v0.8

This package contains the v0.4 source carried forward through the v0.5–v0.8 architecture.

- `backend/` Node.js + Express + PostgreSQL-ready API and web interface
- `customer-android/` separate customer Android application source
- `admin-android/` separate admin Android application source
- `docs/BUILD_STATUS.md` staged implementation notes

## Deployment order
1. Push `backend/` to GitHub/GitLab/Bitbucket.
2. Deploy `backend/render.yaml` to Render with PostgreSQL.
3. Set `CORS_ORIGINS` to the deployed app origin(s).
4. Copy the final Render HTTPS URL into both Android `strings.xml` files.
5. Build the customer and admin Android projects in Android Studio.
6. Obtain official payment-provider merchant/API documentation and credentials before enabling live payment transactions.

Demo credentials inherited from v0.4: `admin / password` and `customer / password`. Change these before production and do not ship demo credentials.
