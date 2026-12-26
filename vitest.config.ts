import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

export default defineConfig({
  resolve: {
    alias: {
      "cloudflare:workers": fileURLToPath(
        new URL("./tests/mocks/cloudflare-workers.ts", import.meta.url)
      ),
      "cloudflare:email": fileURLToPath(
        new URL("./tests/mocks/cloudflare-workers.ts", import.meta.url)
      ),
    },
  },
  test: {
    include: ["test/**/*.test.ts", "tests/**/*.test.ts"],
    environment: "node",
    server: {
      deps: {
        inline: ["agents", "@cloudflare/ai-chat"],
      },
    },
  },
});
