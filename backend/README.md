# Backend API (`backend/`)

Zero-dependency Node.js server with industry-standard OWASP security controls for the GeeksforGeeks-themed Data Science Portal.

## Start Server

```bash
cd backend
npm start
```

The server starts on `http://localhost:5000`.

## Security Architecture

- **`HttpOnly` + `SameSite=Strict` Cookie Sessions**: `POST /api/admin/login` sets an `HttpOnly`, `SameSite=Strict` HMAC-SHA256 signed session cookie (`gfg_admin_session`) that JavaScript cannot access (mitigates XSS token theft). Set `NODE_ENV=production` in `.env` over HTTPS to enable the `Secure` flag.
- **CSRF Protection**: State-changing admin requests (`POST /api/lectures`, `DELETE /api/lectures/:id`, `POST /api/admin/logout`) require a matching `X-CSRF-Token` header tied to the signed session.
- **Server-Side Token Revocation**: Logging out revokes the token's `jti` immediately on the server.
- **Salted `scrypt` + Constant-Time Comparison**: Admin password is stored hashed with `scryptSync` (`N=16384, r=8, p=1`) and verified using `crypto.timingSafeEqual`.
- **Rate Limiting & Audit Logging**: Login attempts are rate-limited (5 failures per 15 minutes per IP with `Retry-After`), and security events are logged to `backend/data/security.log`.
- **OWASP Headers & Strict CORS**: Enforces `Content-Security-Policy`, `X-Content-Type-Options: nosniff`, `X-Frame-Options: SAMEORIGIN`, `Referrer-Policy`, `Permissions-Policy`, `Cache-Control: no-store`, and an explicit `ALLOWED_ORIGINS` allowlist.
- **PDF Validation**: Uploads are capped at 25 MB and validated for `.pdf` extension, `%PDF-` header magic bytes, and `%%EOF` trailer.

## Configuration (`backend/.env`)

- `ADMIN_USER` (default: `admin`)
- `ADMIN_PASSWORD` (default: `GfG@Admin2026`)
- `SESSION_SECRET` (64-char hex random key)
- `ALLOWED_ORIGINS` (comma-separated allowed origins)
