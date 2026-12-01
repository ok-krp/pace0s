import { defineConfig } from "vite";
import { tanstackStart } from "@tanstack/react-start/plugin/vite";
import { nitro } from "nitro/vite";
import viteReact from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";

export default defineConfig(({ isSsrBuild }) => ({
  resolve: {
    tsconfigPaths: true,
  },
  plugins: [
    tanstackStart({
      router: {
        routeFileIgnorePattern: "(^|/)routeTree\\.gen\\.ts$",
      },
      server: {
        entry: "server",
      },
    }),
    nitro(),
    tailwindcss(),
    viteReact(),
  ],
  ...(isSsrBuild === false
    ? {
        build: {
          rolldownOptions: {
            output: {
              codeSplitting: {
                groups: [
                  {
                    name: "vendor",
                    test: /node_modules[\\/]/,
                    minSize: 20_000,
                    maxSize: 380_000,
                    priority: 10,
                    entriesAware: true,
                    entriesAwareMergeThreshold: 80_000,
                  },
                ],
              },
            },
          },
        },
      }
    : {}),
}));
