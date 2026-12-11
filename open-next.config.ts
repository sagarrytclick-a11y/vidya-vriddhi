import { defineCloudflareConfig } from "@opennextjs/cloudflare";

// `defineCloudflareConfig()` provides the Cloudflare-specific overrides
// (wrapper/converter/cache) that OpenNext validates at build time.
const cloudflareConfig = defineCloudflareConfig();

export default {
  ...cloudflareConfig,
  // `npm run build` now invokes the OpenNext adapter, so the adapter must
  // call the plain Next.js build to avoid recursing into itself.
  buildCommand: "npm run build:next",
};
