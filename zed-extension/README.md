# Zed Refactor Toolkit

This directory is intentionally empty. The refactoring functionality is provided through Zed's native **Tasks** system, which provides better integration than a custom extension.

## How It Works

Zed Tasks can access editor state via environment variables:
- `$ZED_SYMBOL` - Currently selected symbol (for rename)
- `$ZED_FILE` - Path to current file
- `$ZED_ROW` - Current line (1-based, for extract)
- `$ZED_END_ROW` - Selected end line (for extract)

Tasks are configured in `~/.config/zed/tasks.json` and can be triggered via:
- **Task Modal**: Open with `Ctrl+Shift+T`
- **Keyboard Shortcuts**: Bound in keymap.json
- **Command Palette**: Search for "Refactor:"

## Configuration

The refactor tasks use:
- Python CLI: `/home/josh/.local/bin/refactor-python`
- Toolkit path: `/home/josh/code/zed-refactor/refactor_toolkit.py`

## Why Tasks Instead of Extension?

Zed's extension API doesn't support editor context menus or direct cursor/selection access like PyCharm/VS Code. The Tasks system provides the closest integration by:
- Accessing editor state through environment variables
- Running commands in integrated terminal
- Supporting keyboard shortcuts
- Showing in task modal for easy access

This gives a PyCharm-like experience while using Zed's native capabilities.
