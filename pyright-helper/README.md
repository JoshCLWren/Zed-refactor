# pyright-helper

Small helper to provide semantic symbol location (definitions & references) using the Pyright language server.  
This tool is intended to be invoked by the Python refactor toolkit to get accurate, type-aware "find references" results so project-wide refactors (rename, extract, etc.) update only the correct symbol occurrences.

This helper implements a minimal LSP client over stdio, starts `pyright-langserver`, opens the target file, and issues a `textDocument/references` request for a given file position. It prints the JSON array of references (LSP Location objects) to stdout for the caller to consume.

Note: This helper is intentionally focused and lightweight — it only implements the LSP messages required for initialization, document open, and references lookup.

## Prerequisites

- Node.js (16+ recommended)
- `pyright` / `pyright-langserver` installed and available on PATH (see installation below)
- A standard Python project layout with accessible source files

If `pyright-langserver` is not available, the Python refactor tool should fall back to its AST-based best-effort rename behavior.

## Project layout

This helper lives at:

```
zed-refactor/pyright-helper/
├─ package.json
├─ tsconfig.json
├─ src/index.ts
└─ dist/ (built output)
```

## Install and build

From the `zed-refactor/pyright-helper` directory:

```bash
# install dependencies
npm install

# build TypeScript -> JavaScript (outputs to ./dist)
npm run build
```

If you prefer to run directly without building (development), you can use `ts-node` or run the TypeScript source with `ts-node` if you have it installed.

## Usage

After building, run:

```bash
node dist/index.js <file> <line> <character> [workspaceRoot]
```

Arguments:
- `<file>`: path to the Python file containing the symbol (absolute or relative)
- `<line>`: 1-based line number where the symbol is located
- `<character>`: 1-based character offset in the line
- `[workspaceRoot]` (optional): path to the workspace root (project root). If omitted, the helper uses the file's directory as the workspace root.

Example:

```bash
node dist/index.js src/mypkg/module.py 42 10 /home/user/myrepo
```

Output:
- On success the helper prints a JSON array to stdout containing LSP `Location` objects describing every reference found. Each element typically looks like:

```json
{
  "uri": "file:///home/user/myrepo/src/mypkg/module.py",
  "range": {
    "start": { "line": 41, "character": 9 },
    "end": { "line": 41, "character": 15 }
  }
}
```

(Notes: LSP ranges/positions are 0-based; the CLI accepts 1-based line/character params and converts them.)

## Integration notes (for the Python refactor tool)

- The Python tool should invoke this helper as a subprocess and parse the JSON printed to stdout.
- Use the returned URIs and ranges to determine exact text regions to change (AST-based edits should be applied only at the referenced locations).
- If the helper returns an empty array, consider falling back to a conservative AST-based rename (already implemented in the toolkit).
- Example invocation from Python (pseudocode):

```python
# subprocess invocation (example)
proc = subprocess.run(["node", "dist/index.js", file_path, str(line), str(char), repo_root],
                      capture_output=True, text=True, cwd=PYRIGHT_HELPER_DIR)
refs_json = json.loads(proc.stdout)
# iterate references -> apply edits in those files
```

## Troubleshooting

- If the helper exits with an error indicating it could not start `pyright-langserver`, ensure:
  - You have installed Pyright (npm install -g pyright) or have it as a local dependency.
  - `pyright-langserver` is reachable on PATH.
- If `pyright` is not installed globally, use the local `node_modules/.bin/pyright-langserver` path or run via `npx`:
  - `npx pyright-langserver --stdio`
- The helper prints server stderr to process stderr for debugging. Inspect stderr for language-server initialization errors or configuration messages.

## Behavior & limitations

- The helper uses `pyright-langserver` via stdio and only implements the message flow required for references. It is not a full-featured LSP client.
- Pyright must be able to analyze the workspace (presence of `pyproject.toml`, `pyrightconfig.json`, or conventional package layout helps). Missing or misconfigured type roots may reduce precision.
- This helper returns references according to the language server; the refactor tool must still ensure edits preserve syntax and semantics (apply AST/formatting steps as needed).

## Testing

- Unit / integration tests for the helper are not included here. To test integration:
  1. Build the helper (`npm run build`)
  2. From your project root, run the helper on a file and position and check the JSON output.
  3. Integrate the results into the refactor CLI workflow and run the toolkit's test suite.

## Security and performance

- The helper spawns a long-lived language server process for a single request. This is acceptable for command-line usage but can be optimized by keeping a persistent server for multiple requests.
- Avoid running untrusted code through the helper in environments you do not control.

## License

MIT. See project `LICENSE` for details.