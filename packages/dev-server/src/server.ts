import fs from "node:fs";
import { realpath, stat } from "node:fs/promises";
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";

export interface DevServerOptions {
  outputDir: string;
  host?: string;
  port?: number;
}

export interface DevServer {
  start: () => Promise<void>;
  stop: () => Promise<void>;
  close: () => Promise<void>;
  readonly host: string;
  readonly port: number;
  readonly url: string;
}

const mimeTypes: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpeg": "image/jpeg",
  ".jpg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".txt": "text/plain; charset=utf-8",
  ".xml": "application/xml; charset=utf-8",
};

function getmimeType(filePath: string): string {
  const ext = path.extname(filePath).toLowerCase();
  return mimeTypes[ext] ?? "application/octet-stream";
}

function isInsideRoot(rootDir: string, targetPath: string): boolean {
  const relative = path.relative(rootDir, targetPath);
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}

function sendText(
  res: ServerResponse,
  statusCode: number,
  message: string,
  method: string | undefined,
  extraHeaders?: Record<string, string>,
): void {
  const body = Buffer.from(message, "utf8");
  res.writeHead(statusCode, {
    "Content-Type": "text/plain; charset=utf-8",
    "Content-Length": String(body.length),
    ...extraHeaders,
  });
  if (method === "HEAD") {
    res.end();
    return;
  }
  res.end(body);
}

async function sendFile(
  res: ServerResponse,
  filePath: string,
  statusCode: number,
  method: string | undefined,
): Promise<void> {
  const fileStat = await stat(filePath);
  res.writeHead(statusCode, {
    "Content-Type": getmimeType(filePath),
    "Content-Length": String(fileStat.size),
  });

  if (method === "HEAD") {
    res.end();
    return;
  }

  const stream = fs.createReadStream(filePath);
  stream.on("error", () => {
    if (!res.headersSent) {
      sendText(res, 500, "Internal Server Error", method);
    } else {
      res.destroy();
    }
  });
  stream.pipe(res);
}

async function sendNotFound(
  res: ServerResponse,
  rootReal: string,
  method: string | undefined,
): Promise<void> {
  const notFoundPath = path.join(rootReal, "404.html");
  try {
    const fileReal = await realpath(notFoundPath);
    if (isInsideRoot(rootReal, fileReal)) {
      const fileStat = await stat(fileReal);
      if (fileStat.isFile()) {
        await sendFile(res, fileReal, 404, method);
        return;
      }
    }
  } catch {
    // No custom 404.html present; fall back to plain text.
  }

  sendText(res, 404, "404 Not Found", method);
}

function formatStartupError(err: NodeJS.ErrnoException, host: string, port: number): Error {
  if (err.code === "EADDRINUSE") {
    return new Error(`Port ${port} on ${host} is already in use (EADDRINUSE).`, { cause: err });
  }
  if (err.code === "EACCES") {
    return new Error(`Permission denied while binding to ${host}:${port} (EACCES).`, {
      cause: err,
    });
  }
  return new Error(`Failed to start dev server at ${host}:${port}: ${err.message}`, { cause: err });
}

export function createDevServer(options: DevServerOptions): DevServer {
  const host = options.host ?? "127.0.0.1";
  const requestedPort = options.port ?? 3000;
  let boundPort = requestedPort;
  let rootReal = "";
  let server: http.Server | null = null;

  const handleRequest = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const method = req.method?.toUpperCase();
    if (method !== "GET" && method !== "HEAD") {
      sendText(res, 405, "Method Not Allowed", method, {
        Allow: "GET, HEAD",
      });
      return;
    }

    let decodePathname: string;
    try {
      const parsedUrl = new URL(req.url ?? "/", `http://${host}`);
      decodePathname = decodeURIComponent(parsedUrl.pathname);
    } catch {
      sendText(res, 400, "Bad Request: malformed URL encoding", method);
      return;
    }
    if (decodePathname.includes("\0")) {
      sendText(res, 400, "Bad Request", method);
      return;
    }

    // Lexical traversal guard
    const candidatePath = path.resolve(rootReal, `.${decodePathname}`);
    if (!isInsideRoot(rootReal, candidatePath)) {
      sendText(res, 403, "Forbidden", method);
      return;
    }

    let targetPath = candidatePath;
    try {
      const targetStat = await stat(targetPath);
      if (targetStat.isDirectory()) {
        targetPath = path.join(targetPath, "index.html");
        const indexStat = await stat(targetPath);
        if (!indexStat.isFile()) {
          await sendNotFound(res, rootReal, method);
          return;
        }
      } else if (!targetStat.isFile()) {
        await sendNotFound(res, rootReal, method);
        return;
      }
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === "ENOENT" || code === "ENOTDIR") {
        await sendNotFound(res, rootReal, method);
        return;
      }
      sendText(res, 500, "Internal Server Error", method);
      return;
    }

    // Realpath traversal guard (blocks symlinks escaping outputDir)
    let resolvedReal: string;
    try {
      resolvedReal = await realpath(targetPath);
    } catch {
      await sendNotFound(res, rootReal, method);
      return;
    }

    if (!isInsideRoot(rootReal, resolvedReal)) {
      sendText(res, 403, "Forbidden", method);
      return;
    }

    await sendFile(res, resolvedReal, 200, method);
  };

  const start = async (): Promise<void> => {
    if (server !== null) {
      return;
    }

    // Validate outputDir exists and is a directory
    const resolvedOutputDir = path.resolve(options.outputDir);
    let dirStat: fs.Stats;
    try {
      dirStat = await stat(resolvedOutputDir);
    } catch (err) {
      throw new Error(
        `Output directory does not exist or cannot be accessed: ${resolvedOutputDir}`,
        { cause: err },
      );
    }

    if (!dirStat.isDirectory()) {
      throw new Error(`Output path is not a directory: ${resolvedOutputDir}`);
    }

    rootReal = await realpath(resolvedOutputDir);

    const httpServer = http.createServer((req, res) => {
      void handleRequest(req, res);
    });

    await new Promise<void>((resolve, reject) => {
      const onError = (err: NodeJS.ErrnoException): void => {
        httpServer.removeListener("listening", onListening);
        reject(formatStartupError(err, host, requestedPort));
      };

      const onListening = (): void => {
        httpServer.removeListener("error", onError);
        const address = httpServer.address() as AddressInfo | null;
        if (address !== null && typeof address === "object") {
          boundPort = address.port;
        }
        server = httpServer;
        resolve();
      };

      httpServer.once("error", onError);
      httpServer.once("listening", onListening);
      httpServer.listen(requestedPort, host);
    });
  };

  const stop = async (): Promise<void> => {
    const activeServer = server;
    if (activeServer === null) {
      return;
    }
    server = null;

    await new Promise<void>((resolve, reject) => {
      activeServer.close((err) => {
        if (err) {
          reject(err);
          return;
        }
        resolve();
      });
      // Immediately drop idle/keep-alive sockets so Node/Vitest exits cleanly
      activeServer.closeAllConnections();
    });
  };

  return {
    start,
    stop,
    close: stop,
    get host(): string {
      return host;
    },
    get port(): number {
      return boundPort;
    },
    get url(): string {
      return `http://${host}:${boundPort}`;
    },
  };
}
