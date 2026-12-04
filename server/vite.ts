import express, { type Express } from "express";
import fs from "fs";
import path from "path";
import { type Server } from "http";
import { randomUUID } from "crypto";

export function log(message: string, source = "express") {
  const formattedTime = new Date().toLocaleTimeString("en-US", {
    hour: "numeric",
    minute: "2-digit",
    second: "2-digit",
    hour12: true,
  });

  const safeSource = String(source).replace(/\r|\n/g, " ");
  const safeMessage = String(message).replace(/\r|\n/g, " ");
  console.log("%s [%s] %s", formattedTime, safeSource, safeMessage);
}

export async function setupVite(app: Express, server: Server) {
  // Dynamic imports — vite + @vitejs/plugin-react are devDependencies.
  // setupVite only runs in development (NODE_ENV !== production), so the
  // production bundle (esbuild --packages=external, node_modules omitted)
  // never resolves them at runtime.
  const { createServer: createViteServer, createLogger } = await import(
    "vite"
  );
  const { default: react } = await import("@vitejs/plugin-react");

  const viteLogger = createLogger();
  const serverOptions = {
    middlewareMode: true,
    hmr: { server },
    allowedHosts: true as const,
    // Some Docker Desktop file-sharing setups don't propagate host
    // filesystem events into bind-mounted containers; setting
    // VITE_FILE_POLL=1 falls back to polling so hot reload keeps working.
    ...(process.env.VITE_FILE_POLL === "1"
      ? { watch: { usePolling: true, interval: 300 } as const }
      : {}),
  };

  const vite = await createViteServer({
    plugins: [react()],
    resolve: {
      alias: {
        "@": path.resolve(import.meta.dirname, "..", "client", "src"),
        "@shared": path.resolve(import.meta.dirname, "..", "shared"),
      },
    },
    root: path.resolve(import.meta.dirname, "..", "client"),
    configFile: false,
    customLogger: {
      ...viteLogger,
      error: (msg, options) => {
        viteLogger.error(msg, options);
        process.exit(1);
      },
    },
    server: serverOptions,
    appType: "custom",
  });

  app.use(vite.middlewares);
  // Catch-all middleware (no path = matches all, Express 4 & 5 compatible)
  app.use((req, res, next) => {
    void (async () => {
      const url = req.originalUrl;

      try {
        const clientTemplate = path.resolve(
          import.meta.dirname,
          "..",
          "client",
          "index.html",
        );

        // always reload the index.html file from disk incase it changes
        const template = await fs.promises.readFile(clientTemplate, "utf-8");
        const cacheBusted = template.replace(
          `src="/src/main.tsx"`,
          `src="/src/main.tsx?v=${randomUUID()}"`,
        );
        const page = await vite.transformIndexHtml(url, cacheBusted);
        res.status(200).set({ "Content-Type": "text/html" }).end(page);
      } catch (e) {
        vite.ssrFixStacktrace(e as Error);
        next(e);
      }
    })().catch((err: unknown) => {
      next(err);
    });
  });
}

export function serveStatic(app: Express) {
  const distPath = path.resolve(import.meta.dirname, "public");

  if (!fs.existsSync(distPath)) {
    throw new Error(
      `Could not find the build directory: ${distPath}, make sure to build the client first`,
    );
  }

  app.use(express.static(distPath));

  // fall through to index.html if the file doesn't exist
  // (no path = Express 4 & 5 compatible catch-all)
  app.use((_req, res) => {
    res.sendFile(path.resolve(distPath, "index.html"));
  });
}
