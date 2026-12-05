# Contributing to Who Sponsors NL

## 1. The stack

- **App:** Next.js 16 (App Router), React 19, TypeScript 5, Tailwind CSS 4 + shadcn/ui, TanStack Table
- **Data:** PostgreSQL 16 via Prisma 6; the client is generated to `src/generated/prisma` (gitignored)
- **Tests:** Vitest (`src/**/*.test.ts`)
- **Scripts:** ts-node via `pnpm exec-script` (data sync and industry guessing; see `AGENTS.md`)
- **Key files:** `prisma/schema.prisma` (data model), `src/lib/ind-register.ts` (register parsing and sync planning), `src/scripts/update-all-sponsor.ts` (sync), `src/app/api/cron/[cron]/route.ts` (cron endpoint), `src/app/page.tsx` (homepage), `vercel.json` (build command and cron schedule), `docs/specs/` (design specs)
- **Key commands:** `pnpm dev` (dev server), `pnpm test` (tests), `pnpm build` (production build), `pnpm lint` (ESLint), `pnpm exec prisma generate` (regenerate the client), `pnpm db:migrate` (apply migrations to the database in `DATABASE_URL`)

## 2. Quality gates

Run before every commit:

```bash
pnpm lint && pnpm exec tsc --noEmit && pnpm test && pnpm build
```

CI: `.github/workflows/ci.yml` runs the same four checks, without a database, on every PR and every push to `main`.

## 3. Common patterns

- **Pure core, thin shell:** logic lives in pure functions in `src/lib/` and is unit-tested; scripts and routes only fetch, call it and write. See `src/lib/ind-register.ts` and `src/scripts/update-all-sponsor.ts`.
- **Data changes:** plan in memory, then apply in one Prisma transaction with chunked, batched statements, and support `--dry-run`. See `src/scripts/update-all-sponsor.ts`.
- **Scripts:** default-export an async function that takes an options object and rejects unknown options; `exec-script` passes CLI flags as that object. See `src/scripts/executor.ts`.
- **Cron jobs:** add a branch in `src/app/api/cron/[cron]/route.ts` (auth is already handled there), plus a route test and a `vercel.json` schedule.
- **Migrations:** create them with Prisma and commit them; production deploys apply them. To migrate by hand, use `pnpm db:migrate`, and only against the database you mean to change.
- **Gotcha:** migrations never run implicitly. `postinstall` only runs `prisma generate`, and only production Vercel deploys migrate. Never put `prisma migrate` into `postinstall` or `build`.
- **Gotcha:** names and KvK numbers aren't unique; companies are unique only on (`tradeName`, `registrationNumber`), and a missing KvK is `""`. Always break sort ties with `id`.
- **Gotcha:** user-facing queries filter on `isActive: true`; companies that leave the register are kept but inactive.
- **Gotcha:** new companies get no industry (not "Unknown"), so `guess-industry` picks them up.
- **Gotcha:** if `eslint` reports "out of memory" or odd output, a shell wrapper is intercepting it; run `./node_modules/.bin/eslint .`.
- **Gotcha:** `tsc` and `next build` leave `tsconfig.tsbuildinfo` behind; delete it, don't commit it.
- **Gotcha:** Next 16 renamed middleware to `src/proxy.ts`. There's none today; check before assuming a route is unprotected.

## 4. Branch strategy

Follows [semantic branch names](https://gist.github.com/seunggabi/87f8c722d35cd07deb3f649d45a31082): `<type>/#<issue>-<alias>`, e.g. `feat/#12-sponsor-search`. Without an issue, drop the number: `feat/sponsor-search`.

Types: `feat`, `fix`, `docs`, `style`, `refactor`, `test`, `chore`.

## 5. Comms

### MR title

`<type>(#<issue>): <summary>`, e.g. `feat(#12): add sponsor search`. Without an issue: `feat: add sponsor search`.

### MR description

Use these headings. Keep Why and What to a few lines: reviewers know the codebase and will read the code if they need more.

#### Why

One or two sentences: the problem or goal. Link the issue.

#### What

The main changes, one line each. Not a file-by-file walkthrough.

#### Diagram

A Mermaid left-to-right flowchart of the main changes. Declare nodes first, then links; always quote node text. Omit for trivial changes.

```mermaid
flowchart LR
  a["parser: new field"]
  b["sync: writes field"]
  a -- "feeds" --> b
```

#### Risks / follow-ups

Anything risky, out of scope, or left for later. Write "None" if there's nothing.

<!-- Repo-specific comms rules go below this line. -->

### Commits

A short sentence in the imperative mood, ending with a full stop, e.g. `Fix dependency security advisories.` Add a body only when the why isn't obvious.

### Tracking

There's no issue tracker, so branch names and MR titles have no issue number. Follow-ups go in the "Out of scope / follow-ups" section of the relevant spec in `docs/specs/`.
