# Student Task Manager — Tasker

A responsive student task management app built with HTML, CSS, vanilla JavaScript, Node.js and Express.js.

## Run locally

Requires **Node.js 22.13+**.

```bash
npm install
npm run dev
```

Open http://localhost:3000 (do not open index.html directly).
Create an account using a test email and password (minimum 8 characters). Accounts and tasks are stored in the local SQLite database in `data/tasker.db`. Never commit this database.

## Application regression tests

Install the locked dependencies with `npm ci`, then run:

```bash
npm test
```

The tests use the real Express API and temporary SQLite databases, with JSDOM
for the browser form logic. They verify sign-up, logout and re-login with the
same account, password confirmation, rejected duplicate registration and wrong
passwords, workspace isolation, and saved tasks after restarting the server.
Subject/task regressions cover duplicate-name conflicts, preserving historical
subject labels after deletion, filtering and editing existing tasks, recurrence,
and editing the correct task when the list order changes. Database tests cover
legacy migration, rollback, owner-scoped foreign keys, backup, safe recovery,
and login with migrated accounts.
They never use the live database. For deployment, verify that `DATA_DIR`
points to persistent storage and back up the existing database before redeploying.

## Subject lifecycle

Duplicating an existing subject name for the same account returns HTTP 409.
Deleting a subject keeps its original label on existing tasks: those tasks are
still filterable, editable, and completable, including their recurring copies.
New tasks and subject changes must use an active subject or General. Deleted
subject labels are marked in filters and while editing their original tasks.

The API still accepts the existing subject name field, and returns a nullable
`subjectId` for each task. Internally, new assignments resolve to an active
subject ID owned by the authenticated user. Older labels are retained separately
so deleting or re-creating a subject does not silently reassign historical tasks.

## Architecture

Browser (HTML/CSS/JS) → same-origin REST API (Express) → SQLite.

- `index.html`: semantic markup and forms
- `style.css`: responsive Grid and Flexbox layout
- `script.js`: DOM updates, events, fetch, async/await
- `server.js`: middleware, routing, validation, sessions, task/subject APIs
- `database.js`: SQLite connection, versioned schema, automatic migration and backup
- `database-maintenance.js`: offline recovery and database maintenance commands
- `data/tasker.db`: local persistent data (ignored by Git)

## Database schema (version 1)

- `users`: account IDs, emails and password hashes.
- `sessions`: session-token hashes, user IDs and expiry times.
- `subjects`: subject IDs, owner IDs and unique names per owner.
- `tasks`: task IDs, owner IDs, nullable `subject_id`, historical subject text,
  deadline, repeat setting and completion flags.

A composite foreign key `(user_id, subject_id)` prevents tasks being assigned
to another user's subject. The delete trigger clears the ID but retains the
label, so existing tasks and their recurrence remain usable. General tasks
have no linked subject. Indexes support user/date, subject and session lookups.

The previous unversioned schema is migrated automatically to version 1 during
startup. Before a legacy migration, SQLite makes a verified snapshot in
`DATA_DIR/backups/`. The schema change is transactional and preserves the
existing users, sessions, subjects, task IDs and task flags. The best available
legacy mapping uses the same owner's existing subject with the same name; General
and unmatched historical labels keep a NULL subject ID. Unknown or invalid
schemas are rejected rather than overwritten.

## Database backup and recovery

Set the same `DATA_DIR` used by the app before running maintenance commands.
The default is `./data`. Commands never need access to GitHub or any cloud
credentials.

```bash
npm run db:check
npm run db:backup
npm run db:backup -- ./data/backups/manual.db
npm run db:check -- ./data/backups/manual.db
npm run db:restore -- ./data/backups/manual.db ./recovered-data
```

Backup uses SQLite's consistent snapshot mechanism, including committed WAL
data, and verifies integrity and foreign keys before publishing the new file.
Backup destinations cannot be overwritten. Restore writes `tasker.db` only
to a **new data location** with no existing database or sidecar files; the
source is unchanged. Restored users must log in again because old sessions are
invalidated to prevent revoked sessions being revived. Start Tasker against
the recovered directory only after verifying it, for example on PowerShell:
`$env:DATA_DIR = './recovered-data'; npm start`.

Backups contain private account data and password hashes. Keep them out of Git,
do not share them publicly, and keep a protected copy on separate durable
storage. A backup on the same ephemeral filesystem is not disaster recovery.

## REST API

| Method | Route | Meaning |
| --- | --- | --- |
| POST | /api/auth/signup | Sign up |
| POST | /api/auth/login | Log in |
| POST | /api/auth/logout | Log out |
| GET | /api/me | Current user |
| GET, POST | /api/tasks | List/create tasks |
| PATCH, DELETE | /api/tasks/:id | Update/delete own task |
| GET, POST | /api/subjects | List/create subjects |
| DELETE | /api/subjects/:id | Delete own subject |
| GET | /api/health | Health check |

`bcryptjs` hashes passwords. A random session cookie is `HttpOnly` and `SameSite=Lax`; the server stores only its SHA-256 hash. Authorization checks on every user-scoped route prevent access to other users' tasks. Set `NODE_ENV=production` for secure cookies on HTTPS.

## Deployment

**GitHub Pages only hosts static frontend content.** To use live login and saved tasks, deploy this as a Node.js web service. For hosted persistence, SQLite needs a persistent disk, with `DATA_DIR` pointing to its mount; otherwise redeploys can reset data. A managed PostgreSQL service is preferable for larger deployments. Do not expose the `data` directory to web clients.

Before deploying the new schema, confirm Render's configured branch, persistent
disk mount and matching `DATA_DIR`, make an off-service backup, and stop old
application writers during the migration. Confirm the recovered account and
tasks in a separate test environment before switching production. Never point
an older server build at the migrated database.

## Course coverage

HTML semantic structure, forms and validation; responsive CSS with Grid and Flexbox; JavaScript DOM/events, arrays, async/await/fetch; Express routes and middleware; REST CRUD and HTTP status codes; relational persistence, validation, authentication, error handling and modular-monolith architecture.

## Figma

[Student Task Manager — Final Design](https://www.figma.com/design/KIlUXMrXqensgAmuqbYBlL/Student-Task-Manager---Final-Design?node-id=0-1)
