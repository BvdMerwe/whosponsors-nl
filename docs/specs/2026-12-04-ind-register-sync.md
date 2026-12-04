# Spec: IND register sync

- **Status:** Implemented, awaiting review (branch `feat/ind-register-sync`, based on `fix/security-advisories` / PR #27)
- **Date:** 2026-12-04
- **Owner:** Bernard van der Merwe

## 1. Background

Who Sponsors NL lists the companies that the IND (Dutch Immigration and Naturalisation Service) recognises as sponsors for work and highly skilled migrant (HSM) visas, and tags each company with one or more industries so visitors can filter by sector.

The data was last imported around April 2025 and has gone stale. The old import script also stopped working when IND redesigned the register page. This spec covers:

1. How the system works today (section 2).
2. What we learned about the register data (section 3).
3. The agreed design for a robust, repeatable sync (sections 4–6).
4. What is deliberately left for later (section 7).

## 2. How the system works today

### 2.1 Architecture

| Part | Technology | Where |
|---|---|---|
| Web app | Next.js 16 (App Router), React 19, Tailwind 4, shadcn/ui, TanStack Table | Vercel |
| Database | PostgreSQL 16, accessed through Prisma 6 | Coolify, resource `postgresql-database` (public port 5434) |
| Data scripts | TypeScript run with ts-node through `pnpm exec-script <file>` | Developer machine |
| Scraping | puppeteer-core attached to a manually started Chrome (port 21222), Mullvad VPN | Developer machine |
| Industry classification | OpenAI `gpt-4o-mini` (Responses API); Ollama for local experiments | Developer machine |

Local development uses a Postgres database at `127.0.0.1:5432/whosponsors` (configured in `.env`). Production and local data were identical on 2026-12-04, verified by checksums.

### 2.2 Data model (`prisma/schema.prisma`, before this change)

```prisma
model Company {
  id                 Int        @id @default(autoincrement())
  tradeName          String     @unique
  registrationNumber String     @unique   // KvK number
  industries         Industry[]
}

model Industry {
  id        Int       @id @default(autoincrement())
  name      String
  slug      String    @unique
  companies Company[]
}
```

Companies and industries are many-to-many through Prisma's implicit `_CompanyToIndustry` table. Industry id 1 is "Unknown".

Snapshot on 2026-12-04: 11,910 companies, 694 industries, 11,913 company–industry links, 23 companies tagged "Unknown".

### 2.3 Data pipeline (manual, three stages)

**Stage 1: import sponsors** (`src/scripts/update-all-sponsor.ts`)

- Fetches the IND register page and parses the HTML table with jsdom (`src/lib/Scraper.ts`), using a fixed CSS selector.
- Upserts each row by `tradeName`. New companies are linked to industry 1 ("Unknown").
- Never removes companies that have left the register.
- Can also be triggered through `POST /api/cron/update-all-sponsor`. The endpoint is guarded by `src/proxy.ts` (`src/middleware/cron-middleware.ts`), which requires `Authorization: Bearer $NEXT_CRON_KEY`. Nothing schedules it.

**Stage 2: guess industries** (`src/scripts/guess-industry.ts`)

For each company with **no** industry (up to 5,000 per run), it tries three sources in order until one works:

1. **CreditSafe** business index search (puppeteer).
2. **KvK** search by registration number (puppeteer).
3. **Google** search for "What is the industry that X operates in?" (puppeteer, with simulated mouse movement and scrolling to avoid bot detection).

On failure it saves a screenshot to `screenshots/` and switches Mullvad VPN location (`src/scripts/switch-vpn-location.ts`).

The scraped page is converted to Markdown and sent to `gpt-4o-mini` (`src/scripts/prompter.ts`) together with the current industry list. The model returns `{ industryName, slug, confidence }`. The answer is kept only if confidence is 0.8 or higher, and a new industry is created when the model suggests one that doesn't exist yet. The industry list is re-read after every company, so new industries are reused.

**Stage 3: tidy industries** (exploratory)

- `fold-industries-stemming.ts`: clusters similar industry slugs with Porter stemming and Jaccard similarity, writing the result to `folded-industry-stemming.json`.
- `fold-industries.ts` / `fold-industries-natural.ts`: the same goal using a local Ollama model.
- `industry_graph_analysis.ipynb` / `industry_graph.html`: graph visualisation of the industries.

`playground.ts` is a scratch file; it prints industries ordered by company count.

### 2.4 Web app

`src/app/page.tsx` is a server component that queries Prisma directly:

- 50 companies per page, sorted by name.
- A case-insensitive name search (`?tradeName=`).
- A multi-select industry filter (`?industry=`) listing every industry that has companies, with counts.
- Each company name links to a Google search.

### 2.5 Problems found in the current system

1. **The register page moved.** The old URL redirects to `/public-register-work`, and the CSS selector no longer matches, so the import throws `"TABLE IS EMPTY"`.
2. **Uniqueness assumptions are wrong** (see section 3). The upsert would crash on shared or missing KvK numbers.
3. **Renames create duplicates.** Matching by name means a renamed company is created again and its industries are lost.
4. **Departed sponsors are never removed.**
5. **New companies are linked to "Unknown"**, but `guess-industry` only processes companies with *no* industry, so they are never classified.
6. **The cron endpoint is unscheduled, and its auth has a hole.** If `NEXT_CRON_KEY` isn't set, a request with no `Authorization` header passes the proxy (`undefined === undefined`). The proxy also uses a custom variable name rather than Vercel Cron's `CRON_SECRET`.
7. **Pagination drops companies.** The page count uses `Math.round`, so the last partial page can be unreachable.
8. **Data quality.** 11 names were stored with doubled quotes (`""Aa-Dee""`), and 4 government bodies have placeholder KvK numbers (`LEGACY_916`, `LEGACY_5295`, `LEGACY_5761`, `LEGACY_9498`).

## 3. Facts about the IND register

Source: <https://ind.nl/en/public-register-recognised-sponsors/public-register-work>, edition of 1 December 2026, updated monthly.

- **Format:** one HTML table with columns "Organisation" and "KVK (Chamber of Commerce) number".
- **Size:** 13,128 rows; 13,126 after removing exact duplicates.
- **Organisations with no KvK number (4):** Autoriteit Consument en Markt, JETRO Amsterdam, Korea Trade Center Amsterdam, Staatstoezicht op de Mijnen. Under article 6 of the Handelsregisterwet, the Dutch State registers its ministries and designated agencies rather than every body within the State, so bodies like ACM and SodM have no number of their own. JETRO and KOTRA are foreign government trade offices (assumed not registered; unverified).
- **One KvK number shared by two names:** Centraal Planbureau and Ministerie van Economische Zaken (`52813150`); CPB falls under that ministry.
- **One name under two KvK numbers (7):** for example Dentons Europe LLP, DXC Technology, and Grant Thornton Accountants en Adviseurs B.V. These are treated as separate entities.
- **Exact duplicate rows (2):** ITX Merken B.V. and Stolt-Nielsen B.V.
- **Names and numbers are clean:** every non-blank KvK number is 8 digits, and names have no stray whitespace.

**Consequence:** neither the name nor the KvK number identifies a company on its own. The (name, KvK) pair does, once exact duplicates are removed.

**Change since the last import:**
- About 2,038 register rows don't exactly match the database; about 206 of them are renames (same KvK, new name).
- About 829 database companies are no longer listed under their stored name; about 225 of those are renames or changed KvK numbers.
- The net effect is about 1,850 new companies and about 600 that left the register.

**Other IND registers** (Study: 97, Research: 162, Exchange: 25) use the same format. They are out of scope for now (see section 7).

## 4. Requirements (acceptance criteria)

### Database

1. **Migration:**
   - Remove the unique constraints on `tradeName` and `registrationNumber`.
   - Add `@@unique([tradeName, registrationNumber])` and an index on `registrationNumber`.
   - A missing KvK number is stored as an empty string `""`, so the unique constraint also covers those rows. (Postgres treats NULLs as distinct.)
   - Add `isActive Boolean @default(true)` and `lastSeenAt DateTime?`.
   - All existing rows are kept and start out active.

### Sync (`update-all-sponsor`)

2. Fetch the **Work** register only, with a 15-second download timeout. Find the table by its column headers rather than by layout CSS classes: the first header is "Organisation" and the second starts with "KVK" (both case-insensitive).
3. **Safety check:** if the table is missing, or there are fewer de-duplicated rows than 50% of the active companies, stop with an error and write nothing. The **cron route** also refuses (error, nothing written) if more than **20%** of active companies would be deactivated (`maxDeactivationShare: 0.2`). Manual CLI runs have no deactivation cap, so a genuine large clean-up can still be applied by hand after a dry run.
4. **Cleaning:**
   - Trim names and KvK numbers, including non-breaking spaces.
   - A blank KvK number becomes `""`.
   - Keep only the first of any exact duplicate rows (same name and KvK).
   - Don't validate the KvK format.
5. **Matching:** three passes over the whole register. Each pass only considers rows and companies not matched by an earlier pass, and matching is one-to-one.
   1. Same name and KvK.
   2. Same KvK (renamed): the name is updated. A blank KvK never matches in this pass.
   3. Same name (KvK changed): the KvK is updated.

   If a pass finds more than one possible company, it doesn't guess; the row falls through to the next pass, and becomes a new company if nothing matches. Passes run over the whole register rather than row by row so that, for example, Centraal Planbureau can't take over the Ministry's record through their shared KvK number.
6. **Matched companies** get the register's name and KvK, `isActive = true` and `lastSeenAt` set to the sync time. Their industries are untouched.
7. **Companies not in the register** get `isActive = false` and are not deleted. `lastSeenAt` and their industries stay as they are, and they become active again if they reappear.
8. **New companies** are created with no industry, so `guess-industry` picks them up later.
9. **Writes:**
   - All writes happen in one transaction, as batched statements chunked to stay under Postgres' 65,535 bind-parameter limit, with a generous transaction timeout.
   - If anything fails, nothing is committed.
   - `--dry-run` fetches, parses and plans, prints the summary plus the full lists of renames, KvK changes and deactivations, and writes nothing.
   - Unknown options or flags (for example a mistyped `--dryrun`) are an error, so a typo can never turn a dry run into a real run.
10. **Safe to re-run:** an immediate second run reports 0 created, renamed, KvK-changed, reactivated and deactivated. Only `lastSeenAt` is refreshed.
11. **Summary:** print the raw and de-duplicated row counts, plus counts of unchanged, renamed, KvK-changed, reactivated, created and deactivated companies. The cron endpoint returns the same summary as JSON, and an error status if the sync fails.

### UI

12. The company list, name search, page count and industry filter (both which industries are listed and their counts) include only active companies. The page count rounds up (`Math.ceil`). The list is sorted by name, then id, because names are no longer unique and sorting by name alone isn't stable across pages.
13. Wording:
    - **Heading:** "Who sponsors work and HSM visas in the Netherlands?"
    - **Intro:** links to the new register URL as "IND public register of recognised sponsors for work and highly skilled migrants".
    - **Meta description:** "Find companies that sponsor work and highly skilled migrant (HSM) visas in the Netherlands."
14. A company with no industries shows "Not yet categorised" in grey.

### Cron

15. `/api/cron/[cron]`:
    - Accepts GET (for Vercel Cron) and POST (for manual runs), with identical behaviour.
    - Requires `Authorization: Bearer <CRON_SECRET>` and returns 401 otherwise. If `CRON_SECRET` is unset, every request is refused.
    - Authentication is checked before routing.
    - Responses: `update-all-sponsor` returns 200 `{status:"success", summary}`; an unknown job returns 404.
    - A failed sync returns 500 `{status:"error", error}`. The message is shown only for register errors (safety check, deactivation cap, parse failure); anything else returns `"Sync failed"` so database details aren't exposed. Every failure is logged with `console.error`, so it shows up in Vercel logs.
    - `maxDuration` is 60 s, the Vercel Hobby maximum (a higher value fails the deploy). The sync's timeouts fit inside it: download 15 s, waiting for a connection 5 s, transaction 35 s. A full no-op run takes about 7 s locally. The first production sync (about 213 per-row updates) is run by hand from the CLI, which has no time limit.
    - The endpoint never does a dry run.
    - The old proxy (`src/proxy.ts`, `src/middleware/cron-middleware.ts`) and `NEXT_CRON_KEY` are removed, so authentication lives in one place.
16. `vercel.json` schedules the sync at **06:00 UTC on the 3rd of each month**, a couple of days after IND's monthly update.

## 5. Design

### 5.1 Components

| File | Responsibility |
|---|---|
| `src/lib/ind-register.ts` | Pure functions with no database or network access: `parseRegister(html)`, `dedupeRegister(rows)`, `assertRegisterPlausible(registerCount, activeCount)`, `planSync(register, existing) → SyncPlan`, and `RegisterError` |
| `src/scripts/update-all-sponsor.ts` | `updateAllSponsor({ dryRun }) → SyncSummary`: fetch → parse → dedupe → safety check → plan → apply in a transaction, or print for a dry run |
| `src/app/api/cron/[cron]/route.ts` | Authenticated trigger for scheduled and manual runs |
| `vercel.json` | Monthly schedule |

### 5.2 SyncPlan

```ts
interface SyncPlan {
    seen: number[];             // every matched company id; set active, lastSeenAt = now
    unchanged: number[];        // exact matches that were already active
    renamed: FieldChange[];     // { id, from: oldName, to: newName }
    kvkChanged: FieldChange[];  // { id, from: oldKvk, to: newKvk }
    reactivated: number[];      // matched companies that were inactive
    deactivated: number[];      // active companies not matched
    created: RegisterEntry[];   // register rows that matched nothing
}
```

### 5.3 Key decisions

| Decision | Chosen | Rejected and why |
|---|---|---|
| Company identity | Auto-increment `id`, with the sync matching rows to it | **Hash of name + KvK:** it changes on rename, so 206 renamed companies would lose their industries |
| Database uniqueness | Composite unique on (name, KvK), with `""` for no KvK | **Unique per column:** contradicted by real data. **NULL with `NULLS NOT DISTINCT`:** Prisma can't express it, so it means hand-written SQL and migration drift |
| Departed sponsors | `isActive = false` | **Delete:** loses industry work if they return. **Ignore:** shows companies that are no longer sponsors |
| Write strategy | Plan in application code, then batched statements in one transaction | **A single SQL `MERGE`:** the same atomicity, but the matching logic becomes hard to read and test, dry-run gets awkward, and change events (useful for name history) are harder to capture |
| Safety check | De-duplicated rows must be at least 50% of active companies, plus a 20% deactivation cap for unattended cron runs only | **A deactivation cap on every run:** blocks legitimate large clean-ups done by hand. **The 50% check alone:** an unattended cron could silently deactivate up to half the companies if IND publishes a truncated table |
| Rename writes | One `update` per renamed or KvK-changed company, within the 60 s Hobby function budget. Typical months have a few dozen; large first-time syncs run from the CLI | **A bulk `UPDATE … FROM (VALUES …)` in raw SQL:** faster, but more code for ~20 rows in a typical month |
| When migrations run | Explicit `pnpm db:migrate`, plus production Vercel deploys through `vercel.json` `buildCommand` (guarded by `VERCEL_ENV=production`) | **`postinstall`:** migrated on every local install and every preview deploy, so a PR preview could change the production schema before merge. **`vercel-build` script:** not clearly documented, with reports of it being ignored |
| Overlapping runs | Transaction-scoped Postgres advisory lock | **No lock:** the unique constraint makes the second run fail and roll back, which is safe but noisy |
| `lastSeenAt` | Sync run time | **The register's "last updated" date:** more meaningful, but requires parsing page text |
| Scheduling | Vercel Cron, monthly | **Manual only:** that's how the data went stale |
| Cron auth | `CRON_SECRET` checked in the route only (constant-time comparison) | **Keep the proxy on `NEXT_CRON_KEY` as well:** two secrets that must match, and the proxy's no-header hole remains |
| CLI flags | `executor.ts` turns `--flag-name` into `{ flagName: true }` and passes it to the script | **Reading `process.argv` in the sync:** argv could then leak into the cron route |

### 5.4 Testing

- **Unit tests (Vitest):**
  - `src/lib/ind-register.test.ts` covers parsing, de-duplication, the safety check and the three-pass matching (including the CPB/Ministry and "don't guess" cases), purity, and re-running safely.
  - `src/app/api/cron/[cron]/route.test.ts` covers authentication, GET/POST parity, responses and error handling.
- **Checked by running:** the migration, the transaction and chunking, `--dry-run` output, and the UI changes.

### 5.5 Assumptions recorded during testing

- When two new register names compete for one existing company through the same KvK, which one becomes the rename isn't specified; the other is created.
- Column headers are matched case-insensitively, ignoring surrounding whitespace: "Organisation" exactly (British spelling), and anything starting with "KVK". If IND changes them beyond that, the sync stops with a register error.
- Name matching is case-sensitive.
- An empty register always fails the safety check.

### 5.6 Results on local data (2026-12-04)

Run against the live register (edition of 1 December 2026) on a local copy of production:

| | Dry run | First run | Second run |
|---|---|---|---|
| Register rows (raw / de-duplicated) | 13,128 / 13,126 | 13,128 / 13,126 | 13,128 / 13,126 |
| Unchanged | 11,072 | 11,072 | 13,126 |
| Renamed | 205 | 205 | 0 |
| KvK changed | 8 (4 `LEGACY_*` → `""`, 4 real) | 8 | 0 |
| Reactivated | 0 | 0 | 0 |
| Created | 1,841 | 1,841 | 0 |
| Deactivated | 625 | 625 | 0 |

- **After the run:** 13,751 companies (13,126 active). Existing company–industry links were untouched, and the 1,841 new companies have no industry.
- **The dry run wrote nothing:** confirmed by checksums.
- **A failed run committed nothing:** the first real attempt failed on a stale ID counter (`Company_id_seq`) in the local database, a leftover from an old restore, and the transaction rolled back completely. Production's counter was correct (11,920 against a maximum id of 11,919).

## 6. Rollout

1. Merge PR #27 (security and lint fixes), which this branch builds on.
2. **Before merging this change:**
   - Set `CRON_SECRET`; the current `NEXT_CRON_KEY` value can be reused.
   - Back up production (`pg_dump`, as in section 8).
   - Check the ID counter is ahead of the data: `select last_value from "Company_id_seq"` should be at least `select max(id) from "Company"`.
3. Merge. The production deploy runs `pnpm db:migrate` through `vercel.json`'s `buildCommand`, then builds. If the migration fails, the deploy fails and the old version stays live.
4. Run `pnpm exec-script src/scripts/update-all-sponsor.ts --dry-run` against production and review the renames and deactivations.
5. Run it for real, then run it again to confirm nothing changes.
6. Remove `NEXT_CRON_KEY` from Vercel. The monthly cron takes over from the following month.
7. Run `guess-industry` for the new companies (scope to be decided; see section 7).

## 7. Out of scope / follow-ups

- **Other IND registers** (Study, Research, Exchange): about 109 extra organisations. This needs per-register membership and per-register active state, a register filter in the UI, and copy changes.
- **Company metadata and history:** past names, KvK changes, first-seen and removed dates, and per-run change logs. The plan-first design already produces these events.
- **Industry classification for new companies:** re-use the scraper flow, or replace it with a web-search LLM (`Prompter.research`). `guess-industry` should probably also skip inactive companies.
- **Off-machine backups:** dumps are currently local only (`backups/`, gitignored).
- **Build warning, "Dynamic filesystem access causes tracing of the whole project":** this also happens on `main`. The Prisma client is generated into `src/generated/prisma`, so Next bundles Prisma's runtime, and its dynamic file lookups make Next include the whole project in each server function. Likely fix: generate to the default location and import from `@prisma/client`, which Next treats as an external package by default. That touches every Prisma import, so it belongs in its own PR.

## 8. Operational notes

- **Backups taken 2026-12-04:** `backups/whosponsors-prod-2026-12-04.{dump,sql}` and `backups/whosponsors-2026-12-04.{dump,sql}`. The production dump was verified by restoring it into a scratch database.
- **Version mismatch:** local `pg_dump` is version 19 and the servers run 15 and 16. Restores print a harmless `transaction_timeout` error.
- **Migrations:** `pnpm install` only generates the Prisma client. Migrations run explicitly with `pnpm db:migrate`, or automatically on **production** Vercel deploys through `vercel.json`'s `buildCommand`. Preview deploys never migrate.
  - **Before this change,** `postinstall` ran `prisma migrate deploy` on every install, including local installs and Vercel preview deploys. That made it easy to migrate the wrong database by accident.
