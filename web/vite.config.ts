import { defineConfig } from "vite";

export default defineConfig({
  build: {
    // three.js alone is ~550 kB minified (~140 kB gzipped). It gets its own chunk so the app
    // code can change without busting its cache, and the limit is raised to fit it.
    chunkSizeWarningLimit: 700,
    rolldownOptions: {
      output: {
        codeSplitting: {
          groups: [{ name: "three", test: /node_modules[\\/]three[\\/]/ }],
        },
      },
    },
  },
});
