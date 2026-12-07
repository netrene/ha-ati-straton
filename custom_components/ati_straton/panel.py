"""Frontend panel and websocket API for ATI Straton Flex programs."""

from __future__ import annotations

import copy
from difflib import SequenceMatcher
import json
from pathlib import Path
from typing import Any

import voluptuous as vol

from homeassistant.components import frontend, panel_custom, websocket_api
from homeassistant.components.http import StaticPathConfig
from homeassistant.core import HomeAssistant, callback

from .api import ATIStratonApiError, ATIStratonResponseError, ATIStratonWriteDisabled
from .const import DOMAIN, PANEL_URL
from .coordinator import (
    ATIStratonCoordinator,
    current_timeline_value,
    first_present,
    next_timeline_change,
)

PANEL_COMPONENT_NAME = "ati-straton-program-panel"
PANEL_ICON = "mdi:chart-bell-curve"
PANEL_TITLE = "ATI Straton"
# Bump on every panel.js change to bust the browser cache and re-register.
PANEL_VERSION = "0.20.0"
PANEL_FILE = "frontend/panel.js"
PANEL_MODULE_URL = f"/ati_straton/panel-{PANEL_VERSION}.js"

WS_PROGRAM_LIST = f"{DOMAIN}/program/list"
WS_PROGRAM_SAVE = f"{DOMAIN}/program/save"
WS_PROGRAM_BACKUP = f"{DOMAIN}/program/backup"
WS_SPOT_INDICATE = f"{DOMAIN}/spot/indicate"
WS_PREVIEW = f"{DOMAIN}/preview"

# The lamp's web server refuses request bodies above 1 MiB (HTTP 413) before
# storing anything. Checked before sending; warned from 80 %.
MAX_BODY_BYTES = 1024 * 1024

PANEL_REGISTERED_VERSION = "__panel_registered_version"
STATIC_REGISTERED = "__static_registered"
WEBSOCKET_REGISTERED = "__websocket_registered"


async def async_setup_panel(hass: HomeAssistant) -> None:
    """Register the program panel and websocket commands."""
    data = hass.data.setdefault(DOMAIN, {})

    if data.get(STATIC_REGISTERED) != PANEL_VERSION:
        static_path = Path(__file__).parent / PANEL_FILE
        await hass.http.async_register_static_paths(
            [StaticPathConfig(PANEL_MODULE_URL, str(static_path), False)]
        )
        data[STATIC_REGISTERED] = PANEL_VERSION

    if not data.get(WEBSOCKET_REGISTERED):
        websocket_api.async_register_command(hass, websocket_program_list)
        websocket_api.async_register_command(hass, websocket_program_save)
        websocket_api.async_register_command(hass, websocket_program_backup)
        websocket_api.async_register_command(hass, websocket_spot_indicate)
        websocket_api.async_register_command(hass, websocket_preview)
        data[WEBSOCKET_REGISTERED] = True

    frontend_panels = hass.data.get("frontend_panels", {})
    if (
        PANEL_URL in frontend_panels
        and data.get(PANEL_REGISTERED_VERSION) != PANEL_VERSION
    ):
        frontend.async_remove_panel(hass, PANEL_URL)

    if PANEL_URL not in hass.data.get("frontend_panels", {}):
        await panel_custom.async_register_panel(
            hass,
            frontend_url_path=PANEL_URL,
            webcomponent_name=PANEL_COMPONENT_NAME,
            sidebar_title=PANEL_TITLE,
            sidebar_icon=PANEL_ICON,
            module_url=PANEL_MODULE_URL,
            config={"domain": DOMAIN, "version": PANEL_VERSION},
            require_admin=True,
        )
    data[PANEL_REGISTERED_VERSION] = PANEL_VERSION


@callback
def async_unload_panel_if_unused(hass: HomeAssistant) -> None:
    """Remove the panel when no ATI Straton entries are loaded."""
    data = hass.data.get(DOMAIN, {})
    if any(isinstance(value, ATIStratonCoordinator) for value in data.values()):
        return

    if PANEL_URL in hass.data.get("frontend_panels", {}):
        frontend.async_remove_panel(hass, PANEL_URL)
    data.pop(PANEL_REGISTERED_VERSION, None)


@websocket_api.websocket_command({vol.Required("type"): WS_PROGRAM_LIST})
@websocket_api.async_response
async def websocket_program_list(
    hass: HomeAssistant,
    connection: websocket_api.ActiveConnection,
    msg: dict[str, Any],
) -> None:
    """Return loaded ATI Straton programs."""
    programs = []
    for entry_id, coordinator in hass.data.get(DOMAIN, {}).items():
        if not isinstance(coordinator, ATIStratonCoordinator):
            continue
        programs.append(_program_payload(entry_id, coordinator))

    connection.send_result(msg["id"], {"programs": programs})


@websocket_api.websocket_command(
    {
        vol.Required("type"): WS_PROGRAM_SAVE,
        vol.Required("entry_id"): str,
        vol.Required("groups"): [dict],
        # Warnings stop the write once; the caller shows them and sends again
        # with this flag. Rejections are never overridable.
        vol.Optional("confirm_warnings", default=False): bool,
    }
)
@websocket_api.async_response
async def websocket_program_save(
    hass: HomeAssistant,
    connection: websocket_api.ActiveConnection,
    msg: dict[str, Any],
) -> None:
    """Report or persist an edited group's curve (the panel editor's Save).

    Read-modify-write against the coordinator's current data: only the edited
    timeline's ``nodes`` are replaced; spots and colors are passed back opaque.
    Writes directly. Anything the lamp would refuse or that would store broken
    data is rejected before sending; mere warnings (e.g. close to the size
    limit) hold the write once until the caller confirms them. The write is
    additionally guarded by ``write_enabled``.
    """
    coordinator = hass.data.get(DOMAIN, {}).get(msg["entry_id"])
    if not isinstance(coordinator, ATIStratonCoordinator):
        connection.send_error(msg["id"], "not_found", "ATI Straton entry not found")
        return

    try:
        report = await _apply_saved_nodes(
            coordinator, msg["groups"], msg.get("confirm_warnings", False)
        )
    except ATIStratonWriteDisabled:
        connection.send_error(
            msg["id"], "write_disabled", "Schreibzugriff ist deaktiviert."
        )
        return
    except ATIStratonResponseError as err:
        connection.send_error(msg["id"], "invalid_request", str(err))
        return
    except ATIStratonApiError as err:
        connection.send_error(msg["id"], "write_failed", str(err))
        return
    connection.send_result(msg["id"], {"ok": True, **report})


@websocket_api.websocket_command(
    {
        vol.Required("type"): WS_PROGRAM_BACKUP,
        vol.Required("entry_id"): str,
    }
)
@websocket_api.async_response
async def websocket_program_backup(
    hass: HomeAssistant,
    connection: websocket_api.ActiveConnection,
    msg: dict[str, Any],
) -> None:
    """Return the program as stored on the lamp, for the user to save.

    Deliberately ``/api/timelines-file`` and not the editor state: a backup one
    might have to restore from must not contain the very change one wants to
    undo.
    """
    coordinator = hass.data.get(DOMAIN, {}).get(msg["entry_id"])
    if not isinstance(coordinator, ATIStratonCoordinator):
        connection.send_error(msg["id"], "not_found", "ATI Straton entry not found")
        return
    try:
        content = await coordinator.client.get_timelines_file()
    except ATIStratonApiError as err:
        connection.send_error(msg["id"], "backup_failed", str(err))
        return
    connection.send_result(
        msg["id"],
        {"serial": coordinator.data.device_id, "content": content},
    )


@websocket_api.websocket_command(
    {
        vol.Required("type"): WS_SPOT_INDICATE,
        vol.Required("entry_id"): str,
        vol.Required("spot_id"): vol.Coerce(int),
    }
)
@websocket_api.async_response
async def websocket_spot_indicate(
    hass: HomeAssistant,
    connection: websocket_api.ActiveConnection,
    msg: dict[str, Any],
) -> None:
    """Blink one section so the user can see which one it is."""
    coordinator = hass.data.get(DOMAIN, {}).get(msg["entry_id"])
    if not isinstance(coordinator, ATIStratonCoordinator):
        connection.send_error(msg["id"], "not_found", "ATI Straton entry not found")
        return
    try:
        await coordinator.client.indicate_spots([msg["spot_id"]])
    except ATIStratonApiError as err:
        connection.send_error(msg["id"], "indicate_failed", str(err))
        return
    connection.send_result(msg["id"], {"ok": True})


@websocket_api.websocket_command(
    {
        vol.Required("type"): WS_PREVIEW,
        vol.Required("entry_id"): str,
        vol.Required("action"): vol.In(["start", "node", "time", "stop"]),
        vol.Optional("timeline_id"): vol.Coerce(int),
        vol.Optional("groups"): [dict],
        vol.Optional("index"): vol.Coerce(int),
        vol.Optional("time"): vol.Coerce(int),
        vol.Optional("value"): vol.Coerce(float),
        vol.Optional("palette"): dict,
    }
)
@websocket_api.async_response
async def websocket_preview(
    hass: HomeAssistant,
    connection: websocket_api.ActiveConnection,
    msg: dict[str, Any],
) -> None:
    """Drive the lamp's live preview (transient — nothing is written to flash).

    ``start`` hands the lamp the edited program (``PUT /api/preview``) and opens
    the socket; without it the later events would go nowhere. ``node`` moves one
    support point live, ``time`` sets the previewed time of day, ``stop`` returns
    the lamp to its programmed curve.
    """
    coordinator = hass.data.get(DOMAIN, {}).get(msg["entry_id"])
    if not isinstance(coordinator, ATIStratonCoordinator):
        connection.send_error(msg["id"], "not_found", "ATI Straton entry not found")
        return

    action = msg["action"]
    live = coordinator.get_live()
    try:
        if action == "start":
            timelines, _ = _build_saved_timelines(coordinator, msg.get("groups") or [])
            await live.async_start_preview(timelines)
        elif action == "node":
            await live.async_preview_node(
                msg["timeline_id"],
                msg["index"],
                msg["time"],
                msg["value"],
                msg.get("palette"),
            )
        elif action == "time":
            await live.async_preview_timestamp(msg["time"])
        else:
            await live.async_preview_stop()
    except ATIStratonResponseError as err:
        connection.send_error(msg["id"], "invalid_request", str(err))
        return
    except ATIStratonApiError as err:
        connection.send_error(msg["id"], "preview_failed", str(err))
        return
    connection.send_result(
        msg["id"], {"ok": True, "active": live.preview_active, "connected": live.connected}
    )


def _fmt_pct(value: Any) -> str:
    """Format a percentage the way the panel shows it (German decimals)."""
    try:
        number = float(value)
    except (TypeError, ValueError):
        return "–"
    text = str(int(number)) if number == int(number) else f"{number:.2f}".rstrip("0")
    return f"{text.replace('.', ',')} %"


def _node_summary(node: dict[str, Any]) -> str:
    return f"{_seconds_to_hhmm(node.get('time'))} · {_fmt_pct(node.get('value'))}"


def _color_name(node: dict[str, Any]) -> str | None:
    color = node.get("color")
    return color.get("name") if isinstance(color, dict) else None


def _node_key(node: dict[str, Any]) -> tuple[int, float, Any]:
    color = node.get("color")
    color_id = color.get("_id") if isinstance(color, dict) else None
    return (
        int(node.get("time") or 0),
        float(node.get("value") or 0),
        color_id,
    )


def _compare_pair(index: int, before: dict[str, Any], after: dict[str, Any]) -> list[str]:
    label = f"Punkt {index + 1}"
    out: list[str] = []
    if int(before.get("time") or 0) != int(after.get("time") or 0):
        out.append(
            f"{label}: {_seconds_to_hhmm(before.get('time'))}"
            f" → {_seconds_to_hhmm(after.get('time'))}"
        )
    if float(before.get("value") or 0) != float(after.get("value") or 0):
        out.append(
            f"{label}: {_fmt_pct(before.get('value'))} → {_fmt_pct(after.get('value'))}"
        )
    if _color_name(before) != _color_name(after):
        out.append(
            f"{label}: Palette {_color_name(before) or '–'} → {_color_name(after) or '–'}"
        )
    return out


def _diff_nodes(old: list[dict[str, Any]], new: list[dict[str, Any]]) -> list[str]:
    """Describe in plain German what a save would change.

    Shown when a write is held for warnings: the known write mistakes all
    produced a valid body and a successful response, so the change list is
    read out in plain words before sending.

    Points are aligned with a sequence match, not by position: inserting one
    point shifts every later index, and a naive comparison would then report a
    handful of invented moves instead of the single insertion that happened.
    """
    changes: list[str] = []
    if len(old) != len(new):
        changes.append(f"Stützstellen: {len(old)} → {len(new)}")

    matcher = SequenceMatcher(
        a=[_node_key(n) for n in old], b=[_node_key(n) for n in new], autojunk=False
    )
    for tag, i1, i2, j1, j2 in matcher.get_opcodes():
        if tag == "equal":
            continue
        # Inside a changed block, pair points positionally — that reads as the
        # edit it was ("Punkt 2: 60 % → 62,5 %"). Only the surplus on either
        # side is a real insertion or deletion.
        paired = min(i2 - i1, j2 - j1)
        for offset in range(paired):
            changes.extend(
                _compare_pair(j1 + offset, old[i1 + offset], new[j1 + offset])
            )
        for index in range(i1 + paired, i2):
            changes.append(f"Punkt {index + 1} entfernt: {_node_summary(old[index])}")
        for index in range(j1 + paired, j2):
            changes.append(f"Punkt {index + 1} hinzugefügt: {_node_summary(new[index])}")
    return changes


def _unassigned_sections(data: Any) -> list[str]:
    """Return populated sections that no group claims.

    The lamp rejects such a program with ERROR_UNASSIGNED_SPOTS — and only at
    the very end. Checked here *before* sending. ``enabled`` is the right field;
    ``online`` would count the unpopulated fourth slot as populated.
    """
    assigned = {
        str(spot.get("externalId"))
        for timeline in data.timelines
        for spot in timeline.get("spots", [])
        if isinstance(spot, dict)
    }
    return [
        str(spot.get("externalId"))
        for spot in data.enabled_spots
        if str(spot.get("externalId")) not in assigned
    ]


def _build_saved_timelines(
    coordinator: ATIStratonCoordinator,
    groups: list[dict[str, Any]],
) -> tuple[list[dict[str, Any]], dict[str, Any]]:
    """Build the full program to send, plus a report of what it would change.

    Takes *several* groups: the overall-intensity slider scales every included
    group at once, so saving only the one on screen would drop the others'
    scaling. Pure — nothing is sent here; it backs both the write and the
    live preview. Raises on anything that must not be written.
    """
    data = coordinator.data
    if not groups:
        raise ATIStratonResponseError("Keine Gruppen zum Speichern")

    colors_by_id = {c.get("_id"): c.get("name") for c in data.colors}
    timelines = copy.deepcopy(data.timelines)
    changes: list[str] = []
    names: list[str] = []
    problems: list[str] = []
    node_count = 0

    for group in groups:
        timeline_id = group.get("timeline_id")
        nodes = group.get("nodes") or []
        if not nodes:
            raise ATIStratonResponseError("Keine Stützstellen zum Speichern")
        target = next(
            (t for t in timelines if str(t.get("_id")) == str(timeline_id)), None
        )
        if target is None:
            raise ATIStratonResponseError(f"Gruppe {timeline_id} nicht gefunden")

        name = str(target.get("name") or timeline_id)
        count = len(nodes)
        if count < 2:
            problems.append(f"{name}: mindestens zwei Stützstellen nötig")
        raw_nodes: list[dict[str, Any]] = []
        previous: int | None = None
        for index, node in enumerate(nodes):
            label = f"{name} · Punkt {index + 1}"
            try:
                time_s = int(round(float(node.get("time"))))
                value = float(node.get("value"))
            except (TypeError, ValueError):
                problems.append(f"{label}: ungültige Zeit oder Intensität")
                continue
            # Reject instead of clamping: a silently corrected value is a write
            # nobody asked for.
            if not 0 <= time_s <= 86400:
                problems.append(f"{label}: Zeit ausserhalb des Tages")
            if not 0.0 <= value <= 100.0:
                problems.append(f"{label}: Intensität ausserhalb 0–100 %")
            if previous is not None and time_s <= previous:
                problems.append(f"{label}: Zeiten nicht streng aufsteigend")
            previous = time_s
            color_id = node.get("color_id")
            if color_id not in colors_by_id:
                problems.append(f"{label}: Palette {color_id} existiert nicht")
            node_type = (
                "first" if index == 0 else "last" if index == count - 1 else "node"
            )
            raw_nodes.append(
                {
                    "time": time_s,
                    "value": value,
                    "type": node_type,
                    "index": index,
                    "color": {"_id": color_id, "name": colors_by_id.get(color_id)},
                }
            )

        if raw_nodes and (raw_nodes[0]["time"] != 0 or raw_nodes[-1]["time"] != 86400):
            problems.append(f"{name}: die Kurve muss den ganzen Tag abdecken (00:00 bis 24:00)")

        old_nodes = [n for n in target.get("nodes", []) if isinstance(n, dict)]
        target["nodes"] = raw_nodes
        node_count += len(raw_nodes)

        group_changes = _diff_nodes(old_nodes, raw_nodes)
        if group_changes:
            names.append(name)
            changes.extend(f"{name} · {line}" for line in group_changes)

    body = {"timelines": timelines, "spots": data.spots, "colors": data.colors}
    unassigned = _unassigned_sections(data)
    if unassigned:
        problems.append(
            "Sektionen ohne Gruppe: "
            + ", ".join(unassigned)
            + " — die Leuchte würde das Speichern ablehnen (ERROR_UNASSIGNED_SPOTS)."
        )

    # Same serialisation as the request itself (aiohttp's json=).
    body_size = len(json.dumps(body).encode())
    warnings: list[str] = []
    if body_size > MAX_BODY_BYTES:
        problems.append(
            f"Programm zu gross ({body_size / 1024:.0f} kB, Grenze "
            f"{MAX_BODY_BYTES / 1024:.0f} kB) — die Leuchte würde es ablehnen."
        )
    elif body_size >= MAX_BODY_BYTES * 0.8:
        warnings.append(
            f"Programm nahe an der Grössengrenze ({body_size / 1024:.0f} von "
            f"{MAX_BODY_BYTES / 1024:.0f} kB)."
        )

    # Rejections stay rejections: nothing that would be refused or would write
    # broken data leaves this function.
    if problems:
        raise ATIStratonResponseError("; ".join(problems[:8]))

    report = {
        "group": ", ".join(names) if names else "—",
        "changes": changes,
        "warnings": warnings,
        "body_size": body_size,
        "node_count": node_count,
    }
    return timelines, report


async def _apply_saved_nodes(
    coordinator: ATIStratonCoordinator,
    groups: list[dict[str, Any]],
    confirm_warnings: bool,
) -> dict[str, Any]:
    """Write the full program — unless there are warnings nobody has read yet."""
    timelines, report = _build_saved_timelines(coordinator, groups)
    if report["warnings"] and not confirm_warnings:
        return {**report, "written": False, "needs_confirmation": True}
    await coordinator.async_apply_timelines(timelines)
    return {**report, "written": True, "needs_confirmation": False}


def _program_payload(entry_id: str, coordinator: ATIStratonCoordinator) -> dict[str, Any]:
    """Return a frontend-friendly program payload."""
    data = coordinator.data
    return {
        "entry_id": entry_id,
        "title": coordinator.entry.title,
        "device": {
            "id": data.device_id,
            "type": data.device_type,
            "software": data.sw_version,
            "timezone": _timezone_name(data.timeinfo),
        },
        "current": {
            "adc": data.current.get("adc"),
            "estimated_power": data.estimated_watts,
            "warning": data.current.get("isWarning"),
            "danger": data.current.get("isDanger"),
        },
        "write_enabled": coordinator.client.write_enabled,
        "par": _par_payload(data),
        "lamps": _lamps_payload(data),
        "spots": [_spot_payload(spot) for spot in data.spots],
        "colors": [_color_payload(color) for color in data.colors],
        "timelines": [_timeline_payload(timeline) for timeline in data.timelines],
        "last_successful_refresh": coordinator.last_successful_refresh.isoformat()
        if coordinator.last_successful_refresh
        else None,
    }


def _timeline_payload(timeline: dict[str, Any]) -> dict[str, Any]:
    """Return a timeline payload for the frontend."""
    return {
        "id": timeline.get("_id"),
        "name": timeline.get("name"),
        "visible": timeline.get("visible"),
        "active": timeline.get("active"),
        "linecolor": timeline.get("linecolor"),
        "spot_addresses": timeline.get("spotAddresses", []),
        "current_intensity": current_timeline_value(timeline),
        "next_change": _time_to_text(next_timeline_change(timeline)),
        "spots": [
            _spot_ref_payload(spot)
            for spot in timeline.get("spots", [])
            if isinstance(spot, dict)
        ],
        "nodes": [
            _node_payload(node)
            for node in timeline.get("nodes", [])
            if isinstance(node, dict)
        ],
    }


def _node_payload(node: dict[str, Any]) -> dict[str, Any]:
    color = node.get("color") if isinstance(node.get("color"), dict) else {}
    return {
        "index": node.get("index"),
        "type": node.get("type"),
        "time": node.get("time"),
        "time_label": _seconds_to_hhmm(node.get("time")),
        "value": node.get("value"),
        "value_org": node.get("valueOrg"),
        "active": node.get("active"),
        "color": {
            "id": color.get("_id"),
            "name": color.get("name"),
            "bgColor": color.get("bgColor"),
            "values": [
                {
                    "name": value.get("name"),
                    "value": value.get("value"),
                    "sort": value.get("sort"),
                }
                for value in color.get("values", [])
                if isinstance(value, dict)
            ],
        },
    }


def _spot_payload(spot: dict[str, Any]) -> dict[str, Any]:
    return {
        "id": spot.get("_id"),
        "name": spot.get("name"),
        "external_id": spot.get("externalId"),
        "custom_name": spot.get("customName"),
        "online": spot.get("online"),
        "enabled": spot.get("enabled"),
        "temperature": spot.get("temperature"),
        "ip": spot.get("ip"),
    }


def _spot_ref_payload(spot: dict[str, Any]) -> dict[str, Any]:
    return {
        "id": spot.get("_id"),
        "name": spot.get("name"),
        "external_id": spot.get("externalId"),
        "custom_name": spot.get("customName"),
        "online": spot.get("online"),
        "temperature": spot.get("temperature"),
    }


def _color_payload(color: dict[str, Any]) -> dict[str, Any]:
    return {
        "id": color.get("_id"),
        "name": color.get("name"),
        "visible": color.get("visible"),
        "disabled": color.get("disabled"),
        "bgColor": color.get("bgColor"),
        "values": [
            {
                "name": value.get("name"),
                "value": value.get("value"),
                "sort": value.get("sort"),
            }
            for value in color.get("values", [])
            if isinstance(value, dict)
        ],
    }


def _timezone_name(timeinfo: dict[str, Any]) -> str | None:
    timezone = timeinfo.get("timezone")
    if isinstance(timezone, dict):
        value = timezone.get("name")
        return str(value) if value not in (None, "") else None
    return None


def _lamps_payload(data: Any) -> list[dict[str, Any]]:
    """Return the lamp topology with each lamp's sections.

    Roles come from ``/api/info.isMaster`` (never guessed), sections from the
    model's LED count — so a Flex 51 shows one and a Pro 204 shows four. The
    group a section is wired to travels along as secondary information; it can
    be reassigned, the index cannot.
    """
    local = str(data.device_id) if data.device_id else None
    lamps: list[dict[str, Any]] = []
    for serial in data.lamp_serials:
        sections = []
        for index in range(data.lamp_section_count(serial)):
            external_id = f"{serial}:{index}"
            spot = next(
                (
                    s
                    for s in data.spots
                    if str(s.get("externalId")) == external_id
                ),
                None,
            )
            sections.append(
                {
                    "index": index,
                    "label": f"Sektion {index + 1}",
                    "group": data.group_for_spot(external_id),
                    "external_id": external_id,
                    # The device-internal id — only this can make it blink.
                    "spot_id": first_present(spot, "_id"),
                }
            )
        lamps.append(
            {
                "serial": serial,
                "role": data.lamp_role(serial),
                "type": data.lamp_device_type(serial),
                "sw": data.lamp_sw_version(serial),
                "ip": data.lamp_ip(serial),
                "is_local": serial == local,
                "sections": sections,
            }
        )
    # Master first, local lamp next — keeps the layout stable.
    lamps.sort(key=lambda lamp: (lamp["role"] != "Master", not lamp["is_local"]))
    return lamps


def _par_payload(data: Any) -> list[dict[str, Any]]:
    """Return PAR per depth (watts × depth factor), verified 2026-07-19."""
    watts = data.estimated_watts
    result: list[dict[str, Any]] = []
    for entry in data.par_table:
        try:
            factor = float(entry.get("factor"))
        except (TypeError, ValueError):
            factor = None
        value = (
            max(0, round(watts * factor))
            if watts is not None and factor is not None
            else None
        )
        result.append(
            {"label": entry.get("label"), "factor": factor, "value": value}
        )
    return result


def _time_to_text(value: Any) -> str | None:
    return value.isoformat() if value is not None else None


def _seconds_to_hhmm(value: Any) -> str | None:
    try:
        seconds = max(0, min(86400, int(float(value))))
    except (TypeError, ValueError):
        return None
    if seconds == 86400:
        return "24:00"
    return f"{seconds // 3600:02d}:{(seconds % 3600) // 60:02d}"
