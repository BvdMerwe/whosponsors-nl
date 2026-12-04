import { NextRequest } from "next/server";
import {
    afterEach, beforeEach, describe, expect, test, vi,
} from "vitest";
import type { MockInstance } from "vitest";
import { RegisterError } from "@/lib/ind-register";
import { GET, POST } from "./route";

const updateAllSponsorMock = vi.hoisted(() => vi.fn());

vi.mock("@/scripts/update-all-sponsor", () => ({
    default: updateAllSponsorMock,
}));

const SECRET = "s3cret-token";

const summary = {
    registerRows: 10,
    registerRowsDeduped: 9,
    unchanged: 5,
    renamed: 1,
    kvkChanged: 1,
    reactivated: 0,
    created: 2,
    deactivated: 0,
    dryRun: false,
};

type Handler = typeof GET;

function makeRequest(method: "GET" | "POST", authorization?: string): NextRequest {
    const headers: Record<string, string> = {};

    if (authorization !== undefined) {
        headers.authorization = authorization;
    }

    return new NextRequest("http://localhost/api/cron/update-all-sponsor", {
        method,
        headers,
    });
}

function ctx(cron: string): { params: Promise<{ cron: string }> } {
    return {
        params: Promise.resolve({
            cron,
        }),
    };
}

const handlers: [string, Handler, "GET" | "POST"][] = [
    ["GET", GET, "GET"],
    ["POST", POST, "POST"],
];

let consoleErrorSpy: MockInstance<typeof console.error>;

describe.each(handlers)("cron route %s", (_name, handler, method) => {
    beforeEach(() => {
        updateAllSponsorMock.mockReset();
        updateAllSponsorMock.mockResolvedValue(summary);
        vi.stubEnv("CRON_SECRET", SECRET);
        consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    });

    afterEach(() => {
        vi.unstubAllEnvs();
        consoleErrorSpy.mockRestore();
    });

    describe("authorization", () => {
        test("returns 401 without an Authorization header and does not sync", async () => {
            const response = await handler(makeRequest(method), ctx("update-all-sponsor"));

            expect(response.status).toBe(401);
            expect(updateAllSponsorMock).not.toHaveBeenCalled();
        });

        test("returns 401 for a wrong secret and does not sync", async () => {
            const response = await handler(
                makeRequest(method, "Bearer wrong-secret"),
                ctx("update-all-sponsor"),
            );

            expect(response.status).toBe(401);
            expect(updateAllSponsorMock).not.toHaveBeenCalled();
        });

        test("returns 401 when the Bearer scheme is missing", async () => {
            const response = await handler(
                makeRequest(method, SECRET),
                ctx("update-all-sponsor"),
            );

            expect(response.status).toBe(401);
            expect(updateAllSponsorMock).not.toHaveBeenCalled();
        });

        test("returns 401 for a secret that only shares a prefix", async () => {
            const response = await handler(
                makeRequest(method, `Bearer ${SECRET}x`),
                ctx("update-all-sponsor"),
            );

            expect(response.status).toBe(401);
            expect(updateAllSponsorMock).not.toHaveBeenCalled();
        });

        test("checks auth before routing: unknown cron + bad auth is 401, not 404", async () => {
            const response = await handler(
                makeRequest(method, "Bearer nope"),
                ctx("does-not-exist"),
            );

            expect(response.status).toBe(401);
            expect(updateAllSponsorMock).not.toHaveBeenCalled();
        });

        test("refuses everything when CRON_SECRET is unset, even `Bearer undefined`", async () => {
            vi.stubEnv("CRON_SECRET", undefined);

            for (const header of [undefined, "Bearer undefined", "Bearer ", "Bearer", "undefined"]) {
                const response = await handler(
                    makeRequest(method, header),
                    ctx("update-all-sponsor"),
                );

                expect(response.status).toBe(401);
            }

            expect(updateAllSponsorMock).not.toHaveBeenCalled();
        });

        test("refuses everything when CRON_SECRET is empty, even `Bearer ` and `Bearer`", async () => {
            vi.stubEnv("CRON_SECRET", "");

            for (const header of [undefined, "Bearer ", "Bearer", "Bearer undefined", ""]) {
                const response = await handler(
                    makeRequest(method, header),
                    ctx("update-all-sponsor"),
                );

                expect(response.status).toBe(401);
            }

            expect(updateAllSponsorMock).not.toHaveBeenCalled();
        });
    });

    describe("update-all-sponsor", () => {
        test("runs the sync (without dry run) and returns 200 with the summary", async () => {
            const response = await handler(
                makeRequest(method, `Bearer ${SECRET}`),
                ctx("update-all-sponsor"),
            );

            expect(response.status).toBe(200);
            expect(await response.json()).toEqual({
                status: "success",
                summary,
            });
            expect(updateAllSponsorMock).toHaveBeenCalledTimes(1);
        });

        test("calls the sync once with dryRun false and a 20% deactivation cap", async () => {
            await handler(
                makeRequest(method, `Bearer ${SECRET}`),
                ctx("update-all-sponsor"),
            );

            expect(updateAllSponsorMock).toHaveBeenCalledTimes(1);
            const options = updateAllSponsorMock.mock.calls[0][0];

            expect(options).toBeTypeOf("object");
            expect(options).not.toBeNull();
            expect(options.dryRun).toBe(false);
            expect(options.maxDeactivationShare).toBe(0.2);
        });

        test("returns 500 with the RegisterError message when the sync throws a RegisterError", async () => {
            const message = "Register looks implausible: 0 rows.";

            updateAllSponsorMock.mockRejectedValue(new RegisterError(message));

            const response = await handler(
                makeRequest(method, `Bearer ${SECRET}`),
                ctx("update-all-sponsor"),
            );

            expect(response.status).toBe(500);
            expect(await response.json()).toEqual({
                status: "error",
                error: message,
            });
            expect(consoleErrorSpy).toHaveBeenCalled();
        });

        test("returns a generic 500 and does not leak the message of a non-RegisterError", async () => {
            const original = new Error(
                "Invalid prisma.company.findMany() invocation in /var/task/.next/server/chunk.js: connect ECONNREFUSED 10.0.0.5:5432",
            );

            updateAllSponsorMock.mockRejectedValue(original);

            const response = await handler(
                makeRequest(method, `Bearer ${SECRET}`),
                ctx("update-all-sponsor"),
            );
            const text = await response.text();

            expect(response.status).toBe(500);
            expect(JSON.parse(text)).toEqual({
                status: "error",
                error: "Sync failed",
            });
            expect(text).not.toContain("prisma");
            expect(text).not.toContain("ECONNREFUSED");
            expect(text).not.toContain("10.0.0.5");
            expect(text).not.toContain("/var/task");
            expect(consoleErrorSpy).toHaveBeenCalled();
            expect(consoleErrorSpy.mock.calls.flat()).toContain(original);
        });

        test.each([
            ["a string", "boom: secret detail"],
            ["null", null],
            ["undefined", undefined],
            ["a plain object", {
                message: "secret detail",
            }],
        ])("returns a generic 500 when the sync rejects with %s", async (_label, rejection) => {
            updateAllSponsorMock.mockRejectedValue(rejection);

            const response = await handler(
                makeRequest(method, `Bearer ${SECRET}`),
                ctx("update-all-sponsor"),
            );
            const text = await response.text();

            expect(response.status).toBe(500);
            expect(JSON.parse(text)).toEqual({
                status: "error",
                error: "Sync failed",
            });
            expect(text).not.toContain("secret detail");
            expect(consoleErrorSpy).toHaveBeenCalled();
        });

        test("does not log an error when the sync succeeds", async () => {
            await handler(
                makeRequest(method, `Bearer ${SECRET}`),
                ctx("update-all-sponsor"),
            );

            expect(consoleErrorSpy).not.toHaveBeenCalled();
        });
    });

    describe("unknown cron", () => {
        test("returns 404 with an error body and does not sync", async () => {
            const response = await handler(
                makeRequest(method, `Bearer ${SECRET}`),
                ctx("something-else"),
            );
            const body = await response.json();

            expect(response.status).toBe(404);
            expect(body.status).toBe("error");
            expect(typeof body.error).toBe("string");
            expect(body.error.length).toBeGreaterThan(0);
            expect(updateAllSponsorMock).not.toHaveBeenCalled();
        });
    });
});

describe("cron route GET/POST parity", () => {
    beforeEach(() => {
        updateAllSponsorMock.mockReset();
        updateAllSponsorMock.mockResolvedValue(summary);
        vi.stubEnv("CRON_SECRET", SECRET);
        consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    });

    afterEach(() => {
        vi.unstubAllEnvs();
        consoleErrorSpy.mockRestore();
    });

    test("GET and POST return the same status and body", async () => {
        const get = await GET(makeRequest("GET", `Bearer ${SECRET}`), ctx("update-all-sponsor"));
        const post = await POST(makeRequest("POST", `Bearer ${SECRET}`), ctx("update-all-sponsor"));

        expect(get.status).toBe(post.status);
        expect(await get.json()).toEqual(await post.json());
        expect(updateAllSponsorMock).toHaveBeenCalledTimes(2);
    });

    test.each([
        ["a RegisterError", new RegisterError("Register looks implausible: 0 rows."), "Register looks implausible: 0 rows."],
        ["a generic Error", new Error("connect ECONNREFUSED 10.0.0.5:5432"), "Sync failed"],
    ])("GET and POST return the same 500 body when the sync rejects with %s", async (_label, rejection, expected) => {
        updateAllSponsorMock.mockRejectedValue(rejection);

        const get = await GET(makeRequest("GET", `Bearer ${SECRET}`), ctx("update-all-sponsor"));
        const post = await POST(makeRequest("POST", `Bearer ${SECRET}`), ctx("update-all-sponsor"));

        expect(get.status).toBe(500);
        expect(post.status).toBe(500);
        expect(await get.json()).toEqual({
            status: "error",
            error: expected,
        });
        expect(await post.json()).toEqual({
            status: "error",
            error: expected,
        });
    });
});
