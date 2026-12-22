import { randomBytes } from "node:crypto";
import type { FastifyInstance, FastifyPluginAsync, FastifyReply } from "fastify";

export interface DashboardRoutesOptions {
  /** Optional route prefix override (defaults to serving `/dashboard` and `/dashboard/`). */
  basePath?: string;
}

const SECURITY_HEADERS: Record<string, string> = {
  "content-type": "text/html; charset=utf-8",
  "cache-control": "no-store, max-age=0",
  "x-content-type-options": "nosniff",
  "x-frame-options": "DENY",
  "referrer-policy": "no-referrer",
  "permissions-policy": "geolocation=(), microphone=(), camera=()",
};

function buildCsp(nonce: string): string {
  return [
    "default-src 'none'",
    `script-src 'nonce-${nonce}'`,
    `style-src 'nonce-${nonce}'`,
    "connect-src 'self'",
    "img-src 'self' data:",
    "font-src 'self'",
    "base-uri 'none'",
    "form-action 'self'",
    "frame-ancestors 'none'",
  ].join("; ");
}

function sendDashboardHtml(reply: FastifyReply): FastifyReply {
  const nonce = randomBytes(16).toString("base64");
  reply.header("content-security-policy", buildCsp(nonce));
  for (const [k, v] of Object.entries(SECURITY_HEADERS)) {
    reply.header(k, v);
  }
  return reply.status(200).send(buildDashboardHtml(nonce));
}

export function buildDashboardHtml(nonce: string): string {
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Memory Server — Review &amp; Debug Dashboard</title>
  <style nonce="${nonce}">
    :root {
      --bg: #0b1020;
      --bg-elev: #12192e;
      --bg-card: #161f38;
      --bg-input: #0e1528;
      --border: #263253;
      --border-strong: #374875;
      --text: #e6ecff;
      --text-muted: #9aa7cc;
      --text-dim: #6f7da6;
      --accent: #6366f1;
      --accent-hover: #818cf8;
      --accent-soft: rgba(99, 102, 241, 0.16);
      --ok: #10b981;
      --ok-soft: rgba(16, 185, 129, 0.16);
      --warn: #f59e0b;
      --warn-soft: rgba(245, 158, 11, 0.16);
      --danger: #ef4444;
      --danger-soft: rgba(239, 68, 68, 0.16);
      --info: #38bdf8;
      --info-soft: rgba(56, 189, 248, 0.16);
      --mono: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
      --sans: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Inter, sans-serif;
      --radius: 10px;
    }

    * { box-sizing: border-box; }

    body {
      margin: 0;
      font-family: var(--sans);
      background: var(--bg);
      color: var(--text);
      line-height: 1.45;
      font-size: 14px;
    }

    header.topbar {
      position: sticky;
      top: 0;
      z-index: 20;
      background: rgba(11, 16, 32, 0.94);
      backdrop-filter: blur(10px);
      border-bottom: 1px solid var(--border);
      padding: 12px 20px;
    }

    .topbar-inner {
      max-width: 1440px;
      margin: 0 auto;
      display: flex;
      flex-wrap: wrap;
      gap: 12px;
      align-items: center;
      justify-content: space-between;
    }

    .brand {
      display: flex;
      align-items: center;
      gap: 10px;
    }

    .brand-mark {
      width: 32px;
      height: 32px;
      border-radius: 8px;
      background: linear-gradient(135deg, #6366f1, #38bdf8);
      display: grid;
      place-items: center;
      font-weight: 700;
      color: #fff;
      font-size: 15px;
      flex-shrink: 0;
    }

    .brand h1 {
      margin: 0;
      font-size: 16px;
      font-weight: 600;
      letter-spacing: -0.01em;
    }

    .brand .subtitle {
      font-size: 12px;
      color: var(--text-muted);
    }

    .auth-controls {
      display: flex;
      flex-wrap: wrap;
      gap: 8px;
      align-items: center;
    }

    input, select, textarea, button {
      font-family: inherit;
      font-size: 13px;
    }

    input[type="text"],
    input[type="password"],
    input[type="number"],
    input[type="datetime-local"],
    select,
    textarea {
      background: var(--bg-input);
      color: var(--text);
      border: 1px solid var(--border);
      border-radius: 7px;
      padding: 7px 10px;
      outline: none;
      transition: border-color 0.15s ease;
    }

    input:focus, select:focus, textarea:focus {
      border-color: var(--accent);
    }

    textarea {
      width: 100%;
      resize: vertical;
      font-family: var(--mono);
      font-size: 12px;
    }

    button {
      border: 1px solid var(--border-strong);
      background: var(--bg-card);
      color: var(--text);
      border-radius: 7px;
      padding: 7px 12px;
      cursor: pointer;
      font-weight: 500;
      transition: background 0.15s ease, border-color 0.15s ease;
    }

    button:hover:not(:disabled) {
      background: #1e2a4a;
      border-color: #4b5f96;
    }

    button:disabled {
      opacity: 0.5;
      cursor: not-allowed;
    }

    button.primary {
      background: var(--accent);
      border-color: var(--accent);
      color: #fff;
    }

    button.primary:hover:not(:disabled) {
      background: var(--accent-hover);
      border-color: var(--accent-hover);
    }

    button.danger {
      background: var(--danger-soft);
      border-color: rgba(239, 68, 68, 0.45);
      color: #fca5a5;
    }

    button.danger:hover:not(:disabled) {
      background: rgba(239, 68, 68, 0.28);
    }

    button.success {
      background: var(--ok-soft);
      border-color: rgba(16, 185, 129, 0.45);
      color: #6ee7b7;
    }

    button.success:hover:not(:disabled) {
      background: rgba(16, 185, 129, 0.28);
    }

    button.small {
      padding: 4px 9px;
      font-size: 12px;
    }

    .badge {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      padding: 3px 9px;
      border-radius: 999px;
      font-size: 12px;
      font-weight: 500;
      border: 1px solid var(--border);
      background: var(--bg-elev);
      color: var(--text-muted);
      white-space: nowrap;
    }

    .badge.ok { background: var(--ok-soft); color: #6ee7b7; border-color: rgba(16, 185, 129, 0.35); }
    .badge.warn { background: var(--warn-soft); color: #fcd34d; border-color: rgba(245, 158, 11, 0.35); }
    .badge.danger { background: var(--danger-soft); color: #fca5a5; border-color: rgba(239, 68, 68, 0.35); }
    .badge.info { background: var(--info-soft); color: #7dd3fc; border-color: rgba(56, 189, 248, 0.35); }

    .dot {
      width: 7px;
      height: 7px;
      border-radius: 50%;
      background: currentColor;
      display: inline-block;
    }

    .container {
      max-width: 1440px;
      margin: 0 auto;
      padding: 18px 20px 48px;
    }

    .context-strip {
      display: flex;
      flex-wrap: wrap;
      gap: 10px;
      align-items: center;
      justify-content: space-between;
      padding: 10px 14px;
      background: var(--bg-elev);
      border: 1px solid var(--border);
      border-radius: var(--radius);
      margin-bottom: 16px;
    }

    .context-group {
      display: flex;
      flex-wrap: wrap;
      gap: 10px;
      align-items: center;
    }

    .mono { font-family: var(--mono); }
    .muted { color: var(--text-muted); }
    .dim { color: var(--text-dim); }

    .tabs {
      display: flex;
      flex-wrap: wrap;
      gap: 6px;
      border-bottom: 1px solid var(--border);
      margin-bottom: 16px;
      padding-bottom: 10px;
    }

    .tab-btn {
      background: transparent;
      border-color: transparent;
      color: var(--text-muted);
      padding: 8px 14px;
      border-radius: 8px;
    }

    .tab-btn.active {
      background: var(--accent-soft);
      border-color: rgba(99, 102, 241, 0.45);
      color: #fff;
    }

    .tab-panel { display: none; }
    .tab-panel.active { display: block; }

    .card {
      background: var(--bg-card);
      border: 1px solid var(--border);
      border-radius: var(--radius);
      padding: 16px;
      margin-bottom: 16px;
    }

    .card-header {
      display: flex;
      flex-wrap: wrap;
      justify-content: space-between;
      align-items: center;
      gap: 10px;
      margin-bottom: 12px;
    }

    .card-title {
      margin: 0;
      font-size: 15px;
      font-weight: 600;
    }

    .grid-2 {
      display: grid;
      grid-template-columns: 1.25fr 1fr;
      gap: 16px;
      align-items: start;
    }

    .grid-equal {
      display: grid;
      grid-template-columns: repeat(2, minmax(0, 1fr));
      gap: 16px;
      align-items: start;
    }

    .kpi-grid {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(150px, 1fr));
      gap: 10px;
      margin-bottom: 14px;
    }

    .kpi {
      background: var(--bg-elev);
      border: 1px solid var(--border);
      border-radius: 8px;
      padding: 10px 12px;
    }

    .kpi-label {
      font-size: 11px;
      text-transform: uppercase;
      letter-spacing: 0.04em;
      color: var(--text-muted);
    }

    .kpi-value {
      font-size: 18px;
      font-weight: 600;
      margin-top: 2px;
      font-family: var(--mono);
    }

    .form-grid {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(180px, 1fr));
      gap: 10px;
      margin-bottom: 12px;
    }

    .field {
      display: flex;
      flex-direction: column;
      gap: 4px;
    }

    .field label {
      font-size: 12px;
      color: var(--text-muted);
      font-weight: 500;
    }

    .checkbox-row {
      display: flex;
      align-items: center;
      gap: 8px;
      padding-top: 20px;
    }

    .table-wrap {
      overflow-x: auto;
      border: 1px solid var(--border);
      border-radius: 8px;
    }

    table {
      width: 100%;
      border-collapse: collapse;
      font-size: 13px;
    }

    th, td {
      padding: 9px 11px;
      border-bottom: 1px solid var(--border);
      text-align: left;
      vertical-align: top;
    }

    th {
      background: var(--bg-elev);
      color: var(--text-muted);
      font-size: 11px;
      text-transform: uppercase;
      letter-spacing: 0.04em;
      font-weight: 600;
    }

    tr:last-child td { border-bottom: none; }
    tr.selectable { cursor: pointer; }
    tr.selectable:hover td { background: rgba(99, 102, 241, 0.08); }
    tr.selected td { background: rgba(99, 102, 241, 0.16); }

    .text-preview {
      max-width: 420px;
      white-space: pre-wrap;
      word-break: break-word;
    }

    .status-banner {
      padding: 10px 14px;
      border-radius: 8px;
      margin-bottom: 14px;
      border: 1px solid var(--border);
      background: var(--bg-elev);
      display: none;
      align-items: center;
      justify-content: space-between;
      gap: 10px;
    }

    .status-banner.visible { display: flex; }
    .status-banner.error { background: var(--danger-soft); border-color: rgba(239, 68, 68, 0.45); color: #fecaca; }
    .status-banner.ok { background: var(--ok-soft); border-color: rgba(16, 185, 129, 0.45); color: #a7f3d0; }
    .status-banner.info { background: var(--info-soft); border-color: rgba(56, 189, 248, 0.45); color: #bae6fd; }

    .signal-bars {
      display: grid;
      gap: 6px;
      margin-top: 8px;
    }

    .signal-row {
      display: grid;
      grid-template-columns: 76px 1fr 56px;
      align-items: center;
      gap: 8px;
      font-size: 12px;
    }

    .bar-track {
      height: 8px;
      background: var(--bg-input);
      border-radius: 999px;
      overflow: hidden;
      border: 1px solid var(--border);
    }

    .bar-fill {
      height: 100%;
      border-radius: 999px;
      background: var(--accent);
      width: 0%;
    }

    .bar-fill.vector { background: #6366f1; }
    .bar-fill.bm25 { background: #10b981; }
    .bar-fill.entity { background: #38bdf8; }
    .bar-fill.recency { background: #f59e0b; }
    .bar-fill.temporal { background: #ec4899; }

    pre.code-box {
      margin: 0;
      padding: 10px 12px;
      background: var(--bg-input);
      border: 1px solid var(--border);
      border-radius: 8px;
      font-family: var(--mono);
      font-size: 12px;
      white-space: pre-wrap;
      word-break: break-word;
      max-height: 320px;
      overflow: auto;
    }

    .history-item {
      border: 1px solid var(--border);
      background: var(--bg-elev);
      border-radius: 8px;
      padding: 10px 12px;
      margin-bottom: 8px;
    }

    .btn-row {
      display: flex;
      flex-wrap: wrap;
      gap: 8px;
      align-items: center;
    }

    .empty-state {
      padding: 24px;
      text-align: center;
      color: var(--text-muted);
      border: 1px dashed var(--border);
      border-radius: 8px;
    }

    .hidden { display: none !important; }
    .mt-2 { margin-top: 8px; }
    .mt-3 { margin-top: 12px; }
    .mt-35 { margin-top: 14px; }
    .mb-2 { margin-bottom: 8px; }
    .mb-25 { margin-bottom: 10px; }
    .mb-3 { margin-bottom: 12px; }
    .mb-35 { margin-bottom: 14px; }
    .text-xs { font-size: 11px; }
    .text-sm { font-size: 12px; }
    .fs-13 { font-size: 13px; }
    .fs-14 { font-size: 14px; }
    .w-78 { width: 78px; }
    .justify-between { justify-content: space-between; }
    .pre-wrap { white-space: pre-wrap; }

    @media (max-width: 1024px) {
      .grid-2, .grid-equal {
        grid-template-columns: 1fr;
      }
    }
  </style>
</head>
<body>
  <header class="topbar">
    <div class="topbar-inner">
      <div class="brand">
        <div class="brand-mark">M</div>
        <div>
          <h1>Memory Server Console</h1>
          <div class="subtitle">C5 Review, B7 Search Debug, Audit &amp; Quotas</div>
        </div>
      </div>

      <div class="auth-controls">
        <span id="health-badge" class="badge"><span class="dot"></span><span>Checking /readyz...</span></span>
        <form id="auth-form" class="btn-row">
          <input id="api-key-input" type="password" autocomplete="off" placeholder="Bearer API key (mk_...)" aria-label="Bearer API Key" />
          <button type="submit" class="primary">Connect</button>
          <button type="button" id="signout-btn">Sign Out</button>
        </form>
      </div>
    </div>
  </header>

  <main class="container">
    <div id="global-banner" class="status-banner" role="status">
      <span id="global-banner-text"></span>
      <button type="button" id="dismiss-banner-btn" class="small">Dismiss</button>
    </div>

    <section class="context-strip" aria-label="Tenant and Namespace Context">
      <div class="context-group">
        <span class="muted">Tenant:</span>
        <strong id="tenant-display" class="mono">Not connected</strong>
        <span class="muted">Namespace:</span>
        <select id="namespace-select" aria-label="Namespace selector">
          <option value="default">default</option>
        </select>
        <input id="namespace-custom-input" type="text" placeholder="Add/open namespace..." aria-label="Custom namespace" />
        <button type="button" id="apply-namespace-btn" class="small">Use</button>
      </div>
      <div class="context-group">
        <button type="button" id="refresh-context-btn" class="small">Sync Namespaces</button>
        <button type="button" id="refresh-health-btn" class="small">Check /readyz</button>
      </div>
    </section>

    <nav class="tabs" role="tablist" aria-label="Dashboard Sections">
      <button type="button" class="tab-btn active" data-tab="browse" role="tab" aria-selected="true">Browse &amp; Search</button>
      <button type="button" class="tab-btn" data-tab="review" role="tab" aria-selected="false">Review Queue <span id="review-count-badge" class="badge small">0</span></button>
      <button type="button" class="tab-btn" data-tab="debug" role="tab" aria-selected="false">Search Debug (B7)</button>
      <button type="button" class="tab-btn" data-tab="governance" role="tab" aria-selected="false">Usage, Audit &amp; Quotas</button>
    </nav>

    <!-- TAB 1: BROWSE & SEARCH + MEMORY INSPECTOR -->
    <section id="tab-browse" class="tab-panel active" role="tabpanel">
      <div class="grid-2">
        <div>
          <div class="card">
            <div class="card-header">
              <h2 class="card-title">Browse &amp; Search Memories</h2>
              <button type="button" id="toggle-create-btn" class="small primary">+ Put Memory</button>
            </div>

            <form id="create-memory-form" class="card hidden">
              <div class="card-header">
                <strong class="card-title">Create New Memory</strong>
                <button type="button" id="cancel-create-btn" class="small">Close</button>
              </div>
              <div class="form-grid">
                <div class="field">
                  <label for="new-ns">Namespace</label>
                  <input id="new-ns" type="text" required value="default" />
                </div>
                <div class="field">
                  <label for="new-key">Key (optional)</label>
                  <input id="new-key" type="text" placeholder="auto-uuid if empty" />
                </div>
                <div class="field">
                  <label for="new-source">Source</label>
                  <input id="new-source" type="text" required value="dashboard:manual" />
                </div>
                <div class="field">
                  <label for="new-category">Category</label>
                  <input id="new-category" type="text" placeholder="preference, profile..." />
                </div>
                <div class="field">
                  <label for="new-trust">Trust Level</label>
                  <select id="new-trust">
                    <option value="trusted">trusted</option>
                    <option value="untrusted">untrusted</option>
                    <option value="quarantined">quarantined</option>
                  </select>
                </div>
              </div>
              <div class="field mb-25">
                <label for="new-text">Text</label>
                <textarea id="new-text" rows="3" required placeholder="Fact statement..."></textarea>
              </div>
              <div class="btn-row">
                <button type="submit" class="primary">Save Memory</button>
              </div>
            </form>

            <form id="browse-form">
              <div class="form-grid">
                <div class="field">
                  <label for="browse-query">Search Query (blank = list namespace)</label>
                  <input id="browse-query" type="text" placeholder="Natural language query..." />
                </div>
                <div class="field">
                  <label for="browse-category">Category Filter</label>
                  <input id="browse-category" type="text" placeholder="e.g. preference" />
                </div>
                <div class="field">
                  <label for="browse-trust">Trust Level</label>
                  <select id="browse-trust">
                    <option value="">All</option>
                    <option value="trusted">trusted</option>
                    <option value="untrusted">untrusted</option>
                    <option value="quarantined">quarantined</option>
                  </select>
                </div>
                <div class="field">
                  <label for="browse-asof">asOf Timestamp</label>
                  <input id="browse-asof" type="datetime-local" />
                </div>
                <div class="field">
                  <label for="browse-limit">Limit</label>
                  <select id="browse-limit">
                    <option value="25">25</option>
                    <option value="50" selected>50</option>
                    <option value="100">100</option>
                  </select>
                </div>
                <div class="checkbox-row">
                  <input id="browse-include-quarantined" type="checkbox" />
                  <label for="browse-include-quarantined">includeQuarantined</label>
                </div>
              </div>
              <div class="btn-row">
                <button type="submit" class="primary">Load / Search</button>
                <button type="button" id="browse-clear-asof-btn" class="small">Clear asOf</button>
                <button type="button" id="browse-next-btn" class="small" disabled>Next Page</button>
                <span id="browse-meta" class="muted"></span>
              </div>
            </form>
          </div>

          <div class="card">
            <div class="card-header">
              <h3 class="card-title">Memories</h3>
              <span id="browse-count" class="badge">0 items</span>
            </div>
            <div id="browse-results-wrap">
              <div class="empty-state">Connect with an API key and click Load / Search.</div>
            </div>
          </div>
        </div>

        <!-- MEMORY INSPECTOR / EDITOR / REVISION HISTORY -->
        <aside id="inspector-card" class="card" aria-label="Memory Inspector">
          <div class="card-header">
            <h2 class="card-title">Memory Inspector</h2>
            <span id="inspector-rev-badge" class="badge">No selection</span>
          </div>
          <div id="inspector-empty" class="empty-state">
            Select a memory from Browse, Review Queue, or Search Debug to inspect, edit with optimistic revision locking, delete, or view revision history.
          </div>
          <div id="inspector-body" class="hidden">
            <div class="kpi-grid">
              <div class="kpi"><div class="kpi-label">Namespace / Key</div><div id="insp-ref" class="kpi-value fs-13"></div></div>
              <div class="kpi"><div class="kpi-label">Revision</div><div id="insp-rev" class="kpi-value"></div></div>
              <div class="kpi"><div class="kpi-label">Trust</div><div id="insp-trust" class="kpi-value fs-14"></div></div>
              <div class="kpi"><div class="kpi-label">Embedded</div><div id="insp-embedded" class="kpi-value fs-14"></div></div>
            </div>

            <div id="insp-meta-details" class="muted text-sm mb-3"></div>

            <form id="edit-memory-form">
              <div class="field mb-2">
                <label for="edit-text">Text</label>
                <textarea id="edit-text" rows="4" required></textarea>
              </div>
              <div class="form-grid">
                <div class="field">
                  <label for="edit-source">Source</label>
                  <input id="edit-source" type="text" required />
                </div>
                <div class="field">
                  <label for="edit-category">Category</label>
                  <input id="edit-category" type="text" />
                </div>
                <div class="field">
                  <label for="edit-speaker">Speaker</label>
                  <input id="edit-speaker" type="text" />
                </div>
                <div class="field">
                  <label for="edit-trust">Trust Level</label>
                  <select id="edit-trust">
                    <option value="trusted">trusted</option>
                    <option value="untrusted">untrusted</option>
                    <option value="quarantined">quarantined</option>
                  </select>
                </div>
              </div>
              <div class="field mb-25">
                <label for="edit-metadata">Metadata (JSON)</label>
                <textarea id="edit-metadata" rows="4"></textarea>
              </div>
              <div class="btn-row mb-35">
                <button type="submit" class="primary">Update (expectedRevision=<span id="edit-expected-rev">0</span>)</button>
                <button type="button" id="reload-inspector-btn">Reload Latest</button>
                <button type="button" id="delete-memory-btn" class="danger">Delete Memory</button>
              </div>
            </form>

            <div class="card-header mt-2">
              <h3 class="card-title">Revision History</h3>
              <button type="button" id="refresh-history-btn" class="small">Refresh</button>
            </div>
            <div id="history-list"></div>
          </div>
        </aside>
      </div>
    </section>

    <!-- TAB 2: REVIEW QUEUE -->
    <section id="tab-review" class="tab-panel" role="tabpanel">
      <div class="card">
        <div class="card-header">
          <div>
            <h2 class="card-title">Trust &amp; Confidence Review Queue</h2>
            <div class="muted text-sm">Surfaces quarantined, untrusted, and low-confidence memories across the tenant for human approval or rejection.</div>
          </div>
          <div class="btn-row">
            <label for="review-confidence-threshold" class="muted">Low confidence &lt;</label>
            <input id="review-confidence-threshold" type="number" min="0" max="1" step="0.05" value="0.70" class="w-78" />
            <select id="review-filter-mode" aria-label="Review queue filter">
              <option value="all">Quarantined + Low Confidence</option>
              <option value="quarantined">Quarantined Only</option>
              <option value="low_confidence">Low Confidence Only</option>
            </select>
            <button type="button" id="load-review-btn" class="primary">Refresh Queue</button>
          </div>
        </div>
        <div id="review-queue-wrap">
          <div class="empty-state">Click Refresh Queue to scan for quarantined or low-confidence memories.</div>
        </div>
      </div>
    </section>

    <!-- TAB 3: SEARCH DEBUG VIEW (B7) -->
    <section id="tab-debug" class="tab-panel" role="tabpanel">
      <div class="grid-equal">
        <div class="card">
          <div class="card-header">
            <h2 class="card-title">Search Explain &amp; Context Assembly (POST /v1/search)</h2>
            <span class="badge info">explain: true &amp; assembleContext: true</span>
          </div>
          <form id="debug-search-form">
            <div class="form-grid">
              <div class="field">
                <label for="dbg-ns">Namespace</label>
                <input id="dbg-ns" type="text" required value="default" />
              </div>
              <div class="field">
                <label for="dbg-query">Query</label>
                <input id="dbg-query" type="text" required placeholder="What does the user prefer?" />
              </div>
              <div class="field">
                <label for="dbg-limit">Limit</label>
                <input id="dbg-limit" type="number" min="1" max="50" value="10" />
              </div>
              <div class="field">
                <label for="dbg-budget">Token Budget</label>
                <input id="dbg-budget" type="number" min="100" max="128000" value="4000" />
              </div>
              <div class="field">
                <label for="dbg-abstain">Abstention Threshold</label>
                <input id="dbg-abstain" type="number" min="0" max="1" step="0.01" placeholder="default 0.22" />
              </div>
              <div class="field">
                <label for="dbg-asof">asOf Timestamp</label>
                <input id="dbg-asof" type="datetime-local" />
              </div>
              <div class="checkbox-row">
                <input id="dbg-include-quarantined" type="checkbox" />
                <label for="dbg-include-quarantined">includeQuarantined</label>
              </div>
              <div class="checkbox-row">
                <input id="dbg-rerank" type="checkbox" />
                <label for="dbg-rerank">rerank (M2)</label>
              </div>
            </div>
            <div class="btn-row">
              <button type="submit" class="primary">Run Debug Search</button>
              <button type="button" id="dbg-clear-asof-btn" class="small">Clear asOf</button>
            </div>
          </form>

          <div id="debug-summary-kpis" class="kpi-grid mt-35"></div>
          <div id="debug-abstention-note"></div>
          <div id="debug-hits-wrap" class="mt-3">
            <div class="empty-state">Run a search with explain=true to inspect per-signal scores (vector, bm25, entity, recency, temporal).</div>
          </div>
        </div>

        <div>
          <div class="card">
            <div class="card-header">
              <h2 class="card-title">Assembled Context</h2>
              <span id="dbg-context-stats" class="badge">0 tokens</span>
            </div>
            <pre id="dbg-context-text" class="code-box">No context assembled yet.</pre>
          </div>

          <div class="card">
            <div class="card-header">
              <h2 class="card-title">Why-Not Diagnostic (POST /v1/search/why-not)</h2>
            </div>
            <form id="whynot-form">
              <div class="form-grid">
                <div class="field">
                  <label for="wn-ns">Namespace</label>
                  <input id="wn-ns" type="text" required value="default" />
                </div>
                <div class="field">
                  <label for="wn-key">Memory Key</label>
                  <input id="wn-key" type="text" required placeholder="memory-key" />
                </div>
                <div class="field">
                  <label for="wn-query">Query</label>
                  <input id="wn-query" type="text" required placeholder="Query to test..." />
                </div>
              </div>
              <div class="btn-row mb-25">
                <button type="submit" class="primary">Diagnose Why-Not</button>
              </div>
            </form>
            <div id="whynot-result-wrap">
              <div class="empty-state">Enter a namespace, memory key, and query to inspect exclusion reasons (expired, quarantined, superseded, scope_denied, below_abstention, out_of_top_k, etc.).</div>
            </div>
          </div>
        </div>
      </div>
    </section>

    <!-- TAB 4: USAGE, AUDIT & QUOTAS -->
    <section id="tab-governance" class="tab-panel" role="tabpanel">
      <div class="grid-equal">
        <div class="card">
          <div class="card-header">
            <h2 class="card-title">Tenant Quotas &amp; Plan (/v1/quotas)</h2>
            <button type="button" id="load-quotas-btn" class="small">Refresh Quotas</button>
          </div>
          <div id="quotas-status-note" class="muted mb-25"></div>
          <form id="quotas-form">
            <div class="form-grid">
              <div class="field">
                <label for="q-plan">Plan Name</label>
                <input id="q-plan" type="text" placeholder="free / pro / enterprise" />
              </div>
              <div class="field">
                <label for="q-max-memories">Max Memories</label>
                <input id="q-max-memories" type="number" min="1" />
              </div>
              <div class="field">
                <label for="q-max-tokens">Max Monthly Tokens</label>
                <input id="q-max-tokens" type="number" min="0" />
              </div>
              <div class="field">
                <label for="q-max-qps">Max QPS</label>
                <input id="q-max-qps" type="number" min="1" />
              </div>
              <div class="field">
                <label for="q-spend-cap">LLM Spend Cap (micros USD)</label>
                <input id="q-spend-cap" type="number" min="0" />
              </div>
              <div class="field">
                <label for="q-pii-policy">PII Policy</label>
                <select id="q-pii-policy">
                  <option value="allow">allow</option>
                  <option value="redact">redact</option>
                  <option value="tokenize">tokenize</option>
                </select>
              </div>
            </div>
            <div class="btn-row">
              <button type="submit" class="primary">Save Quotas (PUT /v1/quotas)</button>
            </div>
          </form>
        </div>

        <div class="card">
          <div class="card-header">
            <h2 class="card-title">Usage &amp; Export Summary (/v1/export)</h2>
            <div class="btn-row">
              <button type="button" id="load-export-summary-btn" class="small">Refresh Summary</button>
              <button type="button" id="download-export-btn" class="small primary">Download JSON Export</button>
            </div>
          </div>
          <div id="export-kpis" class="kpi-grid"></div>
          <div id="export-actions-wrap"></div>
        </div>
      </div>

      <div class="card">
        <div class="card-header">
          <h2 class="card-title">Immutable Audit Log (/v1/audit)</h2>
          <div class="btn-row">
            <button type="button" id="audit-next-btn" class="small" disabled>Older Events</button>
          </div>
        </div>
        <form id="audit-form" class="mb-3">
          <div class="form-grid">
            <div class="field">
              <label for="audit-action">Action</label>
              <input id="audit-action" type="text" placeholder="e.g. memory.put, memory.search" />
            </div>
            <div class="field">
              <label for="audit-from">From</label>
              <input id="audit-from" type="datetime-local" />
            </div>
            <div class="field">
              <label for="audit-to">To</label>
              <input id="audit-to" type="datetime-local" />
            </div>
            <div class="field">
              <label for="audit-limit">Limit</label>
              <select id="audit-limit">
                <option value="25">25</option>
                <option value="50" selected>50</option>
                <option value="100">100</option>
              </select>
            </div>
          </div>
          <div class="btn-row">
            <button type="submit" class="primary">Query Audit Log</button>
            <button type="button" id="audit-clear-btn" class="small">Reset Filters</button>
          </div>
        </form>
        <div id="audit-table-wrap">
          <div class="empty-state">Click Query Audit Log to inspect tenant audit events.</div>
        </div>
      </div>
    </section>
  </main>

  <script nonce="${nonce}">
    (() => {
      const STORAGE_KEY = "memory_server_api_key";
      const STORAGE_NS = "memory_server_namespace";

      const state = {
        apiKey: sessionStorage.getItem(STORAGE_KEY) || "",
        namespace: sessionStorage.getItem(STORAGE_NS) || "default",
        tenantId: null,
        namespaces: new Set(["default"]),
        selectedMemory: null,
        browseCursorStack: [],
        browseNextCursor: null,
        auditNextCursor: null,
        lastBrowseItems: [],
      };

      const $ = (id) => document.getElementById(id);

      // Safe DOM helpers (C3 XSS hygiene: build all nodes via createElement + createTextNode/textContent).
      function clearNode(node) {
        while (node.firstChild) node.removeChild(node.firstChild);
      }

      function el(tag, opts, ...children) {
        const node = document.createElement(tag);
        if (opts) {
          if (opts.className) node.className = opts.className;
          if (opts.text !== undefined) node.textContent = String(opts.text);
          if (opts.title) node.title = String(opts.title);
          if (opts.type) node.type = opts.type;
          if (opts.attrs) {
            for (const [k, v] of Object.entries(opts.attrs)) {
              node.setAttribute(k, String(v));
            }
          }
          if (opts.onClick) node.addEventListener("click", opts.onClick);
        }
        for (const child of children) {
          if (child === null || child === undefined) continue;
          if (typeof child === "string" || typeof child === "number") {
            node.appendChild(document.createTextNode(String(child)));
          } else {
            node.appendChild(child);
          }
        }
        return node;
      }

      function showBanner(kind, message) {
        const banner = $("global-banner");
        banner.className = "status-banner visible " + (kind || "info");
        $("global-banner-text").textContent = message;
      }

      function hideBanner() {
        $("global-banner").className = "status-banner";
        $("global-banner-text").textContent = "";
      }

      function trustBadge(level) {
        const t = level || "trusted";
        const cls = t === "trusted" ? "ok" : t === "quarantined" ? "danger" : "warn";
        return el("span", { className: "badge " + cls, text: t });
      }

      function formatDate(iso) {
        if (!iso) return "-";
        const d = new Date(iso);
        if (Number.isNaN(d.getTime())) return String(iso);
        return d.toISOString().replace("T", " ").slice(0, 19) + "Z";
      }

      function toIsoInput(val) {
        if (!val) return undefined;
        const d = new Date(val);
        return Number.isNaN(d.getTime()) ? val : d.toISOString();
      }

      async function apiFetch(path, opts = {}) {
        const headers = new Headers(opts.headers || {});
        if (opts.auth !== false) {
          if (!state.apiKey) {
            throw new Error("Connect with a Bearer API key first.");
          }
          headers.set("authorization", "Bearer " + state.apiKey);
        }
        if (opts.body !== undefined && !headers.has("content-type")) {
          headers.set("content-type", "application/json");
        }
        const res = await fetch(path, {
          method: opts.method || "GET",
          headers,
          body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
        });
        const text = await res.text();
        let data = null;
        if (text) {
          try {
            data = JSON.parse(text);
          } catch {
            data = { raw: text };
          }
        }
        if (!res.ok) {
          const msg = data && data.error && data.error.message
            ? data.error.message
            : "HTTP " + res.status;
          const err = new Error(msg);
          err.status = res.status;
          err.data = data;
          throw err;
        }
        return data;
      }

      function syncNamespaceSelect() {
        const sel = $("namespace-select");
        clearNode(sel);
        const list = Array.from(state.namespaces).sort();
        if (!list.includes(state.namespace)) {
          list.unshift(state.namespace);
        }
        for (const ns of list) {
          const opt = el("option", { text: ns, attrs: { value: ns } });
          if (ns === state.namespace) opt.selected = true;
          sel.appendChild(opt);
        }
        $("new-ns").value = state.namespace;
        $("dbg-ns").value = state.namespace;
        $("wn-ns").value = state.namespace;
      }

      function setNamespace(ns) {
        const clean = (ns || "").trim() || "default";
        state.namespace = clean;
        state.namespaces.add(clean);
        sessionStorage.setItem(STORAGE_NS, clean);
        syncNamespaceSelect();
      }

      async function checkHealth() {
        const badge = $("health-badge");
        clearNode(badge);
        try {
          const data = await apiFetch("/readyz", { auth: false });
          badge.className = "badge ok";
          badge.appendChild(el("span", { className: "dot" }));
          badge.appendChild(el("span", {
            text: "Ready (" + (data.embeddingModel || "ok") + ")",
          }));
        } catch (err) {
          badge.className = "badge danger";
          badge.appendChild(el("span", { className: "dot" }));
          badge.appendChild(el("span", { text: "Unavailable (" + (err.status || "err") + ")" }));
        }
      }

      async function syncContext() {
        if (!state.apiKey) return;
        try {
          const exp = await apiFetch("/v1/export?includeAudit=false");
          state.tenantId = exp.tenantId || null;
          $("tenant-display").textContent = state.tenantId || "Connected";
          if (Array.isArray(exp.memories)) {
            for (const m of exp.memories) {
              if (m && m.namespace) state.namespaces.add(m.namespace);
            }
          }
          syncNamespaceSelect();
        } catch (err) {
          showBanner("error", "Auth/context check failed: " + err.message);
        }
      }

      function switchTab(tabName) {
        document.querySelectorAll(".tab-btn").forEach((btn) => {
          const active = btn.getAttribute("data-tab") === tabName;
          btn.classList.toggle("active", active);
          btn.setAttribute("aria-selected", active ? "true" : "false");
        });
        document.querySelectorAll(".tab-panel").forEach((panel) => {
          panel.classList.toggle("active", panel.id === "tab-" + tabName);
        });
      }

      // ---- Tab 1: Browse & Search + Inspector ------------------------------------------
      function renderBrowseResults(items, isSearch) {
        const wrap = $("browse-results-wrap");
        clearNode(wrap);
        $("browse-count").textContent = items.length + (items.length === 1 ? " item" : " items");
        if (items.length === 0) {
          wrap.appendChild(el("div", { className: "empty-state", text: "No memories matched the current filters." }));
          return;
        }
        const tableWrap = el("div", { className: "table-wrap" });
        const table = el("table");
        const thead = el("thead", null, el("tr", null,
          el("th", { text: "Key" }),
          el("th", { text: "Text" }),
          el("th", { text: "Trust / Cat" }),
          el("th", { text: isSearch ? "Score" : "Rev" }),
          el("th", { text: "Actions" }),
        ));
        const tbody = el("tbody");

        for (const entry of items) {
          const mem = isSearch ? entry.memory : entry;
          const isSelected = state.selectedMemory && state.selectedMemory.namespace === mem.namespace && state.selectedMemory.key === mem.key;
          const tr = el("tr", {
            className: "selectable" + (isSelected ? " selected" : ""),
            onClick: () => inspectMemory(mem.namespace, mem.key),
          });

          const keyCell = el("td", null,
            el("div", { className: "mono", text: mem.key }),
            el("div", { className: "dim text-xs", text: mem.namespace }),
          );

          const textCell = el("td", null,
            el("div", { className: "text-preview", text: mem.text }),
            el("div", { className: "dim text-xs", text: "source: " + mem.source }),
          );

          const trustCell = el("td", null,
            trustBadge(mem.trustLevel),
            mem.category ? el("div", { className: "muted text-xs mt-2", text: mem.category }) : null,
          );

          const scoreCell = el("td", {
            className: "mono",
            text: isSearch ? Number(entry.score || 0).toFixed(4) : "r" + mem.revision,
          });

          const inspectBtn = el("button", {
            type: "button",
            className: "small",
            text: "Inspect",
            onClick: (ev) => {
              ev.stopPropagation();
              inspectMemory(mem.namespace, mem.key);
            },
          });
          const actionCell = el("td", null, inspectBtn);

          tr.append(keyCell, textCell, trustCell, scoreCell, actionCell);
          tbody.appendChild(tr);
        }

        table.append(thead, tbody);
        tableWrap.appendChild(table);
        wrap.appendChild(tableWrap);
      }

      async function loadBrowse(afterCursor) {
        hideBanner();
        const ns = state.namespace;
        const query = $("browse-query").value.trim();
        const category = $("browse-category").value.trim();
        const trustLevel = $("browse-trust").value;
        const asOfRaw = $("browse-asof").value;
        const asOfIso = toIsoInput(asOfRaw);
        const includeQuarantined = $("browse-include-quarantined").checked || trustLevel === "quarantined";
        const limit = Number($("browse-limit").value || 50);

        if (query) {
          $("browse-next-btn").disabled = true;
          const payload = {
            namespace: ns,
            query,
            limit: Math.min(50, limit),
            explain: true,
          };
          if (asOfIso) payload.asOf = asOfIso;
          if (includeQuarantined) payload.includeQuarantined = true;
          if (category || trustLevel) {
            payload.filters = {};
            if (category) payload.filters.category = category;
            if (trustLevel) payload.filters.trustLevel = trustLevel;
          }
          const res = await apiFetch("/v1/search", { method: "POST", body: payload });
          $("browse-meta").textContent = res.abstained
            ? "Abstained: " + (res.abstentionReason || "low confidence")
            : "Confidence: " + Number(res.confidence || 0).toFixed(3);
          renderBrowseResults(res.hits || [], true);
          return;
        }

        const qs = new URLSearchParams({ namespace: ns, limit: String(limit) });
        if (afterCursor) qs.set("after", afterCursor);
        const res = await apiFetch("/v1/memories?" + qs.toString());
        state.browseNextCursor = res.nextCursor || null;
        $("browse-next-btn").disabled = !state.browseNextCursor;

        let items = Array.isArray(res.items) ? res.items : [];
        items = items.filter((m) => {
          if (!includeQuarantined && m.trustLevel === "quarantined") return false;
          if (trustLevel && (m.trustLevel || "trusted") !== trustLevel) return false;
          if (category && (m.category || "") !== category) return false;
          if (asOfIso) {
            const asOfMs = Date.parse(asOfIso);
            const fromMs = Date.parse(m.validFrom || m.createdAt);
            const toMs = m.validTo ? Date.parse(m.validTo) : Infinity;
            if (Number.isFinite(asOfMs) && (fromMs > asOfMs || toMs <= asOfMs)) return false;
          }
          return true;
        });

        state.lastBrowseItems = items;
        $("browse-meta").textContent = "Listed namespace " + ns + (state.browseNextCursor ? " (more pages)" : "");
        renderBrowseResults(items, false);
      }

      async function inspectMemory(namespace, key) {
        hideBanner();
        try {
          const [detailRes, histRes] = await Promise.all([
            apiFetch("/v1/memories/" + encodeURIComponent(namespace) + "/" + encodeURIComponent(key)),
            apiFetch("/v1/memories/" + encodeURIComponent(namespace) + "/" + encodeURIComponent(key) + "/history"),
          ]);
          const m = detailRes.memory;
          state.selectedMemory = m;
          $("inspector-empty").classList.add("hidden");
          $("inspector-body").classList.remove("hidden");
          $("inspector-rev-badge").textContent = "rev " + m.revision;
          $("insp-ref").textContent = m.namespace + "/" + m.key;
          $("insp-rev").textContent = String(m.revision);
          $("insp-trust").textContent = m.trustLevel || "trusted";
          $("insp-embedded").textContent = m.embedded ? "Yes" : "Pending";

          const metaParts = [
            "Created: " + formatDate(m.createdAt),
            "Updated: " + formatDate(m.updatedAt),
            m.validFrom ? "ValidFrom: " + formatDate(m.validFrom) : null,
            m.validTo ? "ValidTo: " + formatDate(m.validTo) : null,
            m.confidence !== undefined && m.confidence !== null ? "Confidence: " + Number(m.confidence).toFixed(2) : null,
            m.quarantinedReason ? "QuarantinedReason: " + m.quarantinedReason : null,
          ].filter(Boolean);
          $("insp-meta-details").textContent = metaParts.join(" | ");

          $("edit-text").value = m.text || "";
          $("edit-source").value = m.source || "";
          $("edit-category").value = m.category || "";
          $("edit-speaker").value = m.speaker || "";
          $("edit-trust").value = m.trustLevel || "trusted";
          $("edit-metadata").value = JSON.stringify(m.metadata || {}, null, 2);
          $("edit-expected-rev").textContent = String(m.revision);

          renderHistory(histRes.revisions || []);
          switchTab("browse");
        } catch (err) {
          showBanner("error", "Failed to inspect memory: " + err.message);
        }
      }

      function renderHistory(revisions) {
        const list = $("history-list");
        clearNode(list);
        if (!revisions.length) {
          list.appendChild(el("div", { className: "empty-state", text: "No revisions found." }));
          return;
        }
        for (const rev of revisions) {
          list.appendChild(el("div", { className: "history-item" },
            el("div", { className: "btn-row justify-between mb-2" },
              el("strong", { className: "mono", text: "Revision " + rev.revision }),
              el("span", { className: "dim text-sm", text: formatDate(rev.createdAt) + " • " + rev.actor }),
            ),
            el("div", { className: "pre-wrap mb-2", text: rev.text }),
            el("div", { className: "muted text-sm", text: "source: " + rev.source + " | metadata: " + JSON.stringify(rev.metadata || {}) }),
          ));
        }
      }

      async function saveMemoryEdit(ev) {
        ev.preventDefault();
        if (!state.selectedMemory) return;
        hideBanner();
        let parsedMeta = {};
        try {
          const raw = $("edit-metadata").value.trim();
          parsedMeta = raw ? JSON.parse(raw) : {};
          if (!parsedMeta || typeof parsedMeta !== "object" || Array.isArray(parsedMeta)) {
            throw new Error("Metadata must be a JSON object.");
          }
        } catch (err) {
          showBanner("error", "Invalid metadata JSON: " + err.message);
          return;
        }

        const m = state.selectedMemory;
        const body = {
          namespace: m.namespace,
          key: m.key,
          text: $("edit-text").value,
          source: $("edit-source").value,
          metadata: parsedMeta,
          expectedRevision: m.revision,
          trustLevel: $("edit-trust").value,
        };
        const cat = $("edit-category").value.trim();
        const spk = $("edit-speaker").value.trim();
        if (cat) body.category = cat;
        if (spk) body.speaker = spk;

        try {
          const res = await apiFetch("/v1/memories", { method: "POST", body });
          showBanner("ok", "Updated " + res.memory.namespace + "/" + res.memory.key + " to revision " + res.memory.revision + ".");
          await inspectMemory(res.memory.namespace, res.memory.key);
          await loadBrowse().catch(() => {});
        } catch (err) {
          if (err.status === 409) {
            const cur = err.data && err.data.error && err.data.error.details ? err.data.error.details.currentRevision : "?";
            showBanner("error", "Revision conflict (409): memory is now at revision " + cur + ". Click Reload Latest before saving.");
          } else {
            showBanner("error", "Update failed: " + err.message);
          }
        }
      }

      async function deleteSelectedMemory() {
        if (!state.selectedMemory) return;
        const m = state.selectedMemory;
        try {
          await apiFetch("/v1/memories/" + encodeURIComponent(m.namespace) + "/" + encodeURIComponent(m.key), {
            method: "DELETE",
          });
          showBanner("ok", "Deleted memory " + m.namespace + "/" + m.key + ".");
          state.selectedMemory = null;
          $("inspector-body").classList.add("hidden");
          $("inspector-empty").classList.remove("hidden");
          $("inspector-rev-badge").textContent = "No selection";
          await loadBrowse().catch(() => {});
        } catch (err) {
          showBanner("error", "Delete failed: " + err.message);
        }
      }

      // ---- Tab 2: Review Queue -----------------------------------------------------------
      async function loadReviewQueue() {
        hideBanner();
        const wrap = $("review-queue-wrap");
        clearNode(wrap);
        const threshold = Number($("review-confidence-threshold").value || 0.7);
        const mode = $("review-filter-mode").value;

        try {
          const exp = await apiFetch("/v1/export?includeAudit=false");
          const expMemories = Array.isArray(exp.memories) ? exp.memories : [];
          const nsSet = new Set(expMemories.map((m) => m.namespace).filter(Boolean));
          for (const ns of nsSet) state.namespaces.add(ns);
          syncNamespaceSelect();

          // Fetch /v1/memories per namespace (capped at 10 namespaces) to obtain confidence & category columns.
          const detailByRef = new Map();
          for (const ns of Array.from(nsSet).slice(0, 10)) {
            const page = await apiFetch("/v1/memories?namespace=" + encodeURIComponent(ns) + "&limit=200").catch(() => null);
            if (page && Array.isArray(page.items)) {
              for (const item of page.items) {
                detailByRef.set(item.namespace + ":" + item.key, item);
              }
            }
          }

          const merged = expMemories.map((m) => detailByRef.get(m.namespace + ":" + m.key) || m);
          const flagged = merged.filter((m) => {
            const isQuarantined = m.trustLevel === "quarantined" || m.trustLevel === "untrusted";
            const hasLowConf = m.confidence !== undefined && m.confidence !== null && Number(m.confidence) < threshold;
            if (mode === "quarantined") return isQuarantined;
            if (mode === "low_confidence") return hasLowConf;
            return isQuarantined || hasLowConf;
          });

          $("review-count-badge").textContent = String(flagged.length);
          if (flagged.length === 0) {
            wrap.appendChild(el("div", { className: "empty-state", text: "Review queue is clear — no quarantined or low-confidence memories found." }));
            return;
          }

          const tableWrap = el("div", { className: "table-wrap" });
          const table = el("table");
          table.appendChild(el("thead", null, el("tr", null,
            el("th", { text: "Memory" }),
            el("th", { text: "Untrusted Content (Data Only)" }),
            el("th", { text: "Flags" }),
            el("th", { text: "Review Actions" }),
          )));
          const tbody = el("tbody");

          for (const m of flagged) {
            const reasonText = m.quarantinedReason || (m.confidence !== undefined && m.confidence !== null ? "confidence=" + Number(m.confidence).toFixed(2) : "-");
            const approveBtn = el("button", {
              type: "button",
              className: "small success",
              text: "Approve (Trusted)",
              onClick: () => approveReviewItem(m, false),
            });
            const approveReviewedSourceBtn = el("button", {
              type: "button",
              className: "small",
              text: "Approve + Prefix Source",
              title: "Prefix untrusted source with reviewed: so TrustEvaluator accepts trustLevel=trusted",
              onClick: () => approveReviewItem(m, true),
            });
            const rejectBtn = el("button", {
              type: "button",
              className: "small danger",
              text: "Reject (Delete)",
              onClick: () => rejectReviewItem(m),
            });
            const inspectBtn = el("button", {
              type: "button",
              className: "small",
              text: "Inspect",
              onClick: () => inspectMemory(m.namespace, m.key),
            });

            tbody.appendChild(el("tr", null,
              el("td", null,
                el("div", { className: "mono", text: m.key }),
                el("div", { className: "dim text-xs", text: m.namespace + " (r" + m.revision + ")" }),
              ),
              el("td", null,
                el("div", { className: "text-preview", text: m.text }),
                el("div", { className: "dim text-xs", text: "source: " + m.source }),
              ),
              el("td", null,
                trustBadge(m.trustLevel),
                el("div", { className: "muted text-xs mt-2", text: reasonText }),
              ),
              el("td", null, el("div", { className: "btn-row" }, approveBtn, approveReviewedSourceBtn, rejectBtn, inspectBtn)),
            ));
          }

          table.appendChild(tbody);
          tableWrap.appendChild(table);
          wrap.appendChild(tableWrap);
        } catch (err) {
          showBanner("error", "Failed to load review queue: " + err.message);
        }
      }

      async function approveReviewItem(m, prefixSource) {
        hideBanner();
        const source = prefixSource && !String(m.source).startsWith("reviewed:")
          ? "reviewed:" + m.source
          : m.source;
        const body = {
          namespace: m.namespace,
          key: m.key,
          text: m.text,
          source,
          metadata: m.metadata || {},
          expectedRevision: m.revision,
          trustLevel: "trusted",
        };
        if (m.category) body.category = m.category;
        if (m.speaker) body.speaker = m.speaker;
        if (m.confidence !== undefined && m.confidence !== null) body.confidence = Number(m.confidence);

        try {
          const res = await apiFetch("/v1/memories", { method: "POST", body });
          if (res.memory.trustLevel === "quarantined") {
            showBanner("info", "Memory updated to rev " + res.memory.revision + ", but server TrustEvaluator kept it quarantined (" + (res.memory.quarantinedReason || "policy") + "). Use 'Approve + Prefix Source' or edit directive text in Inspector.");
          } else {
            showBanner("ok", "Approved " + m.namespace + "/" + m.key + " as trusted (rev " + res.memory.revision + ").");
          }
          await loadReviewQueue();
        } catch (err) {
          showBanner("error", "Approve failed: " + err.message);
        }
      }

      async function rejectReviewItem(m) {
        hideBanner();
        try {
          await apiFetch("/v1/memories/" + encodeURIComponent(m.namespace) + "/" + encodeURIComponent(m.key), {
            method: "DELETE",
          });
          showBanner("ok", "Rejected and deleted " + m.namespace + "/" + m.key + ".");
          await loadReviewQueue();
        } catch (err) {
          showBanner("error", "Reject failed: " + err.message);
        }
      }

      // ---- Tab 3: Search Debug (B7) ------------------------------------------------------
      function buildSignalBars(signals, weightsUsed) {
        const container = el("div", { className: "signal-bars" });
        const names = ["vector", "bm25", "entity", "recency", "temporal"];
        for (const name of names) {
          const val = signals && typeof signals[name] === "number" ? signals[name] : 0;
          const pct = Math.max(0, Math.min(100, Math.round(val * 100)));
          const w = weightsUsed && weightsUsed[name] !== undefined ? " (w=" + weightsUsed[name] + ")" : "";
          const fill = el("div", { className: "bar-fill " + name });
          fill.style.width = pct + "%";
          container.appendChild(el("div", { className: "signal-row" },
            el("span", { className: "mono muted", text: name }),
            el("div", { className: "bar-track", title: name + ": " + val.toFixed(4) + w }, fill),
            el("span", { className: "mono", text: val.toFixed(4) }),
          ));
        }
        return container;
      }

      async function runDebugSearch(ev) {
        ev.preventDefault();
        hideBanner();
        const body = {
          namespace: $("dbg-ns").value.trim(),
          query: $("dbg-query").value.trim(),
          limit: Number($("dbg-limit").value || 10),
          tokenBudget: Number($("dbg-budget").value || 4000),
          explain: true,
          assembleContext: true,
        };
        const abst = $("dbg-abstain").value.trim();
        if (abst !== "") body.abstentionThreshold = Number(abst);
        const asOf = toIsoInput($("dbg-asof").value);
        if (asOf) body.asOf = asOf;
        if ($("dbg-include-quarantined").checked) body.includeQuarantined = true;
        if ($("dbg-rerank").checked) body.rerank = true;

        try {
          const t0 = performance.now();
          const res = await apiFetch("/v1/search", { method: "POST", body });
          const latencyMs = Math.round(performance.now() - t0);

          const kpis = $("debug-summary-kpis");
          clearNode(kpis);
          const ctx = res.context;
          const items = [
            ["Confidence", Number(res.confidence || 0).toFixed(4)],
            ["Abstained", res.abstained ? "YES" : "NO"],
            ["Hits", String((res.hits || []).length)],
            ["Degraded", res.degraded ? "YES" : "NO"],
            ["Latency", latencyMs + " ms"],
          ];
          for (const [label, val] of items) {
            kpis.appendChild(el("div", { className: "kpi" },
              el("div", { className: "kpi-label", text: label }),
              el("div", { className: "kpi-value", text: val }),
            ));
          }

          const abstWrap = $("debug-abstention-note");
          clearNode(abstWrap);
          if (res.abstained && res.abstentionReason) {
            abstWrap.appendChild(el("div", { className: "badge warn mb-25", text: "Abstention: " + res.abstentionReason }));
          }

          const hitsWrap = $("debug-hits-wrap");
          clearNode(hitsWrap);
          const hits = res.hits || [];
          if (hits.length === 0) {
            hitsWrap.appendChild(el("div", { className: "empty-state", text: "0 hits returned." }));
          } else {
            for (let i = 0; i < hits.length; i++) {
              const h = hits[i];
              const m = h.memory;
              const exp = h.explain || {};
              const sigs = h.signals || exp.signals || {};
              const headerRow = el("div", { className: "btn-row justify-between mb-2" },
                el("div", { className: "btn-row" },
                  el("span", { className: "badge info", text: "#" + (i + 1) + " score=" + Number(h.score || 0).toFixed(4) }),
                  el("strong", { className: "mono", text: m.key }),
                  trustBadge(m.trustLevel),
                ),
                el("button", {
                  type: "button",
                  className: "small",
                  text: "Inspect",
                  onClick: () => inspectMemory(m.namespace, m.key),
                }),
              );
              const metaLine = "matched=[" + (h.matched || []).join(", ") + "]"
                + (h.similarity !== null && h.similarity !== undefined ? " | sim=" + Number(h.similarity).toFixed(4) : "")
                + (exp.bm25Raw !== null && exp.bm25Raw !== undefined ? " | bm25Raw=" + Number(exp.bm25Raw).toFixed(4) + " (terms=" + (exp.bm25MatchedTerms || 0) + ")" : "");

              hitsWrap.appendChild(el("div", { className: "history-item" },
                headerRow,
                el("div", { className: "pre-wrap mb-2", text: m.text }),
                el("div", { className: "muted mono text-xs mb-2", text: metaLine }),
                buildSignalBars(sigs, exp.weightsUsed),
              ));
            }
          }

          if (ctx) {
            $("dbg-context-stats").textContent = (ctx.tokensUsed || 0) + " / " + (ctx.tokenBudget || body.tokenBudget) + " tokens (deduped: " + (ctx.dedupedCount || 0) + ")";
            $("dbg-context-text").textContent = ctx.text || "(empty context)";
          } else {
            $("dbg-context-stats").textContent = "0 tokens";
            $("dbg-context-text").textContent = "(no context object returned)";
          }
        } catch (err) {
          showBanner("error", "Debug search failed: " + err.message);
        }
      }

      async function runWhyNot(ev) {
        ev.preventDefault();
        hideBanner();
        const wrap = $("whynot-result-wrap");
        clearNode(wrap);
        const body = {
          namespace: $("wn-ns").value.trim(),
          key: $("wn-key").value.trim(),
          query: $("wn-query").value.trim(),
        };
        try {
          let res;
          try {
            res = await apiFetch("/v1/search/why-not", { method: "POST", body });
          } catch (firstErr) {
            if (firstErr.status === 400 && /memoryKey/i.test(firstErr.message)) {
              res = await apiFetch("/v1/search/why-not", {
                method: "POST",
                body: { namespace: body.namespace, memoryKey: body.key, query: body.query },
              });
            } else {
              throw firstErr;
            }
          }
          const pre = el("pre", { className: "code-box", text: JSON.stringify(res, null, 2) });
          wrap.appendChild(pre);
        } catch (err) {
          if (err.status === 404) {
            wrap.appendChild(el("div", {
              className: "badge warn",
              text: "POST /v1/search/why-not returned 404 (M2 explain route not mounted on this server instance).",
            }));
          } else {
            wrap.appendChild(el("div", { className: "badge danger", text: "Why-not error: " + err.message }));
          }
        }
      }

      // ---- Tab 4: Usage, Audit & Quotas --------------------------------------------------
      async function loadQuotas() {
        const note = $("quotas-status-note");
        try {
          const q = await apiFetch("/v1/quotas");
          const quota = q.quota || q;
          $("q-plan").value = quota.planName || quota.plan_name || "free";
          $("q-max-memories").value = quota.maxMemories ?? quota.max_memories ?? "";
          $("q-max-tokens").value = quota.maxMonthlyTokens ?? quota.max_monthly_tokens ?? "";
          $("q-max-qps").value = quota.maxQps ?? quota.max_qps ?? "";
          $("q-spend-cap").value = quota.llmSpendCapMicros ?? quota.llm_spend_cap_micros ?? "";
          $("q-pii-policy").value = quota.piiPolicy || quota.pii_policy || "allow";
          note.textContent = "Loaded tenant quota settings" + (q.usage ? " (usage telemetry active)." : ".");
        } catch (err) {
          if (err.status === 404) {
            note.textContent = "GET /v1/quotas returned 404 (M2 platform quota route not mounted on this server instance).";
          } else {
            note.textContent = "Could not load quotas: " + err.message;
          }
        }
      }

      async function saveQuotas(ev) {
        ev.preventDefault();
        hideBanner();
        const body = {
          planName: $("q-plan").value.trim() || "free",
          maxMemories: Number($("q-max-memories").value),
          maxMonthlyTokens: Number($("q-max-tokens").value),
          maxQps: Number($("q-max-qps").value),
          llmSpendCapMicros: Number($("q-spend-cap").value),
          piiPolicy: $("q-pii-policy").value,
        };
        try {
          await apiFetch("/v1/quotas", { method: "PUT", body });
          showBanner("ok", "Updated tenant quota settings.");
          await loadQuotas();
        } catch (err) {
          showBanner("error", "Save quotas failed: " + err.message);
        }
      }

      async function loadExportSummary() {
        try {
          const exp = await apiFetch("/v1/export?includeAudit=true");
          const kpis = $("export-kpis");
          clearNode(kpis);
          const stats = [
            ["Memories", (exp.memories || []).length],
            ["Revisions", (exp.revisions || []).length],
            ["Messages", (exp.conversationMessages || []).length],
            ["Artifacts", (exp.derivedArtifacts || []).length],
            ["Audit Events", exp.auditSummary ? exp.auditSummary.totalEvents : 0],
          ];
          for (const [label, val] of stats) {
            kpis.appendChild(el("div", { className: "kpi" },
              el("div", { className: "kpi-label", text: label }),
              el("div", { className: "kpi-value", text: String(val) }),
            ));
          }
          const actWrap = $("export-actions-wrap");
          clearNode(actWrap);
          if (exp.auditSummary && exp.auditSummary.byAction) {
            actWrap.appendChild(el("pre", {
              className: "code-box",
              text: "Audit actions breakdown:\n" + JSON.stringify(exp.auditSummary.byAction, null, 2),
            }));
          }
        } catch (err) {
          showBanner("error", "Export summary failed: " + err.message);
        }
      }

      async function downloadExport() {
        hideBanner();
        try {
          const exp = await apiFetch("/v1/export?includeAudit=true");
          const blob = new Blob([JSON.stringify(exp, null, 2)], { type: "application/json" });
          const url = URL.createObjectURL(blob);
          const a = document.createElement("a");
          a.href = url;
          a.download = "memory-export-" + (exp.tenantId || "tenant") + ".json";
          document.body.appendChild(a);
          a.click();
          a.remove();
          URL.revokeObjectURL(url);
        } catch (err) {
          showBanner("error", "Download export failed: " + err.message);
        }
      }

      async function loadAudit(afterCursor) {
        hideBanner();
        const qs = new URLSearchParams({ limit: $("audit-limit").value || "50" });
        const action = $("audit-action").value.trim();
        const from = toIsoInput($("audit-from").value);
        const to = toIsoInput($("audit-to").value);
        if (action) qs.set("action", action);
        if (from) qs.set("from", from);
        if (to) qs.set("to", to);
        if (afterCursor) qs.set("after", afterCursor);

        try {
          const page = await apiFetch("/v1/audit?" + qs.toString());
          state.auditNextCursor = page.nextCursor || null;
          $("audit-next-btn").disabled = !state.auditNextCursor;

          const wrap = $("audit-table-wrap");
          clearNode(wrap);
          const items = page.items || [];
          if (items.length === 0) {
            wrap.appendChild(el("div", { className: "empty-state", text: "No audit events found." }));
            return;
          }

          const tableWrap = el("div", { className: "table-wrap" });
          const table = el("table");
          table.appendChild(el("thead", null, el("tr", null,
            el("th", { text: "ID / Time" }),
            el("th", { text: "Action" }),
            el("th", { text: "Outcome" }),
            el("th", { text: "Actor / Ref" }),
            el("th", { text: "Metadata" }),
          )));
          const tbody = el("tbody");
          for (const row of items) {
            tbody.appendChild(el("tr", null,
              el("td", null,
                el("div", { className: "mono", text: "#" + row.id }),
                el("div", { className: "dim text-xs", text: formatDate(row.createdAt) }),
              ),
              el("td", { className: "mono", text: row.action }),
              el("td", null, el("span", { className: "badge " + (row.outcome === "error" ? "danger" : "ok"), text: row.outcome })),
              el("td", null,
                el("div", { className: "mono text-sm", text: row.actor }),
                el("div", { className: "dim mono text-xs", text: row.resourceType + ": " + row.resourceRef }),
              ),
              el("td", { className: "mono text-xs", text: JSON.stringify(row.metadata || {}) }),
            ));
          }
          table.appendChild(tbody);
          tableWrap.appendChild(table);
          wrap.appendChild(tableWrap);
        } catch (err) {
          showBanner("error", "Audit query failed: " + err.message);
        }
      }

      // ---- Event bindings ----------------------------------------------------------------
      $("dismiss-banner-btn").addEventListener("click", hideBanner);
      $("refresh-health-btn").addEventListener("click", checkHealth);
      $("refresh-context-btn").addEventListener("click", syncContext);

      $("auth-form").addEventListener("submit", async (ev) => {
        ev.preventDefault();
        const key = $("api-key-input").value.trim();
        if (!key) return;
        state.apiKey = key;
        sessionStorage.setItem(STORAGE_KEY, key);
        hideBanner();
        await syncContext();
        await loadBrowse().catch((err) => showBanner("error", err.message));
      });

      $("signout-btn").addEventListener("click", () => {
        state.apiKey = "";
        state.tenantId = null;
        state.selectedMemory = null;
        sessionStorage.removeItem(STORAGE_KEY);
        $("api-key-input").value = "";
        $("tenant-display").textContent = "Not connected";
        $("inspector-body").classList.add("hidden");
        $("inspector-empty").classList.remove("hidden");
        showBanner("info", "Signed out. Bearer API key cleared from sessionStorage.");
      });

      $("namespace-select").addEventListener("change", (ev) => {
        setNamespace(ev.target.value);
        if (state.apiKey) loadBrowse().catch(() => {});
      });

      $("apply-namespace-btn").addEventListener("click", () => {
        const val = $("namespace-custom-input").value.trim();
        if (!val) return;
        setNamespace(val);
        $("namespace-custom-input").value = "";
        if (state.apiKey) loadBrowse().catch(() => {});
      });

      document.querySelectorAll(".tab-btn").forEach((btn) => {
        btn.addEventListener("click", () => {
          const tab = btn.getAttribute("data-tab");
          switchTab(tab);
          if (!state.apiKey) return;
          if (tab === "review") loadReviewQueue().catch(() => {});
          if (tab === "governance") {
            loadQuotas().catch(() => {});
            loadExportSummary().catch(() => {});
            loadAudit().catch(() => {});
          }
        });
      });

      $("toggle-create-btn").addEventListener("click", () => {
        $("create-memory-form").classList.toggle("hidden");
      });
      $("cancel-create-btn").addEventListener("click", () => {
        $("create-memory-form").classList.add("hidden");
      });
      $("create-memory-form").addEventListener("submit", async (ev) => {
        ev.preventDefault();
        hideBanner();
        const body = {
          namespace: $("new-ns").value.trim(),
          text: $("new-text").value,
          source: $("new-source").value.trim(),
          trustLevel: $("new-trust").value,
        };
        const key = $("new-key").value.trim();
        const cat = $("new-category").value.trim();
        if (key) body.key = key;
        if (cat) body.category = cat;
        try {
          const res = await apiFetch("/v1/memories", { method: "POST", body });
          setNamespace(res.memory.namespace);
          $("new-key").value = "";
          $("new-text").value = "";
          $("create-memory-form").classList.add("hidden");
          showBanner("ok", "Saved memory " + res.memory.namespace + "/" + res.memory.key + ".");
          await inspectMemory(res.memory.namespace, res.memory.key);
          await loadBrowse().catch(() => {});
        } catch (err) {
          showBanner("error", "Create memory failed: " + err.message);
        }
      });

      $("browse-form").addEventListener("submit", (ev) => {
        ev.preventDefault();
        loadBrowse().catch((err) => showBanner("error", err.message));
      });
      $("browse-next-btn").addEventListener("click", () => {
        if (state.browseNextCursor) loadBrowse(state.browseNextCursor).catch((err) => showBanner("error", err.message));
      });
      $("browse-clear-asof-btn").addEventListener("click", () => {
        $("browse-asof").value = "";
      });

      $("edit-memory-form").addEventListener("submit", saveMemoryEdit);
      $("reload-inspector-btn").addEventListener("click", () => {
        if (state.selectedMemory) inspectMemory(state.selectedMemory.namespace, state.selectedMemory.key);
      });
      $("refresh-history-btn").addEventListener("click", () => {
        if (state.selectedMemory) inspectMemory(state.selectedMemory.namespace, state.selectedMemory.key);
      });
      $("delete-memory-btn").addEventListener("click", deleteSelectedMemory);

      $("load-review-btn").addEventListener("click", loadReviewQueue);
      $("debug-search-form").addEventListener("submit", runDebugSearch);
      $("dbg-clear-asof-btn").addEventListener("click", () => {
        $("dbg-asof").value = "";
      });
      $("whynot-form").addEventListener("submit", runWhyNot);

      $("load-quotas-btn").addEventListener("click", loadQuotas);
      $("quotas-form").addEventListener("submit", saveQuotas);
      $("load-export-summary-btn").addEventListener("click", loadExportSummary);
      $("download-export-btn").addEventListener("click", downloadExport);
      $("audit-form").addEventListener("submit", (ev) => {
        ev.preventDefault();
        loadAudit();
      });
      $("audit-next-btn").addEventListener("click", () => {
        if (state.auditNextCursor) loadAudit(state.auditNextCursor);
      });
      $("audit-clear-btn").addEventListener("click", () => {
        $("audit-action").value = "";
        $("audit-from").value = "";
        $("audit-to").value = "";
        loadAudit();
      });

      // ---- Initial boot ------------------------------------------------------------------
      if (state.apiKey) $("api-key-input").value = state.apiKey;
      syncNamespaceSelect();
      checkHealth();
      if (state.apiKey) {
        syncContext().then(() => loadBrowse().catch(() => {}));
      }
    })();
  </script>
</body>
</html>`;
}

export const dashboardRoutes: FastifyPluginAsync<DashboardRoutesOptions> = async (
  app: FastifyInstance,
  opts: DashboardRoutesOptions = {},
) => {
  const base = (opts.basePath ?? "/dashboard").replace(/\/+$/, "") || "/dashboard";
  app.get(base, async (_req, reply) => sendDashboardHtml(reply));
  app.get(`${base}/`, async (_req, reply) => sendDashboardHtml(reply));
};
