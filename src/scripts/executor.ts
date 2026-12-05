import path from "node:path";

const [, , filePath, ...flags] = process.argv;
const modulePath = path.resolve(filePath);

/**
 * Turns CLI flags into an options object, e.g. `--dry-run` -> `{ dryRun: true }`.
 * Only the executor reads argv, so scripts imported elsewhere (e.g. the cron route) are never affected.
 */
function parseFlags(allFlag: string[]): Record<string, boolean> {
    const options: Record<string, boolean> = {};

    for (const flag of allFlag) {
        if (!flag.startsWith("--") || flag.length === 2) {
            throw new Error(`Invalid argument '${flag}'. Expected flags like --dry-run.`);
        }

        const name = flag.slice(2).replace(/-([a-z])/g, (_, letter: string) => letter.toUpperCase());

        options[name] = true;
    }

    return options;
}

/* eslint-disable @typescript-eslint/no-require-imports */
const script = require(modulePath);

if (typeof script["default"] === "function") {
    const functionToExecute = script["default"];

    (async (): Promise<void> => {
        await functionToExecute(parseFlags(flags));
    })().catch((error: unknown) => {
        /* eslint-disable-next-line no-console */
        console.error(error);
        process.exitCode = 1;
    });
} else {
    /* eslint-disable no-console */
    console.error(`No default export in '${filePath}'.`);
    process.exitCode = 1;
}
