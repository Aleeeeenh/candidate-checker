# Candidate Check

Checks candidate details (name, email, phone, address, date of birth) before the HR interview. The candidate is asked only about the details that are missing or wrong. After that the HR questions start.

## Flow

1. HR adds candidates (one by one or CSV import).
2. System checks each detail.
3. HR clicks **Generate Link** and sends the link to the candidate.
4. Candidate opens the link. Only wrong / missing / incomplete details are asked. Doubtful ones are asked to confirm.
5. Each answer is checked again. Candidate confirms before it is saved.
6. After details, the HR questions are asked (edit them in Settings).
7. Changes go to **Approvals**. The record is updated only after HR approves.
8. Everything is saved in the **Audit log**.

If a candidate gives a wrong value 3 times, the field is marked "Needs review" and HR has to fix it manually.

## Run

Needs Node.js 22.13 or above. No npm packages needed.

```
npm start
```

Open http://localhost:3000. The first time it asks you to create the admin account.

## Settings (environment variables)

| Name | Default | Use |
|---|---|---|
| PORT | 3000 | Port |
| DB_PATH | ./data/app.db | SQLite database file |
| BASE_URL | from request | Used in candidate links, e.g. https://check.yourcompany.com |
| LINK_DAYS | 7 | Link expiry in days |
| COOKIE_SECURE | (off) | Set to 1 when running on https |

## Deploy

Any server with Node.js 22.13 or above. The database is one file, so it needs a disk that is not wiped on restart (Render / Railway with a volume, or a VPS). Vercel will not work because it has no permanent disk.

Set BASE_URL to your domain and COOKIE_SECURE=1 when running on https.

Take a backup of the `app.db` file regularly.

## Files

- `server.js` - HR pages and routes
- `lib/engine.js` - interview chat logic
- `lib/validate.js` - field check rules
- `lib/db.js` - database tables
- `lib/web.js` - html helpers, CSS, CSV
- `public/interview.html` - candidate chat page
- `sample-candidates.csv` - test data

## Check rules

- Name: no numbers / symbols / dummy values, first and last name needed
- Email: valid format, common typos like gmial.com are asked to confirm
- Phone: +91, spaces and leading 0 removed, must be 10 digits starting 6-9
- Address: at least 3 words and a 6 digit PIN
- DOB: DD/MM/YYYY, valid past date, age below 18 or above 65 is asked to confirm
