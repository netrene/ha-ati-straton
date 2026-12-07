"""Find Straton lamps on the local network.

Every Pro/Flex lamp announces itself every three seconds with a UDP broadcast
on port 33333: ``{"command": "ping", "id": <serial>}``. Listening for a few
seconds is therefore enough — nothing is sent. It works where mDNS does not
(e.g. multicast filtered by the switch), but not across subnets or VLANs,
since broadcasts do not cross them. The ping carries no role or model; those
come from ``GET /api/info`` after logging in.
"""

from __future__ import annotations

import asyncio
import json
import logging
import socket
from typing import Any

_LOGGER = logging.getLogger(__name__)

DISCOVERY_PORT = 33333
DISCOVERY_SECONDS = 3.5  # a little more than one announcement interval


class _Collector(asyncio.DatagramProtocol):
    def __init__(self) -> None:
        self.found: dict[str, str] = {}

    def datagram_received(self, data: bytes, addr: tuple[Any, ...]) -> None:
        try:
            message = json.loads(data.decode("utf-8", errors="replace"))
        except ValueError:
            return
        if not isinstance(message, dict) or message.get("command") != "ping":
            return
        serial = message.get("id")
        if serial in (None, "") or not addr:
            return
        self.found[str(serial)] = str(addr[0])


def _make_socket() -> socket.socket:
    sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM, socket.IPPROTO_UDP)
    sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    if hasattr(socket, "SO_REUSEPORT"):
        try:
            sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEPORT, 1)
        except OSError:
            pass
    sock.setsockopt(socket.SOL_SOCKET, socket.SO_BROADCAST, 1)
    sock.bind(("", DISCOVERY_PORT))
    sock.setblocking(False)
    return sock


async def async_find_lamps(seconds: float = DISCOVERY_SECONDS) -> dict[str, str]:
    """Listen for lamp announcements and return ``{serial: ip}``.

    Returns an empty dict instead of raising when the port cannot be opened —
    manual entry still works then.
    """
    loop = asyncio.get_running_loop()
    try:
        sock = _make_socket()
    except OSError as err:
        _LOGGER.debug("Straton discovery: cannot listen on UDP %s: %s", DISCOVERY_PORT, err)
        return {}
    transport, protocol = await loop.create_datagram_endpoint(_Collector, sock=sock)
    try:
        await asyncio.sleep(seconds)
    finally:
        transport.close()
    return dict(protocol.found)
