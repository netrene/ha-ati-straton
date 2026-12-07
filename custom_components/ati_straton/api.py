"""Async API client for ATI Straton Flex lamps."""

from __future__ import annotations

from collections.abc import Mapping
import logging
from typing import Any
from urllib.parse import urljoin

from aiohttp import ClientError, ClientResponseError, ClientSession

from .const import CONF_HOST, CONF_PASSWORD, CONF_USERNAME

_LOGGER = logging.getLogger(__name__)

ENDPOINT_LOGIN = "/login"
ENDPOINT_INFO = "/api/info"
ENDPOINT_STATE = "/api/state"
ENDPOINT_TIMEINFO = "/api/timeinfo"
ENDPOINT_CURRENT = "/api/current"
ENDPOINT_TIMELINES = "/api/timelines"
ENDPOINT_SPOTS = "/api/spots"
ENDPOINT_COLORS = "/api/colors"
ENDPOINT_DEVICES = "/api/devices"
ENDPOINT_VERSION = "/api/version"
ENDPOINT_UPTIME = "/api/uptime"
ENDPOINT_DEMO = "/api/demo"
ENDPOINT_PAR_TABLE = "/api/par-table"
ENDPOINT_DATA = "/api/data"
ENDPOINT_TIMELINES_FILE = "/api/timelines-file"
ENDPOINT_INDICATE_SPOTS = "/api/indicate-spots"
ENDPOINT_PRESETTINGS = "/api/presettings"
ENDPOINT_LOAD_PRESETTINGS = "/load-presettings"  # note: no /api prefix
ENDPOINT_PREVIEW = "/api/preview"
SOCKET_PATH = "/socket.io/?EIO=4&transport=websocket"


class ATIStratonApiError(Exception):
    """Base ATI Straton API error."""


class ATIStratonWriteDisabled(ATIStratonApiError):
    """Raised when a write is attempted while write access is disabled."""


class ATIStratonCannotConnect(ATIStratonApiError):
    """Raised when the lamp cannot be reached."""


class ATIStratonAuthError(ATIStratonApiError):
    """Raised when credentials are rejected."""


class ATIStratonResponseError(ATIStratonApiError):
    """Raised when the lamp returns unexpected data."""


class ATIStratonApiClient:
    """Small local HTTP client for the ATI Straton Flex web API."""

    def __init__(
        self,
        session: ClientSession,
        config: Mapping[str, Any],
        *,
        write_enabled: bool = False,
    ) -> None:
        """Initialize the API client."""
        host = str(config[CONF_HOST]).strip()
        if not host.startswith(("http://", "https://")):
            host = f"http://{host}"
        self._base_url = host.rstrip("/")
        self._username = str(config[CONF_USERNAME])
        self._password = str(config[CONF_PASSWORD])
        self._session = session
        self._session_cookie: str | None = None
        self._write_enabled = bool(write_enabled)

    @property
    def write_enabled(self) -> bool:
        """Return whether write access is enabled for this client."""
        return self._write_enabled

    async def login(self) -> None:
        """Authenticate and store the local session cookie."""
        url = self._url(ENDPOINT_LOGIN)
        try:
            response = await self._session.post(
                url,
                data={
                    "username": self._username,
                    "password": self._password,
                },
                allow_redirects=False,
                timeout=15,
            )
        except TimeoutError as err:
            raise ATIStratonCannotConnect("Timed out connecting to ATI Straton") from err
        except ClientError as err:
            raise ATIStratonCannotConnect("Cannot connect to ATI Straton") from err

        async with response:
            if response.status in (401, 403):
                raise ATIStratonAuthError("ATI Straton credentials were rejected")
            if response.status not in (200, 302, 303):
                raise ATIStratonResponseError(
                    f"Unexpected login response: {response.status}"
                )
            cookie = response.cookies.get("connect.sid")
            if cookie is None:
                # Some aiohttp sessions keep cookies internally. Still allow this path.
                _LOGGER.debug("ATI Straton login did not expose a connect.sid cookie")
                self._session_cookie = None
            else:
                self._session_cookie = cookie.value

    async def validate(self) -> dict[str, Any]:
        """Validate credentials and return device info."""
        await self.login()
        info = await self.get_info()
        state = await self.get_state()
        if not state.get("initialized", False):
            raise ATIStratonResponseError("ATI Straton is not initialized")
        return info

    async def get_info(self) -> dict[str, Any]:
        """Return lamp metadata."""
        return await self._get_dict(ENDPOINT_INFO)

    async def get_state(self) -> dict[str, Any]:
        """Return initialization state."""
        return await self._get_dict(ENDPOINT_STATE)

    async def get_timeinfo(self) -> dict[str, Any]:
        """Return lamp time information."""
        return await self._get_dict(ENDPOINT_TIMEINFO)

    async def get_current(self) -> dict[str, Any]:
        """Return current ADC and warning state."""
        return await self._get_dict(ENDPOINT_CURRENT)

    async def get_timelines(self) -> list[dict[str, Any]]:
        """Return configured light timelines."""
        return await self._get_list(ENDPOINT_TIMELINES)

    async def get_spots(self) -> list[dict[str, Any]]:
        """Return all configured LED spots."""
        return await self._get_list(ENDPOINT_SPOTS)

    async def get_colors(self) -> list[dict[str, Any]]:
        """Return configured color presets."""
        return await self._get_list(ENDPOINT_COLORS)

    async def get_devices(self) -> list[dict[str, Any]]:
        """Return linked Straton devices (never the local one).

        The answer works from either side — the master lists the slave and vice
        versa — but it can also come back as an error object
        (``{"success": false, …}``, seen on 3.0.4) instead of a list. That is not
        a connection problem: only the enrichment is missing, the topology still
        stands from ``timelines[].spots``. So we return an empty list instead of
        failing the whole update.
        """
        payload = await self._get(ENDPOINT_DEVICES)
        if not isinstance(payload, list):
            _LOGGER.debug("ATI Straton /api/devices returned %s", type(payload).__name__)
            return []
        return [item for item in payload if isinstance(item, dict)]

    async def get_version(self) -> dict[str, Any]:
        """Return firmware version details."""
        return await self._get_dict(ENDPOINT_VERSION)

    async def get_uptime(self) -> dict[str, Any]:
        """Return uptime information."""
        return await self._get_dict(ENDPOINT_UPTIME)

    async def get_demo(self) -> dict[str, Any] | None:
        """Return demo mode state."""
        payload = await self._get(ENDPOINT_DEMO)
        if payload is None or isinstance(payload, dict):
            return payload
        raise ATIStratonResponseError("ATI Straton demo response is not a dict")

    async def get_par_table(self) -> list[dict[str, Any]]:
        """Return PAR display factor table."""
        return await self._get_list(ENDPOINT_PAR_TABLE)

    async def get_timelines_file(self) -> Any:
        """Return the program as *stored on the lamp* (the backup export).

        Independent of the editor buffer — this is what the lamp would run after
        a restart, which is exactly what one wants to restore from.
        """
        return await self._get(ENDPOINT_TIMELINES_FILE)

    async def get_presettings(self) -> list[dict[str, Any]]:
        """Return the program templates (factory and custom in one list)."""
        payload = await self._get(ENDPOINT_PRESETTINGS)
        if not isinstance(payload, list):
            return []
        return [item for item in payload if isinstance(item, dict)]

    async def get_translations(self, language: str) -> dict[str, str]:
        """Return the lamp's own text table (template titles are keys into it).

        Read at runtime so no vendor text has to ship with the integration.
        Falls back to an empty table; unknown keys are then shown as they are.
        """
        try:
            payload = await self._get(f"/lang/lang-{language}.json")
        except ATIStratonApiError:
            return {}
        return payload if isinstance(payload, dict) else {}

    async def load_presetting(self, body: dict[str, Any]) -> dict[str, Any]:
        """Compute a template for the given groups — nothing is stored.

        The lamp answers with the resulting program; it only becomes permanent
        when saved through the normal (checked, write-guarded) save path.
        """
        result = await self._request("POST", ENDPOINT_LOAD_PRESETTINGS, json=body)
        if not isinstance(result, dict):
            raise ATIStratonResponseError("load-presettings did not return an object")
        return result

    async def indicate_spots(self, spot_ids: list[int]) -> None:
        """Make sections blink so the user can tell which one is which.

        Takes the device-internal spot ``_id`` (not the externalId). Sent to the
        master it also reaches a slave's section (confirmed at the device).
        Deliberately **not** behind the write guard: it changes nothing on the
        lamp, writes no flash, and is over in seconds — while being useless if
        it only worked with write access enabled.
        """
        await self._request("POST", ENDPOINT_INDICATE_SPOTS, json={"spots": spot_ids})

    async def put_preview(self, timelines: list[dict[str, Any]]) -> None:
        """Load a program into the lamp's preview buffer.

        Required **before** the first socket event: ``update-node`` refers to
        this program via ``parent``/``index``. Without it the events go
        nowhere.

        Transient: nothing is written to flash, so this is deliberately not
        behind the write guard.
        """
        await self._request("PUT", ENDPOINT_PREVIEW, json={"timelines": timelines})

    async def open_socket(self) -> Any:
        """Open the Socket.IO (Engine.IO v4) websocket of the lamp."""
        url = f"{self._base_url}{SOCKET_PATH}"
        headers = {}
        if self._session_cookie:
            headers["Cookie"] = f"connect.sid={self._session_cookie}"
        try:
            return await self._session.ws_connect(url, headers=headers, heartbeat=None)
        except (TimeoutError, ClientError) as err:
            raise ATIStratonCannotConnect("Cannot open ATI Straton socket") from err

    async def put_data(
        self,
        timelines: list[dict[str, Any]],
        spots: list[dict[str, Any]],
        colors: list[dict[str, Any]],
    ) -> dict[str, Any]:
        """Persist the full program permanently (the SAVE action).

        Verified from the web app: ``PUT /api/data`` with body
        ``{timelines, spots, colors}`` → response ``{lines, spots, colors}``.
        This is a read-modify-write of the whole program; ``spots`` are passed
        back opaque (full objects). Each call is a flash write — callers must
        debounce. Guarded: raises :class:`ATIStratonWriteDisabled` unless write
        access is explicitly enabled (real reef hardware safeguard).
        """
        if not self._write_enabled:
            raise ATIStratonWriteDisabled("ATI Straton write access is disabled")
        payload = {"timelines": timelines, "spots": spots, "colors": colors}
        result = await self._request("PUT", ENDPOINT_DATA, json=payload)
        if not isinstance(result, dict):
            raise ATIStratonResponseError("PUT /api/data did not return an object")
        return result

    async def _get_dict(self, endpoint: str) -> dict[str, Any]:
        payload = await self._get(endpoint)
        if not isinstance(payload, dict):
            raise ATIStratonResponseError(f"{endpoint} did not return an object")
        return payload

    async def _get_list(self, endpoint: str) -> list[dict[str, Any]]:
        payload = await self._get(endpoint)
        if not isinstance(payload, list):
            raise ATIStratonResponseError(f"{endpoint} did not return a list")
        return [item for item in payload if isinstance(item, dict)]

    async def _get(self, endpoint: str, *, retry_auth: bool = True) -> Any:
        headers = {}
        if self._session_cookie:
            headers["Cookie"] = f"connect.sid={self._session_cookie}"

        try:
            response = await self._session.get(
                self._url(endpoint),
                headers=headers,
                timeout=15,
            )
        except TimeoutError as err:
            raise ATIStratonCannotConnect("Timed out connecting to ATI Straton") from err
        except ClientError as err:
            raise ATIStratonCannotConnect("Cannot connect to ATI Straton") from err

        login_page = False
        async with response:
            if response.status in (401, 403):
                if retry_auth:
                    await self.login()
                    return await self._get(endpoint, retry_auth=False)
                raise ATIStratonAuthError("ATI Straton session is not authorized")
            try:
                response.raise_for_status()
                return await response.json(content_type=None)
            except ClientResponseError as err:
                raise ATIStratonResponseError(
                    f"{endpoint} returned HTTP {response.status}"
                ) from err
            except ValueError as err:
                text = await response.text()
                if retry_auth and _looks_like_login_page(text):
                    login_page = True
                else:
                    raise ATIStratonResponseError(
                        f"{endpoint} returned invalid JSON: {text[:80]}"
                    ) from err
        # Belt and braces: the lamp answers an expired session with 401, but an
        # HTML page where JSON was expected means the same thing. Log in again
        # and retry exactly once.
        if login_page:
            await self.login()
            return await self._get(endpoint, retry_auth=False)
        raise ATIStratonResponseError(f"{endpoint} returned no data")

    async def _request(
        self,
        method: str,
        endpoint: str,
        *,
        json: Any = None,
        retry_auth: bool = True,
    ) -> Any:
        headers = {}
        if self._session_cookie:
            headers["Cookie"] = f"connect.sid={self._session_cookie}"

        try:
            response = await self._session.request(
                method,
                self._url(endpoint),
                headers=headers,
                json=json,
                timeout=15,
            )
        except TimeoutError as err:
            raise ATIStratonCannotConnect("Timed out connecting to ATI Straton") from err
        except ClientError as err:
            raise ATIStratonCannotConnect("Cannot connect to ATI Straton") from err

        login_page = False
        async with response:
            if response.status in (401, 403):
                if retry_auth:
                    await self.login()
                    return await self._request(
                        method, endpoint, json=json, retry_auth=False
                    )
                raise ATIStratonAuthError("ATI Straton session is not authorized")
            try:
                response.raise_for_status()
                return await response.json(content_type=None)
            except ClientResponseError as err:
                raise ATIStratonResponseError(
                    f"{endpoint} returned HTTP {response.status}"
                ) from err
            except ValueError as err:
                text = await response.text()
                if retry_auth and _looks_like_login_page(text):
                    login_page = True
                else:
                    raise ATIStratonResponseError(
                        f"{endpoint} returned invalid JSON: {text[:80]}"
                    ) from err
        if login_page:
            await self.login()
            return await self._request(method, endpoint, json=json, retry_auth=False)
        raise ATIStratonResponseError(f"{endpoint} returned no data")

    def _url(self, endpoint: str) -> str:
        """Return an absolute URL for an endpoint."""
        return urljoin(f"{self._base_url}/", endpoint.lstrip("/"))


def _looks_like_login_page(text: str) -> bool:
    """Return whether a non-JSON answer is an HTML page (the login form)."""
    head = text.lstrip()[:200].lower()
    return head.startswith("<") and ("<html" in head or "<!doctype" in head or "<form" in head or "<head" in head)
