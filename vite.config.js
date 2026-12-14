import { defineConfig } from "vite";

export default defineConfig({
  server: {
    // Only trust this project's preview proxy, not arbitrary hostnames.
    allowedHosts: ["5173-ikcbhwmolvgi9tww3pwnm.e2b.app"],
  },
});
