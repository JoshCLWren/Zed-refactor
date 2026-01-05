# Zed Refactor Toolkit — PyCharm-style Refactor Integration (B1 with smart native edits)

This extension brings a PyCharm-like refactor experience to Zed. It implements Extract Method, Rename, and Move workflows that behave like the JetBrains tools you love:

- Prefer safe, native in-editor transforms (single undo step) with a preview/diff and interactive choices (e.g., how to handle return values).
- For complex cases, run your project's `refactor_toolkit.py` CLI as a fallback and apply its changes back into the editor, updating all open buffers and showing per-file previews.

The extension is designed to feel like the PyCharm workflow: conservative, interactive, preview-first, and safe.

Highlights
- Native in-editor Extract Method with:
  - Class insertion support (inserts method into a detected or specified class).
  - Automatic detection of `self` / `cls` usage and insertion of `self`, `@classmethod`, or `@staticmethod`.
  - Indentation preservation and reflow of the selected code into the method body.
  - Return handling: if the selection contains `return`, you can choose to assign, wrap with `return`, discard, or run the CLI instead.
  - Preview/diff view in the output channel and explicit confirmation before applying changes.
- Rename and Move workflows:
  - Prompt-driven UI for single-file or project-wide renames.
  - Project-wide changes present a multi-file preview (compact diffs) and ask for confirmation before applying.
  - After applying project-wide changes (CLI or native), the extension refreshes all open buffers and shows diffs for files that changed.
- Robust CLI fallback: if the native transformation is unsafe or the user chooses it, we run `refactor_toolkit.py` and then refresh affected files.

Quick features list
- Extract Method (native-first, preview + confirm)
- Rename (single-file or project-wide) with preview
- Move (file) with optional import updates and preview
- Output channel shows previews, diffs, and CLI logs
- Attempts to preserve editor state and provide single-step undo where host APIs allow

Prerequisites
- Node.js (12+ recommended) and `npm`
- Python available on your PATH (or a venv Python). The extension attempts to detect venvs in the workspace first.
- Your repository contains `refactor_toolkit.py` (for CLI fallback), typically at the repo root. The extension will attempt to locate it relative to the extension bundle and current working directory.

Project layout expected by the extension
- `zed-refactor/` (repository root)
  - `refactor_toolkit.py` (the CLI invoked for fallback and complex refactors)
  - `zed-extension/` (this extension)
    - `dist/` (compiled extension JS)
    - `src/` (TypeScript source)

Installation (developer flow)
1. From `zed-refactor/zed-extension` install and build:

```/dev/null/build-commands.sh#L1-4
npm install
npm run build
```

2. Install/load the extension in Zed following the host instructions for local extensions.

Usage (Extract Method)
1. Open a Python file.
2. Select the block you want to extract.
3. Run `Refactor: Extract Method` (or your keybinding).
4. Enter a method name (and optionally a class name to target an existing class).
5. The extension will try a native transformation first — you'll see a preview diff in the "Refactor Toolkit" output channel and be asked to confirm.
   - If the selection contains a `return`, you'll be prompted how to handle it (assign to a variable, wrap the call in `return`, discard the return, or run the CLI instead).
   - If you approve, the native edit is applied as a single editor edit (one undo).
6. If the native attempt is unsafe or you choose "Run CLI instead", the extension runs:
   `python refactor_toolkit.py extract <file> <start> <end> <method> [--class ClassName]`
   and then reloads changed files into the editor.

Rename (single-file / project-wide)
- Single-file: prompts for old/new name and symbol type, runs the operation, reloads that file if changed.
- Project-wide: prompts, generates a multi-file preview (shown in output channel), asks for confirmation; if accepted runs the CLI and then updates all open buffers showing diffs for changed files.

Move (file) with import updates
- Prompts for source and destination; optional "update imports in project".
- Shows a preview of the planned changes when possible, asks for confirmation, runs the CLI as necessary, and reloads affected buffers.

Preview & confirmations (PyCharm-style)
- Previews are shown in the extension output channel as compact, per-file diffs (truncated for large changes).
- For operations that can alter multiple files (rename/move with import updates), the extension shows a multi-file preview and asks the user to Accept / Run CLI instead / Cancel.
- This conservative flow matches PyCharm's preview-first UX.

Editor buffer handling
- When native edits are applied, they are performed as a single full-document edit to ensure a single undo operation.
- When CLI makes changes to multiple files, the extension scans open documents, compares in-memory text with on-disk text, shows diffs in the output channel, and updates/opens documents so you immediately see all changes.
- Where the host supports bulk WorkspaceEdit-like APIs, the extension will use them to attempt a grouped undo.

Troubleshooting
- "Refactor failed": run the CLI manually to see full output:
```/dev/null/cli-example.sh#L1-6
python refactor_toolkit.py extract path/to/file.py 10 20 new_method --class MyClass
```
- If the editor doesn't refresh automatically, your host may expose a different API surface — adapt `src/extension.ts`'s `replaceEditorBuffer` to use host-specific reload APIs.
- If you use a virtualenv, the extension prefers venvs located in workspace `.venv`, `venv`, or `env` folders before falling back to `python` on PATH. Adjust configuration if needed.

Settings
- `refactorExtract.pythonPath` — path to Python interpreter (default `python`). Set this to a venv python or `python3` if desired.
- You can also customize behavior in the code (e.g., prefer CLI or native) in `src/extension.ts` until GUI settings are added.

Extensibility & roadmap (PyCharm parity)
My aim is to reproduce PyCharm's refactor UX where feasible in Zed:
- Multi-file preview UI (done in the output channel for now; next step: a dedicated preview editor panel)
- More precise AST-aware native edits (porting more logic from your Python toolkit into the extension for B2-level integration)
- Undo grouping across multiple files where host allows WorkspaceEdit-style operations
- Enhanced conflict detection (name collisions, shadowing) with pre-apply warnings

Contributing
- The repo is intended as a scaffold and an incremental port toward a PyCharm-like experience in Zed. If you'd like help adding a richer multi-file preview UI, undo grouping, or tests, I can continue iterating.

License
- MIT (see repository `LICENSE` if present). The extension uses your project's `refactor_toolkit.py` as the transformation engine when needed.

Contact / Next steps
- The extension now performs PyCharm-style interactive refactors (native-first with preview and safe CLI fallback).
- If you'd like me to prioritize a dedicated multi-file preview panel (instead of the output channel), implement fine-grained AST-based native edits, or add a test suite and CI, tell me and I'll proceed accordingly.