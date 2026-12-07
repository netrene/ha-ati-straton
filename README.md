# ATI Straton Pro & Flex for Home Assistant

Custom Home Assistant integration for ATI Straton Pro and Straton Flex aquarium
lights.

It talks to the lamp's local web interface over HTTP. It creates sensors and a
sidebar panel with a program editor. Writing a program to the lamp is **off by
default** and has to be switched on in the integration options (see
[Writing to the lamp](#writing-to-the-lamp)). The integration never changes demo
mode, Wi-Fi settings, firmware or user credentials, and never reboots or resets
the lamp.

Overview with screenshots:
[English](https://www.rene-zuch.ch/Software/StratonAdvanced/home-assistant-en.html) ·
[Deutsch](https://www.rene-zuch.ch/Software/StratonAdvanced/home-assistant.html)

## Supported lamps

- **Straton Pro and Straton Flex** (the Wi-Fi models with a web interface),
  first and second generation. The channel set follows the model name: G1 lamps
  use seven channels (UV, V, RB, B, C, W, R), G2 lamps six (no UV). A group with
  both generations uses the G1 channel set.
- Linked lamps (master and slaves) are read through one lamp. Each lamp becomes
  its own Home Assistant device, named `<model>-<serial>-<role>`, where the
  role is `Master` or `Slave` (or `Leuchte` when the role cannot be told).
- **Straton X is not supported.**

Firmware: the oldest supported release is 2024.2-beta. With an older release
the integration still loads but raises a repair issue. Only release 2024.4-beta
has been tested so far.

Testing so far has been done with first-generation Straton Flex lamps. Straton
Pro, second-generation and mixed G1/G2 setups have not been tested on a device;
this includes saving a program to them.

## Installation

Requires Home Assistant 2024.12 or newer. The integration is not in the HACS
default list; add it as a custom repository.

### HACS custom repository

1. Add this repository to HACS as a custom repository.
2. Select category `Integration`.
3. Install `ATI Straton Pro & Flex`.
4. Restart Home Assistant.
5. Add the integration from **Settings > Devices & services**.

### Manual

Copy `custom_components/ati_straton` into your Home Assistant
`custom_components` directory and restart Home Assistant.

## Configuration

When the setup dialog opens, the integration listens for about 3.5 seconds for
the UDP broadcast that Straton Pro and Flex lamps send on port 33333. Found
lamps are offered in a list as `Straton <serial> (<ip>)`, for example
`Straton 203871 (192.168.1.40)`. Lamps that are already configured are left
out. Nothing is sent during this search. Broadcasts do not cross subnets or
VLANs and usually do not reach a Home Assistant container without host
networking; if no lamp is found, type the address instead.

The dialog asks for:

- Lamp address: pick a found lamp or type a host or URL, for example
  `192.168.1.40` or `http://192.168.1.40`. If several lamps work together,
  choose the master.
- Username (default `admin`)
- Password

Setup logs in and checks that the lamp reports itself as initialized. The lamp
serial is used as the unique ID, so adding the same lamp again only updates its
address.

Expect the lamp to keep only one login at a time: Home Assistant, the ATI web
interface and apps can log each other out. The integration logs in again on its
own at the next poll.

The web interface uses a local session cookie. The integration stores the
username and password in the config entry so it can log in again when the
session expires. If the lamp rejects the stored credentials while the
integration is running or starting, Home Assistant asks for new ones
(re-authentication). If the lamp cannot be reached while Home Assistant
starts, setup is retried automatically.

### Options

**Settings > Devices & services > ATI Straton Pro & Flex > Configure**:

- **Enable write access (control)**: default off. Required for saving programs
  to the lamp.
- **Polling interval (seconds)**: default 30, range 10 to 600.

Changing an option reloads the integration. A running live preview is stopped
by the reload.

## Entities

Lamp-wide, on the device of the lamp you connected to:

- Connection
- Warning and danger flags from `/api/current`
- Device type
- Firmware version and release
- Uptime
- Lamp time and timezone
- Last update (last successful poll)
- ADC (raw reading from `/api/current`, with the lamp's `max` and `warn` levels
  as attributes)
- Estimated power in watts, computed from the mean of the last three ADC
  readings
- PAR, one sensor per depth in the lamp's PAR table (`PAR <depth>`). This is an
  estimate from the power reading and the table's depth factor, damped above
  50 % of the lamp's `warn` level; the lamp does not measure PAR. The attribute
  `high` is true from 600.
- Program groups: number of active groups, with all groups as attributes

Per populated section, on the device of the lamp it belongs to:

- Online
- Temperature
- Last update (as reported by the lamp)
- The group the section is currently assigned to, as an attribute

Per active program group:

- Scheduled intensity (interpolated by Home Assistant from the stored curve in
  the lamp's time zone, not read from the lamp)
- Next change (time of the next support point)

Per-section and per-group entity names are currently in German.

Diagnostics are available with the password redacted. They still contain the
username, serial numbers and the IP addresses of linked lamps and sections;
check them before sharing.

## Sidebar panel

The integration registers a sidebar panel named `ATI Straton`, visible to
administrators only. All of its websocket commands, including save, live
preview and section blink, are restricted to administrators as well. The panel
text is currently in German.

**Overview**

- Estimated power and PAR per depth
- Program groups with current intensity and next change
- Computed spectrum for the current time of day (calculated from the palette
  and curve, not measured)
- Lamps and sections with temperature. Tapping a section makes it blink on the
  lamp.
- "Programm sichern" downloads the program as stored on the lamp as a JSON
  file. The integration has no restore function.

**Program (curve editor)**

- Daily curve per group: move, add and delete support points, multi-select,
  snap grid, choose the palette per point, zoom to the light phase or 24 h,
  undo
- Shapes (curve templates) and the lamp's own program templates. Loading a lamp
  template only fills the editor; nothing is stored.
- Max: scales the chosen groups together while keeping their ratios
- Shift the curve in time, soften sunrise and sunset edges, insert clouds
  between 10:00 and 16:00, copy a curve to other groups
- Play: runs through the day on screen; with Live switched on, the lamp follows
- Live: the lamp shows the edited program while you work, without storing it
  (see below)

All edits stay in the panel until you press **Speichern** (Save).

## Writing to the lamp

The only way the integration writes to the lamp is the panel's Save button.
There are no entities or services that change the lamp.

- Save is disabled until **Enable write access (control)** is switched on.
- Save sends the complete program with `PUT /api/data`. The curves of **all**
  program groups are replaced with the editor's copy, which is taken from the
  lamp when you start editing; changes made on the lamp in the meantime (for
  example in the ATI web interface) are overwritten. Section assignments are
  sent back unchanged, and the palette library is sent back unchanged except
  for palettes a loaded lamp template brought along, which are added.
- Before sending, the integration rejects a program the lamp would refuse or
  that would store broken data. These checks cannot be overridden:
  - fewer than two points in a group
  - time outside the day or intensity outside 0 to 100 %
  - times not strictly ascending, or a curve not running from 00:00 to 24:00
  - a palette that does not exist
  - a populated section without a group
  - a request body larger than 1 MiB
- From 80 % of the 1 MiB limit the write is held and a confirmation dialog
  ("Vor dem Senden lesen") lists the warning and every change. Nothing is sent
  until you confirm. Without warnings, Save writes directly, without a
  confirmation step.
- Each save is a flash write on the lamp.

Never touched: demo mode, Wi-Fi and network settings, firmware, user
credentials, reboot and reset, the lamp's time, and which section belongs to
which group.

These actions work without write access, because they store nothing on the
lamp. Live preview and section blink still change the light in the tank while
they run:

- **Live preview** changes what the lamp shows right now. It ends when you
  switch it off, leave the panel, the integration is unloaded, or after 15
  minutes without changes; the integration then tells the lamp to stop, and the
  lamp returns to its stored program. If the connection to the lamp is lost
  while a preview runs, that stop may not arrive.
- **Section blink** to identify a section.
- **Loading a lamp program template** into the editor.
- **Backup download.**

## Known limitations

- Entities of program groups or sections that disappear from the lamp are not
  removed automatically.

## Straton Advanced app

On the go, for the Straton X and for importing programs from other lights there
is the Straton Advanced app:
<https://www.rene-zuch.ch/Software/StratonAdvanced/>

Unterwegs, für die Straton X und für den Import fremder Programme gibt es die App
Straton Advanced.

More about this integration, with screenshots:
<https://www.rene-zuch.ch/Software/StratonAdvanced/home-assistant-en.html>
(Deutsch: <https://www.rene-zuch.ch/Software/StratonAdvanced/home-assistant.html>)

## API endpoints used

Session:

- `POST /login`

Read on every poll (`/api/demo` and `/api/par-table` are optional):

- `GET /api/info`
- `GET /api/state`
- `GET /api/timeinfo`
- `GET /api/current`
- `GET /api/timelines`
- `GET /api/spots`
- `GET /api/colors`
- `GET /api/devices`
- `GET /api/version`
- `GET /api/uptime`
- `GET /api/demo`
- `GET /api/par-table`

Read on demand from the panel:

- `GET /api/timelines-file` (backup)
- `GET /api/presettings` (program templates)
- `GET /lang/lang-de_DE.json` or `GET /lang/lang-en_US.json` (template titles)

Transient, not behind the write switch:

- `POST /api/indicate-spots` (section blink)
- `POST /load-presettings` (computes a template; nothing is stored)
- `PUT /api/preview` and the Socket.IO websocket at `/socket.io/` (live
  preview)

Write, only with write access enabled:

- `PUT /api/data`

Discovery listens for UDP broadcasts on port 33333 and sends nothing.

Never called:

- `POST /api/demo`
- `POST /api/network`
- `GET /api/reboot`
- `POST /api/reset-device`
- Firmware update endpoints

## Development

Run a syntax check from the repository root:

```bash
python3 -m py_compile custom_components/ati_straton/*.py
```
