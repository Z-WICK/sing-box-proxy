#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd -- "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

fail() {
  printf "FAIL: %s\n" "$*" >&2
  exit 1
}

assert_file_contains() {
  local file_path="$1"
  local expected="$2"
  local message="$3"

  grep -Fq "$expected" "$file_path" || fail "${message}: missing '${expected}' in ${file_path}"
}

assert_file_not_contains() {
  local file_path="$1"
  local unexpected="$2"
  local message="$3"

  if grep -Fq "$unexpected" "$file_path"; then
    fail "${message}: unexpected '${unexpected}' in ${file_path}"
  fi
}

# Load the shared manager helpers without entering the interactive menu.
source <(sed '$d' "${ROOT_DIR}/scripts/sing-box-proxy-manager.sh")

STASH_TEST_TMP="$(mktemp -d)"
cleanup() {
  rm -rf "$STASH_TEST_TMP"
}
trap cleanup EXIT

DATA_DIR="${STASH_TEST_TMP}/data"
CLIENT_IMPORT_DIR="${STASH_TEST_TMP}/client-import"
CLIENT_IMPORT_PUBLISH_DIR="${STASH_TEST_TMP}/client-import-publish"

# shellcheck source=/dev/null
source "${ROOT_DIR}/scripts/modules/anytls.sh"
# shellcheck source=/dev/null
source "${ROOT_DIR}/scripts/modules/vless_reality.sh"
# shellcheck source=/dev/null
source "${ROOT_DIR}/scripts/modules/socks5.sh"
# shellcheck source=/dev/null
source "${ROOT_DIR}/scripts/modules/snell.sh"

# 1. AnyTLS Stash profile (with token for HTTP publish dir)
anytls_data="$(write_client_import_profiles "sing-box-anytls.service" "203.0.113.10" "443" 'p@ss"word' "true" "example.com" "true" "tok123456")"
anytls_stash=""
while IFS=$'\t' read -r key value; do
  if [[ "$key" == "stash_file" ]]; then
    anytls_stash="$value"
  fi
done <<< "$anytls_data"
[[ -f "$anytls_stash" ]] || fail "AnyTLS Stash profile not created"
assert_file_contains "$anytls_stash" "mode: rule" "AnyTLS Stash mode"
assert_file_contains "$anytls_stash" "type: anytls" "AnyTLS Stash type"
assert_file_contains "$anytls_stash" 'password: "p@ss\"word"' "AnyTLS Stash escaped password"
assert_file_contains "$anytls_stash" 'sni: "example.com"' "AnyTLS Stash SNI"
assert_file_contains "$anytls_stash" "skip-cert-verify: true" "AnyTLS Stash skip-cert-verify"
assert_file_not_contains "$anytls_stash" "block-quic:" "AnyTLS Stash no block-quic"

# 2. VLESS Reality Stash profile
vless_stash="$(write_vless_reality_stash_profile "sing-box-vless-reality.service" "203.0.113.10" "443" "11111111-2222-3333-4444-555555555555" "www.apple.com" "PUBKEY123" "abcd1234" "xtls-rprx-vision" "VLESS-Reality-sing-box-vless-reality")"
[[ -f "$vless_stash" ]] || fail "VLESS Reality Stash profile not created"
assert_file_contains "$vless_stash" "type: vless" "VLESS Stash type"
assert_file_contains "$vless_stash" 'flow: "xtls-rprx-vision"' "VLESS Stash flow"
assert_file_contains "$vless_stash" 'servername: "www.apple.com"' "VLESS Stash servername"
assert_file_contains "$vless_stash" "client-fingerprint: chrome" "VLESS Stash fingerprint"
assert_file_contains "$vless_stash" 'public-key: "PUBKEY123"' "VLESS Stash public-key"
assert_file_contains "$vless_stash" 'short-id: "abcd1234"' "VLESS Stash short-id"
assert_file_not_contains "$vless_stash" "block-quic:" "VLESS Stash no block-quic"

# 3. SOCKS5 Stash profile
socks5_stash="$(write_socks5_stash_profile "sing-box-socks5.service" "203.0.113.10" "1080" "proxy" "secret123" "SOCKS5-sing-box-socks5")"
[[ -f "$socks5_stash" ]] || fail "SOCKS5 Stash profile not created"
assert_file_contains "$socks5_stash" "type: socks5" "SOCKS5 Stash type"
assert_file_contains "$socks5_stash" "port: 1080" "SOCKS5 Stash port"
assert_file_contains "$socks5_stash" 'username: "proxy"' "SOCKS5 Stash username"
assert_file_contains "$socks5_stash" 'password: "secret123"' "SOCKS5 Stash password"
assert_file_contains "$socks5_stash" "udp: true" "SOCKS5 Stash udp"

# 4. Snell v5 (with obfs) & v6 (without obfs) Stash profiles
snell_v5_stash="$(write_snell_stash_profile "snell-v5.service" "Snell-v5" "203.0.113.10" "2345" "abcDEF123456" "5" "tls" "example.com")"
[[ -f "$snell_v5_stash" ]] || fail "Snell v5 Stash profile not created"
assert_file_contains "$snell_v5_stash" "type: snell" "Snell v5 Stash type"
assert_file_contains "$snell_v5_stash" "version: 5" "Snell v5 Stash version"
assert_file_contains "$snell_v5_stash" "obfs-opts:" "Snell v5 Stash obfs-opts"
assert_file_contains "$snell_v5_stash" 'mode: "tls"' "Snell v5 Stash obfs mode"
assert_file_contains "$snell_v5_stash" 'host: "example.com"' "Snell v5 Stash obfs host"

snell_v6_stash="$(write_snell_stash_profile "snell-v6.service" "Snell-v6" "203.0.113.10" "2345" "abcDEF123456" "6" "tls" "ignored.example.com")"
[[ -f "$snell_v6_stash" ]] || fail "Snell v6 Stash profile not created"
assert_file_contains "$snell_v6_stash" "version: 6" "Snell v6 Stash version"
assert_file_not_contains "$snell_v6_stash" "obfs-opts:" "Snell v6 Stash omits obfs-opts"

# 5. Inline Stash YAML sections helper outputs node and full YAML blocks
inline_output="$(print_stash_yaml_sections "$anytls_stash")"
grep -Fq "节点配置    :" <<< "$inline_output" || fail "inline output missing 节点配置"
grep -Fq "完整配置    :" <<< "$inline_output" || fail "inline output missing 完整配置"
grep -Fq '  - name: "AnyTLS-sing-box-anytls"' <<< "$inline_output" || fail "inline output missing node YAML"
grep -Fq "  mode: rule" <<< "$inline_output" || fail "inline output missing full YAML"

# 6. HTTP import server allowlist accepts .stash.yaml
python3 - "${ROOT_DIR}/tools/import-http-server.py" <<'PY'
import importlib.util
import sys

spec = importlib.util.spec_from_file_location("import_http_server", sys.argv[1])
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)

assert mod.ALLOWED_FILE_RE.fullmatch("sing-box-anytls-tok123456.stash.yaml"), "stash.yaml should be allowed"
assert not mod.ALLOWED_FILE_RE.fullmatch("sing-box-anytls-tok123456.txt"), "txt should be rejected"
PY

printf "ok\n"
