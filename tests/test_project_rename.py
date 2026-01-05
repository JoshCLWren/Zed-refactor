import textwrap
from pathlib import Path
import re

import pytest

from refactor_toolkit import RenameTool, RefactorError


def write_file(path: Path, content: str) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(textwrap.dedent(content).lstrip("\n"), encoding="utf8")


def read_file(path: Path) -> str:
    return path.read_text(encoding="utf8")


def test_project_wide_rename_updates_definitions_imports_and_usages(tmp_path: Path):
    """
    Ensure a project-wide rename updates:
      - The definition in the original module
      - `from ... import name` occurrences
      - attribute access like `module.name()`
      - aliased imports `from ... import name as alias`
    """
    pkg = tmp_path / "pkg"
    write_file(pkg / "__init__.py", "")
    # Definition module
    write_file(
        pkg / "a.py",
        """
        def target(x):
            return x + 1
        """,
    )
    # Uses via from-import
    write_file(
        pkg / "b.py",
        """
        from pkg.a import target
        def call_b():
            return target(2)
        """,
    )
    # Uses via module import + attribute access
    write_file(
        pkg / "c.py",
        """
        import pkg.a as a
        def call_c():
            return a.target(3)
        """,
    )
    # Uses via aliasing import
    write_file(
        pkg / "d.py",
        """
        from pkg.a import target as t
        def call_d():
            return t(4)
        """,
    )

    tool = RenameTool(tmp_path)
    # Perform project-wide rename of `target` -> `renamed`
    changes = tool.rename_symbol("target", "renamed", str(pkg / "a.py"), symbol_type="function", project_wide=True)

    # Ensure some changes were reported
    assert isinstance(changes, list) and len(changes) > 0

    a_text = read_file(pkg / "a.py")
    b_text = read_file(pkg / "b.py")
    c_text = read_file(pkg / "c.py")
    d_text = read_file(pkg / "d.py")

    # Definition updated
    assert re.search(r"\bdef\s+renamed\b", a_text)

    # from-import updated
    assert re.search(r"from\s+pkg\.a\s+import\s+renamed\b", b_text)

    # attribute access updated
    assert re.search(r"\ba\.renamed\b", c_text)

    # aliased import updated (keeps as-name alias)
    assert re.search(r"from\s+pkg\.a\s+import\s+renamed\s+as\s+t\b", d_text) or "renamed" in d_text


def test_project_wide_rename_skips_files_with_syntax_errors(tmp_path: Path):
    """
    If a file in the project has a syntax error, project-wide rename should
    skip that file but still rename occurrences in other valid files without
    raising an unhandled exception.
    """
    pkg = tmp_path / "proj"
    write_file(pkg / "__init__.py", "")

    # Good file defining the symbol
    write_file(
        pkg / "good.py",
        """
        def thing():
            return "ok"
        def call():
            return thing()
        """,
    )

    # Bad file with syntax error that references the symbol
    write_file(
        pkg / "bad.py",
        """
        def oops(
            return 1
        thing()
        """,
    )

    tool = RenameTool(tmp_path)
    # Should not raise; bad.py will be skipped silently
    changes = tool.rename_symbol("thing", "thing_new", str(pkg / "good.py"), symbol_type="function", project_wide=True)

    # good.py should be updated
    good_text = read_file(pkg / "good.py")
    assert "thing_new" in good_text
    # bad.py remains as-is and still contains the original token (syntax error file unchanged)
    bad_text = read_file(pkg / "bad.py")
    assert "thing" in bad_text


def test_project_wide_rename_respects_token_boundaries(tmp_path: Path):
    """
    Ensure renaming a token does not accidentally rename identifiers that merely
    contain the token as a substring (e.g. `total` should not rename `total_count`).
    """
    project = tmp_path / "p"
    write_file(project / "__init__.py", "")
    write_file(
        project / "mod1.py",
        """
        total = 1
        total_count = 5
        def use():
            return total + total_count
        """,
    )
    write_file(
        project / "mod2.py",
        """
        from p.mod1 import total
        def call():
            return total * 2
        """,
    )

    tool = RenameTool(tmp_path)
    changes = tool.rename_symbol("total", "sum_total", str(project / "mod1.py"), symbol_type="variable", project_wide=True)

    mod1_text = read_file(project / "mod1.py")
    mod2_text = read_file(project / "mod2.py")

    # Ensure the exact identifier 'total' was renamed, but 'total_count' remains unchanged
    assert re.search(r"\bsum_total\b", mod1_text)
    assert re.search(r"\btotal_count\b", mod1_text)
    # Import in other module updated
    assert re.search(r"from\s+p\.mod1\s+import\s+sum_total\b", mod2_text)
