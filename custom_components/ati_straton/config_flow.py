"""Config flow for ATI Straton Flex."""

from __future__ import annotations

from typing import Any

import voluptuous as vol

from homeassistant import config_entries
from homeassistant.core import HomeAssistant, callback
from homeassistant.helpers import selector
from homeassistant.helpers.aiohttp_client import async_get_clientsession

from .api import (
    ATIStratonApiClient,
    ATIStratonAuthError,
    ATIStratonCannotConnect,
    ATIStratonResponseError,
)
from .discovery import async_find_lamps
from .const import (
    CONF_AUTO_SAVE,
    CONF_HOST,
    CONF_LAMP_KIND,
    CONF_PASSWORD,
    CONF_SCAN_INTERVAL,
    CONF_USERNAME,
    CONF_WRITE_ENABLED,
    DEFAULT_AUTO_SAVE,
    DEFAULT_NAME,
    DEFAULT_SCAN_INTERVAL_SECONDS,
    DEFAULT_WRITE_ENABLED,
    DOMAIN,
    LAMP_KIND_PRO_FLEX,
)


async def validate_input(hass: HomeAssistant, data: dict[str, Any]) -> dict[str, Any]:
    """Validate credentials and return discovered lamp metadata."""
    client = ATIStratonApiClient(async_get_clientsession(hass), data)
    info = await client.validate()
    return {
        "title": info.get("deviceType") or DEFAULT_NAME,
        "device_id": info.get("id"),
    }


class ATIStratonConfigFlow(config_entries.ConfigFlow, domain=DOMAIN):
    """Handle a config flow for ATI Straton Flex."""

    VERSION = 1

    def __init__(self) -> None:
        """Initialize the flow."""
        self._found: dict[str, str] | None = None  # serial -> ip, from discovery

    @staticmethod
    @callback
    def async_get_options_flow(
        config_entry: config_entries.ConfigEntry,
    ) -> ATIStratonOptionsFlow:
        """Return the options flow handler."""
        return ATIStratonOptionsFlow()

    async def async_step_user(
        self, user_input: dict[str, Any] | None = None
    ) -> config_entries.ConfigFlowResult:
        """Handle the initial setup step."""
        errors: dict[str, str] = {}

        if user_input is not None:
            data = {
                CONF_LAMP_KIND: LAMP_KIND_PRO_FLEX,
                CONF_HOST: user_input[CONF_HOST].strip().rstrip("/"),
                CONF_USERNAME: user_input[CONF_USERNAME].strip(),
                CONF_PASSWORD: user_input[CONF_PASSWORD],
            }

            try:
                info = await validate_input(self.hass, data)
            except ATIStratonAuthError:
                errors["base"] = "invalid_auth"
            except ATIStratonCannotConnect:
                errors["base"] = "cannot_connect"
            except ATIStratonResponseError:
                errors["base"] = "invalid_response"
            except Exception:
                errors["base"] = "unknown"
            else:
                unique_id = str(info["device_id"] or data[CONF_HOST])
                await self.async_set_unique_id(unique_id)
                self._abort_if_unique_id_configured(updates={CONF_HOST: data[CONF_HOST]})
                return self.async_create_entry(title=str(info["title"]), data=data)

        if self._found is None:
            self._found = await async_find_lamps()
        configured = {
            str(entry.data.get(CONF_HOST, "")).replace("http://", "").replace("https://", "")
            for entry in self._async_current_entries(include_ignore=False)
        } | {
            str(entry.unique_id)
            for entry in self._async_current_entries(include_ignore=False)
        }
        offers = [
            selector.SelectOptionDict(value=ip, label=f"Straton {serial} ({ip})")
            for serial, ip in sorted(self._found.items(), key=lambda item: item[1])
            if ip not in configured and serial not in configured
        ]
        if offers:
            # Found lamps as choices; any other address can still be typed in.
            host_field: Any = selector.SelectSelector(
                selector.SelectSelectorConfig(
                    options=offers,
                    custom_value=True,
                    mode=selector.SelectSelectorMode.DROPDOWN,
                )
            )
            host_default = offers[0]["value"]
        else:
            host_field = str
            host_default = None

        host_key = (
            vol.Required(CONF_HOST, default=host_default)
            if host_default
            else vol.Required(CONF_HOST)
        )
        return self.async_show_form(
            step_id="user",
            description_placeholders={"found": str(len(offers))},
            data_schema=vol.Schema(
                {
                    host_key: host_field,
                    vol.Required(CONF_USERNAME, default="admin"): str,
                    vol.Required(CONF_PASSWORD): selector.TextSelector(
                        selector.TextSelectorConfig(
                            type=selector.TextSelectorType.PASSWORD
                        )
                    ),
                }
            ),
            errors=errors,
        )

    async def async_step_reauth(
        self, entry_data: dict[str, Any]
    ) -> config_entries.ConfigFlowResult:
        """Handle reauthentication."""
        self.context["title_placeholders"] = {
            CONF_HOST: str(entry_data.get(CONF_HOST, DEFAULT_NAME))
        }
        return await self.async_step_reauth_confirm()

    async def async_step_reauth_confirm(
        self, user_input: dict[str, Any] | None = None
    ) -> config_entries.ConfigFlowResult:
        """Ask for updated credentials."""
        errors: dict[str, str] = {}
        entry = self.hass.config_entries.async_get_entry(self.context["entry_id"])
        if entry is None:
            return self.async_abort(reason="reauth_entry_missing")

        if user_input is not None:
            data = dict(entry.data)
            data[CONF_PASSWORD] = user_input[CONF_PASSWORD]
            if CONF_USERNAME in user_input:
                data[CONF_USERNAME] = user_input[CONF_USERNAME].strip()

            try:
                await validate_input(self.hass, data)
            except ATIStratonAuthError:
                errors["base"] = "invalid_auth"
            except ATIStratonCannotConnect:
                errors["base"] = "cannot_connect"
            except ATIStratonResponseError:
                errors["base"] = "invalid_response"
            except Exception:
                errors["base"] = "unknown"
            else:
                self.hass.config_entries.async_update_entry(entry, data=data)
                await self.hass.config_entries.async_reload(entry.entry_id)
                return self.async_abort(reason="reauth_successful")

        return self.async_show_form(
            step_id="reauth_confirm",
            data_schema=vol.Schema(
                {
                    vol.Required(
                        CONF_USERNAME,
                        default=entry.data.get(CONF_USERNAME, "admin"),
                    ): str,
                    vol.Required(CONF_PASSWORD): selector.TextSelector(
                        selector.TextSelectorConfig(
                            type=selector.TextSelectorType.PASSWORD
                        )
                    ),
                }
            ),
            errors=errors,
        )


class ATIStratonOptionsFlow(config_entries.OptionsFlow):
    """Handle ATI Straton options."""

    async def async_step_init(
        self, user_input: dict[str, Any] | None = None
    ) -> config_entries.ConfigFlowResult:
        """Manage write access, polling interval and auto-save."""
        if user_input is not None:
            return self.async_create_entry(title="", data=user_input)

        options = self.config_entry.options
        schema = vol.Schema(
            {
                vol.Required(
                    CONF_WRITE_ENABLED,
                    default=options.get(CONF_WRITE_ENABLED, DEFAULT_WRITE_ENABLED),
                ): bool,
                vol.Required(
                    CONF_SCAN_INTERVAL,
                    default=options.get(
                        CONF_SCAN_INTERVAL, DEFAULT_SCAN_INTERVAL_SECONDS
                    ),
                ): vol.All(vol.Coerce(int), vol.Range(min=10, max=600)),
                vol.Required(
                    CONF_AUTO_SAVE,
                    default=options.get(CONF_AUTO_SAVE, DEFAULT_AUTO_SAVE),
                ): bool,
            }
        )
        return self.async_show_form(step_id="init", data_schema=schema)
