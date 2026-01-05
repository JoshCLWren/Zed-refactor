# Agent Guidelines for zed-refactor

This repository provides PyCharm/JetBrains-style refactoring tools for Python in the Zed editor.

## Development Commands

### Testing
```bash
# Run all tests
python -m pytest tests/

# Run specific test file
python -m pytest tests/test_extract.py

# Run a single test (most specific)
python -m pytest tests/test_extract.py::test_extract_module_level

# Run tests with verbose output
python -m pytest tests/ -v
```

### TypeScript/JavaScript Build
```bash
# Build pyright-helper
cd pyright-helper && npm run build

# Build zed-extension
cd zed-extension && npm run build

# Build both
cd pyright-helper && npm run build && cd ../zed-extension && npm run build
```

### Virtual Environment
```bash
# Activate virtual environment
source .venv/bin/activate

# Install dependencies (if needed)
pip install -e .
```

## Code Style Guidelines

### File Organization
- Main Python code: `refactor_toolkit.py` in root
- Tests: `tests/` directory with `test_*.py` naming
- Helper tools: `pyright-helper/` (TypeScript for semantic analysis)
- Zed extension: `zed-extension/` (TypeScript extension)

### Imports
- Group imports: stdlib, third-party, local
- Use absolute imports from `refactor_toolkit` in tests
- Example: `from refactor_toolkit import RenameTool, RefactorError`

### Type Hints
- Use type hints for all function parameters and return values
- Use `Union[str, Path]` for path-like parameters
- Use `Optional[T]` for optional parameters
- Use `List[Tuple[Path, int, str]]` for change tracking
- Use type from typing module, not built-in types (e.g., `List` not `list` for type annotations)

### Naming Conventions
- Classes: PascalCase (`RenameTool`, `MoveTool`)
- Functions/methods: snake_case (`rename_symbol`, `extract_method`)
- Variables: snake_case (`old_name`, `new_name`, `file_path`)
- Constants: UPPER_CASE (if any)
- Private methods: prefix with underscore

### Error Handling
- Define custom exceptions inheriting from Exception (`RefactorError`)
- Catch specific exceptions (SyntaxError) and convert to domain exceptions
- Provide clear error messages with context
- Use `with pytest.raises(RefactorError)` in tests

### Documentation
- Use docstrings for all public classes and methods
- Include Args, Returns, and Raises sections in docstrings
- Use descriptive test names that explain what they verify
- Add inline comments only for complex logic

### File I/O
- Always use `pathlib.Path` for file operations
- Use `encoding="utf8"` explicitly when reading/writing files
- Check file existence before operations: `if not file_path.exists(): raise RefactorError(...)`
- Use `path.parent.mkdir(parents=True, exist_ok=True)` for directory creation

### AST Manipulation
- Use `ast.parse()` to parse code
- Create `ast.NodeTransformer` subclasses for code transformations
- Use `ast.unparse()` to regenerate code from modified AST
- Handle `SyntaxError` gracefully by catching and raising `RefactorError`

### Testing Patterns
- Use `tmp_path` pytest fixture for test isolation
- Create helper functions for test fixtures: `write_text()`, `read_file()`
- Normalize indentation with `textwrap.dedent(content).lstrip("\n")`
- Use `pytest.raises()` for exception testing
- Verify both success and failure cases

### Code Structure
- Tool classes (RenameTool, MoveTool, ExtractMethodTool) handle core logic
- CLI classes (RefactorCLI) provide command-line interface
- Each tool has a corresponding AST transformer class
- Use argparse for CLI argument parsing
- Main entry point in `if __name__ == '__main__':` block

### Line Numbers
- Use 1-based line numbers (consistent with text editors)
- Convert to 0-based when using array/list operations
- Document line number expectations in docstrings

### Safe Operations
- Validate inputs before processing (file existence, symbol types)
- Skip files with syntax errors during project-wide operations
- Use AST-based transformations to preserve code structure
- Report all changes made to user via print statements

## Project Architecture

- **refactor_toolkit.py**: Core Python refactoring toolkit
  - RenameTool: Rename symbols in files or project-wide
  - MoveTool: Move files and update imports
  - ExtractMethodTool: Extract code blocks into methods
- **tests/**: Pytest test suite
- **pyright-helper/**: TypeScript helper for semantic analysis using Pyright
- **zed-extension/**: Zed editor extension (TypeScript)

## Important Notes

- The project uses Python 3.13.5
- Pyright helper requires Node.js and npm
- Use `.venv/bin/python` for Python commands to ensure correct environment
- Project-wide rename attempts pyright helper first, falls back to AST-based approach
- File encoding is always UTF-8
- Tests may fail due to known issues - focus on passing test patterns rather than fixing all
