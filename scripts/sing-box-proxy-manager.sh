#!/usr/bin/env bash
set -euo pipefail

SCRIPT_VERSION="v1"
GITHUB_REPO="SagerNet/sing-box"
PROJECT_ROOT="/root/sing-box-proxy"
SCRIPTS_DIR="${PROJECT_ROOT}/scripts"
TOOLS_DIR="${PROJECT_ROOT}/tools"
DATA_DIR="${PROJECT_ROOT}/data"
INSTALL_DIR="/usr/local/bin"
BINARY_PATH="${INSTALL_DIR}/sing-box"
DEFAULT_SERVICE_NAME="sing-box.service"
DEFAULT_CONFIG_PATH="/etc/sing-box/config.json"
DEFAULT_ANYTLS_PASSWORD_FILE="/etc/sing-box/anytls_password.txt"
ANYTLS_STANDARD_SERVICE_NAME="sing-box-anytls.service"
ANYTLS_STANDARD_CONFIG_PATH="/etc/sing-box/anytls.json"
ANYTLS_STANDARD_LISTEN_ADDR="::"
ANYTLS_STANDARD_LISTEN_PORT="443"
ANYTLS_FALLBACK_LISTEN_PORT="8443"
ANYTLS_STANDARD_CERT_PATH="/etc/sing-box/cert.pem"
ANYTLS_STANDARD_KEY_PATH="/etc/sing-box/key.pem"
ANYTLS_METADATA_DIR="${DATA_DIR}/metadata"
VLESS_REALITY_STANDARD_SERVICE_NAME="sing-box-vless-reality.service"
VLESS_REALITY_STANDARD_CONFIG_PATH="/etc/sing-box/vless-reality.json"
VLESS_REALITY_STANDARD_LISTEN_ADDR="::"
VLESS_REALITY_STANDARD_LISTEN_PORT="443"
VLESS_REALITY_FALLBACK_LISTEN_PORT="8443"
VLESS_REALITY_DEFAULT_FLOW="xtls-rprx-vision"
VLESS_REALITY_METADATA_DIR="${VLESS_REALITY_METADATA_DIR:-/etc/sing-box/vless-reality-meta}"
VLESS_REALITY_LEGACY_METADATA_DIR="${DATA_DIR}/vless-reality-meta"
SOCKS5_STANDARD_SERVICE_NAME="sing-box-socks5.service"
SOCKS5_STANDARD_CONFIG_PATH="/etc/sing-box/socks5.json"
SOCKS5_STANDARD_LISTEN_ADDR="0.0.0.0"
SOCKS5_STANDARD_LISTEN_PORT="1080"
SOCKS5_FALLBACK_LISTEN_PORT="1081"
SOCKS5_DEFAULT_USERNAME="proxy"
SOCKS5_METADATA_DIR="${SOCKS5_METADATA_DIR:-/etc/sing-box/socks5-meta}"
SOCKS5_LEGACY_METADATA_DIR="${DATA_DIR}/socks5-meta"
SNELL_SERVICE_NAME="snell-server.service"
SNELL_BINARY_PATH="/usr/local/bin/snell-server"
SNELL_CONFIG_PATH="/etc/snell/config.conf"
TRUSTTUNNEL_SERVICE_NAME="trusttunnel.service"
TRUSTTUNNEL_INSTALL_DIR="/opt/trusttunnel"
TRUSTTUNNEL_ENDPOINT_BINARY="${TRUSTTUNNEL_INSTALL_DIR}/trusttunnel_endpoint"
TRUSTTUNNEL_STANDARD_LISTEN_ADDR="0.0.0.0"
TRUSTTUNNEL_STANDARD_LISTEN_PORT="443"
TRUSTTUNNEL_FALLBACK_LISTEN_PORT="8443"
TRUSTTUNNEL_METADATA_DIR="/etc/trusttunnel-meta"
CLIENT_IMPORT_DIR="${DATA_DIR}/client-import"
CLIENT_IMPORT_PUBLISH_DIR="${DATA_DIR}/client-import-publish"
CLIENT_IMPORT_HTTP_SERVICE="sing-box-import-http.service"
CLIENT_IMPORT_HTTP_SCRIPT="${TOOLS_DIR}/import-http-server.py"
CLIENT_IMPORT_HTTP_PORT="18080"
# Auxiliary traffic accounting unit; it shares the sing-box prefix but is not a proxy.
SINGBOX_DOMAIN_STATS_SERVICE_NAME="sing-box-domain-stats.service"
SCRIPT_SOURCE_PATH="${BASH_SOURCE[0]-$0}"
SCRIPT_DIR="$(cd -- "$(dirname "${SCRIPT_SOURCE_PATH}")" && pwd)"
MODULES_DIR="${SCRIPT_DIR}/modules"
: "${PUBLIC_HAPROXY_CONFIG_PATH:=/etc/haproxy/haproxy.cfg}"
: "${PUBLIC_NGINX_CONFIG_PATH:=/etc/nginx/nginx.conf}"

COLOR_RESET='\033[0m'
COLOR_RED='\033[31m'
COLOR_GREEN='\033[32m'
COLOR_YELLOW='\033[33m'
COLOR_BLUE='\033[34m'

CURRENT_SERVICE_NAME=""
ANYTLS_MODULE_LOADED="false"
VLESS_REALITY_MODULE_LOADED="false"
SOCKS5_MODULE_LOADED="false"
SNELL_MODULE_LOADED="false"
TRUSTTUNNEL_MODULE_LOADED="false"
PROTOCOL_GROUP_LABELS=()
PROTOCOL_ITEM_GROUPS=()
PROTOCOL_ITEM_LABELS=()
PROTOCOL_ITEM_HANDLERS=()
# 非交互模式（--agent run）：问题的答案由图形控制台通过 stdin 提供。
SBP_NONINTERACTIVE="false"
declare -A SBP_ANSWERS=()
declare -A SBP_ANSWER_ASKED=()

validate_service_name() {
  local service_name="$1"
  [[ "$service_name" =~ ^[A-Za-z0-9_.@-]+$ ]]
}

yaml_quote() {
  local text="$1"
  text="${text//\\/\\\\}"
  text="${text//\"/\\\"}"
  printf '"%s"' "$text"
}

print_stash_yaml_sections() {
  local stash_file="$1"
  [[ -n "$stash_file" && -f "$stash_file" ]] || return 0

  local node_yaml
  node_yaml="$(STASH_FILE="$stash_file" python3 - <<'PY'
import os

with open(os.environ['STASH_FILE'], 'r', encoding='utf-8') as fp:
    lines = fp.read().splitlines()

in_proxies = False
out = []
for line in lines:
    if line == 'proxies:':
        in_proxies = True
        continue
    if in_proxies:
        if line and not line.startswith(' '):
            break
        if line.startswith('  '):
            out.append(line[2:])
        elif line == '':
            if out:
                break

print('\n'.join(out).rstrip())
PY
)"

  if [[ -n "$node_yaml" ]]; then
    printf "  节点配置    :\n"
    printf "  \`\`\`yaml\n"
    while IFS= read -r line; do
      printf "  %s\n" "$line"
    done <<< "$node_yaml"
    printf "  \`\`\`\n"
  fi

  printf "  完整配置    :\n"
  printf "  \`\`\`yaml\n"
  while IFS= read -r line; do
    if [[ -n "$line" ]]; then
      printf "  %s\n" "$line"
    else
      printf "\n"
    fi
  done < "$stash_file"
  printf "  \`\`\`\n"
}

info() {
  printf "%b[INFO]%b %s\n" "$COLOR_BLUE" "$COLOR_RESET" "$*" >&2
}

warn() {
  printf "%b[WARN]%b %s\n" "$COLOR_YELLOW" "$COLOR_RESET" "$*" >&2
}

ok() {
  printf "%b[ OK ]%b %s\n" "$COLOR_GREEN" "$COLOR_RESET" "$*" >&2
}

die() {
  printf "%b[ERR ]%b %s\n" "$COLOR_RED" "$COLOR_RESET" "$*" >&2
  exit 1
}

has_protocol_group() {
  local target="$1"
  local group_label

  for group_label in "${PROTOCOL_GROUP_LABELS[@]}"; do
    if [[ "$group_label" == "$target" ]]; then
      return 0
    fi
  done

  return 1
}

register_protocol_menu_item() {
  local group_label="$1"
  local item_label="$2"
  local handler="$3"

  if ! has_protocol_group "$group_label"; then
    PROTOCOL_GROUP_LABELS+=("$group_label")
  fi

  PROTOCOL_ITEM_GROUPS+=("$group_label")
  PROTOCOL_ITEM_LABELS+=("$item_label")
  PROTOCOL_ITEM_HANDLERS+=("$handler")
}

load_protocol_module() {
  local module_file="$1"
  local loaded_var="$2"
  local register_func="$3"
  local module_label="$4"
  local module_path
  module_path="${MODULES_DIR}/${module_file}"

  printf -v "$loaded_var" "false"
  if [[ ! -f "$module_path" ]]; then
    warn "未找到模块: ${module_path}，${module_label} 功能已禁用。"
    return 1
  fi

  # shellcheck source=/dev/null
  source "$module_path"
  printf -v "$loaded_var" "true"

  if declare -F "$register_func" >/dev/null 2>&1; then
    "$register_func"
  fi
  return 0
}

load_protocol_modules() {
  PROTOCOL_GROUP_LABELS=()
  PROTOCOL_ITEM_GROUPS=()
  PROTOCOL_ITEM_LABELS=()
  PROTOCOL_ITEM_HANDLERS=()
  load_protocol_module "anytls.sh" "ANYTLS_MODULE_LOADED" "register_anytls_menu_items" "AnyTLS" || true
  load_protocol_module "vless_reality.sh" "VLESS_REALITY_MODULE_LOADED" "register_vless_reality_menu_items" "VLESS Reality" || true
  load_protocol_module "socks5.sh" "SOCKS5_MODULE_LOADED" "register_socks5_menu_items" "SOCKS5" || true
  load_protocol_module "snell.sh" "SNELL_MODULE_LOADED" "register_snell_menu_items" "Snell" || true
  load_protocol_module "trusttunnel.sh" "TRUSTTUNNEL_MODULE_LOADED" "register_trusttunnel_menu_items" "TrustTunnel" || true
}

require_root() {
  if [[ "${EUID}" -ne 0 ]]; then
    die "请以 root 身份运行。"
  fi
}

require_commands() {
  local missing=()
  local cmd
  for cmd in curl install awk sed grep mktemp uname systemctl find head cp date python3 realpath; do
    if ! command -v "$cmd" >/dev/null 2>&1; then
      missing+=("$cmd")
    fi
  done

  if (( ${#missing[@]} > 0 )); then
    die "缺少依赖命令: ${missing[*]}"
  fi
}

pause() {
  read -r -p "按回车继续..." _
}

normalize_service_name() {
  local value="$1"
  if [[ "$value" != *.service ]]; then
    value="${value}.service"
  fi

  if ! validate_service_name "$value"; then
    die "服务名不合法: ${value}"
  fi

  printf "%s" "$value"
}

detect_arch() {
  local machine
  machine="$(uname -m)"

  case "$machine" in
    x86_64|amd64) printf "amd64" ;;
    aarch64|arm64) printf "arm64" ;;
    armv7l|armv7) printf "armv7" ;;
    armv6l|armv6) printf "armv6" ;;
    i386|i686) printf "386" ;;
    *) die "不支持的架构: ${machine}" ;;
  esac
}

normalize_version() {
  local version="$1"
  version="${version#v}"
  printf "%s" "$version"
}

default_server_identity() {
  local host_value ip_value
  host_value="$(hostname -f 2>/dev/null || hostname 2>/dev/null || true)"
  ip_value="$(hostname -I 2>/dev/null | awk '{print $1}' || true)"

  if [[ -n "$ip_value" ]]; then
    printf "%s" "$ip_value"
    return 0
  fi

  if [[ -n "$host_value" ]]; then
    printf "%s" "$host_value"
    return 0
  fi

  printf "localhost"
}

is_listen_port_occupied() {
  local listen_addr="$1"
  local listen_port="$2"

  LISTEN_ADDR="$listen_addr" LISTEN_PORT="$listen_port" python3 - <<'PY'
import errno
import os
import socket

listen_addr = os.environ.get('LISTEN_ADDR', '').strip()
listen_port = int(os.environ['LISTEN_PORT'])

candidates = []
if not listen_addr or listen_addr == '::':
    candidates.append((socket.AF_INET6, '::', False))
elif ':' in listen_addr:
    candidates.append((socket.AF_INET6, listen_addr, True))
else:
    candidates.append((socket.AF_INET, listen_addr, True))

if not candidates:
    raise SystemExit(1)

for family, host, v6only in candidates:
    sock = None
    try:
        sock = socket.socket(family, socket.SOCK_STREAM)
        sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        if family == socket.AF_INET6 and hasattr(socket, 'IPPROTO_IPV6') and hasattr(socket, 'IPV6_V6ONLY'):
            sock.setsockopt(socket.IPPROTO_IPV6, socket.IPV6_V6ONLY, 1 if v6only else 0)
        if family == socket.AF_INET6:
            sock.bind((host, listen_port, 0, 0))
        else:
            sock.bind((host, listen_port))
        raise SystemExit(1)
    except OSError as exc:
        if exc.errno == errno.EADDRINUSE:
            raise SystemExit(0)
        if family == socket.AF_INET6 and exc.errno in (errno.EAFNOSUPPORT, errno.EADDRNOTAVAIL):
            continue
        raise
    finally:
        if sock is not None:
            sock.close()

if listen_addr in ('', '::'):
    try:
        sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        sock.bind(('0.0.0.0', listen_port))
        sock.close()
        raise SystemExit(1)
    except OSError as exc:
        if exc.errno == errno.EADDRINUSE:
            raise SystemExit(0)
        raise

raise SystemExit(1)
PY
}

pick_available_listen_port() {
  local preferred_port="$1"
  local fallback_port="$2"
  local listen_addr="$3"

  if ! is_listen_port_occupied "$listen_addr" "$preferred_port"; then
    printf "%s" "$preferred_port"
    return 0
  fi

  warn "检测到 ${listen_addr}:${preferred_port} 已被占用，默认改用 ${fallback_port}"

  if ! is_listen_port_occupied "$listen_addr" "$fallback_port"; then
    printf "%s" "$fallback_port"
    return 0
  fi

  die "检测到 ${preferred_port} 和 ${fallback_port} 都已被占用，请先处理端口冲突。"
}

pick_available_anytls_listen_port() {
  local preferred_port="${1:-$ANYTLS_STANDARD_LISTEN_PORT}"
  local fallback_port="${2:-$ANYTLS_FALLBACK_LISTEN_PORT}"
  local listen_addr="${3:-$ANYTLS_STANDARD_LISTEN_ADDR}"
  pick_available_listen_port "$preferred_port" "$fallback_port" "$listen_addr"
}

service_owns_listen_port() {
  local service_name="$1"
  local listen_port="$2"

  SERVICE_NAME="$service_name" LISTEN_PORT="$listen_port" python3 - <<'PY'
import glob
import os
import pathlib
import re

service_name = os.environ['SERVICE_NAME']
listen_port = int(os.environ['LISTEN_PORT'])

status_path = pathlib.Path('/run/systemd/system')
if not status_path.exists():
    raise SystemExit(1)

try:
    import subprocess
    main_pid_text = subprocess.check_output(
        ['systemctl', 'show', '-p', 'MainPID', '--value', service_name],
        text=True,
        stderr=subprocess.DEVNULL,
    ).strip()
except Exception:
    raise SystemExit(1)

if not main_pid_text.isdigit():
    raise SystemExit(1)

main_pid = int(main_pid_text)
if main_pid <= 0:
    raise SystemExit(1)

socket_inodes = set()
for fd_path in glob.glob(f'/proc/{main_pid}/fd/*'):
    try:
        target = os.readlink(fd_path)
    except OSError:
        continue
    match = re.fullmatch(r'socket:\[(\d+)\]', target)
    if match:
        socket_inodes.add(match.group(1))

if not socket_inodes:
    raise SystemExit(1)

def owns_listener(table_path: str) -> bool:
    try:
        with open(table_path, 'r', encoding='utf-8') as fp:
            lines = fp.readlines()[1:]
    except OSError:
        return False

    for line in lines:
        parts = line.split()
        if len(parts) < 10:
            continue
        local_address = parts[1]
        state = parts[3]
        inode = parts[9]
        if state != '0A':
            continue
        try:
            port = int(local_address.split(':', 1)[1], 16)
        except Exception:
            continue
        if port == listen_port and inode in socket_inodes:
            return True
    return False

if owns_listener('/proc/net/tcp') or owns_listener('/proc/net/tcp6'):
    raise SystemExit(0)

raise SystemExit(1)
PY
}

pick_existing_listen_port() {
  local service_name="$1"
  local preferred_port="$2"
  local fallback_port="$3"
  local listen_addr="$4"

  if ! is_listen_port_occupied "$listen_addr" "$preferred_port"; then
    printf "%s" "$preferred_port"
    return 0
  fi

  if service_owns_listen_port "$service_name" "$preferred_port"; then
    printf "%s" "$preferred_port"
    return 0
  fi

  warn "检测到 ${listen_addr}:${preferred_port} 已被其他进程占用，默认改用 ${fallback_port}"

  if ! is_listen_port_occupied "$listen_addr" "$fallback_port"; then
    printf "%s" "$fallback_port"
    return 0
  fi

  if service_owns_listen_port "$service_name" "$fallback_port"; then
    printf "%s" "$fallback_port"
    return 0
  fi

  die "检测到 ${preferred_port} 和 ${fallback_port} 都不可用，请先处理端口冲突。"
}

pick_existing_anytls_listen_port() {
  local service_name="$1"
  local preferred_port="${2:-$ANYTLS_STANDARD_LISTEN_PORT}"
  local fallback_port="${3:-$ANYTLS_FALLBACK_LISTEN_PORT}"
  local listen_addr="${4:-$ANYTLS_STANDARD_LISTEN_ADDR}"
  pick_existing_listen_port "$service_name" "$preferred_port" "$fallback_port" "$listen_addr"
}

validate_client_server() {
  local value="$1"

  CLIENT_SERVER="$value" python3 - <<'PY'
import ipaddress
import os
import re
import sys

value = os.environ.get('CLIENT_SERVER', '').strip()
if not value:
    raise SystemExit(1)

for forbidden in ('://', '/', ' ', '?', '#', '@'):
    if forbidden in value:
        raise SystemExit(1)

host = value
if host.startswith('[') and host.endswith(']'):
    host = host[1:-1]

if ':' in host:
    try:
        ipaddress.IPv6Address(host)
    except ValueError:
        raise SystemExit(1)
    raise SystemExit(0)

try:
    ipaddress.IPv4Address(host)
    raise SystemExit(0)
except ValueError:
    pass

domain_pattern = re.compile(r'^(?=.{1,253}$)(?!-)[A-Za-z0-9-]{1,63}(?<!-)(\.(?!-)[A-Za-z0-9-]{1,63}(?<!-))*$')
if domain_pattern.fullmatch(host):
    raise SystemExit(0)

raise SystemExit(1)
PY
}

validate_import_token() {
  local value="$1"
  [[ "$value" =~ ^[A-Za-z0-9]{6,64}$ ]]
}

generate_password() {
  if command -v openssl >/dev/null 2>&1; then
    openssl rand -base64 24 | tr -d '=+/\n' | cut -c1-32
    return 0
  fi

  tr -dc 'A-Za-z0-9' </dev/urandom | head -c 32
}

generate_token() {
  if command -v openssl >/dev/null 2>&1; then
    openssl rand -hex 6
    return 0
  fi

  tr -dc 'a-f0-9' </dev/urandom | head -c 12
}

format_host_for_url() {
  local host="$1"
  if [[ "$host" == *:* && "$host" != \[*\] ]]; then
    printf "[%s]" "$host"
    return 0
  fi
  printf "%s" "$host"
}

is_valid_public_listen_port() {
  local port="$1"
  [[ "$port" =~ ^[0-9]+$ ]] || return 1
  (( port >= 1 && port <= 65535 ))
}

detect_haproxy_public_listen_port() {
  local internal_port="$1"
  local haproxy_config_path="$2"

  if [[ -z "$haproxy_config_path" || ! -f "$haproxy_config_path" ]]; then
    return 1
  fi

  PUBLIC_HAPROXY_CONFIG="$haproxy_config_path" \
  PUBLIC_INTERNAL_PORT="$internal_port" \
  python3 - <<'PY'
import os
import re
import shlex

config_path = os.environ['PUBLIC_HAPROXY_CONFIG']
try:
    internal_port = int(os.environ['PUBLIC_INTERNAL_PORT'])
except (TypeError, ValueError):
    raise SystemExit(1)


def endpoint_port(value):
    if value.isdigit():
        return int(value)
    match = re.search(r':([0-9]+)$', value)
    if match is None:
        return None
    return int(match.group(1))


sections = []
current = None
default_backend = None

try:
    with open(config_path, 'r', encoding='utf-8') as fp:
        for raw_line in fp:
            try:
                tokens = shlex.split(raw_line, comments=True, posix=True)
            except ValueError:
                continue
            if not tokens:
                continue

            directive = tokens[0].lower()
            if directive in ('frontend', 'backend', 'listen', 'defaults'):
                name = tokens[1] if len(tokens) > 1 else directive
                current = {
                    'kind': directive,
                    'name': name,
                    'bind_ports': [],
                    'server_ports': [],
                    'backend_refs': [],
                }
                sections.append(current)
                continue

            if current is None:
                continue

            if directive == 'bind' and len(tokens) >= 2 and current['kind'] in ('frontend', 'listen'):
                for token in tokens[1:]:
                    port = endpoint_port(token)
                    if port is not None:
                        current['bind_ports'].append(port)
                        break
            elif directive == 'server' and len(tokens) >= 3 and current['kind'] in ('backend', 'listen'):
                port = endpoint_port(tokens[2])
                if port is not None:
                    current['server_ports'].append(port)
            elif directive in ('default_backend', 'use_backend') and len(tokens) >= 2 and current['kind'] == 'frontend':
                current['backend_refs'].append(tokens[1])
            elif directive == 'default_backend' and len(tokens) >= 2 and current['kind'] == 'defaults':
                default_backend = tokens[1]
except OSError:
    raise SystemExit(1)

matching_backends = {
    section['name']
    for section in sections
    if section['kind'] in ('backend', 'listen') and internal_port in section['server_ports']
}

for section in sections:
    if section['kind'] == 'listen':
        if internal_port in section['server_ports']:
            for port in section['bind_ports']:
                print(port)
                raise SystemExit(0)
        continue

    if section['kind'] != 'frontend':
        continue

    backend_refs = section['backend_refs'] or ([default_backend] if default_backend else [])
    if not matching_backends.intersection(backend_refs):
        continue
    for port in section['bind_ports']:
        print(port)
        raise SystemExit(0)

raise SystemExit(1)
PY
}

detect_nginx_stream_public_listen_port() {
  local internal_port="$1"
  local nginx_config_path="$2"

  if [[ -z "$nginx_config_path" || ! -f "$nginx_config_path" ]]; then
    return 1
  fi

  PUBLIC_NGINX_CONFIG="$nginx_config_path" \
  PUBLIC_INTERNAL_PORT="$internal_port" \
  python3 - <<'PY'
import glob
import os
import re

root_config_path = os.environ['PUBLIC_NGINX_CONFIG']
try:
    internal_port = int(os.environ['PUBLIC_INTERNAL_PORT'])
except (TypeError, ValueError):
    raise SystemExit(1)

if not os.path.isfile(root_config_path):
    raise SystemExit(1)

nginx_base_dir = os.path.dirname(os.path.abspath(root_config_path))
SKIP_TOP_BLOCKS = {'http', 'mail', 'events'}


def tokenize_nginx(text):
    tokens = []
    buf = []
    has_token = False
    i = 0
    n = len(text)
    while i < n:
        ch = text[i]
        if ch in (' ', '\t', '\r', '\n'):
            if has_token:
                tokens.append((''.join(buf), False))
                buf = []
                has_token = False
            i += 1
            continue
        if ch == '#' and not has_token:
            while i < n and text[i] != '\n':
                i += 1
            continue
        if ch in ('{', '}', ';'):
            if has_token:
                tokens.append((''.join(buf), False))
                buf = []
                has_token = False
            tokens.append((ch, True))
            i += 1
            continue
        if ch in ("'", '"'):
            quote = ch
            has_token = True
            i += 1
            while i < n and text[i] != quote:
                if text[i] == '\\' and i + 1 < n:
                    i += 1
                buf.append(text[i])
                i += 1
            if i < n:
                i += 1
            continue
        if ch == '\\' and i + 1 < n:
            has_token = True
            i += 1
            buf.append(text[i])
            i += 1
            continue
        has_token = True
        buf.append(ch)
        i += 1
    if has_token:
        tokens.append((''.join(buf), False))
    return tokens


def parse_tokens(tokens, pos=0):
    stmts = []
    args = []
    n = len(tokens)
    while pos < n:
        val, is_punct = tokens[pos]
        pos += 1
        if is_punct:
            if val == ';':
                if args:
                    stmts.append(('directive', args))
                    args = []
            elif val == '{':
                body, pos = parse_tokens(tokens, pos)
                stmts.append(('block', args, body))
                args = []
            elif val == '}':
                if args:
                    stmts.append(('directive', args))
                return stmts, pos
        else:
            args.append(val)
    if args:
        stmts.append(('directive', args))
    return stmts, pos


def resolve_include_paths(pattern, current_file):
    if os.path.isabs(pattern):
        matches = sorted(glob.glob(pattern))
    else:
        matches = sorted(glob.glob(os.path.join(nginx_base_dir, pattern)))
        if not matches:
            cur_dir = os.path.dirname(os.path.abspath(current_file))
            if cur_dir != nginx_base_dir:
                matches = sorted(glob.glob(os.path.join(cur_dir, pattern)))
    return [p for p in matches if os.path.isfile(p)]


def load_expanded_stmts(file_path, active_files, depth=0):
    real = os.path.realpath(file_path)
    if real in active_files or depth > 16:
        return []
    try:
        with open(file_path, 'r', encoding='utf-8', errors='replace') as fp:
            raw = fp.read()
    except OSError:
        return []
    stmts, _ = parse_tokens(tokenize_nginx(raw))
    return expand_stmts(stmts, file_path, active_files | {real}, depth)


def expand_stmts(stmts, current_file, active_files, depth):
    out = []
    for stmt in stmts:
        if stmt[0] == 'directive':
            args = stmt[1]
            if len(args) == 2 and args[0] == 'include':
                for inc_path in resolve_include_paths(args[1], current_file):
                    out.extend(load_expanded_stmts(inc_path, active_files, depth + 1))
                continue
            out.append(stmt)
        else:
            header = stmt[1]
            body = stmt[2]
            block_name = header[0].lower() if header else ''
            if block_name in SKIP_TOP_BLOCKS:
                out.append(('block', header, []))
            else:
                out.append(('block', header, expand_stmts(body, current_file, active_files, depth)))
    return out


def split_host_port(value):
    if not value or value.startswith('unix:'):
        return None, None
    if value.isdigit():
        return '', int(value)
    if value.startswith('['):
        m = re.match(r'^\[([^\]]+)\]:([0-9]+)$', value)
        if m:
            return m.group(1).lower(), int(m.group(2))
        return None, None
    m = re.match(r'^([^:]+):([0-9]+)$', value)
    if m:
        return m.group(1).lower(), int(m.group(2))
    return None, None


def is_loopback_host(host):
    return host in ('localhost', '::1') or host.startswith('127.')


def is_local_backend_host(host):
    return is_loopback_host(host) or host in ('', '0.0.0.0', '::', '*')


def parse_local_target_port(value):
    host, port = split_host_port(value)
    if port is None or not (1 <= port <= 65535):
        return None
    if not is_local_backend_host(host):
        return None
    return port


def parse_public_listen_port(args):
    if len(args) < 2:
        return None
    opts = [opt.lower() for opt in args[2:]]
    if 'udp' in opts:
        return None
    host, port = split_host_port(args[1])
    if port is None or not (1 <= port <= 65535):
        return None
    if is_loopback_host(host):
        return None
    return port


top_stmts = load_expanded_stmts(root_config_path, frozenset())
stream_stmts = []
saw_http_or_stream = False
for stmt in top_stmts:
    if stmt[0] == 'block' and stmt[1]:
        bname = stmt[1][0].lower()
        if bname == 'stream':
            saw_http_or_stream = True
            stream_stmts.extend(stmt[2])
        elif bname in SKIP_TOP_BLOCKS:
            saw_http_or_stream = True

if not saw_http_or_stream:
    stream_stmts = top_stmts

matching_upstreams = set()
var_targets = {}
servers = []

for stmt in stream_stmts:
    if stmt[0] != 'block' or not stmt[1]:
        continue
    header = stmt[1]
    body = stmt[2]
    bname = header[0].lower()
    if bname == 'upstream' and len(header) >= 2:
        uname = header[1]
        for item in body:
            if item[0] == 'directive' and len(item[1]) >= 2 and item[1][0].lower() == 'server':
                if 'down' in [opt.lower() for opt in item[1][2:]]:
                    continue
                if parse_local_target_port(item[1][1]) == internal_port:
                    matching_upstreams.add(uname)
                    break
    elif bname in ('map', 'split_clients') and len(header) >= 3:
        var_name = header[2]
        if var_name.startswith('$'):
            targets = var_targets.setdefault(var_name, [])
            for item in body:
                if item[0] == 'directive' and len(item[1]) == 2:
                    targets.append(item[1][1])
    elif bname == 'server':
        listen_ports = []
        proxy_targets = []
        for item in body:
            if item[0] != 'directive' or not item[1]:
                continue
            dname = item[1][0].lower()
            if dname == 'listen':
                p = parse_public_listen_port(item[1])
                if p is not None and p not in listen_ports:
                    listen_ports.append(p)
            elif dname == 'proxy_pass' and len(item[1]) >= 2:
                proxy_targets.append(item[1][1])
        if listen_ports and proxy_targets:
            servers.append((listen_ports, proxy_targets))


def target_reaches_internal_port(target, seen_vars=frozenset()):
    if parse_local_target_port(target) == internal_port:
        return True
    if target in matching_upstreams:
        return True
    if target.startswith('$') and target in var_targets and target not in seen_vars:
        next_seen = seen_vars | {target}
        return any(target_reaches_internal_port(val, next_seen) for val in var_targets[target])
    return False


for listen_ports, proxy_targets in servers:
    if any(target_reaches_internal_port(t) for t in proxy_targets):
        print(listen_ports[0])
        raise SystemExit(0)

raise SystemExit(1)
PY
}

detect_public_listen_port() {
  local internal_port="$1"
  local override_port="${2:-}"
  local haproxy_config_path="${3:-${PUBLIC_HAPROXY_CONFIG_PATH:-/etc/haproxy/haproxy.cfg}}"
  local nginx_config_path="${4:-${PUBLIC_NGINX_CONFIG_PATH:-/etc/nginx/nginx.conf}}"
  local detected_port

  if is_valid_public_listen_port "$override_port"; then
    printf "%s" "$override_port"
    return 0
  fi

  if detected_port="$(detect_haproxy_public_listen_port "$internal_port" "$haproxy_config_path" 2>/dev/null)" && is_valid_public_listen_port "$detected_port"; then
    printf "%s" "$detected_port"
    return 0
  fi

  if detected_port="$(detect_nginx_stream_public_listen_port "$internal_port" "$nginx_config_path" 2>/dev/null)" && is_valid_public_listen_port "$detected_port"; then
    printf "%s" "$detected_port"
    return 0
  fi

  return 1
}

resolve_public_listen_port() {
  local internal_port="$1"
  local override_port="${2:-}"
  local haproxy_config_path="${3:-${PUBLIC_HAPROXY_CONFIG_PATH:-/etc/haproxy/haproxy.cfg}}"
  local nginx_config_path="${4:-${PUBLIC_NGINX_CONFIG_PATH:-/etc/nginx/nginx.conf}}"
  local public_port

  public_port="$(detect_public_listen_port "$internal_port" "$override_port" "$haproxy_config_path" "$nginx_config_path" 2>/dev/null || true)"
  printf "%s" "${public_port:-$internal_port}"
}

is_safe_removal_path() {
  local path="$1"
  local resolved

  if [[ -z "$path" ]]; then
    return 1
  fi

  resolved="$(realpath -m "$path" 2>/dev/null || true)"
  if [[ -z "$resolved" ]]; then
    return 1
  fi

  case "$resolved" in
    /etc/sing-box/*|/root/sing-box-proxy/*|/root/proxy/*)
      return 0
      ;;
    *)
      return 1
      ;;
  esac
}

backup_file_if_exists() {
  local file_path="$1"
  if [[ ! -f "$file_path" ]]; then
    printf ""
    return 0
  fi

  local backup_path
  backup_path="${file_path}.bak-$(date +%Y%m%d%H%M%S)"
  cp "$file_path" "$backup_path"
  printf "%s" "$backup_path"
}

resolve_singbox_binary() {
  if [[ -x "$BINARY_PATH" ]]; then
    printf "%s" "$BINARY_PATH"
    return 0
  fi

  local candidate
  candidate="$(command -v sing-box 2>/dev/null || true)"
  if [[ -n "$candidate" && -x "$candidate" ]]; then
    printf "%s" "$candidate"
    return 0
  fi

  if [[ -x "/usr/bin/sing-box" ]]; then
    printf "%s" "/usr/bin/sing-box"
    return 0
  fi

  printf ""
}

validate_config_file() {
  local config_path="$1"
  local bin
  bin="$(resolve_singbox_binary)"
  [[ -n "$bin" ]] || die "未找到 sing-box 二进制，请先执行安装。"
  "$bin" check -c "$config_path" >/dev/null
}

fetch_latest_version() {
  local api_url json version
  api_url="https://api.github.com/repos/${GITHUB_REPO}/releases/latest"

  json="$(curl -fsSL "$api_url")" || die "从 GitHub API 获取最新版本失败。"
  version="$(printf "%s" "$json" | grep -m1 '"tag_name"' | sed -E 's/.*"v?([^\"]+)".*/\1/')"

  if [[ -z "$version" ]]; then
    die "无法解析 GitHub API 返回的最新版本号。"
  fi

  printf "%s" "$version"
}

current_version() {
  local bin
  bin="$(resolve_singbox_binary)"
  if [[ -z "$bin" ]]; then
    printf ""
    return 0
  fi

  "$bin" version 2>/dev/null | head -n1 | sed -E 's/.*version[[:space:]]+([^[:space:]]+).*/\1/'
}

# 解压 tar.gz：优先用 tar，精简系统（最小化安装的 AlmaLinux / 容器镜像）没有 tar 时用 python3。
extract_tar_gz() {
  local archive_path="$1"
  local dest_dir="$2"
  if command -v tar >/dev/null 2>&1; then
    tar -xzf "$archive_path" -C "$dest_dir"
    return $?
  fi
  python3 - "$archive_path" "$dest_dir" <<'PY'
import sys
import tarfile

archive_path, dest_dir = sys.argv[1], sys.argv[2]
with tarfile.open(archive_path, "r:gz") as archive:
    try:
        archive.extractall(dest_dir, filter="data")
    except TypeError:  # Python < 3.12 不支持 filter 参数
        archive.extractall(dest_dir)
PY
}

download_release() {
  local version="$1"
  local arch="$2"
  local workspace="$3"
  local archive_url archive_path extracted_bin

  archive_url="https://github.com/${GITHUB_REPO}/releases/download/v${version}/sing-box-${version}-linux-${arch}.tar.gz"
  archive_path="${workspace}/sing-box-${version}.tar.gz"

  info "正在下载: ${archive_url}"
  curl -fL --retry 3 --connect-timeout 10 "$archive_url" -o "$archive_path" || die "下载失败。"

  extract_tar_gz "$archive_path" "$workspace" || die "解压失败。"

  extracted_bin="$(find "$workspace" -type f -name sing-box | head -n1 || true)"
  if [[ -z "$extracted_bin" ]]; then
    die "解压后未找到 sing-box 可执行文件。"
  fi

  printf "%s" "$extracted_bin"
}

backup_existing_binary() {
  if [[ ! -f "$BINARY_PATH" ]]; then
    return 0
  fi

  local backup_path
  backup_path="${BINARY_PATH}.bak-$(date +%Y%m%d%H%M%S)"
  cp "$BINARY_PATH" "$backup_path"
  ok "已创建备份: ${backup_path}"
}

install_binary_file() {
  local source_path="$1"
  mkdir -p "$INSTALL_DIR"
  install -m 0755 "$source_path" "$BINARY_PATH"
  ok "已安装二进制: ${BINARY_PATH}"
}

install_or_update_version() {
  local target_version="$1"
  target_version="$(normalize_version "$target_version")"

  local arch temp_dir extracted_bin final_version
  arch="$(detect_arch)"
  temp_dir="$(mktemp -d)"

  extracted_bin="$(download_release "$target_version" "$arch" "$temp_dir")"
  backup_existing_binary
  install_binary_file "$extracted_bin"

  rm -rf "$temp_dir"

  final_version="$(current_version)"
  if [[ -z "$final_version" ]]; then
    die "安装完成但无法读取 sing-box 版本。"
  fi

  ok "sing-box 版本: ${final_version}"
}

list_service_candidates() {
  systemctl list-unit-files --type=service --no-legend 2>/dev/null \
    | awk '{print $1}' \
    | grep -E '^sing-box.*\.service$' \
    | grep -vE '@\.service$' \
    | grep -vxF "$SINGBOX_DOMAIN_STATS_SERVICE_NAME" || true
}

service_exists() {
  local service_name
  service_name="$(normalize_service_name "$1")"
  systemctl cat "$service_name" >/dev/null 2>&1
}

extract_config_path_from_service() {
  local service_name exec_line
  service_name="$(normalize_service_name "$1")"

  exec_line="$(systemctl cat "$service_name" 2>/dev/null | grep -E '^ExecStart=' | tail -n1 || true)"
  if [[ -z "$exec_line" ]]; then
    printf ""
    return 0
  fi

  if [[ "$exec_line" =~ -c[[:space:]]+([^[:space:]]+) ]]; then
    printf "%s" "${BASH_REMATCH[1]}"
  else
    printf ""
  fi
}

is_service_active() {
  local service_name
  service_name="$(normalize_service_name "$1")"
  systemctl is-active --quiet "$service_name"
}

is_service_enabled() {
  local service_name
  service_name="$(normalize_service_name "$1")"
  systemctl is-enabled --quiet "$service_name"
}

is_noninteractive() {
  [[ "$SBP_NONINTERACTIVE" == "true" ]]
}

# ask_text <变量名> <答案键> <提示> [secret]
# 交互模式从终端读取；非交互模式取对应答案，未提供时为空（由调用方按默认值处理）。
# 非交互模式下同一个键被再次询问，说明调用方校验失败，直接报错退出而不是无限重试。
ask_text() {
  local __sbp_var="$1"
  local __sbp_key="$2"
  local __sbp_prompt="$3"
  local __sbp_secret="${4:-}"
  local __sbp_value=""

  if is_noninteractive; then
    if [[ -n "${SBP_ANSWER_ASKED[$__sbp_key]:-}" ]]; then
      if [[ "$__sbp_secret" == "secret" || "$__sbp_key" =~ (psk|password) ]]; then
        die "参数 ${__sbp_key} 的值无效。"
      fi
      die "参数 ${__sbp_key} 的值无效：${SBP_ANSWERS[$__sbp_key]:-（未填写）}"
    fi
    SBP_ANSWER_ASKED[$__sbp_key]=1
    __sbp_value="${SBP_ANSWERS[$__sbp_key]:-}"
  elif [[ "$__sbp_secret" == "secret" ]]; then
    read -r -s -p "$__sbp_prompt" __sbp_value
    printf "\n" >&2
  else
    read -r -p "$__sbp_prompt" __sbp_value
  fi

  printf -v "$__sbp_var" '%s' "$__sbp_value"
}

# prompt_yes_no <提示> <默认 y|n> [答案键]
prompt_yes_no() {
  local prompt="$1"
  local default_value="$2"
  local key="${3:-}"
  local answer

  if is_noninteractive; then
    answer="$default_value"
    if [[ -n "$key" && -n "${SBP_ANSWERS[$key]:-}" ]]; then
      answer="${SBP_ANSWERS[$key]}"
    fi
    case "${answer,,}" in
      y|yes|true|1|是) info "${prompt} → 是"; return 0 ;;
      n|no|false|0|否) info "${prompt} → 否"; return 1 ;;
      *) die "参数 ${key:-confirm} 只能是 y 或 n：${answer}" ;;
    esac
  fi

  while true; do
    if [[ "$default_value" == "y" ]]; then
      read -r -p "${prompt} [Y/n]: " answer
      answer="${answer:-y}"
    else
      read -r -p "${prompt} [y/N]: " answer
      answer="${answer:-n}"
    fi

    case "${answer,,}" in
      y|yes|是|shi) return 0 ;;
      n|no|否|fou) return 1 ;;
      *) warn "请输入 y 或 n。" ;;
    esac
  done
}

service_unit_file_path() {
  local service_name
  service_name="$(normalize_service_name "$1")"
  printf "/etc/systemd/system/%s" "$service_name"
}

uninstall_singbox_full_flow() {
  warn "完整卸载将删除 sing-box 二进制和全部 sing-box 服务。"
  if ! prompt_yes_no "确认继续完整卸载吗？" "n" confirm; then
    return 0
  fi

  local confirm
  ask_text confirm confirm_text "输入 UNINSTALL（或“卸载”）继续: "
  if [[ "$confirm" != "UNINSTALL" && "$confirm" != "卸载" ]]; then
    warn "确认口令不匹配，已取消。"
    return 0
  fi

  local services unit service
  services="$(list_service_candidates)"

  local config_paths=()
  while IFS= read -r service; do
    [[ -z "$service" ]] && continue
    if service_exists "$service"; then
      local cfg
      cfg="$(extract_config_path_from_service "$service")"
      if [[ -n "$cfg" ]]; then
        config_paths+=("$cfg")
      fi
    fi
  done <<< "$services"

  while IFS= read -r service; do
    [[ -z "$service" ]] && continue
    if ! prompt_yes_no "卸载服务 ${service}？" "y"; then
      continue
    fi
    systemctl disable --now "$service" >/dev/null 2>&1 || true
    ok "已停止并禁用服务: ${service}"
    unit="$(service_unit_file_path "$service")"
    if [[ -f "$unit" ]]; then
      rm -f "$unit"
      ok "已删除 unit 文件: ${unit}"
    fi
  done <<< "$services"

  if systemctl cat "$CLIENT_IMPORT_HTTP_SERVICE" >/dev/null 2>&1; then
    systemctl disable --now "$CLIENT_IMPORT_HTTP_SERVICE" >/dev/null 2>&1 || true
    ok "已停止并禁用服务: ${CLIENT_IMPORT_HTTP_SERVICE}"
    unit="$(service_unit_file_path "$CLIENT_IMPORT_HTTP_SERVICE")"
    if [[ -f "$unit" ]]; then
      rm -f "$unit"
      ok "已删除 unit 文件: ${unit}"
    fi
  fi

  if prompt_yes_no "删除 sing-box 二进制 ${BINARY_PATH}？" "y" delete_binary; then
    if [[ -f "$BINARY_PATH" ]]; then
      rm -f "$BINARY_PATH"
      ok "已删除二进制: ${BINARY_PATH}"
    fi
  fi

  if prompt_yes_no "删除备份二进制 ${BINARY_PATH}.bak-* ?" "n" delete_backups; then
    find "$INSTALL_DIR" -maxdepth 1 -type f -name 'sing-box.bak-*' -print -delete || true
    ok "已删除 ${INSTALL_DIR} 下的备份二进制"
  fi

  if prompt_yes_no "删除服务引用的配置文件？" "y" delete_configs; then
    local cfg_path
    for cfg_path in "${config_paths[@]}"; do
      if [[ -f "$cfg_path" ]]; then
        local remove_cfg_default
        remove_cfg_default="n"
        if is_safe_removal_path "$cfg_path"; then
          remove_cfg_default="y"
        fi
        if prompt_yes_no "删除配置文件 ${cfg_path}？" "$remove_cfg_default"; then
          rm -f "$cfg_path"
          ok "已删除配置文件: ${cfg_path}"
        fi
      fi
    done
  fi

  if prompt_yes_no "删除 /etc/sing-box 目录？" "n" delete_config_dir; then
    if [[ -d "/etc/sing-box" ]]; then
      rm -rf "/etc/sing-box"
      ok "已删除目录: /etc/sing-box"
    fi
  fi

  if prompt_yes_no "删除 AnyTLS/VLESS/SOCKS5 元数据和客户端导入文件？" "y" delete_metadata; then
    rm -rf "$ANYTLS_METADATA_DIR" "$VLESS_REALITY_METADATA_DIR" "$VLESS_REALITY_LEGACY_METADATA_DIR" "$SOCKS5_METADATA_DIR" "$SOCKS5_LEGACY_METADATA_DIR" "$CLIENT_IMPORT_DIR" "$CLIENT_IMPORT_PUBLISH_DIR"
    ok "已删除 ${ANYTLS_METADATA_DIR}、${VLESS_REALITY_METADATA_DIR}、${VLESS_REALITY_LEGACY_METADATA_DIR}、${SOCKS5_METADATA_DIR}、${SOCKS5_LEGACY_METADATA_DIR}、${CLIENT_IMPORT_DIR} 和 ${CLIENT_IMPORT_PUBLISH_DIR}"
  fi

  systemctl daemon-reload
  systemctl reset-failed >/dev/null 2>&1 || true
  ok "sing-box 完整卸载完成"
}

uninstall_menu_flow() {
  while true; do
    printf "\n卸载选项：\n"
    printf "1) 卸载单个 AnyTLS 服务\n"
    printf "2) 完整卸载 sing-box\n"
    printf "0) 返回\n\n"

    local choice
    read -r -p "请选择卸载操作: " choice

    case "$choice" in
      1)
        if [[ "$ANYTLS_MODULE_LOADED" != "true" ]]; then
          warn "AnyTLS 模块缺失，无法执行该功能。"
          return 0
        fi
        prompt_service_name
        uninstall_anytls_service_flow "$CURRENT_SERVICE_NAME"
        return 0
        ;;
      2)
        uninstall_singbox_full_flow
        return 0
        ;;
      0)
        return 0
        ;;
      *)
        warn "无效选项。"
        ;;
    esac
  done
}

pick_default_service() {
  local candidates
  candidates="$(list_service_candidates)"

  if printf "%s\n" "$candidates" | grep -qx 'sing-box-anytls.service'; then
    printf "sing-box-anytls.service"
    return 0
  fi

  if [[ -n "$candidates" ]]; then
    printf "%s\n" "$candidates" | head -n1
    return 0
  fi

  printf "%s" "$DEFAULT_SERVICE_NAME"
}

prompt_service_name() {
  local default_service user_input
  default_service="$(pick_default_service)"

  if [[ -n "$CURRENT_SERVICE_NAME" ]]; then
    default_service="$CURRENT_SERVICE_NAME"
  fi

  ask_text user_input service "服务名 [${default_service}]: "
  user_input="${user_input:-$default_service}"
  CURRENT_SERVICE_NAME="$(normalize_service_name "$user_input")"
}

write_default_config_if_missing() {
  local config_path="$1"
  if [[ -f "$config_path" ]]; then
    return 0
  fi

  mkdir -p "$(dirname "$config_path")"
  cat > "$config_path" <<'JSON'
{
  "log": {
    "level": "info",
    "timestamp": true
  },
  "inbounds": [
    {
      "type": "socks",
      "tag": "socks-in",
      "listen": "127.0.0.1",
      "listen_port": 1080
    }
  ],
  "outbounds": [
    {
      "type": "direct",
      "tag": "direct"
    }
  ],
  "route": {
    "final": "direct"
  }
}
JSON

  ok "已创建默认配置: ${config_path}"
}

write_service_file() {
  local service_name="$1"
  local config_path="$2"
  local service_file bin

  service_name="$(normalize_service_name "$service_name")"
  service_file="/etc/systemd/system/${service_name}"
  bin="$(resolve_singbox_binary)"
  bin="${bin:-$BINARY_PATH}"

  cat > "$service_file" <<EOF
[Unit]
Description=sing-box Proxy Service
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
ExecStart=${bin} run -c ${config_path}
Restart=on-failure
RestartSec=3
LimitNOFILE=1048576

[Install]
WantedBy=multi-user.target
EOF

  systemctl daemon-reload
  ok "已写入服务文件: ${service_file}"
}

apply_service_state() {
  local service_name="$1"
  service_name="$(normalize_service_name "$service_name")"

  if prompt_yes_no "开机自启 ${service_name}？" "y"; then
    systemctl enable "$service_name"
    ok "已启用 ${service_name}"
  fi

  if is_service_active "$service_name"; then
    if prompt_yes_no "立即重启运行中的服务 ${service_name}？" "y"; then
      systemctl restart "$service_name"
      ok "已重启 ${service_name}"
    fi
  else
    if prompt_yes_no "立即启动 ${service_name}？" "y"; then
      systemctl start "$service_name"
      ok "已启动 ${service_name}"
    fi
  fi
}

apply_service_state_auto() {
  local service_name="$1"
  service_name="$(normalize_service_name "$service_name")"

  if systemctl enable "$service_name" >/dev/null 2>&1; then
    ok "已启用 ${service_name}"
  else
    warn "启用开机自启失败: ${service_name}"
  fi

  if is_service_active "$service_name"; then
    if systemctl restart "$service_name"; then
      ok "已重启 ${service_name}"
    else
      warn "重启服务失败: ${service_name}"
      return 1
    fi
  else
    if systemctl start "$service_name"; then
      ok "已启动 ${service_name}"
    else
      warn "启动服务失败: ${service_name}"
      return 1
    fi
  fi
}

is_valid_port() {
  local port_value="$1"
  [[ "$port_value" =~ ^[0-9]+$ ]] || return 1
  (( port_value >= 1 && port_value <= 65535 ))
}

generate_self_signed_cert() {
  local cert_path="$1"
  local key_path="$2"
  local common_name="$3"

  command -v openssl >/dev/null 2>&1 || die "生成自签证书需要 openssl。"

  mkdir -p "$(dirname "$cert_path")"
  mkdir -p "$(dirname "$key_path")"

  openssl req -x509 -nodes -newkey rsa:2048 \
    -days 3650 \
    -keyout "$key_path" \
    -out "$cert_path" \
    -subj "/CN=${common_name}" >/dev/null 2>&1 || die "生成自签证书失败。"

  chmod 644 "$cert_path"
  chmod 600 "$key_path"
  ok "已生成自签证书: ${cert_path}"
  ok "已生成私钥: ${key_path}"
}

configure_service_flow() {
  if [[ -z "$(resolve_singbox_binary)" ]]; then
    die "未找到 sing-box 二进制，请先执行安装。"
  fi

  prompt_service_name

  local existing_config_path default_config_path config_path
  existing_config_path=""
  if service_exists "$CURRENT_SERVICE_NAME"; then
    existing_config_path="$(extract_config_path_from_service "$CURRENT_SERVICE_NAME")"
  fi

  default_config_path="${existing_config_path:-$DEFAULT_CONFIG_PATH}"
  ask_text config_path config_path "配置路径 [${default_config_path}]: "
  config_path="${config_path:-$default_config_path}"

  if [[ ! -f "$config_path" ]]; then
    warn "未找到配置: ${config_path}"
    if prompt_yes_no "现在创建默认配置？" "y" create_default_config; then
      write_default_config_if_missing "$config_path"
    else
      die "启动服务需要配置文件。"
    fi
  fi

  write_service_file "$CURRENT_SERVICE_NAME" "$config_path"
  apply_service_state "$CURRENT_SERVICE_NAME"
}

show_status() {
  local version default_service bin

  bin="$(resolve_singbox_binary)"
  version="$(current_version)"
  if [[ -n "$version" ]]; then
    printf "sing-box 二进制 : %s\n" "${bin:-$BINARY_PATH}"
    printf "sing-box 版本   : %s\n" "$version"
  else
    printf "sing-box 二进制 : 未安装\n"
  fi

  printf "\n已发现的 sing-box 服务：\n"
  local units
  units="$(list_service_candidates)"
  if [[ -z "$units" ]]; then
    printf "  （无）\n"
  else
    while IFS= read -r unit; do
      [[ -z "$unit" ]] && continue
      printf "  - %s | active=%s | enabled=%s\n" \
        "$unit" \
        "$(systemctl is-active "$unit" 2>/dev/null || true)" \
        "$(systemctl is-enabled "$unit" 2>/dev/null || true)"
    done <<< "$units"
  fi

  default_service="$(pick_default_service)"
  printf "\n当前脚本默认服务: %s\n" "$default_service"

  printf "\nSnell Server：\n"
  if systemctl cat "$SNELL_SERVICE_NAME" >/dev/null 2>&1; then
    printf "  - %s | active=%s | enabled=%s | binary=%s | config=%s\n" \
      "$SNELL_SERVICE_NAME" \
      "$(systemctl is-active "$SNELL_SERVICE_NAME" 2>/dev/null || true)" \
      "$(systemctl is-enabled "$SNELL_SERVICE_NAME" 2>/dev/null || true)" \
      "$SNELL_BINARY_PATH" \
      "$SNELL_CONFIG_PATH"
  else
    printf "  （无）\n"
  fi

  printf "\nTrustTunnel Endpoint：\n"
  if declare -F trusttunnel_service_exists >/dev/null 2>&1 && trusttunnel_service_exists "$TRUSTTUNNEL_SERVICE_NAME"; then
    printf "  - %s | active=%s | enabled=%s | binary=%s | config=%s\n" \
      "$TRUSTTUNNEL_SERVICE_NAME" \
      "$(systemctl is-active "$TRUSTTUNNEL_SERVICE_NAME" 2>/dev/null || true)" \
      "$(systemctl is-enabled "$TRUSTTUNNEL_SERVICE_NAME" 2>/dev/null || true)" \
      "$TRUSTTUNNEL_ENDPOINT_BINARY" \
      "${TRUSTTUNNEL_INSTALL_DIR}/vpn.toml"
  else
    printf "  （无）\n"
  fi
}

install_flow() {
  local latest_version target_version

  latest_version="$(fetch_latest_version)"
  ask_text target_version singbox_version "目标版本 [${latest_version}]: "
  target_version="${target_version:-$latest_version}"

  install_or_update_version "$target_version"

  if prompt_yes_no "现在配置 systemd 服务？" "y" configure_service; then
    configure_service_flow
  fi
}

update_flow() {
  local installed latest_version target_version
  installed="$(current_version)"

  if [[ -z "$installed" ]]; then
    warn "当前未安装 sing-box，切换到安装流程。"
    install_flow
    return 0
  fi

  latest_version="$(fetch_latest_version)"
  printf "当前版本: %s\n" "$installed"
  printf "最新版本: %s\n" "$latest_version"

  ask_text target_version singbox_version "目标版本 [${latest_version}]: "
  target_version="${target_version:-$latest_version}"

  if [[ "$(normalize_version "$target_version")" == "$(normalize_version "$installed")" ]]; then
    if ! prompt_yes_no "目标版本与当前版本一致，仍要重装吗？" "n" reinstall_same; then
      return 0
    fi
  fi

  install_or_update_version "$target_version"

  prompt_service_name
  if service_exists "$CURRENT_SERVICE_NAME"; then
    if prompt_yes_no "更新后重启 ${CURRENT_SERVICE_NAME}？" "y" restart_after_update; then
      if is_service_active "$CURRENT_SERVICE_NAME"; then
        systemctl restart "$CURRENT_SERVICE_NAME"
        ok "已重启 ${CURRENT_SERVICE_NAME}"
      else
        warn "${CURRENT_SERVICE_NAME} 当前未运行。"
        if prompt_yes_no "立即启动 ${CURRENT_SERVICE_NAME}？" "y"; then
          systemctl start "$CURRENT_SERVICE_NAME"
          ok "已启动 ${CURRENT_SERVICE_NAME}"
        fi
      fi
    fi
  else
    warn "未找到服务: ${CURRENT_SERVICE_NAME}"
    if prompt_yes_no "现在创建服务？" "y" create_service; then
      configure_service_flow
    fi
  fi
}

print_header() {
  printf "\n"
  printf "sing-box 代理管理脚本 %s\n" "$SCRIPT_VERSION"
  printf "二进制路径: %s\n" "$BINARY_PATH"
  printf "\n"
}

proxy_menu_flow() {
  while true; do
    local i group_label

    printf "\nProxy 菜单：\n"

    if (( ${#PROTOCOL_GROUP_LABELS[@]} == 0 )); then
      printf "  （当前没有可用协议模块）\n"
    else
      for i in "${!PROTOCOL_GROUP_LABELS[@]}"; do
        printf "%d) %s\n" "$((i + 1))" "${PROTOCOL_GROUP_LABELS[$i]}"
      done
    fi

    printf "0) 返回\n\n"
    read -r -p "请选择协议分类: " choice

    if [[ "$choice" == "0" ]]; then
      return 0
    fi

    if ! [[ "$choice" =~ ^[0-9]+$ ]]; then
      warn "无效选项。"
      continue
    fi

    if (( choice < 1 || choice > ${#PROTOCOL_GROUP_LABELS[@]} )); then
      warn "无效选项。"
      continue
    fi

    group_label="${PROTOCOL_GROUP_LABELS[$((choice - 1))]}"
    protocol_group_menu_flow "$group_label"
  done
}

protocol_group_menu_flow() {
  local group_label="$1"

  while true; do
    local i handler
    local group_indexes=()

    for i in "${!PROTOCOL_ITEM_GROUPS[@]}"; do
      if [[ "${PROTOCOL_ITEM_GROUPS[$i]}" == "$group_label" ]]; then
        group_indexes+=("$i")
      fi
    done

    printf "\n%s 菜单：\n" "$group_label"

    if (( ${#group_indexes[@]} == 0 )); then
      printf "  （当前分类下没有可用操作）\n"
    else
      for i in "${!group_indexes[@]}"; do
        printf "%d) %s\n" "$((i + 1))" "${PROTOCOL_ITEM_LABELS[${group_indexes[$i]}]}"
      done
    fi

    printf "0) 返回\n\n"
    read -r -p "请选择操作: " choice

    if [[ "$choice" == "0" ]]; then
      return 0
    fi

    if ! [[ "$choice" =~ ^[0-9]+$ ]]; then
      warn "无效选项。"
      continue
    fi

    if (( choice < 1 || choice > ${#group_indexes[@]} )); then
      warn "无效选项。"
      continue
    fi

    handler="${PROTOCOL_ITEM_HANDLERS[${group_indexes[$((choice - 1))]}]}"
    if ! declare -F "$handler" >/dev/null 2>&1; then
      warn "菜单处理函数不存在: ${handler}"
      continue
    fi

    "$handler"
    pause
  done
}

main_menu() {
  while true; do
    print_header
    printf "1) 安装 sing-box\n"
    printf "2) 更新 sing-box\n"
    printf "3) 配置 systemd 服务\n"
    printf "4) 查看状态\n"
    printf "5) Proxy\n"
    printf "6) 卸载\n"
    printf "0) 退出\n\n"

    read -r -p "请选择操作: " choice

    case "$choice" in
      1)
        install_flow
        pause
        ;;
      2)
        update_flow
        pause
        ;;
      3)
        configure_service_flow
        pause
        ;;
      4)
        show_status
        pause
        ;;
      5)
        proxy_menu_flow
        ;;
      6)
        uninstall_menu_flow
        pause
        ;;
      0)
        ok "已退出。"
        exit 0
        ;;
      *)
        warn "无效选项。"
        pause
        ;;
    esac
  done
}

# ---------------------------------------------------------------------------
# 非交互 agent 模式：供本地图形控制台通过 SSH 调用。
# 所有子命令都不会读取 stdin；结构化结果写 stdout，日志写 stderr。
# ---------------------------------------------------------------------------

agent_json_string() {
  local value="$1"
  local out="" ch code i
  for (( i = 0; i < ${#value}; i++ )); do
    ch="${value:i:1}"
    case "$ch" in
      '"') out+='\"' ;;
      '\') out+='\\' ;;
      $'\n') out+='\n' ;;
      $'\r') out+='\r' ;;
      $'\t') out+='\t' ;;
      *)
        printf -v code '%d' "'$ch" 2>/dev/null || code=32
        if (( code >= 0 && code < 32 )); then
          printf -v ch '\\u%04x' "$code"
        fi
        out+="$ch"
        ;;
    esac
  done
  printf '"%s"' "$out"
}

agent_protocol_for_singbox_service() {
  local service_name="$1"
  local config_path
  config_path="$(extract_config_path_from_service "$service_name")"

  if [[ -n "$config_path" && -f "$config_path" ]]; then
    if [[ "$VLESS_REALITY_MODULE_LOADED" == "true" ]] && config_has_vless_reality_inbound "$config_path" 2>/dev/null; then
      printf "vless_reality"
      return 0
    fi
    if [[ "$SOCKS5_MODULE_LOADED" == "true" ]] && config_has_socks5_inbound "$config_path" 2>/dev/null; then
      printf "socks5"
      return 0
    fi
    if [[ "$ANYTLS_MODULE_LOADED" == "true" ]] && config_has_anytls_inbound "$config_path" 2>/dev/null; then
      printf "anytls"
      return 0
    fi
  fi

  case "$service_name" in
    "$VLESS_REALITY_STANDARD_SERVICE_NAME") printf "vless_reality" ;;
    "$SOCKS5_STANDARD_SERVICE_NAME") printf "socks5" ;;
    "$ANYTLS_STANDARD_SERVICE_NAME") printf "anytls" ;;
    *) printf "sing-box" ;;
  esac
}

agent_managed_units() {
  list_service_candidates
  if systemctl cat "$SNELL_SERVICE_NAME" >/dev/null 2>&1; then
    printf "%s\n" "$SNELL_SERVICE_NAME"
  fi
  if systemctl cat "$TRUSTTUNNEL_SERVICE_NAME" >/dev/null 2>&1; then
    printf "%s\n" "$TRUSTTUNNEL_SERVICE_NAME"
  fi
  if systemctl cat "$CLIENT_IMPORT_HTTP_SERVICE" >/dev/null 2>&1; then
    printf "%s\n" "$CLIENT_IMPORT_HTTP_SERVICE"
  fi
}

agent_require_managed_unit() {
  local unit="$1"
  local managed
  validate_service_name "$unit" || die "服务名不合法: ${unit}"
  managed="$(agent_managed_units)"
  if ! grep -qxF -- "$unit" <<< "$managed"; then
    die "不是本脚本管理的服务: ${unit}"
  fi
}

agent_status() {
  local version bin os_name unit protocol config_path first
  bin="$(resolve_singbox_binary)"
  version="$(current_version)"
  os_name=""
  if [[ -r /etc/os-release ]]; then
    os_name="$(. /etc/os-release && printf "%s" "${PRETTY_NAME:-${NAME:-}}")"
  fi

  printf '{'
  printf '"hostname":%s,' "$(agent_json_string "$(hostname 2>/dev/null || true)")"
  printf '"server_identity":%s,' "$(agent_json_string "$(default_server_identity)")"
  printf '"arch":%s,' "$(agent_json_string "$(uname -m)")"
  printf '"os":%s,' "$(agent_json_string "$os_name")"
  printf '"script_version":%s,' "$(agent_json_string "$SCRIPT_VERSION")"
  printf '"singbox":{"installed":%s,"version":%s,"binary":%s},' \
    "$([[ -n "$version" ]] && printf true || printf false)" \
    "$(agent_json_string "$version")" \
    "$(agent_json_string "${bin:-$BINARY_PATH}")"
  printf '"modules":{"anytls":%s,"vless_reality":%s,"socks5":%s,"snell":%s,"trusttunnel":%s},' \
    "$ANYTLS_MODULE_LOADED" "$VLESS_REALITY_MODULE_LOADED" "$SOCKS5_MODULE_LOADED" "$SNELL_MODULE_LOADED" "$TRUSTTUNNEL_MODULE_LOADED"

  printf '"services":['
  first="true"
  while IFS= read -r unit; do
    [[ -z "$unit" ]] && continue
    case "$unit" in
      "$SNELL_SERVICE_NAME")
        protocol="snell"
        config_path="$SNELL_CONFIG_PATH"
        ;;
      "$TRUSTTUNNEL_SERVICE_NAME")
        protocol="trusttunnel"
        config_path="${TRUSTTUNNEL_INSTALL_DIR}/vpn.toml"
        ;;
      "$CLIENT_IMPORT_HTTP_SERVICE")
        protocol="import-http"
        config_path=""
        ;;
      *)
        protocol="$(agent_protocol_for_singbox_service "$unit")"
        config_path="$(extract_config_path_from_service "$unit")"
        ;;
    esac

    [[ "$first" == "true" ]] || printf ','
    first="false"
    printf '{"unit":%s,"protocol":%s,"active":%s,"enabled":%s,"config":%s}' \
      "$(agent_json_string "$unit")" \
      "$(agent_json_string "$protocol")" \
      "$(agent_json_string "$(systemctl is-active "$unit" 2>/dev/null || true)")" \
      "$(agent_json_string "$(systemctl is-enabled "$unit" 2>/dev/null || true)")" \
      "$(agent_json_string "$config_path")"
  done < <(agent_managed_units)
  printf ']}\n'
}

agent_params() {
  local protocol="${1:-}"
  local unit="${2:-}"

  case "$protocol" in
    anytls)
      [[ "$ANYTLS_MODULE_LOADED" == "true" ]] || die "AnyTLS 模块未加载。"
      unit="${unit:-$(pick_default_service)}"
      agent_require_managed_unit "$unit"
      show_anytls_parameters_for_service "$unit"
      ;;
    vless_reality)
      [[ "$VLESS_REALITY_MODULE_LOADED" == "true" ]] || die "VLESS Reality 模块未加载。"
      unit="${unit:-$VLESS_REALITY_STANDARD_SERVICE_NAME}"
      agent_require_managed_unit "$unit"
      show_vless_reality_parameters_for_service "$unit"
      ;;
    socks5)
      [[ "$SOCKS5_MODULE_LOADED" == "true" ]] || die "SOCKS5 模块未加载。"
      unit="${unit:-$SOCKS5_STANDARD_SERVICE_NAME}"
      agent_require_managed_unit "$unit"
      show_socks5_parameters_for_service "$unit"
      ;;
    snell)
      [[ "$SNELL_MODULE_LOADED" == "true" ]] || die "Snell 模块未加载。"
      show_snell_parameters_for_service "$SNELL_SERVICE_NAME"
      ;;
    trusttunnel)
      [[ "$TRUSTTUNNEL_MODULE_LOADED" == "true" ]] || die "TrustTunnel 模块未加载。"
      show_trusttunnel_parameters_for_service "$TRUSTTUNNEL_SERVICE_NAME"
      ;;
    *)
      die "未知协议: ${protocol}"
      ;;
  esac
}

agent_service() {
  local unit="${1:-}"
  local action="${2:-}"

  agent_require_managed_unit "$unit"
  case "$action" in
    start|stop|restart|enable|disable)
      systemctl "$action" "$unit"
      ok "${unit}: ${action} 完成"
      ;;
    *)
      die "不支持的服务操作: ${action}"
      ;;
  esac
}

agent_logs() {
  local unit="${1:-}"
  local lines="${2:-200}"

  agent_require_managed_unit "$unit"
  [[ "$lines" =~ ^[0-9]+$ ]] && (( lines >= 1 && lines <= 5000 )) || die "行数不合法: ${lines}"
  journalctl -u "$unit" -n "$lines" --no-pager 2>&1 || true
}

# 图形控制台可执行的操作白名单：操作名 → 处理函数。
agent_run_handler() {
  case "$1" in
    singbox.install) printf "install_flow" ;;
    singbox.update) printf "update_flow" ;;
    singbox.uninstall) printf "uninstall_singbox_full_flow" ;;
    anytls.configure) printf "anytls_wizard_flow" ;;
    anytls.uninstall) printf "agent_uninstall_anytls" ;;
    vless_reality.configure) printf "vless_reality_wizard_flow" ;;
    socks5.configure) printf "socks5_wizard_flow" ;;
    snell.configure) printf "snell_wizard_flow" ;;
    snell.upgrade_v6) printf "upgrade_snell_to_v6_flow" ;;
    snell.update) printf "update_snell_server_flow" ;;
    snell.uninstall) printf "uninstall_snell_flow" ;;
    trusttunnel.configure) printf "trusttunnel_wizard_flow" ;;
    trusttunnel.update) printf "update_trusttunnel_flow" ;;
    trusttunnel.uninstall) printf "uninstall_trusttunnel_flow" ;;
    *) return 1 ;;
  esac
}

agent_uninstall_anytls() {
  local service_name="${SBP_ANSWERS[service]:-$ANYTLS_STANDARD_SERVICE_NAME}"
  agent_require_managed_unit "$(normalize_service_name "$service_name")"
  uninstall_anytls_service_flow "$service_name"
}

# 从 stdin 读取 key=value 形式的答案（避免密码等出现在进程参数里）。
agent_read_answers() {
  local line key
  while IFS= read -r line || [[ -n "$line" ]]; do
    [[ -z "$line" ]] && continue
    key="${line%%=*}"
    if [[ "$line" != *=* || ! "$key" =~ ^[a-z0-9_]{1,40}$ ]]; then
      die "答案格式不合法: ${key}"
    fi
    SBP_ANSWERS[$key]="${line#*=}"
  done
}

agent_run() {
  local action="${1:-}"
  local handler
  handler="$(agent_run_handler "$action")" || die "未知操作: ${action}"
  declare -F "$handler" >/dev/null 2>&1 || die "操作 ${action} 所需的模块未加载。"

  if [[ "${2:-}" == "--answers-stdin" ]]; then
    agent_read_answers
  fi

  # 之后任何遗漏的 read 都会立即读到 EOF 失败，而不是卡住等待输入。
  exec </dev/null
  SBP_NONINTERACTIVE="true"
  # 日志会显示在图形界面里：关掉 curl 的进度条，但保留错误信息。
  curl() { command curl -sS "$@"; }

  info "开始执行: ${action}"
  "$handler"
  ok "操作完成: ${action}"
}

agent_speedtest() {
  local download_mb="${1:-25}"
  local upload_mb="${2:-10}"
  local custom_url="${3:-}"

  if [[ ! "$download_mb" =~ ^[0-9]+$ ]] || (( download_mb < 1 || download_mb > 200 )); then
    die "下载测试大小不合法: ${download_mb}（允许 1-200 MB）"
  fi
  if [[ ! "$upload_mb" =~ ^[0-9]+$ ]] || (( upload_mb < 0 || upload_mb > 100 )); then
    die "上传测试大小不合法: ${upload_mb}（允许 0-100 MB）"
  fi
  if [[ -n "$custom_url" && ! "$custom_url" =~ ^https?://[^[:space:]]+$ ]]; then
    die "测速地址不合法: ${custom_url}"
  fi

  local provider="cloudflare"
  local cf_ua="Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
  local ping_url="https://speed.cloudflare.com/__down?bytes=0"
  local down_bytes=$((download_mb * 1000000))
  local down_url="https://speed.cloudflare.com/__down?bytes=${down_bytes}"
  local up_bytes=$((upload_mb * 1000000))
  local up_url="https://speed.cloudflare.com/__up"

  if [[ -n "$custom_url" ]]; then
    provider="custom"
    ping_url="$custom_url"
    down_url="$custom_url"
    upload_mb=0
    up_bytes=0
  fi

  printf '{"type":"start","provider":%s,"downloadMb":%s,"uploadMb":%s,"url":%s}\n' \
    "$(agent_json_string "$provider")" "$download_mb" "$upload_mb" "$(agent_json_string "$down_url")"

  # 1. Cloudflare 节点与出口信息
  if [[ "$provider" == "cloudflare" ]]; then
    printf '{"type":"stage","stage":"meta"}\n'
    local meta_json
    meta_json="$(command curl -fsSL --connect-timeout 6 --max-time 8 \
      -A "$cf_ua" -H "Referer: https://speed.cloudflare.com/" -H "Origin: https://speed.cloudflare.com" \
      "https://speed.cloudflare.com/meta" 2>/dev/null | tr -d '\r\n' || true)"
    if [[ "$meta_json" == \{*\} ]]; then
      printf '{"type":"meta","data":%s}\n' "$meta_json"
    fi
  fi

  # 2. 延迟与抖动（5 次采样）
  printf '{"type":"stage","stage":"latency"}\n'
  local i ping_out http_code ttfb_sec ms_val samples_str=""
  for i in 1 2 3 4 5; do
    if [[ "$provider" == "cloudflare" ]]; then
      ping_out="$(command curl -sS -o /dev/null --connect-timeout 6 --max-time 10 \
        -A "$cf_ua" -H "Referer: https://speed.cloudflare.com/" \
        -w '%{http_code} %{time_starttransfer}' "$ping_url" 2>/dev/null || printf '000 0')"
    else
      ping_out="$(command curl -sS -I -o /dev/null --connect-timeout 6 --max-time 10 -A "$cf_ua" -w '%{http_code} %{time_starttransfer}' "$ping_url" 2>/dev/null || printf '000 0')"
    fi
    http_code="${ping_out%% *}"
    ttfb_sec="${ping_out#* }"
    if [[ "$http_code" =~ ^[23] ]]; then
      ms_val="$(awk -v s="$ttfb_sec" 'BEGIN { printf "%.1f", s * 1000 }')"
      samples_str="${samples_str}${samples_str:+ }${ms_val}"
      printf '{"type":"ping","index":%d,"total":5,"ms":%s,"ok":true}\n' "$i" "$ms_val"
    else
      printf '{"type":"ping","index":%d,"total":5,"ms":null,"ok":false,"code":%s}\n' "$i" "$(agent_json_string "$http_code")"
    fi
  done

  if [[ -n "$samples_str" ]]; then
    awk -v list="$samples_str" 'BEGIN {
      n = split(list, a, " ");
      min = a[1] + 0; max = a[1] + 0; sum = 0; jsum = 0;
      for (i = 1; i <= n; i++) {
        v = a[i] + 0;
        if (v < min) min = v;
        if (v > max) max = v;
        sum += v;
        if (i > 1) {
          d = v - (a[i-1] + 0);
          if (d < 0) d = -d;
          jsum += d;
        }
      }
      avg = sum / n;
      jit = (n > 1) ? (jsum / (n - 1)) : 0;
      printf "{\"type\":\"latency\",\"minMs\":%.1f,\"avgMs\":%.1f,\"maxMs\":%.1f,\"jitterMs\":%.1f,\"okCount\":%d,\"total\":5}\n", min, avg, max, jit, n;
    }'
  else
    printf '{"type":"latency","minMs":null,"avgMs":null,"maxMs":null,"jitterMs":null,"okCount":0,"total":5}\n'
  fi

  # 3. 下载测速
  printf '{"type":"stage","stage":"download","targetBytes":%d}\n' "$down_bytes"
  if command -v python3 >/dev/null 2>&1; then
    python3 - "$down_url" "$down_bytes" "$provider" "$cf_ua" <<'PY'
import json, subprocess, sys, time

url, target, provider, ua = sys.argv[1], int(sys.argv[2]), sys.argv[3], sys.argv[4]
t0 = time.monotonic()
last_t = t0
last_b = 0
total = 0

cmd = ["curl", "-fsSL", "--connect-timeout", "8", "--max-time", "45", "-A", ua]
if provider == "cloudflare":
    cmd += ["-H", "Referer: https://speed.cloudflare.com/", "-H", "Origin: https://speed.cloudflare.com"]
cmd.append(url)

proc = subprocess.Popen(cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
try:
    while True:
        chunk = proc.stdout.read(65536)
        if not chunk:
            break
        total += len(chunk)
        now = time.monotonic()
        dt = now - last_t
        if dt >= 0.08:
            elapsed = now - t0
            mbps = (total * 8.0) / (elapsed * 1_000_000.0) if elapsed > 0 else 0.0
            inst = ((total - last_b) * 8.0) / (dt * 1_000_000.0) if dt > 0 else 0.0
            print(json.dumps({
                "type": "download_progress",
                "bytes": total,
                "targetBytes": target,
                "elapsedMs": round(elapsed * 1000),
                "mbps": round(mbps, 2),
                "instantMbps": round(inst, 2),
            }), flush=True)
            last_t = now
            last_b = total
finally:
    err = proc.stderr.read().decode("utf-8", "replace").strip()
    code = proc.wait()

elapsed = max(time.monotonic() - t0, 0.001)
if code != 0 or total == 0:
    print(json.dumps({"type": "error", "stage": "download", "message": err or f"下载失败 (exit {code})"}), flush=True)
else:
    mbps = (total * 8.0) / (elapsed * 1_000_000.0)
    mbs = total / (elapsed * 1_000_000.0)
    print(json.dumps({
        "type": "download",
        "bytes": total,
        "elapsedMs": round(elapsed * 1000),
        "mbps": round(mbps, 2),
        "mbs": round(mbs, 2),
    }), flush=True)
PY
  else
    local down_out dl_bytes dl_time dl_speed
    down_out="$(command curl -fsSL --connect-timeout 8 --max-time 45 \
      -A "$cf_ua" -H "Referer: https://speed.cloudflare.com/" -H "Origin: https://speed.cloudflare.com" \
      -o /dev/null -w '%{size_download} %{time_total} %{speed_download}' "$down_url" 2>/dev/null || true)"
    if [[ -n "$down_out" ]]; then
      read -r dl_bytes dl_time dl_speed <<< "$down_out"
      awk -v b="$dl_bytes" -v t="$dl_time" -v s="$dl_speed" 'BEGIN {
        mbps = (s * 8.0) / 1000000.0;
        mbs = s / 1000000.0;
        printf "{\"type\":\"download\",\"bytes\":%.0f,\"elapsedMs\":%.0f,\"mbps\":%.2f,\"mbs\":%.2f}\n", b, t * 1000, mbps, mbs;
      }'
    else
      printf '{"type":"error","stage":"download","message":"下载测速失败"}\n'
    fi
  fi

  # 4. 上传测速（仅 Cloudflare 默认模式）
  if (( upload_mb > 0 )); then
    printf '{"type":"stage","stage":"upload","targetBytes":%d}\n' "$up_bytes"
    if command -v python3 >/dev/null 2>&1; then
      python3 - "$up_url" "$up_bytes" "$cf_ua" <<'PY'
import json, subprocess, sys, time

url, target, ua = sys.argv[1], int(sys.argv[2]), sys.argv[3]
block = b"\x00" * 65536
sent = 0
t0 = time.monotonic()
last_t = t0
last_b = 0

proc = subprocess.Popen(
    [
        "curl", "-fsS", "--connect-timeout", "8", "--max-time", "45",
        "-A", ua,
        "-H", "Referer: https://speed.cloudflare.com/",
        "-H", "Origin: https://speed.cloudflare.com",
        "-X", "POST",
        "-H", "Content-Type: application/octet-stream",
        "-H", f"Content-Length: {target}",
        "--data-binary", "@-",
        "-o", "/dev/null",
        url,
    ],
    stdin=subprocess.PIPE,
    stderr=subprocess.PIPE,
)
try:
    while sent < target:
        n = min(len(block), target - sent)
        proc.stdin.write(block[:n])
        sent += n
        now = time.monotonic()
        dt = now - last_t
        if dt >= 0.08:
            elapsed = now - t0
            mbps = (sent * 8.0) / (elapsed * 1_000_000.0) if elapsed > 0 else 0.0
            inst = ((sent - last_b) * 8.0) / (dt * 1_000_000.0) if dt > 0 else 0.0
            print(json.dumps({
                "type": "upload_progress",
                "bytes": sent,
                "targetBytes": target,
                "elapsedMs": round(elapsed * 1000),
                "mbps": round(mbps, 2),
                "instantMbps": round(inst, 2),
            }), flush=True)
            last_t = now
            last_b = sent
    proc.stdin.close()
except BrokenPipeError:
    pass

err = proc.stderr.read().decode("utf-8", "replace").strip()
code = proc.wait()
elapsed = max(time.monotonic() - t0, 0.001)
if code != 0:
    print(json.dumps({"type": "error", "stage": "upload", "message": err or f"上传失败 (exit {code})"}), flush=True)
else:
    mbps = (sent * 8.0) / (elapsed * 1_000_000.0)
    mbs = sent / (elapsed * 1_000_000.0)
    print(json.dumps({
        "type": "upload",
        "bytes": sent,
        "elapsedMs": round(elapsed * 1000),
        "mbps": round(mbps, 2),
        "mbs": round(mbs, 2),
    }), flush=True)
PY
    else
      local up_out ul_bytes ul_time ul_speed
      up_out="$(dd if=/dev/zero bs=1000000 count="$upload_mb" 2>/dev/null | command curl -fsS --connect-timeout 8 --max-time 45 -A "$cf_ua" -H "Referer: https://speed.cloudflare.com/" -H "Origin: https://speed.cloudflare.com" -X POST -H 'Content-Type: application/octet-stream' --data-binary @- -o /dev/null -w '%{size_upload} %{time_total} %{speed_upload}' "$up_url" 2>/dev/null || true)"
      if [[ -n "$up_out" ]]; then
        read -r ul_bytes ul_time ul_speed <<< "$up_out"
        awk -v b="$ul_bytes" -v t="$ul_time" -v s="$ul_speed" 'BEGIN {
          mbps = (s * 8.0) / 1000000.0;
          mbs = s / 1000000.0;
          printf "{\"type\":\"upload\",\"bytes\":%.0f,\"elapsedMs\":%.0f,\"mbps\":%.2f,\"mbs\":%.2f}\n", b, t * 1000, mbps, mbs;
        }'
      else
        printf '{"type":"error","stage":"upload","message":"上传测速失败"}\n'
      fi
    fi
  fi

  printf '{"type":"done"}\n'
}

agent_usage() {
  cat <<'USAGE'
用法: sing-box-proxy-manager.sh --agent <command> [args]

  status                       输出服务器与服务状态 (JSON)
  params <protocol> [unit]     输出协议参数 (anytls|vless_reality|socks5|snell|trusttunnel)
  service <unit> <action>      start|stop|restart|enable|disable
  logs <unit> [lines]          输出 journalctl 日志
  speedtest [down_mb] [up_mb] [url]
                               执行 Cloudflare（同 Surge 默认）或自定义 URL 测速，按 NDJSON 流式输出
  run <action> [--answers-stdin]
                               非交互执行安装/配置/卸载等操作，答案从 stdin 按 key=value 逐行读取
  menu                         进入交互菜单（用于图形控制台的终端）
USAGE
}

agent_main() {
  local command="${1:-}"
  shift || true

  if [[ "$command" != "menu" ]]; then
    COLOR_RESET=''
    COLOR_RED=''
    COLOR_GREEN=''
    COLOR_YELLOW=''
    COLOR_BLUE=''
  fi

  case "$command" in
    status) agent_status ;;
    params) agent_params "$@" ;;
    service) agent_service "$@" ;;
    logs) agent_logs "$@" ;;
    speedtest) agent_speedtest "$@" ;;
    run) agent_run "$@" ;;
    menu) main_menu ;;
    ""|help|-h|--help) agent_usage ;;
    *) agent_usage >&2; die "未知 agent 命令: ${command}" ;;
  esac
}

main() {
  require_root
  require_commands
  load_protocol_modules

  if [[ "${1:-}" == "--agent" ]]; then
    shift
    agent_main "$@"
    return
  fi

  main_menu
}

main "$@"
