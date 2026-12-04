# Who Sponsors NL

Which companies can sponsor a work or highly skilled migrant (HSM) visa in the Netherlands? This site lists every organisation in the [IND public register of recognised sponsors for work](https://ind.nl/en/public-register-recognised-sponsors/public-register-work), tagged by industry so you can filter by sector.

Spotted a wrong industry? [Open an issue](https://github.com/BvdMerwe/whosponsors-nl/issues/new/choose).

## How it works

- **Sponsor list:** a monthly sync reads the IND register and adds, renames or deactivates companies to match it. Companies that leave the register are hidden, not deleted.
- **Industries:** a separate script classifies new companies with the help of an LLM.

The design, and how the data pipeline works, is in [`docs/specs/2026-12-04-ind-register-sync.md`](docs/specs/2026-12-04-ind-register-sync.md).

## Running it locally

You need Node.js 24, pnpm 10 and a PostgreSQL database.

```bash
pnpm install      # installs dependencies and generates the Prisma client
pnpm db:migrate   # creates the tables in the database in DATABASE_URL
pnpm dev          # http://localhost:3000
```

To fill the database, run the sync: `pnpm exec-script src/scripts/update-all-sponsor.ts`.

### Environment

Put these in `.env` (never commit it):

| Variable | Needed for |
|---|---|
| `DATABASE_URL` | Everything. Locally it points at your own database; the `DATABASE_HOST/PORT/NAME/USER/PASSWORD` parts can be interpolated into it |
| `CRON_SECRET` | Calling `/api/cron/*` (send `Authorization: Bearer <secret>`) |
| `OPENAI_API_KEY` | The industry-guessing scripts only |

## Hosting

- **App:** Vercel, deployed from `main`. Production deploys apply database migrations first (`vercel.json` `buildCommand`); preview deploys never migrate.
- **Cron:** Vercel Cron calls the sync at 06:00 UTC on the 3rd of every month (a couple of days after IND's monthly update). It needs `CRON_SECRET` set in Vercel.
- **Database:** PostgreSQL on Coolify.

## Contributing

See [`CONTRIBUTING.md`](CONTRIBUTING.md) for the stack, quality gates, patterns and PR conventions.
