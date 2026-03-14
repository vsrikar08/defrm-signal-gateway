import { spawn, type ChildProcess } from "node:child_process";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

export class RuntimeHarness {
  readonly baseUrl: string;
  readonly stateDir: string;
  private readonly rootDir: string;
  private readonly process: ChildProcess;

  private constructor(input: {
    baseUrl: string;
    stateDir: string;
    rootDir: string;
    process: ChildProcess;
  }) {
    this.baseUrl = input.baseUrl;
    this.stateDir = input.stateDir;
    this.rootDir = input.rootDir;
    this.process = input.process;
  }

  static async start(): Promise<RuntimeHarness> {
    const port = await findFreePort();
    const rootDir = await mkdtemp(join(tmpdir(), "signal-runtime-test-"));
    const stateDir = join(rootDir, "state");
    const configDir = join(rootDir, "config");
    await mkdir(stateDir, { recursive: true });
    await mkdir(configDir, { recursive: true });

    const runtimeServerPath = resolve(process.cwd(), "../signal-runtime/runtime_server.py");
    const fakeSignalCliPath = resolve(process.cwd(), "test/fixtures/fake-signal-cli.py");

    const runtimeProcess = spawn("python3", [runtimeServerPath], {
      cwd: process.cwd(),
      env: {
        ...process.env,
        PORT: String(port),
        SIGNAL_CLI_BIN: fakeSignalCliPath,
        SIGNAL_CLI_CONFIG_DIR: configDir,
        FAKE_SIGNAL_CLI_STATE_DIR: stateDir,
        PYTHONDONTWRITEBYTECODE: "1"
      },
      stdio: ["ignore", "pipe", "pipe"]
    });

    runtimeProcess.stdout.on("data", () => {});
    runtimeProcess.stderr.on("data", () => {});

    const harness = new RuntimeHarness({
      baseUrl: `http://127.0.0.1:${port}`,
      stateDir,
      rootDir,
      process: runtimeProcess
    });

    await harness.waitUntilReady();
    return harness;
  }

  async emitNotification(payload: Record<string, unknown>): Promise<void> {
    const filePath = join(this.stateDir, `emit-${Date.now()}-${Math.random().toString(16).slice(2)}.json`);
    await writeFile(filePath, JSON.stringify(payload), "utf-8");
  }

  async emitRawLine(rawLine: string): Promise<void> {
    const filePath = join(this.stateDir, `emit-raw-${Date.now()}-${Math.random().toString(16).slice(2)}.txt`);
    await writeFile(filePath, rawLine, "utf-8");
  }

  async killEventSession(): Promise<void> {
    await writeFile(join(this.stateDir, "kill-event-session"), "", "utf-8");
  }

  async readLastSend(): Promise<unknown> {
    const raw = await readFile(join(this.stateDir, "last-send.json"), "utf-8");
    return JSON.parse(raw);
  }

  async wait(ms: number): Promise<void> {
    await new Promise((resolve) => setTimeout(resolve, ms));
  }

  async close(): Promise<void> {
    if (this.process.exitCode === null && this.process.signalCode === null) {
      this.process.kill("SIGTERM");
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          this.process.kill("SIGKILL");
          resolve();
        }, 2000);

        this.process.once("exit", () => {
          clearTimeout(timer);
          resolve();
        });
      });
    }

    await rm(this.rootDir, { recursive: true, force: true });
  }

  private async waitUntilReady(): Promise<void> {
    const deadline = Date.now() + 5000;

    while (Date.now() < deadline) {
      try {
        const response = await fetch(`${this.baseUrl}/api/v1/check`);
        if (response.status === 200) {
          return;
        }
      } catch {
        // Continue polling until the server is ready.
      }

      if (this.process.exitCode !== null || this.process.signalCode !== null) {
        throw new Error("runtime_server.py exited before becoming ready");
      }

      await this.wait(100);
    }

    throw new Error("timed out waiting for runtime_server.py to become ready");
  }
}

async function findFreePort(): Promise<number> {
  const server = createServer();

  return await new Promise<number>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (address === null || typeof address === "string") {
        server.close(() => {
          reject(new Error("failed to allocate test port"));
        });
        return;
      }

      const { port } = address;
      server.close((error) => {
        if (error !== undefined) {
          reject(error);
          return;
        }

        resolve(port);
      });
    });
  });
}
