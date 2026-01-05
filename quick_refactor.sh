#!/bin/bash
# Quick refactoring shortcuts for common operations

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REFACTOR_TOOL="$SCRIPT_DIR/refactor_toolkit.py"

# Color codes
RED='\033[0;31m'
GREEN='\033[0;32m'
YELLOW='\033[1;33m'
NC='\033[0m' # No Color

# Help function
show_help() {
    echo "Quick Refactoring Tool"
    echo ""
    echo "Usage: quick_refactor.sh <command> [args...]"
    echo ""
    echo "Commands:"
    echo "  rename <old> <new> <file> [--type variable|function|class]"
    echo "  move <source> <dest> [--update-imports]"
    echo "  extract <file> <start> <end> <method> [--class name]"
    echo "  help"
    echo ""
    echo "Examples:"
    echo "  ./quick_refactor.sh rename old_var new_var comic_scrapers/utils.py"
    echo "  ./quick_refactor.sh move old.py new/path.py --update-imports"
    echo "  ./quick_refactor.sh extract file.py 10 20 new_method"
}

# Check if Python is available
if ! command -v python &> /dev/null; then
    echo -e "${RED}Error: Python is not installed or not in PATH${NC}"
    exit 1
fi

# Check if refactor tool exists
if [ ! -f "$REFACTOR_TOOL" ]; then
    echo -e "${RED}Error: Refactor tool not found at $REFACTOR_TOOL${NC}"
    exit 1
fi

# Run the refactor tool
case "$1" in
    rename|move|extract)
        python "$REFACTOR_TOOL" "$@"
        ;;
    help|--help|-h)
        show_help
        ;;
    *)
        echo -e "${RED}Error: Unknown command '$1'${NC}"
        echo ""
        show_help
        exit 1
        ;;
esac
