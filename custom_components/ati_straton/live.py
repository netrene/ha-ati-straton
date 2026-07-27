"""Live preview over the lamp's Socket.IO channel.

The lamp speaks Socket.IO on top of Engine.IO v4. Only five frame kinds matter, so this is a
small hand-rolled client rather than another dependency:

===========  ============================================================
``2``        engine ping — answer with ``3``
``0{…}``     engine open — answer with ``40`` (socket.io connect)
``40{…}``    socket.io connected
``42[…]``    event: ``["name", payload]``
send         ``"42" + json([name, payload])``
===========  ============================================================

Preview is **transient**: it changes what the lamp outputs right now and writes
nothing to flash. That is why it does not hang off the save path (``PUT
/api/data``) and is not behind the write guard. The flip side is that a lamp
left in preview stays there — so every exit path sends ``preview-stop``, and an
idle timeout stops it on its own if the browser simply goes away.

Blueprint: ``../ati-straton-app/.../net/StratonLive.kt``.
"""

from __future__ import annotations

import asyncio
import json
import logging
from typing import Any

from .api import ATIStratonApiClient, ATIStratonApiError

_LOGGER = logging.getLogger(__name__)

# A preview nobody touches any more must not keep driving the tank.
IDLE_TIMEOUT = 900  # seconds


class ATIStratonLive:
    """Socket.IO live-preview channel for one lamp."""

    def __init__(self, client: ATIStratonApiClient) -> None:
        """Initialize the live channel."""
        self._client = client
        self._socket: Any = None
        self._reader: asyncio.Task | None = None
        self._idle: asyncio.Task | None = None
        self._connected = asyncio.Event()
        self.preview_active = False

    @property
    def connected(self) -> bool:
        """Return whether the socket is up."""
        return self._connected.is_set()

    async def async_start_preview(self, timelines: list[dict[str, Any]]) -> None:
        """Open the channel and hand the lamp the program to preview."""
        await self._client.put_preview(timelines)
        await self._async_connect()
        self.preview_active = True
        self._restart_idle_timer()

    async def async_preview_node(
        self,
        group_id: int,
        index: int,
        time_s: int,
        value: float,
        palette: dict[str, Any] | None = None,
    ) -> None:
        """Move one support point live — shown at once, not stored.

        ``color`` is **not** the palette id but the palette itself in short form
        (``{_id, values:[{id, value, name}]}``), so the lamp does not have to
        look it up. When only a point is moved the field is omitted.
        """
        payload: dict[str, Any] = {
            "parent": group_id,
            "index": index,
            "time": time_s,
            "value": value,
        }
        if palette is not None:
            payload["color"] = _preview_color(palette)
        await self._async_emit("update-node", payload)

    async def async_preview_timestamp(self, seconds_of_day: int) -> None:
        """Set the time of day the preview shows ("what does 14:00 look like")."""
        await self._async_emit("preview-timestamp", {"value": seconds_of_day})

    async def async_preview_stop(self) -> None:
        """End the preview — the lamp returns to its programmed curve."""
        if self._socket is not None:
            await self._async_emit("preview-stop", {})
        self.preview_active = False
        self._cancel_idle_timer()

    async def async_close(self) -> None:
        """Stop the preview and tear the channel down."""
        try:
            await self.async_preview_stop()
        except ATIStratonApiError as err:  # never block teardown on this
            _LOGGER.debug("ATI Straton preview stop failed on close: %s", err)
        self._cancel_idle_timer()
        if self._reader is not None:
            self._reader.cancel()
            self._reader = None
        socket, self._socket = self._socket, None
        self._connected.clear()
        if socket is not None:
            await socket.close()

    # ---- internals ----

    async def _async_connect(self) -> None:
        if self._socket is not None and not self._socket.closed:
            return
        self._connected.clear()
        self._socket = await self._client.open_socket()
        self._reader = asyncio.create_task(self._async_read())
        try:
            async with asyncio.timeout(10):
                await self._connected.wait()
        except TimeoutError as err:
            await self.async_close()
            raise ATIStratonApiError("ATI Straton socket did not connect") from err

    async def _async_read(self) -> None:
        """Answer the engine handshake and keep the socket alive."""
        socket = self._socket
        if socket is None:
            return
        try:
            async for msg in socket:
                text = getattr(msg, "data", None)
                if not isinstance(text, str) or not text:
                    continue
                if text == "2":
                    await socket.send_str("3")  # ping → pong
                elif text.startswith("40"):
                    self._connected.set()
                elif text.startswith("0"):
                    await socket.send_str("40")  # engine open → socket.io connect
                elif text.startswith("42"):
                    self._handle_event(text[2:])
        except asyncio.CancelledError:
            raise
        except Exception as err:  # noqa: BLE001 - a dropped socket is not fatal
            _LOGGER.debug("ATI Straton socket ended: %s", err)
        finally:
            self._connected.clear()

    def _handle_event(self, raw: str) -> None:
        try:
            payload = json.loads(raw)
        except ValueError:
            return
        if isinstance(payload, list) and payload:
            _LOGGER.debug("ATI Straton event: %s", payload[0])

    async def _async_emit(self, event: str, payload: dict[str, Any]) -> None:
        socket = self._socket
        if socket is None or socket.closed:
            raise ATIStratonApiError("ATI Straton socket is not connected")
        await socket.send_str("42" + json.dumps([event, payload]))
        self._restart_idle_timer()

    def _restart_idle_timer(self) -> None:
        self._cancel_idle_timer()
        self._idle = asyncio.create_task(self._async_idle_stop())

    def _cancel_idle_timer(self) -> None:
        if self._idle is not None:
            self._idle.cancel()
            self._idle = None

    async def _async_idle_stop(self) -> None:
        """Leave preview on our own when nobody touches it any more."""
        try:
            await asyncio.sleep(IDLE_TIMEOUT)
        except asyncio.CancelledError:
            return
        _LOGGER.info("ATI Straton preview idle — returning to the program")
        self._idle = None
        try:
            await self.async_close()
        except ATIStratonApiError as err:
            _LOGGER.debug("ATI Straton idle stop failed: %s", err)


def _preview_color(palette: dict[str, Any]) -> dict[str, Any]:
    """Shorten a palette the way ``_getColorForPreview`` does: id and channels."""
    values = []
    for channel in palette.get("values", []):
        if not isinstance(channel, dict):
            continue
        values.append(
            {
                "id": channel.get("id"),
                "value": channel.get("value"),
                "name": channel.get("name"),
            }
        )
    return {"_id": palette.get("id", palette.get("_id")), "values": values}
