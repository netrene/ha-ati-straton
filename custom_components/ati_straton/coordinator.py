"""Data coordinator for ATI Straton Pro & Flex lamps."""

from __future__ import annotations

import re
from collections import deque

from dataclasses import dataclass
from datetime import UTC, datetime, time
import logging
from typing import Any

from homeassistant.config_entries import ConfigEntry
from homeassistant.core import HomeAssistant
from homeassistant.exceptions import ConfigEntryAuthFailed
from homeassistant.helpers.update_coordinator import DataUpdateCoordinator, UpdateFailed
from homeassistant.util import dt as dt_util

from .api import ATIStratonApiClient, ATIStratonApiError, ATIStratonAuthError
from .const import DEFAULT_SCAN_INTERVAL, DOMAIN

_LOGGER = logging.getLogger(__name__)


@dataclass(slots=True)
class ATIStratonData:
    """Latest ATI Straton data."""

    info: dict[str, Any]
    state: dict[str, Any]
    timeinfo: dict[str, Any]
    current: dict[str, Any]
    timelines: list[dict[str, Any]]
    spots: list[dict[str, Any]]
    colors: list[dict[str, Any]]
    devices: list[dict[str, Any]]
    version: dict[str, Any]
    uptime: dict[str, Any]
    demo: dict[str, Any] | None
    par_table: list[dict[str, Any]]
    # Mean of the last three ADC readings; set by the coordinator.
    adc_smoothed: float | None = None

    @property
    def device_id(self) -> str | None:
        """Return the local lamp ID."""
        value = self.info.get("id")
        return str(value) if value not in (None, "") else None

    @property
    def device_type(self) -> str | None:
        """Return the local lamp type."""
        value = self.info.get("deviceType")
        return str(value) if value not in (None, "") else None

    @property
    def sw_version(self) -> str | None:
        """Return the software version number."""
        value = self.version.get("number")
        return str(value) if value not in (None, "") else None

    @property
    def is_master(self) -> bool | None:
        """Return whether the *local* lamp is the master.

        Source of truth is ``GET /api/info.isMaster`` — the firmware assigns the
        role and only reports it. Never infer it from "this is the lamp we talk
        to": connecting to the slave returns ``isMaster: false``.
        Returns None when the field is missing.
        """
        value = self.info.get("isMaster")
        return bool(value) if isinstance(value, bool) else None

    @property
    def lamp_serials(self) -> list[str]:
        """Return all lamp serials, local lamp first.

        Derived from the full spot objects in ``timelines[].spots`` — the master
        aggregates every linked lamp there. ``/api/devices`` is only used to fill
        gaps because it may return an error object instead of a list (e.g. on
        firmware 3.0.4); the topology still stands without it.
        """
        serials: list[str] = []
        local = self.device_id
        if local:
            serials.append(str(local))
        for timeline in self.timelines:
            for spot in timeline.get("spots", []):
                if not isinstance(spot, dict):
                    continue
                serial = external_device_id(spot.get("externalId"))
                if serial and serial not in serials:
                    serials.append(serial)
        for device in self.devices:
            serial = first_present(device, "externalId")
            if serial is not None and str(serial) not in serials:
                serials.append(str(serial))
        return serials

    @property
    def master_serial(self) -> str | None:
        """Return the master's serial, or None when it cannot be known.

        If the local lamp is the master, that is it. Sitting on a slave, the
        master is only unambiguous when exactly one other lamp exists — with
        three lamps it would be a guess, so we return None (the caller then
        labels every lamp neutrally).
        """
        local = str(self.device_id) if self.device_id else None
        if self.is_master is None or self.is_master:
            return local
        serials = self.lamp_serials
        if len(serials) == 2:
            return next((s for s in serials if s != local), None)
        return None

    def lamp_role(self, serial: Any) -> str:
        """Return "Master", "Slave" or "Leuchte" for one lamp."""
        serial = str(serial)
        master = self.master_serial
        if master is not None:
            return "Master" if serial == master else "Slave"
        # Master unknown (>2 lamps seen from a slave): we still know that the
        # local lamp reported isMaster: false.
        if self.device_id and serial == str(self.device_id):
            return "Slave"
        return "Leuchte"

    def _device_entry(self, serial: str) -> dict[str, Any] | None:
        """Return the /api/devices entry for a linked lamp."""
        return next(
            (
                item
                for item in self.devices
                if str(first_present(item, "externalId")) == str(serial)
            ),
            None,
        )

    def lamp_device_type(self, serial: Any) -> str | None:
        """Return the model of one lamp."""
        serial = str(serial)
        if self.device_id and serial == str(self.device_id):
            return self.device_type
        entry = self._device_entry(serial)
        return first_present(entry, "deviceType") or self.device_type

    def lamp_sw_version(self, serial: Any) -> str | None:
        """Return the firmware of one lamp.

        ``/api/devices`` never lists the local lamp, so its firmware comes from
        ``GET /api/version`` (``self.sw_version``); the linked ones carry their
        own ``swVersion.number``.
        """
        serial = str(serial)
        if self.device_id and serial == str(self.device_id):
            return self.sw_version
        version = first_present(self._device_entry(serial), "swVersion")
        if isinstance(version, dict):
            return first_present(version, "number") or self.sw_version
        return self.sw_version

    def lamp_ip(self, serial: Any) -> str | None:
        """Return the address of a linked lamp (the local one reports none)."""
        value = first_present(self._device_entry(serial), "ip")
        return str(value) if value not in (None, "") else None

    def group_for_spot(self, external_id: Any) -> str | None:
        """Return the name of the group a section is currently wired to.

        ``timelines[].spots`` is the truth here — ``/api/spots`` carries
        ``_timelineId: null`` throughout and cannot answer this.
        """
        if external_id in (None, ""):
            return None
        for timeline in self.timelines:
            for spot in timeline.get("spots", []):
                if isinstance(spot, dict) and str(
                    spot.get("externalId")
                ) == str(external_id):
                    name = timeline.get("name")
                    return str(name) if name not in (None, "") else None
        return None

    def capabilities(self, kind: str) -> Any:
        """Return what this lamp group can do (see capabilities.py)."""
        from .capabilities import capabilities_for

        return capabilities_for(
            kind, (self.lamp_device_type(s) for s in self.lamp_serials)
        )

    def lamp_section_count(self, serial: Any) -> int:
        """Return how many sections a lamp has.

        From the model name where possible; otherwise count its populated spots
        (``enabled``, not ``online`` — the unpopulated fourth slot is enabled:false).
        """
        count = section_count(self.lamp_device_type(serial))
        if count:
            return count
        return sum(
            1
            for spot in self.enabled_spots
            if external_device_id(spot.get("externalId")) == str(serial)
        )

    @property
    def enabled_spots(self) -> list[dict[str, Any]]:
        """Return enabled spots."""
        return [spot for spot in self.spots if spot.get("enabled", True)]

    @property
    def active_timelines(self) -> list[dict[str, Any]]:
        """Return active timelines."""
        return [line for line in self.timelines if line.get("active", True)]

    @property
    def estimated_watts(self) -> int | None:
        """Return estimated total power in watts.

        watts = adc × 0.1875 (≈ adc / 5.33), from the mean of the last three
        readings so the value does not jump with every poll. At least 1 W as
        soon as there is any light at all.
        """
        adc = self._adc()
        if adc is None:
            return None
        watts = round(adc * WATTS_PER_ADC)
        return max(1, watts) if adc > 0 else 0

    def _adc(self) -> float | None:
        if self.adc_smoothed is not None:
            return self.adc_smoothed
        try:
            return float(self.current.get("adc"))
        except (TypeError, ValueError):
            return None

    @property
    def load_percent(self) -> int:
        """Return the load in percent of the lamp's own warning level (`warn`)."""
        adc = self._adc()
        try:
            warn = float(self.current.get("warn"))
        except (TypeError, ValueError):
            return 0
        if adc is None or warn <= 0:
            return 0
        return min(100, round(adc / warn * 100))

    def par_value(self, factor: float | None) -> int | None:
        """Return PAR at one depth: watts × depth factor × damping.

        Above 50 % load the output is damped linearly, down to 90 % at full
        load.
        """
        watts = self.estimated_watts
        if watts is None or factor is None:
            return None
        load = self.load_percent
        damping = 1 - 0.2 * (load - 50) / 100 if load > 50 else 1.0
        return max(0, round(watts * factor * damping))


class ATIStratonCoordinator(DataUpdateCoordinator[ATIStratonData]):
    """Coordinate local ATI Straton polling."""

    def __init__(
        self,
        hass: HomeAssistant,
        entry: ConfigEntry,
        client: ATIStratonApiClient,
    ) -> None:
        """Initialize the coordinator."""
        super().__init__(
            hass,
            _LOGGER,
            name=DOMAIN,
            update_interval=DEFAULT_SCAN_INTERVAL,
        )
        self.entry = entry
        self.client = client
        self.last_successful_refresh: datetime | None = None
        self._adc_history: deque[float] = deque(maxlen=3)
        # Live preview channel, created on first use (see live.py).
        self.live: Any = None

    def get_live(self) -> Any:
        """Return the live-preview channel, creating it on first use."""
        if self.live is None:
            from .live import ATIStratonLive  # local: only needed for preview

            self.live = ATIStratonLive(self.client)
        return self.live

    async def async_close_live(self) -> None:
        """Stop any running preview and drop the channel."""
        live, self.live = self.live, None
        if live is not None:
            await live.async_close()

    async def _async_update_data(self) -> ATIStratonData:
        """Fetch latest lamp data."""
        try:
            info = await self.client.get_info()
            state = await self.client.get_state()
            timeinfo = await self.client.get_timeinfo()
            current = await self.client.get_current()
            timelines = await self.client.get_timelines()
            spots = await self.client.get_spots()
            colors = await self.client.get_colors()
            devices = await self.client.get_devices()
            version = await self.client.get_version()
            uptime = await self.client.get_uptime()
            demo = await self._async_optional(self.client.get_demo)
            par_table = await self._async_optional(self.client.get_par_table) or []
        except ATIStratonAuthError as err:
            raise ConfigEntryAuthFailed from err
        except ATIStratonApiError as err:
            raise UpdateFailed(str(err)) from err

        self.last_successful_refresh = datetime.now(UTC)
        return ATIStratonData(
            info=info,
            state=state,
            timeinfo=timeinfo,
            current=current,
            timelines=timelines,
            spots=spots,
            colors=colors,
            devices=devices,
            version=version,
            uptime=uptime,
            demo=demo,
            par_table=par_table,
            adc_smoothed=self._smooth_adc(current),
        )

    def _smooth_adc(self, current: dict[str, Any]) -> float | None:
        """Keep the last three ADC readings and return their mean."""
        try:
            self._adc_history.append(float(current.get("adc")))
        except (TypeError, ValueError):
            return None
        return sum(self._adc_history) / len(self._adc_history)

    async def _async_optional(self, func: Any) -> Any:
        """Fetch optional data without failing the whole update."""
        try:
            return await func()
        except ATIStratonApiError as err:
            _LOGGER.debug("Optional ATI Straton endpoint failed: %s", err)
            return None

    async def async_apply_timelines(
        self,
        timelines: list[dict[str, Any]],
        colors: list[dict[str, Any]] | None = None,
    ) -> None:
        """Persist a modified timelines list (read-modify-write).

        Callers read ``self.data.timelines``, patch a copy, and pass it here;
        ``spots`` and ``colors`` are sent back opaque. Writing is guarded inside
        the client (raises when write access is disabled). Every write is a
        flash write — callers must debounce.

        ⚠️ ``data.spots`` is passed through **unchanged**, including its
        ``_timelineId: null`` everywhere. That is correct, not a bug:
        ``GET /api/spots`` never reports the real assignment, and the lamp
        rebuilds it from ``timelines[].spots``, which wins. Do not "fix" those
        nulls by filling in guessed values — that silently rewires sections.
        Open point for mixed G1/G2 setups: GET /api/colors may be limited to
        the channels of the *connected* lamp. With a G2 as the lamp we talk to,
        the UV values of every palette would then be missing from what we read
        — and therefore from what we write back, which a G1 in the same group
        would lose. Setups with only G1 lamps are not affected.
        Assigning sections means maintaining *both* lists (object inside its
        group's ``spots`` **and** a matching ``_timelineId``); until the
        integration offers that, leave it alone.
        """
        data = self.data
        # `colors` is only passed when a loaded template brought palettes the
        # library does not have yet; otherwise the library goes back unchanged.
        await self.client.put_data(
            timelines, data.spots, colors if colors is not None else data.colors
        )
        await self.async_request_refresh()


def first_present(data: dict[str, Any] | None, *keys: str) -> Any:
    """Return the first non-empty value from a mapping."""
    if not data:
        return None
    for key in keys:
        value = data.get(key)
        if value not in (None, ""):
            return value
    return None


def external_device_id(value: Any) -> str | None:
    """Return the lamp ID part of an ATI external ID like 123456:0."""
    if value in (None, ""):
        return None
    return str(value).split(":", 1)[0]


# Watts per ADC step (≈ 1 / 5.33).
WATTS_PER_ADC = 0.1875
# PAR values from here on are flagged as high.
PAR_WARN = 600

# One section carries 51 LEDs on every model, so the number in deviceType
# ("Straton Flex 153") divided by 51 gives the section count.
LEDS_PER_SECTION = 51


def spot_index(value: Any) -> int | None:
    """Return the section index from an ATI external ID ("<serial>:<index>")."""
    if value in (None, "") or ":" not in str(value):
        return None
    try:
        return int(str(value).split(":", 1)[1])
    except ValueError:
        return None


def spot_section(value: Any) -> str | None:
    """Return the section label ("Sektion 1") for an ATI external ID.

    The index is a fixed property of the hardware; the *group* a section belongs
    to is not (it can be reassigned). Section 1 sits on the cable side of a Flex,
    which gives the user a physical anchor.
    """
    index = spot_index(value)
    return f"Sektion {index + 1}" if index is not None else None


def section_count(device_type: Any) -> int | None:
    """Return how many sections a model has, derived from its deviceType."""
    if device_type in (None, ""):
        return None
    digits = "".join(c for c in str(device_type) if c.isdigit())
    if not digits:
        return None
    leds = int(digits)
    count, remainder = divmod(leds, LEDS_PER_SECTION)
    return count if count and not remainder else None


def ms_timestamp(value: Any) -> datetime | None:
    """Convert a millisecond epoch value to a UTC datetime."""
    try:
        return datetime.fromtimestamp(float(value) / 1000, UTC)
    except (TypeError, ValueError, OSError):
        return None


def lamp_timezone(timeinfo: dict[str, Any] | None) -> str | None:
    """Return the lamp's time zone name from ``/api/timeinfo``, if any."""
    timezone = (timeinfo or {}).get("timezone")
    if isinstance(timezone, dict):
        value = timezone.get("name")
        return str(value) if value not in (None, "") else None
    return None


def seconds_since_midnight(
    now: datetime | None = None, tz_name: str | None = None
) -> int:
    """Return seconds since midnight in the lamp's time zone.

    The lamp runs its program on its own clock, so its time zone wins. Falls
    back to Home Assistant's time zone when the lamp reports none or an
    unknown one.
    """
    if now is None:
        tz = dt_util.get_time_zone(tz_name) if tz_name else None
        now = dt_util.now(tz) if tz else dt_util.now()
    return now.hour * 3600 + now.minute * 60 + now.second


def seconds_to_time(value: Any) -> time | None:
    """Convert seconds since midnight to a time."""
    try:
        seconds = max(0, min(86400, int(float(value))))
    except (TypeError, ValueError):
        return None
    if seconds == 86400:
        seconds = 86399
    return time(seconds // 3600, (seconds % 3600) // 60, seconds % 60)


def current_timeline_value(
    timeline: dict[str, Any], tz_name: str | None = None
) -> float | None:
    """Interpolate the current timeline intensity."""
    nodes = _sorted_nodes(timeline)
    if not nodes:
        return None
    current_seconds = seconds_since_midnight(tz_name=tz_name)
    previous = nodes[0]
    for node in nodes[1:]:
        node_time = _node_time(node)
        previous_time = _node_time(previous)
        if node_time is None or previous_time is None:
            previous = node
            continue
        if current_seconds <= node_time:
            previous_value = _node_value(previous)
            node_value = _node_value(node)
            if previous_value is None or node_value is None:
                return node_value
            if node_time == previous_time:
                return node_value
            ratio = (current_seconds - previous_time) / (node_time - previous_time)
            return round(previous_value + (node_value - previous_value) * ratio, 2)
        previous = node
    return _node_value(nodes[-1])


def next_timeline_change(
    timeline: dict[str, Any], tz_name: str | None = None
) -> time | None:
    """Return the next configured change time for a timeline."""
    current_seconds = seconds_since_midnight(tz_name=tz_name)
    for node in _sorted_nodes(timeline):
        node_time = _node_time(node)
        if node_time is not None and node_time > current_seconds:
            return seconds_to_time(node_time)
    for node in _sorted_nodes(timeline):
        node_time = _node_time(node)
        if node_time is not None:
            return seconds_to_time(node_time)
    return None


def _sorted_nodes(timeline: dict[str, Any]) -> list[dict[str, Any]]:
    nodes = timeline.get("nodes", [])
    if not isinstance(nodes, list):
        return []
    return sorted(
        [node for node in nodes if isinstance(node, dict)],
        key=lambda item: _node_time(item) or 0,
    )


def _node_time(node: dict[str, Any]) -> int | None:
    try:
        return int(float(node.get("time")))
    except (TypeError, ValueError):
        return None


def _node_value(node: dict[str, Any]) -> float | None:
    try:
        return float(node.get("value"))
    except (TypeError, ValueError):
        return None


def release_tuple(value: Any) -> tuple[int, int] | None:
    """Parse a firmware release like "2024.4-beta" into (2024, 4)."""
    match = re.match(r"\s*(\d{4})\.(\d+)", str(value or ""))
    if not match:
        return None
    return int(match.group(1)), int(match.group(2))


def firmware_too_old(release: Any, minimum: str) -> bool | None:
    """Return True/False, or None when the release cannot be read."""
    have, need = release_tuple(release), release_tuple(minimum)
    if have is None or need is None:
        return None
    return have < need
