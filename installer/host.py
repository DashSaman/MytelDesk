"""Pure installer helpers, compatible with Python 3.6 and the standard library.

Nothing executes commands, changes files or reads configuration at import time.
The caller owns preflight, filesystem permissions, backups and service activation.
"""
import ipaddress
import os
import re
from urllib.parse import urlsplit


BASE_PATH = "/MytellDesk/"


def _literal_value(value, line_number):
    value = value.strip()
    if not value or value[0] not in "\"'":
        return re.sub(r"\s+#.*$", "", value).rstrip()
    quote, escaped = value[0], False
    for index in range(1, len(value)):
        char = value[index]
        if char == quote and not escaped:
            tail = value[index + 1:].strip()
            if not tail or tail.startswith("#"):
                return value[1:index]
            break
        escaped = char == "\\" and not escaped
    # Never include the value: it may be a database password.
    raise ValueError("Malformed quoted configuration at line {}".format(line_number))


def parse_key_values(text):
    """Read literal KEY=value assignments; the last assignment wins.

    Optional outer quotes/export and whitespace-prefixed # comments are accepted.
    Values are never evaluated, expanded or backslash-unescaped. Other lines are
    ignored. An unfinished quoted assignment fails instead of guessing a secret.
    """
    if not isinstance(text, str) or "\x00" in text:
        raise ValueError("Configuration must be text without NUL characters")
    result = {}
    for number, line in enumerate(text.splitlines(), 1):
        match = re.match(r"^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$", line)
        if match:
            result[match.group(1)] = _literal_value(match.group(2), number)
    return result


def read_key_values(path):
    """Read a config such as /etc/issabel.conf without sourcing or logging it."""
    with open(path, "r", encoding="utf-8-sig") as source:
        return parse_key_values(source.read())


def detect_platform(os_release_text, asterisk_version_output, architecture="x86_64"):
    """Validate fixture/command outputs, without executing probes or changing PBX."""
    release = parse_key_values(os_release_text)
    version = release.get("VERSION_ID", "")
    if release.get("ID", "").lower() != "rocky" or not re.match(r"^[0-9]+(?:\.[0-9]+)*$", version):
        raise ValueError("A recognized Rocky Linux version is required")
    major = int(version.split(".")[0])
    if major not in (8, 9):
        raise ValueError("Only Rocky Linux 8 and 9 are supported")
    if architecture != "x86_64":
        raise ValueError("Only x86_64 is supported by this runtime bundle")
    match = re.search(r"^\s*Asterisk\s+(?:certified/)?([0-9]+\.[0-9]+(?:\.[0-9]+)*(?:[-+][A-Za-z0-9._-]+)?)(?:\s|$)",
                      asterisk_version_output, re.M)
    if not match or int(match.group(1).split(".")[0]) not in (16, 18, 20, 22):
        raise ValueError("A recognized Asterisk 16, 18, 20 or 22 version is required")
    return {"os": "rocky", "os_major": major, "os_version": version,
            "asterisk_major": int(match.group(1).split(".")[0]),
            "asterisk_version": match.group(1), "arch": architecture}


def normalize_base_path(base="/MytellDesk/"):
    """Keep the deployed product URL fixed; never turn it into a root proxy."""
    if base not in (BASE_PATH, BASE_PATH.rstrip("/")):
        raise ValueError("The product base must be /MytellDesk/")
    return BASE_PATH


def _public_host(hostname):
    if ":" in hostname:
        return "[{}]".format(ipaddress.IPv6Address(hostname).compressed)
    hostname = hostname.encode("idna").decode("ascii").lower()
    if hostname.endswith("."):
        hostname = hostname[:-1]
    labels = hostname.split(".")
    if len(hostname) > 253 or any(not re.match(r"^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$", label) for label in labels):
        raise ValueError("Invalid hostname")
    if len(labels) == 4 and all(label.isdigit() for label in labels):
        hostname = str(ipaddress.IPv4Address(hostname))
    return hostname


def validate_public_url(url, base="/MytellDesk/"):
    """Canonical HTTPS origin + product base, without userinfo/query/fragment."""
    base = normalize_base_path(base)
    try:
        if not isinstance(url, str) or any(char.isspace() or ord(char) < 32 for char in url) or any(char in url for char in "\\?#"):
            raise ValueError("Invalid URL characters")
        parts = urlsplit(url)
        if parts.scheme != "https" or not parts.hostname or parts.username is not None or parts.password is not None:
            raise ValueError("Invalid URL origin")
        if parts.path not in ("", "/", base, base.rstrip("/")) or parts.netloc.endswith(":"):
            raise ValueError("Invalid URL path or port")
        port = parts.port
        if port is not None and not 1 <= port <= 65535:
            raise ValueError("Invalid URL port")
        authority = _public_host(parts.hostname)
        if port is not None:
            authority += ":{}".format(port)
        return "https://" + authority + base
    except (ValueError, UnicodeError):
        # A rejected URL might contain userinfo or a fragment token. Do not echo it.
        raise ValueError("Public URL must be an HTTPS origin or /MytellDesk/ URL without credentials, query or fragment") from None


GRANT_LINE = re.compile(r"^\s*grant\s+(.+?)\s+on\s+(?:table\s+|function\s+|procedure\s+)?([\w`*]+)\s*\.\s*([\w`*]+)?\s+to\s", re.I)
DESK_GRANTS = ("SELECT", "INSERT", "UPDATE", "DELETE")


def missing_grants(text):
    """Which of SELECT/INSERT/UPDATE/DELETE the Desk database account lacks on asterisk.

    Only GRANT lines on the whole schema (ON `asterisk`.*) and global ones (ON *.*)
    count. Table-level grants and other schemas never do. The result is the sorted
    upper-case list of what is missing, so [] means the account can write PBX
    settings. Pure parsing of SHOW GRANTS output: nothing is executed.
    """
    granted = set()
    for line in (text or "").replace("`", "").splitlines():
        match = GRANT_LINE.match(line)
        if not match:
            continue
        schema, table = match.group(2), match.group(3) or "*"
        if schema == "asterisk":
            if table != "*":
                continue
        elif (schema, table) != ("*", "*"):
            continue
        for name in match.group(1).split(","):
            name = name.strip().upper()
            if name in ("ALL", "ALL PRIVILEGES"):
                granted.update(DESK_GRANTS)
            elif name in DESK_GRANTS:
                granted.add(name)
    return sorted(set(DESK_GRANTS) - granted)


HTTP_SOCKET = re.compile(r"^Server Enabled and Bound to (\S+):(\d+)\s*$", re.M)
HTTP_ANY_ADDRESSES = ("0.0.0.0", "127.0.0.1", "::", "[::]")
TRANSPORT_ROW = re.compile(r"^\s*Transport:\s+\S+\s+([A-Za-z]+)\b", re.M)
CONFIG_SECTION = re.compile(r"^\s*\[\s*([^\]]+?)\s*\]")
CONFIG_OPTION = re.compile(r"^\s*([A-Za-z0-9_]+)\s*=\s*(.*)$")


def http_server_bound(text, port=8088):
    """Why Asterisk's HTTP server does not serve ``port`` for the SIP WebSocket proxy.

    Returns "" when the server is enabled and bound on any or the loopback address at
    ``port``, otherwise the reason. The pattern is anchored at the line start, so the
    "HTTPS Server Enabled ..." line is not a match: the proxy speaks plain ws:// and
    a TLS listener on the port would not serve it. Pure parsing of "http show status".
    """
    port = _port(port)
    text = text if isinstance(text, str) else ""
    if not re.search(r"^\s*HTTP Server Status:\s*$", text, re.M):
        return 'unrecognized "http show status" output'
    if re.search(r"^\s*Server Disabled\b", text, re.M):
        return "Asterisk HTTP server is disabled (enabled=no in http.conf)"
    sockets = [(match.group(1), int(match.group(2))) for match in HTTP_SOCKET.finditer(text)]
    if not sockets:
        return "Asterisk HTTP server is not bound to any port"
    addresses = sorted({address for address, number in sockets if number == port})
    if not addresses:
        ports = ", ".join(str(number) for number in sorted({number for _, number in sockets}))
        return "Asterisk HTTP server is bound on port(s) {} but the WebSocket proxy targets 127.0.0.1:{}".format(ports, port)
    if not set(addresses) & set(HTTP_ANY_ADDRESSES):
        return "Asterisk HTTP server is bound on {} but the WebSocket proxy targets 127.0.0.1:{}".format(", ".join(addresses), port)
    return ""


def _config_value(raw):
    """A configuration value without surrounding quotes or a trailing ;/# comment."""
    value = raw.strip()
    if len(value) >= 2 and value[0] == value[-1] and value[0] in "\"'":
        return value[1:-1].strip()
    return re.split(r"\s*[;#]", value, 1)[0].strip()


def transport_protocols(text):
    """Lower-cased protocol of every PJSIP transport named in ``text``.

    Accepts the ``pjsip show transports`` listing and a configuration file. In a file
    only sections whose ``type`` is ``transport`` contribute their ``protocol``;
    commented lines and sections of another type are ignored. Pure parsing.
    """
    text = text if isinstance(text, str) else ""
    protocols = [match.group(1).lower() for match in TRANSPORT_ROW.finditer(text)]
    sections, options = [], None
    for line in text.splitlines():
        if CONFIG_SECTION.match(line):
            options = {}
            sections.append(options)
        elif options is not None:
            option = CONFIG_OPTION.match(line)
            if option:
                options[option.group(1).lower()] = _config_value(option.group(2))
    for options in sections:
        if options.get("type", "").lower() == "transport" and options.get("protocol"):
            protocols.append(options["protocol"].lower())
    return protocols


AMI_WRITE_PERM = re.compile(r"^\s*write perm:\s*(.*)$", re.M)


def ami_write_classes(text):
    """Lower-cased classes of the ``write perm`` line of ``manager show user <name>``.

    Only the first write perm line counts; the read perm line never does. Returns []
    when there is none, so an unrecognized listing cannot pass as sufficient. Pure parsing.
    """
    match = AMI_WRITE_PERM.search(text if isinstance(text, str) else "")
    if not match:
        return []
    return [name.lower() for name in re.split(r"[,\s]+", match.group(1).strip()) if name]


TERMINAL_COLOUR = re.compile(r"\x1b\[[0-9;]*m")
MODULE_ROW = re.compile(r"^\s*(\S+)\s+.*?\s(\d+)\s+(Not Running|Running)(?=\s|$)", re.M)


def module_show_status(text, module_name):
    """'running', 'not-running' or 'missing': the Status column of one module in ``module show like``.

    The listing of ``asterisk -rx "module show like <name>"`` names each module in the first column,
    ``<name>.so``. Only that row answers, so a module whose name merely contains the name asked for
    never does; a listing without the row (the header and "0 modules loaded") is 'missing'. A module
    that is loaded but declined is 'not-running'. Terminal colours are ignored. Pure parsing.
    """
    name = module_name if isinstance(module_name, str) else ""
    name = (name[:-3] if name.endswith(".so") else name) + ".so"
    for match in MODULE_ROW.finditer(TERMINAL_COLOUR.sub("", text) if isinstance(text, str) else ""):
        if match.group(1) in (name, name[:-3]):
            return "running" if match.group(3) == "Running" else "not-running"
    return "missing"


# `asterisk -rx "sip show settings"`: the jitter buffer part of the old SIP driver's general settings.
JITTER_ROW = re.compile(r"^\s*Jitterbuffer (enabled|forced|max size|impl|log):[ \t]*(\S+)", re.M)
# A fixed buffer below this, in milliseconds, is a few packets deep and no more.
CHAN_SIP_JITTER_ROOM = 100


def chan_sip_jitter_warning(text):
    """Why the jitter buffer the old SIP driver forces on every call cuts a browser leg, or None.

    ``asterisk -rx "sip show settings"`` prints chan_sip's jitter buffer as Asterisk loaded it. With
    the fixed implementation the buffer is one size for the whole call, jbmaxsize, and a packet that
    arrives later than that is dropped: a few packets of room are not enough for the packets of a
    softphone, a trunk or a browser leg. The setting is the administrator's (Asterisk's and Issabel's
    default is 200 ms and no buffer forced), so the doctor only names it. Terminal colours are
    ignored. Pure parsing.
    """
    settings = {match.group(1).lower(): match.group(2) for match in JITTER_ROW.finditer(TERMINAL_COLOUR.sub("", text) if isinstance(text, str) else "")}
    try: size = int(settings.get('max size', ''))
    except ValueError: return None
    if (settings.get('enabled', '').lower() != 'yes' or settings.get('forced', '').lower() != 'yes'
            or settings.get('impl', '').lower() != 'fixed' or size >= CHAN_SIP_JITTER_ROOM):
        return None
    return ('chan_sip forces a fixed jitter buffer of {} ms on every call and drops the packets that arrive later than it; '
            'the packets of a softphone, a trunk or a browser leg arrive with more jitter than that. Asterisk and Issabel '
            'default to 200 ms and no buffer forced: give it room in the PBX (chan_sip general settings, jbimpl=adaptive '
            'or jbmaxsize=200) and reload chan_sip with no call up'.format(size))


# The Desk's block in /etc/asterisk/sip_general_custom.conf: it leaves the SIP WebSocket to PJSIP.
# Both markers are whole lines, as the sidecar markers in pjsip_custom.conf are.
WEBSOCKET_DISABLED_BEGIN = "; BEGIN MytellDesk browser phone (PJSIP serves the SIP WebSocket; do not edit inside this block)"
WEBSOCKET_DISABLED_END = "; END MytellDesk browser phone"
WEBSOCKET_DISABLED_BLOCK = WEBSOCKET_DISABLED_BEGIN + "\nwebsocket_enabled=no\n" + WEBSOCKET_DISABLED_END + "\n"


def _marker_line(text, marker):
    return any(line.rstrip("\r") == marker for line in text.splitlines())


def websocket_disabled_block(text):
    """The content of sip_general_custom.conf with the Desk's chan_sip block appended.

    The block is three lines: the BEGIN marker, ``websocket_enabled=no`` and the END marker. Whatever
    the file had stays first and unchanged, a missing final newline is added in front of the block, and
    the block comes last. None when a BEGIN marker line is already there, so a second call never adds
    a second block and never grows the file. Pure.
    """
    text = text if isinstance(text, str) else ""
    if _marker_line(text, WEBSOCKET_DISABLED_BEGIN):
        return None
    return (text if not text or text.endswith("\n") else text + "\n") + WEBSOCKET_DISABLED_BLOCK


def without_websocket_disabled_block(text):
    """The content without the Desk's chan_sip block, or None when there is no block.

    A block runs from a BEGIN marker line to the first END marker line after it, and the two lines go
    with it. A BEGIN without an END is no block and stays, and so does an END without a BEGIN.
    Everything outside the block is returned character for character, so a file that ended with a
    newline is exactly what it was before ``websocket_disabled_block``. Pure.
    """
    text = text if isinstance(text, str) else ""
    parts = text.split("\n")
    lines = [part + "\n" for part in parts[:-1]] + ([parts[-1]] if parts[-1] else [])
    kept, begin, found = [], None, False
    for line in lines:
        if line.rstrip("\r\n") == WEBSOCKET_DISABLED_BEGIN:
            begin = len(kept)
        elif line.rstrip("\r\n") == WEBSOCKET_DISABLED_END and begin is not None:
            del kept[begin:]
            begin, found = None, True
            continue
        kept.append(line)
    return "".join(kept) if found else None


CHAN_SIP_WEBSOCKET_TRANSPORTS = ("ws", "wss")


def _websocket_transport(value):
    return any(part.strip().lower() in CHAN_SIP_WEBSOCKET_TRANSPORTS for part in value.split(","))


def chan_sip_websocket_phone_count(db_rows, config_texts):
    """How many chan_sip peers register over a WebSocket transport.

    ``db_rows`` is what the installer's read of Issabel's sip table printed, the ``transport`` rows of
    its chan_sip devices, one ``id<TAB>data`` line per peer; ``config_texts`` holds the content of
    chan_sip's configuration files. A peer counts when its transport is ws or wss, in either case,
    alone or in a comma-separated list. Commented lines never count. Pure parsing: the number the
    installer reports.
    """
    peers = set()
    for line in (db_rows if isinstance(db_rows, str) else "").splitlines():
        fields = line.split("\t")
        if len(fields) >= 2 and _websocket_transport(fields[1]):
            peers.add(fields[0])
    count = len(peers)
    for text in config_texts or ():
        for line in (text if isinstance(text, str) else "").splitlines():
            option = CONFIG_OPTION.match(line)
            if option and option.group(1).lower() == "transport" and _websocket_transport(_config_value(option.group(2))):
                count += 1
    return count


def chan_sip_websocket_phones(db_rows, config_texts):
    """True when any chan_sip peer uses a WebSocket transport, counted as chan_sip_websocket_phone_count does.

    Such a peer registers on the WebSocket the browser phone needs PJSIP to serve; moving the
    WebSocket from chan_sip to PJSIP would cut it off. Pure parsing.
    """
    return chan_sip_websocket_phone_count(db_rows, config_texts) > 0


def _port(value):
    if isinstance(value, bool) or not isinstance(value, int) or not 1 <= value <= 65535:
        raise ValueError("Port must be an integer from 1 to 65535")
    return value


def render_apache(base="/MytellDesk/", backend_port=8765, asterisk_http_port=8088):
    """Render only product-prefixed routes, compatible with httpd 2.4.37."""
    base = normalize_base_path(base)
    backend = "127.0.0.1:{}".format(_port(backend_port))
    asterisk = "127.0.0.1:{}".format(_port(asterisk_http_port))
    routes = ((base + "api/", "http://" + backend + "/api/"),
              (base + "ws", "ws://" + backend + "/ws"),
              (base + "sip-ws", "ws://" + asterisk + "/ws"),
              (base, "http://" + backend + "/"))
    lines = ["# MytelDesk: owned URL prefix only; keep websocket routes before the catch-all."]
    for source, destination in routes:
        lines.append('ProxyPass "{}" "{}"'.format(source, destination))
        lines.append('ProxyPassReverse "{}" "{}"'.format(source, destination))
    lines.extend(['RedirectMatch 301 "^/MytellDesk$" "/MytellDesk/"',
                  '<Location "/MytellDesk/">', "    ProxyPreserveHost On", "</Location>"])
    return "\n".join(lines) + "\n"


def render_legacy_apache(base="/MytellDesk/", backend_port=8765, asterisk_http_port=8088):
    """Render the root-level routes a 1.1.0-era Desk served beyond the product prefix.

    Written only for an adopted installation, below the block of ``render_apache``: the
    ``/opdesk`` redirect and the root fallbacks of the old Apache file. The
    ``/MytellDesk/`` routes come from ``render_apache`` and are never emitted here.
    Compatible with httpd 2.4.37.
    """
    normalize_base_path(base)
    backend = "127.0.0.1:{}".format(_port(backend_port))
    asterisk = "127.0.0.1:{}".format(_port(asterisk_http_port))
    routes = (("/api/", "http://" + backend + "/api/"),
              ("/ws", "ws://" + backend + "/ws"),
              ("/sip-ws", "ws://" + asterisk + "/ws"))
    # The capture group keeps the leading slash: /opdesk goes to /MytellDesk and
    # /opdesk/x to /MytellDesk/x; the "^/MytellDesk$" rule of render_apache adds the
    # trailing slash.
    lines = ["# MytelDesk legacy routes: kept only for an adopted 1.1.0-era installation.",
             'RedirectMatch 301 "^/opdesk(/.*)?$" "/MytellDesk$1"']
    for source, destination in routes:
        lines.append('ProxyPass "{}" "{}"'.format(source, destination))
        lines.append('ProxyPassReverse "{}" "{}"'.format(source, destination))
    return "\n".join(lines) + "\n"


def _absolute_path(value):
    value = os.fspath(value)
    if not isinstance(value, str) or not re.match(r"\A/[A-Za-z0-9_.-]+(?:/[A-Za-z0-9_.-]+)*\Z", value) or any(part in (".", "..") for part in value.split("/")):
        raise ValueError("An absolute path without whitespace, traversal or service specifiers is required")
    return value


def _service_identity(value):
    if not isinstance(value, str) or value == "root" or not re.match(r"\A[a-z_][a-z0-9_-]*\Z", value):
        raise ValueError("An unprivileged service account and group are required")
    return value


def render_systemd(node_path, release_dir, env_file, data_dir="/var/lib/myteldesk",
                   service_user="asterisk", service_group="asterisk", protect_system=True, private_tmp=False):
    """Render a prebuilt backend service; the env file owns runtime secrets.

    PrivateTmp defaults off: PBX helpers can share temporary files with Apache or
    Asterisk. Enable it only after validating those integration paths. ProtectSystem
    full makes /etc read-only; only existing Asterisk paths and app data are excepted.
    """
    node_path, release_dir, env_file, data_dir = [_absolute_path(value) for value in (node_path, release_dir, env_file, data_dir)]
    service_user, service_group = _service_identity(service_user), _service_identity(service_group)
    if data_dir in ("/etc", "/usr", "/var", "/var/lib", "/var/spool", "/var/log", "/opt", "/run", "/home", "/root", "/tmp"):
        raise ValueError("A dedicated product data directory is required")
    if not isinstance(protect_system, bool) or not isinstance(private_tmp, bool):
        raise ValueError("Systemd protection options must be booleans")
    lines = ["[Unit]", "Description=MytelDesk operator workspace",
             "After=network-online.target mariadb.service asterisk.service httpd.service", "Wants=network-online.target", "",
             "[Service]", "Type=simple", "User=" + service_user, "Group=" + service_group,
             "WorkingDirectory=" + release_dir + "/backend", "EnvironmentFile=" + env_file,
             "Environment=NODE_ENV=production", "ExecStart=" + node_path + " " + release_dir + "/backend/dist/main.js",
             "NoNewPrivileges=yes", "UMask=0007", "ProtectSystem=" + ("full" if protect_system else "no"),
             "PrivateTmp=" + ("yes" if private_tmp else "no")]
    if protect_system:
        lines.append("ReadWritePaths=-/etc/asterisk -/var/lib/asterisk -/var/spool/asterisk -/var/log/asterisk " + data_dir)
    lines.extend(["Restart=on-failure", "RestartSec=5", "KillMode=mixed", "TimeoutStopSec=30", "",
                  "[Install]", "WantedBy=multi-user.target"])
    return "\n".join(lines) + "\n"
