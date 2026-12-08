import { spawn, type ChildProcess } from "node:child_process";
import { createServer } from "node:net";

// Starts the application the way a release starts it: APP_SERVER_COMMAND (a `docker run` of the image in staging),
// defaulting to the build from source (CONVENTIONS.md §8.2). Each caller gets its own port, passed as PORT,
// so test files that start the application can run side by side; the staging command passes PORT through to the
// image. APP_PORT pins the port instead, for running one such file at a time: two files on one pinned port would
// start two applications on it.
const command = process.env["APP_SERVER_COMMAND"] ?? "node src/options-wheel-dashboard-api/dist/main.js";

// Binds the port on the loopback and releases it: 0 asks for any free port. A port already taken rejects.
async function freePort(port = 0): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(port, "127.0.0.1", () => {
      const address = server.address();
      server.close(() => {
        if (address && typeof address === "object") resolve(address.port);
        else reject(new Error("no port"));
      });
    });
  });
}

export interface StartedApp {
  readonly baseUrl: string;
  stop(): void;
}

async function pinnedPort(port: number): Promise<number> {
  try {
    return await freePort(port);
  } catch {
    throw new Error(`APP_PORT ${String(port)} is already in use: run one file that starts the application at a time`);
  }
}

export async function startApp(): Promise<StartedApp> {
  const pinned = process.env["APP_PORT"];
  const port = pinned === undefined ? await freePort() : await pinnedPort(Number(pinned));
  // No shell, so stopping the child stops the server itself rather than a shell around it.
  const [executable = "node", ...args] = command.split(" ").filter(Boolean);
  // Vitest sets NODE_ENV=test, and an unset NODE_ENV is production: a keyless start then refuses.
  // The source start is Development so the sample can bind loopback. A release command keeps its own environment.
  const env: NodeJS.ProcessEnv = { ...process.env, PORT: String(port) };
  if (process.env["APP_SERVER_COMMAND"] === undefined) {
    env["NODE_ENV"] = "development";
  }
  const child: ChildProcess = spawn(executable, args, { stdio: "inherit", env });
  // A child that exits before /health answers (a port already taken, a refused start) fails the start, so the
  // file never passes against some other process on the same port.
  let exited: string | undefined;
  child.once("exit", (code, signal) => {
    exited = `exited with ${signal ?? `code ${String(code)}`}`;
  });
  child.once("error", (error) => {
    exited = `could not start: ${error.message}`;
  });
  const baseUrl = `http://127.0.0.1:${String(port)}`;
  const stop = (): void => {
    child.kill("SIGTERM");
  };
  // A container's first start, including pulling and unpacking its layers, fits well within a minute.
  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline) {
    if (exited !== undefined) {
      throw new Error(`the application ${exited} before it answered /health on port ${String(port)}`);
    }
    try {
      if ((await fetch(`${baseUrl}/health`)).ok) return { baseUrl, stop };
    } catch {
      // not listening yet
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  stop();
  throw new Error("the application did not answer /health within 60 seconds");
}
