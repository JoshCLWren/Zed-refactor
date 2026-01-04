# Zed Refactor Toolkit

[![Python](https://img.shields.io/badge/Python-3.13-blue.svg)](https://www.python.org/downloads/release/python-3130/)
[![License](https://img.shields.io/badge/License-MIT-green.svg)](LICENSE)

PyCharm/JetBrains-style refactoring tools for Python development in the Zed editor.

## Features

- **Rename**: Rename variables, functions, and classes across files or project-wide
- **Move**: Move files and automatically update imports
- **Extract Method**: Extract code blocks into new methods with parameter inference
- **Safe Operations**: Uses AST parsing for safe code manipulation
- **Project-wide Refactoring**: Supports semantic renaming across multiple files using Pyright

## Quick Start

### Prerequisites

- Python 3.13+
- Node.js 18+ (for Zed extension and Pyright helper)
- npm or yarn

### Installation

1. Clone the repository:
```bash
git clone <repo-url>
cd zed-refactor
```

2. Create and activate a virtual environment:
```bash
python -m venv .venv
source .venv/bin/activate  # On Windows: .venv\Scripts\activate
```

3. Install dependencies:
```bash
pip install -e .
```

4. Build TypeScript components:
```bash
cd pyright-helper && npm install && npm run build
cd ../zed-extension && npm install && npm run build
```

### Basic Usage

The toolkit provides both a command-line interface and a Python library API.

#### Command Line

```bash
# Rename a variable in a file
python refactor_toolkit.py rename old_var new_var path/to/file.py --type variable

# Rename a function across the entire project
python refactor_toolkit.py rename old_func new_func path/to/file.py --type function --project

# Move a file and update imports
python refactor_toolkit.py move old/path.py new/path.py --update-imports

# Extract lines 10-20 into a new method
python refactor_toolkit.py extract path/to/file.py 10 20 new_method_name

# Extract into a class method
python refactor_toolkit.py extract path/to/file.py 10 20 new_method_name --class MyClass
```

#### Python Library

```python
from refactor_toolkit import RefactorCLI

cli = RefactorCLI("/path/to/project")

# Rename a symbol
cli.rename("old_name", "new_name", "path/to/file.py", symbol_type="function", project_wide=True)

# Move a file
cli.move("old/path.py", "new/path.py", update_imports=True)

# Extract a method
cli.extract_method("path/to/file.py", 10, 20, "new_method", class_name="MyClass")
```

## Examples

### Example 1: Renaming a Variable

**Before:**
```python
def calculate_total(items):
    total = 0
    for item in items:
        total += item.price
    return total
```

**Command:**
```bash
python refactor_toolkit.py rename total sum_total utils.py --type variable
```

**After:**
```python
def calculate_total(items):
    sum_total = 0
    for item in items:
        sum_total += item.price
    return sum_total
```

### Example 2: Project-wide Rename

Rename a function across all files in your project:

```bash
# This will rename 'calculate_total' to 'compute_sum' in all files under the project
python refactor_toolkit.py rename calculate_total compute_sum utils.py --type function --project
```

The toolkit will:
1. Use Pyright (if available) to find all semantic references
2. Fall back to AST-based analysis if Pyright is unavailable
3. Update definitions, imports, and call sites
4. Skip files with syntax errors gracefully

### Example 3: Moving a File

**Before structure:**
```
project/
  utils.py
  scrapers/
    base.py
```

**Command:**
```bash
python refactor_toolkit.py move utils.py common/utils.py --update-imports
```

**After structure:**
```
project/
  common/
    utils.py
  scrapers/
    base.py  # imports automatically updated to common.utils
```

### Example 4: Extracting a Method

**Before:**
```python
class PriceCalculator:
    def calculate(self, items):
        subtotal = sum(item.price for item in items)
        tax = subtotal * 0.08
        total = subtotal + tax
        return total
```

**Command:**
```bash
python refactor_toolkit.py extract calculator.py 3 5 calculate_with_tax --class PriceCalculator
```

**After:**
```python
class PriceCalculator:
    def calculate_with_tax(self, items):
        subtotal = sum(item.price for item in items)
        tax = subtotal * 0.08
        total = subtotal + tax
        return total

    def calculate(self, items):
        return self.calculate_with_tax(items)
```

The tool automatically infers parameters (`items` in this case) and adds appropriate decorators (`@staticmethod`, `@classmethod`, or nothing based on usage).

## Zed Integration

### Option 1: Quick Tasks (No Extension)

Add these to your Zed settings (`~/.config/zed/settings.json`):

```json
{
  "keymap": [
    {
      "context": "Editor",
      "bindings": {
        "shift-alt-r": "refactor::Rename",
        "shift-alt-m": "refactor::Move",
        "shift-alt-e": "refactor::ExtractMethod"
      }
    }
  ]
}
```

### Option 2: Zed Extension (Recommended)

The extension provides native-feeling refactoring in Zed:

1. Build the extension:
```bash
cd zed-extension
npm run build
```

2. Load it in Zed:
   - Open Settings → Extensions → Install Extensions
   - Select "Install from Local"
   - Choose the `zed-extension` directory

3. Use via keybinding:
```json
{
  "keymap": [
    {
      "context": "Editor",
      "bindings": {
        "shift-alt-e": "refactor.extractMethod"
      }
    }
  ]
}
```

## Development

### Testing

```bash
# Run all tests
python -m pytest tests/

# Run specific test file
python -m pytest tests/test_extract.py

# Run a single test
python -m pytest tests/test_extract.py::test_extract_module_level

# Run with verbose output
python -m pytest tests/ -v
```

### Building TypeScript Components

```bash
# Build Pyright helper
cd pyright-helper && npm run build

# Build Zed extension
cd zed-extension && npm run build

# Build both at once
cd pyright-helper && npm run build && cd ../zed-extension && npm run build
```

### Project Structure

```
zed-refactor/
├── refactor_toolkit.py    # Main refactoring toolkit
├── tests/                # Pytest test suite
├── pyright-helper/       # TypeScript helper for semantic analysis
├── zed-extension/        # Zed editor extension
├── AGENTS.md            # Guidelines for AI agents
└── README.md            # This file
```

## How It Works

### Architecture

- **refactor_toolkit.py**: Core Python toolkit with three main tools
  - `RenameTool`: Handles symbol renaming using AST transformers
  - `MoveTool`: Moves files and updates imports
  - `ExtractMethodTool`: Extracts code blocks into methods with parameter inference

- **pyright-helper/**: TypeScript service that uses Pyright to find semantic references for project-wide renaming

- **zed-extension/**: Zed editor extension that integrates the toolkit with the editor

### Safety Features

- **AST-based**: Uses Python's AST for safe code manipulation
- **Syntax Validation**: Checks for syntax errors before making changes
- **Change Tracking**: Reports all changes made
- **Error Handling**: Graceful error handling with clear messages
- **Import Updates**: Automatically updates imports when moving files

## Requirements

- Python 3.13+
- Node.js 18+
- pytest (for testing)
- Standard library modules: `ast`, `pathlib`, `argparse`, `textwrap`

## Limitations

- Extract Method doesn't analyze complex variable dependencies
- Project-wide rename requires Node.js and Pyright (falls back to AST-based approach)
- Doesn't handle all edge cases in complex refactoring scenarios
- Tests may have some known issues - see AGENTS.md for details

## Alternatives

For more advanced refactoring, consider:

- **Rope**: Advanced Python refactoring library
- **Pyright**: Type checking with some refactoring
- **Bunp**: Python code formatter with refactoring

## Contributing

See [AGENTS.md](AGENTS.md) for detailed development guidelines.

To add new refactoring operations:

1. Create a new tool class in `refactor_toolkit.py`
2. Add methods to the `RefactorCLI` class
3. Add CLI arguments in the `main()` function
4. Write tests in `tests/`
5. Update this README with examples

## License

MIT License - See project LICENSE file.
