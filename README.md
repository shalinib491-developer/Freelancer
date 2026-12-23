# Scopewise

Scopewise is a full-stack freelancer scope tracker. A freelancer can save agreed deliverables, log a client request, estimate the extra work, and review a draft change summary. The browser does not send anything to a client automatically.

## Run locally

Use Node.js 24 or newer. The app uses Node's built-in SQLite module and has no package dependencies.

On Windows, double-click `Start-Scopewise.bat`. It starts the local server in the background and opens the login page. If Windows does not open a browser automatically, visit <http://127.0.0.1:3000/login> yourself. To stop the server, close the `node.exe` process from Task Manager.

Or run this from PowerShell in the project folder:

```powershell
npm start
```

Then open <http://127.0.0.1:3000/login>. Create an account, then edit scope items or log requests. Each account starts with its own sample project and is stored in `data/scopewise.sqlite`; this directory is ignored by Git. Data from the old browser-only version is not imported automatically.

## Full-stack structure

- `server.mjs` serves the app, validates API input, stores users and project data in SQLite, and enforces account sessions.
- `login.html`, `auth.css`, and `auth.js` provide the sign-in and account-creation screens.
- `app.js` loads and saves each signed-in user's project through the API.
- `styles.css` contains the main Scopewise interface styles.

## Authentication and privacy

- Passwords require at least 12 characters and are stored as salted scrypt hashes, never as plaintext.
- Sign-in uses a random, eight-hour session token in an `HttpOnly`, `SameSite=Lax` cookie. Only a hash of the token is stored in SQLite. Production cookies also use `Secure`.
- Sign-in and registration attempts are rate limited. State-changing API requests require a same-origin `Origin` header.
- App data is scoped to the signed-in account and validated by the server before saving.
- The server sets a content security policy and standard browser security headers.

## Production configuration

Run behind an HTTPS reverse proxy with a persistent data volume. Set `NODE_ENV=production`, `APP_ORIGIN=https://your-domain.example`, `HOST=0.0.0.0`, and optionally `PORT` and `DATA_DIR`. Do not serve the SQLite file publicly or commit it.

This project is a portfolio prototype. Email verification, account recovery, multi-factor authentication, and shared or distributed rate limiting are not configured. When running behind a reverse proxy, also enforce rate limits at that trusted proxy. Add a managed identity provider and those account protections before storing real client conversations or relying on this service for sensitive production work.
