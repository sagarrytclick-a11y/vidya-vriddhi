import { defineCloudflareConfig } from "@opennextjs/cloudflare";

type CloudflareOverrides = NonNullable<Parameters<typeof defineCloudflareConfig>[0]>;
type IncrementalCacheOverride = NonNullable<CloudflareOverrides["incrementalCache"]>;

/**
 * Incremental cache backed by the Cloudflare Cache API.
 *
 * Without an incremental cache, OpenNext uses a "dummy" cache, which means
 * every request to an ISR page (all our content pages use `revalidate = 3600`)
 * re-renders and re-queries the database. Using the Cache API gives us the
 * Vercel-like behaviour: the first request per Cloudflare data center renders
 * the page, and later requests are served from the local cache until the
 * revalidation window expires.
 *
 * Entries are stored with a TTL slightly shorter than the page's `revalidate`
 * value so a cached page is never served past its freshness window, which
 * avoids relying on background revalidation (our queue is the default dummy).
 */
const CACHE_NAME = "opennext-incremental-cache";
const CACHE_ORIGIN = "http://incremental-cache.opennext.local";
const DEFAULT_TTL_SECONDS = 60;
const MAX_TTL_SECONDS = 24 * 60 * 60;

// `OPEN_NEXT_BUILD_ID` is injected by the OpenNext build and is the same value
// the official KV/R2 caches use as their key prefix. Including it guarantees a
// new deployment never serves entries written by an older build.
const getBuildId = () => process.env.OPEN_NEXT_BUILD_ID ?? "no-build-id";

// The whole OpenNext key is encoded as a single segment: keys are paths and can
// contain `.` / `..` segments that the URL parser would otherwise normalise.
const cacheUrl = (key: string, cacheType = "cache") =>
  `${CACHE_ORIGIN}/${getBuildId()}/${cacheType}/${encodeURIComponent(key)}`;

const openCache = () => caches.open(CACHE_NAME);

const cacheApiIncrementalCache = {
  name: "cache-api-incremental-cache",

  async get(key: string, cacheType = "cache") {
    if (typeof caches === "undefined") return null;

    try {
      const cache = await openCache();
      const response = await cache.match(cacheUrl(key, cacheType));
      if (!response) return null;

      const entry = (await response.json()) as {
        value?: unknown;
        lastModified?: number;
      } | null;

      if (entry?.value == null || typeof entry.lastModified !== "number") {
        return null;
      }

      return { value: entry.value, lastModified: entry.lastModified };
    } catch (error) {
      console.error("[cache] Failed to read incremental cache entry", error);
      return null;
    }
  },

  async set(key: string, value: unknown, cacheType = "cache") {
    if (typeof caches === "undefined") return;

    try {
      const revalidate = (value as { revalidate?: number | false } | null)
        ?.revalidate;
      const ttl =
        typeof revalidate === "number" && revalidate > 0
          ? revalidate
          : DEFAULT_TTL_SECONDS;
      // Expire a little before Next considers the entry stale, so we always
      // take the synchronous render path instead of the background queue.
      const maxAge = Math.min(
        Math.max(ttl - 30, 30),
        MAX_TTL_SECONDS,
      );

      const cache = await openCache();
      await cache.put(
        cacheUrl(key, cacheType),
        new Response(JSON.stringify({ value, lastModified: Date.now() }), {
          headers: {
            "content-type": "application/json",
            "cache-control": `max-age=${maxAge}`,
          },
        }),
      );
    } catch (error) {
      console.error("[cache] Failed to write incremental cache entry", error);
    }
  },

  async delete(key: string) {
    if (typeof caches === "undefined") return;

    try {
      const cache = await openCache();
      await Promise.all([
        cache.delete(cacheUrl(key, "cache")),
        cache.delete(cacheUrl(key, "fetch")),
        cache.delete(cacheUrl(key, "composable")),
      ]);
    } catch (error) {
      console.error("[cache] Failed to delete incremental cache entry", error);
    }
  },
} as unknown as IncrementalCacheOverride;

// `defineCloudflareConfig()` provides the Cloudflare-specific overrides
// (wrapper/converter/cache) that OpenNext validates at build time.
const cloudflareConfig = defineCloudflareConfig({
  incrementalCache: cacheApiIncrementalCache,
});

const openNextConfig = {
  ...cloudflareConfig,
  // `npm run build` now invokes the OpenNext adapter, so the adapter must
  // call the plain Next.js build to avoid recursing into itself.
  buildCommand: "npm run build:next",
};

export default openNextConfig;
