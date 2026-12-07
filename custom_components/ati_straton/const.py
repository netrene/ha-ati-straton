"""Constants for the ATI Straton Flex integration."""

from __future__ import annotations

from datetime import timedelta

DOMAIN = "ati_straton"

CONF_HOST = "host"
CONF_USERNAME = "username"
CONF_PASSWORD = "password"

DEFAULT_NAME = "ATI Straton Flex"
DEFAULT_SCAN_INTERVAL = timedelta(seconds=30)

MANUFACTURER = "ATI Aquaristik"

PANEL_URL = "ati-straton"

# Options (config-entry options flow)
CONF_WRITE_ENABLED = "write_enabled"
CONF_SCAN_INTERVAL = "scan_interval"
CONF_AUTO_SAVE = "auto_save"

# Default OFF: write access must be opted in explicitly, so a version update
# never silently enables writing to real reef hardware.
DEFAULT_WRITE_ENABLED = False
DEFAULT_SCAN_INTERVAL_SECONDS = 30
DEFAULT_AUTO_SAVE = True

# Oldest firmware release the integration supports. The overall intensity
# arrived with it. Compared against `release` from GET /api/version
# ("2024.4-beta"), never against `number` ("3.0.4") — two separate numbering
# schemes. Only 2024.4-beta has actually been tested.
MIN_FIRMWARE_RELEASE = "2024.2-beta"

# Lamp kind — the switch point between lamp families. Only Pro/Flex (Wi-Fi,
# HTTP) is implemented; entries without the key are Pro/Flex.
CONF_LAMP_KIND = "lamp_kind"
LAMP_KIND_PRO_FLEX = "pro_flex"
