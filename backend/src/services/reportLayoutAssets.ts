// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2024-2026 Gracker (Chris)
// This file is part of SmartPerfetto. See LICENSE for details.

export const REPORT_LAYOUT_FIX_MARKER = 'smartperfetto-report-layout-fix-v5';

export const REPORT_LAYOUT_FIX_CSS = `
/* ${REPORT_LAYOUT_FIX_MARKER} */
/* Shared by all report generators and older stored documents. */
:root {
  --report-ink: #192c48;
  --report-muted: #53647c;
  --report-line: #dfe6ef;
  --report-blue: #31569a;
  --report-gutter: clamp(14px, 2.2vw, 28px);
}
body {
  margin: 0;
  padding: 16px;
  font: 14px/1.55 -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
  color: #24354b;
  background: #f2f5f9;
  font-variant-numeric: tabular-nums;
  -webkit-font-smoothing: antialiased;
}
body > .container, main.comparison-report, body.batch-report {
  box-sizing: border-box;
  margin: 0 auto;
  max-width: 1120px;
  padding: 0;
  overflow: visible;
  background: #fff;
  border-radius: 12px;
  box-shadow: 0 1px 3px #192c4814, 0 8px 24px #192c480a;
}
main.comparison-report, body.batch-report { padding: 0 var(--report-gutter) 20px; }
body.batch-report { margin: 16px auto; }
.container > .report-card {
  margin: 0;
  border: 0;
  border-radius: 0;
  box-shadow: none;
}
:is(.container, .report-card, .comparison-report, .batch-report) > .header {
  display: grid;
  grid-template-columns: minmax(0, 1fr) auto;
  align-items: center;
  gap: 8px 16px;
  padding: 18px var(--report-gutter) 14px;
  background: white;
  color: var(--report-ink);
  border-radius: 12px 12px 0 0;
  border-bottom: 1px solid var(--report-line);
}
:is(.batch-report, .comparison-report) > .header { padding-inline: 0; }
.header > h1 {
  display: flex; gap: 12px; align-items: center; margin: 0;
  font-size: clamp(18px, 2vw, 22px); font-weight: 650; line-height: 1.3;
  letter-spacing: -0.02em; text-wrap: balance;
}
.header > h1::before {
  content: ""; width: 30px; height: 30px; flex-shrink: 0; border-radius: 8px;
  background: linear-gradient(#8dbbff 0 0) 5px 7px / 17px 4px no-repeat,
    linear-gradient(#55d4c1 0 0) 10px 13px / 15px 4px no-repeat,
    linear-gradient(#ffc47c 0 0) 5px 19px / 11px 4px no-repeat, var(--report-ink);
}
.header > .meta {
  grid-column: 1 / -1; display: flex; flex-wrap: wrap; align-items: center;
  gap: 4px 18px; color: var(--report-muted); font-size: 12px; opacity: 1;
}
.header > .meta > span { margin: 0; min-width: 0; overflow-wrap: anywhere; }
.header .meta .badge {
  font-size: inherit; line-height: inherit; font-weight: 500; border-radius: 5px;
  background: #eef3fc; color: var(--report-blue); padding: 2px 7px;
}
.header .private-context-notice {
  grid-column: 1 / -1; padding: 6px 10px; margin: 0; font-size: 13px;
  border-radius: 6px; background: #fff4db; color: #884b11; font-weight: 600;
}
.header .report-actions {
  display: flex; flex-direction: column; grid-column: 2; grid-row: 1;
  align-items: flex-end; margin: 0; gap: 4px;
}
#report-save-status { font-size: 12px; color: var(--report-muted); max-width: 32ch; overflow-wrap: anywhere; }
#report-save-status:empty { display: none; }
.report-actions button, button.table-rows-more {
  border: 0; border-radius: 7px; padding: 8px 14px;
  font: 500 13px/1.4 system-ui, sans-serif; cursor: pointer;
}
.report-actions button { background: var(--report-blue); color: #fff; }
.report-actions button:hover { background: #244480; }
.report-nav {
  position: sticky; top: 0; z-index: 5; display: flex; gap: 4px;
  padding: 4px var(--report-gutter); overflow-x: auto; scrollbar-width: thin;
  background: #f6f8fc; border-bottom: 1px solid var(--report-line);
}
.report-nav a {
  flex: none; text-decoration: none; color: var(--report-blue);
  padding: 6px 10px; font-size: 13px; font-weight: 550; border-radius: 6px;
}
.report-nav a:hover, .report-nav a:focus-visible, button.table-rows-more:hover { background: #e3ebfa; }
button:focus-visible, summary:focus-visible, a:focus-visible { outline: 2px solid var(--report-blue); outline-offset: 1px; }
summary { cursor: pointer; }
.section, .container [id] { scroll-margin-top: 52px; }
.section {
  padding: 14px var(--report-gutter);
  border-bottom: 1px solid var(--report-line);
  overflow-wrap: anywhere;
}
.section:last-child { border-bottom: none; }
.section > .section-title, .batch-report > h2, .comparison-report > h2 {
  color: var(--report-ink); font-size: 16px; line-height: 1.45; font-weight: 650;
  border: 0; padding: 0; margin: 0 0 9px; text-wrap: balance;
}
.section > .section-title::before { content: none; }
.batch-report > h2, .comparison-report > h2 { margin-top: 16px; }
.comparison-report .summary, .batch-report table { margin: 6px 0 12px; }
.batch-report .table-container td:nth-child(2) { min-width: 20ch; }
.batch-report .table-container td:has(details) { min-width: 24ch; }
.batch-report .table-container td[data-status] { white-space: nowrap; }
.report-question {
  padding: 9px 12px; color: #223f69; background: #f1f6fc;
  border-radius: 6px; border-left: 3px solid #638bd0;
}
.report-question + .report-question { margin-top: 6px; }
.section .answer-box, .section .chat-box {
  background: transparent; padding: 0; border: 0; line-height: 1.65;
}
.answer-box h1, .chat-box h1 { margin: 12px 0 6px; font-size: 17px; }
.answer-box > :first-child, .chat-box > :first-child { margin-top: 0; }
.answer-box p, .chat-box p { margin: 5px 0; line-height: 1.65; }
.answer-box pre, .chat-box pre { font-size: 13px; }
.timeline-empty { color: var(--report-muted); padding: 12px 0; }
.timeline-filter-btn, .timeline-collapse-btn { border-radius: 6px; padding: 6px 10px; }
.timeline-filter-btn.active { background: var(--report-blue); color: white; border-color: transparent; }
.metrics-grid, .metrics {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(180px, 1fr));
  gap: 8px;
  align-items: stretch;
}
.metrics { grid-template-columns: repeat(auto-fit, minmax(128px, 1fr)); }
.metrics .metric-card, .metrics-grid .metric-card {
  display: flex; flex-direction: column; align-items: flex-start; justify-content: center;
  min-width: 0; min-height: 0; padding: 10px 12px; text-align: left;
  background: #f5f8fc; border: 0; border-radius: 8px; overflow-wrap: anywhere;
}
.metric-card .label, .metric-card .metric-label {
  order: -1; margin: 0 0 3px; color: var(--report-muted); font-size: 12px;
  font-weight: 500; line-height: 1.4;
}
.metric-card .value, .metric-card .metric-value {
  font-size: 20px; font-weight: 650; line-height: 1.25;
}
.summary-box {
  font-size: 12px;
  line-height: 1.45;
  padding: 12px;
  border-left: 3px solid #94a3b8;
  background: #f8fafc;
}
.summary-box > strong {
  font-size: 13px;
  line-height: 1.4;
}
.summary-box .metrics-grid {
  grid-template-columns: repeat(auto-fit, minmax(120px, 1fr));
  gap: 6px;
}
.summary-box .metric-card {
  min-height: 0;
  padding: 8px 10px;
  align-items: flex-start;
  text-align: left;
}
.summary-box .metric-card .metric-label {
  margin-bottom: 3px;
  font-size: 11px;
  line-height: 1.35;
}
.summary-box .metric-card .metric-value {
  font-size: 14px;
  font-weight: 600;
  line-height: 1.35;
}
.metrics-grid .metric-card .value,
.metrics-grid .metric-card .metric-value,
.metrics .metric-card .value,
.metrics .metric-card .metric-value {
  color: #111827 !important;
  font-variant-numeric: tabular-nums;
}
.report-metric-table {
  width: 100%;
  table-layout: fixed;
  border-collapse: collapse;
  margin-top: 10px;
  font-size: 14px;
  color: #111827;
}
.report-metric-table th, .report-metric-table td {
  padding: 8px 10px;
  border-bottom: 1px solid #e2e8f0;
  overflow-wrap: anywhere;
  white-space: normal;
  vertical-align: top;
  text-align: left;
}
.report-metric-table th { background: #f1f5f9; }
.report-metric-table th:last-child, .report-metric-table td:last-child {
  text-align: right;
  font-variant-numeric: tabular-nums;
}
.container, .report-card, .section, .envelope-card, .envelope-body {
  min-width: 0;
  max-width: 100%;
}
.comparison-report, .batch-report { overflow-wrap: anywhere; }
.comparison-report pre { white-space: pre-wrap; overflow-wrap: anywhere; }
.header, .header .meta, .answer-box, .chat-box, .envelope-meta, .property-value {
  overflow-wrap: anywhere;
}
.report-value-json, .answer-box pre, .chat-box pre, .trace-section pre {
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  max-width: 100%;
}
.table-container { max-width: 100%; overflow-x: auto; }
.table-container th, .table-container td { min-width: 7ch; }
.table-container th, .table-container td.numeric { white-space: nowrap; }
button.table-rows-more { width: 100%; background: #f1f5fb; color: var(--report-blue); }
.table-container tbody tr:hover { background: #f6f9fd; }
.table-container table { font-size: 13px; }
.table-container th { color: #3e536e; background: #eef3f9; }
.table-container th, .table-container td { padding: 7px 10px; }
@media (max-width: 900px) {
  .metrics { grid-template-columns: repeat(3, minmax(0, 1fr)); }
}
@media (max-width: 640px) {
  body { padding: 8px; }
  body.batch-report { margin: 0; }
  :is(.container, .report-card, .comparison-report, .batch-report) > .header {
    grid-template-columns: minmax(0, 1fr);
    padding-block: 12px;
  }
  .header .report-actions { grid-column: 1; grid-row: auto; align-items: flex-start; }
  .report-nav { padding-inline: 6px; }
  .report-nav a { padding: 6px 8px; }
  .properties-grid { grid-template-columns: 1fr; }
  .metrics, .metrics-grid { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  .header > .meta { flex-direction: row; column-gap: 12px; }
  .metrics .metric-card, .metrics-grid .metric-card { padding: 8px 10px; }
  .metric-card .label { margin-bottom: 1px; }
  .metric-card .value, .metric-card .metric-value { font-size: 17px; }
  .timeline-toolbar { align-items: flex-start; flex-direction: column; }
  .timeline-item { grid-template-columns: 1fr; gap: 6px; align-items: start; }
  .envelope-technical-grid { grid-template-columns: 1fr; }
}
@media print {
  body { padding: 0 !important; background: white !important; }
  .container, .report-card { box-shadow: none !important; overflow: visible !important; }
  .comparison-report, body.batch-report { margin: 0; box-shadow: none; }
  .metric-group, .envelope-card, .envelope-sql-detail, .claim-source-card {
    overflow: visible !important; max-height: none !important;
  }
  .mermaid-wrapper { overflow: visible; }
  .table-container table { width: 100% !important; table-layout: fixed; font-size: 9pt; }
  .table-container th, .table-container td { padding: 3px; }
  .report-nav, .timeline-empty, .report-actions, .table-rows-more, .timeline-toolbar, .copy-btn, .expand-btn { display: none !important; }
  .hidden-row, .details-row { display: table-row !important; }
  .hidden-card, .deep-frame-content, .deep-session-content, .collapsible-content, .sql-content { display: block !important; }
  .timeline-item.timeline-hidden { display: grid !important; }
  .sql-block.collapsed pre { display: block !important; }
  /* Older table wrappers and CPU frequency timelines set inline scroll limits.
     Opening their child rows alone still clips subsequent pages. */
  .container div[style*="max-height:"][style*="overflow"],
  .timeline-list, .table-container, .collapsible-content {
    max-height: none !important; height: auto !important; overflow: visible !important;
  }
  pre, td, th { white-space: pre-wrap !important; overflow-wrap: anywhere; min-width: 0 !important; }
  .section-title, h3 { break-after: avoid; }
  tr { break-inside: avoid; }
}
`;
