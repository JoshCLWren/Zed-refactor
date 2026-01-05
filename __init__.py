"""
Refactoring toolkit for Python projects.
Provides PyCharm/JetBrains-style refactoring operations.
"""

try:
    from .refactor_toolkit import (
        RefactorCLI,
        RefactorError,
        RenameTool,
        MoveTool,
        ExtractMethodTool,
    )
except Exception:
    # Fallback to absolute import when the package context is not present
    # (e.g. pytest importing the module directly). This keeps imports robust
    # for both package and test runner execution modes.
    from refactor_toolkit import (
        RefactorCLI,
        RefactorError,
        RenameTool,
        MoveTool,
        ExtractMethodTool,
    )

__all__ = [
    "RefactorCLI",
    "RefactorError",
    "RenameTool",
    "MoveTool",
    "ExtractMethodTool",
]
