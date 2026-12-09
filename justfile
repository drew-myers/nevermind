set shell := ["bash", "-euo", "pipefail", "-c"]

ext_dir := env_var_or_default("PI_EXTENSIONS_DIR", env_var("HOME") / ".pi/agent/extensions")

# List available recipes
default:
    @just --list

# Run unit tests
test:
    node --experimental-strip-types --test tests/*.test.ts

# Run all checks
check: test

# Smoke-test loading the extension in Pi
smoke:
    pi --no-extensions -e "{{justfile_directory()}}" --list-models >/dev/null
    @echo "Pi loaded nevermind cleanly"

# Symlink nevermind into ~/.pi/agent/extensions/nevermind
install:
    mkdir -p "{{ext_dir}}"
    ln -sfn "{{justfile_directory()}}" "{{ext_dir}}/nevermind"
    @echo "Linked extension to {{ext_dir}}/nevermind"

# Remove the symlinked Pi extension
uninstall:
    rm -f "{{ext_dir}}/nevermind"
    @echo "Removed {{ext_dir}}/nevermind"
