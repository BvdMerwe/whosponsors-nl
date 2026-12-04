import { timingSafeEqual } from "node:crypto";
import type { NextRequest } from "next/server";
import { RegisterError } from "@/lib/ind-register";
import updateAllSponsor from "@/scripts/update-all-sponsor";

// Vercel Hobby maximum. The sync's own timeouts in update-all-sponsor.ts fit inside it.
export const maxDuration = 60;

/** The cron refuses to deactivate more than this share of the active companies in one run. */
const MAX_DEACTIVATION_SHARE = 0.2;

interface RouteContext {
    params: Promise<{ [key: string]: string }>;
}

function isAuthorized(request: NextRequest): boolean {
    const secret = process.env.CRON_SECRET;

    if (!secret) {
        return false;
    }

    const expected = Buffer.from(`Bearer ${secret}`);
    const actual = Buffer.from(request.headers.get("authorization") ?? "");

    return actual.length === expected.length && timingSafeEqual(actual, expected);
}

function errorResponse(error: string, status: number): Response {
    return Response.json({
        status: "error",
        error,
    }, {
        status,
    });
}

async function handle(request: NextRequest, { params }: RouteContext): Promise<Response> {
    if (!isAuthorized(request)) {
        return errorResponse("Unauthorized", 401);
    }

    const { cron } = await params;

    if (cron !== "update-all-sponsor") {
        return errorResponse(`Unknown cron '${cron}'`, 404);
    }

    try {
        // The route never dry-runs.
        const summary = await updateAllSponsor({
            dryRun: false,
            maxDeactivationShare: MAX_DEACTIVATION_SHARE,
        });

        return Response.json({
            status: "success",
            summary,
        }, {
            status: 200,
        });
    } catch (error) {
        // eslint-disable-next-line no-console
        console.error(`Cron '${cron}' failed:`, error);

        // Only RegisterError messages are meant for operators; anything else may leak internals.
        return errorResponse(error instanceof RegisterError ? error.message : "Sync failed", 500);
    }
}

export const GET = handle;
export const POST = handle;
