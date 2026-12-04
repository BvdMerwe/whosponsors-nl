# Project Guardrails - Who Sponsors NL

## Tech Stack
- **Framework:** Next.js 16 (App Router) + React 19
- **Language:** TypeScript 5
- **Database:** PostgreSQL 16 via Prisma 6. The client is generated to `src/generated/prisma` (gitignored).
- **Testing:** Vitest
- **Styling:** Tailwind CSS 4 + shadcn/ui; tables use TanStack Table
- **Scripts:** ts-node via `pnpm exec-script`; puppeteer-core and the OpenAI SDK for industry guessing
- **Hosting:** the app on Vercel (with Vercel Cron); the database on Coolify
- **Package manager:** pnpm

## Quality Gates
```bash
# Run these before EVERY commit
pnpm lint && pnpm test && pnpm build
```

All checks must pass. Also run `pnpm exec tsc --noEmit` when you change types or the Prisma schema.

CI (`.github/workflows/ci.yml`) runs lint, typecheck, tests and build on every PR and every push to `main`, with no database. If it passes locally but fails in CI, check for untracked files that your local run depended on.

## Key Commands
| Command | Purpose |
|---------|---------|
| `pnpm install` | Install dependencies and generate the Prisma client (no migrations) |
| `pnpm dev` | Dev server |
| `pnpm test` | Vitest (`src/**/*.test.ts`) |
| `pnpm build` | Production build |
| `pnpm lint` | ESLint (`eslint .`) |
| `pnpm exec prisma generate` | Regenerate the Prisma client after schema changes |
| `pnpm db:migrate` | Apply migrations to the database in `DATABASE_URL` (explicit, never automatic locally) |
| `pnpm exec-script src/scripts/update-all-sponsor.ts --dry-run` | Plan an IND register sync without writing |
| `pnpm exec-script src/scripts/update-all-sponsor.ts` | Run the sync for real |
| `pnpm exec-script src/scripts/guess-industry.ts` | Classify companies with no industry (needs Chrome on port 21222, Mullvad and an OpenAI key) |

## Key Files
| File | Purpose |
|------|---------|
| `/AGENTS.md` | **Read first.** Workflow and database safety rules |
| `/docs/specs/` | Design specs, including how the system works today |
| `/prisma/schema.prisma` | Data model: `Company` and `Industry`, many-to-many |
| `/src/lib/ind-register.ts` | Pure IND parsing and sync planning (no database or network) |
| `/src/scripts/update-all-sponsor.ts` | Sync: fetch → parse → plan → one transaction |
| `/src/scripts/executor.ts` | Runner for `exec-script`; turns `--flag-name` into `{ flagName: true }` |
| `/src/app/api/cron/[cron]/route.ts` | Cron endpoint (GET/POST), authenticated with `CRON_SECRET` |
| `/vercel.json` | Build command (migrates on production deploys only) and cron schedule (monthly sync on the 3rd) |
| `/src/app/page.tsx` | Homepage; a server component that queries Prisma directly |
| `/src/scripts/guess-industry.ts`, `puppeteer.ts`, `prompter.ts` | Industry classification pipeline |
| `/vitest.config.mts` | Test config, including the `@` → `src` alias |
| `/.github/workflows/ci.yml` | CI: lint, typecheck, test, build |

## Common Patterns

**Pure core, thin shell:** put logic in pure functions under `src/lib/` that take plain data, and unit-test them. Scripts and routes only fetch, call the core, and write. See `ind-register.ts` (`planSync`) and `update-all-sponsor.ts`.

**Data changes:** plan in memory, then apply in one Prisma interactive transaction with batched, chunked statements. Support `--dry-run` for anything that changes production data.

**Scripts:** default-export an async function that takes an options object. `exec-script` passes CLI flags as that object, and the function rejects options it doesn't know.

**Cron jobs:** `src/app/api/cron/[cron]/route.ts` only handles `update-all-sponsor` today. To add a job, add a branch for it there, plus a route test and a `vercel.json` schedule. Auth is already handled in the route, before routing.

**Migrations:** create them with Prisma, commit them, and let the production deploy apply them. To migrate a database by hand, use `pnpm db:migrate`, and only against the database you mean to change.

## Project-Specific Gotchas
1. **Migrations never run implicitly.** `postinstall` only runs `prisma generate`. Production deploys migrate through `vercel.json`'s `buildCommand` (only when `VERCEL_ENV=production`). Previews don't migrate, so a preview of a branch with a new migration may error; that's expected. Never put `prisma migrate` into `postinstall` or `build`.
2. **Production is off-limits by default.** `.env` points at the local database. Never use the production URL unless the user explicitly asks in the current session.
3. **The ESLint binary may be intercepted.** If `eslint` or `pnpm lint` reports "out of memory" or odd output, run `./node_modules/.bin/eslint .` directly.
4. **Names and KvK numbers are not unique.** The IND register contains shared KvK numbers, blank KvK numbers (stored as `""`) and the same name under different numbers. Companies are unique only on (`tradeName`, `registrationNumber`). Always break sort ties with `id`.
5. **Hide inactive companies.** Companies that leave the register are kept with `isActive = false`, so user-facing queries should filter on `isActive: true`.
6. **Keep new companies industry-free.** They have no industry until `guess-industry` runs, and it only picks up companies with none. Don't link them to "Unknown".
7. **Delete build leftovers.** `tsc` and `next build` create `tsconfig.tsbuildinfo`; remove it rather than committing it.
8. **`pg_dump` version noise.** The local `pg_dump` is newer than the servers, so restores print a harmless `transaction_timeout` error.
9. **Next 16 renamed middleware.** It's now `src/proxy.ts`. There's currently none; check for it before assuming a route is unprotected.

## Branch Strategy
- **main:** production. Vercel deploys from it, and it's only changed through PRs.
- **Feature branches:** `feat/…`, `fix/…`, `chore/…`, one PR each.

## Communication
- **Task tracking:** none. Follow-ups go in the relevant spec under `docs/specs/`.
- **Commits:** a short imperative sentence ending in a full stop. No issue IDs.
