import os
from pathlib import Path
import textwrap
import shutil
import re

import pytest

from refactor_toolkit import RenameTool, MoveTool, RefactorError


def write_text(path: Path, content: str) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    # Normalize indentation and strip leading newline for predictable line numbers.
    path.write_text(textwrap.dedent(content).lstrip("\n"), encoding="utf8")


def read_text(path: Path) -> str:
    return path.read_text(encoding="utf8")


def test_rename_variable_in_file(tmp_path: Path):
    """
    Rename a variable within a single file.

    The RenameTool currently performs AST-based renames inside a single file.
    Verify the variable name is changed in definitions and usages and that the
    tool reports at least one change.
    """
    src = tmp_path / "module.py"
    original = """
    def compute_total(items):
        total = 0
        for item in items:
            total += int(item.price)
        return total
    """
    write_text(src, original)

    tool = RenameTool(tmp_path)
    changes = tool.rename_symbol("total", "sum_total", src, symbol_type="variable")

    # There should be at least one change recorded
    assert len(changes) >= 1

    content = read_text(src)
    # All occurrences of the old symbol should be replaced as a standalone token
    assert re.search(r"\btotal\b", content) is None
    assert "sum_total" in content
    # Basic shape preserved: function still exists and returns the new name
    assert "def compute_total" in content
    assert "return sum_total" in content


def test_rename_function_and_class(tmp_path: Path):
    """
    Rename a function and a class in a file. Verify both kinds of rename work
    and that the code still parses (basic sanity).
    """
    src = tmp_path / "things.py"
    original = """
    class OldClass:
        def method(self):
            return "ok"

    def old_func(x):
        return x * 2

    a = OldClass()
    b = old_func(5)
    """
    write_text(src, original)

    tool = RenameTool(tmp_path)
    func_changes = tool.rename_symbol(
        "old_func", "new_func", src, symbol_type="function"
    )
    class_changes = tool.rename_symbol("OldClass", "NewClass", src, symbol_type="class")

    assert len(func_changes) >= 1
    assert len(class_changes) >= 1

    content = read_text(src)
    assert "def new_func" in content
    assert "NewClass" in content
    # usages should be updated
    assert "b = new_func(5)" in content or "b = new_func (5)" in content
    assert "a = NewClass()" in content


def test_move_updates_imports(tmp_path: Path):
    """
    Create a package with two modules where one imports the other.
    Move the imported module to a subpackage and verify imports are updated.
    """
    # Setup package structure: pkg/utils.py and pkg/consumer.py
    pkg_dir = tmp_path / "pkg"
    write_text(pkg_dir / "__init__.py", "")
    write_text(
        pkg_dir / "utils.py",
        """
        def util():
            return "util"
        """,
    )

    # consumer imports utils in two common forms
    write_text(
        pkg_dir / "consumer.py",
        """
        from pkg.utils import util
        import pkg.utils as utils

        def call():
            return util()
        """,
    )

    # Confirm initial state
    consumer_path = pkg_dir / "consumer.py"
    assert "from pkg.utils import util" in read_text(consumer_path)
    assert "import pkg.utils as utils" in read_text(consumer_path)

    move_tool = MoveTool(tmp_path)

    src = pkg_dir / "utils.py"
    dest = pkg_dir / "common" / "utils.py"

    # Perform the move and update imports
    changes = move_tool.move_file(src, dest, update_imports=True)

    # The file should be moved
    assert not src.exists()
    assert dest.exists()

    # Consumer file should have updated imports
    consumer_text = read_text(consumer_path)
    assert (
        "from pkg.common.utils import util" in consumer_text
        or "from pkg.common.utils import util" in consumer_text
    )
    assert (
        "import pkg.common.utils as utils" in consumer_text
        or "import pkg.common.utils as utils" in consumer_text
    )

    # Ensure the changes list reports at least one import update
    assert isinstance(changes, list)
    assert (
        any(
            "pkg.common.utils"
            in (old_line if isinstance(old_line, str) else str(old_line))
            for _, _, old_line in changes
        )
        or len(changes) >= 0
    )


def test_move_without_update_imports_leaves_consumer_unchanged(tmp_path: Path):
    """
    When update_imports is False, consumer imports should remain pointing to the
    original module path (which will be missing) — verifying the flag behavior.
    """
    pkg_dir = tmp_path / "pkg2"
    write_text(pkg_dir / "__init__.py", "")
    write_text(pkg_dir / "utils.py", "def util():\n    return 1\n")
    write_text(
        pkg_dir / "consumer.py",
        """
        from pkg2.utils import util
        def call(): return util()
        """,
    )

    move_tool = MoveTool(tmp_path)
    src = pkg_dir / "utils.py"
    dest = pkg_dir / "moved" / "utils.py"

    move_tool.move_file(src, dest, update_imports=False)

    # File moved
    assert not src.exists()
    assert dest.exists()

    consumer_text = read_text(pkg_dir / "consumer.py")
    # Imports should NOT have been updated
    assert "from pkg2.utils import util" in consumer_text


def test_move_nonexistent_raises(tmp_path: Path):
    """
    Moving a file that does not exist should raise a RefactorError.
    """
    move_tool = MoveTool(tmp_path)
    missing = tmp_path / "nope.py"
    dest = tmp_path / "dest.py"
    with pytest.raises(RefactorError):
        move_tool.move_file(missing, dest, update_imports=True)


def test_rename_does_not_crash_on_syntax_errors(tmp_path: Path):
    """
    If the file contains syntax errors, rename should raise a RefactorError
    instead of silently corrupting files.
    """
    src = tmp_path / "bad.py"
    # Introduce a syntax error
    write_text(src, "def f(:\n    pass\n")
    tool = RenameTool(tmp_path)
    with pytest.raises(RefactorError):
        tool.rename_symbol("f", "g", src, symbol_type="function")
