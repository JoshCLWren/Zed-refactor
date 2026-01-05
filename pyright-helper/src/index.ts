/zed-refactor/pyright-helper/src/index.ts
import { spawn, ChildProcessWithoutNullStreams } from "child_process";
import * as fs from "fs";
import * as path from "path";
import { URL } from "url";

/**
 * Minimal LSP client over stdio to query pyright-langserver for references.
 *
 * This script:
 *  - Spawns `pyright-langserver --stdio`
 *  - Initializes an LSP session
 *  - Sends `textDocument/didOpen` for the target file
 *  - Sends `textDocument/references` for the given position
 *  - Prints the JSON array of references to stdout
 *
 * Usage:
 *   node dist/index.js /path/to/file.py 12 5 [workspaceRoot]
 *
 * Note: line and character are 1-based when passed on the CLI; converted to 0-based for LSP.
 *
 * This file is intentionally small and dependency-free so it can be used as a helper
 * invoked by the Python refactor tool. It implements only the messages required for
 * initialization and references lookup and does not attempt to be a full LSP client.
 */

/* --- Utilities for JSON-RPC over stdio (LSP) --- */

type RPCResponse = {
  id: number;
  result?: any;
  error?: any;
};

class StdIOMessageReader {
  private buffer = "";
  private readonly proc: ChildProcessWithoutNullStreams;
  private readonly onMessage: (json: any) => void;

  constructor(proc: ChildProcessWithoutNullStreams, onMessage: (json: any) => void) {
    this.proc = proc;
    this.onMessage = onMessage;
    this.proc.stdout.on("data", (chunk: Buffer | string) => this.handleChunk(chunk.toString()));
    this.proc.stderr.on("data", (chunk: Buffer | string) => {
      // Forward server stderr to process.stderr (useful for debugging)
      process.stderr.write(chunk.toString());
    });
  }

  private handleChunk(chunk: string) {
    this.buffer += chunk;
    while (true) {
      const headerEnd = this.buffer.indexOf("\r\n\r\n");
      if (headerEnd === -1) break;

      const header = this.buffer.slice(0, headerEnd);
      const match = header.match(/Content-Length:\s*(\d+)/i);
      if (!match) {
        // Malformed header: drop and continue
        this.buffer = this.buffer.slice(headerEnd + 4);
        continue;
      }
      const contentLength = parseInt(match[1], 10);
      const totalLength = headerEnd + 4 + contentLength;
      if (this.buffer.length < totalLength) break; // wait for full body
      const body = this.buffer.slice(headerEnd + 4, totalLength);
      this.buffer = this.buffer.slice(totalLength);
      try {
        const json = JSON.parse(body);
        this.onMessage(json);
      } catch (e) {
        // ignore parse errors but print for debugging
        process.stderr.write(`Failed to parse message body: ${e}\n`);
      }
    }
  }
}

class StdIOMessageWriter {
  private readonly proc: ChildProcessWithoutNullStreams;
  constructor(proc: ChildProcessWithoutNullStreams) {
    this.proc = proc;
  }
  send(json: any) {
    const str = JSON.stringify(json);
    const header = `Content-Length: ${Buffer.byteLength(str, "utf8")}\r\n\r\n`;
    this.proc.stdin.write(header + str, "utf8");
  }
}

/* --- Minimal LSP client implementation --- */

class MiniLSP {
  private proc!: ChildProcessWithoutNullStreams;
  private reader!: StdIOMessageReader;
  private writer!: StdIOMessageWriter;
  private nextId = 1;
  private pending = new Map<number, (res: RPCResponse) => void>();

  start(serverCmd = "pyright-langserver", serverArgs: string[] = ["--stdio"]): Promise<void> {
    return new Promise((resolve, reject) => {
      try {
        this.proc = spawn(serverCmd, serverArgs, { stdio: "pipe" });
      } catch (err) {
        reject(err);
        return;
      }
      this.reader = new StdIOMessageReader(this.proc, (msg) => this.handleMessage(msg));
      this.writer = new StdIOMessageWriter(this.proc);

      // simple ready check: wait a short while for the process to be up.
      // We'll still wait for initialize response when we send it.
      setTimeout(() => resolve(), 50);
    });
  }

  private handleMessage(msg: any) {
    // Responses have `id`
    if (msg.id !== undefined) {
      const id = msg.id;
      const cb = this.pending.get(id);
      if (cb) {
        this.pending.delete(id);
        cb(msg as RPCResponse);
      }
      return;
    }

    // Notifications / requests from server: ignore for now.
  }

  sendRequest(method: string, params: any, timeoutMs = 20000): Promise<RPCResponse> {
    const id = this.nextId++;
    const payload = { jsonrpc: "2.0", id, method, params };
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Timeout waiting for response to ${method}`));
      }, timeoutMs);

      this.pending.set(id, (res: RPCResponse) => {
        clearTimeout(timer);
        resolve(res);
      });

      this.writer.send(payload);
    });
  }

  sendNotification(method: string, params: any) {
    const payload = { jsonrpc: "2.0", method, params };
    this.writer.send(payload);
  }

  async shutdown() {
    try {
      await this.sendRequest("shutdown", null, 5000);
    } catch {
      // ignore
    }
    try {
      this.sendNotification("exit", null);
      this.proc.kill();
    } catch {
      // ignore
    }
  }
}

/* --- Helper: construct file URI --- */

function pathToFileUri(p: string): string {
  // Use URL to ensure proper encoding on Windows/unix
  let absolute = p;
  if (!path.isAbsolute(absolute)) absolute = path.resolve(process.cwd(), absolute);
  const uri = new URL(`file://${absolute}`);
  return uri.href;
}

/* --- CLI behavior --- */

async function main() {
  const argv = process.argv.slice(2);
  if (argv.length < 3) {
    console.error("Usage: node index.js <file> <line> <character> [workspaceRoot]");
    process.exit(2);
  }

  const file = argv[0];
  const line1 = parseInt(argv[1], 10);
  const char1 = parseInt(argv[2], 10);
  const workspaceRoot = argv[3] ? path.resolve(argv[3]) : path.dirname(path.resolve(file));

  if (Number.isNaN(line1) || Number.isNaN(char1)) {
    console.error("line and character must be integers (1-based).");
    process.exit(2);
  }

  let text: string;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch (e) {
    console.error("Failed to read file:", e);
    process.exit(2);
    return;
  }

  const lsp = new MiniLSP();
  try {
    await lsp.start("pyright-langserver", ["--stdio"]);
  } catch (e) {
    console.error("Failed to start pyright-langserver. Is pyright installed? Error:", e);
    process.exit(3);
  }

  // Initialize
  const initParams = {
    processId: process.pid,
    rootUri: pathToFileUri(workspaceRoot),
    capabilities: {},
    workspaceFolders: [{ uri: pathToFileUri(workspaceRoot), name: path.basename(workspaceRoot) }],
    clientInfo: { name: "pyright-helper", version: "0.1.0" },
  };

  try {
    const initResp = await lsp.sendRequest("initialize", initParams, 20000);
    if (initResp.error) {
      console.error("Initialize error:", JSON.stringify(initResp.error, null, 2));
      await lsp.shutdown();
      process.exit(4);
      return;
    }
  } catch (e) {
    console.error("Initialize request failed:", e);
    await lsp.shutdown();
    process.exit(4);
    return;
  }

  // Signal initialized
  lsp.sendNotification("initialized", {});

  // Open the document
  const uri = pathToFileUri(file);
  lsp.sendNotification("textDocument/didOpen", {
    textDocument: {
      uri,
      languageId: "python",
      version: 1,
      text,
    },
  });

  // LSP positions are 0-based
  const position = { line: Math.max(0, line1 - 1), character: Math.max(0, char1 - 1) };

  // Request references
  let refsResp: RPCResponse | null = null;
  try {
    refsResp = await lsp.sendRequest(
      "textDocument/references",
      {
        textDocument: { uri },
        position,
        context: { includeDeclaration: true },
      },
      20000,
    );
  } catch (err) {
    console.error("References request failed:", String(err));
    await lsp.shutdown();
    process.exit(5);
    return;
  }

  if (refsResp && refsResp.result) {
    // Print JSON to stdout for the caller to consume
    console.log(JSON.stringify(refsResp.result, null, 2));
  } else {
    console.log("[]");
  }

  // Clean shutdown
  await lsp.shutdown();
  process.exit(0);
}

if (require.main === module) {
  main().catch((err) => {
    console.error("Unhandled error in pyright helper:", err);
    process.exit(1);
  });
}
