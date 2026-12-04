# AGENTS.md - Who Sponsors NL

Lists the companies the IND recognises as sponsors for work and highly skilled migrant visas, tagged by industry. Low-effort side project: keep changes small and simple.

**Read `GUARDRAILS.md` next.** It has the stack, commands, key files and gotchas. Design docs live in `docs/specs/`. Start with `docs/specs/2026-12-04-ind-register-sync.md`, which describes how the data pipeline works.

## Quick start

```bash
pnpm install      # also generates the Prisma client; never touches a database
pnpm db:migrate   # only when you mean to migrate the database in DATABASE_URL
pnpm dev
```

Environment (`.env`, never commit it):
- **`DATABASE_URL`:** points at the **local** database (127.0.0.1). The `DATABASE_HOST/PORT/NAME/USER/PASSWORD` parts are interpolated into it.
- **`CRON_SECRET`:** guards `/api/cron/*`. Set it in Vercel for production.
- **`OPENAI_API_KEY`:** only needed for the industry-guessing scripts.

## Quality gates (before every commit)

```bash
pnpm lint && pnpm test && pnpm build
```

All must pass. Lint has known pre-existing issues: 1 warning in `DataTable.tsx`, and errors in the untracked `src/scripts/playground.ts`. Don't add new ones. CI runs the same checks, plus `tsc --noEmit`, on every PR.

## Database safety (important)

- **Production** is the Coolify Postgres resource `postgresql-database` (port 5434). The web app runs on Vercel.
- **Never connect to, migrate or write to production** unless the user explicitly asks for it in this session.
- **Migrations only run when explicitly asked for.** Locally that's `pnpm db:migrate`, against whatever `DATABASE_URL` points to. On Vercel, `vercel.json`'s `buildCommand` migrates **production deploys only**; previews never migrate. Don't add `prisma migrate` back into `postinstall` or `build`.
- **Before any data operation on production:**
  1. Back up with `pg_dump` into `backups/` (gitignored).
  2. Run the sync with `--dry-run` and show the user the result.
  3. Only then run it for real.

## Workflow

- **Branches:** never commit to `main`. Work on a feature branch and open a PR.
- **Commits:** a short sentence in the imperative mood, ending with a full stop (for example `Fix dependency security advisories.`). Add a body only when the why isn't obvious.
- **Push and merge:** don't push or merge unless the user asks.
- **Tracking:** there's no issue tracker. Record follow-ups in the "Out of scope / follow-ups" section of the relevant spec in `docs/specs/`.
- **Leave untracked scratch files alone:** notebooks, `src/scripts/playground.ts`, `src/scripts/lib/`, `src/scripts/*.json` / `*.html`.
