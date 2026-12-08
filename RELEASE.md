# Releasing the platform, and undoing a release

*Phase 3 of `PLAN_PLATFORM_RELIABILITY.md`. Kept short on purpose: this is what to do, in order.*

## Before a release

1. **Test copy up to date.**
   - In Neon, open the platform project, go to **Branches**, and choose **Create branch** from the main branch (for example `test-2027-01`).
   - Put its connection string in `.env` as `SECTORS_DEV_DATABASE_URL`, and its host prefix as `TEST_DB_HOST_PREFIX` (the part like `ep-green-sun-`).
   - Every test refuses any other database (`scripts/lib/test-copy.js`). The live database is refused even if the prefix is set wrong, and there is no override.
2. **Tests on the test copy.**
   - Set `PLATFORM_DATABASE_URL` to the test copy for this terminal only.
   - Then run `node scripts/preflight.cjs --full`. It runs every regression. A failure stops the release.
3. **The pull request is green.** GitHub checks every pull request: the build, that every file parses, and the tests that need no database (`.github/workflows/ci.yml`). A red pull request is not merged.

## Releasing

1. Merge the pull request on GitHub.
2. In Render, deploy the latest commit by hand (Manual Deploy → Deploy latest commit).
3. In the Render **Logs**, check that the server started (`[DB] Running startup migrations...` and no error after it).
4. Run any data script that belongs to the release, dry run first, as its pull request says.

**Outside warehouse hours (Mon–Fri 06:30–17:00 Melbourne)** unless the owner says otherwise.

## Backups (phase 1)

**Take a copy:** `node scripts/backup-db.cjs --production --to E:\`

- It writes `E:\SA-Platform-Backups\platform-db-<date>_<time>.dump`, the whole database, plus a `.json` with its row counts and key totals.
- About a minute, about 3 MB.
- Read-only on the database.
- It needs the PostgreSQL command-line tools (`C:\Program Files\PostgreSQL\<n>\bin`, or set `PG_BIN` in `.env`).

**Prove it restores (monthly):** `node scripts/restore-check.cjs "E:\SA-Platform-Backups\platform-db-<...>.dump"`

- It loads the copy into the **test copy** only, runs `ANALYZE`, and checks every table count and the oil and MUSE totals against the `.json`.
- It also leaves the test copy current.
- First drill, 8 Dec 2026, on a copy of the test database: 70 tables, all matching, 71 s.

**What a restore misses on its own:** planner statistics. `restore-check` runs `ANALYZE` for that reason. A restore done by hand must run it too, or some screens take minutes.

## Undoing a release (under 5 minutes)

1. In Render, open the service, then **Events**.
2. Find the deploy that worked before this one and choose **Rollback** on it. Render serves that version again; nothing has to be rebuilt.
3. In the Render Logs, check that the server started.
4. On GitHub, revert the merge (the pull request page has a **Revert** button), so the next deploy does not bring the problem back.

**What a rollback does not undo:** data.

- Start-up migrations only add tables and columns (`CREATE ... IF NOT EXISTS`, `ADD COLUMN IF NOT EXISTS`), so the older code runs on the newer database.
- A data script that was applied stays applied. Undo it with its own reverse step, or ask before going further.
