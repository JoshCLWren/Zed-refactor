import * as path from "path";
import * as fs from "fs";
import { spawn, spawnSync } from "child_process";

/**
 * Note about APIs:
 * - Zed's extension API is similar to many editor extension APIs (e.g. VS Code),
 *   but there are small differences. This file implements a best-effort
 *   B1-style extension: it reads the active editor selection, prompts for
 *   method/class names, invokes the project's Python CLI to perform extraction,
 *   then reloads the changed file into the editor buffer.
 *
 * - If the exact host API exposes different namespaces/objects, adjust the
 *   `getEditorApis()` helper to return the correct objects. The code tries to
 *   fall back to the common `vscode`-style names as a baseline.
 */

/**
 * Lightweight host-API adapter that's permissive about where APIs live.
 *
 * The object returned contains:
 * - window: object with `activeTextEditor`, `showInputBox`, `showInformationMessage`, `showErrorMessage`
 * - workspace: object with `applyEdit` (optional) and `openTextDocument`
 * - Position, Range: constructors/classes for text locations (optional)
 *
 * If you are targeting Zed and it exposes a different API, edit this helper.
 */
function getEditorApis(): any {
  // Try to find a VS Code-like API first (commonly used as baseline).
  try {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const vscode = require("vscode");
    return vscode;
  } catch {
    // If `vscode` isn't available, try a global `zed` object (some hosts
    // inject editor API on global). This is a permissive fallback.
    // @ts-ignore
    if (typeof globalThis.zed !== "undefined") {
      // @ts-ignore
      return globalThis.zed;
    }
    // As a last resort, throw a descriptive error when the extension tries to activate.
    throw new Error(
      "Editor API not found. This extension expects a VS Code-like API or a global `zed` API. " +
        "Adjust `getEditorApis()` to use your host's extension API.",
    );
  }
}

/**
 * Convert the editor selection to 1-based start/end line numbers expected by the Python CLI.
 * Accepts either VSCode TextEditor or a host object with similar shape.
 */
function selectionToLineRange(editor: any) {
  if (!editor) return null;

  // VS Code style: editor.selection.start.line (0-based)
  const sel = editor.selection ?? editor.document?.selection ?? null;
  if (
    sel &&
    typeof sel.start?.line === "number" &&
    typeof sel.end?.line === "number"
  ) {
    const start = sel.start.line + 1;
    const end = sel.end.line + 1;
    return { start, end };
  }

  // Some hosts expose selection as { startLine, endLine } or similar:
  if (
    typeof editor.selectionStartLineNumber === "number" &&
    typeof editor.selectionEndLineNumber === "number"
  ) {
    return {
      start: editor.selectionStartLineNumber,
      end: editor.selectionEndLineNumber,
    };
  }

  // If the editor exposes a simple range: {startLine, endLine}
  if (
    typeof editor.startLine === "number" &&
    typeof editor.endLine === "number"
  ) {
    return { start: editor.startLine, end: editor.endLine };
  }

  return null;
}

/**
 * Promisified execFile that collects stdout/stderr.
 */
/**
 * Run a subprocess and optionally stream output to an editor output channel.
 * Uses `spawn` (libuv-backed) and returns collected stdout/stderr plus exit code.
 */
function runProcess(
  cmd: string,
  args: string[],
  cwd?: string,
  outputChannel?: any,
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, {
      cwd: cwd ?? process.cwd(),
      stdio: ["ignore", "pipe", "pipe"],
    });

    let stdout = "";
    let stderr = "";

    // If an output channel is provided, show it and stream output there in addition to buffers.
    if (outputChannel && typeof outputChannel.append === "function") {
      try {
        outputChannel.show(true);
      } catch {
        // ignore if host API differs
      }

      child.stdout?.on("data", (chunk: Buffer | string) => {
        const s = chunk.toString();
        stdout += s;
        try {
          outputChannel.append(s);
        } catch {
          /* ignore */
        }
      });

      child.stderr?.on("data", (chunk: Buffer | string) => {
        const s = chunk.toString();
        stderr += s;
        try {
          outputChannel.append(s);
        } catch {
          /* ignore */
        }
      });
    } else {
      child.stdout?.on("data", (chunk: Buffer | string) => {
        stdout += chunk.toString();
      });

      child.stderr?.on("data", (chunk: Buffer | string) => {
        stderr += chunk.toString();
      });
    }

    child.on("close", (code) => {
      resolve({ code, stdout, stderr });
    });

    child.on("error", (err) => {
      resolve({ code: null, stdout: "", stderr: String(err) });
    });
  });
}

/**
 * Try to detect a usable Python executable on PATH synchronously.
 * Preference order: python3, python, py (Windows).
 */
function detectPythonSync(): string | null {
  // Helper: try to locate a project virtualenv python executable by walking upward.
  function findVenvPython(startDir: string): string | null {
    const candidates = [
      ".venv/bin/python",
      "venv/bin/python",
      "env/bin/python",
      ".venv/bin/python3",
      "venv/bin/python3",
      ".venv/Scripts/python.exe",
      "venv/Scripts/python.exe",
      "env/Scripts/python.exe",
    ];
    let cur = startDir;
    for (let depth = 0; depth < 8; depth++) {
      for (const rel of candidates) {
        const p = path.join(cur, rel);
        try {
          if (fs.existsSync(p)) return p;
        } catch {
          // ignore fs errors
        }
      }
      const parent = path.dirname(cur);
      if (!parent || parent === cur) break;
      cur = parent;
    }
    return null;
  }

  // First prefer a venv located near the extension or the current working directory
  const extBased = findVenvPython(path.resolve(__dirname, "..", ".."));
  if (extBased) return extBased;
  const cwdBased = findVenvPython(process.cwd());
  if (cwdBased) return cwdBased;

  // Fall back to probing common Python executables on PATH
  const candidates = ["python3", "python", "py"];
  for (const exe of candidates) {
    try {
      const res = spawnSync(exe, ["--version"], { encoding: "utf8" });
      if (
        res &&
        typeof res.status === "number" &&
        res.status === 0 &&
        (res.stdout || res.stderr)
      ) {
        return exe;
      }
    } catch {
      // ignore and try next
    }
  }
  return null;
}

/**
 * Replace the entire buffer of the active editor with `newText`.
 * This uses a VS Code-like `TextEditor.edit` API when available; otherwise
 * it falls back to closing and reopening the document if the host provides that.
 */
async function replaceEditorBuffer(
  api: any,
  editor: any,
  newText: string,
): Promise<void> {
  // Try VS Code-style edit
  try {
    if (editor && typeof editor.edit === "function") {
      await editor.edit((editBuilder: any) => {
        const doc = editor.document;
        const start = new api.Position(0, 0);
        const lastLine = doc.lineCount - 1;
        const end = new api.Position(
          lastLine,
          doc.lineAt(lastLine).text.length,
        );
        editBuilder.replace(new api.Range(start, end), newText);
      });
      return;
    }
  } catch (e) {
    // ignore and try fallback
  }

  // Fallback: write file to disk and instruct host to reopen/refresh the document
  try {
    const filePath =
      editor.document.uri?.fsPath ?? editor.document.fileName ?? null;
    if (filePath) {
      fs.writeFileSync(filePath, newText, "utf8");
      // Attempt to tell the host to reload the file
      if (
        api.workspace &&
        typeof api.workspace.openTextDocument === "function"
      ) {
        const doc = await api.workspace.openTextDocument(filePath);
        if (api.window && typeof api.window.showTextDocument === "function") {
          await api.window.showTextDocument(doc, { preview: false });
        }
      }
      return;
    }
  } catch (e) {
    // Nothing else we can do here
  }

  throw new Error("Unable to replace editor buffer: unsupported host API");
}

/**
 * Command handler for `refactor.extractMethod`.
 *
 * Steps:
 * 1. Get active editor and selection lines.
 * 2. Prompt for method name (required) and optional class name.
 * 3. Compute path to the project's `refactor_toolkit.py`.
 * 4. Spawn `python <tool> extract <file> <start> <end> <method> [--class ClassName]`.
 * 5. On success, read the modified file and replace the editor buffer.
 */
/**
 * Utility: detect whether selected text references `self`, `cls`, or neither.
 * Returns one of "self", "cls", or "none".
 */
function detectSelfOrCls(selectedLines: string[]): "self" | "cls" | "none" {
  const joined = selectedLines.join("\n");
  if (/\bself\b/.test(joined)) return "self";
  if (/\bcls\b/.test(joined)) return "cls";
  return "none";
}

/**
 * Simple line-based diff generator used for previewing changes.
 * Produces a compact diff-like output suitable for the output channel.
 * This is intentionally minimal (not a full unified diff).
 */
function simpleDiff(oldText: string, newText: string): string {
  const oldLines = oldText.split(/\r?\n/);
  const newLines = newText.split(/\r?\n/);
  const max = Math.max(oldLines.length, newLines.length);
  const out: string[] = [];
  for (let i = 0; i < max; i++) {
    const a = oldLines[i];
    const b = newLines[i];
    if (a === b) continue;
    out.push(`@@ line ${i + 1}`);
    out.push(`- ${a ?? ""}`);
    out.push(`+ ${b ?? ""}`);
    // early truncation guard
    if (out.length > 300) {
      out.push("... diff truncated ...");
      break;
    }
  }
  return out.join("\n");
}

interface SymbolInfo {
  name: string;
  type: "function" | "class" | "variable";
}

/**
 * Detect the symbol at a given cursor position in the editor.
 * Returns the symbol name and type (function/class/variable) if found.
 */
function detectSymbolAtCursor(editor: any): SymbolInfo | null {
  if (!editor || !editor.document) return null;

  const doc = editor.document;
  const text = doc.getText();
  const lines = text.split(/\r?\n/);

  const position = editor.selection?.active ?? editor.cursor;
  if (!position || typeof position.line !== "number") return null;

  const lineIndex = position.line;
  if (lineIndex < 0 || lineIndex >= lines.length) return null;

  const line = lines[lineIndex];
  const charPos = position.character ?? 0;

  const wordMatch = line.match(/\b[a-zA-Z_][a-zA-Z0-9_]*/g);
  if (!wordMatch) return null;

  let foundWord: string | null = null;
  let wordStart = 0;
  let wordEnd = 0;

  for (const match of wordMatch) {
    const idx = line.indexOf(match, wordEnd);
    if (idx !== -1) {
      wordStart = idx;
      wordEnd = idx + match.length;
      if (charPos >= wordStart && charPos <= wordEnd) {
        foundWord = match;
        break;
      }
    }
  }

  if (!foundWord) return null;

  const symbolName = foundWord;

  const functionDefPattern = new RegExp(`^\\s*def\\s+${symbolName}\\b`);
  const classDefPattern = new RegExp(`^\\s*class\\s+${symbolName}\\b`);
  const classMethodPattern = new RegExp(`^\\s*def\\s+${symbolName}\\b.*:\\s*(?:#|"""|''')`);
  const importPattern = new RegExp(`^\\s*from\\s+.*\\s+import\\s+.*\\b${symbolName}\\b|^\\s*import\\s+.*\\b${symbolName}\\b`);

  if (functionDefPattern.test(line)) {
    return { name: symbolName, type: "function" };
  }

  if (classDefPattern.test(line)) {
    return { name: symbolName, type: "class" };
  }

  for (let i = lineIndex - 1; i >= 0; i--) {
    const checkLine = lines[i];
    if (functionDefPattern.test(checkLine)) {
      return { name: symbolName, type: "function" };
    }
    if (classDefPattern.test(checkLine)) {
      return { name: symbolName, type: "variable" };
    }
    if (importPattern.test(checkLine)) {
      return { name: symbolName, type: "variable" };
    }
    if (/^\\s*(?:class|def)\\b/.test(checkLine)) {
      break;
    }
    if (/^\\S/.test(checkLine) && checkLine.trim().length > 0) {
      break;
    }
  }

  const callPattern = new RegExp(`\\b${symbolName}\\s*\\(`);
  if (callPattern.test(line)) {
    return { name: symbolName, type: "function" };
  }

  return { name: symbolName, type: "variable" };
}

async function showParamEditor(
  api: any,
  suggested: string[],
  methodText?: string | null,
  methodName?: string,
): Promise<string[] | null> {
  // Lightweight interactive parameter editor using QuickPick + InputBox loops.
  // Supported actions: Add, Rename, Remove, Move Up, Move Down, Reset to suggested, Accept, Cancel.
  // Returns final param list (array of strings) or `null` if the user cancelled (which should trigger CLI fallback).
  let params = Array.isArray(suggested) ? suggested.slice() : [];

  // Helper to present the main action menu and current signature preview.
  const makeSignature = () =>
    `${methodName ?? "method"}(${params.length > 0 ? params.join(", ") : ""})`;

  while (true) {
    const placeHolder = `Parameters: ${makeSignature()} — choose an action or Accept/Cancel`;
    const actions = [
      "➕ Add parameter",
      "✏️ Rename parameter",
      "🗑️ Remove parameter",
      "⬆️ Move parameter up",
      "⬇️ Move parameter down",
      "🔁 Reset to suggested",
      "✅ Accept",
      "✖ Cancel",
    ];

    const pick = await api.window.showQuickPick?.(actions, {
      placeHolder,
    });

    if (!pick || pick === "✖ Cancel") {
      return null;
    }

    if (pick === "✅ Accept") {
      // Return a trimmed list with non-empty entries.
      return params.map((p) => p.trim()).filter((p) => p.length > 0);
    }

    if (pick === "🔁 Reset to suggested") {
      params = Array.isArray(suggested) ? suggested.slice() : [];
      continue;
    }

    if (pick === "➕ Add parameter") {
      const newParam = await api.window.showInputBox?.({
        prompt: "Enter parameter (e.g. name or name=default)",
        placeHolder: "param or param=default",
      });
      if (typeof newParam === "string" && newParam.trim().length > 0) {
        params.push(newParam.trim());
      }
      continue;
    }

    // The following actions operate on an existing parameter: select one first.
    if (params.length === 0) {
      await api.window.showInformationMessage?.(
        "No parameters to modify. Use 'Add parameter' first.",
      );
      continue;
    }

    if (pick === "✏️ Rename parameter") {
      const toRename = await api.window.showQuickPick?.(params, {
        placeHolder: "Select parameter to rename",
      });
      if (!toRename) continue;
      const newName = await api.window.showInputBox?.({
        prompt: `New name for '${toRename}'`,
        value: toRename,
      });
      if (typeof newName === "string" && newName.trim().length > 0) {
        const idx = params.indexOf(toRename);
        if (idx >= 0) params[idx] = newName.trim();
      }
      continue;
    }

    if (pick === "🗑️ Remove parameter") {
      const toRemove = await api.window.showQuickPick?.(params, {
        placeHolder: "Select parameter to remove",
      });
      if (!toRemove) continue;
      params = params.filter((p) => p !== toRemove);
      continue;
    }

    if (pick === "⬆️ Move parameter up") {
      const toMove = await api.window.showQuickPick?.(params, {
        placeHolder: "Select parameter to move up",
      });
      if (!toMove) continue;
      const i = params.indexOf(toMove);
      if (i > 0) {
        [params[i - 1], params[i]] = [params[i], params[i - 1]];
      }
      continue;
    }

    if (pick === "⬇️ Move parameter down") {
      const toMove = await api.window.showQuickPick?.(params, {
        placeHolder: "Select parameter to move down",
      });
      if (!toMove) continue;
      const i = params.indexOf(toMove);
      if (i >= 0 && i < params.length - 1) {
        [params[i], params[i + 1]] = [params[i + 1], params[i]];
      }
      continue;
    }
  }
}

export async function activate(context: any) {
  const api = getEditorApis();

  const registerCommand = (
    id: string,
    handler: (...args: any[]) => Promise<void>,
  ) => {
    // VS Code style: returns a Disposable
    if (
      api &&
      api.commands &&
      typeof api.commands.registerCommand === "function"
    ) {
      const disposable = api.commands.registerCommand(id, handler);
      context.subscriptions.push(disposable);
      return;
    }

    // Host might offer a different registration mechanism; attempt common patterns
    if (typeof api.registerCommand === "function") {
      api.registerCommand(id, handler);
      return;
    }

    // If we can't register, throw a helpful error
    throw new Error(
      "Unable to register command: no known registration API on host",
    );
  };

  registerCommand("refactor.extractMethod", async () => {
    try {
      const editor =
        api.window?.activeTextEditor ?? api.activeTextEditor ?? null;
      if (!editor) {
        api.window?.showErrorMessage?.("No active editor found.");
        return;
      }

      const doc = editor.document ?? editor.document ?? null;
      const filePath = doc?.uri?.fsPath ?? doc?.fileName ?? null;
      if (!filePath) {
        api.window?.showErrorMessage?.(
          "Could not determine file path of active document.",
        );
        return;
      }

      const range = selectionToLineRange(editor);
      if (!range) {
        api.window?.showErrorMessage?.(
          "Select a block of code in the editor to extract.",
        );
        return;
      }

      const methodName = await api.window.showInputBox?.({
        prompt: "Enter name for the new method",
        placeHolder: "new_method_name",
        validateInput: (value: string) =>
          !value || !value.trim() ? "Method name is required" : null,
      });

      if (!methodName) {
        api.window?.showInformationMessage?.("Extract method cancelled.");
        return;
      }

      // Optional: ask for class name
      const className = await api.window.showInputBox?.({
        prompt:
          "(Optional) Class name to insert the new method into (leave empty for module-level)",
        placeHolder: "MyClass (optional)",
      });

      // Compute path to refactor_toolkit.py relative to this extension's dist folder.
      // __dirname will point to the compiled `dist` directory at runtime.
      // Walk up two levels from dist to repo root and then to refactor_toolkit.py
      const toolPath = path.resolve(
        __dirname,
        "..",
        "..",
        "refactor_toolkit.py",
      );

      // Determine CLI path (prefer repo-local refactor_toolkit.py)
      let cliPath = path.resolve(__dirname, "..", "..", "refactor_toolkit.py");
      if (!fs.existsSync(cliPath)) {
        const alt = path.resolve(
          __dirname,
          "..",
          "..",
          "..",
          "refactor_toolkit.py",
        );
        if (fs.existsSync(alt)) {
          cliPath = alt;
        } else {
          const rootGuess = path.resolve(process.cwd(), "refactor_toolkit.py");
          if (fs.existsSync(rootGuess)) {
            cliPath = rootGuess;
          }
        }
      }

      // Prepare spawn arguments (python <cliPath> extract ...)
      const baseArgs = [
        cliPath,
        "extract",
        filePath,
        String(range.start),
        String(range.end),
        methodName,
      ];
      if (className && className.trim().length > 0) {
        baseArgs.push("--class", className.trim());
      }

      // Create an output channel (if host supports it) so users can see CLI progress and errors
      const outputChannel = api.window?.createOutputChannel
        ? api.window.createOutputChannel("Refactor Toolkit")
        : null;
      if (outputChannel && typeof outputChannel.appendLine === "function") {
        outputChannel.appendLine(`Running: ${baseArgs.join(" ")}`);
      }

      // Detect Python executable, prefer configured python path from extension settings if present
      let configuredPython: string | undefined = undefined;
      try {
        const conf =
          api.workspace && typeof api.workspace.getConfiguration === "function"
            ? api.workspace.getConfiguration("refactorExtract")
            : null;
        if (conf && typeof conf.get === "function") {
          const v = conf.get("pythonPath");
          if (typeof v === "string" && v.trim()) configuredPython = v.trim();
        }
      } catch {
        configuredPython = undefined;
      }
      const detectedPython =
        configuredPython && configuredPython.length > 0
          ? configuredPython
          : detectPythonSync() || "python";

      // Ask the project's CLI to analyze the selection first and suggest parameters/method text.
      // We call the CLI with `--analyze` (non-destructive) and allow the user to edit the inferred param list.
      let cliSuggestedParams: string[] | null = null;
      let cliSuggestedMethodText: string | null = null;
      try {
        const analyzeArgs = [...baseArgs, "--analyze"];
        const analyzeRes = await runProcess(
          detectedPython,
          analyzeArgs,
          path.resolve(__dirname, "..", ".."),
          outputChannel,
        );
        if (analyzeRes && analyzeRes.code === 0 && analyzeRes.stdout) {
          try {
            // CLI prints JSON; parse the stdout or the last line containing JSON
            const out = analyzeRes.stdout.trim();
            let parsed = null;
            try {
              parsed = JSON.parse(out);
            } catch {
              // If there's logging, try parsing last non-empty line as JSON
              const lines = out
                .split(/\r?\n/)
                .map((l) => l.trim())
                .filter(Boolean);
              parsed = lines.length
                ? JSON.parse(lines[lines.length - 1])
                : null;
            }
            if (parsed) {
              if (Array.isArray(parsed.params))
                cliSuggestedParams = parsed.params;
              if (typeof parsed.method_text === "string")
                cliSuggestedMethodText = parsed.method_text;
            }
          } catch (e) {
            outputChannel?.appendLine?.(
              `CLI analysis parse error: ${String(e)}`,
            );
          }
        } else {
          outputChannel?.appendLine?.(
            `CLI analysis failed: ${analyzeRes?.stderr || analyzeRes?.stdout || "<no output>"}`,
          );
        }
      } catch (e) {
        outputChannel?.appendLine?.(`CLI analysis error: ${String(e)}`);
      }

      // If CLI suggested parameters, use a structured QuickPick-based editor to let the user
      // reorder, rename, add, or remove parameters. If the user cancels, fallback to the CLI.
      let userApprovedParams: string[] | null = null;
      if (cliSuggestedParams && cliSuggestedParams.length > 0) {
        // Launch the interactive param editor. It returns `null` when the user cancels,
        // an array of params when accepted.
        try {
          const finalParams = await showParamEditor(
            api,
            cliSuggestedParams,
            cliSuggestedMethodText,
            methodName,
          );
          if (finalParams === null) {
            // User cancelled the structured editor => run CLI fallback
            userApprovedParams = null;
          } else {
            userApprovedParams = finalParams;
          }
        } catch (e) {
          // If anything goes wrong with the editor, fall back to the simple comma prompt approach.
          const defaultVal = cliSuggestedParams.join(", ");
          const edited = await api.window.showInputBox?.({
            prompt:
              "Inferred parameters for extracted method (edit comma-separated list or leave empty for none). Cancel to run CLI instead.",
            value: defaultVal,
          });
          if (typeof edited === "string") {
            userApprovedParams = edited
              .split(",")
              .map((s) => s.trim())
              .filter((s) => s.length > 0);
          } else {
            userApprovedParams = null;
          }
        }
      } else if (
        cliSuggestedParams !== null &&
        cliSuggestedParams.length === 0
      ) {
        // CLI explicitly suggested no params
        userApprovedParams = [];
      } else {
        // CLI gave no suggestion; leave null so native heuristics will run as before
        userApprovedParams = undefined as unknown as string[] | null;
      }

      // Attempt a native in-editor extraction first (smart, PyCharm-like heuristics).
      // If native extraction cannot be safely applied we fall back to running the CLI.
      try {
        const doc = editor.document;
        // Attempt a capable native extraction:
        // - Preserve relative indentation within the extracted block
        // - Support inserting the new method into a specified or detected class
        // - Detect usages of `self`/`cls` and add `self`/`@classmethod`/`@staticmethod` appropriately
        // - Present a preview/diff and ask for confirmation before applying
        const fullText = doc.getText();
        const lines = fullText.split(/\r?\n/);
        const selStartIdx = Math.max(0, range.start - 1);
        const selEndIdx = Math.max(0, range.end - 1); // inclusive
        const selectedLines = lines.slice(selStartIdx, selEndIdx + 1);
        const selectedText = selectedLines.join("\n");

        // Determine smallest leading indent among non-empty selected lines.
        const leadingLengths = selectedLines
          .filter((ln: string) => ln.trim().length > 0)
          .map((ln: string) => {
            const m = ln.match(/^([ \t]*)/);
            return m ? m[1].length : 0;
          });
        const commonLeading =
          leadingLengths.length > 0 ? Math.min(...leadingLengths) : 0;
        const commonIndent = selectedLines.every((l: string) => l.trim() === "")
          ? 0
          : commonLeading;

        // Helpers
        const makeIndent = (n: number) => " ".repeat(n);
        const detectUsesSelf = /\bself\b/.test(selectedText);
        const detectUsesCls = /\bcls\b/.test(selectedText);
        const detectUsesGlobals = /\b[A-Z_][A-Z0-9_]*\b/.test(selectedText); // rough heuristic for constants/classes

        // If selection contains only left-aligned text (module-level) OR we were given a class target,
        // attempt native edit. If selection is indented but no class is found and no className provided,
        // skip native to avoid corrupting context -- CLI fallback will handle complex cases.
        const selectionHasNonEmptyIndentedLine = selectedLines.some(
          (ln: string) => ln.trim().length > 0 && /^[ \t]+/.test(ln),
        );

        // Find class insertion point if needed (and capture decorators/docstring)
        let insertAsClassMethod = false;
        let classInsertIndex = -1;
        let classIndentLevel = 0;
        let classDefLineIndex = -1;
        let classDecoratorsStart = -1;
        let classBodyStart = -1;
        if (className && className.trim().length > 0) {
          const clsRe = new RegExp(`^([ \\t]*)class\\s+${className}\\b.*:`);
          for (let i = 0; i < lines.length; i++) {
            const m = lines[i].match(clsRe);
            if (m) {
              classDefLineIndex = i;
              classIndentLevel = m[1] ? m[1].length : 0;
              // set tentative insertion just after class header; we'll refine below
              classInsertIndex = i + 1;
              insertAsClassMethod = true;
              break;
            }
          }
        } else if (selectionHasNonEmptyIndentedLine) {
          // Try to heuristically detect an enclosing class above the selection.
          for (let i = selStartIdx - 1; i >= 0; i--) {
            const m = lines[i].match(/^([ \t]*)class\s+([A-Za-z0-9_]+)\b.*:/);
            if (m) {
              classDefLineIndex = i;
              classIndentLevel = m[1] ? m[1].length : 0;
              classInsertIndex = i + 1;
              insertAsClassMethod = true;
              break;
            }
            // Stop search if we hit a top-level line (no indent) that's not a class before the selection
            if (/^\S/.test(lines[i])) break;
          }
        }

        if (insertAsClassMethod && classDefLineIndex >= 0) {
          // Walk up to include any decorators immediately above the class
          classDecoratorsStart = classDefLineIndex;
          for (let i = classDefLineIndex - 1; i >= 0; i--) {
            if (/^\s*@/.test(lines[i])) {
              classDecoratorsStart = i;
              continue;
            }
            if (/^\s*$/.test(lines[i])) {
              // continue across blank lines
              classDecoratorsStart = i;
              continue;
            }
            break;
          }

          // Skip class header and any possible docstring to find correct insertion point in class body
          let idx = classDefLineIndex + 1;
          // skip possible leading blank lines, decorators already handled, then a docstring if present
          while (idx < lines.length) {
            const ln = lines[idx];
            const leading = (ln.match(/^([ \t]*)/) || ["", ""])[1].length;
            if (ln.trim().length === 0) {
              idx++;
              continue;
            }
            // A triple-quoted docstring at top of class
            if (/^\s*(?:'|'') {0,2}"""|^\s*(?:'|'') {0,2}'''/.test(ln)) {
              // attempt to find end of docstring
              const quote = ln.trim().slice(0, 3);
              idx++;
              while (idx < lines.length && !lines[idx].includes(quote)) idx++;
              idx++;
              break;
            }
            // If line is indented greater than class header, it's part of body; stop scanning here.
            if (leading > classIndentLevel) {
              break;
            }
            break;
          }
          classInsertIndex = idx;
          classBodyStart = idx;

          // Decide method signature/decorators (prefer CLI-suggested params when available)
          let methodDecorator = "";
          let methodSignature = "";
          const cliParams =
            typeof userApprovedParams !== "undefined" &&
            userApprovedParams !== null
              ? userApprovedParams
              : null;

          if (cliParams && cliParams.length > 0) {
            // If CLI suggested 'cls' and selection doesn't reference 'self', prefer classmethod
            if (cliParams.includes("cls") && !detectUsesSelf) {
              methodDecorator = `${makeIndent(classIndentLevel + 4)}@classmethod`;
              const rest = cliParams.filter((p) => p !== "cls").join(", ");
              methodSignature = `${makeIndent(classIndentLevel + 4)}def ${methodName}(cls${rest ? ", " + rest : ""}):`;
            } else {
              // Use CLI params directly. If 'self' is among them it will appear in the signature as requested.
              methodSignature = `${makeIndent(classIndentLevel + 4)}def ${methodName}(${cliParams.join(", ")}):`;
            }
          } else {
            // No CLI params to use — fall back to local heuristics
            if (detectUsesCls && !detectUsesSelf) {
              methodDecorator = `${makeIndent(classIndentLevel + 4)}@classmethod`;
              methodSignature = `${makeIndent(classIndentLevel + 4)}def ${methodName}(cls):`;
            } else if (!detectUsesSelf && !detectUsesCls) {
              methodDecorator = `${makeIndent(classIndentLevel + 4)}@staticmethod`;
              methodSignature = `${makeIndent(classIndentLevel + 4)}def ${methodName}():`;
            } else {
              // Default to instance method with `self`
              methodSignature = `${makeIndent(classIndentLevel + 4)}def ${methodName}(self):`;
            }
          }

          // Build method body lines: strip commonIndent and re-indent
          const methodLines: string[] = [];
          if (methodDecorator) methodLines.push(methodDecorator);
          methodLines.push(methodSignature);
          if (selectedLines.every((l: string) => l.trim() === "")) {
            methodLines.push(`${makeIndent(classIndentLevel + 8)}pass`);
          } else {
            for (const l of selectedLines as string[]) {
              const trimmed = l.substring(commonIndent);
              methodLines.push(`${makeIndent(classIndentLevel + 8)}${trimmed}`);
            }
          }

          // Replace the selection with a call expression appropriate for class context
          // If we inserted as staticmethod: call as `ClassName.method()` or `self.method()` depending on selection context.
          // We conservatively use `self.` call when the selection was inside an instance method.
          let callPrefix = "";
          if (detectUsesSelf) callPrefix = "self.";
          else if (methodDecorator && methodDecorator.includes("classmethod"))
            callPrefix = "cls.";
          else callPrefix = `${className ? className + "." : ""}`;

          const callLine = `${makeIndent(selectedLines[0] ? (selectedLines[0].match(/^([ \t]*)/) || ["", ""])[1].length : 0)}${callPrefix}${methodName}()`;

          // Build the proposed new text: insert method into class body and replace selection with a call
          const newLines = [
            ...lines.slice(0, classInsertIndex),
            // ensure a blank line before method for PEP8
            ...(classInsertIndex > 0 &&
            lines[classInsertIndex - 1].trim() !== ""
              ? [""]
              : []),
            ...methodLines,
            "",
            ...lines.slice(classInsertIndex, selStartIdx),
            callLine,
            ...lines.slice(selEndIdx + 1),
          ];
          const newText = newLines.join("\n");

          // Compute a tiny preview/diff
          const oldText = fullText;
          const oldLines = oldText.split(/\r?\n/);
          const newTextLines = newText.split(/\r?\n/);
          const diffLines: string[] = [];
          diffLines.push(`--- before: ${path.basename(filePath)}`);
          diffLines.push(`+++ after: ${path.basename(filePath)}`);
          const maxLen = Math.max(oldLines.length, newTextLines.length);
          for (let i = 0; i < maxLen; i++) {
            const a = oldLines[i] ?? "";
            const b = newTextLines[i] ?? "";
            if (a === b) continue;
            diffLines.push(`@@ line ${i + 1}`);
            diffLines.push(`- ${a}`);
            diffLines.push(`+ ${b}`);
            // limit diff size for preview
            if (diffLines.length > 200) {
              diffLines.push("... diff truncated ...");
              break;
            }
          }
          const preview = diffLines.join("\n");

          // Show preview to user and ask for confirmation (PyCharm shows diff and a confirm)
          outputChannel?.appendLine?.("Preview of native extract:");
          outputChannel?.appendLine?.(preview);

          // If the extracted block contains return statements, prompt the user
          // for how to handle them (assignment, return, or discard).
          const hasReturn = /\breturn\b/.test(selectedText);

          // Present different flows depending on whether a return is present
          if (hasReturn) {
            const returnPick = await api.window.showQuickPick?.(
              [
                "Assign return to a variable",
                "Wrap call in `return`",
                "Discard return (call only)",
                "Run CLI instead",
                "Cancel",
              ],
              {
                placeHolder:
                  "The selected code contains `return`. How should the returned value be handled at the call site?",
              },
            );

            if (!returnPick || returnPick === "Cancel") {
              api.window?.showInformationMessage?.("Extract method cancelled.");
              return;
            }

            if (returnPick === "Run CLI instead") {
              // fall through to CLI fallback below
            } else {
              // Determine call indentation prefix for the call site
              const callIndentMatch =
                selectedLines[0] && selectedLines[0].match(/^([ \t]*)/);
              const callIndentStr = callIndentMatch ? callIndentMatch[1] : "";

              // Compute the appropriate call line according to user's choice
              let callReplacement = "";
              if (returnPick === "Assign return to a variable") {
                // Prompt for variable name
                const varName = await api.window.showInputBox?.({
                  prompt: "Variable name to assign returned value to",
                  placeHolder: "result",
                  value: "result",
                  validateInput: (v: string) =>
                    !v || !v.trim() ? "Variable name required" : null,
                });
                if (!varName) {
                  api.window?.showInformationMessage?.(
                    "Extract method cancelled.",
                  );
                  return;
                }
                callReplacement = `${callIndentStr}${varName} = ${callPrefix}${methodName}()`;
              } else if (returnPick === "Wrap call in `return`") {
                callReplacement = `${callIndentStr}return ${callPrefix}${methodName}()`;
              } else {
                // Discard return: call without assignment/return
                callReplacement = `${callIndentStr}${callPrefix}${methodName}()`;
              }

              // Rebuild newText inserting callReplacement at the selection location
              const beforeInsert = [
                ...lines.slice(0, classInsertIndex),
                ...(classInsertIndex > 0 &&
                lines[classInsertIndex - 1].trim() !== ""
                  ? [""]
                  : []),
                ...methodLines,
                "",
                ...lines.slice(classInsertIndex, selStartIdx),
              ];
              const afterInsert = lines.slice(selEndIdx + 1);
              const newLinesWithCall = [
                ...beforeInsert,
                callReplacement,
                ...afterInsert,
              ];
              const newTextWithCall = newLinesWithCall.join("\n");

              // Show a preview of the resulting change for final confirmation
              outputChannel?.appendLine?.(
                "Preview of native extract (with return handling):",
              );
              outputChannel?.appendLine?.(
                simpleDiff(fullText, newTextWithCall),
              );

              const finalPick = await api.window.showQuickPick?.(
                ["Apply changes", "Run CLI instead", "Cancel"],
                {
                  placeHolder:
                    "Apply these changes, run CLI instead, or cancel?",
                },
              );

              if (!finalPick || finalPick === "Cancel") {
                api.window?.showInformationMessage?.(
                  "Extract method cancelled.",
                );
                return;
              }
              if (finalPick === "Run CLI instead") {
                // fall through to CLI fallback below
              } else {
                const applied = await editor.edit((eb: any) => {
                  const startPos = new api.Position(0, 0);
                  const lastLine = doc.lineCount - 1;
                  const endPos = new api.Position(
                    lastLine,
                    doc.lineAt(lastLine).text.length,
                  );
                  eb.replace(new api.Range(startPos, endPos), newTextWithCall);
                });
                if (applied) {
                  outputChannel?.appendLine(
                    "Native extract applied (class method)",
                  );
                  api.window?.showInformationMessage?.(
                    `Extracted method '${methodName}' into class '${className || "<detected>"}' (native).`,
                  );
                  return;
                } else {
                  outputChannel?.appendLine(
                    "Native extract edit failed; falling back to CLI.",
                  );
                }
              }
            }
          } else {
            const pick = await api.window.showQuickPick?.(
              ["Apply changes", "Run CLI instead", "Cancel"],
              { placeHolder: "Apply native refactor, run CLI, or cancel?" },
            );

            if (!pick || pick === "Cancel") {
              api.window?.showInformationMessage?.("Extract method cancelled.");
              return;
            }

            if (pick === "Run CLI instead") {
              // Fall through to CLI fallback below
            } else {
              // Apply the edit as a single editor edit
              const applied = await editor.edit((eb: any) => {
                const startPos = new api.Position(0, 0);
                const lastLine = doc.lineCount - 1;
                const endPos = new api.Position(
                  lastLine,
                  doc.lineAt(lastLine).text.length,
                );
                eb.replace(new api.Range(startPos, endPos), newText);
              });
              if (applied) {
                outputChannel?.appendLine(
                  "Native extract applied (class method)",
                );
                api.window?.showInformationMessage?.(
                  `Extracted method '${methodName}' into class '${className || "<detected>"}' (native).`,
                );
                return;
              } else {
                outputChannel?.appendLine(
                  "Native extract edit failed; falling back to CLI.",
                );
              }
            }
          }
        } else if (!selectionHasNonEmptyIndentedLine) {
          // Module-level extraction: remove common leading indentation from selection and re-indent inside new def
          const methodLines: string[] = [];
          const moduleCliParams =
            typeof userApprovedParams !== "undefined" &&
            userApprovedParams !== null &&
            userApprovedParams.length > 0
              ? userApprovedParams.join(", ")
              : "";
          methodLines.push(
            moduleCliParams
              ? `def ${methodName}(${moduleCliParams}):`
              : `def ${methodName}():`,
          );
          if (selectedLines.every((l: string) => l.trim() === "")) {
            methodLines.push("    pass");
          } else {
            for (const l of selectedLines as string[]) {
              const trimmed = l.substring(commonIndent);
              methodLines.push("    " + trimmed);
            }
          }

          // Build new file text with the method inserted above selection and a call in-place
          const before = lines.slice(0, selStartIdx);
          const after = lines.slice(selEndIdx + 1);
          const callLine = `${methodName}()`;
          const newLines = [...before, ...methodLines, "", callLine, ...after];
          const newText = newLines.join("\n");

          // Create preview diff
          const oldText = fullText;
          const oldLines = oldText.split(/\r?\n/);
          const newTextLines = newText.split(/\r?\n/);
          const diffLines: string[] = [];
          diffLines.push(`--- before: ${path.basename(filePath)}`);
          diffLines.push(`+++ after: ${path.basename(filePath)}`);
          const maxLen = Math.max(oldLines.length, newTextLines.length);
          for (let i = 0; i < maxLen; i++) {
            const a = oldLines[i] ?? "";
            const b = newTextLines[i] ?? "";
            if (a === b) continue;
            diffLines.push(`@@ line ${i + 1}`);
            diffLines.push(`- ${a}`);
            diffLines.push(`+ ${b}`);
            if (diffLines.length > 200) {
              diffLines.push("... diff truncated ...");
              break;
            }
          }
          const preview = diffLines.join("\n");
          outputChannel?.appendLine?.("Preview of native extract:");
          outputChannel?.appendLine?.(preview);

          // Handle return statements in module-level extraction similarly:
          const hasReturn = /\breturn\b/.test(selectedText);

          if (hasReturn) {
            const returnPick = await api.window.showQuickPick?.(
              [
                "Assign return to a variable",
                "Wrap call in `return`",
                "Discard return (call only)",
                "Run CLI instead",
                "Cancel",
              ],
              {
                placeHolder:
                  "The selected code contains `return`. How should the returned value be handled at the call site?",
              },
            );

            if (!returnPick || returnPick === "Cancel") {
              api.window?.showInformationMessage?.("Extract method cancelled.");
              return;
            }

            if (returnPick === "Run CLI instead") {
              // fall through to CLI below
            } else {
              // Compute call indentation prefix for the module-level call site
              const callIndentMatch =
                selectedLines[0] && selectedLines[0].match(/^([ \t]*)/);
              const callIndentStr = callIndentMatch ? callIndentMatch[1] : "";

              let callReplacement = "";
              if (returnPick === "Assign return to a variable") {
                const varName = await api.window.showInputBox?.({
                  prompt: "Variable name to assign returned value to",
                  placeHolder: "result",
                  value: "result",
                  validateInput: (v: string) =>
                    !v || !v.trim() ? "Variable name required" : null,
                });
                if (!varName) {
                  api.window?.showInformationMessage?.(
                    "Extract method cancelled.",
                  );
                  return;
                }
                callReplacement = `${callIndentStr}${varName} = ${methodName}()`;
              } else if (returnPick === "Wrap call in `return`") {
                callReplacement = `${callIndentStr}return ${methodName}()`;
              } else {
                callReplacement = `${callIndentStr}${methodName}()`;
              }

              // Build new text with the chosen call replacement
              const before = lines.slice(0, selStartIdx);
              const after = lines.slice(selEndIdx + 1);
              const newLinesWithCall = [
                ...before,
                ...methodLines,
                "",
                callReplacement,
                ...after,
              ];
              const newTextWithCall = newLinesWithCall.join("\n");

              outputChannel?.appendLine?.(
                "Preview of native extract (with return handling):",
              );
              outputChannel?.appendLine?.(
                simpleDiff(fullText, newTextWithCall),
              );

              const finalPick = await api.window.showQuickPick?.(
                ["Apply changes", "Run CLI instead", "Cancel"],
                { placeHolder: "Apply these changes, run CLI, or cancel?" },
              );

              if (!finalPick || finalPick === "Cancel") {
                api.window?.showInformationMessage?.(
                  "Extract method cancelled.",
                );
                return;
              }
              if (finalPick === "Run CLI instead") {
                // fall through to CLI below
              } else {
                const applied = await editor.edit((eb: any) => {
                  const startPos = new api.Position(0, 0);
                  const lastLine = doc.lineCount - 1;
                  const endPos = new api.Position(
                    lastLine,
                    doc.lineAt(lastLine).text.length,
                  );
                  eb.replace(new api.Range(startPos, endPos), newTextWithCall);
                });
                if (applied) {
                  outputChannel?.appendLine(
                    "Native extract applied (module-level)",
                  );
                  api.window?.showInformationMessage?.(
                    `Extracted method '${methodName}' (native).`,
                  );
                  return;
                } else {
                  outputChannel?.appendLine(
                    "Native extract edit failed; falling back to CLI.",
                  );
                }
              }
            }
          } else {
            const pick = await api.window.showQuickPick?.(
              ["Apply changes", "Run CLI instead", "Cancel"],
              { placeHolder: "Apply native refactor, run CLI, or cancel?" },
            );

            if (!pick || pick === "Cancel") {
              api.window?.showInformationMessage?.("Extract method cancelled.");
              return;
            }

            if (pick === "Run CLI instead") {
              // fall through to CLI below
            } else {
              const applied = await editor.edit((eb: any) => {
                const startPos = new api.Position(0, 0);
                const lastLine = doc.lineCount - 1;
                const endPos = new api.Position(
                  lastLine,
                  doc.lineAt(lastLine).text.length,
                );
                eb.replace(new api.Range(startPos, endPos), newText);
              });
              if (applied) {
                outputChannel?.appendLine(
                  "Native extract applied (module-level)",
                );
                api.window?.showInformationMessage?.(
                  `Extracted method '${methodName}' (native).`,
                );
                return;
              } else {
                outputChannel?.appendLine(
                  "Native extract edit failed; falling back to CLI.",
                );
              }
            }
          }
        }
        // Otherwise, fall back to CLI for complex cases.
      } catch (nativeErr) {
        // If anything goes wrong during native attempt, fall back to CLI below.
        outputChannel?.appendLine?.(
          `Native extraction skipped/failed: ${String(nativeErr)}`,
        );
      }

      // Fallback: run the CLI via the detected Python executable (prefer configured or project venv)
      const pythonExec =
        configuredPython && configuredPython.length > 0
          ? configuredPython
          : detectPythonSync() || "python";

      // Run the CLI via the detected Python executable
      const workingDir = path.resolve(__dirname, "..", "..");
      const result = await runProcess(
        pythonExec,
        baseArgs,
        workingDir,
        outputChannel,
      );

      if (result.code !== 0) {
        const stderr = result.stderr || result.stdout || "";
        if (outputChannel && typeof outputChannel.appendLine === "function") {
          outputChannel.appendLine(
            `Refactor failed (exit ${String(result.code)}): ${stderr}`,
          );
        }
        api.window?.showErrorMessage?.(
          `Refactor failed: ${stderr.substring(0, 200)}`,
        );
        return;
      }

      // If we have an output channel, indicate success
      if (outputChannel && typeof outputChannel.appendLine === "function") {
        outputChannel.appendLine("Refactor completed successfully.");
      }

      // Read updated file and replace buffer
      const updated = fs.readFileSync(filePath, "utf8");
      await replaceEditorBuffer(api, editor, updated);

      api.window?.showInformationMessage?.(
        `Extracted method '${methodName}' (${range.start}-${range.end}).`,
      );
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      try {
        const apiLocal = getEditorApis();
        apiLocal.window?.showErrorMessage?.(`Refactor error: ${message}`);
      } catch {
        // nothing
      }
      console.error("Refactor extension error:", err);
    }
  });

  //
  // Rename command
  //
  registerCommand("refactor.rename", async () => {
    try {
      // Prompt for old and new names
      const oldName = await api.window.showInputBox?.({
        prompt: "Name to rename (old name)",
        placeHolder: "old_name",
        validateInput: (v: string) =>
          !v || !v.trim() ? "Old name required" : null,
      });
      if (!oldName) return;

      const newName = await api.window.showInputBox?.({
        prompt: "New name",
        placeHolder: "new_name",
        validateInput: (v: string) =>
          !v || !v.trim() ? "New name required" : null,
      });
      if (!newName) return;

      // Ask whether to perform this rename project-wide
      const projectPick = await api.window.showQuickPick?.(["yes", "no"], {
        placeHolder: "Apply project-wide rename?",
      });
      const projectWide = projectPick === "yes";

      // Symbol type
      const typePick = await api.window.showQuickPick?.(
        ["variable", "function", "class"],
        { placeHolder: "Symbol type to rename (variable/function/class)" },
      );
      const symbolType = typePick || "variable";

      // Determine target file: prefer active editor file (only required for single-file rename)
      const editor =
        api.window?.activeTextEditor ?? api.activeTextEditor ?? null;
      const targetFile = editor?.document?.uri?.fsPath ?? null;
      if (!projectWide && !targetFile) {
        api.window?.showErrorMessage?.(
          "Open the file containing the symbol in the editor or provide a path.",
        );
        return;
      }

      // Resolve CLI path
      let cliPath2 = path.resolve(__dirname, "..", "..", "refactor_toolkit.py");
      if (!fs.existsSync(cliPath2)) {
        const alt2 = path.resolve(
          __dirname,
          "..",
          "..",
          "..",
          "refactor_toolkit.py",
        );
        if (fs.existsSync(alt2)) cliPath2 = alt2;
        else {
          const guess = path.resolve(process.cwd(), "refactor_toolkit.py");
          if (fs.existsSync(guess)) cliPath2 = guess;
        }
      }

      const outputChannel = api.window?.createOutputChannel
        ? api.window.createOutputChannel("Refactor Toolkit")
        : null;
      outputChannel?.appendLine?.(
        `Renaming ${oldName} -> ${newName}${projectWide ? " (project-wide)" : " in " + (targetFile ?? "<unknown>")}`,
      );

      const configuredPython2 =
        api.workspace && typeof api.workspace.getConfiguration === "function"
          ? api.workspace.getConfiguration("refactorExtract")?.get("pythonPath")
          : undefined;
      const pythonExec2 =
        configuredPython2 && configuredPython2.length > 0
          ? configuredPython2
          : detectPythonSync() || "python";

      // The CLI expects a file argument even when performing a project-wide rename.
      // Provide the repo root when project-wide is selected (CLI ignores it for project mode).
      const fileArg = projectWide
        ? path.resolve(__dirname, "..", "..")
        : targetFile;

      const argsRename = [
        cliPath2,
        "rename",
        oldName,
        newName,
        fileArg,
        "--type",
        symbolType,
      ];
      if (projectWide) {
        argsRename.push("--project");
      }

      const res = await runProcess(
        pythonExec2,
        argsRename,
        path.resolve(__dirname, "..", ".."),
        outputChannel,
      );
      if (res.code !== 0) {
        api.window?.showErrorMessage?.(
          `Rename failed: ${res.stderr || res.stdout}`,
        );
        return;
      }

      // If file changed and this was a single-file rename, reload buffer
      if (!projectWide && targetFile) {
        const newText = fs.readFileSync(targetFile, "utf8");
        await replaceEditorBuffer(api, editor, newText);
      } else if (projectWide) {
        // Project-wide rename: refresh all open documents in the editor and show diffs.
        outputChannel?.appendLine?.(
          "Project-wide rename completed; refreshing open editors...",
        );
        const openDocs =
          api.workspace?.textDocuments ?? api.workspace?.documents ?? [];
        for (const d of openDocs) {
          try {
            const p = d.uri?.fsPath ?? d.fileName ?? null;
            if (!p || !fs.existsSync(p)) continue;
            const oldText =
              typeof d.getText === "function" ? d.getText() : null;
            const newText = fs.readFileSync(p, "utf8");
            if (oldText !== null && oldText !== newText) {
              outputChannel?.appendLine?.(
                `Changes in ${p}:\n${simpleDiff(oldText, newText)}`,
              );
              const visible = (api.window?.visibleTextEditors ?? []).find(
                (e: any) =>
                  (e.document?.uri?.fsPath ?? e.document?.fileName) === p,
              );
              if (visible) {
                await replaceEditorBuffer(api, visible, newText);
              } else {
                const doc2 = await api.workspace?.openTextDocument?.(p);
                if (doc2 && api.window?.showTextDocument) {
                  await api.window.showTextDocument(doc2, { preview: false });
                }
              }
            }
          } catch (e) {
            outputChannel?.appendLine?.(
              `Error refreshing ${d?.uri?.fsPath ?? d?.fileName ?? "<unknown>"}: ${String(e)}`,
            );
          }
        }
      }

      api.window?.showInformationMessage?.(
        `Renamed ${oldName} -> ${newName}${projectWide ? " (project-wide)" : ""}`,
      );
    } catch (e) {
      api.window?.showErrorMessage?.(`Rename error: ${String(e)}`);
    }
  });

  //
  // Move command
  //
  registerCommand("refactor.move", async () => {
    try {
      // Prompt for source (default to active file) and destination
      const editor =
        api.window?.activeTextEditor ?? api.activeTextEditor ?? null;
      const currentFile = editor?.document?.uri?.fsPath ?? "";

      const source = await api.window.showInputBox?.({
        prompt: "Source file to move",
        value: currentFile,
        placeHolder: "path/to/source.py",
      });
      if (!source) return;

      const destination = await api.window.showInputBox?.({
        prompt: "Destination path",
        placeHolder: "path/to/destination.py",
      });
      if (!destination) return;

      const updateImportsPick = await api.window.showQuickPick?.(
        ["yes", "no"],
        { placeHolder: "Update imports in project?" },
      );
      const updateImports = updateImportsPick === "yes";

      let cliPath3 = path.resolve(__dirname, "..", "..", "refactor_toolkit.py");
      if (!fs.existsSync(cliPath3)) {
        const alt3 = path.resolve(
          __dirname,
          "..",
          "..",
          "..",
          "refactor_toolkit.py",
        );
        if (fs.existsSync(alt3)) cliPath3 = alt3;
        else {
          const guess = path.resolve(process.cwd(), "refactor_toolkit.py");
          if (fs.existsSync(guess)) cliPath3 = guess;
        }
      }

      const outputChannel = api.window?.createOutputChannel
        ? api.window.createOutputChannel("Refactor Toolkit")
        : null;
      outputChannel?.appendLine?.(
        `Moving ${source} -> ${destination} (updateImports=${updateImports})`,
      );

      const configuredPython3 =
        api.workspace && typeof api.workspace.getConfiguration === "function"
          ? api.workspace.getConfiguration("refactorExtract")?.get("pythonPath")
          : undefined;
      const pythonExec3 =
        configuredPython3 && configuredPython3.length > 0
          ? configuredPython3
          : detectPythonSync() || "python";

      const argsMove = [cliPath3, "move", source, destination];
      if (updateImports) argsMove.push("--update-imports");

      const res = await runProcess(
        pythonExec3,
        argsMove,
        path.resolve(__dirname, "..", ".."),
        outputChannel,
      );
      if (res.code !== 0) {
        api.window?.showErrorMessage?.(
          `Move failed: ${res.stderr || res.stdout}`,
        );
        return;
      }

      // Move completed: refresh the moved file if present and refresh any open editors affected by import updates.
      outputChannel?.appendLine?.("Move completed; refreshing open editors...");
      const destFull = path.resolve(process.cwd(), destination);
      if (fs.existsSync(destFull)) {
        const doc = await api.workspace?.openTextDocument?.(destFull);
        if (doc && api.window?.showTextDocument) {
          await api.window.showTextDocument(doc, { preview: false });
        }
      }

      // If imports were updated across the project, reload all open documents and show diffs.
      if (updateImports) {
        const openDocs =
          api.workspace?.textDocuments ?? api.workspace?.documents ?? [];
        for (const d of openDocs) {
          try {
            const p = d.uri?.fsPath ?? d.fileName ?? null;
            if (!p || !fs.existsSync(p)) continue;
            const oldText =
              typeof d.getText === "function" ? d.getText() : null;
            const newText = fs.readFileSync(p, "utf8");
            if (oldText !== null && oldText !== newText) {
              outputChannel?.appendLine?.(
                `Changes in ${p}:\n${simpleDiff(oldText, newText)}`,
              );
              const visible = (api.window?.visibleTextEditors ?? []).find(
                (e: any) =>
                  (e.document?.uri?.fsPath ?? e.document?.fileName) === p,
              );
              if (visible) {
                await replaceEditorBuffer(api, visible, newText);
              } else {
                const doc2 = await api.workspace?.openTextDocument?.(p);
                if (doc2 && api.window?.showTextDocument) {
                  await api.window.showTextDocument(doc2, { preview: false });
                }
              }
            }
          } catch (e) {
            outputChannel?.appendLine?.(
              `Error refreshing ${d?.uri?.fsPath ?? d?.fileName ?? "<unknown>"}: ${String(e)}`,
            );
          }
        }
      }

      api.window?.showInformationMessage?.(`Moved ${source} -> ${destination}`);
    } catch (e) {
      api.window?.showErrorMessage?.(`Move error: ${String(e)}`);
    }
  });

  //
  // Move file from project tree context menu
  //
  registerCommand("refactor.moveFile", async (fileUri: any) => {
    try {
      // Get file path from URI
      let sourcePath: string | null = null;
      if (fileUri && fileUri.fsPath) {
        sourcePath = fileUri.fsPath;
      } else if (fileUri && typeof fileUri === "string") {
        sourcePath = fileUri;
      } else if (fileUri && fileUri.path) {
        sourcePath = fileUri.path;
      }

      if (!sourcePath) {
        api.window?.showErrorMessage?.("Could not determine file path from selection.");
        return;
      }

      // Check if it's a Python file
      if (!sourcePath.toLowerCase().endsWith(".py")) {
        api.window?.showErrorMessage?.("This refactoring operation only supports Python files (.py).");
        return;
      }

      // Check if file exists
      if (!fs.existsSync(sourcePath)) {
        api.window?.showErrorMessage?.(`File not found: ${sourcePath}`);
        return;
      }

      // Prompt for destination path
      const destination = await api.window.showInputBox?.({
        prompt: "Destination path for the file",
        value: sourcePath,
        placeHolder: "path/to/destination.py",
        validateInput: (value: string) => {
          if (!value || !value.trim()) {
            return "Destination path is required";
          }
          if (!value.toLowerCase().endsWith(".py")) {
            return "Destination must be a Python file (.py)";
          }
          return null;
        },
      });

      if (!destination) {
        api.window?.showInformationMessage?.("Move cancelled.");
        return;
      }

      // Prompt for updating imports (default: yes)
      const updateImportsPick = await api.window.showQuickPick?.(
        [
          { label: "Yes", description: "Update imports in other files" },
          { label: "No", description: "Do not update imports" },
        ],
        {
          placeHolder: "Update imports in project files?",
        },
      );
      const updateImports = updateImportsPick?.label === "Yes";

      // Resolve CLI path
      let cliPath4 = path.resolve(__dirname, "..", "..", "refactor_toolkit.py");
      if (!fs.existsSync(cliPath4)) {
        const alt4 = path.resolve(
          __dirname,
          "..",
          "..",
          "..",
          "refactor_toolkit.py",
        );
        if (fs.existsSync(alt4)) cliPath4 = alt4;
        else {
          const guess = path.resolve(process.cwd(), "refactor_toolkit.py");
          if (fs.existsSync(guess)) cliPath4 = guess;
        }
      }

      const outputChannel = api.window?.createOutputChannel
        ? api.window.createOutputChannel("Refactor Toolkit")
        : null;
      outputChannel?.appendLine?.(
        `Moving ${sourcePath} -> ${destination} (updateImports=${updateImports})`,
      );

      const configuredPython4 =
        api.workspace && typeof api.workspace.getConfiguration === "function"
          ? api.workspace.getConfiguration("refactorExtract")?.get("pythonPath")
          : undefined;
      const pythonExec4 =
        configuredPython4 && configuredPython4.length > 0
          ? configuredPython4
          : detectPythonSync() || "python";

      // Build CLI arguments
      const argsMoveFile = [
        cliPath4,
        "move",
        sourcePath,
        destination,
      ];
      if (updateImports) {
        argsMoveFile.push("--update-imports");
      }

      const res = await runProcess(
        pythonExec4,
        argsMoveFile,
        path.resolve(__dirname, "..", ".."),
        outputChannel,
      );

      if (res.code !== 0) {
        const errorMsg = res.stderr || res.stdout || "Unknown error";
        api.window?.showErrorMessage?.(`Move failed: ${errorMsg.substring(0, 300)}`);
        return;
      }

      // Move completed successfully
      outputChannel?.appendLine?.("Move completed successfully.");

      // Refresh the destination file in the editor
      const destFull = path.isAbsolute(destination)
        ? destination
        : path.resolve(path.dirname(sourcePath), destination);

      if (fs.existsSync(destFull)) {
        try {
          const doc = await api.workspace?.openTextDocument?.(destFull);
          if (doc && api.window?.showTextDocument) {
            await api.window.showTextDocument(doc, { preview: false });
          }
        } catch (e) {
          outputChannel?.appendLine?.(`Could not open destination file: ${String(e)}`);
        }
      }

      // If imports were updated, refresh all open documents
      if (updateImports) {
        outputChannel?.appendLine?.("Refreshing open editors for import updates...");
        const openDocs =
          api.workspace?.textDocuments ?? api.workspace?.documents ?? [];
        for (const d of openDocs) {
          try {
            const p = d.uri?.fsPath ?? d.fileName ?? null;
            if (!p || !fs.existsSync(p)) continue;
            const oldText =
              typeof d.getText === "function" ? d.getText() : null;
            const newText = fs.readFileSync(p, "utf8");
            if (oldText !== null && oldText !== newText) {
              outputChannel?.appendLine?.(
                `Changes in ${p}:\n${simpleDiff(oldText, newText)}`,
              );
              const visible = (api.window?.visibleTextEditors ?? []).find(
                (e: any) =>
                  (e.document?.uri?.fsPath ?? e.document?.fileName) === p,
              );
              if (visible) {
                await replaceEditorBuffer(api, visible, newText);
              } else {
                const doc2 = await api.workspace?.openTextDocument?.(p);
                if (doc2 && api.window?.showTextDocument) {
                  await api.window.showTextDocument(doc2, { preview: false });
                }
              }
            }
          } catch (e) {
            outputChannel?.appendLine?.(
              `Error refreshing ${d?.uri?.fsPath ?? d?.fileName ?? "<unknown>"}: ${String(e)}`,
            );
          }
        }
      }

      // Update the project tree by triggering a refresh
      if (api.commands?.executeCommand) {
        try {
          await api.commands.executeCommand("workbench.files.action.refresh");
        } catch {
          // Command might not exist, ignore
        }
      }

      api.window?.showInformationMessage?.(`Successfully moved file to ${destination}`);
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      api.window?.showErrorMessage?.(`Move file error: ${message}`);
    }
  });

  //
  // Rename symbol at cursor (context menu)
  //
  registerCommand("refactor.renameSymbolAtCursor", async () => {
    try {
      const editor =
        api.window?.activeTextEditor ?? api.activeTextEditor ?? null;
      if (!editor) {
        api.window?.showErrorMessage?.("No active editor found.");
        return;
      }

      const doc = editor.document ?? editor.document ?? null;
      const filePath = doc?.uri?.fsPath ?? doc?.fileName ?? null;
      if (!filePath) {
        api.window?.showErrorMessage?.(
          "Could not determine file path of active document.",
        );
        return;
      }

      const symbolInfo = detectSymbolAtCursor(editor);
      if (!symbolInfo) {
        api.window?.showErrorMessage?.(
          "Could not detect a symbol under the cursor. Please place your cursor on a variable, function, or class name.",
        );
        return;
      }

      const oldName = symbolInfo.name;
      const detectedType = symbolInfo.type;

      const newName = await api.window.showInputBox?.({
        prompt: `New name for ${detectedType} '${oldName}'`,
        placeHolder: oldName,
        value: oldName,
        validateInput: (v: string) =>
          !v || !v.trim() ? "New name required" : null,
      });

      if (!newName || newName === oldName) {
        api.window?.showInformationMessage?.("Rename cancelled.");
        return;
      }

      const projectWide = await api.window.showQuickPick?.(
        [
          { label: "Project-wide", description: "Rename across all files in the project" },
          { label: "Current file only", description: "Rename only in the current file" },
        ],
        {
          placeHolder: "Rename scope",
        },
      );
      const isProjectWide = projectWide?.label === "Project-wide";

      let cliPath5 = path.resolve(__dirname, "..", "..", "refactor_toolkit.py");
      if (!fs.existsSync(cliPath5)) {
        const alt5 = path.resolve(
          __dirname,
          "..",
          "..",
          "..",
          "refactor_toolkit.py",
        );
        if (fs.existsSync(alt5)) cliPath5 = alt5;
        else {
          const guess = path.resolve(process.cwd(), "refactor_toolkit.py");
          if (fs.existsSync(guess)) cliPath5 = guess;
        }
      }

      const outputChannel = api.window?.createOutputChannel
        ? api.window.createOutputChannel("Refactor Toolkit")
        : null;
      outputChannel?.appendLine?.(
        `Renaming ${detectedType} '${oldName}' -> '${newName}' (${isProjectWide ? "project-wide" : "current file"})`,
      );

      const configuredPython5 =
        api.workspace && typeof api.workspace.getConfiguration === "function"
          ? api.workspace.getConfiguration("refactorExtract")?.get("pythonPath")
          : undefined;
      const pythonExec5 =
        configuredPython5 && configuredPython5.length > 0
          ? configuredPython5
          : detectPythonSync() || "python";

      const fileArg = isProjectWide
        ? path.resolve(__dirname, "..", "..")
        : filePath;

      const argsRenameSymbol = [
        cliPath5,
        "rename",
        oldName,
        newName,
        fileArg,
        "--type",
        detectedType,
      ];
      if (isProjectWide) {
        argsRenameSymbol.push("--project");
      }

      const res = await runProcess(
        pythonExec5,
        argsRenameSymbol,
        path.resolve(__dirname, "..", ".."),
        outputChannel,
      );

      if (res.code !== 0) {
        const errorMsg = res.stderr || res.stdout || "Unknown error";
        api.window?.showErrorMessage?.(
          `Rename failed: ${errorMsg.substring(0, 300)}`,
        );
        outputChannel?.appendLine?.(`Error details: ${errorMsg}`);
        return;
      }

      outputChannel?.appendLine?.("Rename completed successfully.");

      if (!isProjectWide && filePath) {
        const newText = fs.readFileSync(filePath, "utf8");
        await replaceEditorBuffer(api, editor, newText);
      } else if (isProjectWide) {
        outputChannel?.appendLine?.(
          "Project-wide rename completed; refreshing open editors...",
        );
        const openDocs =
          api.workspace?.textDocuments ?? api.workspace?.documents ?? [];
        for (const d of openDocs) {
          try {
            const p = d.uri?.fsPath ?? d.fileName ?? null;
            if (!p || !fs.existsSync(p)) continue;
            const oldText =
              typeof d.getText === "function" ? d.getText() : null;
            const newText = fs.readFileSync(p, "utf8");
            if (oldText !== null && oldText !== newText) {
              outputChannel?.appendLine?.(
                `Changes in ${p}:\n${simpleDiff(oldText, newText)}`,
              );
              const visible = (api.window?.visibleTextEditors ?? []).find(
                (e: any) =>
                  (e.document?.uri?.fsPath ?? e.document?.fileName) === p,
              );
              if (visible) {
                await replaceEditorBuffer(api, visible, newText);
              } else {
                const doc2 = await api.workspace?.openTextDocument?.(p);
                if (doc2 && api.window?.showTextDocument) {
                  await api.window.showTextDocument(doc2, { preview: false });
                }
              }
            }
          } catch (e) {
            outputChannel?.appendLine?.(
              `Error refreshing ${d?.uri?.fsPath ?? d?.fileName ?? "<unknown>"}: ${String(e)}`,
            );
          }
        }
      }

      api.window?.showInformationMessage?.(
        `Renamed ${detectedType} '${oldName}' -> '${newName}'`,
      );
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      api.window?.showErrorMessage?.(`Rename error: ${message}`);
    }
  });
}

/**
 * Standard deactivate handler.
 */
export function deactivate() {
  // Nothing to clean up for this simple implementation.
}
