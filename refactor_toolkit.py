"""
Refactoring Toolkit for Python projects.
Provides PyCharm/JetBrains-style refactoring operations.
"""

import ast
import os
import sys
import subprocess
from pathlib import Path
from typing import List, Optional, Tuple, Union
import argparse
import textwrap
from urllib.parse import urlparse, unquote


class RefactorError(Exception):
    """Base exception for refactoring errors."""

    pass


class RenameTool:
    """Rename symbols across Python files."""

    def __init__(self, root_dir: Union[str, Path]):
        self.root_dir = Path(root_dir)

    def rename_symbol(
        self,
        old_name: str,
        new_name: str,
        file_path: Union[str, Path],
        symbol_type: str = "variable",
        project_wide: bool = False,
    ) -> List[Tuple[Path, int, str]]:
        """
        Rename a symbol in a file or project and return list of changes.

        Args:
            old_name: Current name of the symbol
            new_name: New name for the symbol
            file_path: Path to the file containing the symbol (used for single-file renames)
            symbol_type: Type of symbol (variable, function, class)
            project_wide: If True, perform the rename across all Python files under root_dir

        Returns:
            List of (file_path, line_number, old_line) tuples
        """
        changes: List[Tuple[Path, int, str]] = []

        if project_wide:
            # Attempt to use the pyright-based helper for semantic references first.
            # If unavailable or it fails, fall back to the conservative AST-based project rename.
            used_pyright = False
            try:
                # Determine a best-effort position (line and column) for the symbol in the provided file.
                # We'll try to locate a definition (function/class/assignment) for the symbol to give pyright a precise location.
                pos_line = 1
                pos_col = 1
                try:
                    file_path_obj = Path(file_path)
                    with open(file_path_obj, "r", encoding="utf8") as f:
                        file_src = f.read()
                    parsed = ast.parse(file_src)

                    class DefFinder(ast.NodeVisitor):
                        def __init__(self):
                            self.line = None
                            self.col = None

                        def visit_FunctionDef(self, node):
                            if node.name == old_name:
                                self.line = node.lineno
                                self.col = getattr(node, "col_offset", 0)
                                raise StopIteration
                            self.generic_visit(node)

                        def visit_ClassDef(self, node):
                            if node.name == old_name:
                                self.line = node.lineno
                                self.col = getattr(node, "col_offset", 0)
                                raise StopIteration
                            self.generic_visit(node)

                        def visit_Assign(self, node):
                            for target in node.targets:
                                if (
                                    isinstance(target, ast.Name)
                                    and target.id == old_name
                                ):
                                    self.line = getattr(target, "lineno", node.lineno)
                                    self.col = getattr(target, "col_offset", 0)
                                    raise StopIteration
                            self.generic_visit(node)

                    finder = DefFinder()
                    try:
                        finder.visit(parsed)
                    except StopIteration:
                        pass
                    if getattr(finder, "line", None):
                        pos_line = int(finder.line)
                        pos_col = int(finder.col) + 1
                except Exception:
                    # If we can't compute a good position, default to start of file.
                    pos_line = 1
                    pos_col = 1

                # Resolve helper path (expects the helper to be built under pyright-helper/dist/index.js)
                helper_path = (
                    Path(__file__).parent / "pyright-helper" / "dist" / "index.js"
                )
                if helper_path.exists():
                    try:
                        proc = subprocess.run(
                            [
                                "node",
                                str(helper_path),
                                str(file_path),
                                str(pos_line),
                                str(pos_col),
                                str(self.root_dir),
                            ],
                            cwd=str(Path(__file__).parent),
                            capture_output=True,
                            text=True,
                        )
                        if proc.returncode == 0 and proc.stdout:
                            import json

                            try:
                                refs = json.loads(proc.stdout)
                                # refs is expected to be a list of LSP Location objects
                                file_set = set()
                                for loc in refs:
                                    uri = loc.get("uri") or loc.get("targetUri")
                                    if not uri:
                                        continue
                                    # Only handle file:// URIs
                                    if uri.startswith("file://"):
                                        parsed_uri = urlparse(uri)
                                        p = unquote(parsed_uri.path)
                                        # On Windows, url path may start with a slash before drive letter
                                        if (
                                            os.name == "nt"
                                            and p.startswith("/")
                                            and len(p) > 2
                                            and p[2] == ":"
                                        ):
                                            p = p[1:]
                                        file_set.add(Path(p))
                                if file_set:
                                    used_pyright = True
                                    for py_file in file_set:
                                        try:
                                            with open(
                                                py_file, "r", encoding="utf8"
                                            ) as f:
                                                content = f.read()
                                            tree = ast.parse(content)
                                            renamer = ProjectNameRenamer(
                                                old_name, new_name, symbol_type
                                            )
                                            modified_tree = renamer.visit(tree)
                                            if renamer.changes:
                                                modified_content = ast.unparse(
                                                    modified_tree
                                                )
                                                with open(
                                                    py_file, "w", encoding="utf8"
                                                ) as f:
                                                    f.write(modified_content)
                                                for lineno, old_line in renamer.changes:
                                                    changes.append(
                                                        (py_file, lineno, old_line)
                                                    )
                                        except SyntaxError:
                                            # skip files with syntax errors
                                            continue
                            except Exception:
                                # parsing helper output failed => fallback
                                used_pyright = False
                    except Exception:
                        used_pyright = False

            except Exception:
                used_pyright = False

            # Always run the fallback to catch any imports that pyright might miss
            # Fallback: Walk all Python files under the root_dir and attempt safe AST-based renames.
            for py_file in self.root_dir.rglob("*.py"):
                try:
                    with open(py_file, "r", encoding="utf8") as f:
                        content = f.read()
                    tree = ast.parse(content)
                except SyntaxError:
                    # Skip files with syntax errors
                    continue

                # Use a project-aware renamer that handles names, attributes, and import-from aliases
                renamer = ProjectNameRenamer(old_name, new_name, symbol_type)
                modified_tree = renamer.visit(tree)

                if renamer.changes:
                    modified_content = ast.unparse(modified_tree)
                    with open(py_file, "w", encoding="utf8") as f:
                        f.write(modified_content)
                    # Record changes with file path context
                    for lineno, old_line in renamer.changes:
                        changes.append((py_file, lineno, old_line))
            return changes

        # Single-file rename (backwards-compatible behavior)
        file_path = Path(file_path)
        if not file_path.exists():
            raise RefactorError(f"File not found: {file_path}")

        try:
            with open(file_path, "r", encoding="utf8") as f:
                content = f.read()
            tree = ast.parse(content)
        except SyntaxError as e:
            raise RefactorError(f"Syntax error in {file_path}: {e}")

        renamer = NameRenamer(old_name, new_name, symbol_type)
        modified_tree = renamer.visit(tree)

        if renamer.changes:
            modified_content = ast.unparse(modified_tree)
            with open(file_path, "w", encoding="utf8") as f:
                f.write(modified_content)
            # Convert NameRenamer change entries to include the file path
            for lineno, old_line in renamer.changes:
                changes.append((file_path, lineno, old_line))

        return changes


class NameRenamer(ast.NodeTransformer):
    """AST visitor that renames symbols."""

    def __init__(self, old_name: str, new_name: str, symbol_type: str):
        self.old_name = old_name
        self.new_name = new_name
        self.symbol_type = symbol_type
        self.changes: List[Tuple[int, str]] = []
        self.in_definition = False

    def visit_Name(self, node: ast.Name) -> ast.Name:
        if node.id == self.old_name:
            self.changes.append((node.lineno, ast.unparse(node)))
            node.id = self.new_name
        return node

    def visit_FunctionDef(self, node: ast.FunctionDef) -> ast.FunctionDef:
        if self.symbol_type == "function" and node.name == self.old_name:
            self.changes.append((node.lineno, node.name))
            node.name = self.new_name
        self.generic_visit(node)
        return node

    def visit_ClassDef(self, node: ast.ClassDef) -> ast.ClassDef:
        if self.symbol_type == "class" and node.name == self.old_name:
            self.changes.append((node.lineno, node.name))
            node.name = self.new_name
        self.generic_visit(node)
        return node


class ProjectNameRenamer(ast.NodeTransformer):
    """AST transformer for project-wide renames."""

    def __init__(self, old_name: str, new_name: str, symbol_type: str):
        self.old_name = old_name
        self.new_name = new_name
        self.symbol_type = symbol_type
        self.changes: List[Tuple[int, str]] = []

    def visit_Name(self, node: ast.Name) -> ast.AST:
        # Rename simple name occurrences (identifiers)
        if node.id == self.old_name:
            lineno = getattr(node, "lineno", 0)
            self.changes.append((lineno, node.id))
            node.id = self.new_name
        return node

    def visit_Attribute(self, node: ast.Attribute) -> ast.AST:
        # First visit children to ensure nested names are processed
        self.generic_visit(node)
        # Rename attribute access like `module.old_name` -> `module.new_name`
        if getattr(node, "attr", None) == self.old_name:
            lineno = getattr(node, "lineno", 0)
            self.changes.append((lineno, node.attr))
            node.attr = self.new_name
        return node

    def visit_FunctionDef(self, node: ast.FunctionDef) -> ast.AST:
        # Rename function definitions
        if self.symbol_type == "function" and node.name == self.old_name:
            self.changes.append((node.lineno, node.name))
            node.name = self.new_name
        self.generic_visit(node)
        return node

    def visit_ClassDef(self, node: ast.ClassDef) -> ast.AST:
        # Rename class definitions
        if self.symbol_type == "class" and node.name == self.old_name:
            self.changes.append((node.lineno, node.name))
            node.name = self.new_name
        self.generic_visit(node)
        return node

    def visit_ImportFrom(self, node: ast.ImportFrom) -> ast.AST:
        # Handle `from module import old_name` and `from module import old_name as alias`
        for alias in node.names:
            if alias.name == self.old_name:
                self.changes.append((node.lineno, alias.name))
                alias.name = self.new_name
        return node


class MoveTool:
    """Move files and update imports."""

    def __init__(self, root_dir: Union[str, Path]):
        self.root_dir = Path(root_dir)

    def move_file(
        self,
        source_path: Union[str, Path],
        dest_path: Union[str, Path],
        update_imports: bool = True,
    ) -> List[Tuple[Path, int, str]]:
        """
        Move a file and update imports in other files.

        Args:
            source_path: Source file path
            dest_path: Destination file path
            update_imports: Whether to update imports in other files

        Returns:
            List of (file_path, line_number, old_line) tuples
        """
        source_path = Path(source_path)
        dest_path = Path(dest_path)

        if not source_path.exists():
            raise RefactorError(f"Source file not found: {source_path}")

        # Create destination directory if needed
        dest_path.parent.mkdir(parents=True, exist_ok=True)

        # Move the file
        import shutil

        shutil.move(str(source_path), str(dest_path))

        changes = []
        if update_imports:
            changes = self._update_imports(source_path, dest_path)

        return changes

    def _update_imports(
        self, old_path: Path, new_path: Path
    ) -> List[Tuple[Path, int, str]]:
        """Update imports in all Python files."""
        changes = []

        # Calculate old and new module paths
        old_module = self._path_to_module(old_path)
        new_module = self._path_to_module(new_path)

        # Find all Python files
        for py_file in self.root_dir.rglob("*.py"):
            if py_file == new_path:
                continue

            try:
                with open(py_file, "r") as f:
                    content = f.read()

                tree = ast.parse(content)
                updater = ImportUpdater(old_module, new_module)
                modified_tree = updater.visit(tree)

                if updater.changes:
                    modified_content = ast.unparse(modified_tree)
                    with open(py_file, "w") as f:
                        f.write(modified_content)
                    changes.extend(
                        [
                            (py_file, line, old_line)
                            for line, old_line in updater.changes
                        ]
                    )

            except (SyntaxError, RefactorError):
                continue

        return changes

    def _path_to_module(self, path: Path) -> str:
        """Convert file path to module path."""
        # Remove .py extension
        module_path = path.with_suffix("")
        # Make relative to root
        try:
            module_path = module_path.relative_to(self.root_dir)
        except ValueError:
            pass
        # Convert to dot notation
        return str(module_path).replace(os.sep, ".")


class ImportUpdater(ast.NodeTransformer):
    """AST visitor that updates imports."""

    def __init__(self, old_module: str, new_module: str):
        self.old_module = old_module
        self.new_module = new_module
        self.changes: List[Tuple[int, str]] = []

    def visit_Import(self, node: ast.Import) -> ast.Import:
        for alias in node.names:
            if alias.name.startswith(self.old_module):
                self.changes.append((node.lineno, alias.name))
                alias.name = alias.name.replace(self.old_module, self.new_module, 1)
        return node

    def visit_ImportFrom(self, node: ast.ImportFrom) -> ast.ImportFrom:
        if node.module and node.module.startswith(self.old_module):
            self.changes.append((node.lineno, node.module))
            node.module = node.module.replace(self.old_module, self.new_module, 1)
        return node


class ExtractMethodTool:
    """Extract code into new methods."""

    def __init__(self, root_dir: Union[str, Path]):
        self.root_dir = Path(root_dir)

    def extract_method(
        self,
        file_path: Union[str, Path],
        start_line: int,
        end_line: int,
        method_name: str,
        class_name: Optional[str] = None,
        analyze: bool = False,
    ) -> Tuple[Path, int, str] or Tuple[Path, int, str, list]:
        """
        Extract code into a new method.

        Args:
            file_path: Path to the file
            start_line: Start line of code to extract (1-based)
            end_line: End line of code to extract (1-based)
            method_name: Name for the new method
            class_name: Optional class name if extracting to a class method
            analyze: If True, do not write the file; return analysis (including inferred params)

        Returns:
            If analyze is False: Tuple of (file_path, line_number, extracted_method)
            If analyze is True: Tuple of (file_path, line_number, extracted_method, params)
        """
        file_path = Path(file_path)
        if not file_path.exists():
            raise RefactorError(f"File not found: {file_path}")

        with open(file_path, "r") as f:
            lines = f.readlines()

        # Extract the code block and strip common leading indentation
        code_block = "".join(lines[start_line - 1 : end_line])
        dedented = textwrap.dedent(code_block).rstrip("\n")

        # Helper: analyze selection AST to compute free variables
        class SelectionAnalyzer(ast.NodeVisitor):
            def __init__(self):
                self.reads = set()
                self.writes = set()

            def visit_Name(self, node: ast.Name):
                if isinstance(node.ctx, ast.Store):
                    self.writes.add(node.id)
                elif isinstance(node.ctx, ast.Load):
                    self.reads.add(node.id)
                # Continue traversal
                self.generic_visit(node)

            def visit_Attribute(self, node: ast.Attribute):
                # Names accessed as attributes (obj.attr) are not treated as simple free vars.
                # Still visit subnodes to capture e.g. `self.x` reads `self`.
                self.generic_visit(node)

            def visit_FunctionDef(self, node: ast.FunctionDef):
                # Do not descend into nested function definitions for local variable analysis here
                # because they create new scopes.
                # Still consider their names as writes at the top level of the selection.
                self.writes.add(node.name)

            def visit_ClassDef(self, node: ast.ClassDef):
                # Same for classes defined inside the selection
                self.writes.add(node.name)

        # Gather module-level defined names & imports so they are not considered parameters
        module_tree = ast.parse("".join(lines))
        module_defined = set()
        # collect imported and defined names at module level
        for node in module_tree.body:
            if isinstance(node, ast.FunctionDef) or isinstance(node, ast.ClassDef):
                module_defined.add(node.name)
            elif isinstance(node, ast.Assign):
                for target in node.targets:
                    if isinstance(target, ast.Name):
                        module_defined.add(target.id)
            elif isinstance(node, ast.AnnAssign):
                targ = getattr(node, "target", None)
                if isinstance(targ, ast.Name):
                    module_defined.add(targ.id)
            elif isinstance(node, ast.Import):
                for alias in node.names:
                    module_defined.add(alias.asname or alias.name.split(".")[0])
            elif isinstance(node, ast.ImportFrom):
                for alias in node.names:
                    module_defined.add(alias.asname or alias.name)

        # Build a wrapped AST for the selection so we can analyze reads/writes reliably
        # Wrap inside a fake function to create a local scope for parsing
        wrapper_src = "def __zed_temp_wrapper():\n"
        if dedented.strip() == "":
            wrapper_src += "    pass\n"
        else:
            for ln in dedented.split("\n"):
                wrapper_src += "    " + ln + "\n"

        try:
            sel_tree = ast.parse(wrapper_src)
            # The function body is the selection's statements
            analyzer = SelectionAnalyzer()
            analyzer.visit(sel_tree)
            # reads/writes collected include the wrapper name; remove wrapper name if present
            reads = analyzer.reads
            writes = analyzer.writes
        except Exception:
            # If parsing the selection fails for any reason, fall back to no-parameter extraction.
            reads = set()
            writes = set()

        # Compute builtins to exclude from parameters
        builtin_names = set(dir(__builtins__))

        # Free variables are reads that are not written in selection and not module-level defined nor builtins
        free_vars = (
            reads - writes - module_defined - builtin_names - {"True", "False", "None"}
        )

        # If extracting into a class and `self` is referenced, do not include it as a parameter.
        include_self = False
        if class_name:
            if "self" in free_vars or "self" in reads:
                include_self = True
                if "self" in free_vars:
                    free_vars.remove("self")

        # Convert free_vars into a deterministic parameter list (sorted)
        params = sorted(free_vars)

        # Build parameter string
        if class_name:
            # For class method insertion: include `self` if used; otherwise prefer staticmethod when no self/cls
            if include_self:
                sig_params = ", ".join(["self"] + params) if params else "self"
            else:
                # No self usage -> method will be static by default; no `self` param
                sig_params = ", ".join(params) if params else ""
        else:
            sig_params = ", ".join(params) if params else ""

        # Build the new method text with appropriate indentation depending on context.
        if class_name:
            # Decide decorator/signature based on detected uses of cls/self
            # If `cls` was referenced, prefer classmethod
            method_decorator = ""
            if "cls" in reads and "self" not in reads:
                method_decorator = f"{' ' * 4}@classmethod\n"
                signature = f"{' ' * 4}def {method_name}(cls"
                if params:
                    signature += ", " + ", ".join(p for p in params if p != "cls")
                signature += "):\n"
            elif not include_self and not sig_params:
                # staticmethod
                method_decorator = f"{' ' * 4}@staticmethod\n"
                signature = f"{' ' * 4}def {method_name}():\n"
            else:
                signature = f"{' ' * 4}def {method_name}({sig_params}):\n"

            # Build method body by indenting dedented selection lines
            method_body = ""
            if dedented.strip() == "":
                method_body = f"{' ' * 8}pass\n"
            else:
                for line in dedented.split("\n"):
                    method_body += f"{' ' * 8}{line}\n"

            new_method = ""
            if method_decorator:
                new_method += method_decorator
            new_method += signature
            new_method += method_body

            # Insert into the class AST so formatting and indentation are handled when unparsing.
            tree = ast.parse("".join(lines))
            extractor = MethodExtractor(class_name, new_method)
            extractor.visit(tree)
            modified_content = ast.unparse(tree)
        else:
            # Module-level function: definition must start at column 0 (no leading indent)
            # Include parameters in signature if any
            if sig_params:
                new_method = f"\ndef {method_name}({sig_params}):\n"
            else:
                new_method = f"\ndef {method_name}():\n"
            if dedented.strip() == "":
                new_method += "    pass\n"
            else:
                for line in dedented.split("\n"):
                    new_method += f"    {line}\n"
            modified_content = (
                "".join(lines[: start_line - 1])
                + new_method
                + "".join(lines[end_line:])
            )

        # Write modified content
        with open(file_path, "w") as f:
            f.write(modified_content)

        return (file_path, start_line, new_method)


class MethodExtractor(ast.NodeTransformer):
    """AST visitor that extracts methods into classes."""

    def __init__(self, class_name: str, new_method: str):
        self.class_name = class_name
        self.new_method = new_method

    def visit_ClassDef(self, node: ast.ClassDef) -> ast.ClassDef:
        if node.name == self.class_name:
            # Dedent the method string before parsing
            # ast.parse expects decorators and function definitions at column 0
            dedented_method = textwrap.dedent(self.new_method)
            method_node = ast.parse(dedented_method).body[0]
            node.body.append(method_node)
        self.generic_visit(node)
        return node


class RefactorCLI:
    """Command-line interface for refactoring tools."""

    def __init__(self, root_dir: Union[str, Path]):
        self.root_dir = Path(root_dir)
        self.rename_tool = RenameTool(root_dir)
        self.move_tool = MoveTool(root_dir)
        self.extract_tool = ExtractMethodTool(root_dir)

    def rename(
        self,
        old_name: str,
        new_name: str,
        file_path: str,
        symbol_type: str = "variable",
        project_wide: bool = False,
    ) -> None:
        """Rename a symbol (single file or project-wide)."""
        if project_wide:
            print(
                f"Renaming {symbol_type} '{old_name}' to '{new_name}' project-wide under {self.root_dir}"
            )
        else:
            print(f"Renaming {symbol_type} '{old_name}' to '{new_name}' in {file_path}")

        changes = self.rename_tool.rename_symbol(
            old_name, new_name, file_path, symbol_type, project_wide=project_wide
        )

        if changes:
            print(f"✓ Renamed in {len(changes)} location(s):")
            for file_path, line_num, old_line in changes:
                print(f"  {file_path}:{line_num} - {old_line}")
        else:
            print("✗ No changes made")

    def move(
        self, source_path: str, dest_path: str, update_imports: bool = True
    ) -> None:
        """Move a file."""
        print(f"Moving {source_path} to {dest_path}")
        changes = self.move_tool.move_file(source_path, dest_path, update_imports)

        if changes:
            print(f"✓ Moved and updated {len(changes)} import(s):")
            for file_path, line_num, old_line in changes:
                print(f"  {file_path}:{line_num} - {old_line}")
        else:
            print("✓ File moved (no imports to update)")

    def extract_method(
        self,
        file_path: str,
        start_line: int,
        end_line: int,
        method_name: str,
        class_name: Optional[str] = None,
        analyze: bool = False,
    ) -> None:
        """Extract code into a new method. When analyze=True, print JSON analysis and do not write files."""
        print(f"Extracting lines {start_line}-{end_line} into method '{method_name}'")
        if analyze:
            # Ask the ExtractMethodTool for the proposed method text and params without writing to disk.
            try:
                result = self.extract_tool.extract_method(
                    file_path,
                    start_line,
                    end_line,
                    method_name,
                    class_name,
                    analyze=True,
                )
                # result is expected to be (file_path, line_num, new_method, params)
                try:
                    file_path_obj, line_num, method_text, params = result
                except ValueError:
                    # Fallback: older return shape
                    file_path_obj, line_num, method_text = result
                    params = []
                import json

                analysis = {
                    "file": str(file_path),
                    "start_line": start_line,
                    "end_line": end_line,
                    "method_name": method_name,
                    "class_name": class_name,
                    "params": params,
                    "method_text": method_text,
                }
                print(json.dumps(analysis))
                return
            except Exception as e:
                print(f"✗ Analysis failed: {e}")
                return
        else:
            file_path_obj, line_num, method = self.extract_tool.extract_method(
                file_path, start_line, end_line, method_name, class_name
            )
            print(f"✓ Method extracted to {file_path_obj}:{line_num}")


def main():
    """Main entry point for CLI."""
    parser = argparse.ArgumentParser(
        description="Refactoring toolkit for Python projects",
        formatter_class=argparse.RawDescriptionHelpFormatter,
        epilog="""
Examples:
  # Rename a variable
  python refactor_toolkit.py rename old_var new_var file.py --type variable

  # Rename a function
  python refactor_toolkit.py rename old_func new_func file.py --type function

  # Move a file
  python refactor_toolkit.py move old/path.py new/path.py --update-imports

  # Extract a method
  python refactor_toolkit.py extract file.py 10 20 new_method --class MyClass
        """,
    )

    subparsers = parser.add_subparsers(dest="command", help="Refactoring command")

    # Rename command
    rename_parser = subparsers.add_parser("rename", help="Rename a symbol")
    rename_parser.add_argument("old_name", help="Current name of the symbol")
    rename_parser.add_argument("new_name", help="New name for the symbol")
    rename_parser.add_argument("file", help="File containing the symbol")
    rename_parser.add_argument(
        "--type",
        choices=["variable", "function", "class"],
        default="variable",
        help="Type of symbol",
    )
    rename_parser.add_argument(
        "--project",
        action="store_true",
        help="Perform project-wide rename across all Python files under the project root",
    )

    # Move command
    move_parser = subparsers.add_parser("move", help="Move a file")
    move_parser.add_argument("source", help="Source file path")
    move_parser.add_argument("destination", help="Destination file path")
    move_parser.add_argument(
        "--update-imports", action="store_true", help="Update imports in other files"
    )

    # Extract command
    extract_parser = subparsers.add_parser("extract", help="Extract a method")
    extract_parser.add_argument("file", help="File to extract from")
    extract_parser.add_argument("start_line", type=int, help="Start line (1-based)")
    extract_parser.add_argument("end_line", type=int, help="End line (1-based)")
    extract_parser.add_argument("method_name", help="Name for the new method")
    extract_parser.add_argument(
        "--class",
        dest="class_name",
        help="Optional class to insert the new method into",
        default=None,
    )
    extract_parser.add_argument(
        "--analyze",
        action="store_true",
        help="Analyze selection and print suggested params/method text as JSON without writing changes",
    )

    args = parser.parse_args()

    if not args.command:
        parser.print_help()
        sys.exit(1)

    # Get root directory (assume current directory or parent of scripts)
    root_dir = Path.cwd()
    if (root_dir / "comic_scrapers").exists():
        root_dir = root_dir
    else:
        root_dir = root_dir.parent

    cli = RefactorCLI(root_dir)

    try:
        if args.command == "rename":
            cli.rename(
                args.old_name,
                args.new_name,
                args.file,
                args.type,
                project_wide=getattr(args, "project", False),
            )
        elif args.command == "move":
            cli.move(args.source, args.destination, args.update_imports)
        elif args.command == "extract":
            cli.extract_method(
                args.file,
                args.start_line,
                args.end_line,
                args.method_name,
                args.class_name,
                analyze=getattr(args, "analyze", False),
            )
    except RefactorError as e:
        print(f"✗ Error: {e}", file=sys.stderr)
        sys.exit(1)


if __name__ == "__main__":
    main()
