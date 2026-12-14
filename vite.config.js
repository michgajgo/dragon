import { defineConfig } from "vite";

export default defineConfig({
  // GitHub Pages serves the site from /dragon/; everywhere else it sits at the root
  base: process.env.BASE_PATH || "/",
  server: {
    // Only trust this project's preview proxy, not arbitrary hostnames.
    allowedHosts: ["5173-ikcbhwmolvgi9tww3pwnm.e2b.app"],
  },
});
