// ATI Straton — cockpit panel.
// Live data via the `ati_straton/program/list` websocket command.
// The curve editor edits a LOCAL working copy only; persisting to the lamp
// (Save) is gated and not wired yet (R2 — needs write access + program/save).
// Design adapted from the app-session mockup (aqua cockpit, theme-aware).

const CHANNEL_COLORS = {
  UV: "#7c4dff", V: "#a341e0", RB: "#2f5bff", B: "#1e9bf0",
  LC: "#22c1d6", C: "#22c1d6", W: "#c9d4dc", R: "#ff5a5a",
};
// Sections come from the backend per lamp (count derived from the model), so a
// Flex 51 shows one and a Pro 204 four. Never hardcode group names here — the
// group a section is wired to can change, its index cannot.
// Curve templates: normalized [time 0..1, value %]. Adapted from the app mockup.
const TPL = {
  plateau: [[0, 0], [0.1, 30], [0.2, 60], [0.82, 60], [0.91, 30], [1, 0]],
  bolus: [[0, 0], [0.02, 72], [0.19, 72], [0.2, 60], [0.46, 60], [0.54, 50], [0.63, 39], [0.72, 27], [0.81, 12], [1, 0]],
  glocke: [[0, 0], [0.17, 30], [0.33, 55], [0.5, 70], [0.67, 55], [0.83, 30], [1, 0]],
  sunrise: [[0, 0], [0.08, 10], [0.15, 25], [0.23, 45], [0.31, 60], [0.69, 60], [0.85, 30], [1, 0]],
  natur: [[0, 0], [0.16, 25], [0.32, 50], [0.44, 65], [0.52, 68], [0.6, 60], [0.76, 45], [0.92, 20], [1, 0]],
};
// Snapping steps (editor-ui-spec.md §10). On a finger the snap is worth more
// than with a mouse — the imprecise touch lands on 14:00 instead of 14:03.
const GRIDS = {
  frei: { label: "frei", t: 0, v: 0 },
  "15": { label: "15 min · 5 %", t: 900, v: 5 },
  "30": { label: "30 min · 5 %", t: 1800, v: 5 },
  "60": { label: "1 h · 10 %", t: 3600, v: 10 },
};
const HISTORY_DEPTH = 40;

// ---- Computed spectrum (not measured — the lamp reports no spectral data) ----
// Gaussian bands per palette channel: [centre nm, FWHM nm, share within the
// channel]. Phosphor channels (LC, W) carry a narrow pump plus a broad hump.
const SPEC_BANDS = {
  UV: [[405, 22, 1]],
  V: [[420, 18.4, 1]],
  RB: [[450, 26.6, 1]],
  B: [[470, 29, 1]],
  LC: [[440.5, 25, 0.8186], [546.3, 70.1, 0.1814]],
  W: [[446.7, 23.9, 0.225], [587.4, 170.7, 0.775]],
  R: [[625, 30, 1]],
};
// Radiant output per channel, relative to royal blue.
const SPEC_RADIANCE = { UV: 0.3861, V: 0.401, RB: 1.0, B: 0.9071, LC: 0.7426, W: 1.6363, R: 0.3416 };
const SPEC_FROM = 370, SPEC_TO = 720, SPEC_STEP = 2, SPEC_GRID = 50;
const FWHM_TO_SIGMA = 2.3548;

/**
 * Spectrum for channel levels (0..1), weighted by channel power and radiance.
 * Bands are normalised by AREA, not by peak — otherwise the broad white hump
 * would stand as high as royal blue. The result is scaled to its own maximum,
 * so dimming keeps the shape; all channels off gives a flat zero line.
 */
function spectrumCurve(channels, levels, power) {
  const n = Math.min(channels.length, levels.length);
  const out = [];
  for (let nm = SPEC_FROM; nm <= SPEC_TO; nm += SPEC_STEP) {
    let sum = 0;
    for (let k = 0; k < n; k++) {
      const level = Math.max(0, Math.min(1, Number(levels[k]) || 0));
      if (level <= 0) continue;
      const weight = power && power.length >= n ? Number(power[k]) || 0 : 1;
      const strength = level * weight * (SPEC_RADIANCE[channels[k]] || 0);
      if (strength <= 0) continue;
      for (const [centre, fwhm, share] of SPEC_BANDS[channels[k]] || []) {
        const sigma = fwhm / FWHM_TO_SIGMA;
        const amp = share / (sigma * Math.sqrt(2 * Math.PI));
        const d = (nm - centre) / sigma;
        sum += strength * amp * Math.exp(-0.5 * d * d);
      }
    }
    out.push(sum);
  }
  const max = Math.max(...out);
  return max > 0 ? out.map((v) => v / max) : out;
}

/** Approximate visible colour of a wavelength (gamma 0.8, dimmed at the edges). */
function waveColor(nm) {
  let r, g, b;
  if (nm < 440) [r, g, b] = [(440 - nm) / 600, 0, 1];
  else if (nm < 490) [r, g, b] = [0, (nm - 440) / 50, 1];
  else if (nm < 510) [r, g, b] = [0, 1, (510 - nm) / 20];
  else if (nm < 580) [r, g, b] = [(nm - 510) / 70, 1, 0];
  else if (nm < 645) [r, g, b] = [1, (645 - nm) / 65, 0];
  else [r, g, b] = [1, 0, 0];
  let f = nm < 420 ? 0.3 + (0.7 * (nm - 350)) / 70 : nm > 700 ? 0.3 + (0.7 * (800 - nm)) / 100 : 1;
  f = Math.max(0, Math.min(1, f));
  const k = (v) => Math.round(255 * Math.pow(Math.max(0, Math.min(1, v)) * f, 0.8));
  return `rgb(${k(r)},${k(g)},${k(b)})`;
}

/**
 * Straton app symbol (docs/logo/HANDOFF.md, variant 6a).
 *
 * The mark lays both core motifs on top of each other: the LED panel as a 5×5
 * dot field, and the day curve as the pattern lit inside it. Five dots glow and
 * describe the run — low, steep rise, plateau, soft fall; the rest of the field
 * stays faint. Programme on hardware.
 *
 * Constructed on a 64×64 field, pitch 12 (8/20/32/44/56); lit dots r 4.6, the
 * field r 3.4 at 16 % opacity. Flat by design — the faint dots are opacity, not
 * blur; no gradient, no glow, no shadow.
 *
 * Deliberately the *icon* variant with its own surface, not the bare mark: on a
 * light ground the handoff turns the white plateau dots to ink, because white
 * would vanish there. With its own dark surface that cannot happen, so one
 * variant serves every theme — which matters because the panel follows the Home
 * Assistant theme, and `prefers-color-scheme` does not reliably track that.
 *
 * Rendered at 48 px: below that the handoff drops the field (32 px → four dots,
 * 24 px → three), and the faint dots would fall under a pixel.
 */
const LOGO_ICON = `
  <svg viewBox="0 0 64 64" role="img" aria-label="Straton">
    <rect width="64" height="64" rx="14" class="lg-surface"/>
    <g class="lg-field">
      <circle cx="8" cy="8" r="3.4"/><circle cx="20" cy="8" r="3.4"/><circle cx="32" cy="8" r="3.4"/><circle cx="44" cy="8" r="3.4"/><circle cx="56" cy="8" r="3.4"/>
      <circle cx="8" cy="20" r="3.4"/><circle cx="20" cy="20" r="3.4"/><circle cx="56" cy="20" r="3.4"/>
      <circle cx="8" cy="32" r="3.4"/><circle cx="32" cy="32" r="3.4"/><circle cx="44" cy="32" r="3.4"/>
      <circle cx="20" cy="44" r="3.4"/><circle cx="32" cy="44" r="3.4"/><circle cx="44" cy="44" r="3.4"/><circle cx="56" cy="44" r="3.4"/>
      <circle cx="8" cy="56" r="3.4"/><circle cx="20" cy="56" r="3.4"/><circle cx="32" cy="56" r="3.4"/><circle cx="44" cy="56" r="3.4"/><circle cx="56" cy="56" r="3.4"/>
    </g>
    <circle cx="8" cy="44" r="4.6" class="lg-rise lg-1"/>
    <circle cx="20" cy="32" r="4.6" class="lg-climb lg-2"/>
    <circle cx="32" cy="20" r="4.6" class="lg-plateau lg-3"/>
    <circle cx="44" cy="20" r="4.6" class="lg-plateau lg-4"/>
    <circle cx="56" cy="32" r="4.6" class="lg-fall lg-5"/>
  </svg>`;
// Housing dimensions in cm (docs/modelle.md). A section is the same ~47×16 cm
// module on both ranges — the Flex lines them up lengthwise, the Pro stands
// them side by side. Everything is drawn from these three numbers, so there are
// no vendor images involved and sections can be coloured and tapped.
const MODELS = {
  "straton flex 51": { l: 47.8, b: 16, pro: false },
  "straton flex 102": { l: 95.2, b: 16, pro: false },
  "straton flex 153": { l: 142.5, b: 16, pro: false },
  "straton pro 102": { l: 33, b: 47, pro: true },
  "straton pro 153": { l: 47, b: 47, pro: true },
  "straton pro 204": { l: 61, b: 47, pro: true },
};
const TPL_META = [
  ["plateau", "Plateau", "Anlauf → langes Plateau → Abstieg. SPS, Mixed."],
  ["bolus", "Bolus", "2-h-Block am Start, langer Auslauf. SPS."],
  ["glocke", "Glocke", "Gleichmäßig rauf/runter, kurzes Max. LPS, Mixed."],
  ["sunrise", "Langer Sonnenaufgang", "Sehr langsamer Start, dann Hauptphase. LPS."],
  ["natur", "Natürlich", "Langsam rauf, breites Mittag, sanft runter."],
];
// The lamp calls the cyan channel "LC" internally; the ATI UI shows it as "C".
const channelLabel = (name) => (name === "LC" ? "C" : name);

class ATIStratonProgramPanel extends HTMLElement {
  constructor() {
    super();
    this.attachShadow({ mode: "open" });
    this._hass = null;
    this._narrow = false;
    this._loaded = false;
    this._loading = false;
    this._error = "";
    this._programs = [];
    this._entryId = "";
    this._timelineId = "";
    this._view = "overview";
    this._timer = null;
    // editor working copy
    this._edit = null; // { tid, nodes: [...clones] }
    this._sel = -1; // selected node index
    this._dirty = false;
    // template tool state
    this._tool = "vorlagen";
    this._tplStart = 9; // hours
    this._tplDur = 11; // hours
    this._tplPal = null; // palette name
    this._cloudDepth = 15; // %
    this._cloudDensity = 3; // dips per hour
    this._rampDur = 45; // minutes
    this._saving = false;
    this._plan = null; // dry-run report, shown before anything is written
    this._blinking = null; // externalId of the section currently lit up
    this._preview = false; // live preview running (lamp follows the editor)
    this._previewTime = null; // previewed time of day, in seconds
    // Selection: ONE source. `_sel` is the anchor (-1 = nothing selected, which
    // deliberately is not 0 — otherwise the first point is selected without
    // anyone selecting it). `_selection` holds the picked indices; everything
    // else is a read view on these two (editor-ui-spec.md §7).
    this._selection = new Set();
    this._multi = false; // multi-select mode
    this._grid = "frei"; // snapping, see GRIDS
    this._origin = null; // origins of a running group move (§8)
    this._delta = { t: 0, v: 0 }; // total delta from those origins
    this._history = []; // undo stack, depth HISTORY_DEPTH (§11)
    // Overall intensity: value = target > 0 ? base * target / maxBase : 0
    // The slider is NOT a factor — it is the target PEAK. It therefore sits at
    // 60 % when the curve peaks at 60 %, and pulling it to 80 % scales up.
    // `_intBase` is the snapshot taken on the first pull; it is dropped as soon
    // as anything else changes the curve, so the reference cannot go stale.
    this._intBase = null;
    this._hidden = new Set(); // groups excluded from the scaling
    // Fixed workspace (curve stays, tools beside it)
    this._wtab = "punkt"; // Punkt · Vorlagen · Anpassen · Effekte · Mehr
    this._zoom = "light"; // "light" = light phase, "day" = 24 h
    this._playing = false; // "Abspielen": cursor on screen only
    this._playTimer = null;
    this._playSpeed = 60; // seconds for a whole day
    this._copyTargets = new Set();
  }

  /** Peak over the included groups — the position of the intensity slider. */
  _peakAll() {
    if (!this._edit) return 0;
    let max = 0;
    for (const tid of Object.keys(this._edit.groups)) {
      if (this._hidden.has(tid)) continue;
      for (const n of this._edit.groups[tid]) max = Math.max(max, Number(n.value) || 0);
    }
    return Math.round(max * 10) / 10;
  }

  /**
   * Scale every included group onto a new peak.
   *
   * The maximum is taken over ALL included groups, not per group — that is what
   * keeps the ratios *between* them: a group programmed half as bright stays
   * half as bright. Non-destructive and reversible at 0 %, because the snapshot
   * survives until the curve is edited elsewhere.
   */
  _setIntensity(target) {
    if (!this._edit) return;
    const tids = Object.keys(this._edit.groups).filter((t) => !this._hidden.has(t));
    if (!tids.length) return;
    if (!this._intBase) {
      this._intBase = {};
      for (const t of Object.keys(this._edit.groups)) {
        this._intBase[t] = this._edit.groups[t].map((n) => Number(n.value) || 0);
      }
    }
    // Shape changed (point added or removed) → the snapshot no longer fits.
    for (const t of tids) {
      if (!this._intBase[t] || this._intBase[t].length !== this._edit.groups[t].length) {
        this._intBase = null;
        return;
      }
    }
    let maxOrg = 0;
    for (const t of tids) for (const v of this._intBase[t]) maxOrg = Math.max(maxOrg, v);
    if (maxOrg <= 0) return;

    for (const t of tids) {
      const nodes = this._edit.groups[t];
      for (let i = 0; i < nodes.length; i++) {
        const v = target > 0 ? (this._intBase[t][i] * target) / maxOrg : 0;
        nodes[i].value = Math.max(0, Math.min(100, Math.round(v * 10) / 10));
      }
    }
    this._dirty = true;
  }

  /** Any other edit invalidates the intensity snapshot. */
  _touch() {
    this._intBase = null;
  }

  // ---- selection helpers (read views on _sel + _selection) ----
  _select(i) {
    this._sel = i;
    this._selection = new Set(i >= 0 ? [i] : []);
    this._endGroupDrag();
  }
  _toggleSelected(i) {
    if (this._selection.has(i)) {
      this._selection.delete(i);
      if (this._sel === i) this._sel = this._selection.size ? [...this._selection][0] : -1;
    } else {
      this._selection.add(i);
      this._sel = i; // last touched point becomes the anchor
    }
    this._endGroupDrag();
  }
  _selectAll() {
    this._selection = new Set(this._editNodes().map((_, i) => i));
    if (this._sel < 0 && this._selection.size) this._sel = 0;
    this._endGroupDrag();
  }
  _clearSelection() {
    // Falls back to the anchor, not to "nothing" — otherwise the point one was
    // just editing disappears from the editor (§7).
    this._multi = false;
    this._selection = new Set(this._sel >= 0 ? [this._sel] : []);
    this._endGroupDrag();
  }

  set hass(hass) {
    this._hass = hass;
    if (!this._loaded && !this._loading) this._load();
  }
  get hass() { return this._hass; }

  set narrow(value) { this._narrow = Boolean(value); this._updateMenuButton(); }
  get narrow() { return this._narrow; }

  connectedCallback() {
    this.shadowRoot.addEventListener("click", (e) => this._onClick(e));
    this.shadowRoot.addEventListener("change", (e) => this._onChange(e));
    this.shadowRoot.addEventListener("input", (e) => this._onInput(e));
    this._keyHandler = (e) => this._onKey(e);
    window.addEventListener("keydown", this._keyHandler);
    this._render();
    this._timer = setInterval(() => {
      if (this._hass && !this._loading && !this._dirty) this._load();
    }, 10000);
  }
  disconnectedCallback() {
    if (this._timer) clearInterval(this._timer);
    this._timer = null;
    if (this._keyHandler) window.removeEventListener("keydown", this._keyHandler);
    this._stopPlay();
    this._stopPreview(); // never leave the lamp previewing when the panel closes
  }

  async _load() {
    if (!this._hass) return;
    this._loading = true;
    if (!this._loaded) this._render();
    try {
      const result = await this._hass.connection.sendMessagePromise({
        type: "ati_straton/program/list",
      });
      this._programs = (result && result.programs) || [];
      this._error = "";
      if (!this._entryId && this._programs.length) this._entryId = this._programs[0].entry_id;
      const program = this._program();
      if (program && !this._selectedTimeline() && program.timelines.length) {
        this._timelineId = String(program.timelines[0].id);
      }
      // Do NOT touch the editor working copy here: an auto-refresh must not
      // clear the selected point or discard local edits. The working copy is
      // (re)built in _ensureEdit only when the selected timeline changes.
      this._loaded = true;
    } catch (err) {
      this._error = (err && err.message) || "Programm konnte nicht geladen werden.";
    } finally {
      this._loading = false;
      this._render();
    }
  }

  _program() {
    return this._programs.find((p) => p.entry_id === this._entryId) || this._programs[0];
  }
  _selectedTimeline() {
    const program = this._program();
    if (!program) return null;
    return program.timelines.find((t) => String(t.id) === this._timelineId) || null;
  }

  // ---- editor working copy ----
  /**
   * Working copy of **all** groups, not just the one on screen.
   *
   * The intensity slider scales every included group together, so they all have
   * to live here — and switching tabs must not throw away what was edited in
   * another group.
   */
  _ensureEdit(timeline) {
    const tid = String(timeline.id);
    if (this._edit) {
      if (this._edit.tid !== tid) {
        this._edit.tid = tid;
        this._sel = -1;
        this._selection = new Set();
        this._endGroupDrag();
      }
      return;
    }
    const program = this._program();
    const groups = {};
    for (const t of (program && program.timelines) || []) {
      groups[String(t.id)] = (t.nodes || [])
        .slice()
        .sort((a, b) => (Number(a.time) || 0) - (Number(b.time) || 0))
        .map((n) => JSON.parse(JSON.stringify(n)));
    }
    this._edit = { tid, groups };
    this._sel = -1;
    this._dirty = false;
    this._intBase = null;
  }
  // ---- grid / snapping (§10) ----
  _gridT() { const g = GRIDS[this._grid]; return g ? g.t : 0; }
  _gridV() { const g = GRIDS[this._grid]; return g ? g.v : 0; }
  _snapT(v) { const s = this._gridT(); return s ? Math.round(v / s) * s : v; }
  _snapV(v) { const s = this._gridV(); return s ? Math.round(v / s) * s : v; }

  // ---- history (§11): depth 40, remembers every group it touched ----
  _snapshot() {
    if (!this._edit) return;
    this._touch(); // any edit invalidates the intensity snapshot
    this._history.push({
      tid: this._edit.tid,
      nodes: JSON.parse(JSON.stringify(this._editNodes())),
    });
    if (this._history.length > HISTORY_DEPTH) this._history.shift();
  }
  /**
   * Feature switch per lamp kind (capabilities.py). Missing data means "yes",
   * so an older backend keeps every feature.
   */
  _can(feature) {
    const caps = this._program() && this._program().capabilities;
    return !caps || caps[feature] !== false;
  }

  /** Palette library plus palettes a loaded template brought along. */
  _allColors() {
    const lib = (this._program() && this._program().colors) || [];
    const ids = new Set(lib.map((c) => String(c.id)));
    return [...lib, ...(this._newColorsView || []).filter((c) => !ids.has(String(c.id)))];
  }

  /** One undo step covering several groups (a template can touch many). */
  _snapshotGroups(tids) {
    if (!this._edit) return;
    this._touch();
    const multi = {};
    for (const t of tids) {
      if (this._edit.groups[t]) multi[t] = JSON.parse(JSON.stringify(this._edit.groups[t]));
    }
    this._history.push({ tid: this._edit.tid, multi });
    if (this._history.length > HISTORY_DEPTH) this._history.shift();
  }
  _undo() {
    const last = this._history.pop();
    if (!last) return;
    if (this._edit && last.multi) {
      for (const t of Object.keys(last.multi)) this._edit.groups[t] = last.multi[t];
    } else if (this._edit) this._edit.groups[last.tid] = last.nodes;
    this._edit.tid = last.tid;
    this._timelineId = last.tid;
    this._touch();
    this._sel = Math.min(this._sel, last.nodes.length - 1);
    this._selection = new Set(this._sel >= 0 ? [this._sel] : []);
    this._endGroupDrag();
    this._dirty = this._history.length > 0;
    this._render();
  }

  // ---- group move (§8): delta from the ORIGIN, never incremental ----
  _beginGroupDrag() {
    if (this._origin) return;
    const nodes = this._editNodes();
    this._origin = new Map();
    for (const i of this._selection) {
      const n = nodes[i];
      if (n) this._origin.set(i, { time: Number(n.time) || 0, value: Number(n.value) || 0 });
    }
    this._delta = { t: 0, v: 0 };
    this._snapshot();
  }
  _endGroupDrag() {
    this._origin = null;
    this._delta = { t: 0, v: 0 };
  }

  /**
   * Move every selected point by the accumulated delta, measured from the
   * origins. Incremental application would pile up clamping errors: push the
   * selection against the edge of the day and back, and the spacing *within*
   * the selection is gone — the points stick together at the border.
   */
  _applyGroupDelta(addT, addV) {
    const nodes = this._editNodes();
    if (!this._origin || !this._origin.size) return;
    this._delta.t += addT;
    this._delta.v += addV;

    // First snap, then clamp — the other way round a clamped point lands off-grid.
    // Snapping applies to the ANCHOR's resulting position, not to the raw delta:
    // snapping the delta alone would keep an off-grid point off-grid forever,
    // and snapping every point on its own would tear the selection apart.
    const anchor = this._origin.get(this._sel) || [...this._origin.values()][0];
    let dt = this._delta.t;
    let dv = this._delta.v;
    if (this._gridT()) dt = this._snapT(anchor.time + dt) - anchor.time;
    if (this._gridV()) dv = this._snapV(anchor.value + dv) - anchor.value;

    // The allowed window is the intersection over all selected points; only
    // neighbours that are NOT selected count, so the selection stays rigid.
    let loT = -Infinity, hiT = Infinity, loV = -Infinity, hiV = Infinity;
    for (const [i, o] of this._origin) {
      const n = nodes[i];
      if (!n) continue;
      if (n.type === "first" || n.type === "last") { loT = 0; hiT = 0; } // day edges are time-locked
      if (!this._selection.has(i - 1) && nodes[i - 1]) {
        loT = Math.max(loT, (Number(nodes[i - 1].time) || 0) + 60 - o.time);
      } else if (!nodes[i - 1]) {
        loT = Math.max(loT, -o.time);
      }
      if (!this._selection.has(i + 1) && nodes[i + 1]) {
        hiT = Math.min(hiT, (Number(nodes[i + 1].time) || 86400) - 60 - o.time);
      } else if (!nodes[i + 1]) {
        hiT = Math.min(hiT, 86400 - o.time);
      }
      loV = Math.max(loV, -o.value);
      hiV = Math.min(hiV, 100 - o.value);
    }
    dt = Math.max(loT, Math.min(hiT, dt));
    dv = Math.max(loV, Math.min(hiV, dv));

    for (const [i, o] of this._origin) {
      const n = nodes[i];
      if (!n) continue;
      if (n.type !== "first" && n.type !== "last") {
        n.time = Math.round(o.time + dt);
        n.time_label = this._secToHHMM(n.time);
      }
      n.value = Math.max(0, Math.min(100, Math.round((o.value + dv) * 10) / 10));
    }
    this._dirty = true;
    this._touch();
    this._pushPreview();
    this._render();
  }

  _nudge(field, dir) {
    if (!this._selection.size) return;
    this._beginGroupDrag();
    if (field === "time") this._applyGroupDelta(dir * (this._gridT() || 900), 0);
    else this._applyGroupDelta(0, dir * (this._gridV() || 5));
  }

  _editNodes() {
    return this._edit ? this._edit.groups[this._edit.tid] || [] : [];
  }
  _selNode() {
    const nodes = this._editNodes();
    return this._sel >= 0 && this._sel < nodes.length ? nodes[this._sel] : null;
  }

  _onInput(event) {
    const factor = event.target.closest('[data-action="factor"]');
    if (factor) {
      this._setIntensity(Number(factor.value) || 0);
      this._pushPreview();
      this._render();
      return;
    }
    const slider = event.target.closest('[data-action="preview-time"]');
    if (slider) {
      const seconds = Number(slider.value) || 0;
      this._setPreviewTime(seconds); // sends only when Live is on
      this._updateCursor(); // no re-render while dragging
    }
  }

  _onKey(event) {
    if (!this._edit || !this._selection.size) return;
    if (this._view !== "program") return;
    const map = {
      ArrowLeft: ["time", -1], ArrowRight: ["time", 1],
      ArrowUp: ["value", 1], ArrowDown: ["value", -1],
    };
    const hit = map[event.key];
    if (hit) {
      event.preventDefault();
      this._nudge(hit[0], hit[1]);
      return;
    }
    if (event.key === "Delete" || event.key === "Backspace") {
      event.preventDefault();
      this._deleteSelected();
    }
  }

  _onChange(event) {
    const typed = event.target.closest('input[name="ptime"], input[name="pval"]');
    if (typed) { this._typed(typed.name, typed.value); return; }
    const grid = event.target.closest('select[name="grid"]');
    if (grid) {
      this._grid = grid.value;
      this._endGroupDrag();
      this._render();
      return;
    }
    const select = event.target.closest('select[name="program"]');
    if (select) {
      this._entryId = select.value;
      this._timelineId = "";
      this._edit = null; this._sel = -1; this._dirty = false; this._history = []; this._intBase = null; this._hidden = new Set(); this._newColors = []; this._newColorsView = [];
      const program = this._program();
      if (program && program.timelines.length) this._timelineId = String(program.timelines[0].id);
      this._render();
      return;
    }
    const pal = event.target.closest('select[name="palette"]');
    if (pal) {
      const node = this._selNode();
      const colors = this._allColors();
      const chosen = colors.find((c) => String(c.id) === pal.value);
      if (node && chosen) {
        // Points reference a palette by id; the lamp is written the palette id
        // (node.color._id) plus the palette library — not per-point raw values.
        node.color = {
          id: chosen.id,
          name: chosen.name,
          bgColor: chosen.bgColor,
          values: (chosen.values || []).slice(),
        };
        this._dirty = true;
        this._render();
      }
      return;
    }
    const tplpal = event.target.closest('select[name="tplpal"]');
    if (tplpal) {
      this._tplPal = tplpal.value;
      this._render();
    }
  }

  _onClick(event) {
    const btn = event.target.closest("[data-action]");
    if (!btn) return;
    const a = btn.dataset.action;
    if (a === "menu") {
      this.dispatchEvent(new CustomEvent("hass-toggle-menu", { bubbles: true, composed: true }));
    } else if (a === "reload") {
      this._loaded = false; this._load();
    } else if (a === "view") {
      if (btn.dataset.view !== "program") this._stopPlay();
      this._view = btn.dataset.view; this._render();
    } else if (a === "tab") {
      this._timelineId = btn.dataset.id;
      this._edit = null; this._sel = -1; this._dirty = false; this._history = []; this._intBase = null; this._hidden = new Set(); this._newColors = []; this._newColorsView = [];
      this._render();
    } else if (a === "node") {
      const i = Number(btn.dataset.i);
      if (this._multi) this._toggleSelected(i);
      else this._select(i);
      if (!this._multi) this._wtab = "punkt";
      // While playing or live, a tapped point moves the time to itself.
      const n = this._editNodes()[i];
      if (n && (this._playing || this._preview)) {
        this._previewTime = Number(n.time) || 0;
        if (this._preview) this._setPreviewTime(this._previewTime);
      }
      this._render();
    } else if (a === "wtab") {
      this._wtab = btn.dataset.w; this._render();
    } else if (a === "zoom") {
      this._zoom = btn.dataset.z; this._render();
    } else if (a === "play") {
      this._togglePlay();
    } else if (a === "speed") {
      this._playSpeed = Number(btn.dataset.s) || 60; this._render();
    } else if (a === "copy-target") {
      const t = btn.dataset.tid;
      if (this._copyTargets.has(t)) this._copyTargets.delete(t); else this._copyTargets.add(t);
      this._render();
    } else if (a === "copy-apply") {
      this._copyToGroups();
    } else if (a === "addpoint-before") {
      this._addPoint(true);
    } else if (a === "adj") {
      this._adjust(btn.dataset.field, Number(btn.dataset.d));
    } else if (a === "addpoint") {
      this._addPoint();
    } else if (a === "delpoint") {
      this._delPoint();
    } else if (a === "discard") {
      this._edit = null; this._sel = -1; this._dirty = false; this._history = []; this._intBase = null; this._hidden = new Set(); this._newColors = []; this._newColorsView = []; this._render();
    } else if (a === "tool") {
      this._tool = btn.dataset.tool; this._render();
    } else if (a === "tpl") {
      this._adjustTpl(btn.dataset.field, Number(btn.dataset.d));
    } else if (a === "tplapply") {
      this._applyTpl(btn.dataset.key);
    } else if (a === "toolstep") {
      this._adjustTool(btn.dataset.field, Number(btn.dataset.d));
    } else if (a === "cloudapply") {
      this._applyClouds();
    } else if (a === "rampapply") {
      this._applyRamp();
    } else if (a === "shift") {
      this._shiftCurve(Number(btn.dataset.d));
    } else if (a === "save") {
      this._save();
    } else if (a === "plan-cancel") {
      this._plan = null;
      this._render();
    } else if (a === "plan-confirm") {
      this._confirmSave();
    } else if (a === "indicate") {
      this._indicate(btn.dataset.spot, btn.dataset.ext);
    } else if (a === "backup") {
      this._backup();
    } else if (a === "preview-toggle") {
      this._togglePreview();
    } else if (a === "multi-on") {
      this._multi = true;
      if (this._sel >= 0) this._selection = new Set([this._sel]);
      this._render();
    } else if (a === "multi-off" || a === "sel-clear") {
      this._clearSelection();
      this._render();
    } else if (a === "sel-all") {
      this._selectAll();
      this._render();
    } else if (a === "nudge") {
      this._nudge(btn.dataset.field, Number(btn.dataset.d));
    } else if (a === "del-selected") {
      this._deleteSelected();
    } else if (a === "undo") {
      this._undo();
    } else if (a === "psel") {
      this._selectPreset(Number(btn.dataset.id)); this._render();
    } else if (a === "pband") {
      if (this._pset) this._pset.intensity = Number(btn.dataset.v); this._render();
    } else if (a === "pstep" && this._pset) {
      const d = Number(btn.dataset.d), ps = this._pset, f = btn.dataset.field;
      if (f === "intensity") ps.intensity = Math.max(0, Math.min(100, ps.intensity + d * 5));
      else if (f === "start") ps.start = Math.max(0, Math.min(ps.end - 900, ps.start + d * 900));
      else ps.end = Math.max(ps.start + 900, Math.min(86400, ps.end + d * 900));
      this._render();
    } else if (a === "pgroup" && this._pset) {
      const t = btn.dataset.tid; if (this._pset.groups.has(t)) this._pset.groups.delete(t); else this._pset.groups.add(t); this._render();
    } else if (a === "pload") {
      this._loadPreset();
    } else if (a === "toggle-group") {
      const tid = btn.dataset.tid;
      if (this._hidden.has(tid)) this._hidden.delete(tid);
      else this._hidden.add(tid);
      this._touch(); // new selection → the next pull starts from scratch
      this._render();
    }
  }

  /** Delete every picked point — the locked day edges stay (§11). */
  _deleteSelected() {
    const nodes = this._editNodes();
    const doomed = [...this._selection]
      .filter((i) => nodes[i] && nodes[i].type !== "first" && nodes[i].type !== "last")
      .sort((a, b) => b - a);
    if (!doomed.length) return;
    this._snapshot();
    for (const i of doomed) nodes.splice(i, 1);
    this._finalize(nodes);
    this._sel = -1;
    this._selection = new Set();
    this._endGroupDrag();
    this._dirty = true;
    this._render();
  }

  // ----- live preview (transient: the lamp follows along, nothing is stored) -----

  _previewMsg(action, extra) {
    return Object.assign(
      { type: "ati_straton/preview", entry_id: this._entryId, action },
      extra || {}
    );
  }

  _togglePreview() {
    if (this._preview) {
      this._stopPreview();
      return;
    }
    if (!this._edit) return;
    this._hass.connection
      .sendMessagePromise(
        this._previewMsg("start", { groups: this._allGroupsPayload(), new_colors: this._newColors || [] })
      )
      .then(() => {
        this._preview = true;
        this._previewTime = this._nowSeconds();
        this._error = "";
        this._render();
      })
      .catch((err) => {
        this._error = (err && err.message) || "Vorschau fehlgeschlagen.";
        this._render();
      });
  }

  _stopPreview() {
    if (!this._preview) return;
    this._preview = false;
    this._render();
    this._hass.connection
      .sendMessagePromise(this._previewMsg("stop"))
      .catch(() => {});
  }

  /** Send the selected point to the lamp while previewing. */
  _pushPreview() {
    if (!this._preview || !this._edit) return;
    const n = this._selNode();
    if (!n) return;
    this._hass.connection
      .sendMessagePromise(
        this._previewMsg("node", {
          timeline_id: Number(this._edit.tid),
          index: this._sel,
          time: Math.round(Number(n.time) || 0),
          value: Number(n.value) || 0,
          palette: n.color || undefined,
        })
      )
      .catch(() => {}); // a preview is not a promise; the reconnect handles it
  }

  _setPreviewTime(seconds) {
    this._previewTime = seconds;
    if (!this._preview) return;
    this._hass.connection
      .sendMessagePromise(this._previewMsg("time", { time: seconds }))
      .catch(() => {});
  }

  /**
   * Scale drawing of one lamp (§13) — sections in their group's colour, an LED
   * dot grid, the section number on a dark disc, and a cable stub at section 1.
   *
   * The stub is the point of the whole thing: on a Flex, section 1 sits on the
   * cable side (confirmed at the device), so the user can map the numbering
   * onto the tank without trying it out.
   */
  _lampGraphic(lamp, program) {
    const sections = lamp.sections || [];
    if (!sections.length) return "";
    const model = MODELS[String(lamp.type || "").toLowerCase()];
    const isPro = model ? model.pro : false;
    // Fall back to a Flex-like bar when the model is unknown.
    const lenCm = model ? model.l : 47.5 * sections.length;
    const widCm = model ? model.b : 16;

    const W = 560;
    const H = Math.min(150, Math.round((W * widCm) / lenCm));
    const w = Math.round((H * lenCm) / widCm);
    const rand = w * 0.012, luft = w * 0.008;
    const nutzB = w - 2 * rand;
    const sekBr = (nutzB - (sections.length - 1) * luft) / sections.length;
    const ecke = H * 0.1;
    const cols = isPro ? 3 : 17, rows = isPro ? 17 : 3;

    const groupColor = (name) => {
      const t = (program.timelines || []).find((x) => x.name === name);
      return (t && t.linecolor) || "var(--muted)";
    };

    const parts = sections.map((s, i) => {
      const x = rand + i * (sekBr + luft);
      const y = rand;
      const h = H - 2 * rand;
      const fill = groupColor(s.group);
      const lit = this._blinking === s.external_id;
      // LED dots turn to mush below ~5 px spacing — then leave them out.
      const dx = sekBr / (cols + 1), dy = h / (rows + 1);
      let dots = "";
      if (Math.min(dx, dy) >= 5) {
        for (let c = 1; c <= cols; c++) {
          for (let r = 1; r <= rows; r++) {
            dots += `<circle cx="${(x + c * dx).toFixed(1)}" cy="${(y + r * dy).toFixed(1)}" r="1.3" class="led"/>`;
          }
        }
      }
      return `
        <g class="sect ${lit ? "lit" : ""}" ${s.spot_id != null ? `data-action="indicate" data-spot="${s.spot_id}" data-ext="${this._esc(s.external_id)}"` : ""}>
          <rect x="${x.toFixed(1)}" y="${y.toFixed(1)}" width="${sekBr.toFixed(1)}" height="${h.toFixed(1)}"
            rx="${ecke.toFixed(1)}" fill="${this._esc(fill)}" fill-opacity="0.85" class="sect-r"/>
          ${dots}
          <circle cx="${(x + sekBr / 2).toFixed(1)}" cy="${(y + h / 2).toFixed(1)}" r="${Math.min(sekBr, h) * 0.22}" class="sect-disc"/>
          <text x="${(x + sekBr / 2).toFixed(1)}" y="${(y + h / 2 + 4).toFixed(1)}" text-anchor="middle" class="sect-num">${i + 1}</text>
        </g>`;
    }).join("");

    const stub = Math.min(w, H) * 0.09;
    return `
      <svg class="lampsvg" viewBox="${-stub} 0 ${w + stub} ${H}" role="img"
        aria-label="${this._esc(lamp.type || "Leuchte")} mit ${sections.length} Sektionen">
        <line x1="${-stub}" y1="${H / 2}" x2="0" y2="${H / 2}" class="cable"/>
        <rect x="0" y="0" width="${w}" height="${H}" rx="${(ecke * 1.4).toFixed(1)}" class="housing"/>
        ${parts}
      </svg>`;
  }

  /** Blink one section at the lamp — changes nothing, just shows which is which. */
  _indicate(spotId, externalId) {
    if (!this._hass || this._blinking) return;
    this._blinking = externalId;
    this._render();
    const done = () => {
      this._blinking = null;
      this._render();
    };
    this._hass.connection
      .sendMessagePromise({
        type: "ati_straton/spot/indicate",
        entry_id: this._entryId,
        spot_id: Number(spotId),
      })
      .then(() => setTimeout(done, 2500))
      .catch((err) => {
        this._error = (err && err.message) || "Aufleuchten fehlgeschlagen.";
        done();
      });
  }

  /** Download the program as stored on the lamp (not the editor buffer). */
  _backup() {
    if (!this._hass) return;
    this._hass.connection
      .sendMessagePromise({
        type: "ati_straton/program/backup",
        entry_id: this._entryId,
      })
      .then((res) => {
        const stamp = new Date().toISOString().slice(0, 10);
        const name = `straton-${res.serial || "programm"}-${stamp}.json`;
        const blob = new Blob([JSON.stringify(res.content, null, 2)], {
          type: "application/json",
        });
        const url = URL.createObjectURL(blob);
        const a = document.createElement("a");
        a.href = url;
        a.download = name;
        a.click();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
      })
      .catch((err) => {
        this._error = (err && err.message) || "Sicherung fehlgeschlagen.";
        this._render();
      });
  }

  // ---- local edit operations (working copy only, no persistence) ----
  _adjust(field, dir) {
    const nodes = this._editNodes();
    const n = this._selNode();
    if (!n) return;
    if (field === "time" && (n.type === "first" || n.type === "last")) return;
    this._snapshot();
    if (field === "time") {
      if (n.type === "first" || n.type === "last") return; // endpoints fixed
      const prev = nodes[this._sel - 1], next = nodes[this._sel + 1];
      const min = prev ? (Number(prev.time) || 0) + 60 : 0;
      const max = next ? (Number(next.time) || 86400) - 60 : 86400;
      let t = (Number(n.time) || 0) + dir * 300; // 5 min steps
      t = Math.max(min, Math.min(max, t));
      n.time = t;
      n.time_label = this._secToHHMM(t);
    } else {
      let v = (Number(n.value) || 0) + dir * 2.5;
      v = Math.max(0, Math.min(100, Math.round(v * 10) / 10));
      n.value = v;
    }
    this._dirty = true;
    this._touch();
    this._pushPreview(); // live preview follows the edit, if it is running
    this._render();
  }
  /** Insert halfway to the neighbour — after the selected point, or before it. */
  _addPoint(before = false) {
    const nodes = this._editNodes();
    if (!nodes.length) return;
    let i = this._sel;
    if (i < 0) i = 0;
    if (before) {
      if (i === 0) return;
      i -= 1; // "before i" = "after i-1"
    }
    if (i >= nodes.length - 1) return;
    const cur = nodes[i];
    const next = nodes[i + 1];
    if ((Number(next.time) || 0) - (Number(cur.time) || 0) < 120) {
      this._error = "Zu wenig Platz für einen weiteren Punkt (mindestens 1 min Abstand).";
      this._render(); return;
    }
    this._snapshot();
    const t = Math.round(((Number(cur.time) || 0) + (Number(next.time) || 86400)) / 2);
    const v = Math.round((((Number(cur.value) || 0) + (Number(next.value) || 0)) / 2) * 10) / 10;
    const node = JSON.parse(JSON.stringify(cur));
    node.type = "node";
    node.time = Math.max(0, Math.min(86400, t));
    node.time_label = this._secToHHMM(node.time);
    node.value = v;
    nodes.splice(i + 1, 0, node);
    this._finalize(nodes);
    this._select(i + 1);
    this._wtab = "punkt";
    this._dirty = true;
    this._render();
  }
  _delPoint() {
    const nodes = this._editNodes();
    const n = this._selNode();
    if (!n || n.type === "first" || n.type === "last" || nodes.length <= 2) return;
    this._snapshot();
    nodes.splice(this._sel, 1);
    this._sel = Math.max(0, this._sel - 1);
    this._dirty = true;
    this._render();
  }

  // ---------- render ----------
  _render() {
    const program = this._program();
    this.shadowRoot.innerHTML = `
      <style>${this._css()}</style>
      <button class="menu" data-action="menu" aria-label="Menu"><span class="menu-icon"></span></button>
      <div class="wrap">
        ${this._header(program)}
        ${this._error ? `<div class="notice error">${this._esc(this._error)}</div>` : ""}
        ${!this._loaded && this._loading ? `<div class="notice">Programm wird geladen…</div>` : ""}
        ${this._loaded && !this._programs.length ? `<div class="notice">Keine ATI Straton Integration geladen.</div>` : ""}
        ${program ? this._nav() : ""}
        ${program && this._view === "overview" ? this._overview(program) : ""}
        ${program && this._view === "program" ? this._programView(program) : ""}
      </div>
      ${this._dirty ? this._saveBar() : ""}
      ${this._plan ? this._planDialog() : ""}
    `;
    this._updateMenuButton();
  }

  _header(program) {
    // The logo lights up once, on the first draw that actually has data. Not on
    // the loading draw: that one is replaced again within milliseconds, which
    // would cut the animation off right after it started. And not on every
    // draw either — the panel redraws every few seconds, so it would blink at
    // the user for as long as the page is open.
    const firstDraw = Boolean(program) && !this._logoShown;
    if (program) this._logoShown = true;
    const device = (program && program.device) || {};
    const refresh = program && program.last_successful_refresh
      ? new Date(program.last_successful_refresh).toLocaleTimeString() : "–";
    const cur = (program && program.current) || {};
    const status = cur.warning || cur.danger ? "warn" : "ok";
    return `
      <header>
        <div class="id">
          <span class="glyph${firstDraw ? " lg-anim" : ""}">${LOGO_ICON}</span>
          <div class="names"><strong>${this._esc((program && program.title) || "ATI Straton")}</strong>
            <span>${this._esc(device.type || "Straton Flex")} · ${this._esc(device.software || "–")} · Stand ${this._esc(refresh)}</span></div>
        </div>
        <div class="head-right">
          <span class="chip ${status}">${status === "ok" ? "OK" : "Warnung"}</span>
          <button class="btn" data-action="reload" ${this._loading ? "disabled" : ""}>Aktualisieren</button>
        </div>
      </header>`;
  }

  _nav() {
    const tab = (v, l) => `<button class="navbtn ${this._view === v ? "active" : ""}" data-action="view" data-view="${v}">${l}</button>`;
    const sel = this._programs.length > 1
      ? `<select name="program" aria-label="Leuchte">${this._programs.map((p) => `<option value="${this._esc(p.entry_id)}" ${p.entry_id === this._entryId ? "selected" : ""}>${this._esc(p.title)}</option>`).join("")}</select>` : "";
    return `<div class="nav">${tab("overview", "Übersicht")}${tab("program", "Programm")}${sel}</div>`;
  }

  // ----- overview -----
  _overview(program) {
    const cur = program.current || {};
    const pills = [
      `<span class="pill">Leistung <b>${cur.estimated_power ?? "–"}</b> W</span>`,
      ...(program.par || []).map((p) => `<span class="pill">PAR ${this._esc(p.label)} <b>${p.value ?? "–"}</b></span>`),
    ].join("");
    const groups = program.timelines.map((t) => {
      const on = t.active !== false;
      const pct = Math.max(0, Math.min(100, Number(t.current_intensity) || 0));
      return `
        <div class="row">
          <span class="swatch" style="background:${this._esc(t.linecolor || "var(--acc)")}"></span>
          <div class="row-main">
            <div class="row-top"><span class="row-name">${this._esc(t.name || t.id)}</span>
              <span class="row-val ${on ? "" : "off"}">${on ? this._fmt(t.current_intensity) + " %" : "Aus"}</span></div>
            <div class="bar"><span class="fill" style="width:${on ? pct : 0}%"></span></div>
            <div class="row-sub">${(t.spots || []).length} Spots · nächster Wechsel ${this._esc(this._hhmm(t.next_change))}</div>
          </div>
        </div>`;
    }).join("");
    return `
      <section class="card pad"><div class="live">${pills}</div></section>
      <section class="card">
        <p class="label">Gruppen</p>
        <div class="list">${groups || `<div class="row"><div class="row-main">Keine Gruppen</div></div>`}</div>
      </section>
      ${this._liveSpectrum(program)}
      ${this._sektionen(program)}
      ${this._appHint()}`;
  }

  /** Discreet pointer to the companion app; language follows Home Assistant. */
  _appHint() {
    const de = String(this._hass?.language || "de").toLowerCase().startsWith("de");
    const text = de
      ? "Unterwegs, für die Straton X und für den Import fremder Programme gibt es die App Straton Advanced."
      : "On the go, for the Straton X and for importing programs from other lights there is the Straton Advanced app.";
    const more = de ? "Mehr erfahren" : "Learn more";
    return `<p class="apphint">${this._esc(text)}
      <a href="https://www.rene-zuch.ch/Software/StratonAdvanced/" target="_blank" rel="noopener">${more}</a></p>`;
  }

  /**
   * "Live-Spektrum": the computed light distribution at the current time of
   * day, for one group — the palette in force times the curve level, per
   * channel. A mixed G1/G2 group gets one curve per generation, since the same
   * palette looks different on each.
   */
  _liveSpectrum(program) {
    const timeline = this._selectedTimeline() || (program.timelines || [])[0];
    if (!timeline) return "";
    const tid = String(timeline.id);
    const nodes = (this._edit && this._edit.groups[tid]) ||
      (timeline.nodes || []).slice().sort((a, b) => (Number(a.time) || 0) - (Number(b.time) || 0));
    const now = this._nowSeconds();
    const level = (this._interpValue(nodes, now) || 0) / 100;
    const color = this._colorAt(nodes, now);
    const byName = {};
    for (const v of (color && color.values) || []) byName[v.name] = Number(v.value) || 0;
    const caps = program.capabilities || {};
    const sets = (caps.spectrum_sets && caps.spectrum_sets.length)
      ? caps.spectrum_sets
      : [{ label: "G1", channels: ["UV", "V", "RB", "B", "LC", "W", "R"], power: [49, 70, 57, 118, 59, 116, 15] }];
    const groups = program.timelines || [];
    const pick = groups.length > 1
      ? `<div class="tabs ls-groups">${groups.map((t) => `<button class="tab ${String(t.id) === tid ? "active" : ""}" data-action="tab" data-id="${this._esc(String(t.id))}">
          <span class="gdot" style="background:${this._esc(t.linecolor || "var(--muted)")}"></span>${this._esc(t.name || t.id)}</button>`).join("")}</div>`
      : "";
    const charts = sets.map((set) => {
      const levels = set.channels.map((ch) => Math.round((byName[ch] || 0) * level) / 255);
      const head = sets.length > 1
        ? `<p class="ls-gen">${set.label === "G2" ? "G2 · sechs Kanäle, kein UV" : "G1 · sieben Kanäle"}</p>` : "";
      return head + this._spectrumSvg(spectrumCurve(set.channels, levels, set.power), sets.length > 1 ? 120 : 168);
    }).join("");
    return `
      <section class="card pad">
        <div class="ls-head">
          <div><p class="label" style="margin:0">Live-Spektrum</p>
            <span class="muted">Gerechnete Lichtverteilung 370–720 nm</span></div>
          <span class="muted">${this._esc(timeline.name || "")} · ${this._secToHHMM(now)} · ${this._fmt(level * 100)} %</span>
        </div>
        ${pick}
        ${charts}
      </section>`;
  }

  _spectrumSvg(values, height) {
    const W = 700, H = height, axis = 16, top = 4;
    const bottom = H - axis, h = bottom - top;
    const x = (nm) => ((nm - SPEC_FROM) / (SPEC_TO - SPEC_FROM)) * W;
    const id = `sp${(this._specSeq = (this._specSeq || 0) + 1)}`;
    const stops = [];
    for (let nm = SPEC_FROM; nm <= SPEC_TO; nm += 5) {
      stops.push(`<stop offset="${((nm - SPEC_FROM) / (SPEC_TO - SPEC_FROM)).toFixed(4)}" stop-color="${waveColor(nm)}"/>`);
    }
    const pts = values.map((v, i) => [x(SPEC_FROM + i * SPEC_STEP), bottom - h * v]);
    const line = pts.map((p, i) => `${i ? "L" : "M"}${p[0].toFixed(1)} ${p[1].toFixed(1)}`).join(" ");
    const area = `M${pts[0][0].toFixed(1)} ${bottom} ${line.replace(/^M/, "L")} L${pts[pts.length - 1][0].toFixed(1)} ${bottom} Z`;
    let grid = "";
    for (let nm = SPEC_FROM; nm <= SPEC_TO; nm += SPEC_GRID) {
      grid += `<line class="grid" x1="${x(nm)}" y1="${top}" x2="${x(nm)}" y2="${bottom}"/>`;
      const anchor = nm === SPEC_FROM ? "start" : nm === SPEC_TO ? "end" : "middle";
      grid += `<text class="axis" x="${x(nm)}" y="${H - 3}" text-anchor="${anchor}">${nm}</text>`;
    }
    for (let i = 0; i <= 4; i++) {
      const y = bottom - (h * i) / 4;
      grid += `<line class="grid" x1="0" y1="${y}" x2="${W}" y2="${y}"/>`;
    }
    return `
      <svg class="spec" viewBox="0 0 ${W} ${H}" role="img" aria-label="Gerechnetes Spektrum">
        <defs>
          <linearGradient id="${id}c" x1="0" x2="${W}" y1="0" y2="0" gradientUnits="userSpaceOnUse">${stops.join("")}</linearGradient>
          <linearGradient id="${id}f" x1="0" x2="0" y1="${top}" y2="${bottom}" gradientUnits="userSpaceOnUse">
            <stop offset="0" stop-color="#fff" stop-opacity="0"/>
            <stop offset="0.45" stop-color="#fff" stop-opacity="0.30"/>
            <stop offset="1" stop-color="#fff" stop-opacity="0.28"/>
          </linearGradient>
          <mask id="${id}m" maskUnits="userSpaceOnUse" x="0" y="0" width="${W}" height="${H}">
            <rect x="0" y="${top}" width="${W}" height="${h}" fill="url(#${id}f)"/>
          </mask>
        </defs>
        ${grid}
        <path d="${area}" fill="url(#${id}c)" mask="url(#${id}m)"/>
        <path d="${line}" fill="none" stroke="url(#${id}c)" stroke-width="2.2" stroke-linejoin="round"/>
      </svg>`;
  }

  _sektionen(program) {
    const lamps = program.lamps || [];
    if (!lamps.length) return "";
    const spotTemp = (externalId) => {
      const s = (program.spots || []).find(
        (sp) => String(sp.external_id) === externalId
      );
      return s && s.temperature != null ? `${this._fmt(s.temperature)}°` : "–";
    };
    // "reachable": the lamp we talk to always is; for the others a reading counts.
    const reachable = (l) =>
      l.is_local ||
      (program.spots || []).some(
        (sp) =>
          String(sp.external_id).split(":")[0] === l.serial &&
          (sp.temperature != null || sp.online)
      );
    const blocks = lamps.map((l) => {
      const meta = [
        "#" + this._esc(l.serial),
        l.sw ? "SW " + this._esc(l.sw) : "",
        l.ip ? this._esc(l.ip) : "",
      ].filter(Boolean).join(" · ");
      const tiles = (l.sections || []).map((s) => {
        const can = s.spot_id != null && this._can("indicate_sections");
        const blinking = this._blinking === s.external_id;
        return `
        <${can ? "button" : "div"} class="tile${can ? " tile-btn" : ""}${blinking ? " blink" : ""}"
          ${can ? `data-action="indicate" data-spot="${s.spot_id}" data-ext="${this._esc(s.external_id)}" title="Diese Sektion an der Leuchte aufleuchten lassen"` : ""}>
          <span class="tile-l">${this._esc(s.label)}</span>
          <span class="tile-v">${spotTemp(s.external_id)}</span>
          ${s.group ? `<span class="tile-g">${this._esc(s.group)}</span>` : ""}
        </${can ? "button" : "div"}>`;
      }).join("");
      return `
        <div class="lamp">
          <div class="lamp-head">
            <span class="ldot ${reachable(l) ? "on" : "off"}"></span>
            <strong>${this._esc(l.role)}</strong> <span class="muted">${this._esc(l.type || "Straton Flex")}</span>
          </div>
          <div class="lamp-meta">${meta}</div>
          <div class="lampfig">${this._lampGraphic(l, program)}</div>
          <div class="tiles">${tiles}</div>
        </div>`;
    }).join("");
    return `
      <section class="card pad">
        <div class="lamps-head">
          <p class="label" style="margin:0">Lampen &amp; Sektionen</p>
          ${this._can("backup_file") ? `<button class="btn" data-action="backup">Programm sichern</button>` : ""}
        </div>
        <p class="muted" style="margin:0 0 14px">Sektion antippen — sie leuchtet an der Leuchte kurz auf.</p>
        <div class="lamps">${blocks}</div>
      </section>`;
  }

  // ----- program (curve editor) -----
  _programView(program) {
    const timeline = this._selectedTimeline() || program.timelines[0];
    if (!timeline) return `<div class="notice">Kein Programm.</div>`;
    this._ensureEdit(timeline);
    const tabs = program.timelines.map((t) =>
      `<button class="tab ${String(t.id) === String(timeline.id) ? "active" : ""}" data-action="tab" data-id="${this._esc(String(t.id))}">
        <span class="gdot" style="background:${this._esc(t.linecolor || "var(--muted)")}"></span>${this._esc(t.name || t.id)}</button>`).join("");
    const nodes = this._editNodes();
    const view = this._viewWindow(nodes);
    const lit = this._litRange(nodes);
    const running = this._playing || this._preview;
    const zoomBtn = (z, label) => `<button class="seg ${this._zoom === z ? "on" : ""}" data-action="zoom" data-z="${z}">${label}</button>`;
    const wt = (id, label) => `<button class="wtab ${this._wtab === id ? "on" : ""}" data-action="wtab" data-w="${id}">${label}</button>`;
    return `
      <div class="ws">
        <section class="card ws-curve">
          <div class="ws-head">
            <div class="tabs">${tabs}</div>
            <span class="maxpill">Max <b>${this._fmt(this._peakAll())} %</b></span>
          </div>
          <div class="ws-zoom">
            <div class="segs">${zoomBtn("light", "Lichtphase")}${zoomBtn("day", "24 h")}</div>
            <span class="muted">${this._esc(this._secToHHMM(view.start))}–${this._esc(this._secToHHMM(view.end))}</span>
          </div>
          <div class="curve">
            ${this._curve(timeline, nodes, view)}
            <div class="hud">${this._spectrumPanel()}</div>
            ${this._arrowPad()}
          </div>
          ${running ? this._timeBar() : ""}
          <div class="ws-bar">
            <button class="btn" data-action="undo" ${this._history.length ? "" : "disabled"}>↶ Rückgängig</button>
            <button class="btn ${this._playing ? "primary" : ""}" data-action="play">${this._playing ? "⏸ Anhalten" : "▶ Abspielen"}</button>
            ${this._can("live_preview") ? `<button class="btn ${this._preview ? "primary" : ""}" data-action="preview-toggle"
              title="Die Leuchte folgt den Änderungen, ohne zu speichern">◉ Live</button>` : ""}
            <button class="btn" data-action="addpoint">+ Punkt</button>
            <span class="spacer"></span>
            <span class="muted">${lit ? `Licht ${this._secToHHMM(lit.start)}–${this._secToHHMM(lit.end)} · ${this._fmtHours(lit.end - lit.start)}` : "kein Licht"}</span>
          </div>
        </section>
        <section class="card ws-tools">
          <div class="wtabs">${wt("punkt", "Punkt")}${wt("vorlagen", "Vorlagen")}${wt("anpassen", "Anpassen")}${wt("effekte", "Effekte")}${wt("mehr", "Mehr")}</div>
          <div class="ws-body">${this._workTab(program, timeline)}</div>
        </section>
      </div>`;
  }

  _workTab(program, timeline) {
    const colors = program.colors || [];
    if (this._tplPal === null) {
      const own = colors.find((c) => c.disabled === false);
      this._tplPal = ((own || colors[0] || {}).name) || null;
    }
    if (this._wtab === "vorlagen") {
      return `<p class="label" style="margin:0 0 8px">Formen</p>${this._toolVorlagen(colors)}
        ${this._can("presettings") ? `<p class="label" style="margin:16px 0 8px">Programmvorlagen der Leuchte</p>${this._toolProgramme(program)}` : ""}`;
    }
    if (this._wtab === "anpassen") {
      return `<p class="label" style="margin:0 0 8px">Max</p>${this._maxBlock(program)}
        <p class="label" style="margin:16px 0 8px">Zeit verschieben</p>${this._toolZeit()}
        <p class="label" style="margin:16px 0 8px">Ränder</p>${this._toolRaender()}`;
    }
    if (this._wtab === "effekte") return `<p class="label" style="margin:0 0 8px">Wolken</p>${this._toolWolken()}`;
    if (this._wtab === "mehr") return this._moreTab(program, timeline);
    // Punkt
    const gridOpts = Object.keys(GRIDS)
      .map((k) => `<option value="${k}" ${k === this._grid ? "selected" : ""}>${this._esc(GRIDS[k].label)}</option>`).join("");
    return `${this._pointEditor(this._selNode())}
      <div class="kv"><span class="sl">Raster</span><select name="grid" aria-label="Raster">${gridOpts}</select></div>
      ${this._selectionBar()}`;
  }

  /** Max = target peak of the included groups (see _setIntensity). */
  _maxBlock(program) {
    return `
      <div class="row-top"><span class="row-name">Höchster Wert</span>
        <span class="row-val">${this._fmt(this._peakAll())} %</span></div>
      <input class="fslider" type="range" min="0" max="100" step="1"
        value="${Math.round(this._peakAll())}" data-action="factor" aria-label="Max">
      <p class="muted" style="margin:6px 0">Wirkt auf</p>
      <div class="gsel-groups">
        ${(program.timelines || []).map((t) => {
          const id = String(t.id);
          const on = !this._hidden.has(id);
          return `<button class="gchip ${on ? "on" : ""}" data-action="toggle-group" data-tid="${this._esc(id)}">
            <span class="gdot" style="background:${this._esc(t.linecolor || "var(--muted)")}"></span>${this._esc(t.name || id)}</button>`;
        }).join("")}
      </div>
      <p class="hint">Skaliert die gewählten Gruppen gemeinsam; die Verhältnisse zwischen ihnen bleiben.
        Zurückziehen stellt die Ausgangswerte wieder her, auch aus 0 %.</p>`;
  }

  _moreTab(program, timeline) {
    const speed = (sec, label) => `<button class="seg ${this._playSpeed === sec ? "on" : ""}" data-action="speed" data-s="${sec}">${label}</button>`;
    const others = (program.timelines || []).filter((t) => String(t.id) !== String(timeline.id));
    const targets = others.map((t) => {
      const on = this._copyTargets.has(String(t.id));
      return `<button class="gchip ${on ? "on" : ""}" data-action="copy-target" data-tid="${this._esc(String(t.id))}">
        <span class="gdot" style="background:${this._esc(t.linecolor || "var(--muted)")}"></span>${this._esc(t.name || t.id)}</button>`;
    }).join("");
    return `
      <p class="label" style="margin:0 0 8px">Abspieltempo</p>
      <p class="muted" style="margin:0 0 8px">Ein ganzer Tag dauert beim Abspielen …</p>
      <div class="segs">${speed(10, "10 s")}${speed(60, "1 min")}${speed(240, "4 min")}</div>
      ${others.length ? `
        <p class="label" style="margin:16px 0 8px">Auf andere Gruppen übertragen</p>
        <p class="muted" style="margin:0 0 8px">Kopiert die Kurve von „${this._esc(timeline.name || "")}“ in die gewählten Gruppen.</p>
        <div class="gsel-groups">${targets}</div>
        <button class="btn full" data-action="copy-apply" ${this._copyTargets.size ? "" : "disabled"}>Übertragen</button>` : ""}
      ${this._appHint()}`;
  }

  /** Copy the shown group's curve into the chosen groups (one undo step). */
  _copyToGroups() {
    if (!this._edit || !this._copyTargets.size) return;
    const src = this._editNodes();
    const tids = [...this._copyTargets].filter((t) => this._edit.groups[t]);
    if (!tids.length) return;
    this._snapshotGroups(tids);
    for (const t of tids) this._edit.groups[t] = JSON.parse(JSON.stringify(src));
    this._copyTargets = new Set();
    this._dirty = true;
    this._render();
  }

  /** Time slider under the curve while playing or live. */
  _timeBar() {
    const t = this._cursor();
    return `<div class="timebar">
      <span class="tb-t">${this._esc(this._secToHHMM(t))}</span>
      <input class="pv-slider" type="range" min="0" max="86340" step="60" value="${t}" data-action="preview-time" aria-label="Zeitpunkt">
      <span class="muted">${this._preview ? "Leuchte folgt" : "nur Anzeige"}</span>
    </div>`;
  }

  /** Where the time cursor stands: playing / live time, else now. */
  _cursor() {
    if (this._playing || this._preview) {
      return this._previewTime == null ? this._nowSeconds() : this._previewTime;
    }
    return this._nowSeconds();
  }

  /** From the last dark point before the light to the first after it. */
  _litRange(nodes) {
    let first = -1, last = -1;
    nodes.forEach((n, i) => { if ((Number(n.value) || 0) > 0) { if (first < 0) first = i; last = i; } });
    if (first < 0) return null;
    const start = Number((nodes[first - 1] || nodes[first]).time) || 0;
    const end = Number((nodes[last + 1] || nodes[last]).time) || 86400;
    return { start, end };
  }

  _viewWindow(nodes) {
    const lit = this._zoom === "light" ? this._litRange(nodes) : null;
    if (!lit) return { start: 0, end: 86400 };
    const pad = 1800;
    return { start: Math.max(0, lit.start - pad), end: Math.min(86400, lit.end + pad) };
  }

  _fmtHours(sec) {
    const h = Math.floor(sec / 3600), m = Math.round((sec % 3600) / 60);
    return m ? `${h} h ${m} min` : `${h} h`;
  }

  // ---- Abspielen: moves only the cursor on screen; Live sends it on ----
  _togglePlay() {
    if (this._playing) { this._stopPlay(); this._render(); return; }
    this._playing = true;
    if (this._previewTime == null) this._previewTime = this._nowSeconds();
    let last = performance.now(), sent = 0;
    this._playTimer = setInterval(() => {
      const now = performance.now();
      const dt = (now - last) / 1000; last = now;
      const view = this._viewWindow(this._editNodes());
      let t = (this._previewTime || 0) + (86400 * dt) / (this._playSpeed || 60);
      if (t >= view.end || t < view.start) t = view.start;
      this._previewTime = Math.round(t);
      // Live: the lamp gets the time, but at most every half second.
      if (this._preview && now - sent > 500) { sent = now; this._setPreviewTime(this._previewTime); }
      this._updateCursor();
    }, 100);
    this._render();
  }
  _stopPlay() {
    this._playing = false;
    if (this._playTimer) clearInterval(this._playTimer);
    this._playTimer = null;
  }
  /** Move cursor, slider and HUD without re-rendering the whole page. */
  _updateCursor() {
    const r = this.shadowRoot, m = this._xmap;
    if (!m) return;
    const t = this._cursor();
    const x = m.pl + ((Math.max(m.start, Math.min(m.end, t)) - m.start) / (m.end - m.start)) * m.iw;
    const line = r.querySelector(".now");
    if (line) {
      line.setAttribute("x1", x); line.setAttribute("x2", x);
      line.style.display = t >= m.start && t <= m.end ? "" : "none";
    }
    const tb = r.querySelector(".tb-t"); if (tb) tb.textContent = this._secToHHMM(t);
    const sl = r.querySelector('.timebar [data-action="preview-time"]'); if (sl && document.activeElement !== this) sl.value = t;
    const hud = r.querySelector(".hud"); if (hud && !this._selNode()) hud.innerHTML = this._spectrumPanel();
  }

  /** Footer of the selection mode (§7) — multi-select must not depend on a mouse. */
  _selectionBar() {
    const n = this._selection.size;
    if (!this._multi) {
      return `<div class="selbar">
        <button class="btn" data-action="multi-on">Mehrere wählen</button>
        <span class="muted">Punkt antippen zum Bearbeiten.</span>
      </div>`;
    }
    return `<div class="selbar on">
      <button class="btn primary" data-action="multi-off">Fertig</button>
      <button class="btn" data-action="sel-all">Alle</button>
      <span class="selcount">${n} ${n === 1 ? "Punkt" : "Punkte"}</span>
      <span class="spacer"></span>
      <span class="stepper-row"><span class="sl">Zeit</span>
        <button class="sbtn" data-action="nudge" data-field="time" data-d="-1">−</button>
        <button class="sbtn" data-action="nudge" data-field="time" data-d="1">+</button></span>
      <span class="stepper-row"><span class="sl">%</span>
        <button class="sbtn" data-action="nudge" data-field="value" data-d="-1">−</button>
        <button class="sbtn" data-action="nudge" data-field="value" data-d="1">+</button></span>
      <button class="btn danger" data-action="del-selected" ${n ? "" : "disabled"}>🗑 ${n} löschen</button>
      <button class="btn" data-action="sel-clear">Auswahl aufheben</button>
    </div>`;
  }

  /**
   * Floating pad over the curve, only while several points are picked (§9).
   * The touch counterpart to precise dragging: a finger does not hit 5 %,
   * four arrows do.
   */
  _arrowPad() {
    if (!this._multi || !this._selection.size) return "";
    const n = this._selection.size;
    return `
      <div class="arrowpad">
        <button class="pbtn up" data-action="nudge" data-field="value" data-d="1" aria-label="Höher">▲</button>
        <div class="arrowpad-mid">
          <button class="pbtn" data-action="nudge" data-field="time" data-d="-1" aria-label="Früher">◀</button>
          <span class="arrowpad-n">${n} ${n === 1 ? "Punkt" : "Punkte"}</span>
          <button class="pbtn" data-action="nudge" data-field="time" data-d="1" aria-label="Später">▶</button>
        </div>
        <button class="pbtn down" data-action="nudge" data-field="value" data-d="-1" aria-label="Tiefer">▼</button>
      </div>`;
  }

  _pointEditor(sel) {
    if (!sel) {
      return `<p class="muted" style="margin:0 0 12px">Punkt in der Kurve antippen. Werte lassen sich schieben oder eintippen.</p>`;
    }
    const isEnd = sel.type === "first" || sel.type === "last";
    const palColor = (sel.color && sel.color.bgColor) || "var(--acc)";
    const curId = sel.color && sel.color.id;
    const colors = this._allColors();
    const options = colors.length
      ? colors.map((c) => `<option value="${this._esc(String(c.id))}" ${String(c.id) === String(curId) ? "selected" : ""}>${this._esc(c.name)}${c.disabled === false ? " · eigen" : ""}</option>`).join("")
      : `<option selected>${this._esc((sel.color && sel.color.name) || "–")}</option>`;
    const field = (name, label, value, kind, locked) => `
      <div class="stepper-row"><span class="sl">${label}</span>
        <button class="sbtn" data-action="adj" data-field="${kind}" data-d="-1" ${locked ? "disabled" : ""}>−</button>
        <input class="num" name="${name}" value="${this._esc(value)}" ${locked ? "disabled" : ""}
          inputmode="${kind === "time" ? "text" : "decimal"}" aria-label="${label}">
        <button class="sbtn" data-action="adj" data-field="${kind}" data-d="1" ${locked ? "disabled" : ""}>+</button></div>`;
    return `
      <div class="pt-edit">
        <p class="label" style="margin:0 0 8px">Punkt ${this._sel + 1}${isEnd ? " · Tagesrand, Zeit fest" : ""}</p>
        ${field("ptime", "Zeit", this._secToHHMM(sel.time), "time", isEnd)}
        ${field("pval", "%", this._fmt(sel.value), "value", false)}
        <div class="pt-pal">
          <span class="pt-pal-l">Palette</span>
          <span class="dot" style="background:${this._esc(palColor)}"></span>
          <select name="palette" aria-label="Palette" ${colors.length ? "" : "disabled"}>${options}</select>
        </div>
        <div class="btn-row">
          <button class="btn" data-action="addpoint-before" ${sel.type === "first" ? "disabled" : ""}>+ davor</button>
          <button class="btn" data-action="addpoint" ${sel.type === "last" ? "disabled" : ""}>+ danach</button>
          <button class="btn danger" data-action="delpoint" ${isEnd ? "disabled" : ""}>🗑 Löschen</button>
        </div>
      </div>`;
  }

  /** Typed values: "HH:MM" for time, number for %. Out-of-range is refused. */
  _typed(field, raw) {
    const nodes = this._editNodes();
    const n = this._selNode();
    if (!n) return;
    if (field === "ptime") {
      if (n.type === "first" || n.type === "last") return;
      const m = String(raw).trim().match(/^(\d{1,2})(?::|\.|h)?(\d{2})?$/);
      if (!m) { this._error = "Zeit bitte als HH:MM eingeben."; this._render(); return; }
      const t = Number(m[1]) * 3600 + Number(m[2] || 0) * 60;
      const prev = nodes[this._sel - 1], next = nodes[this._sel + 1];
      const min = prev ? (Number(prev.time) || 0) + 60 : 0;
      const max = next ? (Number(next.time) || 86400) - 60 : 86400;
      if (t < min || t > max) {
        this._error = `Zeit muss zwischen ${this._secToHHMM(min)} und ${this._secToHHMM(max)} liegen.`;
        this._render(); return;
      }
      this._snapshot();
      n.time = t; n.time_label = this._secToHHMM(t);
    } else {
      const v = Number(String(raw).replace(",", ".").replace("%", "").trim());
      if (!Number.isFinite(v) || v < 0 || v > 100) { this._error = "Wert bitte zwischen 0 und 100 %."; this._render(); return; }
      this._snapshot();
      n.value = Math.round(v * 10) / 10;
    }
    this._error = "";
    this._dirty = true;
    this._pushPreview();
    this._render();
  }

  _curve(timeline, nodes, view) {
    const W = 920, H = 320, pl = 44, pt = 18, pr = 16, pb = 30;
    const iw = W - pl - pr, ih = H - pt - pb;
    const v0 = view ? view.start : 0, v1 = view ? view.end : 86400;
    this._xmap = { pl, iw, start: v0, end: v1 };
    const line = timeline.linecolor || "var(--acc)";
    const X = (s) => pl + (((Number(s) || 0) - v0) / (v1 - v0)) * iw;
    const Y = (v) => pt + (1 - Math.max(0, Math.min(100, Number(v) || 0)) / 100) * ih;
    const pts = nodes.map((n) => ({ x: X(n.time), y: Y(n.value), n }));
    const path = pts.map((p, i) => `${i ? "L" : "M"} ${p.x.toFixed(1)} ${p.y.toFixed(1)}`).join(" ");
    const area = pts.length ? `${path} L ${pts[pts.length - 1].x.toFixed(1)} ${pt + ih} L ${pts[0].x.toFixed(1)} ${pt + ih} Z` : "";
    const cur = this._cursor();
    const nowX = X(Math.max(v0, Math.min(v1, cur)));
    const nowVisible = cur >= v0 && cur <= v1;
    const grid = [0, 25, 50, 75, 100].map((t) => { const y = Y(t); return `<line class="grid" x1="${pl}" y1="${y}" x2="${W - pr}" y2="${y}"/><text class="axis" x="8" y="${y + 4}">${t}</text>`; }).join("");
    const spanH = (v1 - v0) / 3600;
    const stepH = spanH > 16 ? 3 : spanH > 8 ? 2 : 1;
    const ticks = [];
    for (let h = Math.ceil(v0 / 3600 / stepH) * stepH; h * 3600 <= v1; h += stepH) ticks.push(h);
    const xax = ticks.map((h) => `<text class="axis" text-anchor="middle" x="${X(h * 3600)}" y="${H - 10}">${String(h).padStart(2, "0")}</text>`).join("");
    const dots = pts.map((p, i) => {
      if (p.x < pl - 1 || p.x > W - pr + 1) return "";
      const c = (p.n.color && p.n.color.bgColor) || line;
      const picked = this._selection.has(i);
      const anchor = i === this._sel;
      const rings =
        (picked ? `<circle class="ring" cx="${p.x.toFixed(1)}" cy="${p.y.toFixed(1)}" r="9"/>` : "") +
        (anchor ? `<circle class="ring anchor" cx="${p.x.toFixed(1)}" cy="${p.y.toFixed(1)}" r="12.5"/>` : "");
      return `${rings}<circle class="node ${anchor ? "sel" : ""}" data-action="node" data-i="${i}" cx="${p.x.toFixed(1)}" cy="${p.y.toFixed(1)}" r="${anchor ? 7 : 5.5}" fill="${this._esc(c)}"/>`;
    }).join("");
    return `
      <svg viewBox="0 0 ${W} ${H}" role="img" aria-label="Tageskurve">
        <defs><clipPath id="plot"><rect x="${pl}" y="0" width="${iw}" height="${H}"/></clipPath></defs>
        ${grid}${xax}
        <g clip-path="url(#plot)">
          ${area ? `<path class="area" style="fill:${this._esc(line)}" d="${area}"/>` : ""}
          ${path ? `<path class="cline" style="stroke:${this._esc(line)}" d="${path}"/>` : ""}
        </g>
        <line class="now" x1="${nowX}" y1="${pt}" x2="${nowX}" y2="${pt + ih}" style="${nowVisible ? "" : "display:none"}"/>
        ${dots}
      </svg>`;
  }

  /**
   * Spectrum with real numbers (§6). Two states, told apart by the header:
   * a selected point shows *its* spectrum, otherwise the live output.
   *
   * No channel values come over the socket — only temperatures and intensity
   * changes. So the output is computed here: palette value × interpolated
   * level ÷ 100. That works without a lamp, too.
   */
  _spectrumPanel() {
    const nodes = this._editNodes();
    const sel = this._selNode();
    const at = sel ? Number(sel.time) || 0 : this._cursor();
    const level = sel ? Number(sel.value) || 0 : this._interpValue(nodes, at);
    const color = sel ? sel.color : this._colorAt(nodes, at);
    if (!color) return `<div class="muted">Kein Spektrum.</div>`;
    const values = (color.values || []).slice().sort((a, b) => (a.sort || 0) - (b.sort || 0));
    if (!values.length) return `<div class="muted">Keine Kanalwerte.</div>`;

    const bars = values.map((v) => {
      const out = Math.round(((Number(v.value) || 0) * level) / 100);
      const pct = Math.max(0, Math.min(100, out / 2.55));
      const col = CHANNEL_COLORS[v.name] || "var(--acc)";
      return `<div class="ch">
          <span class="ch-v">${out}</span>
          <span class="ch-bar"><span class="ch-fill" style="height:${pct}%;background:${col}"></span></span>
          <span class="ch-n">${this._esc(channelLabel(v.name))}</span>
        </div>`;
    }).join("");
    const head = sel
      ? `<span class="sp-state">PUNKT · ${this._esc(this._secToHHMM(at))}</span>`
      : `<span class="sp-state live"><i></i>JETZT · ${this._esc(this._secToHHMM(at))}</span>`;
    return `
      <div class="sp-head">${head}
        <span class="sp-pal"><span class="dot" style="background:${this._esc(color.bgColor || "var(--acc)")}"></span>
          ${this._esc(color.name || "Spektrum")} · ${this._fmt(level)} %</span></div>
      <div class="channels" style="--chan-count:${values.length}">${bars}</div>`;
  }

  // ----- tools (templates) -----
  /**
   * The lamp's own program templates. Loading only fills the editor — the lamp
   * computes the curve but stores nothing; saving goes through the normal,
   * checked path.
   */
  _toolProgramme(program) {
    if (this._presets === undefined) {
      this._presets = null;
      this._hass.connection
        .sendMessagePromise({ type: "ati_straton/presettings/list", entry_id: this._entryId })
        .then((r) => { this._presets = r.presettings || []; this._render(); })
        .catch((e) => { this._presets = []; this._error = (e && e.message) || "Vorlagen nicht lesbar."; this._render(); });
    }
    if (this._presets === null) return `<p class="muted">Vorlagen werden gelesen…</p>`;
    if (!this._presets.length) return `<p class="muted">Die Leuchte meldet keine Programmvorlagen.</p>`;
    const sel = this._presets.find((p) => p.id === this._pselId) || null;
    const list = this._presets.map((p) => `
      <button class="prow ${sel && sel.id === p.id ? "on" : ""}" data-action="psel" data-id="${p.id}">
        <b>${this._esc(p.title)}</b>
        <span>${this._esc([p.group, p.description].filter(Boolean).join(" · "))}</span>
        <small>${this._secToHHMM(p.start)}–${this._secToHHMM(p.end)}</small>
      </button>`).join("");
    if (!sel) return `<p class="muted" style="margin:0 0 10px">Vorlage wählen — sie ersetzt die Kurven der gewählten Gruppen im Editor. Gespeichert wird erst mit „Speichern“.</p><div class="plist">${list}</div>`;
    const ps = this._pset;
    const bands = (sel.intensities || []).map((b) => `
      <button class="btn ${ps.intensity === b.preferred ? "primary" : ""}" data-action="pband" data-v="${b.preferred}" title="${this._esc(b.description || "")}">
        ${this._esc(b.title || "")} · ${b.preferred} %</button>`).join("");
    const step = (field, label, value) => `
      <div class="stepper-row"><span class="sl">${label}</span>
        <button class="sbtn" data-action="pstep" data-field="${field}" data-d="-1">−</button>
        <span class="sval">${value}</span>
        <button class="sbtn" data-action="pstep" data-field="${field}" data-d="1">+</button></div>`;
    const groups = (program.timelines || []).map((t) => {
      const on = ps.groups.has(String(t.id));
      return `<button class="gchip ${on ? "on" : ""}" data-action="pgroup" data-tid="${this._esc(String(t.id))}">
        <span class="gdot" style="background:${this._esc(t.linecolor || "var(--muted)")}"></span>${this._esc(t.name || t.id)}</button>`;
    }).join("");
    return `
      <div class="plist">${list}</div>
      <div class="pform">
        ${bands ? `<p class="muted" style="margin:10px 0 6px">Lichtgewöhnung der Korallen</p><div class="btn-row">${bands}</div>` : ""}
        <div class="tpl-inputs" style="margin-top:10px">
          ${step("intensity", "Intensität", ps.intensity + " %")}
          ${step("start", "Start", this._secToHHMM(ps.start))}
          ${step("end", "Ende", this._secToHHMM(ps.end))}
        </div>
        <p class="muted" style="margin:6px 0">Für Gruppen</p>
        <div class="gsel-groups">${groups}</div>
        <button class="btn primary full" data-action="pload" ${ps.groups.size && !this._ploading ? "" : "disabled"}>
          ${this._ploading ? "Wird berechnet…" : "In den Editor laden"}</button>
      </div>`;
  }

  _selectPreset(id) {
    const p = (this._presets || []).find((x) => x.id === id);
    if (!p) return;
    this._pselId = id;
    const peak = Math.round(this._peakAll()) || 60;
    this._pset = {
      intensity: p.default_intensity != null ? Number(p.default_intensity) : peak,
      start: Number(p.start) || 0,
      end: Number(p.end) || 86400,
      groups: new Set(this._edit ? [this._edit.tid] : []),
    };
  }

  _loadPreset() {
    const ps = this._pset;
    if (!ps || !ps.groups.size || this._ploading) return;
    this._ploading = true;
    this._render();
    this._hass.connection
      .sendMessagePromise({
        type: "ati_straton/presettings/load",
        entry_id: this._entryId,
        presetting_id: this._pselId,
        intensity: ps.intensity,
        start: ps.start,
        end: ps.end,
        groups: [...ps.groups].map(Number),
      })
      .then((r) => {
        this._ploading = false;
        const got = (r.groups || []).filter((g) => this._edit && this._edit.groups[String(g.id)]);
        if (!got.length) { this._error = "Die Leuchte hat keine Kurve zurückgegeben."; this._render(); return; }
        this._snapshotGroups(got.map((g) => String(g.id)));
        for (const g of got) {
          // _finalize sorts and sets type/index, so the day edges stay locked.
          this._edit.groups[String(g.id)] = this._finalize((g.nodes || []).slice());
        }
        const known = new Set((this._newColors || []).map((c) => c._id));
        this._newColors = [...(this._newColors || []), ...(r.new_colors || []).filter((c) => !known.has(c._id))];
        this._newColorsView = [...(this._newColorsView || []), ...(r.new_colors_view || []).filter((c) => !known.has(c.id))];
        this._sel = -1;
        this._selection = new Set();
        this._dirty = true;
        this._error = "";
        this._pushPreview();
        this._render();
      })
      .catch((e) => { this._ploading = false; this._error = (e && e.message) || "Vorlage konnte nicht geladen werden."; this._render(); });
  }

  _toolWolken() {
    const step = (field, label, value) => `
      <div class="stepper-row"><span class="sl">${label}</span>
        <button class="sbtn" data-action="toolstep" data-field="${field}" data-d="-1">−</button>
        <span class="sval">${value}</span>
        <button class="sbtn" data-action="toolstep" data-field="${field}" data-d="1">+</button></div>`;
    return `
      <p class="muted" style="margin:0 0 12px">Zickzack-Wolken ins Fenster <b>10–16 Uhr</b> backen. Die Baseline wird abwechselnd um „Tiefe" abgesenkt.</p>
      <div class="tpl-inputs">${step("depth", "Tiefe", "−" + this._cloudDepth + " %")}${step("density", "Dichte", this._cloudDensity + " / h")}</div>
      <button class="btn full" data-action="cloudapply">Wolken einfügen (10–16 Uhr)</button>`;
  }
  _toolRaender() {
    const step = `
      <div class="stepper-row"><span class="sl">Dauer</span>
        <button class="sbtn" data-action="toolstep" data-field="rampdur" data-d="-1">−</button>
        <span class="sval">${this._rampDur} Min</span>
        <button class="sbtn" data-action="toolstep" data-field="rampdur" data-d="1">+</button></div>`;
    return `
      <p class="muted" style="margin:0 0 12px">Sonnenauf-/-untergänge weichzeichnen: an jeder 0↔Wert-Kante werden sanfte Zwischenpunkte (Smoothstep) eingefügt.</p>
      <div class="tpl-inputs">${step}</div>
      <button class="btn full" data-action="rampapply">Enden weichzeichnen</button>`;
  }
  _toolZeit() {
    return `
      <p class="muted" style="margin:0 0 12px">Ganze Kurve zeitlich verschieben — die Endpunkte (0 / 24 Uhr) bleiben.</p>
      <div class="btn-row">
        <button class="btn" data-action="shift" data-d="-1">‹ 1 h</button>
        <button class="btn" data-action="shift" data-d="-0.25">‹ 15 min</button>
        <button class="btn" data-action="shift" data-d="0.25">15 min ›</button>
        <button class="btn" data-action="shift" data-d="1">1 h ›</button>
      </div>`;
  }
  _adjustTool(field, d) {
    if (field === "depth") this._cloudDepth = Math.max(5, Math.min(40, this._cloudDepth + d * 5));
    else if (field === "density") this._cloudDensity = Math.max(1, Math.min(4, this._cloudDensity + d));
    else if (field === "rampdur") this._rampDur = Math.max(10, Math.min(90, this._rampDur + d * 5));
    this._render();
  }
  _applyClouds() {
    if (!this._edit) return;
    const nodes = this._editNodes();
    if (nodes.length < 2) return;
    this._snapshot();
    const w0 = 10 * 3600, w1 = 16 * 3600;
    const depth = this._cloudDepth, perH = this._cloudDensity, stepSec = 3600 / perH;
    const inside = [];
    let k = 0;
    for (let t = w0; t <= w1 + 1; t += stepSec) {
      const base = this._interpValue(nodes, t);
      const dip = k % 2 === 1 ? depth : 0;
      inside.push({
        type: "node", index: 0, time: Math.round(t), time_label: this._secToHHMM(t),
        value: Math.max(0, Math.round((base - dip) * 4) / 4),
        color: this._cloneColor(this._colorAt(nodes, t)),
      });
      k++;
    }
    const out = nodes.filter((n) => n.time < w0 - 1 || n.time > w1 + 1).concat(inside);
    this._finalize(out);
    this._edit.nodes = out;
    this._sel = -1; this._dirty = true; this._render();
  }
  _applyRamp() {
    if (!this._edit) return;
    const nodes = this._editNodes();
    this._snapshot();
    const durSec = this._rampDur * 60, N = 3, out = [];
    for (let i = 0; i < nodes.length; i++) {
      out.push(nodes[i]);
      const a = nodes[i], b = nodes[i + 1];
      if (!b) continue;
      const rising = a.value === 0 && b.value > 0;
      const falling = a.value > 0 && b.value === 0;
      if (!rising && !falling) continue;
      const span = Math.min(durSec, b.time - a.time);
      for (let s = 1; s <= N; s++) {
        const f = s / (N + 1), ss = f * f * (3 - 2 * f);
        const tt = rising ? b.time - span + f * span : a.time + f * span;
        const ease = rising ? ss : 1 - ss;
        const vv = rising ? ease * b.value : ease * a.value;
        out.push({
          type: "node", index: 0, time: Math.round(tt), time_label: this._secToHHMM(Math.round(tt)),
          value: Math.round(vv * 4) / 4, color: this._cloneColor(rising ? b.color : a.color),
        });
      }
    }
    this._finalize(out);
    this._edit.nodes = out;
    this._sel = -1; this._dirty = true; this._render();
  }
  _shiftCurve(dh) {
    if (!this._edit) return;
    const nodes = this._editNodes();
    if (nodes.length < 3) return;
    this._snapshot();
    let d = dh * 3600;
    const i0 = 1, i1 = nodes.length - 2;
    if (nodes[i0].time + d < 360) d = 360 - nodes[i0].time;
    if (nodes[i1].time + d > 86040) d = 86040 - nodes[i1].time;
    if (Math.abs(d) < 1) return;
    for (let i = i0; i <= i1; i++) {
      nodes[i].time = Math.round(nodes[i].time + d);
      nodes[i].time_label = this._secToHHMM(nodes[i].time);
    }
    this._finalize(nodes);
    this._dirty = true; this._render();
  }
  _interpValue(nodes, t) {
    if (!nodes.length) return 0;
    if (t <= nodes[0].time) return Number(nodes[0].value) || 0;
    for (let i = 1; i < nodes.length; i++) {
      if (t <= nodes[i].time) {
        const a = nodes[i - 1], b = nodes[i], span = (b.time - a.time) || 1;
        return (Number(a.value) || 0) + ((Number(b.value) || 0) - (Number(a.value) || 0)) * ((t - a.time) / span);
      }
    }
    return Number(nodes[nodes.length - 1].value) || 0;
  }
  _colorAt(nodes, t) {
    let c = nodes[0] && nodes[0].color;
    for (const n of nodes) if ((n.time || 0) <= t) c = n.color;
    return c;
  }
  _cloneColor(c) {
    return c
      ? { id: c.id, name: c.name, bgColor: c.bgColor, values: (c.values || []).slice() }
      : { id: null, name: "–", bgColor: "var(--acc)", values: [] };
  }
  _finalize(nodes) {
    nodes.sort((a, b) => a.time - b.time);
    nodes.forEach((n, i) => {
      n.type = i === 0 ? "first" : i === nodes.length - 1 ? "last" : "node";
      n.index = i;
    });
    return nodes;
  }

  _toolVorlagen(colors) {
    const dur = Math.min(this._tplDur, 24 - this._tplStart);
    const step = (field, label, value) => `
      <div class="stepper-row"><span class="sl">${label}</span>
        <button class="sbtn" data-action="tpl" data-field="${field}" data-d="-1">−</button>
        <span class="sval">${value}</span>
        <button class="sbtn" data-action="tpl" data-field="${field}" data-d="1">+</button></div>`;
    const options = colors.length
      ? colors.map((c) => `<option value="${this._esc(c.name)}" ${c.name === this._tplPal ? "selected" : ""}>${this._esc(c.name)}${c.disabled === false ? " · eigen" : ""}</option>`).join("")
      : `<option>—</option>`;
    const list = TPL_META.map((m) => `
      <button class="tpl-row" data-action="tplapply" data-key="${m[0]}">
        <span class="tpl-mini">${this._miniCurve(TPL[m[0]])}</span>
        <span class="tpl-txt"><b>${this._esc(m[1])}</b><span>${this._esc(m[2])}</span></span></button>`).join("");
    return `
      <p class="muted" style="margin:0 0 12px">Startzeit &amp; Dauer wählen, dann Form antippen — sie wird ins Fenster <b>Start … Start+Dauer</b> gelegt. „Verwerfen" macht rückgängig.</p>
      <div class="tpl-inputs">${step("start", "Start", this._esc(this._hoursToHHMM(this._tplStart)))}${step("dur", "Dauer", this._esc(this._fmtDur(dur)))}</div>
      <div class="tpl-pal"><span class="pt-pal-l">Palette</span><select name="tplpal" ${colors.length ? "" : "disabled"}>${options}</select></div>
      <div class="tpl-list">${list}</div>`;
  }

  _applyTpl(key) {
    const program = this._program();
    const shape = TPL[key];
    if (!this._edit || !program || !shape) return;
    this._snapshot();
    const start = this._tplStart;
    const dur = Math.min(this._tplDur, 24 - start);
    const colors = program.colors || [];
    const pal = colors.find((c) => c.name === this._tplPal) ||
      colors[0] || { id: null, name: this._tplPal, bgColor: "#888888", values: [] };
    const mk = (h, v) => {
      const t = Math.max(0, Math.min(86400, Math.round(h * 3600)));
      return {
        type: "node", index: 0, time: t, time_label: this._secToHHMM(t),
        value: Math.max(0, Math.min(100, v)),
        color: { id: pal.id, name: pal.name, bgColor: pal.bgColor, values: (pal.values || []).slice() },
      };
    };
    const nodes = [];
    if (start > 0.02) nodes.push(mk(0, 0));
    shape.forEach((a) => nodes.push(mk(start + a[0] * dur, a[1])));
    if (start + dur < 23.98) nodes.push(mk(24, 0));
    this._finalize(nodes);
    this._edit.nodes = nodes;
    this._sel = Math.min(1, nodes.length - 1);
    this._dirty = true;
    this._render();
  }
  _adjustTpl(field, d) {
    if (field === "start") this._tplStart = Math.max(0, Math.min(22, Math.round((this._tplStart + d * 0.25) * 100) / 100));
    else this._tplDur = Math.max(3, Math.min(16, this._tplDur + d * 0.5));
    this._render();
  }
  _miniCurve(shape) {
    const w = 72, h = 34, pl = 2, pr = 2, pt = 3, pb = 3, iw = w - pl - pr, ih = h - pt - pb;
    let d = "";
    shape.forEach((a, i) => { const x = pl + a[0] * iw, y = pt + (1 - a[1] / 100) * ih; d += (i ? "L" : "M") + x.toFixed(1) + " " + y.toFixed(1) + " "; });
    const area = `${d}L ${pl + iw} ${pt + ih} L ${pl} ${pt + ih} Z`;
    return `<svg viewBox="0 0 ${w} ${h}" width="${w}" height="${h}"><path d="${area}" fill="var(--acc)" opacity=".15"/><path d="${d}" fill="none" stroke="var(--acc)" stroke-width="2" stroke-linejoin="round" stroke-linecap="round"/></svg>`;
  }
  _hoursToHHMM(h) { return this._secToHHMM(Math.round(h * 3600)); }
  _fmtDur(h) { return (h % 1 === 0 ? String(h) : h.toFixed(1)) + " h"; }

  _saveBar() {
    const canWrite = !!(this._program() && this._program().write_enabled);
    const saving = this._saving;
    const saveBtn = canWrite
      ? `<button class="btn primary" data-action="save" ${saving ? "disabled" : ""}>${saving ? "Speichert…" : "Speichern"}</button>`
      : `<button class="btn primary" disabled title="Schreibzugriff in den Integrations-Optionen aktivieren">Speichern</button>`;
    const sub = canWrite
      ? "Wird dauerhaft in die Leuchte geschrieben"
      : "Nur lokal — Schreibzugriff in den Optionen aktivieren";
    return `
      <div class="savebar"><div class="sb-inner">
        <div class="sb-t">Ungespeicherte Änderungen<span>${sub}</span></div>
        <button class="btn" data-action="discard" ${saving ? "disabled" : ""}>Verwerfen</button>
        ${saveBtn}
      </div></div>`;
  }

  /** Every group travels along — the intensity slider scales them together. */
  _allGroupsPayload() {
    const out = [];
    for (const tid of Object.keys((this._edit && this._edit.groups) || {})) {
      out.push({
        timeline_id: Number(tid),
        nodes: this._edit.groups[tid].map((n) => ({
          time: Math.round(Number(n.time) || 0),
          value: Number(n.value) || 0,
          color_id: n.color && n.color.id,
        })),
      });
    }
    return out;
  }

  _saveMessage(confirmWarnings) {
    return {
      type: "ati_straton/program/save",
      entry_id: this._entryId,
      groups: this._allGroupsPayload(),
      new_colors: this._newColors || [],
      confirm_warnings: confirmWarnings,
    };
  }

  /**
   * Save writes directly. The backend rejects anything the lamp would refuse
   * or that would store broken data (shown as an error); mere warnings hold
   * the write once and open "Vor dem Senden lesen".
   */
  _save(confirmWarnings = false) {
    const program = this._program();
    if (!program || !program.write_enabled || !this._edit || !this._dirty || this._saving) return;
    this._saving = true;
    this._render();
    this._hass.connection
      .sendMessagePromise(this._saveMessage(confirmWarnings))
      .then((res) => {
        this._saving = false;
        if (res && res.needs_confirmation) {
          this._plan = res;
          this._error = "";
          this._render();
          return;
        }
        this._plan = null;
        this._dirty = false;
        this._edit = null;
        this._sel = -1;
        this._selection = new Set();
        this._history = [];
        this._intBase = null;
        this._hidden = new Set();
        this._newColors = [];
        this._newColorsView = [];
        this._error = "";
        this._load();
      })
      .catch((err) => {
        this._saving = false;
        this._plan = null;
        this._error = (err && err.message) || "Speichern fehlgeschlagen.";
        this._render();
      });
  }

  /** The warnings were read — send anyway. */
  _confirmSave() {
    if (!this._edit || this._saving) return;
    this._save(true);
  }

  /** Only shown when the backend held the write because of warnings. */
  _planDialog() {
    const p = this._plan;
    if (!p) return "";
    const changes = p.changes || [];
    const warnings = p.warnings || [];
    const list = changes.length
      ? `<ul class="plan-list">${changes.map((c) => `<li>${this._esc(c)}</li>`).join("")}</ul>`
      : "";
    return `
      <div class="plan-back" data-action="plan-cancel"></div>
      <div class="plan">
        <div class="plan-head">
          <strong>Vor dem Senden lesen</strong>
          <span class="muted">${this._esc(p.group || "–")} · ${p.node_count} Stützstellen · ${Math.round((p.body_size || 0) / 1024)} kB</span>
        </div>
        <div class="plan-warn">${warnings.map((w) => this._esc(w)).join("<br>")}</div>
        ${list}
        <div class="plan-btns">
          <button class="btn" data-action="plan-cancel">Abbrechen</button>
          <button class="btn primary" data-action="plan-confirm" ${this._saving ? "disabled" : ""}>
            ${this._saving ? "Speichert…" : "Trotzdem senden"}
          </button>
        </div>
      </div>`;
  }

  // ---------- helpers ----------
  _nowSeconds() { const d = new Date(); return d.getHours() * 3600 + d.getMinutes() * 60 + d.getSeconds(); }
  _secToHHMM(sec) {
    let s = Math.max(0, Math.min(86400, Math.round(Number(sec) || 0)));
    if (s === 86400) return "24:00";
    return `${String(Math.floor(s / 3600)).padStart(2, "0")}:${String(Math.floor((s % 3600) / 60)).padStart(2, "0")}`;
  }
  _fmt(v) { const n = Number(v); if (!Number.isFinite(n)) return "–"; return Number.isInteger(n) ? String(n) : n.toFixed(1); }
  _hhmm(iso) { if (!iso) return "–"; const p = String(iso).split(":"); return p.length >= 2 ? `${p[0]}:${p[1]}` : String(iso); }
  _updateMenuButton() { const b = this.shadowRoot.querySelector(".menu"); if (b) b.style.display = this._narrow ? "grid" : "none"; }
  _esc(v) { return String(v ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;"); }

  _css() {
    return `
      :host {
        --bg: var(--primary-background-color, #eef3f7);
        --card: var(--ha-card-background, var(--card-background-color, #ffffff));
        --border: var(--divider-color, rgba(127,127,127,.22));
        --text: var(--primary-text-color, #0c1c28);
        --muted: var(--secondary-text-color, #5a7183);
        --acc: var(--primary-color, #0e9fb5);
        --card2: color-mix(in srgb, var(--text) 6%, var(--card));
        --acc-soft: color-mix(in srgb, var(--acc) 14%, transparent);
        --good: var(--success-color, #2e9e4f);
        --warn: var(--warning-color, #c9761a);
        --crit: var(--error-color, #d64545);
        display: block; min-height: 100vh; background: var(--bg); color: var(--text);
        font-family: var(--paper-font-body1_-_font-family, system-ui, sans-serif);
      }
      * { box-sizing: border-box; }
      .wrap { width: min(1440px, calc(100vw - 24px)); margin: 0 auto; padding: 20px 0 120px; display: flex; flex-direction: column; gap: 14px; }
      .menu { position: fixed; top: 8px; left: 8px; z-index: 3; width: 44px; height: 44px; display: none; place-items: center; border: 0; background: transparent; color: var(--text); cursor: pointer; }
      .menu-icon, .menu-icon::before, .menu-icon::after { display: block; width: 20px; height: 2px; border-radius: 9px; background: currentColor; position: relative; }
      .menu-icon::before, .menu-icon::after { content: ""; position: absolute; left: 0; } .menu-icon::before { top: -6px; } .menu-icon::after { top: 6px; }
      header { display: flex; align-items: center; justify-content: space-between; gap: 14px; flex-wrap: wrap; }
      .id { display: flex; align-items: center; gap: 12px; min-width: 0; }
      /* App symbol — flat by design: no gradient, no glow, no shadow. The tile
         brings its own surface, so it reads on a light and a dark theme alike.
         At 40 px the nine dots are still legible; below 32 px the handoff calls
         for the three-dot version instead. */
      .glyph { width: 48px; height: 48px; flex: 0 0 auto; display: grid; place-items: center; }
      .glyph svg { width: 48px; height: 48px; display: block; }
      .lg-surface { fill: #0F1F29; }
      .lg-field { fill: #43D1E1; opacity: .16; }
      .lg-rise { fill: #7C5CFF; }
      .lg-climb { fill: #3F6BFF; }
      .lg-plateau { fill: #E8F4F6; }
      .lg-fall { fill: #43D1E1; }
      /* The five curve dots light up in the order of the run — rise, climb,
         plateau, fall. Only they move; the field stays untouched, as the
         handoff asks. Runs once when the panel opens (see _header). */
      .lg-anim .lg-1, .lg-anim .lg-2, .lg-anim .lg-3, .lg-anim .lg-4, .lg-anim .lg-5 {
        animation: lg-on .28s ease-out both;
      }
      .lg-anim .lg-1 { animation-delay: .12s; }
      .lg-anim .lg-2 { animation-delay: .24s; }
      .lg-anim .lg-3 { animation-delay: .36s; }
      .lg-anim .lg-4 { animation-delay: .48s; }
      .lg-anim .lg-5 { animation-delay: .60s; }
      @keyframes lg-on { from { opacity: 0; } to { opacity: 1; } }
      @media (prefers-reduced-motion: reduce) {
        .lg-anim .lg-1, .lg-anim .lg-2, .lg-anim .lg-3, .lg-anim .lg-4, .lg-anim .lg-5 {
          animation: none;
        }
      }
      .names strong { display: block; font-size: 17px; } .names span { display: block; font-size: 12.5px; color: var(--muted); }
      .head-right { display: flex; align-items: center; gap: 10px; }
      .btn { min-height: 36px; border: 1px solid var(--border); border-radius: 9px; background: var(--card); color: var(--text); font: inherit; font-size: 13.5px; padding: 0 13px; cursor: pointer; }
      .btn[disabled] { opacity: .45; cursor: default; }
      .btn.primary { background: var(--acc); border-color: var(--acc); color: #04222a; font-weight: 650; }
      .btn.danger { color: var(--crit); border-color: color-mix(in srgb, var(--crit) 45%, transparent); }
      .nav { display: flex; gap: 6px; align-items: center; flex-wrap: wrap; }
      .navbtn { border: 1px solid var(--border); background: var(--card); color: var(--muted); font: inherit; font-weight: 650; font-size: 14px; padding: 9px 18px; border-radius: 999px; cursor: pointer; }
      .navbtn.active { background: var(--acc-soft); border-color: color-mix(in srgb, var(--acc) 50%, transparent); color: var(--acc); }
      select { margin-left: auto; min-height: 36px; border: 1px solid var(--border); border-radius: 9px; background: var(--card); color: var(--text); font: inherit; padding: 0 10px; }
      .card { background: var(--card); border: 1px solid var(--border); border-radius: 14px; overflow: hidden; }
      .card.pad { padding: 16px; }
      .label { font-size: 11px; font-weight: 700; letter-spacing: .8px; text-transform: uppercase; color: var(--muted); margin: 14px 16px 8px; }
      .live { display: flex; gap: 8px; flex-wrap: wrap; }
      .pill { font-size: 13px; background: var(--card2); border: 1px solid var(--border); padding: 7px 11px; border-radius: 10px; color: var(--muted); font-variant-numeric: tabular-nums; }
      .pill b { color: var(--text); }
      .list { display: flex; flex-direction: column; }
      .row { display: flex; align-items: center; gap: 12px; padding: 12px 16px; }
      .row + .row { border-top: 1px solid var(--border); }
      .row.compact { padding: 10px 16px; }
      .row-main { flex: 1 1 auto; min-width: 0; }
      .row-top { display: flex; align-items: baseline; justify-content: space-between; gap: 8px; }
      .row-name { font-size: 14px; font-weight: 650; }
      .row-val { font-family: ui-monospace, monospace; font-weight: 650; } .row-val.off { color: var(--muted); }
      .row-sub { margin-top: 3px; font-size: 12px; color: var(--muted); }
      .bar { margin-top: 8px; height: 8px; border-radius: 99px; background: var(--card2); border: 1px solid var(--border); overflow: hidden; }
      .fill { height: 100%; background: var(--acc); }
      .swatch { width: 34px; height: 34px; border-radius: 9px; flex: 0 0 auto; border: 1px solid var(--border); }
      .dot { width: 14px; height: 14px; border-radius: 50%; flex: 0 0 auto; border: 1px solid var(--border); }
      .chip { flex: 0 0 auto; font-size: 11px; font-weight: 700; padding: 4px 9px; border-radius: 999px; background: var(--card2); color: var(--muted); }
      .chip.ok { background: color-mix(in srgb, var(--good) 16%, transparent); color: var(--good); }
      .chip.off, .chip.warn { background: color-mix(in srgb, var(--warn) 18%, transparent); color: var(--warn); }
      .muted { color: var(--muted); font-size: 12.5px; }
      .apphint { margin: 18px 4px 6px; font-size: 12px; color: var(--muted); line-height: 1.5; }
      .apphint a { color: inherit; text-decoration: underline; text-underline-offset: 2px; white-space: nowrap; }
      .apphint a:hover { color: var(--acc); }
      /* sektionen tiles */
      .lamps { display: flex; flex-direction: column; gap: 18px; }
      .lamp-head { display: flex; align-items: center; gap: 9px; font-size: 15px; }
      .ldot { width: 11px; height: 11px; border-radius: 50%; background: var(--muted); }
      .ldot.on { background: var(--good); } .ldot.off { background: var(--warn); }
      .lamp-meta { margin: 4px 0 10px 20px; font-size: 12px; color: var(--muted); font-variant-numeric: tabular-nums; }
      /* auto-fit: one section on a Flex 51, four on a Pro 204 — labels must stay
         fully readable, so tiles wrap instead of clipping the text. */
      .tiles { display: grid; grid-template-columns: repeat(auto-fit, minmax(130px, 1fr)); gap: 10px; }
      .tile { background: var(--card2); border: 1px solid var(--border); border-radius: 12px; padding: 12px 14px; min-width: 0; }
      .tile-l { display: block; font-size: 13px; color: var(--muted); overflow-wrap: anywhere; }
      .tile-v { display: block; margin-top: 6px; font-size: 24px; font-weight: 700; font-variant-numeric: tabular-nums; }
      .tile-g { display: block; margin-top: 4px; font-size: 11.5px; color: var(--muted); overflow-wrap: anywhere; }
      .fslider { width: 100%; margin: 10px 0 4px; accent-color: var(--acc); }
      /* which groups the intensity slider scales */
      .gsel-groups { display: flex; gap: 8px; flex-wrap: wrap; margin: 8px 0 10px; }
      .gchip { display: inline-flex; align-items: center; gap: 7px; border: 1px solid var(--border-strong);
        background: var(--card); color: var(--muted); font: inherit; font-size: 12.5px; font-weight: 650;
        padding: 6px 12px; border-radius: 999px; cursor: pointer; opacity: .55; }
      .gchip.on { opacity: 1; color: var(--text); border-color: color-mix(in srgb, var(--acc) 45%, var(--border-strong)); }
      .gdot { width: 11px; height: 11px; border-radius: 50%; flex: 0 0 auto; }
      .curve-tools { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
      .gsel { display: flex; align-items: center; gap: 6px; font-size: 12px; color: var(--muted); }
      .gsel select { min-height: 32px; padding: 0 8px; }
      .ring { fill: none; stroke: var(--text); stroke-width: 1.5; opacity: .55; }
      .ring.anchor { stroke: var(--acc); stroke-width: 2; opacity: .9; }
      .curve { position: relative; }
      /* arrow pad floats over the curve, centred (§9) */
      .arrowpad { position: absolute; left: 50%; top: 50%; transform: translate(-50%,-50%); z-index: 2;
        display: flex; flex-direction: column; align-items: center; gap: 4px; padding: 8px 10px;
        border-radius: 13px; border: 1px solid var(--border); background: color-mix(in srgb, var(--card) 82%, transparent);
        backdrop-filter: blur(4px); box-shadow: 0 6px 20px rgba(0,0,0,.18); }
      .arrowpad-mid { display: flex; align-items: center; gap: 8px; }
      .arrowpad-n { font-size: 12px; font-weight: 650; min-width: 68px; text-align: center; }
      .pbtn { width: 34px; height: 30px; border: 1px solid var(--border-strong); border-radius: 8px;
        background: var(--card); color: var(--text); font: inherit; font-size: 13px; cursor: pointer; }
      .pbtn:hover { border-color: var(--acc); }
      .selbar { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; padding: 10px 16px;
        border-top: 1px solid var(--border); }
      .selbar.on { background: var(--acc-soft); }
      .selbar .spacer { flex: 1 1 auto; }
      .selcount { font-size: 13px; font-weight: 650; font-variant-numeric: tabular-nums; }
      /* spectrum: value above, bar, channel below (§6) */
      .sp-head { display: flex; align-items: center; justify-content: space-between; gap: 12px; flex-wrap: wrap; margin-bottom: 12px; }
      .sp-state { font-size: 12px; font-weight: 700; letter-spacing: .6px; color: var(--muted); display: inline-flex; align-items: center; gap: 6px; }
      .sp-state.live { color: var(--good); }
      .sp-state.live i { width: 8px; height: 8px; border-radius: 50%; background: var(--good); display: inline-block; }
      .sp-pal { font-size: 12.5px; color: var(--muted); display: inline-flex; align-items: center; gap: 7px; }
      .channels { display: grid; grid-template-columns: repeat(var(--chan-count, 7), 1fr); gap: 8px; align-items: end; }
      .ch { display: flex; flex-direction: column; align-items: center; gap: 5px; }
      .ch-v { font-size: 12.5px; font-weight: 650; font-variant-numeric: tabular-nums; }
      .ch-bar { width: 100%; height: 76px; border-radius: 6px; background: var(--card2); border: 1px solid var(--border);
        display: flex; align-items: flex-end; overflow: hidden; }
      .ch-fill { width: 100%; border-radius: inherit; }
      .ch-n { font-size: 11px; font-family: ui-monospace, monospace; color: var(--muted); }
      .pv { display: flex; align-items: center; gap: 12px; flex-wrap: wrap; margin: 0 16px 4px; padding: 11px 13px;
        border: 1px solid var(--border); border-radius: 11px; background: var(--card2); }
      .pv.on { border-color: color-mix(in srgb, var(--acc) 55%, transparent); background: var(--acc-soft); }
      .pv-txt { font-size: 12.5px; color: var(--muted); flex: 1 1 200px; }
      .pv-txt b { color: var(--text); font-variant-numeric: tabular-nums; }
      .pv-slider { flex: 1 1 100%; accent-color: var(--acc); }
      /* lamp graphic (§13): drawn from the model's measurements, no photos */
      .lampfig { margin: 0 0 12px; }
      .lampsvg { display: block; width: 100%; max-width: 560px; height: auto; }
      .housing { fill: var(--card2); stroke: var(--border-strong); stroke-width: 1; }
      .cable { stroke: var(--border-strong); stroke-width: 3; stroke-linecap: round; }
      .sect { cursor: pointer; }
      .sect-r { stroke: var(--card); stroke-width: 1; }
      .sect:hover .sect-r { fill-opacity: 1; }
      .sect.lit .sect-r { fill-opacity: 1; stroke: var(--acc); stroke-width: 2.5; }
      .led { fill: #fff; fill-opacity: .35; }
      .sect-disc { fill: rgba(0,0,0,.45); }
      .sect-num { fill: #fff; font-size: 12px; font-weight: 700; }
      .lamps-head { display: flex; align-items: center; justify-content: space-between; gap: 12px; margin-bottom: 4px; }
      .tile-btn { cursor: pointer; text-align: left; font: inherit; color: inherit; width: 100%; }
      .tile-btn:hover { border-color: color-mix(in srgb, var(--acc) 55%, var(--border)); }
      .tile.blink { border-color: var(--acc); box-shadow: 0 0 0 2px var(--acc-soft); animation: tile-blink 1s ease-in-out infinite; }
      @keyframes tile-blink { 50% { background: var(--acc-soft); } }
      @media (prefers-reduced-motion: reduce) { .tile.blink { animation: none; } }
      /* editor */
      .tabs { display: flex; gap: 6px; overflow-x: auto; }
      .tab { display: inline-flex; align-items: center; gap: 7px; }
      /* ---- fixed workspace: curve left, tools right; stacked when narrow ---- */
      .ws { display: grid; grid-template-columns: minmax(0, 1.55fr) minmax(300px, 1fr); gap: 14px; align-items: start; }
      @media (max-width: 1000px) { .ws { grid-template-columns: minmax(0, 1fr); } }
      .ws-curve { position: sticky; top: 8px; }
      @media (max-width: 1000px) { .ws-curve { position: static; } }
      .ws-head { display: flex; align-items: center; justify-content: space-between; gap: 10px; flex-wrap: wrap; padding: 12px 14px 4px; }
      .maxpill { font-size: 12.5px; color: var(--muted); border: 1px solid var(--border); border-radius: 999px; padding: 5px 11px; white-space: nowrap; }
      .maxpill b { color: var(--text); font-variant-numeric: tabular-nums; }
      .ws-zoom { display: flex; align-items: center; justify-content: space-between; gap: 10px; padding: 6px 14px 0; font-size: 12px; }
      .segs { display: inline-flex; border: 1px solid var(--border); border-radius: 9px; overflow: hidden; }
      .seg { border: 0; background: transparent; color: var(--muted); font: inherit; font-size: 12.5px; font-weight: 650; padding: 6px 12px; cursor: pointer; }
      .seg.on { background: var(--acc-soft); color: var(--acc); }
      .hud { position: absolute; top: 14px; right: 18px; width: min(270px, 46%); padding: 8px 10px; border-radius: 12px;
        border: 1px solid var(--border); background: color-mix(in srgb, var(--card) 86%, transparent); backdrop-filter: blur(4px); }
      .hud .sp-head { margin-bottom: 6px; } .hud .sp-pal { display: none; }
      .hud .channels { gap: 4px; } .hud .ch-bar { height: 34px; } .hud .ch-v { font-size: 10.5px; } .hud .ch-n { font-size: 9.5px; }
      .timebar { display: flex; align-items: center; gap: 10px; padding: 0 14px 8px; font-size: 12px; }
      .timebar .pv-slider { flex: 1 1 auto; }
      .tb-t { font-variant-numeric: tabular-nums; font-weight: 700; min-width: 44px; }
      .ws-bar { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; padding: 10px 14px; border-top: 1px solid var(--border); font-size: 12.5px; }
      .ws-bar .spacer { flex: 1 1 auto; }
      .wtabs { display: flex; border-bottom: 1px solid var(--border); overflow-x: auto; }
      .wtab { flex: 1 0 auto; border: 0; border-bottom: 2px solid transparent; background: transparent; color: var(--muted);
        font: inherit; font-size: 13px; font-weight: 650; padding: 11px 12px; cursor: pointer; }
      .wtab.on { color: var(--acc); border-bottom-color: var(--acc); }
      .ws-body { padding: 14px; }
      .ws-body .selbar { margin: 12px -14px -14px; }
      .kv { display: flex; align-items: center; gap: 10px; margin: 12px 0 0; }
      .kv select { margin-left: 0; }
      input.num { width: 76px; min-height: 34px; text-align: center; border: 1px solid var(--border); border-radius: 8px;
        background: var(--card); color: var(--text); font: inherit; font-weight: 650; font-variant-numeric: tabular-nums; }
      input.num:disabled { opacity: .55; }
      .ws-body .pt-edit { display: block; padding: 0; border: 0; }
      .pt-edit .stepper-row { margin-bottom: 8px; }
      .btn { white-space: nowrap; }
      .pt-edit .btn-row { margin-top: 10px; }
      .tab { white-space: nowrap; border: 1px solid var(--border); background: var(--card); color: var(--muted); font: inherit; font-weight: 650; font-size: 13px; padding: 8px 15px; border-radius: 999px; cursor: pointer; }
      .tab.active { background: var(--acc-soft); border-color: color-mix(in srgb, var(--acc) 50%, transparent); color: var(--acc); }
      .readonly-note .hint { margin: 10px 0 0; font-size: 12px; color: var(--muted); }
      .curve-head { display: flex; align-items: center; justify-content: space-between; gap: 12px; padding: 14px 16px 4px; }
      .curve { padding: 6px 8px 12px; }
      svg { display: block; width: 100%; height: auto; }
      .grid { stroke: var(--border); stroke-width: 1; }
      .axis { fill: var(--muted); font-size: 11px; font-family: ui-monospace, monospace; }
      .cline { fill: none; stroke-width: 2.6; stroke-linejoin: round; stroke-linecap: round; }
      .area { opacity: .12; }
      .node { stroke: var(--card); stroke-width: 2.5; cursor: pointer; }
      .node.sel { stroke: var(--text); stroke-width: 3; }
      .now { stroke: var(--acc); stroke-width: 1.4; stroke-dasharray: 5 5; }
      .pt-empty { display: flex; align-items: center; justify-content: space-between; gap: 12px; padding: 12px 16px 16px; }
      .pt-edit { display: flex; align-items: center; flex-wrap: wrap; gap: 12px; padding: 12px 16px 16px; border-top: 1px solid var(--border); }
      .pt-steppers { display: flex; gap: 18px; flex: 1 1 auto; }
      .stepper-row { display: flex; align-items: center; gap: 8px; }
      .sl { font-size: 12px; color: var(--muted); min-width: 30px; }
      .sbtn { width: 34px; height: 34px; border-radius: 9px; border: 1px solid var(--border); background: var(--card2); color: var(--text); font-size: 18px; cursor: pointer; line-height: 1; }
      .sbtn[disabled] { opacity: .4; cursor: default; }
      .sval { min-width: 66px; text-align: center; font-family: ui-monospace, monospace; font-size: 15px; font-weight: 650; background: var(--card2); border: 1px solid var(--border); border-radius: 8px; padding: 7px 6px; }
      .pt-actions { display: flex; gap: 8px; }
      .pt-pal { flex-basis: 100%; display: flex; align-items: center; gap: 8px; font-size: 13px; color: var(--muted); }
      .pt-pal-l { min-width: 46px; }
      .pt-pal select, .tpl-pal select { margin-left: 0; flex: 1 1 auto; min-width: 160px; }
      .tooltabs { display: flex; gap: 6px; background: var(--card2); border: 1px solid var(--border); border-radius: 11px; padding: 4px; margin-bottom: 12px; }
      .ttab { flex: 1; border: 0; background: transparent; color: var(--muted); font: inherit; font-weight: 650; font-size: 13px; padding: 8px 4px; border-radius: 8px; cursor: pointer; }
      .ttab.on { background: var(--card); color: var(--text); box-shadow: 0 1px 3px rgba(0,0,0,.12); }
      .tpl-inputs { display: flex; gap: 18px; flex-wrap: wrap; margin-bottom: 12px; }
      .tpl-pal { display: flex; align-items: center; gap: 8px; margin-bottom: 12px; }
      .tpl-list { display: flex; flex-direction: column; gap: 8px; }
      .tpl-row { display: flex; align-items: center; gap: 12px; text-align: left; border: 1px solid var(--border); background: var(--card); border-radius: 11px; padding: 8px 10px; cursor: pointer; color: var(--text); font: inherit; }
      .tpl-row:hover { border-color: color-mix(in srgb, var(--acc) 45%, var(--border)); }
      .tpl-mini { flex: 0 0 auto; width: 72px; height: 34px; display: block; }
      .tpl-txt { display: flex; flex-direction: column; gap: 2px; } .tpl-txt b { font-size: 13.5px; } .tpl-txt span { font-size: 11.5px; color: var(--muted); }
      .btn.full { width: 100%; }
      .ls-head { display: flex; align-items: flex-start; justify-content: space-between; gap: 12px; flex-wrap: wrap; margin-bottom: 10px; }
      .ls-head .muted { font-size: 11.5px; }
      .ls-groups { margin: 0 0 10px; }
      .ls-gen { margin: 8px 0 4px; font-size: 11px; font-weight: 700; color: var(--muted); }
      svg.spec { display: block; width: 100%; height: auto; }
      .plist { display: flex; flex-direction: column; gap: 6px; }
      .prow { display: grid; grid-template-columns: 1fr auto; gap: 2px 12px; text-align: left; border: 1px solid var(--border);
        background: var(--card); color: var(--text); border-radius: 10px; padding: 9px 12px; cursor: pointer; font: inherit; }
      .prow b { font-size: 13.5px; } .prow span { grid-column: 1; font-size: 11.5px; color: var(--muted); }
      .prow small { grid-column: 2; grid-row: 1 / span 2; align-self: center; font-size: 12px; color: var(--muted); font-variant-numeric: tabular-nums; }
      .prow.on { border-color: var(--acc); background: var(--acc-soft); }
      .pform { margin-top: 10px; padding-top: 10px; border-top: 1px solid var(--border); }
      .btn-row { display: flex; gap: 8px; flex-wrap: wrap; }
      .btn-row .btn { flex: 1; min-width: 88px; }
      .spectrum { display: flex; flex-direction: column; gap: 8px; margin-top: 12px; }
      .chan { display: grid; grid-template-columns: 34px 1fr 40px; align-items: center; gap: 10px; color: var(--muted); font-size: 12.5px; }
      .cn { font-family: ui-monospace, monospace; font-weight: 700; } .cv { text-align: right; font-family: ui-monospace, monospace; }
      .track { height: 8px; border-radius: 99px; background: var(--card2); border: 1px solid var(--border); overflow: hidden; }
      .cfill { display: block; height: 100%; }
      .notice { background: var(--card); border: 1px solid var(--border); border-radius: 12px; padding: 16px; color: var(--muted); }
      .notice.error { color: var(--crit); }
      /* dry-run dialog: the change list is read before anything is written */
      .plan-back { position: fixed; inset: 0; background: rgba(0,0,0,.45); z-index: 8; }
      .plan { position: fixed; left: 50%; top: 50%; transform: translate(-50%,-50%); z-index: 9;
        width: min(520px, calc(100vw - 32px)); max-height: min(70vh, 640px); overflow-y: auto;
        background: var(--card); border: 1px solid var(--border); border-radius: 16px; padding: 18px;
        box-shadow: 0 18px 48px rgba(0,0,0,.35); }
      .plan-head { display: flex; flex-direction: column; gap: 3px; margin-bottom: 12px; }
      .plan-head strong { font-size: 17px; }
      .plan-list { margin: 0 0 12px; padding-left: 20px; display: flex; flex-direction: column; gap: 5px;
        font-size: 13.5px; font-variant-numeric: tabular-nums; }
      .plan-warn { margin-bottom: 12px; padding: 11px 13px; border-radius: 10px; font-size: 13px;
        color: var(--warn); background: color-mix(in srgb, var(--warn) 14%, transparent);
        border: 1px solid color-mix(in srgb, var(--warn) 38%, transparent); }
      .plan-btns { display: flex; justify-content: flex-end; gap: 10px; }
      .savebar { position: fixed; left: 50%; transform: translateX(-50%); bottom: 16px; width: min(1080px, calc(100vw - 24px)); z-index: 5; }
      .sb-inner { display: flex; align-items: center; gap: 12px; background: var(--card); border: 1px solid var(--border); border-radius: 14px; box-shadow: 0 8px 30px rgba(0,0,0,.25); padding: 10px 12px 10px 16px; }
      .sb-t { flex: 1; font-size: 13px; font-weight: 650; } .sb-t span { display: block; font-size: 11.5px; color: var(--muted); font-weight: 500; }
    `;
  }
}

customElements.define("ati-straton-program-panel", ATIStratonProgramPanel);
