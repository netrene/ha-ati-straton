"""The ATI Straton Pro & Flex integration."""

from __future__ import annotations

from datetime import timedelta

from homeassistant.config_entries import ConfigEntry
from homeassistant.const import Platform
from homeassistant.core import HomeAssistant
from homeassistant.exceptions import (
    ConfigEntryAuthFailed,
    ConfigEntryError,
    ConfigEntryNotReady,
)
from homeassistant.helpers import issue_registry as ir
from homeassistant.helpers.aiohttp_client import async_get_clientsession

from .api import ATIStratonApiClient, ATIStratonApiError, ATIStratonAuthError
from .const import (
    CONF_SCAN_INTERVAL,
    CONF_WRITE_ENABLED,
    DEFAULT_SCAN_INTERVAL_SECONDS,
    DEFAULT_WRITE_ENABLED,
    CONF_LAMP_KIND,
    DOMAIN,
    LAMP_KIND_PRO_FLEX,
    MIN_FIRMWARE_RELEASE,
)
from .coordinator import ATIStratonCoordinator, firmware_too_old
from .panel import async_setup_panel, async_unload_panel_if_unused

PLATFORMS: list[Platform] = [
    Platform.BINARY_SENSOR,
    Platform.SENSOR,
]


async def async_setup_entry(hass: HomeAssistant, entry: ConfigEntry) -> bool:
    """Set up ATI Straton from a config entry."""
    kind = entry.data.get(CONF_LAMP_KIND, LAMP_KIND_PRO_FLEX)
    if kind != LAMP_KIND_PRO_FLEX:
        # Other lamp kinds (e.g. Bluetooth-only) need their own backend first.
        raise ConfigEntryError(f"Lamp kind '{kind}' is not supported yet")
    write_enabled = entry.options.get(CONF_WRITE_ENABLED, DEFAULT_WRITE_ENABLED)
    client = ATIStratonApiClient(
        async_get_clientsession(hass), entry.data, write_enabled=write_enabled
    )
    try:
        await client.login()
    except ATIStratonAuthError as err:
        raise ConfigEntryAuthFailed(str(err)) from err
    except ATIStratonApiError as err:
        # Lamp offline or busy at startup: let Home Assistant retry later.
        raise ConfigEntryNotReady(str(err)) from err
    coordinator = ATIStratonCoordinator(hass, entry, client)
    scan_interval = entry.options.get(
        CONF_SCAN_INTERVAL, DEFAULT_SCAN_INTERVAL_SECONDS
    )
    coordinator.update_interval = timedelta(seconds=scan_interval)
    await coordinator.async_config_entry_first_refresh()
    _check_firmware(hass, entry, coordinator)

    hass.data.setdefault(DOMAIN, {})[entry.entry_id] = coordinator
    await async_setup_panel(hass)
    await hass.config_entries.async_forward_entry_setups(entry, PLATFORMS)
    entry.async_on_unload(entry.add_update_listener(_async_options_updated))
    return True


def _check_firmware(
    hass: HomeAssistant, entry: ConfigEntry, coordinator: ATIStratonCoordinator
) -> None:
    """Raise a repair issue when the lamp runs a firmware older than supported."""
    release = coordinator.data.version.get("release")
    issue_id = f"firmware_too_old_{entry.entry_id}"
    if firmware_too_old(release, MIN_FIRMWARE_RELEASE):
        ir.async_create_issue(
            hass,
            DOMAIN,
            issue_id,
            is_fixable=False,
            severity=ir.IssueSeverity.WARNING,
            translation_key="firmware_too_old",
            translation_placeholders={
                "release": str(release),
                "minimum": MIN_FIRMWARE_RELEASE,
            },
        )
    else:
        ir.async_delete_issue(hass, DOMAIN, issue_id)


async def _async_options_updated(hass: HomeAssistant, entry: ConfigEntry) -> None:
    """Reload the entry when options change (write access, scan interval)."""
    await hass.config_entries.async_reload(entry.entry_id)


async def async_unload_entry(hass: HomeAssistant, entry: ConfigEntry) -> bool:
    """Unload an ATI Straton config entry."""
    unload_ok = await hass.config_entries.async_unload_platforms(entry, PLATFORMS)
    if unload_ok:
        coordinator = hass.data[DOMAIN].pop(entry.entry_id)
        # Never leave the lamp sitting in preview when we go away.
        await coordinator.async_close_live()
        async_unload_panel_if_unused(hass)
    return unload_ok
