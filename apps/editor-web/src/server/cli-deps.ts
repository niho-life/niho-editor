import "server-only";
import { getAuthProvider } from "../auth";
import { createFixedWindowLimiter } from "../public-api/rate-limit";
import { CLI_RATE_LIMIT, type CliApiDeps } from "./cli-api";
import { getPool, getStore } from "./db";

const limiter = createFixedWindowLimiter(CLI_RATE_LIMIT);

/** `/api/cli/**` の route の実行時の依存（DB は要求のたびに遅延して決める。Pool は getStore と共有）。 */
export const cliDeps: CliApiDeps = {
  auth: () => getAuthProvider(),
  db: () => {
    const store = getStore();
    const pool = getPool();
    return store && pool ? { store, pool } : null;
  },
  limiter: () => limiter,
};
