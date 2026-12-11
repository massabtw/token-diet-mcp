export const DASHBOARD_HTML = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>token·diet — Telemetry</title>
  <style>
    :root {
      --bg: #09090b;
      --surface: #0f0f12;
      --surface-elevated: #141418;
      --line: rgba(255, 255, 255, 0.08);
      --line-strong: rgba(255, 255, 255, 0.16);
      --text: #fafafa;
      --muted: #a1a1aa;
      --subtle: #71717a;
      --accent: #a3e635;
      --accent-dim: rgba(163, 230, 53, 0.14);
      --raw: #52525b;
      --amber: #f59e0b;
      --sans: ui-sans-serif, system-ui, -apple-system, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
      --mono: ui-monospace, "Cascadia Code", "JetBrains Mono", "SFMono-Regular", Menlo, Consolas, monospace;
    }

    *, *::before, *::after {
      box-sizing: border-box;
    }

    html, body {
      margin: 0;
      padding: 0;
      background: var(--bg);
      color: var(--text);
      font-family: var(--sans);
      font-size: 14px;
      line-height: 1.5;
      -webkit-font-smoothing: antialiased;
      -moz-osx-font-smoothing: grayscale;
      overflow-x: hidden;
    }

    .mono {
      font-family: var(--mono);
      font-variant-numeric: tabular-nums;
    }

    .page {
      max-width: 1200px;
      margin: 0 auto;
      padding: clamp(20px, 4vw, 48px) clamp(16px, 4vw, 40px) 72px;
      display: flex;
      flex-direction: column;
      gap: clamp(32px, 5vw, 52px);
    }

    /* Header */
    .topbar {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      justify-content: space-between;
      gap: 16px 24px;
      padding-bottom: 20px;
      border-bottom: 1px solid var(--line);
    }

    .brand {
      display: flex;
      align-items: center;
      gap: 14px;
      min-width: 0;
    }

    .wordmark {
      font-family: var(--mono);
      font-size: 16px;
      font-weight: 600;
      letter-spacing: -0.02em;
      color: var(--text);
    }

    .version-tag {
      font-family: var(--mono);
      font-size: 11px;
      color: var(--subtle);
      padding: 2px 7px;
      border: 1px solid var(--line);
      border-radius: 999px;
    }

    .live-pill {
      display: inline-flex;
      align-items: center;
      gap: 7px;
      font-family: var(--mono);
      font-size: 11px;
      text-transform: uppercase;
      letter-spacing: 0.08em;
      color: var(--muted);
    }

    .live-dot {
      width: 7px;
      height: 7px;
      border-radius: 50%;
      background: var(--subtle);
      position: relative;
      flex-shrink: 0;
    }

    .live-pill[data-state="live"] .live-dot {
      background: var(--accent);
      box-shadow: 0 0 0 0 rgba(163, 230, 53, 0.55);
      animation: sse-pulse 2.4s ease-out infinite;
    }

    .live-pill[data-state="reconnecting"] .live-dot {
      background: var(--amber);
    }

    @keyframes sse-pulse {
      0% { box-shadow: 0 0 0 0 rgba(163, 230, 53, 0.5); }
      70% { box-shadow: 0 0 0 8px rgba(163, 230, 53, 0); }
      100% { box-shadow: 0 0 0 0 rgba(163, 230, 53, 0); }
    }

    .controls {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: 10px;
    }

    .control-group {
      display: flex;
      align-items: center;
      gap: 8px;
    }

    .control-label {
      font-family: var(--mono);
      font-size: 11px;
      text-transform: uppercase;
      letter-spacing: 0.08em;
      color: var(--subtle);
    }

    select, button.action-btn {
      appearance: none;
      background: var(--surface);
      color: var(--text);
      border: 1px solid var(--line);
      border-radius: 6px;
      font-family: var(--mono);
      font-size: 12px;
      padding: 7px 12px;
      height: 34px;
      cursor: pointer;
      transition: border-color 160ms ease, background-color 160ms ease, color 160ms ease;
    }

    select {
      padding-right: 28px;
      max-width: 240px;
      text-overflow: ellipsis;
      background-image: linear-gradient(45deg, transparent 50%, var(--muted) 50%),
        linear-gradient(135deg, var(--muted) 50%, transparent 50%);
      background-position: calc(100% - 14px) 14px, calc(100% - 9px) 14px;
      background-size: 5px 5px, 5px 5px;
      background-repeat: no-repeat;
    }

    select:hover, button.action-btn:hover {
      border-color: var(--line-strong);
      background-color: var(--surface-elevated);
    }

    select:focus-visible, button.action-btn:focus-visible {
      outline: 2px solid var(--accent);
      outline-offset: 2px;
    }

    button.action-btn[data-copied="true"] {
      border-color: var(--accent);
      color: var(--accent);
    }

    /* Reveal animation */
    .reveal {
      opacity: 0;
      transform: translateY(10px);
      transition: opacity 420ms cubic-bezier(0.22, 1, 0.36, 1),
                  transform 420ms cubic-bezier(0.22, 1, 0.36, 1);
    }

    .reveal.is-visible {
      opacity: 1;
      transform: translateY(0);
    }

    /* Editorial Hero */
    .hero-section {
      display: flex;
      flex-direction: column;
      gap: 20px;
    }

    .hero-meta {
      display: flex;
      flex-wrap: wrap;
      align-items: baseline;
      justify-content: space-between;
      gap: 8px 16px;
      font-family: var(--mono);
      font-size: 11px;
      text-transform: uppercase;
      letter-spacing: 0.09em;
      color: var(--subtle);
    }

    .hero-grid {
      display: grid;
      grid-template-columns: 1.55fr 1fr 1fr 1fr;
      border-top: 1px solid var(--line);
      border-bottom: 1px solid var(--line);
    }

    .metric-cell {
      padding: 24px 24px 26px;
      display: flex;
      flex-direction: column;
      justify-content: space-between;
      gap: 14px;
      min-width: 0;
    }

    .metric-cell:first-child {
      padding-left: 0;
    }

    .metric-cell:last-child {
      padding-right: 0;
    }

    .metric-cell + .metric-cell {
      border-left: 1px solid var(--line);
    }

    .metric-kicker {
      font-family: var(--mono);
      font-size: 11px;
      text-transform: uppercase;
      letter-spacing: 0.08em;
      color: var(--muted);
    }

    .metric-value-hero {
      font-family: var(--mono);
      font-variant-numeric: tabular-nums;
      font-size: clamp(40px, 5.6vw, 76px);
      font-weight: 500;
      letter-spacing: -0.04em;
      line-height: 0.98;
      color: var(--text);
      white-space: nowrap;
    }

    .metric-value {
      font-family: var(--mono);
      font-variant-numeric: tabular-nums;
      font-size: clamp(26px, 3vw, 38px);
      font-weight: 500;
      letter-spacing: -0.03em;
      line-height: 1.08;
      color: var(--text);
      white-space: nowrap;
    }

    .metric-value.accent {
      color: var(--accent);
    }

    .metric-sub {
      font-family: var(--mono);
      font-size: 12px;
      color: var(--subtle);
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }

    .flow-strip {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      justify-content: space-between;
      gap: 12px 24px;
      font-family: var(--mono);
      font-size: 12px;
      color: var(--muted);
    }

    .flow-pair {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: 10px 18px;
    }

    .legend-chip {
      display: inline-flex;
      align-items: center;
      gap: 7px;
    }

    .swatch {
      width: 9px;
      height: 9px;
      border-radius: 2px;
      display: inline-block;
    }

    /* Section Headings */
    .section-head {
      display: flex;
      align-items: baseline;
      justify-content: space-between;
      gap: 12px;
      padding-bottom: 12px;
      border-bottom: 1px solid var(--line);
      margin-bottom: 18px;
    }

    .section-title {
      margin: 0;
      font-size: 13px;
      font-weight: 500;
      font-family: var(--mono);
      text-transform: uppercase;
      letter-spacing: 0.09em;
      color: var(--text);
    }

    .section-note {
      font-family: var(--mono);
      font-size: 11px;
      color: var(--subtle);
    }

    /* Charts */
    .charts-grid {
      display: grid;
      grid-template-columns: 1fr 1fr;
      gap: 36px;
      align-items: start;
    }

    .chart-panel {
      min-width: 0;
    }

    .chart-host {
      width: 100%;
      min-height: 120px;
      position: relative;
    }

    .chart-host svg {
      display: block;
      width: 100%;
      height: auto;
      overflow: visible;
    }

    .svg-row {
      cursor: default;
    }

    .svg-row .row-bg {
      fill: transparent;
      transition: fill 140ms ease;
    }

    .svg-row:hover .row-bg {
      fill: rgba(255, 255, 255, 0.03);
    }

    .empty-state {
      padding: 28px 0;
      font-family: var(--mono);
      font-size: 12px;
      color: var(--subtle);
      border-bottom: 1px solid var(--line);
    }

    /* Tables */
    .tables-stack {
      display: flex;
      flex-direction: column;
      gap: 40px;
    }

    .table-wrap {
      width: 100%;
      overflow-x: auto;
      -webkit-overflow-scrolling: touch;
    }

    table {
      width: 100%;
      border-collapse: collapse;
      font-variant-numeric: tabular-nums;
    }

    th {
      font-family: var(--mono);
      font-size: 11px;
      font-weight: 500;
      text-transform: uppercase;
      letter-spacing: 0.08em;
      color: var(--subtle);
      text-align: left;
      padding: 10px 12px 10px 0;
      border-bottom: 1px solid var(--line);
      white-space: nowrap;
    }

    th.num, td.num {
      text-align: right;
      padding-left: 14px;
      padding-right: 0;
    }

    td {
      padding: 12px 12px 12px 0;
      border-bottom: 1px solid var(--line);
      font-family: var(--mono);
      font-size: 12.5px;
      color: var(--text);
      white-space: nowrap;
    }

    tbody tr {
      transition: background-color 140ms ease;
    }

    tbody tr:hover {
      background-color: rgba(255, 255, 255, 0.025);
    }

    td.name-col {
      max-width: 340px;
      overflow: hidden;
      text-overflow: ellipsis;
    }

    td.muted {
      color: var(--muted);
    }

    td.accent {
      color: var(--accent);
    }

    /* Tooltip */
    .tooltip {
      position: fixed;
      top: 0;
      left: 0;
      z-index: 50;
      pointer-events: none;
      opacity: 0;
      transform: translate3d(0, 0, 0);
      transition: opacity 120ms ease;
      background: rgba(15, 15, 18, 0.96);
      border: 1px solid var(--line-strong);
      border-radius: 6px;
      padding: 10px 12px;
      min-width: 190px;
      max-width: 300px;
      font-family: var(--mono);
      font-size: 11.5px;
      color: var(--text);
      box-shadow: 0 12px 32px rgba(0, 0, 0, 0.5);
    }

    .tooltip.visible {
      opacity: 1;
    }

    .tooltip-title {
      font-weight: 600;
      color: var(--text);
      margin-bottom: 6px;
      word-break: break-all;
    }

    .tooltip-row {
      display: flex;
      justify-content: space-between;
      gap: 16px;
      color: var(--muted);
      line-height: 1.55;
    }

    .tooltip-row strong {
      font-weight: 500;
      color: var(--text);
    }

    .tooltip-row strong.accent {
      color: var(--accent);
    }

    @media (max-width: 960px) {
      .hero-grid {
        grid-template-columns: 1fr 1fr;
      }

      .metric-cell {
        padding: 20px 18px;
      }

      .metric-cell:nth-child(odd) {
        padding-left: 0;
        border-left: none;
      }

      .metric-cell:nth-child(even) {
        padding-right: 0;
      }

      .metric-cell:nth-child(n + 3) {
        border-top: 1px solid var(--line);
      }

      .charts-grid {
        grid-template-columns: 1fr;
        gap: 32px;
      }
    }

    @media (max-width: 560px) {
      .hero-grid {
        grid-template-columns: 1fr;
      }

      .metric-cell {
        padding: 18px 0;
        border-left: none !important;
      }

      .metric-cell + .metric-cell {
        border-top: 1px solid var(--line);
      }

      select {
        max-width: 100%;
      }
    }

    @media (prefers-reduced-motion: reduce) {
      .live-pill[data-state="live"] .live-dot {
        animation: none;
      }
      .reveal {
        opacity: 1;
        transform: none;
        transition: none;
      }
      select, button.action-btn, .tooltip, tbody tr {
        transition: none;
      }
    }
  </style>
</head>
<body>
  <main class="page">
    <header class="topbar">
      <div class="brand">
        <span class="wordmark">token·diet</span>
        <span id="version-tag" class="version-tag">v1.0.0</span>
        <span id="live-pill" class="live-pill" data-state="reconnecting" title="Server-Sent Events telemetry stream">
          <span class="live-dot" aria-hidden="true"></span>
          <span id="live-label">connecting</span>
        </span>
      </div>

      <div class="controls">
        <div class="control-group">
          <label class="control-label" for="project-select">Scope</label>
          <select id="project-select" aria-label="Filter by project">
            <option value="">All projects</option>
          </select>
        </div>

        <div class="control-group">
          <label class="control-label" for="model-select">Tariff</label>
          <select id="model-select" aria-label="Model pricing tariff"></select>
        </div>

        <button id="copy-report-btn" class="action-btn" type="button">Copy Markdown Report</button>
      </div>
    </header>

    <section class="hero-section reveal" aria-label="Headline savings metrics">
      <div class="hero-meta">
        <span id="scope-caption">GLOBAL TELEMETRY</span>
        <span id="updated-caption">UPDATED —</span>
      </div>

      <div class="hero-grid">
        <div class="metric-cell">
          <span class="metric-kicker">Total Saved Tokens</span>
          <div id="metric-saved" class="metric-value-hero">0</div>
          <span id="metric-saved-sub" class="metric-sub">0 raw → 0 sent</span>
        </div>

        <div class="metric-cell">
          <span class="metric-kicker">Overall Savings</span>
          <div id="metric-pct" class="metric-value accent">0.0%</div>
          <span class="metric-sub">reduction ratio</span>
        </div>

        <div class="metric-cell">
          <span class="metric-kicker">Calls / Cache Hits</span>
          <div id="metric-calls" class="metric-value">0 / 0</div>
          <span id="metric-hit-rate" class="metric-sub">0.0% cache hit rate</span>
        </div>

        <div class="metric-cell">
          <span class="metric-kicker">Estimated Cost Saved</span>
          <div id="metric-cost" class="metric-value">$0.00</div>
          <span id="metric-tariff-sub" class="metric-sub">at selected input rate</span>
        </div>
      </div>

      <div class="flow-strip">
        <div class="flow-pair">
          <span class="legend-chip"><span class="swatch" style="background:var(--raw)"></span>Raw baseline</span>
          <span class="legend-chip"><span class="swatch" style="background:var(--accent)"></span>Sent / Saved focus</span>
        </div>
        <span id="empty-notice" style="display:none;color:var(--muted)">No telemetry recorded yet</span>
      </div>
    </section>

    <section class="charts-grid reveal" aria-label="Telemetry charts">
      <div class="chart-panel">
        <div class="section-head">
          <h2 class="section-title">Savings by Tool</h2>
          <span class="section-note">saved tokens</span>
        </div>
        <div id="tool-chart" class="chart-host"></div>
      </div>

      <div class="chart-panel">
        <div class="section-head">
          <h2 class="section-title">Raw vs Sent by Project</h2>
          <span class="section-note">global comparison</span>
        </div>
        <div id="project-chart" class="chart-host"></div>
      </div>
    </section>

    <section class="tables-stack reveal" aria-label="Breakdown tables">
      <div>
        <div class="section-head">
          <h2 class="section-title">Tool Breakdown</h2>
          <span id="tool-count-note" class="section-note">0 tools</span>
        </div>
        <div class="table-wrap">
          <table>
            <thead>
              <tr>
                <th>Tool</th>
                <th class="num">Calls</th>
                <th class="num">Hits</th>
                <th class="num">Raw</th>
                <th class="num">Sent</th>
                <th class="num">Saved</th>
                <th class="num">Savings %</th>
              </tr>
            </thead>
            <tbody id="tool-tbody"></tbody>
          </table>
        </div>
      </div>

      <div>
        <div class="section-head">
          <h2 class="section-title">Project Breakdown</h2>
          <span id="project-count-note" class="section-note">0 projects</span>
        </div>
        <div class="table-wrap">
          <table>
            <thead>
              <tr>
                <th>Project</th>
                <th class="num">Calls</th>
                <th class="num">Hits</th>
                <th class="num">Raw</th>
                <th class="num">Sent</th>
                <th class="num">Saved</th>
                <th class="num">Savings %</th>
              </tr>
            </thead>
            <tbody id="project-tbody"></tbody>
          </table>
        </div>
      </div>
    </section>
  </main>

  <div id="tooltip" class="tooltip" role="status" aria-hidden="true"></div>

  <script>
    (function () {
      var SVG_NS = "http://www.w3.org/2000/svg";
      var STORAGE_MODEL_KEY = "token-diet-model";
      var reducedMotion = window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches;

      var state = {
        project: "",
        model: "",
        data: null,
        animValues: {
          saved: 0,
          pct: 0,
          calls: 0,
          hits: 0,
          cost: 0
        }
      };

      try {
        var savedModel = window.localStorage.getItem(STORAGE_MODEL_KEY);
        if (savedModel) {
          state.model = savedModel;
        }
      } catch (e) {
        // Ignore storage errors
      }

      var els = {
        versionTag: document.getElementById("version-tag"),
        livePill: document.getElementById("live-pill"),
        liveLabel: document.getElementById("live-label"),
        projectSelect: document.getElementById("project-select"),
        modelSelect: document.getElementById("model-select"),
        copyBtn: document.getElementById("copy-report-btn"),
        scopeCaption: document.getElementById("scope-caption"),
        updatedCaption: document.getElementById("updated-caption"),
        metricSaved: document.getElementById("metric-saved"),
        metricSavedSub: document.getElementById("metric-saved-sub"),
        metricPct: document.getElementById("metric-pct"),
        metricCalls: document.getElementById("metric-calls"),
        metricHitRate: document.getElementById("metric-hit-rate"),
        metricCost: document.getElementById("metric-cost"),
        metricTariffSub: document.getElementById("metric-tariff-sub"),
        emptyNotice: document.getElementById("empty-notice"),
        toolChart: document.getElementById("tool-chart"),
        projectChart: document.getElementById("project-chart"),
        toolTbody: document.getElementById("tool-tbody"),
        projectTbody: document.getElementById("project-tbody"),
        toolCountNote: document.getElementById("tool-count-note"),
        projectCountNote: document.getElementById("project-count-note"),
        tooltip: document.getElementById("tooltip")
      };

      function fmtInt(n) {
        return Math.round(Number(n) || 0).toLocaleString("en-US");
      }

      function fmtCompact(n) {
        var val = Number(n) || 0;
        if (val >= 1000000) {
          return (val / 1000000).toFixed(2) + "M";
        }
        if (val >= 10000) {
          return (val / 1000).toFixed(1) + "k";
        }
        return fmtInt(val);
      }

      function fmtUsd(n) {
        var val = Number(n) || 0;
        if (val > 0 && val < 0.01) {
          return "$" + val.toFixed(4);
        }
        return "$" + val.toFixed(2);
      }

      function shortProjectName(p) {
        if (!p) return "";
        var clean = String(p).replace(/\\\\/g, "/").replace(/\\/+$/, "");
        var idx = clean.lastIndexOf("/");
        return idx >= 0 && idx < clean.length - 1 ? clean.slice(idx + 1) : clean;
      }

      function setLiveState(mode, label) {
        els.livePill.setAttribute("data-state", mode);
        els.liveLabel.textContent = label;
      }

      // Smooth counter animation
      var animFrameId = null;
      function animateCounters(totals, cost) {
        if (animFrameId) {
          cancelAnimationFrame(animFrameId);
          animFrameId = null;
        }
        var target = {
          saved: totals.savedTokens || 0,
          pct: totals.savedPercent || 0,
          calls: totals.calls || 0,
          hits: totals.cacheHits || 0,
          cost: cost || 0
        };

        if (reducedMotion) {
          state.animValues = target;
          renderCounterFrame(target);
          return;
        }

        var start = {
          saved: state.animValues.saved,
          pct: state.animValues.pct,
          calls: state.animValues.calls,
          hits: state.animValues.hits,
          cost: state.animValues.cost
        };
        var duration = 680;
        var t0 = performance.now();

        function step(now) {
          var progress = Math.min(1, (now - t0) / duration);
          var ease = 1 - Math.pow(1 - progress, 3);
          var cur = {
            saved: start.saved + (target.saved - start.saved) * ease,
            pct: start.pct + (target.pct - start.pct) * ease,
            calls: start.calls + (target.calls - start.calls) * ease,
            hits: start.hits + (target.hits - start.hits) * ease,
            cost: start.cost + (target.cost - start.cost) * ease
          };
          state.animValues = cur;
          renderCounterFrame(cur);
          if (progress < 1) {
            animFrameId = requestAnimationFrame(step);
          } else {
            state.animValues = target;
            renderCounterFrame(target);
            animFrameId = null;
          }
        }
        animFrameId = requestAnimationFrame(step);
      }

      function renderCounterFrame(vals) {
        els.metricSaved.textContent = fmtInt(vals.saved);
        els.metricPct.textContent = (Number(vals.pct) || 0).toFixed(1) + "%";
        els.metricCalls.textContent = fmtInt(vals.calls) + " / " + fmtInt(vals.hits);
        els.metricCost.textContent = fmtUsd(vals.cost);
      }

      // Tooltip helpers
      function showTooltip(evt, title, rows) {
        while (els.tooltip.firstChild) {
          els.tooltip.removeChild(els.tooltip.firstChild);
        }
        var heading = document.createElement("div");
        heading.className = "tooltip-title";
        heading.textContent = title;
        els.tooltip.appendChild(heading);

        for (var i = 0; i < rows.length; i++) {
          var r = rows[i];
          var line = document.createElement("div");
          line.className = "tooltip-row";
          var k = document.createElement("span");
          k.textContent = r[0];
          var v = document.createElement("strong");
          if (r[2]) v.className = "accent";
          v.textContent = r[1];
          line.appendChild(k);
          line.appendChild(v);
          els.tooltip.appendChild(line);
        }

        els.tooltip.classList.add("visible");
        els.tooltip.setAttribute("aria-hidden", "false");
        moveTooltip(evt);
      }

      function moveTooltip(evt) {
        var pad = 14;
        var rect = els.tooltip.getBoundingClientRect();
        var x = evt.clientX + pad;
        var y = evt.clientY + pad;
        if (x + rect.width > window.innerWidth - 10) {
          x = Math.max(10, evt.clientX - rect.width - pad);
        }
        if (y + rect.height > window.innerHeight - 10) {
          y = Math.max(10, evt.clientY - rect.height - pad);
        }
        els.tooltip.style.transform = "translate3d(" + Math.round(x) + "px, " + Math.round(y) + "px, 0)";
      }

      function hideTooltip() {
        els.tooltip.classList.remove("visible");
        els.tooltip.setAttribute("aria-hidden", "true");
      }

      function svgEl(tag, attrs) {
        var el = document.createElementNS(SVG_NS, tag);
        if (attrs) {
          var keys = Object.keys(attrs);
          for (var i = 0; i < keys.length; i++) {
            el.setAttribute(keys[i], String(attrs[keys[i]]));
          }
        }
        return el;
      }

      function renderToolChart(tools) {
        var host = els.toolChart;
        while (host.firstChild) host.removeChild(host.firstChild);

        if (!tools || tools.length === 0) {
          var empty = document.createElement("div");
          empty.className = "empty-state";
          empty.textContent = "No tool activity in this scope.";
          host.appendChild(empty);
          return;
        }

        var width = Math.max(280, Math.floor(host.clientWidth || 520));
        var labelCol = Math.min(185, Math.max(120, Math.floor(width * 0.34)));
        var valueCol = 96;
        var barArea = Math.max(60, width - labelCol - valueCol - 12);
        var rowHeight = 34;
        var height = tools.length * rowHeight + 8;

        var maxSaved = 1;
        for (var i = 0; i < tools.length; i++) {
          if (tools[i].savedTokens > maxSaved) maxSaved = tools[i].savedTokens;
        }

        var svg = svgEl("svg", {
          viewBox: "0 0 " + width + " " + height,
          width: width,
          height: height,
          role: "img",
          "aria-label": "Saved tokens by tool"
        });

        for (var idx = 0; idx < tools.length; idx++) {
          var row = tools[idx];
          var y = idx * rowHeight;
          var g = svgEl("g", { class: "svg-row" });

          g.appendChild(svgEl("rect", {
            class: "row-bg",
            x: 0,
            y: y,
            width: width,
            height: rowHeight - 2,
            rx: 4
          }));

          var labelText = svgEl("text", {
            x: 6,
            y: y + 21,
            fill: "#fafafa",
            "font-family": "ui-monospace, Consolas, monospace",
            "font-size": "12"
          });
          var displayName = row.name.length > 22 ? row.name.slice(0, 20) + ".." : row.name;
          labelText.textContent = displayName;
          g.appendChild(labelText);

          // Track hairline
          g.appendChild(svgEl("rect", {
            x: labelCol,
            y: y + 13,
            width: barArea,
            height: 8,
            rx: 2,
            fill: "rgba(255,255,255,0.06)"
          }));

          var barW = row.savedTokens > 0 ? Math.max(3, (row.savedTokens / maxSaved) * barArea) : 0;
          g.appendChild(svgEl("rect", {
            x: labelCol,
            y: y + 13,
            width: barW.toFixed(1),
            height: 8,
            rx: 2,
            fill: "#a3e635"
          }));

          var valText = svgEl("text", {
            x: width - 6,
            y: y + 21,
            "text-anchor": "end",
            fill: "#a1a1aa",
            "font-family": "ui-monospace, Consolas, monospace",
            "font-size": "11.5"
          });
          valText.textContent = fmtCompact(row.savedTokens) + " (" + row.savedPercent.toFixed(0) + "%)";
          g.appendChild(valText);

          (function (item) {
            g.addEventListener("pointerenter", function (evt) {
              showTooltip(evt, item.name, [
                ["Calls", fmtInt(item.calls)],
                ["Cache hits", fmtInt(item.cacheHits)],
                ["Raw tokens", fmtInt(item.rawTokens)],
                ["Sent tokens", fmtInt(item.sentTokens)],
                ["Saved", fmtInt(item.savedTokens) + " (" + item.savedPercent.toFixed(1) + "%)", true]
              ]);
            });
            g.addEventListener("pointermove", moveTooltip);
            g.addEventListener("pointerleave", hideTooltip);
          })(row);

          svg.appendChild(g);
        }

        host.appendChild(svg);
      }

      function renderProjectChart(projects) {
        var host = els.projectChart;
        while (host.firstChild) host.removeChild(host.firstChild);

        if (!projects || projects.length === 0) {
          var empty = document.createElement("div");
          empty.className = "empty-state";
          empty.textContent = "No project telemetry recorded yet.";
          host.appendChild(empty);
          return;
        }

        var visibleProjects = projects.slice(0, 8);
        var width = Math.max(280, Math.floor(host.clientWidth || 520));
        var labelCol = Math.min(160, Math.max(105, Math.floor(width * 0.30)));
        var valueCol = 92;
        var barArea = Math.max(60, width - labelCol - valueCol - 12);
        var rowHeight = 40;
        var height = visibleProjects.length * rowHeight + 8;

        var maxRaw = 1;
        for (var i = 0; i < visibleProjects.length; i++) {
          if (visibleProjects[i].rawTokens > maxRaw) maxRaw = visibleProjects[i].rawTokens;
          if (visibleProjects[i].sentTokens > maxRaw) maxRaw = visibleProjects[i].sentTokens;
        }

        var svg = svgEl("svg", {
          viewBox: "0 0 " + width + " " + height,
          width: width,
          height: height,
          role: "img",
          "aria-label": "Raw versus sent tokens by project"
        });

        for (var idx = 0; idx < visibleProjects.length; idx++) {
          var row = visibleProjects[idx];
          var y = idx * rowHeight;
          var g = svgEl("g", { class: "svg-row" });

          g.appendChild(svgEl("rect", {
            class: "row-bg",
            x: 0,
            y: y,
            width: width,
            height: rowHeight - 2,
            rx: 4
          }));

          var labelText = svgEl("text", {
            x: 6,
            y: y + 24,
            fill: "#fafafa",
            "font-family": "ui-monospace, Consolas, monospace",
            "font-size": "12"
          });
          var shortName = row.name || shortProjectName(row.projectRoot);
          if (shortName.length > 18) shortName = shortName.slice(0, 16) + "..";
          labelText.textContent = shortName;
          g.appendChild(labelText);

          var rawW = row.rawTokens > 0 ? Math.max(3, (row.rawTokens / maxRaw) * barArea) : 0;
          var sentW = row.sentTokens > 0 ? Math.max(3, (row.sentTokens / maxRaw) * barArea) : 0;

          // Raw bar
          g.appendChild(svgEl("rect", {
            x: labelCol,
            y: y + 10,
            width: rawW.toFixed(1),
            height: 7,
            rx: 2,
            fill: "#52525b"
          }));

          // Sent bar
          g.appendChild(svgEl("rect", {
            x: labelCol,
            y: y + 20,
            width: sentW.toFixed(1),
            height: 7,
            rx: 2,
            fill: "#a3e635"
          }));

          var valText = svgEl("text", {
            x: width - 6,
            y: y + 24,
            "text-anchor": "end",
            fill: "#a1a1aa",
            "font-family": "ui-monospace, Consolas, monospace",
            "font-size": "11.5"
          });
          valText.textContent = row.savedPercent.toFixed(1) + "% saved";
          g.appendChild(valText);

          (function (item) {
            g.addEventListener("pointerenter", function (evt) {
              showTooltip(evt, item.projectRoot, [
                ["Calls", fmtInt(item.calls)],
                ["Cache hits", fmtInt(item.cacheHits)],
                ["Raw tokens", fmtInt(item.rawTokens)],
                ["Sent tokens", fmtInt(item.sentTokens)],
                ["Saved", fmtInt(item.savedTokens) + " (" + item.savedPercent.toFixed(1) + "%)", true]
              ]);
            });
            g.addEventListener("pointermove", moveTooltip);
            g.addEventListener("pointerleave", hideTooltip);
          })(row);

          svg.appendChild(g);
        }

        host.appendChild(svg);
      }

      function renderTables(data) {
        // Tools table
        while (els.toolTbody.firstChild) els.toolTbody.removeChild(els.toolTbody.firstChild);
        els.toolCountNote.textContent = data.byTool.length + (data.byTool.length === 1 ? " tool" : " tools");

        if (data.byTool.length === 0) {
          var trEmpty = document.createElement("tr");
          var tdEmpty = document.createElement("td");
          tdEmpty.colSpan = 7;
          tdEmpty.className = "muted";
          tdEmpty.textContent = "No tool calls recorded in this scope.";
          trEmpty.appendChild(tdEmpty);
          els.toolTbody.appendChild(trEmpty);
        } else {
          for (var i = 0; i < data.byTool.length; i++) {
            var t = data.byTool[i];
            var tr = document.createElement("tr");
            var cells = [
              { text: t.name, cls: "name-col" },
              { text: fmtInt(t.calls), cls: "num muted" },
              { text: fmtInt(t.cacheHits), cls: "num muted" },
              { text: fmtInt(t.rawTokens), cls: "num muted" },
              { text: fmtInt(t.sentTokens), cls: "num" },
              { text: fmtInt(t.savedTokens), cls: "num" },
              { text: t.savedPercent.toFixed(1) + "%", cls: "num accent" }
            ];
            for (var c = 0; c < cells.length; c++) {
              var td = document.createElement("td");
              td.className = cells[c].cls;
              td.textContent = cells[c].text;
              tr.appendChild(td);
            }
            els.toolTbody.appendChild(tr);
          }
        }

        // Projects table
        while (els.projectTbody.firstChild) els.projectTbody.removeChild(els.projectTbody.firstChild);
        els.projectCountNote.textContent = data.byProject.length + (data.byProject.length === 1 ? " project" : " projects");

        if (data.byProject.length === 0) {
          var pTrEmpty = document.createElement("tr");
          var pTdEmpty = document.createElement("td");
          pTdEmpty.colSpan = 7;
          pTdEmpty.className = "muted";
          pTdEmpty.textContent = "No project telemetry recorded yet.";
          pTrEmpty.appendChild(pTdEmpty);
          els.projectTbody.appendChild(pTrEmpty);
        } else {
          for (var j = 0; j < data.byProject.length; j++) {
            var p = data.byProject[j];
            var pTr = document.createElement("tr");
            var pCells = [
              { text: p.projectRoot, cls: "name-col", title: p.projectRoot },
              { text: fmtInt(p.calls), cls: "num muted" },
              { text: fmtInt(p.cacheHits), cls: "num muted" },
              { text: fmtInt(p.rawTokens), cls: "num muted" },
              { text: fmtInt(p.sentTokens), cls: "num" },
              { text: fmtInt(p.savedTokens), cls: "num" },
              { text: p.savedPercent.toFixed(1) + "%", cls: "num accent" }
            ];
            for (var k = 0; k < pCells.length; k++) {
              var pTd = document.createElement("td");
              pTd.className = pCells[k].cls;
              if (pCells[k].title) pTd.title = pCells[k].title;
              pTd.textContent = pCells[k].text;
              pTr.appendChild(pTd);
            }
            els.projectTbody.appendChild(pTr);
          }
        }
      }

      function syncSelectors(data) {
        // Project select
        var currentProj = state.project;
        while (els.projectSelect.firstChild) {
          els.projectSelect.removeChild(els.projectSelect.firstChild);
        }
        var allOpt = document.createElement("option");
        allOpt.value = "";
        allOpt.textContent = "All projects";
        els.projectSelect.appendChild(allOpt);

        for (var i = 0; i < data.projects.length; i++) {
          var root = data.projects[i];
          var opt = document.createElement("option");
          opt.value = root;
          opt.textContent = shortProjectName(root) + " — " + root;
          els.projectSelect.appendChild(opt);
        }
        els.projectSelect.value = currentProj;

        // Model select
        var selectedId = data.pricing && data.pricing.selected ? data.pricing.selected.id : "";
        while (els.modelSelect.firstChild) {
          els.modelSelect.removeChild(els.modelSelect.firstChild);
        }
        var profiles = data.pricing ? data.pricing.profiles : [];
        for (var m = 0; m < profiles.length; m++) {
          var prof = profiles[m];
          var mOpt = document.createElement("option");
          mOpt.value = prof.id;
          mOpt.textContent = prof.label;
          els.modelSelect.appendChild(mOpt);
        }
        if (selectedId) {
          els.modelSelect.value = selectedId;
          state.model = selectedId;
        }
      }

      function render(data) {
        state.data = data;
        els.versionTag.textContent = "v" + (data.version || "1.0.0");

        if (data.scope && data.scope.project) {
          els.scopeCaption.textContent = "PROJECT · " + data.scope.project;
        } else {
          els.scopeCaption.textContent = "GLOBAL TELEMETRY";
        }
        els.updatedCaption.textContent = "UPDATED " + (data.updatedAt || "—");

        var t = data.totals;
        els.metricSavedSub.textContent = fmtInt(t.rawTokens) + " raw → " + fmtInt(t.sentTokens) + " sent";
        var hitRate = t.calls > 0 ? (t.cacheHits / t.calls) * 100 : 0;
        els.metricHitRate.textContent = hitRate.toFixed(1) + "% cache hit rate";
        var selectedTariff = data.pricing && data.pricing.selected ? data.pricing.selected.label : "selected rate";
        els.metricTariffSub.textContent = selectedTariff;

        els.emptyNotice.style.display = t.calls === 0 ? "inline" : "none";

        syncSelectors(data);
        animateCounters(t, data.estimatedCostSavedUsd);
        renderToolChart(data.byTool);
        renderProjectChart(data.byProject);
        renderTables(data);
      }

      function buildMarkdownReport(data) {
        if (!data) return "";
        var t = data.totals;
        var scopeLabel = data.scope && data.scope.project ? data.scope.project : "Global (All Projects)";
        var tariff = data.pricing && data.pricing.selected ? data.pricing.selected.label : "Default";
        var lines = [];
        lines.push("# Token Diet MCP — Savings Report");
        lines.push("");
        lines.push("- **Scope:** " + scopeLabel);
        lines.push("- **Updated:** " + data.updatedAt);
        lines.push("- **Tariff:** " + tariff);
        lines.push("");
        lines.push("| Metric | Value |");
        lines.push("| --- | ---: |");
        lines.push("| Total Intercepted Calls | " + fmtInt(t.calls) + " |");
        lines.push("| Cache Hits | " + fmtInt(t.cacheHits) + " |");
        lines.push("| Original Raw Tokens | " + fmtInt(t.rawTokens) + " |");
        lines.push("| Tokens Sent to Model | " + fmtInt(t.sentTokens) + " |");
        lines.push("| Total Saved Tokens | " + fmtInt(t.savedTokens) + " |");
        lines.push("| Overall Savings % | " + t.savedPercent.toFixed(1) + "% |");
        lines.push("| Estimated Cost Saved | " + fmtUsd(data.estimatedCostSavedUsd) + " |");

        if (data.byTool.length > 0) {
          lines.push("");
          lines.push("## Breakdown by Tool");
          lines.push("");
          lines.push("| Tool | Calls | Hits | Raw | Sent | Saved | Savings % |");
          lines.push("| --- | ---: | ---: | ---: | ---: | ---: | ---: |");
          for (var i = 0; i < data.byTool.length; i++) {
            var r = data.byTool[i];
            lines.push(
              "| " + r.name + " | " + fmtInt(r.calls) + " | " + fmtInt(r.cacheHits) +
              " | " + fmtInt(r.rawTokens) + " | " + fmtInt(r.sentTokens) +
              " | " + fmtInt(r.savedTokens) + " | " + r.savedPercent.toFixed(1) + "% |"
            );
          }
        }

        if (data.byProject.length > 0) {
          lines.push("");
          lines.push("## Breakdown by Project");
          lines.push("");
          lines.push("| Project | Calls | Hits | Raw | Sent | Saved | Savings % |");
          lines.push("| --- | ---: | ---: | ---: | ---: | ---: | ---: |");
          for (var j = 0; j < data.byProject.length; j++) {
            var p = data.byProject[j];
            lines.push(
              "| " + p.projectRoot + " | " + fmtInt(p.calls) + " | " + fmtInt(p.cacheHits) +
              " | " + fmtInt(p.rawTokens) + " | " + fmtInt(p.sentTokens) +
              " | " + fmtInt(p.savedTokens) + " | " + p.savedPercent.toFixed(1) + "% |"
            );
          }
        }

        return lines.join("\\n");
      }

      function copyText(text) {
        if (navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
          return navigator.clipboard.writeText(text).catch(function () {
            fallbackCopy(text);
          });
        }
        fallbackCopy(text);
        return Promise.resolve();
      }

      function fallbackCopy(text) {
        var area = document.createElement("textarea");
        area.value = text;
        area.setAttribute("readonly", "");
        area.style.position = "fixed";
        area.style.top = "-9999px";
        document.body.appendChild(area);
        area.select();
        try {
          document.execCommand("copy");
        } catch (e) {
          // Ignore
        }
        document.body.removeChild(area);
      }

      function refresh() {
        var params = new URLSearchParams();
        if (state.project) params.set("project", state.project);
        if (state.model) params.set("model", state.model);
        var qs = params.toString();
        var url = "/api/stats" + (qs ? "?" + qs : "");

        return fetch(url, { cache: "no-store" })
          .then(function (res) {
            if (!res.ok) throw new Error("HTTP " + res.status);
            return res.json();
          })
          .then(function (data) {
            render(data);
          })
          .catch(function () {
            // Keep existing view on transient fetch failure
          });
      }

      els.projectSelect.addEventListener("change", function () {
        state.project = els.projectSelect.value;
        refresh();
      });

      els.modelSelect.addEventListener("change", function () {
        state.model = els.modelSelect.value;
        try {
          window.localStorage.setItem(STORAGE_MODEL_KEY, state.model);
        } catch (e) {
          // Ignore
        }
        refresh();
      });

      var copyResetTimer = null;
      els.copyBtn.addEventListener("click", function () {
        var md = buildMarkdownReport(state.data);
        window.__lastReport = md;
        copyText(md).then(function () {
          els.copyBtn.textContent = "Copied ✓";
          els.copyBtn.setAttribute("data-copied", "true");
          if (copyResetTimer) clearTimeout(copyResetTimer);
          copyResetTimer = setTimeout(function () {
            els.copyBtn.textContent = "Copy Markdown Report";
            els.copyBtn.removeAttribute("data-copied");
          }, 2000);
        });
      });

      // Responsive SVG re-render
      var resizeTimer = null;
      if (typeof ResizeObserver === "function") {
        var ro = new ResizeObserver(function () {
          if (!state.data) return;
          if (resizeTimer) clearTimeout(resizeTimer);
          resizeTimer = setTimeout(function () {
            renderToolChart(state.data.byTool);
            renderProjectChart(state.data.byProject);
          }, 80);
        });
        ro.observe(els.toolChart);
        ro.observe(els.projectChart);
      }

      // Scroll reveal
      var revealEls = document.querySelectorAll(".reveal");
      if (reducedMotion || typeof IntersectionObserver !== "function") {
        for (var r = 0; r < revealEls.length; r++) {
          revealEls[r].classList.add("is-visible");
        }
      } else {
        var io = new IntersectionObserver(function (entries) {
          for (var e = 0; e < entries.length; e++) {
            if (entries[e].isIntersecting) {
              entries[e].target.classList.add("is-visible");
              io.unobserve(entries[e].target);
            }
          }
        }, { threshold: 0.05 });
        for (var r2 = 0; r2 < revealEls.length; r2++) {
          io.observe(revealEls[r2]);
        }
      }

      // Live SSE stream
      if (typeof EventSource === "function") {
        var source = new EventSource("/api/stream");
        source.addEventListener("open", function () {
          setLiveState("live", "live");
        });
        source.addEventListener("stats", function () {
          setLiveState("live", "live");
          refresh();
        });
        source.addEventListener("error", function () {
          if (source.readyState === EventSource.CLOSED) {
            setLiveState("offline", "offline");
          } else {
            setLiveState("reconnecting", "reconnecting");
          }
        });
      } else {
        setLiveState("offline", "static");
      }

      refresh();
    })();
  </script>
</body>
</html>
`;
