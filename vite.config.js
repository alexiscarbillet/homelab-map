import { defineConfig } from "vite";

export default defineConfig({
  // Keep light-dark() as written: the fallback Vite would generate cannot give the globe panel its
  // own (dark) theme.
  build: { cssTarget: ["chrome123", "safari17.5", "firefox120"] },
  server: {
    host: "0.0.0.0",
    proxy: {
      "/api": "http://127.0.0.1:8080",
      "/healthz": "http://127.0.0.1:8080",
      "/metrics": "http://127.0.0.1:8080",
    },
  },
});
