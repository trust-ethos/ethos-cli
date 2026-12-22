#!/bin/sh
set -e

REPO="trust-ethos/ethos-cli"
INSTALL_DIR="$HOME/.ethos"
BIN_DIR="$INSTALL_DIR/bin"
TMP_DIR=""

info() {
  printf "\033[0;34m%s\033[0m\n" "$1"
}

success() {
  printf "\033[0;32m%s\033[0m\n" "$1"
}

error() {
  printf "\033[0;31mError: %s\033[0m\n" "$1" >&2
  exit 1
}

detect_platform() {
  OS=$(uname -s | tr '[:upper:]' '[:lower:]')
  ARCH=$(uname -m)

  case "$OS" in
    darwin) OS="darwin" ;;
    linux) OS="linux" ;;
    mingw*|msys*|cygwin*) OS="win32" ;;
    *) error "Unsupported operating system: $OS" ;;
  esac

  case "$ARCH" in
    x86_64|amd64) ARCH="x64" ;;
    arm64|aarch64) ARCH="arm64" ;;
    *) error "Unsupported architecture: $ARCH" ;;
  esac

  PLATFORM="${OS}-${ARCH}"
}

cleanup() {
  if [ -n "$TMP_DIR" ] && [ -d "$TMP_DIR" ]; then
    rm -rf "$TMP_DIR"
  fi
}

# fetch <https url> <file> <follow redirects: yes|no>
# HTTPS only, on every redirect hop.
fetch() {
  case "$1" in
    https://*) ;;
    *) return 1 ;;
  esac

  if command -v curl >/dev/null 2>&1; then
    if [ "$3" = "yes" ]; then
      curl --proto '=https' --proto-redir '=https' -fsSL "$1" -o "$2"
    else
      curl --proto '=https' -fsS "$1" -o "$2"
    fi
  elif command -v wget >/dev/null 2>&1; then
    # wget cannot limit redirects to HTTPS itself, so each hop is followed
    # here and refused unless it is an https:// URL.
    FETCH_URL="$1"
    FETCH_HOPS=0
    while :; do
      case "$FETCH_URL" in
        https://*) ;;
        *) return 1 ;;
      esac
      if FETCH_LOG=$(wget -S --max-redirect=0 -O "$2" "$FETCH_URL" 2>&1); then
        return 0
      fi
      [ "$3" = "yes" ] || return 1
      FETCH_HOPS=$((FETCH_HOPS + 1))
      [ "$FETCH_HOPS" -le 5 ] || return 1
      FETCH_URL=$(printf '%s\n' "$FETCH_LOG" | tr -d '\r' | sed -n 's/^ *[Ll]ocation: *\([^ ]*\).*$/\1/p' | head -1)
      [ -n "$FETCH_URL" ] || return 1
    done
  else
    error "curl or wget is required"
  fi
}

sha256_of() {
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$1" | cut -d' ' -f1
  else
    shasum -a 256 "$1" | cut -d' ' -f1
  fi
}

check_requirements() {
  if ! command -v curl >/dev/null 2>&1 && ! command -v wget >/dev/null 2>&1; then
    error "curl or wget is required"
  fi

  if ! command -v sha256sum >/dev/null 2>&1 && ! command -v shasum >/dev/null 2>&1; then
    error "sha256sum or shasum is required to verify the download. Nothing was installed."
  fi
}

get_latest_version() {
  # Private folder (random name, mode 0700) in ~/.ethos/updates: on the same
  # disk as the install, so the finished version can be moved into place in one
  # step, and inside the one folder of ~/.ethos that holds temporary files.
  mkdir -p "$INSTALL_DIR/updates"
  TMP_DIR=$(mktemp -d "$INSTALL_DIR/updates/install.XXXXXX") || error "Could not create a temporary folder in $INSTALL_DIR/updates"

  RELEASE_JSON="$TMP_DIR/release.json"
  fetch "https://api.github.com/repos/$REPO/releases/latest" "$RELEASE_JSON" no || error "Could not determine latest version"

  # The API answers pretty-printed or on one line depending on the client, so split on commas first.
  VERSION=$(tr ',' '\n' < "$RELEASE_JSON" | sed -n 's/^.*"tag_name"[ ]*:[ ]*"\([^"]*\)".*$/\1/p' | head -1)

  if [ -z "$VERSION" ]; then
    error "Could not determine latest version"
  fi

  # The tag is used in paths and URLs: accept vX.Y.Z and nothing else.
  case "$VERSION" in
    *[!v0-9.]*) error "Unexpected release tag from GitHub. Nothing was installed." ;;
  esac
  if ! printf '%s\n' "$VERSION" | grep -Eq '^v[0-9]+\.[0-9]+\.[0-9]+$'; then
    error "Unexpected release tag from GitHub. Nothing was installed."
  fi
}

# Prints "<asset name> <sha256>" for this platform's tarball, from the release
# JSON on stdin. The digest is the one GitHub's release API records per asset.
find_asset() {
  tr ',' '\n' | awk -v prefix="ethos-$VERSION-" -v suffix="-$PLATFORM.tar.gz" '
    function value(line) {
      if (line !~ /:[ \t]*"/) return ""
      sub(/^[^:]*:[ \t]*"/, "", line)
      sub(/".*$/, "", line)
      return line
    }
    /"name"[ \t]*:/ {
      if (name != "") exit
      n = value($0)
      if (index(n, prefix) == 1 && length(n) > length(prefix) + length(suffix) && substr(n, length(n) - length(suffix) + 1) == suffix) {
        sha = substr(n, length(prefix) + 1, length(n) - length(prefix) - length(suffix))
        if (sha ~ /^[0-9a-f]+$/) name = n
      }
      next
    }
    /"digest"[ \t]*:/ {
      if (name == "") next
      d = value($0)
      if (length(d) == 71 && d ~ /^sha256:[0-9a-f]+$/) digest = substr(d, 8)
      exit
    }
    END { if (name != "") print name " " digest }
  '
}

download_and_install() {
  VERSION_DIR="$INSTALL_DIR/versions/$VERSION"
  TARBALL="$TMP_DIR/ethos.tar.gz"
  STAGING="$TMP_DIR/staging"

  info "Downloading ethos $VERSION for $PLATFORM..."

  # Find the actual asset name (oclif includes commit hash in filename) and its digest
  ASSET_INFO=$(find_asset < "$RELEASE_JSON")
  ASSET_NAME=${ASSET_INFO%% *}
  EXPECTED_SHA=${ASSET_INFO#* }

  if [ -z "$ASSET_NAME" ]; then
    error "Could not find release asset for $PLATFORM"
  fi

  case "$ASSET_NAME" in
    *[!A-Za-z0-9._-]*) error "Unexpected asset name from GitHub. Nothing was installed." ;;
  esac

  if [ "$EXPECTED_SHA" = "$ASSET_NAME" ] || [ "${#EXPECTED_SHA}" -ne 64 ]; then
    error "GitHub lists no SHA-256 digest for $ASSET_NAME, so it cannot be verified. Nothing was installed."
  fi

  DOWNLOAD_URL="https://github.com/$REPO/releases/download/$VERSION/$ASSET_NAME"

  fetch "$DOWNLOAD_URL" "$TARBALL" yes || error "Download failed. Check if release exists for $PLATFORM"

  ACTUAL_SHA=$(sha256_of "$TARBALL")
  if [ "$ACTUAL_SHA" != "$EXPECTED_SHA" ]; then
    error "SHA-256 mismatch for $ASSET_NAME (expected $EXPECTED_SHA, got $ACTUAL_SHA). Nothing was installed."
  fi

  info "Verified SHA-256 $ACTUAL_SHA"
  info "Installing to $INSTALL_DIR..."

  # Unpack aside; the version folder only appears once extraction is complete.
  mkdir -p "$STAGING"
  tar -xzf "$TARBALL" -C "$STAGING" --strip-components=1 || error "Could not extract $ASSET_NAME. Nothing was installed."
  [ -f "$STAGING/bin/ethos" ] || error "$ASSET_NAME is not a complete Ethos CLI. Nothing was installed."

  mkdir -p "$INSTALL_DIR/versions"
  if [ -e "$VERSION_DIR" ] || [ -L "$VERSION_DIR" ]; then
    mv "$VERSION_DIR" "$TMP_DIR/previous"
  fi
  if ! mv "$STAGING" "$VERSION_DIR"; then
    if [ -e "$TMP_DIR/previous" ]; then
      mv "$TMP_DIR/previous" "$VERSION_DIR"
    fi
    error "Could not move $VERSION into $INSTALL_DIR/versions"
  fi

  rm -f "$INSTALL_DIR/current"
  ln -sf "$VERSION_DIR" "$INSTALL_DIR/current"

  # Create a dedicated bin directory with ONLY the ethos symlink.
  # This prevents the bundled node binary (included by oclif pack)
  # from overriding users' system node / nvm / fnm / volta installations.
  mkdir -p "$BIN_DIR"
  rm -f "$BIN_DIR/ethos"
  ln -sf "$INSTALL_DIR/current/bin/ethos" "$BIN_DIR/ethos"
}

setup_path() {
  SHELL_NAME=$(basename "$SHELL")
  
  case "$SHELL_NAME" in
    bash)
      PROFILE="$HOME/.bashrc"
      [ -f "$HOME/.bash_profile" ] && PROFILE="$HOME/.bash_profile"
      ;;
    zsh)
      PROFILE="$HOME/.zshrc"
      ;;
    fish)
      PROFILE="$HOME/.config/fish/config.fish"
      ;;
    *)
      PROFILE="$HOME/.profile"
      ;;
  esac

  PATH_LINE="export PATH=\"$BIN_DIR:\$PATH\""
  
  if [ "$SHELL_NAME" = "fish" ]; then
    PATH_LINE="set -gx PATH $BIN_DIR \$PATH"
  fi

  # Remove all existing ethos PATH entries and comments, then re-add cleanly.
  # Uses grep -v + cat (not sed -i) because sed -i breaks on symlinked dotfiles.
  if [ -f "$PROFILE" ] && grep -q '\.ethos' "$PROFILE" 2>/dev/null; then
    TMP="${PROFILE}.ethos.tmp"
    grep -v '# Ethos CLI' "$PROFILE" | grep -v '\.ethos.*bin' > "$TMP"
    cat "$TMP" > "$PROFILE"
    rm -f "$TMP"
    info "Cleaned up old Ethos PATH entries from $PROFILE"
  fi

  echo "" >> "$PROFILE"
  echo "# Ethos CLI" >> "$PROFILE"
  echo "$PATH_LINE" >> "$PROFILE"
  info "Added $BIN_DIR to PATH in $PROFILE"
}

main() {
  info "Installing Ethos CLI..."
  
  detect_platform
  check_requirements
  trap cleanup EXIT
  trap 'exit 1' HUP INT TERM
  get_latest_version
  download_and_install
  setup_path

  success ""
  success "Ethos CLI $VERSION installed successfully!"
  success ""
  success "To get started, restart your terminal or run:"
  success "  export PATH=\"$BIN_DIR:\$PATH\""
  success ""
  success "Then try:"
  success "  ethos --help"
}

main
