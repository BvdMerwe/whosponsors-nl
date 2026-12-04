# AGENTS.md - Who Sponsors NL

Lists the companies the IND recognises as sponsors for work and highly skilled migrant visas, tagged by industry. Low-effort side project: keep changes small and simple.

**Read `README.md` first** for what the project is, local setup, environment variables and hosting. `CONTRIBUTING.md` (stack, quality gates, patterns, PR conventions) is loaded automatically. Design docs live in `docs/specs/`; `docs/specs/2026-12-04-ind-register-sync.md` describes how the data pipeline works.

## Database safety (important)

- **Production** is the Coolify Postgres resource `postgresql-database` (port 5434). `.env` points at the **local** database.
- **Never connect to, migrate or write to production** unless the user explicitly asks for it in this session.
- **Migrations only run when explicitly asked for.** Locally that's `pnpm db:migrate`, against whatever `DATABASE_URL` points to. On Vercel, only production deploys migrate.
- **Before any data operation on production:**
  1. Back up with `pg_dump` into `backups/` (gitignored). The local `pg_dump` is newer than the servers, so restores print a harmless `transaction_timeout` error.
  2. Run the sync with `--dry-run` and show the user the result.
  3. Only then run it for real.

## Data scripts

Run with `pnpm exec-script <file> [--flags]`. Unknown flags are an error.

| Command | What it does | Needs |
|---|---|---|
| `src/scripts/update-all-sponsor.ts --dry-run` | Plans an IND register sync and prints every change, writing nothing | Network, database |
| `src/scripts/update-all-sponsor.ts` | Runs the sync in one transaction | Network, database |
| `src/scripts/guess-industry.ts` | Classifies companies with no industry: scrapes CreditSafe, KvK, then Google, and asks `gpt-4o-mini` | Chrome started with remote debugging on port 21222, Mullvad VPN (switched on failures), `OPENAI_API_KEY` |
| `src/scripts/fold-industries*.ts` | Experiments in merging similar industries | Database; Ollama for the LLM variants |

`guess-industry` creates industries and links companies directly, so treat it like any other production data operation.

## Workflow

- **Branches and PRs:** never commit to `main`; follow `CONTRIBUTING.md` for branch names, PR titles and descriptions, and commit messages.
- **Push and merge:** don't push or merge unless the user asks.
- **Leave untracked scratch files alone:** notebooks, `src/scripts/playground.ts`, `src/scripts/lib/`, `src/scripts/*.json` / `*.html`.
- **Known lint noise:** 1 warning in `DataTable.tsx`, and errors in the untracked `src/scripts/playground.ts`. Don't add new ones.
