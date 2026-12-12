import { PrismaClient } from "@prisma/client";
import { PrismaPg } from "@prisma/adapter-pg";
import { getCloudflareContext } from "@opennextjs/cloudflare";
import { Pool } from "pg";

type HyperdriveBinding = {
  connectionString: string;
};

/**
 * Node.js runtime cache (`next dev`, `next build`, seed scripts).
 *
 * This is safe outside Workers because Node allows sockets to be reused across
 * requests. It must never be used inside a Cloudflare Worker: Workers reject
 * I/O performed on behalf of a previous request.
 */
const globalForNode = globalThis as unknown as {
  prisma: PrismaClient | undefined;
  pgPoolConnectionString: string | undefined;
};

/**
 * Workers: one Prisma client (and its pg pool) per request.
 *
 * Cloudflare Workers do not allow a socket created for one request to be used
 * by another request. Hyperdrive already does the real connection pooling on
 * the edge, so creating a client per request is both fast and the recommended
 * pattern. Entries are weakly held and GC'd once the request is over.
 */
const requestScopedClients = new WeakMap<object, PrismaClient>();

/**
 * Returns the connection string and, when running on Cloudflare, the
 * per-request key the client should be scoped to.
 */
const resolveConnection = (): {
  connectionString: string;
  scope?: object;
} => {
  try {
    const { env, ctx } = getCloudflareContext();
    const hyperdrive = (
      env as typeof env & { HYPERDRIVE?: HyperdriveBinding }
    ).HYPERDRIVE;

    if (hyperdrive?.connectionString) {
      return { connectionString: hyperdrive.connectionString, scope: ctx };
    }

    // Cloudflare context exists (e.g. local preview without the binding) but
    // there is no Hyperdrive binding: fall back to DATABASE_URL, still scoped
    // per request so sockets are never reused across requests.
    const fallback = process.env.DATABASE_URL;
    if (fallback) {
      return { connectionString: fallback, scope: ctx };
    }
  } catch {
    // No Cloudflare request context (next dev, Prisma CLI, seed scripts,
    // static generation during next build). Use the Node.js path below.
  }

  const connectionString = process.env.DATABASE_URL;
  if (!connectionString) {
    throw new Error(
      "No database connection string available: bind HYPERDRIVE (Cloudflare Workers) or set DATABASE_URL (local development)",
    );
  }

  return { connectionString };
};

/**
 * Create a pg pool.
 *
 * In a Worker (`requestScoped`), each client is used for a single query or
 * transaction and then closed (`maxUses: 1`). Workers bind a socket to the
 * request that opened it, and idle sockets from a finished request are never
 * reused by the runtime, so keeping them pooled would leak Hyperdrive origin
 * connections until the isolate is evicted. Hyperdrive does the real pooling,
 * so reconnecting per query is cheap.
 *
 * Outside Workers the pool is reused normally, which keeps seeding and local
 * development fast.
 *
 * `PrismaPg` does not cache prepared statements unless `statementNameGenerator`
 * is supplied, so queries use unnamed statements and stay compatible with
 * PgBouncer-style transaction pooling (Supabase pooler / Hyperdrive).
 */
const createPool = (connectionString: string, requestScoped: boolean): Pool => {
  const pool = new Pool({
    connectionString,
    max: 5,
    idleTimeoutMillis: 1000,
    connectionTimeoutMillis: 10000,
    maxUses: requestScoped ? 1 : 7500,
    allowExitOnIdle: true,
  });

  pool.on("error", (error) => {
    console.error("[db] Unexpected idle PostgreSQL client error", error);
  });

  return pool;
};

const createPrismaClient = (
  connectionString: string,
  requestScoped: boolean,
): PrismaClient => {
  const pool = createPool(connectionString, requestScoped);

  // Type cast required due to @prisma/adapter-pg having a different @types/pg
  // version than the project's pg package.
  const adapter = new PrismaPg(
    pool as unknown as ConstructorParameters<typeof PrismaPg>[0],
  );

  return new PrismaClient({
    adapter,
    log: process.env.NODE_ENV === "development" ? ["query", "error", "warn"] : ["error"],
  });
};

const getPrismaClient = (): PrismaClient => {
  const { connectionString, scope } = resolveConnection();

  if (scope) {
    let client = requestScopedClients.get(scope);

    if (!client) {
      client = createPrismaClient(connectionString, true);
      requestScopedClients.set(scope, client);
    }

    return client;
  }

  // Node.js: reuse one client across hot reloads and invocations.
  if (
    !globalForNode.prisma ||
    globalForNode.pgPoolConnectionString !== connectionString
  ) {
    globalForNode.prisma = createPrismaClient(connectionString, false);
    globalForNode.pgPoolConnectionString = connectionString;
  }

  return globalForNode.prisma;
};

/**
 * Lazily resolve the Prisma client on first use.
 *
 * Initialisation must happen inside a request: on Workers the Hyperdrive
 * binding only exists in the Cloudflare request context, which is not
 * available at module evaluation time. The Proxy keeps the existing
 * `db.model.method()` call sites unchanged.
 */
export const db: PrismaClient = new Proxy({} as PrismaClient, {
  get(_target, property) {
    const client = getPrismaClient();
    const value = Reflect.get(client, property) as unknown;

    return typeof value === "function" ? value.bind(client) : value;
  },
});
