/* eslint-disable no-console */
import type { Prisma } from "@/generated/prisma";
import { PrismaClient } from "@/generated/prisma";
import type {
    ExistingCompany, RegisterEntry, SyncPlan,
} from "@/lib/ind-register";
import {
    assertDeactivationWithinLimit,
    assertRegisterPlausible,
    dedupeRegister,
    IND_REGISTER_URL,
    parseRegister,
    planSync,
    RegisterError,
} from "@/lib/ind-register";

/**
 * Ids/rows per statement. `createMany` binds 4 parameters per row (name, KvK,
 * isActive, lastSeenAt), so 5,000 rows is 20,000 parameters: well below
 * Postgres' limit of 65,535 bind parameters per statement.
 */
const CHUNK_SIZE = 5_000;

/*
 * Budget for the cron route's `maxDuration` (60 s, Vercel Hobby): download (15 s)
 * + parse (a few s) + waiting for a connection (5 s) + transaction (35 s).
 */
const FETCH_TIMEOUT_MS = 15_000;
const TRANSACTION_MAX_WAIT_MS = 5_000;
const TRANSACTION_TIMEOUT_MS = 35_000;

/** Fixed key for `pg_advisory_xact_lock`, so two syncs never run at the same time. */
const SYNC_ADVISORY_LOCK_KEY = 4_870_215_631;

const KNOWN_OPTIONS = ["dryRun", "maxDeactivationShare"];

export interface SyncSummary {
    registerRows: number;
    registerRowsDeduped: number;
    unchanged: number;
    renamed: number;
    kvkChanged: number;
    reactivated: number;
    created: number;
    deactivated: number;
    dryRun: boolean;
}

export interface UpdateAllSponsorOptions {
    dryRun?: boolean;
    /** Refuse to deactivate more than this share of the active companies (e.g. 0.2). Unset: no cap. */
    maxDeactivationShare?: number;
}

type CompanyClient = Pick<PrismaClient, "company"> | Prisma.TransactionClient;

/**
 * Syncs the companies with the IND public register (work). Matched companies
 * get the register's name and KvK and are marked active; companies missing
 * from the register are deactivated; new entries are created without an
 * industry. A dry run plans and prints the changes but writes nothing.
 */
export default async function updateAllSponsor(options: UpdateAllSponsorOptions = {}): Promise<SyncSummary> {
    const unknownOptions = Object.keys(options).filter((key) => !KNOWN_OPTIONS.includes(key));

    if (unknownOptions.length > 0) {
        throw new Error(`Unknown option(s): ${unknownOptions.join(", ")}. Known options: ${KNOWN_OPTIONS.join(", ")}.`);
    }

    if (options.dryRun !== undefined && typeof options.dryRun !== "boolean") {
        throw new Error(`Option dryRun must be true or false, got ${JSON.stringify(options.dryRun)}.`);
    }

    const share: unknown = options.maxDeactivationShare;

    if (share !== undefined && (typeof share !== "number" || !Number.isFinite(share) || share < 0 || share > 1)) {
        throw new Error(`Option maxDeactivationShare must be a number between 0 and 1, got ${JSON.stringify(share)}.`);
    }

    const dryRun = options.dryRun === true;
    const { maxDeactivationShare } = options;
    const registerRaw = parseRegister(await fetchRegisterHtml());
    const register = dedupeRegister(registerRaw);
    const prisma = new PrismaClient();

    console.log(`Fetched ${registerRaw.length} register rows (${register.length} after de-duplication)`);

    try {
        let plan: SyncPlan;
        let companyById: Map<number, ExistingCompany>;

        if (dryRun) {
            ({ plan, companyById } = await loadAndPlan(prisma, register, maxDeactivationShare));
            printDetails(plan, companyById);
        } else {
            ({ plan } = await prisma.$transaction(async (tx) => {
                // Waits for any other sync to finish; released when this transaction ends.
                await tx.$executeRaw`SELECT pg_advisory_xact_lock(${SYNC_ADVISORY_LOCK_KEY}::bigint)`;

                const loaded = await loadAndPlan(tx, register, maxDeactivationShare);

                await applyPlan(tx, loaded.plan, new Date());

                return loaded;
            }, {
                maxWait: TRANSACTION_MAX_WAIT_MS,
                timeout: TRANSACTION_TIMEOUT_MS,
            }));
        }

        const summary: SyncSummary = {
            registerRows: registerRaw.length,
            registerRowsDeduped: register.length,
            unchanged: plan.unchanged.length,
            renamed: plan.renamed.length,
            kvkChanged: plan.kvkChanged.length,
            reactivated: plan.reactivated.length,
            created: plan.created.length,
            deactivated: plan.deactivated.length,
            dryRun,
        };

        console.log("Sync summary:", summary);

        return summary;
    } finally {
        await prisma.$disconnect();
    }
}

async function fetchRegisterHtml(): Promise<string> {
    try {
        const response = await fetch(IND_REGISTER_URL, {
            cache: "no-store",
            signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
        });

        if (!response.ok) {
            throw new RegisterError(`IND register request failed: HTTP ${response.status}`);
        }

        return await response.text();
    } catch (error) {
        if (error instanceof RegisterError) {
            throw error;
        }

        // Keep the original error as `cause` so logs show the real reason (DNS, TLS, reset, ...).
        if (error instanceof Error && error.name === "TimeoutError") {
            throw new RegisterError(`IND register request timed out after ${FETCH_TIMEOUT_MS / 1000} s`, {
                cause: error,
            });
        }

        throw new RegisterError(`IND register request failed: ${error instanceof Error ? error.message : String(error)}`, {
            cause: error,
        });
    }
}

async function loadAndPlan(
    client: CompanyClient,
    register: RegisterEntry[],
    maxDeactivationShare: number | undefined,
): Promise<{ plan: SyncPlan, companyById: Map<number, ExistingCompany> }> {
    const existing: ExistingCompany[] = await client.company.findMany({
        select: {
            id: true,
            tradeName: true,
            registrationNumber: true,
            isActive: true,
        },
        orderBy: {
            id: "asc",
        },
    });

    const activeCount = existing.filter((company) => company.isActive).length;

    assertRegisterPlausible(register.length, activeCount);

    const plan = planSync(register, existing);

    if (maxDeactivationShare !== undefined) {
        assertDeactivationWithinLimit(plan.deactivated.length, activeCount, maxDeactivationShare);
    }

    return {
        plan,
        companyById: new Map(existing.map((company) => [company.id, company])),
    };
}

async function applyPlan(tx: Prisma.TransactionClient, plan: SyncPlan, syncedAt: Date): Promise<void> {
    for (const change of plan.renamed) {
        await tx.company.update({
            where: {
                id: change.id,
            },
            data: {
                tradeName: change.to,
            },
        });
    }

    for (const change of plan.kvkChanged) {
        await tx.company.update({
            where: {
                id: change.id,
            },
            data: {
                registrationNumber: change.to,
            },
        });
    }

    for (const ids of chunk(plan.seen)) {
        await tx.company.updateMany({
            where: {
                id: {
                    in: ids,
                },
            },
            data: {
                isActive: true,
                lastSeenAt: syncedAt,
            },
        });
    }

    for (const ids of chunk(plan.deactivated)) {
        await tx.company.updateMany({
            where: {
                id: {
                    in: ids,
                },
            },
            data: {
                isActive: false,
            },
        });
    }

    for (const entries of chunk(plan.created)) {
        // No industry: guess-industry picks up companies without one.
        await tx.company.createMany({
            data: entries.map((entry) => ({
                tradeName: entry.tradeName,
                registrationNumber: entry.registrationNumber,
                isActive: true,
                lastSeenAt: syncedAt,
            })),
        });
    }
}

function chunk<T>(items: T[]): T[][] {
    const chunks: T[][] = [];

    for (let index = 0; index < items.length; index += CHUNK_SIZE) {
        chunks.push(items.slice(index, index + CHUNK_SIZE));
    }

    return chunks;
}

function printDetails(plan: SyncPlan, companyById: Map<number, ExistingCompany>): void {
    console.log(`\nRenamed (${plan.renamed.length}):`);

    for (const change of plan.renamed) {
        console.log(`  ${change.from} -> ${change.to}`);
    }

    console.log(`\nKvK changed (${plan.kvkChanged.length}):`);

    for (const change of plan.kvkChanged) {
        const name = companyById.get(change.id)?.tradeName ?? `#${change.id}`;

        console.log(`  ${name}: ${JSON.stringify(change.from)} -> ${JSON.stringify(change.to)}`);
    }

    console.log(`\nDeactivated (${plan.deactivated.length}):`);

    for (const id of plan.deactivated) {
        const company = companyById.get(id);

        console.log(`  ${company?.tradeName ?? `#${id}`} (KvK ${JSON.stringify(company?.registrationNumber ?? "")})`);
    }

    console.log("");
}
