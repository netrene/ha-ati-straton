"""What a kind of lamp can do — the switch point for future lamp kinds.

Everything that differs between lamp kinds is decided here, per *kind* and
never per firmware version. Today only the Pro/Flex family (Wi-Fi, HTTP) is
implemented; other kinds (e.g. Bluetooth-only lamps) are rejected at setup
until a backend for them exists.
"""

from __future__ import annotations

from collections.abc import Iterable
from dataclasses import asdict, dataclass
import re
from typing import Any

from .const import LAMP_KIND_PRO_FLEX

# Channel keys as they appear in palettes. "LC" is shown as "C" in the UI.
CHANNELS_G1: tuple[str, ...] = ("UV", "V", "RB", "B", "LC", "W", "R")
# Second generation: no UV channel.
CHANNELS_G2: tuple[str, ...] = ("V", "RB", "B", "LC", "W", "R")

_G2 = re.compile(r"(^|[^a-z0-9])g2([^a-z0-9]|$)")


@dataclass(frozen=True, slots=True)
class LampCapabilities:
    """Feature switches for one lamp kind."""

    kind: str
    channels: tuple[str, ...]
    generation: str  # "G1", "G2", "mixed" or "unknown"
    sections: bool  # sections assignable to groups
    groups: bool  # several program groups
    presettings: bool  # program templates on the lamp
    indicate_sections: bool  # let a section blink
    live_preview: bool
    backup_file: bool
    power_and_par: bool

    def as_payload(self) -> dict[str, Any]:
        """Return a JSON-friendly dict for the panel."""
        data = asdict(self)
        data["channels"] = list(self.channels)
        return data


def generation_of(device_type: Any) -> str | None:
    """Return "G2" or "G1" from a model name, None when it is missing."""
    if device_type in (None, ""):
        return None
    return "G2" if _G2.search(str(device_type).lower()) else "G1"


def capabilities_for(kind: str, device_types: Iterable[Any]) -> LampCapabilities:
    """Return the capabilities of a lamp group.

    Pro/Flex: the group counts as G2 only if every lamp is G2. Mixed groups
    work with the G1 channel set — palettes are shared, and a UV value is
    simply without effect on a G2.
    """
    if kind != LAMP_KIND_PRO_FLEX:
        raise ValueError(f"Unsupported lamp kind: {kind}")
    generations = {g for g in (generation_of(t) for t in device_types) if g}
    if not generations:
        generation, channels = "unknown", CHANNELS_G1
    elif generations == {"G2"}:
        generation, channels = "G2", CHANNELS_G2
    elif generations == {"G1"}:
        generation, channels = "G1", CHANNELS_G1
    else:
        generation, channels = "mixed", CHANNELS_G1
    return LampCapabilities(
        kind=kind,
        channels=channels,
        generation=generation,
        sections=True,
        groups=True,
        presettings=True,
        indicate_sections=True,
        live_preview=True,
        backup_file=True,
        power_and_par=True,
    )
