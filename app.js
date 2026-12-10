// Rhinebeck Village sidewalk survey map.
// Reads parcels and sidewalk segments from Supabase (PostgREST) and saves
// segment assessments back to Supabase when the segment tables exist
// (see sql/segments.sql). Assessments live on sidewalk segments: one per
// parcel frontage on one street. If Supabase saving is not set up,
// assessments fall back to localStorage.

(function () {
  "use strict";

  var cfg = window.SURVEY_CONFIG || {};
  var BASE = (cfg.SUPABASE_URL || "").replace(/\/$/, "");
  var KEY = cfg.SUPABASE_ANON_KEY || "";
  var KEY_MISSING = !KEY || KEY === "PASTE_YOUR_PUBLISHABLE_KEY_HERE";

  // Edit mode uses one shared Supabase Auth account, not per-person logins.
  // The form is always visible; Save/Clear show a password popup only when
  // there is no login session. A toggle in Settings is the edit-mode
  // switch: turning it off signs out (clears the saved password), so
  // turning it back on re-prompts. The password is verified by Supabase and
  // writes go out with the login session. A password check in page JS alone
  // would not stop a bot, because the anon key is public and anyone could
  // call the API directly. Create exactly this user in the Supabase
  // dashboard (Authentication -> Users -> Add user); the password you set
  // there is the shareable edit password. The popup field is plain text
  // (not masked), per spec.
  var EDITOR_EMAIL = "editor@rhinebeck-survey.org";
  var authClient = null;
  var editAccessToken = null;
  if (window.supabase && !KEY_MISSING) {
    authClient = window.supabase.createClient(BASE, KEY);
    authClient.auth.getSession().then(function (res) {
      if (res.data && res.data.session) editAccessToken = res.data.session.access_token;
      syncEditToggle();
    });
    authClient.auth.onAuthStateChange(function (_event, session) {
      editAccessToken = session ? session.access_token : null;
      syncEditToggle();
    });
  }

  // Edit-password popup: shown only when Save or Clear is clicked without
  // a login session. The form itself stays visible and editable; the popup
  // gates only the write. The password field is plain text, not masked.
  var pendingEditAction = null; // { phrase, proceed, onCancel } while the popup is open
  function showEditPwDialog(phrase) {
    var msg = document.getElementById("editPwMsg");
    if (msg) msg.textContent = "Enter the edit password to " + phrase + ".";
    var st = document.getElementById("editPwStatus");
    if (st) st.textContent = "";
    var input = document.getElementById("editPwInput");
    if (input) input.value = "";
    var dlg = document.getElementById("editPwDialog");
    if (dlg) dlg.hidden = false;
    if (input) input.focus();
  }
  function closeEditPwDialog(cancelled) {
    var dlg = document.getElementById("editPwDialog");
    if (dlg) dlg.hidden = true;
    var input = document.getElementById("editPwInput");
    if (input) input.value = "";
    var pending = pendingEditAction;
    pendingEditAction = null;
    if (cancelled && pending && pending.onCancel) pending.onCancel();
  }
  function requireEditSession(phrase, proceed, onCancel) {
    if (editAccessToken) { proceed(); return; }
    pendingEditAction = { phrase: phrase, proceed: proceed, onCancel: onCancel || null };
    showEditPwDialog(phrase);
  }
  // The settings toggle mirrors the login session: on = a session exists.
  function syncEditToggle() {
    var t = document.getElementById("editModeToggle");
    if (t) t.checked = !!editAccessToken;
  }
  // Wire the popup buttons once (its HTML precedes the script tags).
  (function wireEditPwDialog() {
    var closeBtn = document.getElementById("editPwCloseBtn");
    if (closeBtn) closeBtn.addEventListener("click", function () { closeEditPwDialog(true); });
    var cancelBtn = document.getElementById("editPwCancelBtn");
    if (cancelBtn) cancelBtn.addEventListener("click", function () { closeEditPwDialog(true); });
    var submitBtn = document.getElementById("editPwSubmitBtn");
    var input = document.getElementById("editPwInput");
    if (input) input.addEventListener("keydown", function (e) {
      if (e.key === "Enter" && submitBtn) submitBtn.click();
    });
    if (submitBtn) submitBtn.addEventListener("click", function () {
      var pw = input ? input.value : "";
      var st = document.getElementById("editPwStatus");
      if (!pw) return;
      if (!authClient) {
        if (st) { st.textContent = "Sign-in is not set up on this site yet."; st.style.color = "#dc2626"; }
        return;
      }
      submitBtn.disabled = true;
      submitBtn.textContent = "Checking…";
      authClient.auth.signInWithPassword({ email: EDITOR_EMAIL, password: pw }).then(function (res) {
        submitBtn.disabled = false;
        submitBtn.textContent = "Continue";
        if (res.error || !res.data.session) {
          if (st) { st.textContent = "Wrong password."; st.style.color = "#dc2626"; }
          return;
        }
        editAccessToken = res.data.session.access_token;
        syncEditToggle();
        var pending = pendingEditAction;
        closeEditPwDialog(false);
        if (pending) pending.proceed();
      });
    });
  })();
  // Settings toggle: the single edit-mode switch. Turning it off signs out
  // (clears the saved password), so turning it back on re-prompts.
  (function wireEditToggle() {
    var t = document.getElementById("editModeToggle");
    if (!t) return;
    syncEditToggle();
    t.addEventListener("change", function () {
      if (t.checked) {
        if (!editAccessToken) {
          requireEditSession("turn on edit mode", function () {
            syncEditToggle();
          }, function () {
            syncEditToggle();
          });
        }
      } else {
        if (authClient) authClient.auth.signOut();
        editAccessToken = null;
        syncEditToggle();
      }
    });
  })();

  // Bump this (and the ?v= on the script tags in index.html) on every
  // app.js change so browsers fetch the new file instead of a cached one.
  var APP_VERSION = 146;
  var versionEl = document.getElementById("appVersion");
  if (versionEl) versionEl.textContent = "v" + APP_VERSION;

  // Condition is a 1-4 score: 1 = Damaged (worst) through 4 = Excellent
  // (best). Map colors run red (1) to green (4).
  var CONDITION_COLORS = {
    0: "#6b7280",
    1: "#d73027",
    2: "#fdae61",
    3: "#a6d96a",
    4: "#2ca25f"
  };
  var CONDITION_LABELS = {
    0: "No Sidewalk",
    1: "Damaged",
    2: "Deficient",
    3: "Good",
    4: "Excellent"
  };
  var CONDITION_TEXT_COLORS = {
    0: "#ffffff",
    1: "#ffffff",
    2: "#ffffff",
    3: "#1a1a1a",
    4: "#ffffff"
  };
  // Condition dot: No Sidewalk is a white circle with a diagonal red
  // slash, so it never reads as the gray Not Assessed circle.
  function conditionDot(condition, cls) {
    if (condition === 0) return '<span class="' + cls + ' noSidewalk"></span>';
    return '<span class="' + cls + '" style="background:' + CONDITION_COLORS[condition] + '"></span>';
  }
  var SURFACES = ["Bluestone", "Concrete", "Asphalt", "Brick / Pavers", "Gravel", "Other"];
  var ISSUES = ["Lifted", "Cracked", "Worn", "Grass / Dirt", "Narrow", "Other"];

  // Curb ramp assessment: ONE Yes/No question (v127, Dec 3, 2026 —
  // back from the v126 three questions). One boolean: a missing ramp
  // is a No. No Surface field: ramps are concrete.
  var RAMP_QUESTION = "Is the curb ramp in safe condition, flush to the street without gaps, and connecting to all adjacent sidewalks?";

  // Panel / Data panel status for one ramp assessment: just the dot —
  // green Yes, red No, gray when unassessed. No text label.
  function rampRowStatus(ra) {
    if (!ra || typeof ra.pass !== "boolean") {
      return '<span class="segDot" style="background:#4b5563"></span>';
    }
    return '<span class="segDot" style="background:' + (ra.pass ? "#2ca25f" : "#d73027") + '"></span>';
  }

  // MapLibre + OpenFreeMap vector tiles: the base map is vectors, so it
  // stays crisp at every zoom (no upscaled raster tiles), the Liberty style
  // has no terrain shading, and no API key is needed.
  var map = new maplibregl.Map({
    container: "map",
    style: "https://tiles.openfreemap.org/styles/liberty",
    center: [-73.911, 41.926],
    zoom: 15,
    maxZoom: 19,
    attributionControl: { compact: true }
  });
  map.on("load", function () {
    // Hide OSM buildings from the basemap; we use Microsoft footprints instead
    // for consistent village-wide coverage.
    ["building", "building-3d"].forEach(function (lid) {
      if (map.getLayer(lid)) map.setLayoutProperty(lid, "visibility", "none");
    });
    map.addSource("parcels", { type: "geojson", data: { type: "FeatureCollection", features: [] } });
    map.addLayer({ id: "parcels-fill", type: "fill", source: "parcels", paint: { "fill-color": ["get", "fillColor"], "fill-opacity": ["get", "fillOpacity"] } });
    map.addLayer({ id: "parcels-line", type: "line", source: "parcels", paint: { "line-color": ["get", "lineColor"], "line-width": ["get", "lineWidth"] } });
    // Microsoft building footprints (open data) for neighborhood context.
    // Loaded from inline window.BUILDINGS (buildings.js) so it works from
    // file:// without a local server; falls back to fetch if not present.
    var buildingsData = (typeof window.BUILDINGS !== "undefined") ? window.BUILDINGS : "buildings.geojson?v=19";
    map.addSource("buildings", { type: "geojson", data: buildingsData });
    map.addLayer({ id: "buildings-fill", type: "fill", source: "buildings", minzoom: 17, paint: { "fill-color": "#d4d4d8", "fill-opacity": 0.5 } });
    map.addLayer({ id: "buildings-line", type: "line", source: "buildings", minzoom: 17, paint: { "line-color": "#a1a1aa", "line-width": 1 } });
    map.addSource("segments", { type: "geojson", data: { type: "FeatureCollection", features: [] } });
    // NOTE: line-cap and line-join are LAYOUT properties in MapLibre, not
    // paint. Putting them in paint fails style validation and the whole
    // layer is rejected (this was the missing-lines bug).
    map.addLayer({ id: "segments-line", type: "line", source: "segments", filter: ["!=", ["get", "dotted"], 1], layout: { visibility: "none", "line-cap": "round", "line-join": "round" }, paint: { "line-color": ["get", "lineColor"], "line-width": ["get", "lineWidth"] } });
    // No Sidewalk lines are dotted. A dash pattern cannot vary per feature
    // (line-dasharray takes no data expression), so No Sidewalk segments get
    // their own layer. The pattern tightens when zoomed out: at far zoom,
    // segments are short on screen, so the wide [1,4] gaps leave only a dot
    // or two per segment and it stops reading as dotted. Zoom expressions
    // are evaluated at integer zooms; interpolation is disallowed for
    // line-dasharray, so this is a step (denser below the opening zoom 15,
    // wider at 15 and up), and dash arrays must be literals.
    var dottedDash = ["step", ["zoom"], ["literal", [1, 2]], 15, ["literal", [1, 4]]];
    map.addLayer({ id: "segments-line-dotted", type: "line", source: "segments", filter: ["==", ["get", "dotted"], 1], layout: { visibility: "none", "line-cap": "round", "line-join": "round" }, paint: { "line-color": ["get", "lineColor"], "line-width": ["get", "lineWidth"], "line-dasharray": dottedDash } });
    // Fallback: style validation failures are silent (error event, no
    // throw) and the layer simply never exists, so check and re-add with a
    // fixed denser pattern rather than losing the dotted lines.
    if (!map.getLayer("segments-line-dotted")) {
      map.addLayer({ id: "segments-line-dotted", type: "line", source: "segments", filter: ["==", ["get", "dotted"], 1], layout: { visibility: "none", "line-cap": "round", "line-join": "round" }, paint: { "line-color": ["get", "lineColor"], "line-width": ["get", "lineWidth"], "line-dasharray": [1, 2] } });
    }
    // Invisible wide hit layer for easier tapping (does not affect visual line width).
    map.addLayer({ id: "segments-hit", type: "line", source: "segments", layout: { visibility: "none", "line-cap": "round", "line-join": "round" }, paint: { "line-color": "#000", "line-opacity": 0, "line-width": 24 } });
    // Priority flag: a red rectangular pennant on a plain white pole —
    // no outline on the pole, so it only reads where it crosses a line
    // or a marker. The pole base is the feature point (the segment
    // midpoint, or the center of the ramp circle). Drawn on a canvas (no
    // asset file). Pixel ratio 2 keeps it crisp on retina screens.
    // (v123: replaces the red map pin — the user's pick from the
    // flag-only mockup, white-pole variant without the dark outline.)
    var flagCanvas = document.createElement("canvas");
    flagCanvas.width = 48; flagCanvas.height = 48;
    var fctx = flagCanvas.getContext("2d");
    fctx.lineJoin = "round"; fctx.lineCap = "round";
    // White pole, no outline. The pole sits at canvas x=8, not x=9:
    // the pennant's white border is a centered stroke, so only its outer
    // half shows (x=6.5–9) — a pole at x=9 would sit 1px right of the
    // outline it should extend from.
    fctx.strokeStyle = "#fff"; fctx.lineWidth = 3;
    fctx.beginPath(); fctx.moveTo(8, 44); fctx.lineTo(8, 8); fctx.stroke();
    // Red rectangular pennant with a white border.
    fctx.beginPath();
    fctx.moveTo(9, 8); fctx.lineTo(32, 8); fctx.lineTo(32, 24); fctx.lineTo(9, 24); fctx.closePath();
    fctx.strokeStyle = "#fff"; fctx.lineWidth = 5; fctx.stroke();
    fctx.fillStyle = "#d73027"; fctx.fill();
    map.addImage("priority-flag", { width: 48, height: 48, data: fctx.getImageData(0, 0, 48, 48).data }, { pixelRatio: 2 });
    map.addSource("priority-flags", { type: "geojson", data: { type: "FeatureCollection", features: [] } });
    var flagLayerSpec = { id: "priority-flags", type: "symbol", source: "priority-flags", layout: { visibility: "none", "icon-image": "priority-flag", "icon-size": ["interpolate", ["linear"], ["zoom"], 12, 0.5, 15, 0.75, 18, 1.0], "icon-anchor": "bottom-left", "icon-offset": [-4, 2], "icon-allow-overlap": true, "icon-ignore-placement": true } };
    map.addLayer(flagLayerSpec);
    if (!map.getLayer("priority-flags")) map.addLayer(flagLayerSpec);
    // Curb ramps: a dark gray circle with a white ramp-profile glyph
    // inside (sidewalk level, slope down, street level — the side view
    // of a curb ramp), one per corner lot at a street intersection, plus
    // mid-block ramps. The marker is centered exactly on the ramp point,
    // so it sits on the corner instead of floating next to it like the
    // old 3 m gray boxes. Dark gray + white ring is outside the
    // condition palette so an unassessed ramp never reads as an assessed
    // sidewalk. It shrinks as you zoom out (icon-size interpolates with
    // zoom) and is about half the size of the old 6 px blue dot at
    // street zoom. Toggled from Settings → Sidewalks (checkbox, default
    // on since v120). Tapping a marker selects that ramp and opens its form (same
    // deferral pattern as the priority pins). Assessed ramps recolor by
    // their answer via the per-feature "color" property ("yes" when the
    // answer is Yes, "fail" when No, "" when unassessed);
    // the layer's icon-image expression picks the matching image,
    // defaulting to dark gray. Canvas-drawn like the priority flag (no
    // asset file); pixel ratio 2 keeps it crisp on retina screens.
    // (v115: the dark gray triangle is replaced by this circle + ramp
    // profile, the user's pick from the icon mockup.)
    function rampMarkerImage(fill) {
      var c = document.createElement("canvas");
      c.width = 48; c.height = 48;
      var x = c.getContext("2d");
      x.beginPath();
      x.arc(24, 24, 20, 0, Math.PI * 2);
      x.fillStyle = fill; x.fill();
      x.strokeStyle = "#fff"; x.lineWidth = 5; x.stroke();
      x.strokeStyle = "#fff"; x.lineWidth = 3.5;
      x.lineCap = "round"; x.lineJoin = "round";
      x.beginPath();
      x.moveTo(13, 18); x.lineTo(22, 18); x.lineTo(28, 30); x.lineTo(36, 30);
      x.stroke();
      return { width: 48, height: 48, data: x.getImageData(0, 0, 48, 48).data };
    }
    map.addImage("curb-ramp-marker", rampMarkerImage("#374151"), { pixelRatio: 2 });
    map.addImage("curb-ramp-marker-yes", rampMarkerImage("#2ca25f"), { pixelRatio: 2 });
    map.addImage("curb-ramp-marker-fail", rampMarkerImage("#d73027"), { pixelRatio: 2 });
    map.addSource("curb-ramps", { type: "geojson", data: { type: "FeatureCollection", features: [] } });
    var curbLayerSpec = { id: "curb-ramps-marker", type: "symbol", source: "curb-ramps", layout: { "icon-image": ["match", ["get", "color"], "yes", "curb-ramp-marker-yes", "fail", "curb-ramp-marker-fail", "curb-ramp-marker"], "icon-size": ["interpolate", ["linear"], ["zoom"], 12, 0.16, 15, 0.32, 18, 0.96], "icon-anchor": "center", "icon-allow-overlap": true, "icon-ignore-placement": true } };
    map.addLayer(curbLayerSpec);
    if (!map.getLayer("curb-ramps-marker")) map.addLayer(curbLayerSpec);
    // Priority flags on ramps: the same red flag as the sidewalk
    // priority markers, planted at the ramp point. (v117: v114 shipped
    // the ramp survey without a map marker, so a priority-fix ramp
    // showed nothing on the map — only a row in the Data panel. v121:
    // the pennant flag became a map pin; v123: back to a flag, this time
    // a rectangular pennant on a plain white pole.) The pole is drawn at
    // canvas x=8 with its base at y=44, and the anchor is the image's
    // bottom-left corner (canvas 0,48); at pixelRatio 2 that puts the
    // pole base 4px right and 2px above the ramp point. The icon-offset
    // cancels it, so the pole stands exactly on the ramp point — the
    // center of the circle marker. (v124: the pole was at x=9, which is
    // the pennant path's left edge — but the border is a centered stroke
    // so only its outer half shows, and the pole sat 1px right of the
    // outline. At x=8 it is centered on the visible outline.) The offset is multiplied
    // by icon-size at render (MapLibre v4 behavior — the site pins
    // maplibre-gl@4), so it stays exact while the icon-size below
    // scales the flag with zoom. (v122: the markers were a fixed 24 px,
    // so as you zoomed out the map shrank around them and they loomed
    // larger. v123: the flags scale with zoom on gentler stops than the
    // ramp markers (12→0.5, 15→0.75, 18→1.0) — still smaller when zoomed
    // out, but big enough to spot at village zoom.)
    map.addSource("ramp-priority-flags", { type: "geojson", data: { type: "FeatureCollection", features: [] } });
    var rampFlagLayerSpec = { id: "ramp-priority-flags", type: "symbol", source: "ramp-priority-flags", layout: { visibility: "none", "icon-image": "priority-flag", "icon-size": ["interpolate", ["linear"], ["zoom"], 12, 0.5, 15, 0.75, 18, 1.0], "icon-anchor": "bottom-left", "icon-offset": [-4, 2], "icon-allow-overlap": true, "icon-ignore-placement": true } };
    map.addLayer(rampFlagLayerSpec);
    if (!map.getLayer("ramp-priority-flags")) map.addLayer(rampFlagLayerSpec);
    map.on("mouseenter", "segments-hit", function () { map.getCanvas().style.cursor = "pointer"; });
    map.on("mouseleave", "segments-hit", function () { map.getCanvas().style.cursor = ""; });
    map.on("mouseenter", "parcels-fill", function () { map.getCanvas().style.cursor = "pointer"; });
    map.on("mouseleave", "parcels-fill", function () { map.getCanvas().style.cursor = ""; });
    map.on("mouseenter", "priority-flags", function () { map.getCanvas().style.cursor = "pointer"; });
    map.on("mouseleave", "priority-flags", function () { map.getCanvas().style.cursor = ""; });
    map.on("mouseenter", "curb-ramps-marker", function () { map.getCanvas().style.cursor = "pointer"; });
    map.on("mouseleave", "curb-ramps-marker", function () { map.getCanvas().style.cursor = ""; });
    map.on("mouseenter", "ramp-priority-flags", function () { map.getCanvas().style.cursor = "pointer"; });
    map.on("mouseleave", "ramp-priority-flags", function () { map.getCanvas().style.cursor = ""; });
    // Click handlers per layer (the layer-click mechanism is the proven
    // one here). Both layers are visible now, so both handlers fire on
    // a line tap — the parcel handler defers when the tap also hits a
    // sidewalk line, so the line wins. The flag's pole base sits on the
    // line, so the line and parcel handlers likewise defer when the tap
    // hits a flag, and the flag handler selects the segment.
    map.on("click", "priority-flags", function (e) {
      if (e.features && e.features.length) {
        var sid = e.features[0].properties.id;
        guardUnsavedChanges(function () { selectSegment(sid); });
      }
    });
    // The marker sits on the parcel corner (and on the segment lines
    // meeting there), so the line and parcel handlers defer when the tap
    // hits a marker, and the marker handler selects the ramp. A ramp
    // flag is planted at the same point, so the marker handler likewise
    // defers when the tap hits the flag, and the flag handler selects
    // the ramp.
    map.on("click", "ramp-priority-flags", function (e) {
      if (e.features && e.features.length) {
        var rid = e.features[0].properties.id;
        guardUnsavedChanges(function () { selectRamp(rid); });
      }
    });
    map.on("click", "curb-ramps-marker", function (e) {
      if (map.queryRenderedFeatures(e.point, { layers: ["ramp-priority-flags"] }).length) return;
      if (e.features && e.features.length) {
        var rid = e.features[0].properties.id;
        guardUnsavedChanges(function () { selectRamp(rid); });
      }
    });
    map.on("click", "segments-hit", function (e) {
      if (map.queryRenderedFeatures(e.point, { layers: ["priority-flags", "curb-ramps-marker", "ramp-priority-flags"] }).length) return;
      if (e.features && e.features.length) {
        var sid = e.features[0].properties.id;
        guardUnsavedChanges(function () { selectSegment(sid); });
      }
    });
    map.on("click", "parcels-fill", function (e) {
      if (map.queryRenderedFeatures(e.point, { layers: ["segments-hit", "priority-flags", "curb-ramps-marker", "ramp-priority-flags"] }).length) return;
      if (e.features && e.features.length) {
        var grid = e.features[0].properties.parcelgrid;
        guardUnsavedChanges(function () { selectParcel(grid); });
      }
    });
    // Tapping empty map (no parcel, no segment) dismisses the selection
    // and hides the panel.
    map.on("click", function (e) {
      var hits = map.queryRenderedFeatures(e.point, { layers: ["parcels-fill", "segments-hit", "priority-flags", "curb-ramps-marker", "ramp-priority-flags"] });
      if (!hits.length && (selectedGrid !== null || selectedSegmentId !== null || selectedRampId !== null)) {
        guardUnsavedChanges(function () {
          selectedGrid = null;
          selectedSegmentId = null;
          selectedRampId = null;
          renderLayer();
          doHidePanel();
        });
      }
    });
    map.addSource("loc-accuracy", { type: "geojson", data: { type: "FeatureCollection", features: [] } });
    map.addLayer({ id: "loc-accuracy-fill", type: "fill", source: "loc-accuracy", paint: { "fill-color": "#1a6bff", "fill-opacity": 0.12 } });
    map.addLayer({ id: "loc-accuracy-line", type: "line", source: "loc-accuracy", paint: { "line-color": "#1a6bff", "line-width": 1 } });
    if (parcels.length) renderLayer();
  });

  // GPS: locate the user and optionally follow them (phone-friendly).
  // Geolocation needs HTTPS and the user's permission.
  var locateBtn = document.getElementById("locateBtn");
  var panel = document.getElementById("panel");
  var panelToggle = document.getElementById("panelToggle");
  var locMarker = null;
  var watchId = null;
  var locating = false, following = false;

  function accuracyPolygon(lng, lat, radiusMeters) {
    var points = [];
    for (var i = 0; i <= 64; i++) {
      var angle = (i / 64) * Math.PI * 2;
      var dx = radiusMeters * Math.cos(angle);
      var dy = radiusMeters * Math.sin(angle);
      var dLat = dy / 111320;
      var dLng = dx / (111320 * Math.cos(lat * Math.PI / 180));
      points.push([lng + dLng, lat + dLat]);
    }
    return { type: "Feature", properties: {}, geometry: { type: "Polygon", coordinates: [points] } };
  }

  function stopLocating() {
    locating = false;
    following = false;
    if (watchId !== null) { navigator.geolocation.clearWatch(watchId); watchId = null; }
    locateBtn.setAttribute("aria-label", "Locate me"); locateBtn.title = "Locate me";
    locateBtn.classList.remove("active");
    try { localStorage.setItem("rhinebeck-locate-enabled", "0"); } catch (e) {}
    if (locMarker) { locMarker.remove(); locMarker = null; }
    if (map.getSource("loc-accuracy")) {
      map.getSource("loc-accuracy").setData({ type: "FeatureCollection", features: [] });
    }
  }

  function startLocating() {
    if (!("geolocation" in navigator)) { alert("Geolocation is not supported by this browser."); return; }
    locating = true;
    following = true;
    locateBtn.setAttribute("aria-label", "Stop following"); locateBtn.title = "Stop following";
    locateBtn.classList.add("active");
    try { localStorage.setItem("rhinebeck-locate-enabled", "1"); } catch (e) {}
    watchId = navigator.geolocation.watchPosition(onPosition, onPositionError, { enableHighAccuracy: true, maximumAge: 10000, timeout: 15000 });
  }

  function onPosition(pos) {
    var lng = pos.coords.longitude, lat = pos.coords.latitude, acc = pos.coords.accuracy;
    if (!locMarker) {
      var dot = document.createElement("div");
      dot.style.cssText = "width:16px;height:16px;border-radius:50%;background:#1a6bff;border:2px solid #fff;box-shadow:0 0 4px rgba(0,0,0,.4);";
      locMarker = new maplibregl.Marker({ element: dot }).setLngLat([lng, lat]).addTo(map);
    } else {
      locMarker.setLngLat([lng, lat]);
    }
    if (map.getSource("loc-accuracy")) {
      map.getSource("loc-accuracy").setData({ type: "FeatureCollection", features: [accuracyPolygon(lng, lat, acc)] });
    }
    if (following) map.panTo([lng, lat]);
  }

  function onPositionError(err) {
    stopLocating();
    // PERMISSION_DENIED is usually a saved "Don't Allow" — the browser will
    // not re-prompt, so the user must re-enable it in site settings. A
    // non-HTTPS page can never get location at all.
    var msg;
    if (err.code === 1) {
      if (location.protocol !== "https:" && location.hostname !== "localhost" && location.hostname !== "127.0.0.1") {
        msg = "This page is not served over HTTPS, so the browser blocks location. Open the deployed HTTPS site instead of a local file or HTTP address.";
      } else {
        msg = "Location permission was denied for this site, and the browser will not ask again. Re-enable it in your browser's site settings for this site (on iPhone: Settings > Safari > Location, or the share / lock menu > Website Settings), then tap Locate again.";
      }
    } else if (err.code === 2) {
      msg = "Position unavailable. Try again outside with a clearer view of the sky.";
    } else {
      msg = "Location timed out. Try again.";
    }
    alert("Could not get your location: " + msg);
  }

  locateBtn.addEventListener("click", function () {
    // Tapping while following turns location off entirely (stops the
    // watch, removes the dot, and saves the preference off so it does
    // not auto-resume). Tapping while off starts it; tapping after a
    // manual drag resumes following.
    if (locating && following) {
      stopLocating();
      return;
    }
    if (!locating) {
      startLocating();
    }
    following = true;
    locateBtn.setAttribute("aria-label", "Following location"); locateBtn.title = "Following location";
    locateBtn.classList.add("active");
    if (userLocation) {
      map.flyTo({ center: userLocation, zoom: Math.max(map.getZoom(), 17) });
    }
  });

  // If the user left location on and the browser still grants permission,
  // resume following without asking again. If permission is only "prompt"
  // (e.g. local file:// pages, which never remember grants), wait for a tap.
  try {
    if (localStorage.getItem("rhinebeck-locate-enabled") === "1" && navigator.permissions && navigator.permissions.query) {
      navigator.permissions.query({ name: "geolocation" }).then(function (result) {
        if (result.state === "granted") startLocating();
      }).catch(function () {});
    }
  } catch (e) {}

  // Dragging the map manually pauses following but keeps the dot updating.
  map.on("dragstart", function () {
    if (locating && following) {
      following = false;
      locateBtn.setAttribute("aria-label", "Follow me"); locateBtn.title = "Follow me";
      locateBtn.classList.remove("active");
    }
  });

  // Collapsible panel: on mobile the panel can cover the map, so it can be
  // hidden entirely and reopened from the map. Hiding slides the panel
  // away (width on desktop, height on mobile) instead of vanishing.
  // The hide slide is deliberately slow (.8s) so the map's growth tracks
  // it gradually instead of lurching; showing stays fast (.3s).
  function syncMapDuringTransition(ms) {
    var start = performance.now();
    function frame(now) {
      map.resize();
      if (now - start < (ms || 400)) requestAnimationFrame(frame);
    }
    requestAnimationFrame(frame);
  }
  // Once the SIZE slide finishes, drop the collapsed panel from
  // layout/tab order. Only the width (desktop) or max-height (mobile)
  // finish counts: opacity finishes first (.25s), and acting on it would
  // cut the slide short and jump the map the remaining distance.
  panel.addEventListener("transitionend", function (e) {
    if (panel.classList.contains("collapsed") && (e.propertyName === "width" || e.propertyName === "max-height")) panel.classList.add("hidden");
    map.resize();
  });
  var pendingDismissAction = null; // action to run after save/discard in unsaved dialog

  function doHidePanel() {
    // Fully dismissing the panel also deselects the parcel (and segment
    // or ramp), so no highlight lingers on the map. This does NOT run
    // when the panel still shows the parcel's segment list: going back
    // to that list uses selectParcel, which never calls this. It also
    // does not run before the unsaved-changes dialog: hidePanel only
    // stores this as the pending action, so the selection survives until
    // Save or Discard.
    selectedGrid = null;
    selectedSegmentId = null;
    selectedRampId = null;
    renderLayer();
    panel.classList.add("collapsed");
    syncMapDuringTransition(900);
  }
  function hidePanel() {
    // Intercept dismissal when the assessment form has unsaved changes.
    if (hasUnsavedChanges()) {
      pendingDismissAction = doHidePanel;
      showUnsavedDialog();
      return;
    }
    doHidePanel();
  }
  function showUnsavedDialog() {
    var dlg = document.getElementById("unsavedDialog");
    if (dlg) dlg.hidden = false;
  }
  function hideUnsavedDialog() {
    var dlg = document.getElementById("unsavedDialog");
    if (dlg) dlg.hidden = true;
  }
  // Clear-confirmation dialog (styled like the Unsaved Changes dialog,
  // not the native browser popup). pendingClearId holds the segment or
  // ramp being cleared while the dialog is open; pendingClearKind says
  // which (default "segment").
  var pendingClearId = null;
  var pendingClearKind = "segment";
  function showClearDialog(id) {
    pendingClearId = id;
    var dlg = document.getElementById("clearDialog");
    if (dlg) dlg.hidden = false;
  }
  function hideClearDialog() {
    var dlg = document.getElementById("clearDialog");
    if (dlg) dlg.hidden = true;
  }
  // Run proceed() immediately, or prompt to save/discard first when the
  // assessment form is dirty. Used for any navigation that would replace
  // the form (tapping another parcel/segment, search, Go button).
  function guardUnsavedChanges(proceed) {
    if (hasUnsavedChanges()) {
      pendingDismissAction = proceed;
      showUnsavedDialog();
      return;
    }
    proceed();
  }
  function showPanel() {
    panel.classList.remove("hidden");
    // Force a reflow so the slide-in animates instead of snapping.
    void panel.offsetWidth;
    panel.classList.remove("collapsed");
    syncMapDuringTransition();
  }
  panelToggle.addEventListener("click", hidePanel);

  // Toggle the "more below" indicator on the sticky form actions: show the
  // shadow/gradient while there's unscrolled content below, hide at the end.
  // Also mark when the panel has scrolled, so the sticky header bar gets
  // its drop shadow while content passes beneath it.
  function updateScrollFade() {
    var hasMore = panel.scrollHeight - panel.scrollTop - panel.clientHeight > 12;
    panel.classList.toggle("hasMoreBelow", hasMore);
    panel.classList.toggle("hasScrolled", panel.scrollTop > 0);
  }
  panel.addEventListener("scroll", updateScrollFade, { passive: true });
  // Re-check after the form renders or the panel resizes.
  new ResizeObserver(updateScrollFade).observe(panel);

  // Unsaved-changes dialog buttons.
  document.getElementById("unsavedCloseBtn").addEventListener("click", function () {
    hideUnsavedDialog();
    pendingDismissAction = null; // stay on the form, keep changes
  });
  document.getElementById("discardChangesBtn").addEventListener("click", function () {
    hideUnsavedDialog();
    formBaseline = null; // don't re-prompt
    var act = pendingDismissAction;
    pendingDismissAction = null;
    if (act) act();
  });
  document.getElementById("saveChangesBtn").addEventListener("click", function () {
    hideUnsavedDialog();
    var sb = document.getElementById("saveBtn");
    if (sb) sb.click();
    // pendingDismissAction runs after the save completes.
  });

  // Clear-confirmation dialog buttons.
  document.getElementById("clearConfirmBtn").addEventListener("click", function () {
    hideClearDialog();
    var id = pendingClearId;
    var kind = pendingClearKind;
    pendingClearId = null;
    pendingClearKind = "segment";
    if (id != null) {
      if (kind === "ramp") saveRampAssessment(id, null);
      else saveAssessment(id, null);
    }
  });
  ["clearCancelBtn", "clearCloseBtn"].forEach(function (btnId) {
    var b = document.getElementById(btnId);
    if (b) b.addEventListener("click", function () {
      hideClearDialog();
      pendingClearId = null; // stay on the form, keep the assessment
      pendingClearKind = "segment";
    });
  });

  // A photo delete changes the unit even though the assessment answers
  // did not, so the assessment's assessed_at moves to now — that is what
  // the "Last Updated" line shows. Best-effort: if the PATCH fails, the
  // local record still carries the new time and the next save
  // reconciles it. With no assessment row there is nothing to touch;
  // the line then falls back to the newest remaining photo.
  function touchAssessmentForPhotoDelete(kind, id) {
    var map = (kind === "ramp") ? rampAssessments : segAssessments;
    var a = map[id];
    if (!a) return;
    var now = new Date().toISOString();
    a.assessed_at = now;
    if (kind === "ramp") saveLocalRampAssessments(); else saveLocalAssessments();
    var saving = (kind === "ramp") ? rampSaving : supabaseSaving;
    if (!saving) return;
    var table = (kind === "ramp") ? "curb_ramp_assessments" : "segment_assessments";
    var key = (kind === "ramp") ? "ramp_id" : "segment_id";
    fetch(BASE + "/rest/v1/" + table + "?" + key + "=eq." + encodeURIComponent(id), {
      method: "PATCH",
      headers: apiHeaders(),
      body: JSON.stringify({ assessed_at: now })
    }).catch(function () {});
  }

  // Delete-photo confirmation dialog buttons. Deletion runs through the
  // edit session (password popup if not logged in) and executes right
  // away — it does not wait for the form's Save button.
  document.getElementById("photoDeleteConfirmBtn").addEventListener("click", function () {
    var d = pendingPhotoDelete;
    hidePhotoDeleteDialog();
    if (!d) return;
    requireEditSession("delete this photo", function () {
      deletePhotos(d.kind, [d.record]).then(function (ok) {
        if (ok) {
          setPhotosFor(d.kind, d.id, photosFor(d.kind, d.id).filter(function (r) { return r.storage_path !== d.record.storage_path; }));
          renderPhotoGrid();
          touchAssessmentForPhotoDelete(d.kind, d.id);
          renderLastUpdated(d.kind, d.id);
          setStatus("Photo deleted.", "ok");
        } else {
          setStatus("Could not delete the photo — check your connection and try again.", "err");
        }
      });
    });
  });
  ["photoDeleteCancelBtn", "photoDeleteCloseBtn"].forEach(function (btnId) {
    var b = document.getElementById(btnId);
    if (b) b.addEventListener("click", hidePhotoDeleteDialog);
  });

  // Swipe down to dismiss the panel on touch devices. Only triggers when the
  // panel is scrolled to the top so it doesn't fight with content scrolling.
  (function () {
    var startY = null;
    var panelEl = document.getElementById("panel");
    panelEl.addEventListener("touchstart", function (e) {
      if (e.touches.length === 1) startY = e.touches[0].clientY;
    }, { passive: true });
    panelEl.addEventListener("touchend", function (e) {
      if (startY === null) return;
      var endY = e.changedTouches[0].clientY;
      var dy = endY - startY;
      startY = null;
      // Swipe down > 80px while at the top of the panel = dismiss.
      if (dy > 80 && panelEl.scrollTop <= 0 && !panelEl.classList.contains("collapsed")) {
        hidePanel();
      }
    }, { passive: true });
  })();

  // Global controls (view toggle, filters, search, export) live in their
  // own pop-out panel so the side panel stays parcel-specific. The
  // Settings button on the map is always visible and toggles it.
  var globalBtn = document.getElementById("globalBtn");
  var globalPanel = document.getElementById("globalPanel");
  globalBtn.addEventListener("click", function () {
    var opening = globalPanel.classList.contains("hidden");
    globalPanel.classList.toggle("hidden");
    globalBtn.classList.toggle("active", opening);
    globalBtn.setAttribute("aria-label", opening ? "Hide survey options" : "Show survey options");
    globalBtn.title = opening ? "Hide survey options" : "Show survey options";
  });

  // Tapping anywhere outside the pop-out (and its button) dismisses it.
  document.addEventListener("click", function (e) {
    if (globalPanel.classList.contains("hidden")) return;
    if (globalPanel.contains(e.target) || globalBtn.contains(e.target)) return;
    globalPanel.classList.add("hidden");
    globalBtn.classList.remove("active");
    globalBtn.setAttribute("aria-label", "Show survey options");
    globalBtn.title = "Show survey options";
  });

  var parcels = []; // GeoJSON features
  var segments = []; // GeoJSON features: one per (parcel, street)
  var curbRamps = []; // GeoJSON features: Point at each ramp point (centroid of the stored box)
  var rampsByParcel = {}; // parcelgrid -> [ramp features]
  var rampById = {}; // ramp id -> feature
  var rampAssessments = {}; // ramp id -> {pass, priority_fix, notes, assessed_at, source}
  var rampSaving = false; // true once the curb_ramp_assessments table answers
  var segmentsByParcel = {}; // parcelgrid -> [segment features]
  var segmentById = {}; // segment id -> feature
  var segAssessments = {}; // segment id -> {condition, surface, issues, priority_fix, notes, assessed_at, source}
  var supabaseSaving = false;
  // Photos on assessments (v132 sidewalks, v133 ramps too). One Storage
  // bucket "sidewalk-photos"; one photo table per survey kind. The caps
  // are the free-tier budget: at ~200 KB a full photo, 1 GB of storage
  // holds ~5,000 photos, and 5 GB of monthly egress is ~25,000
  // full-photo views — the app only ever downloads thumbnails in lists,
  // full images load when tapped.
  var PHOTO_BUCKET = "sidewalk-photos";
  var PHOTO_MAX = 4; // per segment or ramp
  var PHOTO_FULL_MAX = 1200; // px, longest side of the stored full image
  var PHOTO_THUMB_MAX = 400; // px, longest side of the list thumbnail
  var photosAvailable = false; // true once the segment photos table answers
  var rampPhotosAvailable = false; // true once the ramp photos table answers
  var photosBySegment = {}; // segment id -> [{storage_path, thumb_path, uploaded_at}]
  var photosByRamp = {}; // ramp id -> [{storage_path, thumb_path, uploaded_at}]
  var pendingPhotos = []; // newly picked, resized, not yet uploaded: {fullBlob, thumbBlob, previewUrl}
  var pendingPhotoDelete = null; // {kind, id, record} awaiting confirm in the delete dialog
  var lightboxPhotos = []; // [{src, uploadedAt}] for the open form, in row order
  var lightboxIndex = 0; // position in lightboxPhotos
  var segmentsLoaded = false;
  // Parcels are always displayed and always selectable. The Sidewalks
  // layer (colored segment lines) is toggleable from the Settings pop-out
  // and defaults to on. Unassessed segment lines are hidden by default;
  // a Settings toggle shows them.
  var showSidewalks = true;
  var swShowAssessed = true;
  var swShowUnassessed = false;
  var swPriorityFlags = true;
  var swCurbRamps = true;
  var showParcels = true;
  var pShowAssessed = true;
  var pShowUnassessed = true;
  var selectedGrid = null;
  var selectedSegmentId = null;
  var selectedRampId = null;
  var selectedCondition = null; // condition picked in the form (1-5), null = none
  var selectedRampPass = null; // ramp Yes/No answer picked in the form, null = unanswered
  var formBaseline = null; // saved form state for unsaved-changes detection

  var statsEl = document.getElementById("stats");
  var panelEl = document.getElementById("parcelPanel");
  var bannerEl = document.getElementById("banner");
  var loadingEl = document.getElementById("loading");

  function showBanner(html) {
    bannerEl.style.display = "block";
    bannerEl.innerHTML = html;
  }

  function apiHeaders() {
    var h = { apikey: KEY, "Content-Type": "application/json" };
    if (editAccessToken) h.Authorization = "Bearer " + editAccessToken;
    return h;
  }

  // Fetch all rows from a PostgREST table, following offset pagination.
  function fetchAll(path) {
    var out = [];
    var offset = 0;
    function page() {
      var sep = path.indexOf("?") === -1 ? "?" : "&";
      return fetch(BASE + path + sep + "limit=1000&offset=" + offset, { headers: apiHeaders() })
        .then(function (res) {
          if (!res.ok) throw new Error("HTTP " + res.status);
          return res.json();
        })
        .then(function (rows) {
          out = out.concat(rows);
          if (rows.length === 1000) {
            offset += 1000;
            return page();
          }
          return out;
        });
    }
    return page();
  }

  function loadLocalAssessments() {
    try {
      return JSON.parse(localStorage.getItem("rhinebeck-segment-assessments") || "{}");
    } catch (e) {
      return {};
    }
  }

  function saveLocalAssessments() {
    var local = {};
    Object.keys(segAssessments).forEach(function (id) {
      if (segAssessments[id].source === "local") local[id] = segAssessments[id];
    });
    localStorage.setItem("rhinebeck-segment-assessments", JSON.stringify(local));
  }

  function loadLocalRampAssessments() {
    try {
      return JSON.parse(localStorage.getItem("rhinebeck-ramp-assessments") || "{}");
    } catch (e) {
      return {};
    }
  }

  function saveLocalRampAssessments() {
    var local = {};
    Object.keys(rampAssessments).forEach(function (id) {
      if (rampAssessments[id].source === "local") local[id] = rampAssessments[id];
    });
    localStorage.setItem("rhinebeck-ramp-assessments", JSON.stringify(local));
  }

  // Parcels: blue outline always. Selected parcel gets a light blue fill
  // (keeping the usual blue border). All other parcels, assessed or not,
  // stay visually unfilled (1% opacity keeps the fill layer tappable).
  function styleFor(feature) {
    var isSelected = feature.properties.parcelgrid === selectedGrid;
    return {
      color: "#3388ff",
      weight: isSelected ? 3 : 1
    };
  }

  function parcelFillFor(feature) {
    var grid = feature.properties.parcelgrid;
    if (grid === selectedGrid) return { fillColor: "#93c5fd", fillOpacity: 0.45 };
    return { fillColor: "#3388ff", fillOpacity: 0.01 };
  }

  // Segment lines: condition color when assessed, gray when not.
  // No Sidewalk (dotted) and Not Assessed (solid) share the same gray;
  // the dotted line is slightly thicker (3px vs 2.5px, 6px vs 5px
  // when selected).
  function segmentStyleFor(feature) {
    var a = segAssessments[feature.properties.id];
    var isSelected = feature.properties.id === selectedSegmentId;
    if (a && CONDITION_COLORS[a.condition] != null) {
      // No Sidewalk (0) renders dotted at 3px; assessed conditions at 4px.
      if (a.condition === 0) return { color: CONDITION_COLORS[0], width: isSelected ? 6 : 3 };
      return { color: CONDITION_COLORS[a.condition], width: isSelected ? 7 : 4 };
    }
    return { color: "#6b7280", width: isSelected ? 5 : 2.5 };
  }

  function renderStats() {
    var counts = { 0: 0, 1: 0, 2: 0, 3: 0, 4: 0 };
    var assessed = 0;
    Object.keys(segAssessments).forEach(function (id) {
      var c = segAssessments[id].condition;
      if (counts.hasOwnProperty(c)) {
        counts[c] += 1;
        assessed += 1;
      }
    });
    var parts = ["<b>" + segments.length + "</b> sidewalk segments", "<b>" + assessed + "</b> assessed"];
    [4, 3, 2, 1].forEach(function (c) {
      parts.push(
        '<span><span class="dot" style="background:' + CONDITION_COLORS[c] + '"></span>' +
        CONDITION_LABELS[c] + ": <b>" + counts[c] + "</b></span>"
      );
    });
    if (counts[0] > 0) {
      parts.push(
        '<span>' + conditionDot(0, "dot") +
        "No Sidewalk: <b>" + counts[0] + "</b></span>"
      );
    }
    statsEl.innerHTML = parts.join('<span class="statDiv"></span>');
  }

  // Parcels shown under the current filter: a parcel shows when it has at
  // least one segment matching the filter (or, for "Not assessed", when
  // none of its segments are assessed — including parcels with no segments).
  function visibleFeatures() {
    return parcels.filter(function (f) {
      var segs = segmentsByParcel[f.properties.parcelgrid] || [];
      var hasAssessed = segs.some(function (s) { return !!segAssessments[s.properties.id]; });
      if (hasAssessed) return pShowAssessed;
      return pShowUnassessed;
    });
  }

  // Point halfway along a LineString by distance (not the middle vertex,
  // which can sit far from the visual middle on unevenly split lines).
  function lineMidpoint(coords) {
    var total = 0, lens = [];
    for (var i = 1; i < coords.length; i++) {
      var dx = coords[i][0] - coords[i - 1][0], dy = coords[i][1] - coords[i - 1][1];
      var d = Math.sqrt(dx * dx + dy * dy);
      lens.push(d); total += d;
    }
    if (!total) return coords[coords.length - 1];
    var half = total / 2, acc = 0;
    for (var i = 1; i < coords.length; i++) {
      if (acc + lens[i - 1] >= half) {
        var t = lens[i - 1] ? (half - acc) / lens[i - 1] : 0;
        return [coords[i - 1][0] + (coords[i][0] - coords[i - 1][0]) * t, coords[i - 1][1] + (coords[i][1] - coords[i - 1][1]) * t];
      }
      acc += lens[i - 1];
    }
    return coords[coords.length - 1];
  }

  // Ramp marker features, rebuilt on every render so an assessed ramp
  // recolors immediately after a save or clear. The "color" property
  // ("yes" when the answer is Yes, "fail" when No, "" when unassessed)
  // drives the layer's icon-image match expression.
  function buildCurbRampFeatures() {
    return curbRamps.map(function (f) {
      var a = rampAssessments[f.properties.id];
      var color = "";
      if (a && typeof a.pass === "boolean") {
        color = a.pass ? "yes" : "fail";
      }
      return { type: "Feature", properties: { id: f.properties.id, parcelgrid: f.properties.parcelgrid, color: color }, geometry: f.geometry };
    });
  }

  // Street name without the duplicate-segment suffix ("MONTGOMERY ST 2"
  // is the same road as "MONTGOMERY ST") or a trailing direction ("N").
  function baseStreetName(name) {
    return String(name || "").replace(/ (2|3|N)$/, "");
  }

  // Distance in degrees from a point to one segment of a LineString.
  function pointToSegmentDistance(pt, a, b) {
    var dx = b[0] - a[0], dy = b[1] - a[1];
    var len2 = dx * dx + dy * dy;
    var t = len2 ? ((pt[0] - a[0]) * dx + (pt[1] - a[1]) * dy) / len2 : 0;
    t = Math.max(0, Math.min(1, t));
    var px = a[0] + t * dx, py = a[1] + t * dy;
    var ddx = pt[0] - px, ddy = pt[1] - py;
    return Math.sqrt(ddx * ddx + ddy * ddy);
  }

  // Distance in degrees from a point to a LineString (min over segments).
  function pointToLineDistance(pt, coords) {
    var best = Infinity;
    for (var i = 1; i < coords.length; i++) {
      var d = pointToSegmentDistance(pt, coords[i - 1], coords[i]);
      if (d < best) best = d;
    }
    return best;
  }

  // The corner street pair for a ramp, derived at render from the
  // sidewalk segments: the streets whose frontage lines run through the
  // ramp point. The curb_ramps table stores no street name, so the label
  // comes from geometry. Any segment in the village counts, not just the
  // parcel's own — 13 ramps sit on parcels with no segments of their own
  // (their corner is defined by neighbouring frontages). Two streets at
  // a corner ("MILL ST × SOUTH ST"), one for a mid-block ramp, and the
  // closest street however far when the ramp sits off every frontage.
  // Verified against live data Dec 1, 2026: 93 two-street, 15
  // one-street, 0 unlabeled out of 108 ramps.
  function rampBaseLabel(ramp) {
    if (!segments.length) return "Curb Ramp";
    var pt = ramp.geometry.coordinates;
    var scored = segments.map(function (s) {
      return { name: baseStreetName(s.properties.street_name), d: pointToLineDistance(pt, s.geometry.coordinates) };
    }).sort(function (a, b) { return a.d - b.d; });
    var d1 = scored[0].d;
    var near = [];
    scored.forEach(function (s) {
      if (s.d < d1 + 0.0001 && s.d < 0.0005 && near.indexOf(s.name) === -1) near.push(s.name);
    });
    if (near.length >= 2) return near[0] + " × " + near[1];
    if (near.length === 1) return near[0];
    return scored[0].name;
  }

  // The panel label for a ramp: the base street label, numbered when
  // the parcel has two or more ramps on the same road. Two ramps with
  // no cross road derive the same single-street label, so the panel
  // would show two identical rows — the number (1, 2, 3, in ramp-id
  // order) tells them apart. A ramp whose label is unique on its
  // parcel keeps the plain label.
  function rampStreetLabel(ramp) {
    var base = rampBaseLabel(ramp);
    var siblings = (rampsByParcel[ramp.properties.parcelgrid] || [])
      .filter(function (f) { return rampBaseLabel(f) === base; })
      .sort(function (a, b) { return a.properties.id - b.properties.id; });
    if (siblings.length < 2) return base;
    var idx = siblings.findIndex(function (f) { return f.properties.id === ramp.properties.id; });
    return base + " " + (idx + 1);
  }

  function renderLayer() {
    if (!map.getSource("parcels")) return; // map style not loaded yet; the load handler re-renders
    var feats = visibleFeatures().map(function (f) {
      var s = styleFor(f);
      var fill = parcelFillFor(f);
      var props = Object.assign({}, f.properties, {
        fillColor: fill.fillColor, fillOpacity: fill.fillOpacity,
        lineColor: s.color,
        lineWidth: s.weight
      });
      return { type: "Feature", properties: props, geometry: f.geometry };
    });
    map.getSource("parcels").setData({ type: "FeatureCollection", features: feats });
    // Segments: visible only when the Sidewalks layer is on, and only
    // Sidewalk visibility is independent of parcel visibility.
    // Sidewalk checkboxes: Assessed / Not Assessed.
    if (map.getSource("segments")) {
      var visibleSegs = (showSidewalks ? segments : [])
        .filter(function (f) {
          var assessed = !!segAssessments[f.properties.id];
          if (assessed) return swShowAssessed;
          return swShowUnassessed;
        });
      var segFeats = visibleSegs
        .map(function (f) {
          var s = segmentStyleFor(f);
          var props = Object.assign({}, f.properties, { lineColor: s.color, lineWidth: s.width, dotted: (segAssessments[f.properties.id] && segAssessments[f.properties.id].condition === 0) ? 1 : 0 });
          return { type: "Feature", properties: props, geometry: f.geometry };
        });
      map.getSource("segments").setData({ type: "FeatureCollection", features: segFeats });
      // Priority flags follow the same visibility as the lines: only
      // segments currently shown can carry a flag, so unchecking
      // Assessed hides their flags too.
      if (map.getSource("priority-flags")) {
        var flagFeats = visibleSegs
          .filter(function (f) {
            var a = segAssessments[f.properties.id];
            return a && a.priority_fix && f.geometry && f.geometry.type === "LineString" && f.geometry.coordinates.length >= 2;
          })
          .map(function (f) {
            return { type: "Feature", properties: { id: f.properties.id }, geometry: { type: "Point", coordinates: lineMidpoint(f.geometry.coordinates) } };
          });
        map.getSource("priority-flags").setData({ type: "FeatureCollection", features: flagFeats });
      }
    }
    if (map.getLayer("parcels-fill")) {
      map.setLayoutProperty("parcels-fill", "visibility", showParcels ? "visible" : "none");
    }
    if (map.getLayer("parcels-line")) {
      map.setLayoutProperty("parcels-line", "visibility", showParcels ? "visible" : "none");
    }
    if (map.getLayer("segments-line")) {
      map.setLayoutProperty("segments-line", "visibility", showSidewalks ? "visible" : "none");
    }
    if (map.getLayer("segments-line-dotted")) {
      map.setLayoutProperty("segments-line-dotted", "visibility", showSidewalks ? "visible" : "none");
    }
    if (map.getLayer("segments-hit")) {
      map.setLayoutProperty("segments-hit", "visibility", showSidewalks ? "visible" : "none");
    }
    if (map.getLayer("priority-flags")) {
      map.setLayoutProperty("priority-flags", "visibility", (showSidewalks && swPriorityFlags) ? "visible" : "none");
    }
    // Curb ramp markers: toggled from Settings → Sidewalks.
    if (map.getSource("curb-ramps")) {
      map.getSource("curb-ramps").setData({ type: "FeatureCollection", features: buildCurbRampFeatures() });
    }
    if (map.getLayer("curb-ramps-marker")) {
      map.setLayoutProperty("curb-ramps-marker", "visibility", swCurbRamps ? "visible" : "none");
    }
    // Ramp priority flags: one red flag at every priority-fix ramp.
    // They follow the ramp markers (Curb Ramps toggle) and the Priority
    // Fixes toggle, like the sidewalk flags follow the Sidewalks layer
    // and the same toggle.
    if (map.getSource("ramp-priority-flags")) {
      var rampFlagFeats = curbRamps
        .filter(function (f) {
          var a = rampAssessments[f.properties.id];
          return a && a.priority_fix;
        })
        .map(function (f) {
          return { type: "Feature", properties: { id: f.properties.id }, geometry: f.geometry };
        });
      map.getSource("ramp-priority-flags").setData({ type: "FeatureCollection", features: rampFlagFeats });
    }
    if (map.getLayer("ramp-priority-flags")) {
      map.setLayoutProperty("ramp-priority-flags", "visibility", (swCurbRamps && swPriorityFlags) ? "visible" : "none");
    }
    renderStats();
  }

  // The Sidewalks layer (segment lines) is toggleable from the Survey
  // Options pop-out. Parcels are always on. Sidewalks needs the
  // segments table; if it failed to load, the button is hidden and the
  // layer stays off.
  function setLayer(which, on) {
    if (which !== "sidewalks") return;
    if (on && !segmentsLoaded) return;
    showSidewalks = on;
    renderLayer();
  }

  // Bounding box of GeoJSON features as [[minLng, minLat], [maxLng, maxLat]].
  function boundsOfFeatures(features) {
    var minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    function walk(coords) {
      if (typeof coords[0] === "number") {
        if (coords[0] < minX) minX = coords[0];
        if (coords[0] > maxX) maxX = coords[0];
        if (coords[1] < minY) minY = coords[1];
        if (coords[1] > maxY) maxY = coords[1];
      } else {
        coords.forEach(walk);
      }
    }
    features.forEach(function (f) { walk(f.geometry.coordinates); });
    return [[minX, minY], [maxX, maxY]];
  }

  // Mobile sticky header title (the address). The content h2 is hidden
  // on mobile, so the header bar carries the title there; on desktop
  // this element is hidden and the h2 shows instead.
  function setPanelHeaderTitle(text) {
    var t = document.getElementById("panelHeaderTitle");
    if (t) t.textContent = text || "";
  }

  // Panel title for a parcel: its address, else the street name(s) of its
  // sidewalk segments (or the one street a form is about), else the old
  // "No address on file". Display only — the database is untouched.
  function parcelDisplayTitle(props, streetText) {
    if (props && props.address) return props.address;
    if (streetText) return streetText;
    return "No address on file";
  }

  // Parcel panel: parcel details plus the list of its sidewalk segments.
  // Tapping a segment opens that segment's assessment form.
  function selectParcel(grid) {
    selectedGrid = grid;
    selectedSegmentId = null;
    selectedRampId = null;
    // Remove back button when showing parcel list
    var oldBack = document.getElementById("backBtn");
    if (oldBack) oldBack.remove();
    if (panel.classList.contains("hidden")) showPanel();
    if (typeof closeSuggestions === "function") closeSuggestions();
    renderLayer();
    var feature = null;
    for (var i = 0; i < parcels.length; i++) {
      if (parcels[i].properties.parcelgrid === grid) { feature = parcels[i]; break; }
    }
    if (!feature) return;
    var props = feature.properties;
    var segs = segmentsByParcel[grid] || [];
    var streetText = segs.map(function (s) { return s.properties.street_name; })
      .filter(function (st, i, arr) { return st && arr.indexOf(st) === i; }).join(", ");
    var panelTitle = parcelDisplayTitle(props, streetText);
    setPanelHeaderTitle(panelTitle);
    var listHtml = segs.length ? segs.map(function (s) {
      var sa = segAssessments[s.properties.id];
      var status;
      if (sa && sa.condition === 0) {
        status = conditionDot(0, "segDot") + 'No Sidewalk';
      } else if (sa && CONDITION_COLORS[sa.condition] != null) {
        status = '<span class="segDot" style="background:' + CONDITION_COLORS[sa.condition] + '"></span>' + CONDITION_LABELS[sa.condition];
      } else {
        status = '<span class="segDot" style="background:#4b5563"></span>Not Assessed';
      }
      return '<button type="button" class="segRow" data-segment="' + s.properties.id + '"><span>' + escapeHtml(s.properties.street_name) + "</span><span>" + photoBadge("segment", s.properties.id) + status + "</span></button>";
    }).join("") : '<p class="segEmpty">No sidewalk segments — this parcel does not front a street in the county roads data.</p>';
    // Curb Ramps: one row per ramp on the parcel, same styling as the
    // sidewalk rows (status dot + three-question summary). Only parcels
    // with a ramp get the section.
    var ramps = rampsByParcel[grid] || [];
    var rampListHtml = ramps.map(function (r) {
      var ra = rampAssessments[r.properties.id];
      var status = rampRowStatus(ra);
      return '<button type="button" class="segRow" data-ramp="' + r.properties.id + '"><span>' + escapeHtml(rampStreetLabel(r)) + "</span><span>" + photoBadge("ramp", r.properties.id) + status + "</span></button>";
    }).join("");
    panelEl.innerHTML =
      "<h2>" + escapeHtml(panelTitle) + "</h2>" +
      '<div class="meta">Parcel: ' + escapeHtml(props.printkey || grid) +
      "<br>Grid ID: " + escapeHtml(grid) +
      ((props.address_count > 1 && props.addresses)
        ? "<br><details><summary>All " + props.address_count + " addresses</summary>" + escapeHtml(props.addresses) + "</details>"
        : "") +
      "</div>" +
      "<label>Sidewalks</label>" +
      listHtml +
      (ramps.length ? "<label>Curb Ramps</label>" + rampListHtml : "");
    panelEl.querySelectorAll(".segRow[data-segment]").forEach(function (btn) {
      btn.addEventListener("click", function () {
        var sid = parseInt(btn.getAttribute("data-segment"), 10);
        guardUnsavedChanges(function () { selectSegment(sid); });
      });
    });
    panelEl.querySelectorAll(".segRow[data-ramp]").forEach(function (btn) {
      btn.addEventListener("click", function () {
        var rid = parseInt(btn.getAttribute("data-ramp"), 10);
        guardUnsavedChanges(function () { selectRamp(rid); });
      });
    });
    // Zoom to the parcel.
    map.fitBounds(boundsOfFeatures([feature]), { padding: 60, maxZoom: 19 });
  }

  // Segment panel: the assessment form for one sidewalk segment.
  function selectSegment(id) {
    var seg = segmentById[id];
    if (!seg) return;
    selectedSegmentId = id;
    selectedRampId = null;
    var grid = seg.properties.parcelgrid;
    selectedGrid = grid;
    if (panel.classList.contains("hidden")) showPanel();
    if (typeof closeSuggestions === "function") closeSuggestions();
    renderLayer();
    var parcelProps = null;
    for (var i = 0; i < parcels.length; i++) {
      if (parcels[i].properties.parcelgrid === grid) { parcelProps = parcels[i].properties; break; }
    }
    var a = segAssessments[id] || {};
    var panelTitle = parcelDisplayTitle(parcelProps, seg.properties.street_name);
    setPanelHeaderTitle(panelTitle);
    // Back button goes in the header next to Hide
    var panelHeader = document.getElementById("panelHeader");
    var oldBack = document.getElementById("backBtn");
    if (oldBack) oldBack.remove();
    var backBtnEl = document.createElement("button");
    backBtnEl.type = "button";
    backBtnEl.className = "btn secondary";
    backBtnEl.id = "backBtn";
    backBtnEl.innerHTML = "\u2190 <span class=\"backFull\">All sidewalks on parcel</span><span class=\"backShort\">Parcel</span>";
    // After the title, before Hide — title left, buttons right on mobile.
    panelHeader.insertBefore(backBtnEl, document.getElementById("panelToggle"));
    backBtnEl.addEventListener("click", function () {
      guardUnsavedChanges(function () { selectParcel(grid); });
    });
    panelEl.innerHTML =
      "<h2>" + escapeHtml(panelTitle) + "</h2>" +
      '<div class="meta">Sidewalk on ' + escapeHtml(seg.properties.street_name) +
      "<br>Parcel: " + escapeHtml((parcelProps && parcelProps.printkey) || grid) + "</div>" +
      '<label>Condition</label>' +
      '<div class="condRow">' +
      [4, 3, 2, 1, 0].map(function (n) {
        var label = n === 0 ? "—" : n;
        return '<div class="condItem"><button type="button" class="condBox' + (String(a.condition) === String(n) ? " selected" : "") + '" data-condition="' + n + '" style="background:' + CONDITION_COLORS[n] + ';color:' + CONDITION_TEXT_COLORS[n] + '">' + label + "</button><span class=\"condLabel\">" + CONDITION_LABELS[n] + "</span></div>";
      }).join("") +
      "</div>" +
      '<label>Surface (tap at least one)</label>' +
      optionGroup("surface", SURFACES, a.surface, "surfaceBox") +
      '<label>Issues (tap all that apply)</label>' +
      optionGroup("issue", ISSUES, a.issues, "issueBox") +
      '<label>Priority</label>' +
      '<div class="optRow">' +
      '<button type="button" class="priorityCheck' + (a.priority_fix ? " checked" : "") + '" id="priorityBox" aria-pressed="' + (a.priority_fix ? "true" : "false") + '">' +
      '<span class="checkBox"><svg viewBox="0 0 16 16" width="14" height="14"><path d="M3 8.5l3.2 3.2L13 5" fill="none" stroke="#fff" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"/></svg></span>' +
      'Priority Fix</button>' +
      "</div>" +
      (photosAvailable ?
        '<label>Photos</label>' +
        '<div id="photoGrid" class="photoGrid"></div>' +
        '<input type="file" id="photoInput" accept="image/*" multiple hidden>' : "") +
      '<label for="notesInput" id="notesLabel">Notes</label>' +
      '<textarea id="notesInput" placeholder="sidewalk notes ..."></textarea>' +
      '<div id="lastUpdated" class="lastUpdated"></div>' +
      '<button class="btn danger-outline clearFlowBtn" id="clearBtnFlow" type="button">Clear Assessment</button>' +
      '<div class="formActions">' +
      '<button class="btn" id="saveBtn" type="button">Save</button> ' +
      '<button class="btn danger-outline clearFooterBtn" id="clearBtn" type="button">Clear</button>' +
      '<div id="saveStatus"></div>' +
      '</div>';
    document.getElementById("notesInput").value = a.notes || "";
    document.getElementById("notesInput").addEventListener("input", updateSaveState);
    var saveBtn = document.getElementById("saveBtn");
    // Condition starts at the saved value (if any); Save stays disabled
    // until a condition is picked and, except for No Sidewalk, at least
    // one surface is picked.
    var condNum = Number(a.condition);
    selectedCondition = (condNum >= 0 && condNum <= 4) ? condNum : null;
    selectedRampPass = null;
    updateSaveState();
    updateNotesLabel();
    captureFormBaseline(a);
    // Photos: fresh staging for this segment; render saved + pending.
    pendingPhotos = [];
    if (photosAvailable) {
      renderPhotoGrid();
      var photoInput = document.getElementById("photoInput");
      if (photoInput) photoInput.addEventListener("change", onPhotoPicked);
    }
    renderLastUpdated("segment", id);
    updateScrollFade();
    document.querySelectorAll(".condBox").forEach(function (btn) {
      btn.addEventListener("click", function () {
        selectedCondition = parseInt(btn.getAttribute("data-condition"), 10);
        document.querySelectorAll(".condBox").forEach(function (b) { b.classList.remove("selected"); });
        btn.classList.add("selected");
        // Disable Surface/Issues when "No Sidewalk" is picked, but keep
        // Priority Fix and Notes enabled.
        var noSidewalk = selectedCondition === 0;
        document.querySelectorAll('.optBox[data-name="surface"], .optBox[data-name="issue"]').forEach(function (b) {
          b.classList.toggle("disabled", noSidewalk);
          if (noSidewalk) b.classList.remove("selected");
        });
        updateSaveState();
      });
    });
    document.querySelectorAll(".optBox").forEach(function (btn) {
      btn.addEventListener("click", function () {
        btn.classList.toggle("selected");
        updateSaveState();
      });
    });
    var priorityBtn = document.getElementById("priorityBox");
    if (priorityBtn) {
      priorityBtn.addEventListener("click", function () {
        var on = priorityBtn.classList.toggle("checked");
        priorityBtn.setAttribute("aria-pressed", on ? "true" : "false");
        updateSaveState();
        updateNotesLabel();
      });
    }
    saveBtn.addEventListener("click", function () {
      // Nothing changed since the form opened (same answers, no new
      // photos): there is nothing to write, so don't bump Last Updated —
      // just go back to the parcel list like a successful save.
      if (!hasUnsavedChanges()) {
        var seg0 = segmentById[id];
        if (pendingDismissAction) { var act0 = pendingDismissAction; pendingDismissAction = null; act0(); }
        else if (seg0) selectParcel(seg0.properties.parcelgrid);
        return;
      }
      requireEditSession("save this assessment", function () {
        var surface = selectedValues("surface");
        var issues = selectedValues("issue");
        var priorityFix = document.getElementById("priorityBox").classList.contains("checked");
        var notes = document.getElementById("notesInput").value.trim();
        saveAssessment(id, selectedCondition, surface, issues, priorityFix, notes);
      });
    });
    ["clearBtn", "clearBtnFlow"].forEach(function (btnId) {
      var cb = document.getElementById(btnId);
      if (cb) cb.addEventListener("click", function () {
        requireEditSession("clear this assessment", function () {
          if (segAssessments[id]) {
            // Destructive: confirm via the styled dialog, not the native popup.
            showClearDialog(id);
          } else {
            resetForm();
          }
        });
      });
    });
    // Zoom to the segment.
    map.fitBounds(boundsOfFeatures([seg]), { padding: 60, maxZoom: 19 });
  }

  // Ramp panel: the assessment form for one curb ramp. Mirrors the
  // segment form, but three condition levels, no Surface (ramps are
  // concrete), and the ramp-specific issue list. Same edit gating
  // (password popup only on Save/Clear) and the same Priority Fix
  // requires-a-note rule as the sidewalk form.
  function selectRamp(id) {
    var ramp = rampById[id];
    if (!ramp) return;
    selectedRampId = id;
    selectedSegmentId = null;
    var grid = ramp.properties.parcelgrid;
    selectedGrid = grid;
    if (panel.classList.contains("hidden")) showPanel();
    if (typeof closeSuggestions === "function") closeSuggestions();
    renderLayer();
    var parcelProps = null;
    for (var i = 0; i < parcels.length; i++) {
      if (parcels[i].properties.parcelgrid === grid) { parcelProps = parcels[i].properties; break; }
    }
    var a = rampAssessments[id] || {};
    var panelTitle = parcelDisplayTitle(parcelProps, rampStreetLabel(ramp));
    setPanelHeaderTitle(panelTitle);
    // Back button goes in the header next to Hide
    var panelHeader = document.getElementById("panelHeader");
    var oldBack = document.getElementById("backBtn");
    if (oldBack) oldBack.remove();
    var backBtnEl = document.createElement("button");
    backBtnEl.type = "button";
    backBtnEl.className = "btn secondary";
    backBtnEl.id = "backBtn";
    backBtnEl.innerHTML = "\u2190 <span class=\"backFull\">Back to parcel</span><span class=\"backShort\">Parcel</span>";
    // After the title, before Hide — title left, buttons right on mobile.
    panelHeader.insertBefore(backBtnEl, document.getElementById("panelToggle"));
    backBtnEl.addEventListener("click", function () {
      guardUnsavedChanges(function () { selectParcel(grid); });
    });
    panelEl.innerHTML =
      "<h2>" + escapeHtml(panelTitle) + "</h2>" +
      '<div class="meta">Curb ramp on ' + escapeHtml(rampStreetLabel(ramp)) +
      "<br>Parcel: " + escapeHtml((parcelProps && parcelProps.printkey) || grid) + "</div>" +
      '<label class="qLabel">' + escapeHtml(RAMP_QUESTION) + '</label>' +
      '<div class="ynRow">' +
      '<button type="button" class="ynBtn yes' + (a.pass === true ? " selected" : "") + '" data-value="yes">Yes</button>' +
      '<button type="button" class="ynBtn no' + (a.pass === false ? " selected" : "") + '" data-value="no">No</button>' +
      "</div>" +
      '<label>Priority</label>' +
      '<div class="optRow">' +
      '<button type="button" class="priorityCheck' + (a.priority_fix ? " checked" : "") + '" id="priorityBox" aria-pressed="' + (a.priority_fix ? "true" : "false") + '">' +
      '<span class="checkBox"><svg viewBox="0 0 16 16" width="14" height="14"><path d="M3 8.5l3.2 3.2L13 5" fill="none" stroke="#fff" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"/></svg></span>' +
      'Priority Fix</button>' +
      "</div>" +
      (rampPhotosAvailable ?
        '<label>Photos</label>' +
        '<div id="photoGrid" class="photoGrid"></div>' +
        '<input type="file" id="photoInput" accept="image/*" multiple hidden>' : "") +
      '<label for="notesInput" id="notesLabel">Notes</label>' +
      '<textarea id="notesInput" placeholder="curb ramp notes ..."></textarea>' +
      '<div id="lastUpdated" class="lastUpdated"></div>' +
      '<button class="btn danger-outline clearFlowBtn" id="clearBtnFlow" type="button">Clear Assessment</button>' +
      '<div class="formActions">' +
      '<button class="btn" id="saveBtn" type="button">Save</button> ' +
      '<button class="btn danger-outline clearFooterBtn" id="clearBtn" type="button">Clear</button>' +
      '<div id="saveStatus"></div>' +
      '</div>';
    document.getElementById("notesInput").value = a.notes || "";
    document.getElementById("notesInput").addEventListener("input", updateRampSaveState);
    var saveBtn = document.getElementById("saveBtn");
    selectedRampPass = (typeof a.pass === "boolean") ? a.pass : null;
    selectedCondition = null;
    updateRampSaveState();
    updateNotesLabel();
    captureRampBaseline(a);
    // Photos: fresh staging for this ramp; render saved + pending.
    pendingPhotos = [];
    if (rampPhotosAvailable) {
      renderPhotoGrid();
      var photoInput = document.getElementById("photoInput");
      if (photoInput) photoInput.addEventListener("change", onPhotoPicked);
    }
    renderLastUpdated("ramp", id);
    updateScrollFade();
    document.querySelectorAll(".ynBtn").forEach(function (btn) {
      btn.addEventListener("click", function () {
        selectedRampPass = btn.getAttribute("data-value") === "yes";
        document.querySelectorAll(".ynBtn").forEach(function (b) { b.classList.remove("selected"); });
        btn.classList.add("selected");
        updateRampSaveState();
      });
    });
    var priorityBtn = document.getElementById("priorityBox");
    if (priorityBtn) {
      priorityBtn.addEventListener("click", function () {
        var on = priorityBtn.classList.toggle("checked");
        priorityBtn.setAttribute("aria-pressed", on ? "true" : "false");
        updateRampSaveState();
        updateNotesLabel();
      });
    }
    saveBtn.addEventListener("click", function () {
      // Nothing changed since the form opened (same answer, no new
      // photos): there is nothing to write, so don't bump Last Updated —
      // just go back to the parcel list like a successful save.
      if (!hasUnsavedChanges()) {
        var ramp0 = rampById[id];
        if (pendingDismissAction) { var act0 = pendingDismissAction; pendingDismissAction = null; act0(); }
        else if (ramp0) selectParcel(ramp0.properties.parcelgrid);
        return;
      }
      requireEditSession("save this assessment", function () {
        var priorityFix = document.getElementById("priorityBox").classList.contains("checked");
        var notes = document.getElementById("notesInput").value.trim();
        saveRampAssessment(id, selectedRampPass, priorityFix, notes);
      });
    });
    ["clearBtn", "clearBtnFlow"].forEach(function (btnId) {
      var cb = document.getElementById(btnId);
      if (cb) cb.addEventListener("click", function () {
        requireEditSession("clear this assessment", function () {
          if (rampAssessments[id]) {
            pendingClearKind = "ramp";
            showClearDialog(id);
          } else {
            resetRampForm();
          }
        });
      });
    });
    // Zoom to the ramp: a small box around the point (fitBounds needs
    // non-zero area).
    var pt = ramp.geometry.coordinates;
    map.fitBounds([[pt[0] - 0.0006, pt[1] - 0.0006], [pt[0] + 0.0006, pt[1] + 0.0006]], { padding: 60, maxZoom: 19 });
  }

  // A row of toggle boxes for a multi-select group (Surface / Issues).
  // All boxes in a group share one light color; selected ones get a dark
  // border. cls picks the group's color.
  function optionGroup(name, options, selected, cls) {
    selected = selected || [];
    return '<div class="optRow">' + options.map(function (opt) {
      return '<button type="button" class="optBox ' + cls + (selected.indexOf(opt) !== -1 ? " selected" : "") + '" data-name="' + name + '" data-value="' + escapeHtml(opt) + '">' + escapeHtml(opt) + "</button>";
    }).join("") + "</div>";
  }

  // Values of the currently selected boxes in one group.
  function selectedValues(name) {
    var out = [];
    document.querySelectorAll('.optBox[data-name="' + name + '"].selected').forEach(function (el) { out.push(el.getAttribute("data-value")); });
    return out;
  }

  // The "(required...)" hint on the Notes label shows only while
  // Priority Fix is checked.
  function updateNotesLabel() {
    var label = document.getElementById("notesLabel");
    if (!label) return;
    var priEl = document.getElementById("priorityBox");
    var priorityOn = priEl ? priEl.classList.contains("checked") : false;
    label.textContent = priorityOn ? "Notes (required when Priority Fix is checked)" : "Notes";
  }

  // Save is enabled only when a condition is picked and, except for
  // "No Sidewalk" (whose Surface boxes are disabled), at least one
  // surface is picked. A checked Priority Fix also requires a note.
  function updateSaveState() {
    var sb = document.getElementById("saveBtn");
    if (!sb) return;
    var priEl = document.getElementById("priorityBox");
    var notesEl = document.getElementById("notesInput");
    var priorityOn = priEl ? priEl.classList.contains("checked") : false;
    var notesEmpty = notesEl ? notesEl.value.trim() === "" : true;
    sb.disabled = selectedCondition === null ||
      (selectedCondition !== 0 && selectedValues("surface").length === 0) ||
      (priorityOn && notesEmpty);
  }

  // Ramp Save is enabled only when the question is answered (Yes or
  // No). A checked Priority Fix also requires a note (same rule as the
  // sidewalk form).
  function updateRampSaveState() {
    var sb = document.getElementById("saveBtn");
    if (!sb) return;
    var priEl = document.getElementById("priorityBox");
    var notesEl = document.getElementById("notesInput");
    var priorityOn = priEl ? priEl.classList.contains("checked") : false;
    var notesEmpty = notesEl ? notesEl.value.trim() === "" : true;
    sb.disabled = selectedRampPass === null || (priorityOn && notesEmpty);
  }

  function setStatus(text, cls) {
    var el = document.getElementById("saveStatus");
    if (el) {
      el.textContent = text;
      el.className = cls || "";
    }
  }

  // Reset the assessment form to "Not assessed" with everything cleared
  // and a disabled Save button (used after a successful Clear).
  function resetForm() {
    selectedCondition = null;
    document.querySelectorAll(".condBox, .optBox").forEach(function (el) { el.classList.remove("selected"); });
    document.querySelectorAll(".priorityCheck").forEach(function (el) { el.classList.remove("checked"); el.setAttribute("aria-pressed", "false"); });
    var nt = document.getElementById("notesInput");
    if (nt) nt.value = "";
    var sb = document.getElementById("saveBtn");
    if (sb) sb.disabled = true;
    updateNotesLabel();
    pendingPhotos.forEach(function (p) { if (p.previewUrl) URL.revokeObjectURL(p.previewUrl); });
    pendingPhotos = [];
    renderPhotoGrid();
    var t = photoTarget();
    renderLastUpdated(t.kind, t.id);
  }

  // Same reset for the ramp form (Yes/No buttons, no Surface boxes
  // to clear).
  function resetRampForm() {
    selectedRampPass = null;
    selectedCondition = null;
    document.querySelectorAll(".ynBtn").forEach(function (el) { el.classList.remove("selected"); });
    document.querySelectorAll(".priorityCheck").forEach(function (el) { el.classList.remove("checked"); el.setAttribute("aria-pressed", "false"); });
    var nt = document.getElementById("notesInput");
    if (nt) nt.value = "";
    var sb = document.getElementById("saveBtn");
    if (sb) sb.disabled = true;
    updateNotesLabel();
    pendingPhotos.forEach(function (p) { if (p.previewUrl) URL.revokeObjectURL(p.previewUrl); });
    pendingPhotos = [];
    renderPhotoGrid();
    var t = photoTarget();
    renderLastUpdated(t.kind, t.id);
  }

  // Read the current form values as a comparable object. The ramp form
  // carries one Yes/No answer instead of a condition + surface/issues;
  // selectedRampId says which form is on screen (selectSegment clears it,
  // selectRamp clears selectedSegmentId).
  function getFormState() {
    var notesEl = document.getElementById("notesInput");
    var priEl = document.getElementById("priorityBox");
    var isRamp = selectedRampId != null;
    return {
      condition: isRamp ? null : selectedCondition,
      pass: isRamp ? selectedRampPass : null,
      surface: isRamp ? [] : selectedValues("surface").slice().sort(),
      issues: isRamp ? [] : selectedValues("issue").slice().sort(),
      priority: priEl ? priEl.classList.contains("checked") : false,
      notes: notesEl ? notesEl.value.trim() : "",
      // New photo picks count as unsaved changes, so the guard prompts
      // before they are dropped. Deleting a saved photo happens right
      // away (its own confirm), so it is not a form change.
      photos: pendingPhotos.length
    };
  }

  // Snapshot the saved assessment as the baseline for dirty-checking.
  function captureFormBaseline(a) {
    a = a || {};
    formBaseline = {
      condition: (a.condition >= 0 && a.condition <= 4) ? Number(a.condition) : null,
      pass: null,
      surface: (a.surface || []).slice().sort(),
      issues: (a.issues || []).slice().sort(),
      priority: !!a.priority_fix,
      notes: (a.notes || "").trim(),
      photos: 0
    };
  }

  // Same baseline for a ramp assessment (one Yes/No answer, no surface,
  // no condition). The shared getFormState reads the ramp form's DOM the
  // same way, so the unsaved-changes guard works for both forms.
  function captureRampBaseline(a) {
    a = a || {};
    formBaseline = {
      condition: null,
      pass: (typeof a.pass === "boolean") ? a.pass : null,
      surface: [],
      issues: [],
      priority: !!a.priority_fix,
      notes: (a.notes || "").trim(),
      photos: 0
    };
  }

  function statesEqual(x, y) {
    return x.condition === y.condition &&
      x.pass === y.pass &&
      x.priority === y.priority &&
      x.notes === y.notes &&
      x.photos === y.photos &&
      JSON.stringify(x.surface) === JSON.stringify(y.surface) &&
      JSON.stringify(x.issues) === JSON.stringify(y.issues);
  }

  // True when the assessment form is visible and differs from the baseline.
  function hasUnsavedChanges() {
    if (!formBaseline || !document.getElementById("saveBtn")) return false;
    if (panel.classList.contains("collapsed")) return false;
    return !statesEqual(getFormState(), formBaseline);
  }

  // ---- Assessment photos (v132 sidewalks, v133 ramps too) ----

  function photoPublicUrl(path) {
    return BASE + "/storage/v1/object/public/" + PHOTO_BUCKET + "/" + path;
  }

  // One photo table per survey kind; both share the one bucket.
  function photoTable(kind) { return kind === "ramp" ? "curb_ramp_assessment_photos" : "segment_assessment_photos"; }
  function photoIdKey(kind) { return kind === "ramp" ? "ramp_id" : "segment_id"; }
  function photosFor(kind, id) { return kind === "ramp" ? (photosByRamp[id] || []) : (photosBySegment[id] || []); }
  function setPhotosFor(kind, id, list) { if (kind === "ramp") photosByRamp[id] = list; else photosBySegment[id] = list; }

  // Gray-and-blue photo badge, shown just left of the status dot on list
  // rows that have at least one photo attached.
  var PHOTO_BADGE = '<svg class="photoBadge" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="#3b82f6" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="3" width="18" height="18" rx="2"/><circle cx="8.5" cy="8.5" r="1.5" fill="#3b82f6" stroke="#3b82f6"/><path d="M21 15l-5-5L5 21"/></svg>';
  function photoBadge(kind, id) { return photosFor(kind, id).length ? PHOTO_BADGE : ""; }
  function photosReady(kind) { return kind === "ramp" ? rampPhotosAvailable : photosAvailable; }
  // The form on screen: a ramp when one is selected, else the segment.
  function photoTarget() {
    if (selectedRampId != null) return { kind: "ramp", id: selectedRampId };
    return { kind: "segment", id: selectedSegmentId };
  }

  // The empty photo tile: a faint photo icon (mountains + sun) with a
  // plus badge at its lower-right corner.
  var PHOTO_ADD_SVG = '<svg viewBox="0 0 24 24" width="44" height="44" fill="none" stroke="#b8bec6" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><rect x="2.5" y="4" width="15.5" height="14" rx="2"/><circle cx="8" cy="9" r="1.6" fill="#b8bec6" stroke="none"/><path d="M3.5 16.5l4-4 3.5 3.5 2.5-2.5 4 4"/><path d="M19 15.5v5M16.5 18h5" stroke="#9aa1a9"/></svg>';

  // Downscale an image file to a JPEG Blob no larger than maxDim on its
  // longest side. Drawing to canvas also strips EXIF (including the
  // phone's GPS location) and shrinks a 2–5 MB phone photo to ~200 KB
  // (full) or ~40 KB (thumb) — the resize is what keeps the free tier.
  function resizeImage(file, maxDim, quality) {
    return new Promise(function (resolve, reject) {
      var reader = new FileReader();
      reader.onerror = function () { reject(new Error("read")); };
      reader.onload = function () {
        var img = new Image();
        img.onerror = function () { reject(new Error("decode")); };
        img.onload = function () {
          var scale = Math.min(1, maxDim / Math.max(img.width, img.height));
          var w = Math.max(1, Math.round(img.width * scale));
          var h = Math.max(1, Math.round(img.height * scale));
          var c = document.createElement("canvas");
          c.width = w; c.height = h;
          c.getContext("2d").drawImage(img, 0, 0, w, h);
          c.toBlob(function (b) {
            if (b) resolve(b); else reject(new Error("encode"));
          }, "image/jpeg", quality);
        };
        img.src = reader.result;
      };
      reader.readAsDataURL(file);
    });
  }

  // Upload one resized photo (full + thumb) and return its record.
  // Paths are scoped by survey kind + id with a random uuid, so two
  // photos never collide. Long cache headers: repeat views come from
  // the CDN cache, not from egress.
  // Photo upload failure logging: the save flow used to swallow the error
  // and show only a generic message, so a failed upload left no trace of
  // why. Errors are now tagged with the step they failed at, the reason is
  // shown in the status line, and the last 20 failures are kept on this
  // device (localStorage) and listed in the Data panel.
  function photoStepError(step, err) {
    var e = (err instanceof Error) ? err : new Error(String(err && err.message ? err.message : err));
    e.photoStep = step;
    return e;
  }
  function photoErrorText(err) {
    if (!err) return "";
    var msg = err.message || String(err);
    if (err.statusCode && msg.indexOf(String(err.statusCode)) === -1) msg += " (HTTP " + err.statusCode + ")";
    return (err.photoStep ? err.photoStep + ": " : "") + msg;
  }
  var PHOTO_FAILURE_LOG_KEY = "photoUploadFailures";
  function photoFailures() {
    try { return JSON.parse(localStorage.getItem(PHOTO_FAILURE_LOG_KEY) || "[]"); } catch (e) { return []; }
  }
  function logPhotoFailure(kind, id, err) {
    var log = photoFailures();
    log.unshift({ at: new Date().toISOString(), kind: kind, id: id, detail: photoErrorText(err) });
    if (log.length > 20) log.length = 20;
    try { localStorage.setItem(PHOTO_FAILURE_LOG_KEY, JSON.stringify(log)); } catch (e) {}
  }

  function uploadPhoto(kind, id, p) {
    var uid = (window.crypto && crypto.randomUUID) ? crypto.randomUUID() : ("p" + Date.now() + Math.floor(Math.random() * 1e6));
    var prefix = (kind === "ramp" ? "ramp-" : "segment-") + id + "/";
    var fullPath = prefix + uid + ".jpg";
    var thumbPath = prefix + uid + "-thumb.jpg";
    var fullDone = false;
    return authClient.storage.from(PHOTO_BUCKET).upload(fullPath, p.fullBlob, { contentType: "image/jpeg", cacheControl: "31536000", upsert: false })
      .then(function (res) {
        if (res.error) throw photoStepError("full photo upload", res.error);
        fullDone = true;
        return authClient.storage.from(PHOTO_BUCKET).upload(thumbPath, p.thumbBlob, { contentType: "image/jpeg", cacheControl: "31536000", upsert: false });
      })
      .then(function (res) {
        if (res.error) throw photoStepError("thumbnail upload", res.error);
        return { storage_path: fullPath, thumb_path: thumbPath, uploaded_at: new Date().toISOString() };
      })
      .catch(function (err) {
        if (fullDone) authClient.storage.from(PHOTO_BUCKET).remove([fullPath]);
        if (!err.photoStep) err = photoStepError(fullDone ? "thumbnail upload" : "full photo upload", err);
        throw err;
      });
  }

  function insertPhotoRows(kind, id, records) {
    if (!records.length) return Promise.resolve();
    var body = records.map(function (r) {
      var row = { storage_path: r.storage_path, thumb_path: r.thumb_path, uploaded_at: r.uploaded_at };
      row[photoIdKey(kind)] = id;
      return row;
    });
    return fetch(BASE + "/rest/v1/" + photoTable(kind), {
      method: "POST",
      headers: apiHeaders(),
      body: JSON.stringify(body)
    }).then(function (res) {
      if (res.ok) return;
      return res.json().catch(function () { return {}; }).then(function (j) {
        throw photoStepError("photo record save", new Error("HTTP " + res.status + (j && j.message ? " — " + j.message : "")));
      });
    });
  }

  // Delete saved photos: Storage objects first, then their rows.
  // Resolves true when both steps succeeded, false otherwise — the
  // caller reports the failure instead of pretending the photo is gone.
  // In the Clear flow the result is ignored (best-effort there).
  function deletePhotos(kind, records) {
    if (!records.length) return Promise.resolve(true);
    var paths = [];
    records.forEach(function (r) { paths.push(r.storage_path, r.thumb_path); });
    return authClient.storage.from(PHOTO_BUCKET).remove(paths)
      .then(function (res) {
        if (res.error) throw res.error;
        var deletions = records.map(function (r) {
          return fetch(BASE + "/rest/v1/" + photoTable(kind) + "?storage_path=eq." + encodeURIComponent(r.storage_path), {
            method: "DELETE",
            headers: apiHeaders()
          }).then(function (res2) { if (!res2.ok) throw new Error("HTTP " + res2.status); });
        });
        return Promise.all(deletions);
      })
      .then(function () { return true; })
      .catch(function () { return false; });
  }

  // Upload pending photos and insert their rows. Resolves when the
  // photos are safe in Supabase (or immediately when there is nothing
  // to sync). Rejects on upload/insert failure — the caller aborts the
  // save and keeps the form open.
  function syncPhotos(kind, id) {
    if (!photosReady(kind) || !pendingPhotos.length) return Promise.resolve();
    var toUpload = pendingPhotos.slice();
    return Promise.all(toUpload.map(function (p) { return uploadPhoto(kind, id, p); }))
      .then(function (records) { return insertPhotoRows(kind, id, records).then(function () { return records; }); })
      .then(function (records) {
        setPhotosFor(kind, id, photosFor(kind, id).concat(records));
        toUpload.forEach(function (p) { if (p.previewUrl) URL.revokeObjectURL(p.previewUrl); });
        pendingPhotos = [];
      });
  }

  // Thumbnails for the open form in one horizontal row: saved photos
  // (Storage thumbs, tap to view full) plus newly picked previews, then
  // the empty photo tile while fewer than PHOTO_MAX are present.
  // Each photo has an × (upper right) to delete it.
  function renderPhotoGrid() {
    var grid = document.getElementById("photoGrid");
    if (!grid) return;
    var t = photoTarget();
    var saved = photosFor(t.kind, t.id);
    var total = saved.length + pendingPhotos.length;
    var html = "";
    saved.forEach(function (r, i) {
      html += '<div class="photoThumb"><img src="' + escapeHtml(photoPublicUrl(r.thumb_path)) + '" alt="Photo" data-idx="' + i + '">' +
        '<button type="button" class="photoRemove" data-saved="' + escapeHtml(r.storage_path) + '" aria-label="Delete photo">&times;</button></div>';
    });
    pendingPhotos.forEach(function (p, i) {
      html += '<div class="photoThumb"><img src="' + escapeHtml(p.previewUrl) + '" alt="New photo" data-idx="' + (saved.length + i) + '">' +
        '<button type="button" class="photoRemove" data-pending="' + i + '" aria-label="Remove photo">&times;</button></div>';
    });
    if (total < PHOTO_MAX) {
      html += '<button type="button" class="photoAdd" id="addPhotoBtn" aria-label="Add photos">' + PHOTO_ADD_SVG + "</button>";
    }
    grid.innerHTML = html;
    var addBtn = document.getElementById("addPhotoBtn");
    if (addBtn) addBtn.addEventListener("click", function () { document.getElementById("photoInput").click(); });
    // Every thumbnail opens in the lightbox — including a photo picked
    // moments ago that has not been saved yet (its preview URL is the
    // full resized image, so it views exactly as it will after upload).
    grid.querySelectorAll("img[data-idx]").forEach(function (img) {
      img.addEventListener("click", function () { openLightbox(Number(img.getAttribute("data-idx"))); });
    });
    grid.querySelectorAll(".photoRemove").forEach(function (btn) {
      btn.addEventListener("click", function (ev) {
        ev.stopPropagation();
        var sp = btn.getAttribute("data-saved");
        var pi = btn.getAttribute("data-pending");
        if (sp) {
          // Saved photo: confirm in the styled dialog, then delete
          // right away — deletion is independent of the Save button.
          var rec = saved.find(function (r) { return r.storage_path === sp; });
          if (rec) showPhotoDeleteDialog(t.kind, t.id, rec);
        } else if (pi !== null) {
          // Not uploaded yet: just drop the pending pick, no confirm.
          var removed = pendingPhotos.splice(Number(pi), 1)[0];
          if (removed && removed.previewUrl) URL.revokeObjectURL(removed.previewUrl);
          renderPhotoGrid();
        }
      });
    });
  }

  // Pick photos: resize each to a full image + thumbnail, keep them
  // pending until Save. Enforces the per-segment / per-ramp cap.
  function onPhotoPicked(ev) {
    var files = Array.prototype.slice.call(ev.target.files || []);
    ev.target.value = "";
    var t = photoTarget();
    var current = photosFor(t.kind, t.id).length + pendingPhotos.length;
    var room = PHOTO_MAX - current;
    if (room <= 0) { setStatus("Up to " + PHOTO_MAX + " photos.", "warn"); return; }
    files = files.slice(0, room);
    var jobs = files.map(function (f) {
      return Promise.all([resizeImage(f, PHOTO_FULL_MAX, 0.82), resizeImage(f, PHOTO_THUMB_MAX, 0.78)])
        .then(function (blobs) {
          return { fullBlob: blobs[0], thumbBlob: blobs[1], previewUrl: URL.createObjectURL(blobs[0]) };
        });
    });
    Promise.all(jobs).then(function (picked) {
      pendingPhotos = pendingPhotos.concat(picked);
      renderPhotoGrid();
    }).catch(function () {
      setStatus("Could not read that photo — try another image.", "err");
    });
  }

  // Delete-photo confirmation (styled dialog, not the native popup).
  function showPhotoDeleteDialog(kind, id, record) {
    pendingPhotoDelete = { kind: kind, id: id, record: record };
    document.getElementById("photoDeleteDialog").hidden = false;
  }
  function hidePhotoDeleteDialog() {
    document.getElementById("photoDeleteDialog").hidden = true;
    pendingPhotoDelete = null;
  }

  // "12/03/2026 10:24 AM" — local time, no seconds.
  function formatDateTime(iso) {
    var d = new Date(iso);
    if (isNaN(d.getTime())) return "";
    var mm = String(d.getMonth() + 1).padStart(2, "0");
    var dd = String(d.getDate()).padStart(2, "0");
    var yyyy = d.getFullYear();
    var h = d.getHours();
    var ampm = h >= 12 ? "PM" : "AM";
    var h12 = h % 12 || 12;
    var min = String(d.getMinutes()).padStart(2, "0");
    return mm + "/" + dd + "/" + yyyy + " " + h12 + ":" + min + " " + ampm;
  }

  // "Uploaded: 12/03/2026 10:24 AM" — local time, no seconds.
  function formatUploadedAt(iso) {
    var t = formatDateTime(iso);
    return t ? "Uploaded: " + t : "";
  }

  // Latest change to this unit: the assessment's assessed_at, or the
  // newest photo upload, whichever is later. Null when the unit has
  // neither an assessment nor a photo.
  function unitLastUpdated(kind, id) {
    var a = (kind === "ramp") ? rampAssessments[id] : segAssessments[id];
    var t = a && a.assessed_at ? a.assessed_at : null;
    photosFor(kind, id).forEach(function (r) {
      if (r.uploaded_at && (!t || r.uploaded_at > t)) t = r.uploaded_at;
    });
    return t;
  }
  // Fill (or hide) the "Last Updated" line under the Notes field.
  function renderLastUpdated(kind, id) {
    var el = document.getElementById("lastUpdated");
    if (!el) return;
    var t = unitLastUpdated(kind, id);
    el.textContent = t ? "Last Updated: " + formatDateTime(t) : "";
  }

  // The photos in the open form, in row order: saved first (full-size
  // URL + upload time), then pending picks (preview URL, not uploaded).
  function currentPhotoList() {
    var t = photoTarget();
    var list = photosFor(t.kind, t.id).map(function (r) {
      return { src: photoPublicUrl(r.storage_path), uploadedAt: r.uploaded_at };
    });
    pendingPhotos.forEach(function (p) {
      list.push({ src: p.previewUrl, uploadedAt: null });
    });
    return list;
  }

  function openLightbox(index) {
    lightboxPhotos = currentPhotoList();
    if (!lightboxPhotos.length) return;
    lightboxIndex = Math.max(0, Math.min(index, lightboxPhotos.length - 1));
    showLightboxPhoto();
    document.getElementById("photoLightbox").hidden = false;
  }

  function showLightboxPhoto() {
    var item = lightboxPhotos[lightboxIndex];
    if (!item) return;
    document.getElementById("photoLightboxImg").src = item.src;
    var cap = document.getElementById("photoLightboxCaption");
    cap.textContent = item.uploadedAt ? formatUploadedAt(item.uploadedAt) : "Not uploaded yet";
    var multi = lightboxPhotos.length > 1;
    var prev = document.getElementById("photoLightboxPrev");
    var next = document.getElementById("photoLightboxNext");
    prev.style.display = multi ? "" : "none";
    next.style.display = multi ? "" : "none";
    prev.classList.toggle("disabled", lightboxIndex <= 0);
    next.classList.toggle("disabled", lightboxIndex >= lightboxPhotos.length - 1);
  }

  function stepLightbox(dir) {
    var n = lightboxIndex + dir;
    if (n < 0 || n >= lightboxPhotos.length) return;
    lightboxIndex = n;
    showLightboxPhoto();
  }

  function closeLightbox() {
    var lb = document.getElementById("photoLightbox");
    lb.hidden = true;
    document.getElementById("photoLightboxImg").src = "";
    lightboxPhotos = [];
    lightboxIndex = 0;
  }

  function saveAssessment(segmentId, condition, surface, issues, priorityFix, notes) {
    if (condition === null || condition === undefined) {
      // Clearing: delete from Supabase if saving is on, else drop local copy.
      // The segment's photos go too (Storage objects + rows); their
      // deletion is best-effort and never blocks the clear.
      if (supabaseSaving) {
        fetch(BASE + "/rest/v1/segment_assessments?segment_id=eq." + encodeURIComponent(segmentId), {
          method: "DELETE",
          headers: apiHeaders()
        }).then(function (res) {
          if (!res.ok) throw new Error("HTTP " + res.status);
          delete segAssessments[segmentId];
          saveLocalAssessments();
          var saved = photosBySegment[segmentId] || [];
          delete photosBySegment[segmentId];
          if (saved.length) deletePhotos("segment", saved);
          pendingPhotos.forEach(function (p) { if (p.previewUrl) URL.revokeObjectURL(p.previewUrl); });
          pendingPhotos = [];
          renderLayer();
          resetForm();
          captureFormBaseline({});
          setStatus("Assessment cleared.", "ok");
        }).catch(function () {
          setStatus("Could not clear in Supabase. The record may still exist.", "err");
        });
      } else {
        delete segAssessments[segmentId];
        saveLocalAssessments();
        delete photosBySegment[segmentId];
        pendingPhotos.forEach(function (p) { if (p.previewUrl) URL.revokeObjectURL(p.previewUrl); });
        pendingPhotos = [];
        renderLayer();
        resetForm();
        captureFormBaseline({});
        setStatus("Assessment cleared (was stored locally).", "ok");
      }
      return;
    }
    // Photos upload first: the photos are the irreplaceable part, and
    // they link to the segment (not to the assessment row), so a failed
    // assessment save still leaves them in Supabase. A failed upload
    // aborts the save and keeps the form open, photos intact, so the
    // user can retry — offline, Save fails here with a clear message
    // instead of silently dropping the photos.
    if (photosAvailable && pendingPhotos.length) {
      setStatus("Uploading photos…", "");
      syncPhotos("segment", segmentId).then(function () {
        saveAssessmentRecord(segmentId, condition, surface, issues, priorityFix, notes);
      }).catch(function (err) {
        var detail = photoErrorText(err);
        console.error("Photo upload failed:", err);
        logPhotoFailure("segment", segmentId, err);
        setStatus("Photo upload failed" + (detail ? " — " + detail.slice(0, 120) : "") + ". Nothing was saved.", "err");
      });
      return;
    }
    saveAssessmentRecord(segmentId, condition, surface, issues, priorityFix, notes);
  }

  // The assessment write itself, after any photos are synced.
  function saveAssessmentRecord(segmentId, condition, surface, issues, priorityFix, notes) {
    var record = {
      segment_id: segmentId,
      condition: condition,
      surface: surface || [],
      issues: issues || [],
      priority_fix: !!priorityFix,
      notes: notes || null,
      assessed_at: new Date().toISOString()
    };
    if (supabaseSaving) {
      // on_conflict=segment_id is required: without it PostgREST targets the
      // primary key for the merge, so re-saving an assessed segment fails with
      // a 409 duplicate-key error instead of updating the row.
      fetch(BASE + "/rest/v1/segment_assessments?on_conflict=segment_id", {
        method: "POST",
        headers: Object.assign(apiHeaders(), { Prefer: "resolution=merge-duplicates" }),
        body: JSON.stringify(record)
      }).then(function (res) {
        if (!res.ok) throw new Error("HTTP " + res.status);
        segAssessments[segmentId] = Object.assign({}, record, { source: "supabase" });
        renderLastUpdated("segment", segmentId);
        renderLayer();
        // Back to the parcel page: the segment list shows the updated
        // condition for this sidewalk, which confirms the save.
        var seg = segmentById[segmentId];
        if (pendingDismissAction) {
          var act = pendingDismissAction;
          pendingDismissAction = null;
          act();
        } else if (seg) selectParcel(seg.properties.parcelgrid);
      }).catch(function () {
        segAssessments[segmentId] = Object.assign({}, record, { source: "local" });
        saveLocalAssessments();
        renderLayer();
        captureFormBaseline(record);
        renderLastUpdated("segment", segmentId);
        if (pendingDismissAction) {
          var act2 = pendingDismissAction;
          pendingDismissAction = null;
          act2();
        } else {
          setStatus("Saved locally only — Supabase write failed.", "warn");
        }
      });
    } else {
      segAssessments[segmentId] = Object.assign({}, record, { source: "local" });
      saveLocalAssessments();
      renderLayer();
      captureFormBaseline(record);
      renderLastUpdated("segment", segmentId);
      if (pendingDismissAction) {
        var act3 = pendingDismissAction;
        pendingDismissAction = null;
        act3();
      } else {
        setStatus("Saved locally. Run the segments SQL to enable Supabase saving (see README).", "warn");
      }
    }
  }

  // Ramp save: mirrors saveAssessment, but one row per ramp in
  // curb_ramp_assessments (on_conflict=ramp_id), no surface, and the
  // answer is one boolean. On success it returns to the parcel page,
  // where the Curb Ramps section shows the updated answer and the
  // marker has recolored.
  function saveRampAssessment(rampId, pass, priorityFix, notes) {
    if (pass === null || pass === undefined) {
      // Clearing: delete from Supabase if saving is on, else drop local copy.
      // The ramp's photos go too (Storage objects + rows); their deletion
      // is best-effort and never blocks the clear.
      if (rampSaving) {
        fetch(BASE + "/rest/v1/curb_ramp_assessments?ramp_id=eq." + encodeURIComponent(rampId), {
          method: "DELETE",
          headers: apiHeaders()
        }).then(function (res) {
          if (!res.ok) throw new Error("HTTP " + res.status);
          delete rampAssessments[rampId];
          saveLocalRampAssessments();
          var saved = photosByRamp[rampId] || [];
          delete photosByRamp[rampId];
          if (saved.length) deletePhotos("ramp", saved);
          pendingPhotos.forEach(function (p) { if (p.previewUrl) URL.revokeObjectURL(p.previewUrl); });
          pendingPhotos = [];
          renderLayer();
          resetRampForm();
          captureRampBaseline({});
          setStatus("Assessment cleared.", "ok");
        }).catch(function () {
          setStatus("Could not clear in Supabase. The record may still exist.", "err");
        });
      } else {
        delete rampAssessments[rampId];
        saveLocalRampAssessments();
        delete photosByRamp[rampId];
        pendingPhotos.forEach(function (p) { if (p.previewUrl) URL.revokeObjectURL(p.previewUrl); });
        pendingPhotos = [];
        renderLayer();
        resetRampForm();
        captureRampBaseline({});
        setStatus("Assessment cleared (was stored locally).", "ok");
      }
      return;
    }
    // Photos upload first (same rule as sidewalks: they link to the ramp,
    // not to the assessment row). A failed upload aborts the save.
    if (rampPhotosAvailable && pendingPhotos.length) {
      setStatus("Uploading photos…", "");
      syncPhotos("ramp", rampId).then(function () {
        saveRampAssessmentRecord(rampId, pass, priorityFix, notes);
      }).catch(function (err) {
        var detail = photoErrorText(err);
        console.error("Photo upload failed:", err);
        logPhotoFailure("ramp", rampId, err);
        setStatus("Photo upload failed" + (detail ? " — " + detail.slice(0, 120) : "") + ". Nothing was saved.", "err");
      });
      return;
    }
    saveRampAssessmentRecord(rampId, pass, priorityFix, notes);
  }

  // The ramp assessment write itself, after any photos are synced.
  function saveRampAssessmentRecord(rampId, pass, priorityFix, notes) {
    var record = {
      ramp_id: rampId,
      pass: !!pass,
      priority_fix: !!priorityFix,
      notes: notes || null,
      assessed_at: new Date().toISOString()
    };
    if (rampSaving) {
      // on_conflict=ramp_id is required: without it PostgREST targets the
      // primary key for the merge, so re-saving an assessed ramp fails with
      // a 409 duplicate-key error instead of updating the row.
      fetch(BASE + "/rest/v1/curb_ramp_assessments?on_conflict=ramp_id", {
        method: "POST",
        headers: Object.assign(apiHeaders(), { Prefer: "resolution=merge-duplicates" }),
        body: JSON.stringify(record)
      }).then(function (res) {
        if (!res.ok) throw new Error("HTTP " + res.status);
        rampAssessments[rampId] = Object.assign({}, record, { source: "supabase" });
        renderLastUpdated("ramp", rampId);
        renderLayer();
        // Back to the parcel page: the Curb Ramps section shows the
        // updated answer for this ramp, which confirms the save.
        var ramp = rampById[rampId];
        if (pendingDismissAction) {
          var act = pendingDismissAction;
          pendingDismissAction = null;
          act();
        } else if (ramp) selectParcel(ramp.properties.parcelgrid);
      }).catch(function () {
        rampAssessments[rampId] = Object.assign({}, record, { source: "local" });
        saveLocalRampAssessments();
        renderLayer();
        captureRampBaseline(record);
        renderLastUpdated("ramp", rampId);
        if (pendingDismissAction) {
          var act2 = pendingDismissAction;
          pendingDismissAction = null;
          act2();
        } else {
          setStatus("Saved locally only — Supabase write failed.", "warn");
        }
      });
    } else {
      rampAssessments[rampId] = Object.assign({}, record, { source: "local" });
      saveLocalRampAssessments();
      renderLayer();
      captureRampBaseline(record);
      renderLastUpdated("ramp", rampId);
      if (pendingDismissAction) {
        var act3 = pendingDismissAction;
        pendingDismissAction = null;
        act3();
      } else {
        setStatus("Saved locally. Run the curb ramp assessments SQL to enable Supabase saving (see README).", "warn");
      }
    }
  }

  function escapeHtml(s) {
    return String(s).replace(/[&<>"']/g, function (c) {
      return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c];
    });
  }

  // Normalize for search: lowercase, split into words, expand common
  // street-suffix and direction words so "2 Mill Road" matches "2 MILL RD"
  // and "N" matches "NORTH". Digits (parcel IDs) pass through unchanged.
  var SUFFIX_MAP = {
    road: "rd", street: "st", avenue: "av", drive: "dr", lane: "ln",
    court: "ct", place: "pl", boulevard: "blvd", parkway: "pkwy",
    trail: "trl", circle: "cir", loop: "lp", park: "pk",
    north: "n", south: "s", east: "e", west: "w"
  };
  function normalizeSearch(s) {
    return String(s || "").toLowerCase().replace(/[^a-z0-9 ]/g, " ").split(/\s+/)
      .filter(Boolean).map(function (w) { return SUFFIX_MAP[w] || w; }).join("");
  }

  // Flat index of every address in the database, including secondary
  // addresses on multi-address parcels.
  var addressIndex = null;
  function getAddressIndex() {
    if (!addressIndex && parcels.length) {
      addressIndex = [];
      parcels.forEach(function (f) {
        var p = f.properties;
        var list = (p.address_count > 1 && p.addresses) ? p.addresses.split("; ")
          : (p.address ? [p.address] : []);
        list.forEach(function (addr) { addressIndex.push({ label: addr, grid: p.parcelgrid }); });
      });
    }
    return addressIndex || [];
  }

  // Autocomplete dropdown for the address search.
  var suggEl = document.getElementById("suggestions");
  var searchInput = document.getElementById("searchInput");
  var currentMatches = [];
  var suggIndex = -1;

  function closeSuggestions() {
    suggEl.style.display = "none";
    suggIndex = -1;
    currentMatches = [];
  }

  function highlightSugg() {
    var items = suggEl.querySelectorAll(".sugg");
    items.forEach(function (el, i) { el.classList.toggle("selected", i === suggIndex); });
  }

  searchInput.addEventListener("input", function () {
    var q = normalizeSearch(searchInput.value);
    if (q.length < 2) { closeSuggestions(); return; }
    var matches = [];
    var seen = {};
    getAddressIndex().forEach(function (a) {
      if (matches.length >= 8) return;
      if (!seen[a.label] && normalizeSearch(a.label).indexOf(q) !== -1) {
        seen[a.label] = true;
        matches.push(a);
      }
    });
    currentMatches = matches;
    suggIndex = -1;
    suggEl.innerHTML = "";
    if (!matches.length) { closeSuggestions(); return; }
    matches.forEach(function (m) {
      var div = document.createElement("div");
      div.className = "sugg";
      div.textContent = m.label;
      div.addEventListener("mousedown", function (ev) {
        ev.preventDefault(); // fire before the input loses focus
        searchInput.value = m.label;
        closeSuggestions();
        guardUnsavedChanges(function () { selectParcel(m.grid); });
      });
      suggEl.appendChild(div);
    });
    suggEl.style.display = "block";
  });

  searchInput.addEventListener("keydown", function (ev) {
    if (ev.key === "Escape") { closeSuggestions(); return; }
    if (suggEl.style.display !== "block") return;
    if (ev.key === "ArrowDown") {
      ev.preventDefault();
      suggIndex = Math.min(suggIndex + 1, currentMatches.length - 1);
      highlightSugg();
    } else if (ev.key === "ArrowUp") {
      ev.preventDefault();
      suggIndex = Math.max(suggIndex - 1, 0);
      highlightSugg();
    } else if (ev.key === "Enter" && suggIndex >= 0 && currentMatches[suggIndex]) {
      ev.preventDefault();
      var m = currentMatches[suggIndex];
      searchInput.value = m.label;
      closeSuggestions();
      guardUnsavedChanges(function () { selectParcel(m.grid); });
    }
  });

  document.addEventListener("click", function (ev) {
    if (!ev.target.closest("#searchWrap")) closeSuggestions();
  });

  document.getElementById("searchBtn").addEventListener("click", function () {
    var q = normalizeSearch(searchInput.value);
    if (!q) return;
    closeSuggestions();
    for (var i = 0; i < parcels.length; i++) {
      var p = parcels[i].properties;
      if (normalizeSearch(p.printkey).indexOf(q) !== -1 || normalizeSearch(p.parcelgrid).indexOf(q) !== -1 || normalizeSearch(p.address).indexOf(q) !== -1 || normalizeSearch(p.addresses).indexOf(q) !== -1) {
        guardUnsavedChanges(function () { selectParcel(p.parcelgrid); });
        return;
      }
    }
    alert("No parcel matches that ID or address.");
  });

  function downloadCsv(filename, lines) {
    var blob = new Blob([lines.join("\n")], { type: "text/csv" });
    var a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = filename;
    a.click();
    URL.revokeObjectURL(a.href);
  }

  document.getElementById("exportBtn").addEventListener("click", function () {
    var lines = ["segment_id,parcelgrid,printkey,address,street_name,condition,surface,issues,priority_fix,notes,assessed_at,source"];
    var byGrid = {};
    parcels.forEach(function (f) { byGrid[f.properties.parcelgrid] = f.properties; });
    Object.keys(segAssessments).forEach(function (id) {
      var a = segAssessments[id];
      var seg = segmentById[id];
      var grid = seg ? seg.properties.parcelgrid : "";
      var csv = [id, grid, byGrid[grid] ? byGrid[grid].printkey || "" : "", byGrid[grid] ? byGrid[grid].address || "" : "", seg ? seg.properties.street_name || "" : "", a.condition != null ? String(a.condition) : "", (a.surface || []).join("; "), (a.issues || []).join("; "), a.priority_fix ? "true" : "false", (a.notes || "").replace(/"/g, '""'), a.assessed_at || "", a.source || ""];
      lines.push(csv.map(function (v) { return '"' + v + '"'; }).join(","));
    });
    downloadCsv("rhinebeck-sidewalk-assessments.csv", lines);
    // Curb ramps are a separate survey with a different schema, so they
    // export as their own file instead of being forced into the
    // sidewalk columns.
    var rampLines = ["ramp_id,parcelgrid,printkey,address,street_label,pass,priority_fix,notes,assessed_at,source"];
    Object.keys(rampAssessments).forEach(function (id) {
      var a = rampAssessments[id];
      var ramp = rampById[id];
      var grid = ramp ? ramp.properties.parcelgrid : "";
      var csv = [id, grid, byGrid[grid] ? byGrid[grid].printkey || "" : "", byGrid[grid] ? byGrid[grid].address || "" : "", ramp ? rampStreetLabel(ramp) : "", a.pass != null ? String(a.pass) : "", a.priority_fix ? "true" : "false", (a.notes || "").replace(/"/g, '""'), a.assessed_at || "", a.source || ""];
      rampLines.push(csv.map(function (v) { return '"' + v + '"'; }).join(","));
    });
    downloadCsv("rhinebeck-curb-ramp-assessments.csv", rampLines);
  });

  // Sidewalk filter checkboxes
  document.getElementById("swAssessed").addEventListener("change", function (e) {
    swShowAssessed = e.target.checked;
    renderLayer();
  });
  document.getElementById("swUnassessed").addEventListener("change", function (e) {
    swShowUnassessed = e.target.checked;
    renderLayer();
  });
  document.getElementById("swPriorityFlags").addEventListener("change", function (e) {
    swPriorityFlags = e.target.checked;
    renderLayer();
  });
  document.getElementById("swCurbRamps").addEventListener("change", function (e) {
    swCurbRamps = e.target.checked;
    renderLayer();
  });
  // Parcel filter checkboxes
  document.getElementById("pAssessed").addEventListener("change", function (e) {
    pShowAssessed = e.target.checked;
    renderLayer();
  });
  document.getElementById("pUnassessed").addEventListener("change", function (e) {
    pShowUnassessed = e.target.checked;
    renderLayer();
  });

  // Boot: fetch parcels, then segments, then segment assessments
  // (Supabase first, local as fallback for assessments).
  if (KEY_MISSING) {
    showBanner(
      "Setup needed: paste your Supabase <b>publishable</b> key into <code>config.js</code> " +
      "(Supabase Dashboard &rarr; Project Settings &rarr; API). The map cannot load parcels until then."
    );
    loadingEl.textContent = "Waiting for the Supabase key in config.js.";
    return;
  }
  fetchAll("/rest/v1/parcels?select=parcelgrid,printkey,shape_area,address,addresses,address_count,geom&order=parcelgrid")
    .then(function (rows) {
      parcels = rows.map(function (r) {
        return {
          type: "Feature",
          properties: { parcelgrid: r.parcelgrid, printkey: r.printkey, shape_area: r.shape_area, address: r.address, addresses: r.addresses, address_count: r.address_count },
          geometry: r.geom
        };
      });
      loadingEl.textContent = "Loaded " + parcels.length + " parcels. Loading sidewalk segments…";
      return fetchAll("/rest/v1/sidewalk_segments?select=id,parcelgrid,street_name,geom&order=id")
        .then(function (srows) {
          segmentsLoaded = true;
          segments = srows.map(function (r) {
            return {
              type: "Feature",
              properties: { id: r.id, parcelgrid: r.parcelgrid, street_name: r.street_name },
              geometry: r.geom
            };
          });
          segments.forEach(function (s) {
            segmentById[s.properties.id] = s;
            (segmentsByParcel[s.properties.parcelgrid] = segmentsByParcel[s.properties.parcelgrid] || []).push(s);
          });
          loadingEl.textContent = "Loaded " + segments.length + " sidewalk segments. Loading assessments…";
        })
        .catch(function () {
          // Segments table missing (SQL not run yet): parcels still work,
          // but there is nothing to assess. Hide the Sidewalks toggle.
          segmentsLoaded = false;
          showBanner(
            "Sidewalk segments are not set up yet: the <code>sidewalk_segments</code> table was not found. " +
            "Parcels still load, but assessments need the segments table — run <code>sql/segments.sql</code> (see README)."
          );
        });
    })
    .then(function () {
      // Curb ramps (markers; the survey form lives in selectRamp).
      // Missing table (SQL not run yet) just means no markers.
      return fetchAll("/rest/v1/curb_ramps?select=id,parcelgrid,geom&order=id")
        .then(function (crows) {
          curbRamps = crows.map(function (r) {
            // The stored geometry is a 3 m box centered on the ramp
            // point; the dot goes at the box centroid, i.e. the ramp
            // point itself.
            var ring = r.geom.coordinates[0];
            var minLng = Infinity, maxLng = -Infinity, minLat = Infinity, maxLat = -Infinity;
            ring.forEach(function (p) {
              if (p[0] < minLng) minLng = p[0];
              if (p[0] > maxLng) maxLng = p[0];
              if (p[1] < minLat) minLat = p[1];
              if (p[1] > maxLat) maxLat = p[1];
            });
            return { type: "Feature", properties: { id: r.id, parcelgrid: r.parcelgrid }, geometry: { type: "Point", coordinates: [(minLng + maxLng) / 2, (minLat + maxLat) / 2] } };
          });
          rampsByParcel = {};
          rampById = {};
          curbRamps.forEach(function (f) {
            (rampsByParcel[f.properties.parcelgrid] = rampsByParcel[f.properties.parcelgrid] || []).push(f);
            rampById[f.properties.id] = f;
          });
        })
        .catch(function () { curbRamps = []; rampsByParcel = {}; rampById = {}; });
    })
    .then(function () {
      return fetchAll("/rest/v1/segment_assessments?select=segment_id,condition,surface,issues,priority_fix,notes,assessed_at&order=segment_id")
        .then(function (arows) {
          supabaseSaving = true;
          arows.forEach(function (r) {
            segAssessments[r.segment_id] = {
              condition: r.condition,
              surface: r.surface || [],
              issues: r.issues || [],
              priority_fix: !!r.priority_fix,
              notes: r.notes,
              assessed_at: r.assessed_at,
              source: "supabase"
            };
          });
        })
        .catch(function () {
          supabaseSaving = false;
          showBanner(
            "Supabase saving is not set up yet: the <code>segment_assessments</code> table was not found. " +
            "Assessments will save in this browser only until you run <code>sql/segments.sql</code> (see README)."
          );
        });
    })
    .then(function () {
      // Curb ramp assessments (the survey). Missing table (SQL not run
      // yet) just means ramp saves stay local for now.
      return fetchAll("/rest/v1/curb_ramp_assessments?select=ramp_id,pass,priority_fix,notes,assessed_at&order=ramp_id")
        .then(function (rrows) {
          rampSaving = true;
          rrows.forEach(function (r) {
            rampAssessments[r.ramp_id] = {
              pass: !!r.pass,
              priority_fix: !!r.priority_fix,
              notes: r.notes,
              assessed_at: r.assessed_at,
              source: "supabase"
            };
          });
        })
        .catch(function () {
          rampSaving = false;
          showBanner(
            "Curb ramp saving is not set up yet: the <code>curb_ramp_assessments</code> table was not found. " +
            "Ramp assessments will save in this browser only until you run <code>sql/curb-ramp-assessments-v4.sql</code> (see README)."
          );
        });
    })
    .then(function () {
      // Assessment photos. Missing table (SQL not run yet) just hides
      // the photo UI; assessments still save without photos.
      return fetchAll("/rest/v1/segment_assessment_photos?select=segment_id,storage_path,thumb_path,uploaded_at&order=segment_id")
        .then(function (prows) {
          photosAvailable = true;
          prows.forEach(function (r) {
            (photosBySegment[r.segment_id] = photosBySegment[r.segment_id] || []).push({
              storage_path: r.storage_path,
              thumb_path: r.thumb_path,
              uploaded_at: r.uploaded_at
            });
          });
        })
        .catch(function () {
          photosAvailable = false;
          showBanner(
            "Photos are not set up yet: the <code>segment_assessment_photos</code> table was not found. " +
            "Assessments will save without photos until you run <code>sql/segment-assessment-photos.sql</code> (see README)."
          );
        });
    })
    .then(function () {
      // Ramp assessment photos. Same pattern as the segment photos.
      return fetchAll("/rest/v1/curb_ramp_assessment_photos?select=ramp_id,storage_path,thumb_path,uploaded_at&order=ramp_id")
        .then(function (prows) {
          rampPhotosAvailable = true;
          prows.forEach(function (r) {
            (photosByRamp[r.ramp_id] = photosByRamp[r.ramp_id] || []).push({
              storage_path: r.storage_path,
              thumb_path: r.thumb_path,
              uploaded_at: r.uploaded_at
            });
          });
        })
        .catch(function () {
          rampPhotosAvailable = false;
          showBanner(
            "Ramp photos are not set up yet: the <code>curb_ramp_assessment_photos</code> table was not found. " +
            "Ramp assessments will save without photos until you run <code>sql/curb-ramp-assessment-photos.sql</code> (see README)."
          );
        });
    })
    .then(function () {
      // Merge in any assessments saved locally in this browser.
      var local = loadLocalAssessments();
      Object.keys(local).forEach(function (id) {
        if (!segAssessments[id]) segAssessments[id] = local[id];
      });
      var localRamps = loadLocalRampAssessments();
      Object.keys(localRamps).forEach(function (id) {
        // v126-shape local rows (safe/flush/connects) convert exactly:
        // pass is true only when all three were yes. Older shapes are
        // skipped and read as unassessed.
        var lr = localRamps[id];
        if (rampAssessments[id]) return;
        if (typeof lr.pass === "boolean") {
          rampAssessments[id] = lr;
        } else if (typeof lr.safe === "boolean" && typeof lr.flush === "boolean" && typeof lr.connects === "boolean") {
          rampAssessments[id] = {
            pass: lr.safe && lr.flush && lr.connects,
            priority_fix: !!lr.priority_fix,
            notes: lr.notes,
            assessed_at: lr.assessed_at,
            source: "local"
          };
        }
      });
      loadingEl.style.display = "none";
      renderLayer();
      map.fitBounds(boundsOfFeatures(parcels), { padding: 40 });
    })
    .catch(function (err) {
      loadingEl.textContent = "Could not load parcels from Supabase (" + err.message + "). Check the key in config.js and that the parcels table exists.";
    });
  // Analytics dashboard
  document.getElementById("analyticsBtn").addEventListener("click", function () {
    renderAnalytics();
    document.getElementById("analyticsPanel").classList.remove("hidden");
  });
  document.getElementById("analyticsClose").addEventListener("click", function () {
    document.getElementById("analyticsPanel").classList.add("hidden");
  });
  // Photo lightbox: tap the dark area or the × to close.
  document.getElementById("photoLightboxClose").addEventListener("click", closeLightbox);
  document.getElementById("photoLightbox").addEventListener("click", function (ev) {
    if (ev.target.id === "photoLightbox") closeLightbox();
  });
  // Arrows page through the photos in the open form.
  document.getElementById("photoLightboxPrev").addEventListener("click", function (ev) { ev.stopPropagation(); stepLightbox(-1); });
  document.getElementById("photoLightboxNext").addEventListener("click", function (ev) { ev.stopPropagation(); stepLightbox(1); });
  // Swipe left/right to page through photos.
  (function () {
    var lb = document.getElementById("photoLightbox");
    var startX = null;
    lb.addEventListener("touchstart", function (e) {
      if (e.touches.length === 1) startX = e.touches[0].clientX;
    }, { passive: true });
    lb.addEventListener("touchend", function (e) {
      if (startX === null) return;
      var dx = e.changedTouches[0].clientX - startX;
      startX = null;
      if (Math.abs(dx) > 50) stepLightbox(dx < 0 ? 1 : -1);
    }, { passive: true });
  })();
  // Arrow keys page, Escape closes (desktop).
  document.addEventListener("keydown", function (ev) {
    var lb = document.getElementById("photoLightbox");
    if (lb.hidden) return;
    if (ev.key === "ArrowLeft") stepLightbox(-1);
    else if (ev.key === "ArrowRight") stepLightbox(1);
    else if (ev.key === "Escape") closeLightbox();
  });

  // Parcels that have at least one photo on a sidewalk segment or curb
  // ramp, grouped per parcel: {parcel, address, street, count}, sorted
  // by address. The address falls back to the street name, like the
  // panel titles do.
  function parcelsWithPhotos(kind) {
    var byParcel = {};
    var map = (kind === "ramp") ? photosByRamp : photosBySegment;
    Object.keys(map).forEach(function (id) {
      var list = map[id] || [];
      if (!list.length) return;
      var unit = (kind === "ramp") ? rampById[id] : segmentById[id];
      if (!unit) return;
      var grid = unit.properties.parcelgrid;
      var entry = byParcel[grid];
      if (!entry) {
        var props = null;
        for (var i = 0; i < parcels.length; i++) {
          if (parcels[i].properties.parcelgrid === grid) { props = parcels[i].properties; break; }
        }
        entry = byParcel[grid] = { props: props, streets: [], count: 0 };
      }
      var street = (kind === "ramp") ? rampStreetLabel(unit) : unit.properties.street_name;
      if (street && entry.streets.indexOf(street) === -1) entry.streets.push(street);
      entry.count += list.length;
    });
    return Object.keys(byParcel).map(function (grid) {
      var e = byParcel[grid];
      return { parcel: grid, address: parcelDisplayTitle(e.props, e.streets.join(", ")), street: e.streets.join(", "), count: e.count };
    }).sort(function (a, b) { return a.address.localeCompare(b.address); });
  }

  // Which side of the Parcels with Photos section is showing. Null until
  // first render, when it opens on the side with more photographed
  // parcels (sidewalks on a tie).
  var photoSectionKind = null;

  function renderAnalytics() {
    var body = document.getElementById("analyticsBody");
    var total = segments.length;
    var assessedIds = Object.keys(segAssessments);
    var assessed = assessedIds.length;
    var pct = total ? Math.round(assessed / total * 100) : 0;

    // Breakdowns
    var byCond = { 1: 0, 2: 0, 3: 0, 4: 0 }; // exclude No Sidewalk (0) from pie
    var bySurface = {};
    var byIssue = {};
    var priorityList = [];
    // For cross-tabs: surface -> {total, sumCond, issues:{}}
    var surfStats = {};
    assessedIds.forEach(function (id) {
      var a = segAssessments[id];
      var seg = segmentById[id];
      if (a.condition >= 1 && a.condition <= 4) byCond[a.condition]++;
      (a.surface || []).forEach(function (s) {
        bySurface[s] = (bySurface[s] || 0) + 1;
        if (!surfStats[s]) surfStats[s] = { count: 0, sumCond: 0, issues: {} };
        surfStats[s].count++;
        if (a.condition >= 1) surfStats[s].sumCond += a.condition;
      });
      (a.issues || []).forEach(function (i) {
        byIssue[i] = (byIssue[i] || 0) + 1;
        (a.surface || []).forEach(function (s) {
          if (!surfStats[s]) surfStats[s] = { count: 0, sumCond: 0, issues: {} };
          surfStats[s].issues[i] = (surfStats[s].issues[i] || 0) + 1;
        });
      });
      if (a.priority_fix) {
        var addr = "", parcelId = "";
        if (seg) {
          parcelId = seg.properties.parcelgrid || "";
          for (var pi = 0; pi < parcels.length; pi++) {
            if (parcels[pi].properties.parcelgrid === parcelId) {
              addr = parcels[pi].properties.address || parcels[pi].properties.printkey || "";
              break;
            }
          }
        }
        priorityList.push({ id: id, address: addr, parcel: parcelId, street: seg ? seg.properties.street_name : "", condition: a.condition });
      }
    });
    // Curb ramps join the Priority Fixes table (spec default).
    Object.keys(rampAssessments).forEach(function (id) {
      var a = rampAssessments[id];
      if (!a.priority_fix) return;
      var ramp = rampById[id];
      var parcelId = ramp ? ramp.properties.parcelgrid : "";
      var addr = "";
      for (var pi = 0; pi < parcels.length; pi++) {
        if (parcels[pi].properties.parcelgrid === parcelId) {
          addr = parcels[pi].properties.address || parcels[pi].properties.printkey || "";
          break;
        }
      }
      // Sort priority by worst first: a No ramp sorts with the Damaged
      // sidewalks, a Yes ramp with the Good ones.
      priorityList.push({ id: "ramp-" + id, rampId: Number(id), kind: "ramp", address: addr, parcel: parcelId, street: ramp ? rampStreetLabel(ramp) : "", pass: a.pass, condition: a.pass ? 3 : 1 });
    });
    // Sort priority by worst condition first
    priorityList.sort(function (a, b) { return a.condition - b.condition; });

    var html = '<div class="metricGrid">';
    html += metricCard(assessed, "Assessed");
    html += metricCard(total - assessed, "Not Assessed");
    html += metricCard(pct + "%", "Coverage");
    html += metricCard(priorityList.length, "Priority Fixes");
    html += '</div>';

    // Pie charts row
    html += '<div style="display:grid;grid-template-columns:1fr 1fr;gap:24px;margin-bottom:24px;">';
    html += '<div class="chartSection"><h3>Sidewalk Condition</h3>' + pieChart(byCond, CONDITION_COLORS, CONDITION_LABELS) + '</div>';
    html += '<div class="chartSection"><h3>Surface Breakdown</h3>' + pieChart(bySurface, null, null) + '</div>';
    html += '</div>';

    // Issues bar chart
    html += '<div class="chartSection"><h3>Issues</h3>';
    var issueKeys = Object.keys(byIssue).sort(function (a, b) { return byIssue[b] - byIssue[a]; });
    var maxIssue = Math.max.apply(null, [1].concat(issueKeys.map(function (k) { return byIssue[k]; })));
    issueKeys.forEach(function (i) {
      html += barRow(i, byIssue[i], maxIssue, "#fbbf24");
    });
    if (!issueKeys.length) html += '<p style="color:var(--ink-soft);font-size:13px;">No issue data yet.</p>';
    html += '</div>';

    // Avg condition by surface
    html += '<div class="chartSection"><h3>Average Condition by Surface</h3>';
    var surfAvgs = Object.keys(surfStats).map(function (s) {
      var st = surfStats[s];
      return { surface: s, avg: st.count ? (st.sumCond / st.count) : 0, count: st.count };
    }).sort(function (a, b) { return b.avg - a.avg; });
    surfAvgs.forEach(function (r) {
      var w = Math.round(r.avg / 4 * 100);
      html += '<div class="barRow"><div class="barLbl">' + escapeHtml(r.surface) + '</div>' +
        '<div class="barTrack"><div class="barFill" style="width:' + w + '%;background:#a6d96a;"></div></div>' +
        '<div class="barVal">' + r.avg.toFixed(1) + '</div></div>';
    });
    if (!surfAvgs.length) html += '<p style="color:var(--ink-soft);font-size:13px;">No data yet.</p>';
    html += '</div>';

    // Issues by surface
    html += '<div class="chartSection"><h3>Top Issue by Surface</h3>';
    html += '<div style="overflow-x:auto;-webkit-overflow-scrolling:touch;">';
    html += '<table style="width:100%;min-width:320px;font-size:13px;border-collapse:collapse;">';
    html += '<tr style="text-align:left;border-bottom:1px solid var(--line);"><th style="padding:8px;">Surface</th><th style="padding:8px;">Most Common Issue</th><th style="padding:8px;">Count</th></tr>';
    Object.keys(surfStats).sort().forEach(function (s) {
      var issues = surfStats[s].issues;
      var topIssue = "-", topCount = 0;
      Object.keys(issues).forEach(function (i) {
        if (issues[i] > topCount) { topCount = issues[i]; topIssue = i; }
      });
      html += '<tr style="border-bottom:1px solid var(--line);"><td style="padding:8px;white-space:nowrap;">' + escapeHtml(s) + '</td><td style="padding:8px;white-space:nowrap;">' + escapeHtml(topIssue) + '</td><td style="padding:8px;">' + topCount + '</td></tr>';
    });
    html += '</table></div></div>';

    // Curb ramps: Yes vs No counts, not an average — ramps don't share
    // the sidewalk 1-4 scale.
    var rampsYes = 0;
    var rampsNo = 0;
    var rampsAssessed = 0;
    Object.keys(rampAssessments).forEach(function (id) {
      var a = rampAssessments[id];
      if (typeof a.pass !== "boolean") return;
      rampsAssessed++;
      if (a.pass) rampsYes++; else rampsNo++;
    });
    html += '<div class="chartSection"><h3>Curb Ramps (' + rampsAssessed + ' of ' + curbRamps.length + ' assessed)</h3>';
    if (rampsAssessed) {
      html += barRow("OK", rampsYes, rampsAssessed, "#2ca25f");
      html += barRow("Deficient", rampsNo, rampsAssessed, "#d73027");
    } else {
      html += '<p style="color:var(--ink-soft);font-size:13px;">No curb ramp assessments yet.</p>';
    }
    html += '</div>';

    // Priority fixes list
    html += '<div class="chartSection"><h3>Priority Fixes (' + priorityList.length + ')</h3>';
    if (priorityList.length) {
      html += '<div style="overflow-x:auto;-webkit-overflow-scrolling:touch;">';
      html += '<table style="width:100%;min-width:520px;font-size:13px;border-collapse:collapse;table-layout:fixed;">';
      html += '<tr style="text-align:left;border-bottom:1px solid var(--line);"><th style="padding:8px;width:52px;"></th><th style="padding:8px;">Address</th><th style="padding:8px;">Parcel</th><th style="padding:8px;">Street</th><th style="padding:8px;">Condition</th></tr>';
      priorityList.forEach(function (r) {
        var condCell = (r.kind === "ramp")
          ? rampRowStatus(r)
          : conditionDot(r.condition, "segDot") + CONDITION_LABELS[r.condition];
        var gotoAttr = (r.kind === "ramp") ? ' data-ramp="' + r.rampId + '"' : "";
        html += '<tr style="border-bottom:1px solid var(--line);"><td style="padding:8px 4px;"><button type="button" class="gotoBtn" data-grid="' + escapeHtml(r.parcel) + '"' + gotoAttr + ' style="padding:6px 14px;font-size:12px;font-weight:600;border:1px solid var(--line);border-radius:999px;background:#fff;cursor:pointer;white-space:nowrap;">Go</button></td><td style="padding:8px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;" title="' + escapeHtml(r.address) + '">' + escapeHtml(r.address) + '</td><td style="padding:8px;font-family:monospace;font-size:11px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;" title="' + escapeHtml(r.parcel) + '">' + escapeHtml(r.parcel) + '</td><td style="padding:8px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;" title="' + escapeHtml(r.street) + '">' + escapeHtml(r.street) + '</td><td style="padding:8px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">' + condCell + '</td></tr>';
      });
      html += '</table></div>';
    } else {
      html += '<p style="color:var(--ink-soft);font-size:13px;">No priority fixes flagged yet.</p>';
    }
    html += '</div>';

    // Photo upload failures recorded on this device, newest first.
    var failures = photoFailures();
    html += '<div class="chartSection"><h3>Photo Upload Failures (' + failures.length + ')</h3>';
    if (failures.length) {
      html += '<table style="width:100%;font-size:13px;border-collapse:collapse;">';
      html += '<tr style="text-align:left;border-bottom:1px solid var(--line);"><th style="padding:8px;">When</th><th style="padding:8px;">Photo for</th><th style="padding:8px;">Why it failed</th></tr>';
      failures.forEach(function (f) {
        html += '<tr style="border-bottom:1px solid var(--line);vertical-align:top;"><td style="padding:8px;white-space:nowrap;">' + escapeHtml(formatUploadedAt(f.at)) + '</td><td style="padding:8px;white-space:nowrap;">' + escapeHtml((f.kind === "ramp" ? "Ramp " : "Segment ") + f.id) + '</td><td style="padding:8px;">' + escapeHtml(f.detail || "Unknown error") + '</td></tr>';
      });
      html += '</table>';
    } else {
      html += '<p style="color:var(--ink-soft);font-size:13px;">No photo upload failures recorded on this device.</p>';
    }
    html += '</div>';

    // Parcels with photos, toggleable between sidewalks and curb ramps.
    var segPhotoParcels = parcelsWithPhotos("segment");
    var rampPhotoParcels = parcelsWithPhotos("ramp");
    if (!photoSectionKind) photoSectionKind = (rampPhotoParcels.length > segPhotoParcels.length) ? "ramp" : "sidewalk";
    var photoParcels = (photoSectionKind === "ramp") ? rampPhotoParcels : segPhotoParcels;
    html += '<div class="chartSection"><h3>Parcels with Photos</h3>';
    html += '<div style="margin-bottom:12px;"><button type="button" class="photoKindBtn' + (photoSectionKind === "sidewalk" ? " active" : "") + '" data-kind="sidewalk">Sidewalks (' + segPhotoParcels.length + ')</button><button type="button" class="photoKindBtn' + (photoSectionKind === "ramp" ? " active" : "") + '" data-kind="ramp">Curb Ramps (' + rampPhotoParcels.length + ')</button></div>';
    if (photoParcels.length) {
      html += '<div style="overflow-x:auto;-webkit-overflow-scrolling:touch;">';
      html += '<table style="width:100%;min-width:520px;font-size:13px;border-collapse:collapse;table-layout:fixed;">';
      html += '<tr style="text-align:left;border-bottom:1px solid var(--line);"><th style="padding:8px;width:52px;"></th><th style="padding:8px;">Address</th><th style="padding:8px;">Parcel</th><th style="padding:8px;">Street</th><th style="padding:8px;">Photos</th></tr>';
      photoParcels.forEach(function (r) {
        html += '<tr style="border-bottom:1px solid var(--line);"><td style="padding:8px 4px;"><button type="button" class="gotoBtn" data-grid="' + escapeHtml(r.parcel) + '" style="padding:6px 14px;font-size:12px;font-weight:600;border:1px solid var(--line);border-radius:999px;background:#fff;cursor:pointer;white-space:nowrap;">Go</button></td><td style="padding:8px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;" title="' + escapeHtml(r.address) + '">' + escapeHtml(r.address) + '</td><td style="padding:8px;font-family:monospace;font-size:11px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;" title="' + escapeHtml(r.parcel) + '">' + escapeHtml(r.parcel) + '</td><td style="padding:8px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;" title="' + escapeHtml(r.street) + '">' + escapeHtml(r.street) + '</td><td style="padding:8px;">' + r.count + '</td></tr>';
      });
      html += '</table></div>';
    } else {
      html += '<p style="color:var(--ink-soft);font-size:13px;">No parcels with ' + (photoSectionKind === "ramp" ? "curb ramp" : "sidewalk") + ' photos yet.</p>';
    }
    html += '</div>';

    body.innerHTML = html;

    // Wire up the Go buttons: close analytics, select the parcel (zooms to it).
    // A ramp row's Go opens that ramp's form directly.
    body.querySelectorAll(".gotoBtn").forEach(function (btn) {
      btn.addEventListener("click", function () {
        var rampId = btn.getAttribute("data-ramp");
        document.getElementById("analyticsPanel").classList.add("hidden");
        if (rampId) {
          guardUnsavedChanges(function () { selectRamp(parseInt(rampId, 10)); });
        } else {
          var grid = btn.getAttribute("data-grid");
          if (grid) guardUnsavedChanges(function () { selectParcel(grid); });
        }
      });
    });
    // Wire up the Parcels with Photos toggle: switch sides and re-render.
    body.querySelectorAll(".photoKindBtn").forEach(function (btn) {
      btn.addEventListener("click", function () {
        photoSectionKind = btn.getAttribute("data-kind");
        renderAnalytics();
      });
    });
  }

  function pieChart(data, colors, labels) {
    var keys = Object.keys(data).filter(function (k) { return data[k] > 0; });
    var total = keys.reduce(function (sum, k) { return sum + data[k]; }, 0);
    if (!total) return '<p style="color:var(--ink-soft);font-size:13px;">No data yet.</p>';
    var defaultColors = ["#60a5fa", "#a78bfa", "#f472b6", "#fb923c", "#a3e635", "#2dd4bf"];
    var cx = 80, cy = 80, r = 70;
    var angle = -Math.PI / 2;
    var svg = '<svg width="160" height="160" viewBox="0 0 160 160">';
    var legend = '<div style="font-size:13px;">';
    keys.forEach(function (k, i) {
      var frac = data[k] / total;
      var a1 = angle, a2 = angle + frac * Math.PI * 2;
      var large = (a2 - a1) > Math.PI ? 1 : 0;
      var x1 = cx + r * Math.cos(a1), y1 = cy + r * Math.sin(a1);
      var x2 = cx + r * Math.cos(a2), y2 = cy + r * Math.sin(a2);
      var color = colors ? colors[k] : defaultColors[i % defaultColors.length];
      var label = labels ? labels[k] : k;
      svg += '<path d="M' + cx + ',' + cy + ' L' + x1.toFixed(1) + ',' + y1.toFixed(1) + ' A' + r + ',' + r + ' 0 ' + large + ',1 ' + x2.toFixed(1) + ',' + y2.toFixed(1) + ' Z" fill="' + color + '" stroke="#fff" stroke-width="2"/>';
      legend += '<div style="display:flex;align-items:center;gap:6px;margin-bottom:4px;"><span style="width:12px;height:12px;border-radius:3px;background:' + color + ';flex:none;"></span>' + escapeHtml(label) + ' — ' + data[k] + ' (' + Math.round(frac * 100) + '%)</div>';
      angle = a2;
    });
    svg += '</svg>';
    legend += '</div>';
    return '<div style="display:flex;gap:16px;align-items:center;flex-wrap:wrap;">' + svg + legend + '</div>';
  }

  function metricCard(num, lbl) {
    return '<div class="metricCard"><div class="num">' + num + '</div><div class="lbl">' + lbl + '</div></div>';
  }

  function barRow(label, val, max, color) {
    var w = Math.round(val / max * 100);
    return '<div class="barRow"><div class="barLbl">' + escapeHtml(label) + '</div>' +
      '<div class="barTrack"><div class="barFill" style="width:' + w + '%;background:' + color + ';"></div></div>' +
      '<div class="barVal">' + val + '</div></div>';
  }

})();
