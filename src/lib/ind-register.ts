import { JSDOM } from "jsdom";

export const IND_REGISTER_URL = "https://ind.nl/en/public-register-recognised-sponsors/public-register-work";

const ORGANISATION_HEADER = "organisation";
const KVK_HEADER_PREFIX = "kvk";

/** One row of the IND register. A missing KvK is an empty string. */
export interface RegisterEntry {
    tradeName: string;
    registrationNumber: string;
}

/** The fields of a stored company that the sync needs to plan. */
export interface ExistingCompany {
    id: number;
    tradeName: string;
    registrationNumber: string;
    isActive: boolean;
}

export interface FieldChange {
    id: number;
    from: string;
    to: string;
}

export interface SyncPlan {
    /** Every matched company id (each exactly once); these become active and get `lastSeenAt`. */
    seen: number[];
    /** Active companies matched on name + KvK. */
    unchanged: number[];
    renamed: FieldChange[];
    kvkChanged: FieldChange[];
    /** Inactive companies that were matched (in any pass). */
    reactivated: number[];
    /** Active companies that are no longer in the register. */
    deactivated: number[];
    /** Register entries without a matching company, in register order. */
    created: RegisterEntry[];
}

export class RegisterError extends Error {
    constructor(message: string, options?: ErrorOptions) {
        super(message, options);
        this.name = "RegisterError";
    }
}

function clean(text: string | null | undefined): string {
    // String.prototype.trim also strips non-breaking spaces (U+00A0).
    return (text ?? "").trim();
}

function normaliseHeader(text: string | null | undefined): string {
    return clean(text).replace(/\s+/g, " ").toLowerCase();
}

function isRegisterTable(table: HTMLTableElement): boolean {
    const headerRow = table.tHead?.rows[0] ?? table.rows[0];

    if (!headerRow) {
        return false;
    }

    const headers = Array.from(headerRow.cells).map((cell) => normaliseHeader(cell.textContent));

    return headers[0] === ORGANISATION_HEADER && (headers[1] ?? "").startsWith(KVK_HEADER_PREFIX);
}

/**
 * Extracts the register rows from the IND page. The table is located by its
 * header texts. Throws a RegisterError when the table or its rows are missing.
 */
export function parseRegister(html: string): RegisterEntry[] {
    const { document } = new JSDOM(html).window;
    const table = Array.from(document.querySelectorAll("table")).find(isRegisterTable);

    if (!table) {
        throw new RegisterError("Could not find the IND register table (headers \"Organisation\" / \"KVK ...\").");
    }

    const rows = table.tHead
        ? Array.from(table.tBodies).flatMap((body) => Array.from(body.rows))
        : Array.from(table.rows).slice(1);
    const entries: RegisterEntry[] = [];

    for (const row of rows) {
        const tradeName = clean(row.querySelector("th")?.textContent);

        if (tradeName === "") {
            continue;
        }

        entries.push({
            tradeName,
            registrationNumber: clean(row.querySelector("td")?.textContent),
        });
    }

    if (entries.length === 0) {
        throw new RegisterError("The IND register table has no rows.");
    }

    return entries;
}

function entryKey(tradeName: string, registrationNumber: string): string {
    return JSON.stringify([tradeName, registrationNumber]);
}

/** Drops exact duplicates (same name and KvK), keeping the first occurrence. */
export function dedupeRegister(entries: RegisterEntry[]): RegisterEntry[] {
    const seen = new Set<string>();

    return entries.filter((entry) => {
        const key = entryKey(entry.tradeName, entry.registrationNumber);

        if (seen.has(key)) {
            return false;
        }

        seen.add(key);

        return true;
    });
}

/** Refuses a register that is empty or smaller than half of the currently active companies. */
export function assertRegisterPlausible(registerCount: number, activeCount: number): void {
    if (registerCount === 0) {
        throw new RegisterError("Register looks implausible: 0 rows.");
    }

    if (registerCount < activeCount * 0.5) {
        throw new RegisterError(
            `Register looks implausible: ${registerCount} rows is less than 50% of ${activeCount} active companies.`,
        );
    }
}

/**
 * Refuses a sync that would deactivate more than `maxShare` of the active
 * companies (e.g. 0.2 for 20%). Never throws when there are no active companies.
 */
export function assertDeactivationWithinLimit(deactivatedCount: number, activeCount: number, maxShare: number): void {
    if (activeCount > 0 && deactivatedCount > maxShare * activeCount) {
        throw new RegisterError(
            `Sync would deactivate ${deactivatedCount} of ${activeCount} active companies, more than the ${Math.round(maxShare * 100)}% limit.`,
        );
    }
}

type Pass = "exact" | "kvk" | "name";

function addToGroup(groups: Map<string, ExistingCompany[]>, key: string, company: ExistingCompany): void {
    const group = groups.get(key);

    if (group) {
        group.push(company);
    } else {
        groups.set(key, [company]);
    }
}

/**
 * Matches the register against the stored companies in three whole-register
 * passes (name + KvK, then KvK only, then name only). Each pass only looks at
 * entries and companies not matched yet, and only matches when there is
 * exactly one candidate. Pure: does not mutate its inputs.
 */
export function planSync(register: RegisterEntry[], existing: ExistingCompany[]): SyncPlan {
    const plan: SyncPlan = {
        seen: [],
        unchanged: [],
        renamed: [],
        kvkChanged: [],
        reactivated: [],
        deactivated: [],
        created: [],
    };
    const matchedCompanies = new Set<number>();
    const matchedEntries = new Set<number>();
    const byExact = new Map<string, ExistingCompany[]>();
    const byKvk = new Map<string, ExistingCompany[]>();
    const byName = new Map<string, ExistingCompany[]>();

    for (const company of existing) {
        addToGroup(byExact, entryKey(company.tradeName, company.registrationNumber), company);
        addToGroup(byName, company.tradeName, company);

        // A blank KvK is not an identity.
        if (company.registrationNumber !== "") {
            addToGroup(byKvk, company.registrationNumber, company);
        }
    }

    const candidatesFor = (pass: Pass, entry: RegisterEntry): ExistingCompany[] => {
        switch (pass) {
        case "exact":
            return byExact.get(entryKey(entry.tradeName, entry.registrationNumber)) ?? [];
        case "kvk":
            return entry.registrationNumber === "" ? [] : byKvk.get(entry.registrationNumber) ?? [];
        case "name":
            return byName.get(entry.tradeName) ?? [];
        }
    };

    for (const pass of ["exact", "kvk", "name"] as const) {
        register.forEach((entry, index) => {
            if (matchedEntries.has(index)) {
                return;
            }

            const candidates = candidatesFor(pass, entry).filter((c) => !matchedCompanies.has(c.id));

            // No candidate, or more than one: don't guess, leave it for the next pass.
            if (candidates.length !== 1) {
                return;
            }

            const [company] = candidates;

            matchedEntries.add(index);
            matchedCompanies.add(company.id);
            plan.seen.push(company.id);

            if (!company.isActive) {
                plan.reactivated.push(company.id);
            }

            if (pass === "exact") {
                if (company.isActive) {
                    plan.unchanged.push(company.id);
                }
            } else if (pass === "kvk") {
                plan.renamed.push({
                    id: company.id,
                    from: company.tradeName,
                    to: entry.tradeName,
                });
            } else {
                plan.kvkChanged.push({
                    id: company.id,
                    from: company.registrationNumber,
                    to: entry.registrationNumber,
                });
            }
        });
    }

    register.forEach((entry, index) => {
        if (!matchedEntries.has(index)) {
            plan.created.push({
                tradeName: entry.tradeName,
                registrationNumber: entry.registrationNumber,
            });
        }
    });

    for (const company of existing) {
        if (company.isActive && !matchedCompanies.has(company.id)) {
            plan.deactivated.push(company.id);
        }
    }

    return plan;
}
