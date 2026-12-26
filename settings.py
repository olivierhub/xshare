"""Xshare's single-user command line and optional TOML configuration."""
import argparse
import ipaddress
import os
from pathlib import Path
try:
    import tomllib
except ImportError:  # Python 3.10 (Ubuntu 22.04)
    import tomli as tomllib

from yarl import URL

FPS = (15, 30, 60)
HEIGHTS = (720, 1080, 1440, 2160)


def window_id(value):
    xid = int(value, 0)
    if not 0 < xid <= 0xffffffff:
        raise ValueError("Invalid X11 window ID")
    return hex(xid)


def proxy_origin(value):
    if not isinstance(value, str) or not value.isascii() or not value.isprintable():
        raise ValueError("Expected an HTTPS origin")
    url = URL(value)
    if (url.scheme != "https" or not url.host or url.user is not None or not url.port
            or str(url.origin()) != value or any(c in value for c in " *\\,")):
        raise ValueError("Use an exact HTTPS origin like https://host.example:8765 (no trailing slash)")
    return value


def read_config(path):
    with path.open("rb") as f:
        data = tomllib.load(f)
    fields = {
        "server": {"bind": str, "port": int, "cert": str, "key": str, "proxy_origins": list,
                   "pam_origin": str},
        "stream": {"allow_control": bool, "audio": bool, "clipboard": bool, "software": bool,
                   "microphone": bool, "camera": bool,
                   "window": str, "fps": int, "height": int},
    }
    for section, table in data.items():
        if section not in fields or not isinstance(table, dict):
            raise ValueError(f"Unknown or invalid section [{section}]")
        for key, value in table.items():
            if type(value) is not fields[section].get(key):
                raise ValueError(f"Unknown setting or wrong type for {section}.{key}")
    options = data.get("server", {})
    stream = data.get("stream", {})
    options["view_only"] = not stream.pop("allow_control", True)
    options["no_audio"] = not stream.pop("audio", True)
    options["no_clipboard"] = not stream.pop("clipboard", True)
    options["no_microphone"] = not stream.pop("microphone", True)
    options["no_camera"] = not stream.pop("camera", True)
    options.update(stream)
    for name in ("cert", "key"):
        if name in options:
            p = Path(options[name]).expanduser()
            if not p.is_absolute():
                raise ValueError(f"server.{name} must be an absolute path")
            options[name] = str(p)
    return options


def parse_args(argv=None):
    parser = argparse.ArgumentParser(prog="xshare", allow_abbrev=False,
                                     description="Share existing X11 windows in a browser")
    parser.add_argument("--config", type=Path, help="Read settings from this TOML file")
    parser.add_argument("action", choices=["serve", "list", "service", "link", "check-config"],
                        nargs="?", default="serve")
    parser.add_argument("--window", type=window_id, help="Limit the picker to an X window ID")
    parser.add_argument("--view-only", action="store_true", help="Disable input and window activation")
    parser.add_argument("--software", action="store_true", help="Skip hardware encoding")
    parser.add_argument("--no-audio", action="store_true", help="Disable host playback streaming")
    parser.add_argument("--no-microphone", action="store_true", help="Disable client microphone forwarding")
    parser.add_argument("--no-camera", action="store_true", help="Disable client camera forwarding")
    parser.add_argument("--no-clipboard", action="store_true", help="Disable text and image clipboard transfers")
    parser.add_argument("--bind", type=ipaddress.IPv4Address, default="127.0.0.1")
    parser.add_argument("--port", type=int, default=8765)
    parser.add_argument("--cert", help="TLS certificate chain (PEM)")
    parser.add_argument("--key", help="TLS private key (PEM)")
    parser.set_defaults(proxy_origins=[], pam_origin=None, fps=30, height=1080)
    args = parser.parse_args(argv)
    path = args.config
    if path is None and args.action in ("service", "check-config"):
        path = Path(os.getenv("XDG_CONFIG_HOME") or Path.home() / ".config") / "xshare/config.toml"
    if path is not None:
        try:
            parser.set_defaults(**read_config(path))
        except FileNotFoundError:
            if args.config or args.action != "service":
                parser.error(f"Configuration not found: {path}")
        except (ValueError, OSError) as exc:
            parser.error(f"{path}: {exc}")
        args = parser.parse_args(argv)  # Command-line switches override file defaults.
    if not 1 <= args.port <= 65535:
        parser.error("Choose a port from 1 to 65535.")
    if bool(args.cert) != bool(args.key) or (not args.cert and not args.bind.is_loopback):
        parser.error("Use --cert and --key together. TLS is required outside loopback.")
    if args.fps not in FPS or args.height not in HEIGHTS:
        parser.error(f"Choose fps from {FPS} and height from {HEIGHTS}.")
    if args.proxy_origins and (args.cert or not args.bind.is_loopback):
        parser.error("Proxy origins require a loopback HTTP listener.")
    try:
        args.proxy_origins = [proxy_origin(value) for value in args.proxy_origins]
    except ValueError as exc:
        parser.error(str(exc))
    if args.pam_origin is not None and args.pam_origin not in args.proxy_origins:
        parser.error("server.pam_origin must match one of the HTTPS proxy_origins.")
    return args
