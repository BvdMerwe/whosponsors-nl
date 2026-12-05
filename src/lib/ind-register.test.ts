import {
    describe, expect, test,
} from "vitest";
import type {
    ExistingCompany, RegisterEntry, SyncPlan,
} from "@/lib/ind-register";
import {
    assertDeactivationWithinLimit,
    assertRegisterPlausible,
    dedupeRegister,
    parseRegister,
    planSync,
    RegisterError,
} from "@/lib/ind-register";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const ORG_HEADER = "Organisation";
const KVK_HEADER = "KVK (Chamber of Commerce) number";

function tableHtml(
    rows: string[],
    headers: [string, string] = [ORG_HEADER, KVK_HEADER],
): string {
    return [
        "<table>",
        "<thead><tr>",
        `<th scope="col">${headers[0]}</th>`,
        `<th scope="col">${headers[1]}</th>`,
        "</tr></thead>",
        `<tbody>${rows.join("\n")}</tbody>`,
        "</table>",
    ].join("\n");
}

function row(name: string, kvk: string): string {
    return `<tr><th scope="row">${name}</th><td>${kvk}</td></tr>`;
}

function entry(tradeName: string, registrationNumber: string): RegisterEntry {
    return {
        tradeName,
        registrationNumber,
    };
}

function company(
    id: number,
    tradeName: string,
    registrationNumber: string,
    isActive = true,
): ExistingCompany {
    return {
        id,
        tradeName,
        registrationNumber,
        isActive,
    };
}

function sorted(ids: number[]): number[] {
    return [...ids].sort((a, b) => a - b);
}

/**
 * Applies a plan to an in-memory "database" the way the sync script is
 * supposed to: update names/KvKs, mark seen active, deactivate, insert created.
 */
function applyPlan(existing: ExistingCompany[], plan: SyncPlan): ExistingCompany[] {
    const next = existing.map((c) => ({
        ...c,
    }));
    const byId = new Map(next.map((c) => [c.id, c]));
    const get = (id: number): ExistingCompany => {
        const found = byId.get(id);

        if (!found) {
            throw new Error(`plan references unknown id ${id}`);
        }

        return found;
    };

    for (const change of plan.renamed) {
        get(change.id).tradeName = change.to;
    }

    for (const change of plan.kvkChanged) {
        get(change.id).registrationNumber = change.to;
    }

    for (const id of plan.seen) {
        get(id).isActive = true;
    }

    for (const id of plan.deactivated) {
        get(id).isActive = false;
    }

    let nextId = Math.max(0, ...existing.map((c) => c.id)) + 1;

    for (const created of plan.created) {
        next.push({
            id: nextId++,
            tradeName: created.tradeName,
            registrationNumber: created.registrationNumber,
            isActive: true,
        });
    }

    return next;
}

// ---------------------------------------------------------------------------
// parseRegister
// ---------------------------------------------------------------------------

describe("parseRegister", () => {
    test("parses name from the row <th> and KvK from the first <td>", () => {
        const html = tableHtml([
            row("&quot;Aa-Dee&quot; Machinefabriek B.V.", "16051874"),
            row("Acme B.V.", "12345678"),
        ]);

        expect(parseRegister(html)).toEqual([
            entry("\"Aa-Dee\" Machinefabriek B.V.", "16051874"),
            entry("Acme B.V.", "12345678"),
        ]);
    });

    test("does not treat header cells as data rows", () => {
        const result = parseRegister(tableHtml([row("Acme B.V.", "12345678")]));

        expect(result).toHaveLength(1);
        expect(result.map((e) => e.tradeName)).not.toContain(ORG_HEADER);
    });

    test("finds the table by header text regardless of wrapper divs and CSS classes", () => {
        const html = `
            <html><body>
              <div class="xk93 layout--v7"><section class="a-b-c">
                <div id="random-1" class="wrapper__inner">
                  ${tableHtml([row("Acme B.V.", "12345678")])}
                </div>
              </section></div>
            </body></html>`;

        expect(parseRegister(html)).toEqual([entry("Acme B.V.", "12345678")]);
    });

    test("ignores other tables with different headers, before and after the register", () => {
        const before = tableHtml(
            [row("Not a sponsor", "99999999")],
            ["Menu", "Link"],
        );
        const after = tableHtml(
            [row("Also not a sponsor", "88888888")],
            ["Footer", "Other"],
        );
        const html = `<div>${before}</div><div class="x">${tableHtml([row("Acme B.V.", "12345678")])}</div>${after}`;

        expect(parseRegister(html)).toEqual([entry("Acme B.V.", "12345678")]);
    });

    test("tolerates whitespace around header texts", () => {
        const html = tableHtml(
            [row("Acme B.V.", "12345678")],
            [`\n   ${ORG_HEADER}  \n`, `  ${KVK_HEADER}\n `],
        );

        expect(parseRegister(html)).toEqual([entry("Acme B.V.", "12345678")]);
    });

    test("turns an &nbsp;-only KvK cell into an empty string", () => {
        const html = tableHtml([
            row("No Kvk Org", "&nbsp;"),
            row("Has Kvk Org", "12345678"),
        ]);

        expect(parseRegister(html)).toEqual([
            entry("No Kvk Org", ""),
            entry("Has Kvk Org", "12345678"),
        ]);
    });

    test("turns a literal non-breaking-space or empty KvK cell into an empty string", () => {
        const html = tableHtml([
            row("Literal Nbsp", "\u00a0"),
            row("Empty Cell", ""),
            row("Spaces Only", "   \n "),
        ]);

        expect(parseRegister(html)).toEqual([
            entry("Literal Nbsp", ""),
            entry("Empty Cell", ""),
            entry("Spaces Only", ""),
        ]);
    });

    test("trims whitespace and non-breaking spaces around names and KvKs", () => {
        const html = tableHtml([
            row("  &nbsp;Acme B.V.&nbsp;\n ", " \u00a012345678&nbsp; "),
        ]);

        expect(parseRegister(html)).toEqual([entry("Acme B.V.", "12345678")]);
    });

    test("preserves register order", () => {
        const html = tableHtml([
            row("Zeta", "3"),
            row("Alpha", "1"),
            row("Mid", "2"),
        ]);

        expect(parseRegister(html).map((e) => e.tradeName)).toEqual(["Zeta", "Alpha", "Mid"]);
    });

    test("keeps exact duplicate rows (de-duplication is a separate step)", () => {
        const html = tableHtml([
            row("Dup B.V.", "11111111"),
            row("Other B.V.", "22222222"),
            row("Dup B.V.", "11111111"),
        ]);

        expect(parseRegister(html)).toEqual([
            entry("Dup B.V.", "11111111"),
            entry("Other B.V.", "22222222"),
            entry("Dup B.V.", "11111111"),
        ]);
    });

    test("keeps rows with the same name but different KvKs and shared KvKs", () => {
        const html = tableHtml([
            row("Same Name", "11111111"),
            row("Same Name", "22222222"),
            row("Name One", "33333333"),
            row("Name Two", "33333333"),
        ]);

        expect(parseRegister(html)).toHaveLength(4);
    });

    test("decodes HTML entities in names", () => {
        const html = tableHtml([
            row("&quot;Aa-Dee&quot; Machinefabriek B.V.", "16051874"),
            row("Smith &amp; Sons B.V.", "22222222"),
        ]);

        expect(parseRegister(html).map((e) => e.tradeName)).toEqual([
            "\"Aa-Dee\" Machinefabriek B.V.",
            "Smith & Sons B.V.",
        ]);
    });

    test("throws RegisterError when the page has no table at all", () => {
        expect(() => parseRegister("<html><body><p>Hello</p></body></html>")).toThrow(RegisterError);
    });

    test("throws RegisterError for an empty string", () => {
        expect(() => parseRegister("")).toThrow(RegisterError);
    });

    test("throws RegisterError when the organisation header is renamed", () => {
        const html = tableHtml(
            [row("Acme B.V.", "12345678")],
            ["Company", KVK_HEADER],
        );

        expect(() => parseRegister(html)).toThrow(RegisterError);
    });

    test("throws RegisterError when the KvK header is renamed", () => {
        const html = tableHtml(
            [row("Acme B.V.", "12345678")],
            [ORG_HEADER, "Registration number"],
        );

        expect(() => parseRegister(html)).toThrow(RegisterError);
    });

    test.each([
        ["KVK number"],
        ["KvK-nummer"],
        ["kvk (Chamber of Commerce) number"],
        ["  KVK (Chamber of Commerce) number  "],
        ["KVK"],
    ])("accepts the KvK header %j (starts with KVK, case-insensitive, trimmed)", (kvkHeader) => {
        const html = tableHtml(
            [row("Acme B.V.", "12345678")],
            [ORG_HEADER, kvkHeader],
        );

        expect(parseRegister(html)).toEqual([entry("Acme B.V.", "12345678")]);
    });

    test.each([
        ["ORGANISATION"],
        ["organisation"],
        ["  Organisation \n"],
    ])("accepts the organisation header %j (case-insensitive, trimmed)", (orgHeader) => {
        const html = tableHtml(
            [row("Acme B.V.", "12345678")],
            [orgHeader, KVK_HEADER],
        );

        expect(parseRegister(html)).toEqual([entry("Acme B.V.", "12345678")]);
    });

    test.each([
        ["Chamber of Commerce number"],
        ["Number KVK"],
        ["Registration number"],
        [""],
    ])("rejects the KvK header %j (does not start with KVK)", (kvkHeader) => {
        const html = tableHtml(
            [row("Acme B.V.", "12345678")],
            [ORG_HEADER, kvkHeader],
        );

        expect(() => parseRegister(html)).toThrow(RegisterError);
    });

    test.each([
        ["Organization"],
        ["Company"],
        ["Organisations"],
        ["Organisation name"],
    ])("rejects the organisation header %j (must equal Organisation)", (orgHeader) => {
        const html = tableHtml(
            [row("Acme B.V.", "12345678")],
            [orgHeader, KVK_HEADER],
        );

        expect(() => parseRegister(html)).toThrow(RegisterError);
    });

    test("finds a loosely-headed register table among other tables", () => {
        const other = tableHtml(
            [row("Not a sponsor", "99999999")],
            ["Organization", "KVK number"],
        );
        const html = `<div>${other}</div><div>${tableHtml([row("Acme B.V.", "12345678")], ["ORGANISATION", "KvK-nummer"])}</div>`;

        expect(parseRegister(html)).toEqual([entry("Acme B.V.", "12345678")]);
    });

    test("throws RegisterError when the table has a header but no body rows", () => {
        expect(() => parseRegister(tableHtml([]))).toThrow(RegisterError);
    });

    test("RegisterError is a real Error with a message", () => {
        let caught: unknown;

        try {
            parseRegister("<p>nothing</p>");
        } catch (error) {
            caught = error;
        }

        expect(caught).toBeInstanceOf(RegisterError);
        expect(caught).toBeInstanceOf(Error);
        expect((caught as Error).message.length).toBeGreaterThan(0);
    });
});

// ---------------------------------------------------------------------------
// dedupeRegister
// ---------------------------------------------------------------------------

describe("dedupeRegister", () => {
    test("removes exact duplicates keeping the first occurrence, preserving order", () => {
        const input = [
            entry("B", "2"),
            entry("A", "1"),
            entry("B", "2"),
            entry("C", "3"),
            entry("A", "1"),
        ];

        expect(dedupeRegister(input)).toEqual([
            entry("B", "2"),
            entry("A", "1"),
            entry("C", "3"),
        ]);
    });

    test("keeps same name with different KvK", () => {
        const input = [entry("Same", "1"), entry("Same", "2")];

        expect(dedupeRegister(input)).toEqual(input);
    });

    test("keeps different names with the same KvK", () => {
        const input = [entry("One", "1"), entry("Two", "1")];

        expect(dedupeRegister(input)).toEqual(input);
    });

    test("treats blank KvK as a value: same name with blank KvK is a duplicate", () => {
        const input = [entry("Blank", ""), entry("Blank", ""), entry("Blank", "1")];

        expect(dedupeRegister(input)).toEqual([entry("Blank", ""), entry("Blank", "1")]);
    });

    test("does not confuse name/KvK boundaries", () => {
        const input = [entry("a1", "2"), entry("a", "12")];

        expect(dedupeRegister(input)).toHaveLength(2);
    });

    test("returns an empty array for empty input", () => {
        expect(dedupeRegister([])).toEqual([]);
    });

    test("does not mutate its input", () => {
        const input = [entry("A", "1"), entry("A", "1")];
        const copy = structuredClone(input);

        dedupeRegister(input);

        expect(input).toEqual(copy);
    });
});

// ---------------------------------------------------------------------------
// assertRegisterPlausible
// ---------------------------------------------------------------------------

describe("assertRegisterPlausible", () => {
    test("throws RegisterError when the register is empty", () => {
        expect(() => assertRegisterPlausible(0, 100)).toThrow(RegisterError);
    });

    test("throws RegisterError when the register is empty even with no active companies", () => {
        expect(() => assertRegisterPlausible(0, 0)).toThrow(RegisterError);
    });

    test("throws RegisterError when the register is below 50% of active companies", () => {
        expect(() => assertRegisterPlausible(49, 100)).toThrow(RegisterError);
    });

    test("passes at exactly 50%", () => {
        expect(() => assertRegisterPlausible(50, 100)).not.toThrow();
    });

    test("passes above 50%", () => {
        expect(() => assertRegisterPlausible(51, 100)).not.toThrow();
    });

    test("passes when the register has grown", () => {
        expect(() => assertRegisterPlausible(500, 100)).not.toThrow();
    });

    test("passes on first run (no active companies, non-empty register)", () => {
        expect(() => assertRegisterPlausible(1, 0)).not.toThrow();
    });

    test("handles odd counts: 3 of 7 fails, 4 of 7 passes (3.5 threshold)", () => {
        expect(() => assertRegisterPlausible(3, 7)).toThrow(RegisterError);
        expect(() => assertRegisterPlausible(4, 7)).not.toThrow();
    });

    test("returns undefined when plausible", () => {
        expect(assertRegisterPlausible(100, 100)).toBeUndefined();
    });
});

// ---------------------------------------------------------------------------
// assertDeactivationWithinLimit
// ---------------------------------------------------------------------------

describe("assertDeactivationWithinLimit", () => {
    test("passes with zero deactivations", () => {
        expect(() => assertDeactivationWithinLimit(0, 100, 0.2)).not.toThrow();
    });

    test("passes below the limit", () => {
        expect(() => assertDeactivationWithinLimit(10, 100, 0.2)).not.toThrow();
    });

    test("passes exactly at the limit (20/100 at 0.2)", () => {
        expect(() => assertDeactivationWithinLimit(20, 100, 0.2)).not.toThrow();
    });

    test("throws RegisterError just above the limit (21/100 at 0.2)", () => {
        expect(() => assertDeactivationWithinLimit(21, 100, 0.2)).toThrow(RegisterError);
    });

    test("throws when everything would be deactivated", () => {
        expect(() => assertDeactivationWithinLimit(100, 100, 0.2)).toThrow(RegisterError);
    });

    test("handles non-integer boundaries: 2/11 passes, 3/11 throws at 0.2", () => {
        expect(() => assertDeactivationWithinLimit(2, 11, 0.2)).not.toThrow();
        expect(() => assertDeactivationWithinLimit(3, 11, 0.2)).toThrow(RegisterError);
    });

    test("respects a different maxShare", () => {
        expect(() => assertDeactivationWithinLimit(50, 100, 0.5)).not.toThrow();
        expect(() => assertDeactivationWithinLimit(51, 100, 0.5)).toThrow(RegisterError);
        expect(() => assertDeactivationWithinLimit(5, 100, 0.05)).not.toThrow();
        expect(() => assertDeactivationWithinLimit(6, 100, 0.05)).toThrow(RegisterError);
    });

    test("never throws when there are no active companies", () => {
        expect(() => assertDeactivationWithinLimit(0, 0, 0.2)).not.toThrow();
        expect(() => assertDeactivationWithinLimit(5, 0, 0.2)).not.toThrow();
    });

    test("returns undefined when within the limit", () => {
        expect(assertDeactivationWithinLimit(1, 100, 0.2)).toBeUndefined();
    });

    test("the thrown RegisterError has a non-empty message containing the deactivated count", () => {
        let caught: unknown;

        try {
            assertDeactivationWithinLimit(37, 100, 0.2);
        } catch (error) {
            caught = error;
        }

        expect(caught).toBeInstanceOf(RegisterError);
        const { message } = caught as RegisterError;

        expect(message.length).toBeGreaterThan(0);
        expect(message).toContain("37");
    });
});

// ---------------------------------------------------------------------------
// planSync
// ---------------------------------------------------------------------------

describe("planSync", () => {
    describe("pass 1: exact match", () => {
        test("active company with identical name and KvK is unchanged", () => {
            const plan = planSync(
                [entry("Acme B.V.", "12345678")],
                [company(1, "Acme B.V.", "12345678")],
            );

            expect(plan).toEqual({
                seen: [1],
                unchanged: [1],
                renamed: [],
                kvkChanged: [],
                reactivated: [],
                deactivated: [],
                created: [],
            });
        });

        test("exact match with blank KvK on both sides is unchanged", () => {
            const plan = planSync(
                [entry("Blank Org", "")],
                [company(1, "Blank Org", "")],
            );

            expect(plan.unchanged).toEqual([1]);
            expect(plan.seen).toEqual([1]);
            expect(plan.created).toEqual([]);
            expect(plan.kvkChanged).toEqual([]);
        });

        test("name matching is exact (case and whitespace sensitive)", () => {
            const plan = planSync(
                [entry("ACME B.V.", "")],
                [company(1, "Acme B.V.", "")],
            );

            expect(plan.unchanged).toEqual([]);
            expect(plan.created).toEqual([entry("ACME B.V.", "")]);
            expect(plan.deactivated).toEqual([1]);
        });

        test("inactive exact match is reactivated and NOT unchanged", () => {
            const plan = planSync(
                [entry("Acme B.V.", "12345678")],
                [company(1, "Acme B.V.", "12345678", false)],
            );

            expect(plan.seen).toEqual([1]);
            expect(plan.reactivated).toEqual([1]);
            expect(plan.unchanged).toEqual([]);
            expect(plan.renamed).toEqual([]);
            expect(plan.kvkChanged).toEqual([]);
            expect(plan.created).toEqual([]);
            expect(plan.deactivated).toEqual([]);
        });

        test("pass 1 wins over pass 2 regardless of register order (CPB / Ministerie)", () => {
            const existing = [
                company(1, "Ministerie van Economische Zaken", "52813150"),
            ];
            const register = [
                entry("Centraal Planbureau", "52813150"),
                entry("Ministerie van Economische Zaken", "52813150"),
            ];

            const plan = planSync(register, existing);

            expect(plan.unchanged).toEqual([1]);
            expect(plan.seen).toEqual([1]);
            expect(plan.renamed).toEqual([]);
            expect(plan.created).toEqual([entry("Centraal Planbureau", "52813150")]);
            expect(plan.deactivated).toEqual([]);
        });

        test("pass 1 wins over pass 2 in the opposite order too", () => {
            const plan = planSync(
                [
                    entry("Ministerie van Economische Zaken", "52813150"),
                    entry("Centraal Planbureau", "52813150"),
                ],
                [company(1, "Ministerie van Economische Zaken", "52813150")],
            );

            expect(plan.unchanged).toEqual([1]);
            expect(plan.renamed).toEqual([]);
            expect(plan.created).toEqual([entry("Centraal Planbureau", "52813150")]);
        });

        test("pass 1 wins over pass 3: exact entry is not stolen by an earlier same-name entry", () => {
            const plan = planSync(
                [
                    entry("Same Name", "22222222"),
                    entry("Same Name", "11111111"),
                ],
                [company(1, "Same Name", "11111111")],
            );

            expect(plan.unchanged).toEqual([1]);
            expect(plan.kvkChanged).toEqual([]);
            expect(plan.created).toEqual([entry("Same Name", "22222222")]);
        });
    });

    describe("pass 2: same KvK, different name (renamed)", () => {
        test("renames when exactly one unmatched company has the KvK", () => {
            const plan = planSync(
                [entry("New Name B.V.", "12345678")],
                [company(1, "Old Name B.V.", "12345678")],
            );

            expect(plan.renamed).toEqual([
                {
                    id: 1,
                    from: "Old Name B.V.",
                    to: "New Name B.V.",
                },
            ]);
            expect(plan.seen).toEqual([1]);
            expect(plan.unchanged).toEqual([]);
            expect(plan.kvkChanged).toEqual([]);
            expect(plan.created).toEqual([]);
            expect(plan.deactivated).toEqual([]);
            expect(plan.reactivated).toEqual([]);
        });

        test("fixes doubled-quote legacy names", () => {
            const plan = planSync(
                [entry("\"Aa-Dee\" Machinefabriek B.V.", "16051874")],
                [company(7, "\"\"Aa-Dee\"\" Machinefabriek B.V.", "16051874")],
            );

            expect(plan.renamed).toEqual([
                {
                    id: 7,
                    from: "\"\"Aa-Dee\"\" Machinefabriek B.V.",
                    to: "\"Aa-Dee\" Machinefabriek B.V.",
                },
            ]);
            expect(plan.created).toEqual([]);
            expect(plan.deactivated).toEqual([]);
        });

        test("renamed inactive company is also reactivated", () => {
            const plan = planSync(
                [entry("New Name", "12345678")],
                [company(1, "Old Name", "12345678", false)],
            );

            expect(plan.renamed).toHaveLength(1);
            expect(plan.reactivated).toEqual([1]);
            expect(plan.seen).toEqual([1]);
        });

        test("blank KvK is never an identity: no pass-2 match, entry is created", () => {
            const plan = planSync(
                [entry("Brand New Org", "")],
                [company(1, "Some Other Org", "")],
            );

            expect(plan.renamed).toEqual([]);
            expect(plan.seen).toEqual([]);
            expect(plan.created).toEqual([entry("Brand New Org", "")]);
            expect(plan.deactivated).toEqual([1]);
        });

        test("shared KvK by two different names: both existing, both exact", () => {
            const plan = planSync(
                [entry("Name One", "33333333"), entry("Name Two", "33333333")],
                [company(1, "Name One", "33333333"), company(2, "Name Two", "33333333")],
            );

            expect(sorted(plan.unchanged)).toEqual([1, 2]);
            expect(plan.renamed).toEqual([]);
            expect(plan.created).toEqual([]);
        });

        test("shared KvK, only one name in DB: the other entry is created, not a rename", () => {
            const plan = planSync(
                [entry("Name One", "33333333"), entry("Name Two", "33333333")],
                [company(1, "Name One", "33333333")],
            );

            expect(plan.unchanged).toEqual([1]);
            expect(plan.renamed).toEqual([]);
            expect(plan.created).toEqual([entry("Name Two", "33333333")]);
        });

        test("two new register names on one KvK vs one old company: one company is renamed once, the other entry is created", () => {
            const plan = planSync(
                [entry("New A", "44444444"), entry("New B", "44444444")],
                [company(1, "Old", "44444444")],
            );

            expect(plan.renamed).toHaveLength(1);
            expect(plan.renamed[0].id).toBe(1);
            expect(plan.created).toHaveLength(1);
            expect(plan.seen).toEqual([1]);
            const renamedTo = plan.renamed[0].to;
            const createdName = plan.created[0].tradeName;

            expect([renamedTo, createdName].sort()).toEqual(["New A", "New B"]);
        });

        test("ambiguity: two unmatched companies share the KvK -> no guess in pass 2, entry created", () => {
            const plan = planSync(
                [entry("Brand New", "55555555")],
                [
                    company(1, "Old One", "55555555"),
                    company(2, "Old Two", "55555555"),
                ],
            );

            expect(plan.renamed).toEqual([]);
            expect(plan.seen).toEqual([]);
            expect(plan.created).toEqual([entry("Brand New", "55555555")]);
            expect(sorted(plan.deactivated)).toEqual([1, 2]);
        });

        test("ambiguous KvK falls through to pass 3 and matches by name", () => {
            // Two unmatched existing share KvK 5555; the register entry's name matches
            // exactly one of them (with a different KvK in DB), so pass 3 applies.
            const plan = planSync(
                [entry("Target Name", "55555555")],
                [
                    company(1, "Target Name", "11111111"),
                    company(2, "Other", "55555555"),
                    company(3, "Another", "55555555"),
                ],
            );

            expect(plan.renamed).toEqual([]);
            expect(plan.kvkChanged).toEqual([
                {
                    id: 1,
                    from: "11111111",
                    to: "55555555",
                },
            ]);
            expect(plan.created).toEqual([]);
            expect(sorted(plan.deactivated)).toEqual([2, 3]);
        });

        test("candidates already matched in pass 1 are not counted as pass-2 candidates", () => {
            // id 1 is exact-matched; id 2 is the only remaining company with the KvK,
            // so it is an unambiguous rename.
            const plan = planSync(
                [entry("Keep", "66666666"), entry("Renamed Target", "66666666")],
                [company(1, "Keep", "66666666"), company(2, "Old Name", "66666666")],
            );

            expect(plan.unchanged).toEqual([1]);
            expect(plan.renamed).toEqual([
                {
                    id: 2,
                    from: "Old Name",
                    to: "Renamed Target",
                },
            ]);
            expect(plan.created).toEqual([]);
        });
    });

    describe("pass 3: same name, different KvK (kvkChanged)", () => {
        test("updates the KvK when exactly one unmatched company has the name", () => {
            const plan = planSync(
                [entry("Acme B.V.", "99999999")],
                [company(1, "Acme B.V.", "11111111")],
            );

            expect(plan.kvkChanged).toEqual([
                {
                    id: 1,
                    from: "11111111",
                    to: "99999999",
                },
            ]);
            expect(plan.seen).toEqual([1]);
            expect(plan.unchanged).toEqual([]);
            expect(plan.renamed).toEqual([]);
            expect(plan.created).toEqual([]);
            expect(plan.deactivated).toEqual([]);
        });

        test("legacy placeholder KvK is replaced by the blank KvK", () => {
            const plan = planSync(
                [entry("Autoriteit Consument en Markt", "")],
                [company(1, "Autoriteit Consument en Markt", "LEGACY_916")],
            );

            expect(plan.kvkChanged).toEqual([
                {
                    id: 1,
                    from: "LEGACY_916",
                    to: "",
                },
            ]);
            expect(plan.renamed).toEqual([]);
            expect(plan.created).toEqual([]);
            expect(plan.unchanged).toEqual([]);
        });

        test("blank-KvK entry matches by name when existing has a real KvK", () => {
            const plan = planSync(
                [entry("Org", "")],
                [company(1, "Org", "12345678")],
            );

            expect(plan.kvkChanged).toEqual([
                {
                    id: 1,
                    from: "12345678",
                    to: "",
                },
            ]);
        });

        test("blank-KvK entry does not match a different-name company with blank KvK", () => {
            const plan = planSync(
                [entry("Org A", ""), entry("Org B", "")],
                [company(1, "Org A", ""), company(2, "Org C", "")],
            );

            expect(plan.unchanged).toEqual([1]);
            expect(plan.renamed).toEqual([]);
            expect(plan.created).toEqual([entry("Org B", "")]);
            expect(plan.deactivated).toEqual([2]);
        });

        test("same name, different KvKs in register; only one exists in DB: exact match kept, other created", () => {
            const plan = planSync(
                [entry("Twin", "11111111"), entry("Twin", "22222222")],
                [company(1, "Twin", "22222222")],
            );

            expect(plan.unchanged).toEqual([1]);
            expect(plan.kvkChanged).toEqual([]);
            expect(plan.created).toEqual([entry("Twin", "11111111")]);
            expect(plan.seen).toEqual([1]);
        });

        test("same name, different KvKs in register; both exist in DB: both unchanged", () => {
            const plan = planSync(
                [entry("Twin", "11111111"), entry("Twin", "22222222")],
                [company(1, "Twin", "11111111"), company(2, "Twin", "22222222")],
            );

            expect(sorted(plan.unchanged)).toEqual([1, 2]);
            expect(plan.kvkChanged).toEqual([]);
            expect(plan.created).toEqual([]);
        });

        test("same name, different KvKs in register; DB has one with a third KvK: one kvkChanged, other created", () => {
            const plan = planSync(
                [entry("Twin", "11111111"), entry("Twin", "22222222")],
                [company(1, "Twin", "33333333")],
            );

            expect(plan.kvkChanged).toHaveLength(1);
            expect(plan.kvkChanged[0].id).toBe(1);
            expect(plan.created).toHaveLength(1);
            expect(plan.seen).toEqual([1]);
            expect([plan.kvkChanged[0].to, plan.created[0].registrationNumber].sort()).toEqual([
                "11111111",
                "22222222",
            ]);
        });

        test("ambiguity: two unmatched companies share the name -> no guess, entry created", () => {
            const plan = planSync(
                [entry("Dup Name", "99999999")],
                [
                    company(1, "Dup Name", "11111111"),
                    company(2, "Dup Name", "22222222"),
                ],
            );

            expect(plan.kvkChanged).toEqual([]);
            expect(plan.seen).toEqual([]);
            expect(plan.created).toEqual([entry("Dup Name", "99999999")]);
            expect(sorted(plan.deactivated)).toEqual([1, 2]);
        });

        test("an entry that failed pass-2 ambiguity and pass-3 ambiguity is created", () => {
            const plan = planSync(
                [entry("Dup Name", "55555555")],
                [
                    company(1, "Dup Name", "11111111"),
                    company(2, "Dup Name", "22222222"),
                    company(3, "X", "55555555"),
                    company(4, "Y", "55555555"),
                ],
            );

            expect(plan.created).toEqual([entry("Dup Name", "55555555")]);
            expect(plan.seen).toEqual([]);
            expect(sorted(plan.deactivated)).toEqual([1, 2, 3, 4]);
        });

        test("kvkChanged inactive company is also reactivated", () => {
            const plan = planSync(
                [entry("Acme", "99999999")],
                [company(1, "Acme", "11111111", false)],
            );

            expect(plan.kvkChanged).toHaveLength(1);
            expect(plan.reactivated).toEqual([1]);
        });
    });

    describe("created / deactivated / reactivated bookkeeping", () => {
        test("empty existing: everything is created, in register order", () => {
            const register = [entry("C", "3"), entry("A", ""), entry("B", "2")];

            const plan = planSync(register, []);

            expect(plan).toEqual({
                seen: [],
                unchanged: [],
                renamed: [],
                kvkChanged: [],
                reactivated: [],
                deactivated: [],
                created: register,
            });
        });

        test("created preserves register order across mixed matches", () => {
            const plan = planSync(
                [
                    entry("New 1", "1"),
                    entry("Existing", "2"),
                    entry("New 2", "3"),
                    entry("New 3", ""),
                ],
                [company(1, "Existing", "2")],
            );

            expect(plan.created.map((c) => c.tradeName)).toEqual(["New 1", "New 2", "New 3"]);
        });

        test("active company missing from the register is deactivated", () => {
            const plan = planSync(
                [entry("Present", "1")],
                [company(1, "Present", "1"), company(2, "Gone", "2")],
            );

            expect(plan.deactivated).toEqual([2]);
            expect(plan.seen).toEqual([1]);
        });

        test("inactive company missing from the register appears nowhere", () => {
            const plan = planSync(
                [entry("Present", "1")],
                [company(1, "Present", "1"), company(2, "Gone", "2", false)],
            );

            expect(plan.deactivated).toEqual([]);
            expect(plan.seen).toEqual([1]);
            expect(plan.unchanged).toEqual([1]);
            expect(plan.reactivated).toEqual([]);
            const all = [
                ...plan.seen,
                ...plan.unchanged,
                ...plan.reactivated,
                ...plan.deactivated,
                ...plan.renamed.map((r) => r.id),
                ...plan.kvkChanged.map((r) => r.id),
            ];

            expect(all).not.toContain(2);
        });

        test("inactive company reappearing is reactivated and seen", () => {
            const plan = planSync(
                [entry("Back", "1"), entry("Stay", "2")],
                [company(1, "Back", "1", false), company(2, "Stay", "2")],
            );

            expect(plan.reactivated).toEqual([1]);
            expect(plan.unchanged).toEqual([2]);
            expect(sorted(plan.seen)).toEqual([1, 2]);
        });

        test("empty register deactivates every active company and nothing else", () => {
            const plan = planSync(
                [],
                [company(1, "A", "1"), company(2, "B", "2", false), company(3, "C", "")],
            );

            expect(sorted(plan.deactivated)).toEqual([1, 3]);
            expect(plan.seen).toEqual([]);
            expect(plan.created).toEqual([]);
        });

        test("seen contains each matched id exactly once across all passes", () => {
            const existing = [
                company(1, "Exact", "1"),
                company(2, "Old Name", "2"),
                company(3, "Moved", "OLD"),
                company(4, "Inactive Exact", "4", false),
                company(5, "Gone", "5"),
            ];
            const register = [
                entry("Exact", "1"),
                entry("New Name", "2"),
                entry("Moved", "3"),
                entry("Inactive Exact", "4"),
                entry("Brand New", "9"),
            ];

            const plan = planSync(register, existing);

            expect(sorted(plan.seen)).toEqual([1, 2, 3, 4]);
            expect(new Set(plan.seen).size).toBe(plan.seen.length);
            expect(plan.unchanged).toEqual([1]);
            expect(plan.renamed).toEqual([
                {
                    id: 2,
                    from: "Old Name",
                    to: "New Name",
                },
            ]);
            expect(plan.kvkChanged).toEqual([
                {
                    id: 3,
                    from: "OLD",
                    to: "3",
                },
            ]);
            expect(plan.reactivated).toEqual([4]);
            expect(plan.deactivated).toEqual([5]);
            expect(plan.created).toEqual([entry("Brand New", "9")]);
        });

        test("each company matches at most one entry (no double-matching)", () => {
            const plan = planSync(
                [entry("Acme", "1"), entry("Acme", "2")],
                [company(1, "Acme", "3")],
            );

            expect(plan.seen).toEqual([1]);
            expect(plan.kvkChanged.length + plan.unchanged.length).toBe(1);
            expect(plan.created).toHaveLength(1);
        });

        test("matching considers inactive companies in all passes", () => {
            const plan = planSync(
                [entry("Exact", "1"), entry("New Name", "2"), entry("Moved", "9")],
                [
                    company(1, "Exact", "1", false),
                    company(2, "Old Name", "2", false),
                    company(3, "Moved", "3", false),
                ],
            );

            expect(sorted(plan.seen)).toEqual([1, 2, 3]);
            expect(sorted(plan.reactivated)).toEqual([1, 2, 3]);
            expect(plan.unchanged).toEqual([]);
            expect(plan.renamed.map((r) => r.id)).toEqual([2]);
            expect(plan.kvkChanged.map((r) => r.id)).toEqual([3]);
            expect(plan.created).toEqual([]);
            expect(plan.deactivated).toEqual([]);
        });

        test("passes run over the whole register: a later exact match beats an earlier rename candidate", () => {
            // Entry 0 would rename id 1 (same KvK) in a row-by-row matcher,
            // but entry 1 is an exact match for id 1.
            const plan = planSync(
                [entry("Impostor", "77777777"), entry("Original", "77777777")],
                [company(1, "Original", "77777777"), company(2, "Other", "88888888")],
            );

            expect(plan.unchanged).toEqual([1]);
            expect(plan.renamed).toEqual([]);
            expect(plan.created).toEqual([entry("Impostor", "77777777")]);
            expect(plan.deactivated).toEqual([2]);
        });

        test("a pass-2 rename takes the company away from a later pass-3 name candidate", () => {
            // id 1 is renamed (pass 2) to "X"; entry "Old" (KvK 2) then cannot match id 1 by name.
            const plan = planSync(
                [entry("X", "1"), entry("Old", "2")],
                [company(1, "Old", "1")],
            );

            expect(plan.renamed).toEqual([
                {
                    id: 1,
                    from: "Old",
                    to: "X",
                },
            ]);
            expect(plan.kvkChanged).toEqual([]);
            expect(plan.created).toEqual([entry("Old", "2")]);
        });
    });

    describe("purity", () => {
        test("does not mutate its inputs", () => {
            const register = [
                entry("Exact", "1"),
                entry("New Name", "2"),
                entry("Moved", "3"),
                entry("Fresh", ""),
            ];
            const existing = [
                company(1, "Exact", "1"),
                company(2, "Old Name", "2"),
                company(3, "Moved", "OLD", false),
                company(4, "Gone", "4"),
            ];
            const registerCopy = structuredClone(register);
            const existingCopy = structuredClone(existing);

            planSync(register, existing);

            expect(register).toEqual(registerCopy);
            expect(existing).toEqual(existingCopy);
        });

        test("is deterministic: same inputs give equal plans", () => {
            const register = [entry("A", "1"), entry("B", "2")];
            const existing = [company(1, "A", "1"), company(2, "C", "3")];

            expect(planSync(register, existing)).toEqual(planSync(register, existing));
        });

    });

    describe("idempotency", () => {
        test("applying a plan then re-planning yields a no-op plan", () => {
            const existing = [
                company(1, "Exact", "1"),
                company(2, "\"\"Aa-Dee\"\" Machinefabriek B.V.", "16051874"),
                company(3, "Autoriteit Consument en Markt", "LEGACY_916"),
                company(4, "Returning", "4", false),
                company(5, "Gone", "5"),
                company(6, "Long Gone", "6", false),
                company(7, "Ministerie van Economische Zaken", "52813150"),
                company(8, "Dup Name", "11111111"),
                company(9, "Dup Name", "22222222"),
                company(10, "Shared X", "55555555"),
                company(11, "Shared Y", "55555555"),
            ];
            const register = [
                entry("Exact", "1"),
                entry("\"Aa-Dee\" Machinefabriek B.V.", "16051874"),
                entry("Autoriteit Consument en Markt", ""),
                entry("Returning", "4"),
                entry("Centraal Planbureau", "52813150"),
                entry("Ministerie van Economische Zaken", "52813150"),
                entry("Brand New", "123"),
                entry("Blank New", ""),
                entry("Dup Name", "33333333"),
                entry("Shared Z", "55555555"),
            ];

            const first = planSync(register, existing);

            // sanity: the first plan really does something
            expect(first.renamed.length).toBeGreaterThan(0);
            expect(first.kvkChanged.length).toBeGreaterThan(0);
            expect(first.reactivated.length).toBeGreaterThan(0);
            expect(first.deactivated.length).toBeGreaterThan(0);
            expect(first.created.length).toBeGreaterThan(0);

            const afterFirst = applyPlan(existing, first);
            const second = planSync(register, afterFirst);

            expect(second.renamed).toEqual([]);
            expect(second.kvkChanged).toEqual([]);
            expect(second.reactivated).toEqual([]);
            expect(second.deactivated).toEqual([]);
            expect(second.created).toEqual([]);

            const activeIds = afterFirst.filter((c) => c.isActive).map((c) => c.id);

            expect(sorted(second.unchanged)).toEqual(sorted(second.seen));
            expect(sorted(second.seen)).toEqual(sorted(activeIds));
            expect(second.seen).toHaveLength(register.length);
        });

        test("applying a plan to an empty database then re-planning yields all unchanged", () => {
            const register = [entry("A", "1"), entry("B", ""), entry("C", "1")];

            const first = planSync(register, []);
            const afterFirst = applyPlan([], first);
            const second = planSync(register, afterFirst);

            expect(first.created).toEqual(register);
            expect(second.created).toEqual([]);
            expect(second.renamed).toEqual([]);
            expect(second.kvkChanged).toEqual([]);
            expect(second.deactivated).toEqual([]);
            expect(second.reactivated).toEqual([]);
            expect(sorted(second.unchanged)).toEqual(afterFirst.map((c) => c.id));
            expect(sorted(second.seen)).toEqual(afterFirst.map((c) => c.id));
        });
    });
});
