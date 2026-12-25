window.__ModuleLoader__.load({
  id: 'boost-connecter',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { useState, useEffect, useCallback, useRef } = React

    const API = '/boost-connecter/api'
    const STYLE = `
.bc-entry{display:contents}
.bc-root{display:flex;flex-direction:column;gap:12px;min-width:0;padding:4px 0 10px;color:var(--dsw-alias-label-primary);font-family:var(--dsw-font-sans,ui-sans-serif,system-ui,sans-serif);font-size:13px;line-height:1.5}
.bc-root *{box-sizing:border-box}
.bc-page-head{display:flex;align-items:flex-start;gap:11px}
.bc-logo{flex:none;display:flex;align-items:center;justify-content:center;width:36px;height:36px;border-radius:10px;background:var(--dsw-alias-brand-subtle);color:var(--dsw-alias-brand-primary)}
.bc-root .bc-tabs{padding:0;border-bottom:1px solid var(--dsw-alias-border-l2);gap:4px}
.bc-root .bc-body{padding:0;overflow:visible;display:flex;flex-direction:column;gap:12px}
.bc-trigger{flex:none;display:inline-flex;align-items:center;justify-content:center;width:36px;height:36px;border:none;border-radius:50%;padding:0;background:transparent;color:var(--dsw-alias-label-secondary);cursor:pointer;transition:background-color .12s,color .12s}
.bc-trigger:hover{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-brand-primary)}
.bc-trigger:focus-visible{outline:none;box-shadow:0 0 0 2px var(--dsw-alias-bg-layer-2),0 0 0 4px var(--dsw-alias-brand-primary)}
.bc-overlay{position:fixed;inset:0;z-index:1200;display:flex;align-items:center;justify-content:center;color:var(--dsw-alias-label-primary);font-family:var(--dsw-font-sans,ui-sans-serif,system-ui,sans-serif)}
.bc-mask{position:absolute;inset:0;background:var(--dsw-alias-bg-mask-1);backdrop-filter:var(--dsw-mask-blur,blur(6px))}
.bc-panel{position:relative;z-index:1;display:flex;flex-direction:column;width:720px;max-width:calc(100vw - 40px);max-height:calc(100vh - 40px);border-radius:22px;background:var(--dsw-alias-bg-layer-2);box-shadow:var(--dsw-shadow-lv3);overflow:hidden}
.bc-header{display:flex;align-items:flex-start;gap:12px;padding:20px 22px 14px;border-bottom:1px solid var(--dsw-alias-border-l2)}
.bc-heading{flex:1;min-width:0}.bc-title{margin:0;font-size:18px;font-weight:650;line-height:26px}
.bc-subtitle{margin:3px 0 0;color:var(--dsw-alias-label-secondary);font-size:12px}
.bc-close{width:30px;height:30px;border:none;border-radius:50%;background:transparent;color:var(--dsw-alias-label-secondary);font-size:20px;line-height:28px;cursor:pointer}
.bc-close:hover{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}
.bc-tabs{display:flex;gap:4px;padding:10px 22px 0}.bc-tab{border:none;border-bottom:2px solid transparent;background:transparent;color:var(--dsw-alias-label-secondary);padding:7px 13px 9px;font-size:13px;font-weight:550;cursor:pointer}
.bc-tab[aria-selected="true"]{color:var(--dsw-alias-brand-primary);border-bottom-color:var(--dsw-alias-brand-primary)}
.bc-body{padding:16px 22px 22px;overflow:auto;display:flex;flex-direction:column;gap:12px}
.bc-warn{margin:0;padding:10px 12px;border-radius:11px;border:1px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-secondary);font-size:12px;line-height:18px}
.bc-error{margin:0;padding:8px 11px;border-radius:9px;background:var(--dsw-alias-danger-subtle);color:var(--dsw-alias-danger-primary);font-size:12px;white-space:pre-wrap}
.bc-note{margin:0;color:var(--dsw-alias-label-secondary);font-size:12px;line-height:18px}
.bc-toolbar{display:flex;gap:8px;flex-wrap:wrap;align-items:center}
.bc-btn{min-height:32px;padding:0 13px;border-radius:9px;border:1px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary);font-size:12px;font-weight:550;cursor:pointer;white-space:nowrap}
.bc-btn:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover)}
.bc-btn:disabled{opacity:.5;cursor:default}
.bc-btn-primary{border-color:var(--dsw-alias-brand-primary);background:var(--dsw-alias-brand-primary);color:var(--dsw-alias-bg-layer-2)}
.bc-btn-primary:hover:not(:disabled){background:var(--dsw-alias-brand-primary);opacity:.9}
.bc-btn-danger{color:var(--dsw-alias-danger-primary)}
.bc-btn-small{min-height:26px;padding:0 9px;font-size:11px}
.bc-list{display:flex;flex-direction:column;gap:8px}
.bc-device{display:flex;align-items:center;gap:12px;padding:11px 13px;border:1px solid var(--dsw-alias-border-l2);border-radius:12px;background:var(--dsw-alias-bg-layer-1)}
.bc-device[data-revoked="true"]{opacity:.62}
.bc-device-main{flex:1;min-width:0;display:flex;flex-direction:column;gap:3px}
.bc-device-title{display:flex;align-items:center;gap:7px;font-size:13px;font-weight:600;flex-wrap:wrap}
.bc-device-meta{font-size:11px;color:var(--dsw-alias-label-secondary);overflow-wrap:anywhere;line-height:16px}
.bc-dot{display:inline-block;width:7px;height:7px;border-radius:50%;background:var(--dsw-alias-label-secondary)}
.bc-dot[data-online="true"]{background:var(--dsw-alias-brand-primary)}
.bc-badge{font-size:10px;line-height:16px;padding:1px 7px;border-radius:999px;background:var(--dsw-alias-brand-subtle);color:var(--dsw-alias-brand-primary)}
.bc-badge-muted{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-secondary)}
.bc-actions{display:flex;gap:6px;flex-wrap:wrap;justify-content:flex-end}
.bc-empty{padding:24px 10px;border:1px dashed var(--dsw-alias-border-l2);border-radius:12px;text-align:center;color:var(--dsw-alias-label-secondary);font-size:12px}
.bc-pair{display:flex;flex-direction:column;gap:14px}
.bc-pair-grid{display:flex;gap:20px;align-items:flex-start;flex-wrap:wrap}
.bc-qr{flex:none;width:228px;height:228px;padding:4px;background:#fff;border-radius:14px;box-sizing:border-box;border:1px solid var(--dsw-alias-border-l2)}
.bc-qr svg{display:block;width:100%;height:100%}
.bc-pair-info{flex:1;min-width:220px;display:flex;flex-direction:column;gap:10px}
.bc-pair-state{font-size:14px;font-weight:600}
.bc-sas{font-family:var(--dsw-font-mono,ui-monospace,monospace);font-size:34px;font-weight:700;letter-spacing:5px;line-height:42px;color:var(--dsw-alias-brand-primary)}
.bc-kv{font-size:12px;line-height:19px;color:var(--dsw-alias-label-secondary);overflow-wrap:anywhere}
.bc-count{font-family:var(--dsw-font-mono,ui-monospace,monospace);font-size:12px}
.bc-approvals{display:flex;flex-direction:column;gap:12px}
.bc-sessions{max-height:230px;overflow:auto;border:1px solid var(--dsw-alias-border-l2);border-radius:12px;background:var(--dsw-alias-bg-layer-1);display:flex;flex-direction:column;padding:4px}
.bc-session{display:flex;align-items:center;gap:8px;text-align:left;padding:8px 10px;border:none;border-radius:8px;background:transparent;color:var(--dsw-alias-label-primary);font-size:12px;cursor:pointer}
.bc-session:hover{background:var(--dsw-alias-interactive-bg-hover)}
.bc-session[aria-selected="true"]{background:var(--dsw-alias-brand-subtle);color:var(--dsw-alias-brand-primary)}
.bc-session-title{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-weight:550}
.bc-owner{padding:13px;border-radius:12px;border:1px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-layer-1);display:flex;flex-direction:column;gap:10px}
.bc-switch-row{display:flex;align-items:center;gap:10px;flex-wrap:wrap}
.bc-switch{position:relative;width:38px;height:22px;border:none;border-radius:999px;padding:0;background:var(--dsw-alias-border-l2);cursor:pointer;transition:background-color .15s}
.bc-switch[aria-checked="true"]{background:var(--dsw-alias-brand-primary)}
.bc-switch:before{content:"";position:absolute;top:3px;left:3px;width:16px;height:16px;border-radius:50%;background:var(--dsw-alias-bg-layer-2);transition:transform .15s}
.bc-switch[aria-checked="true"]:before{transform:translateX(16px)}
.bc-switch:disabled{opacity:.5;cursor:default}
.bc-select{min-height:30px;padding:0 8px;border:1px solid var(--dsw-alias-border-l2);border-radius:8px;background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-primary);font-size:12px}
.bc-sep{height:1px;background:var(--dsw-alias-border-l2);margin:2px 0}
.bc-loading{font-size:12px;color:var(--dsw-alias-label-secondary)}

/* Boost Connecter settings page — upgraded layout */
.bc-root{gap:14px;padding:2px 0 18px}
.bc-hero{position:relative;display:flex;align-items:center;justify-content:space-between;gap:18px;flex-wrap:wrap;padding:18px 20px;border-radius:18px;border:1px solid color-mix(in srgb,var(--dsw-alias-brand-primary) 22%,var(--dsw-alias-border-l2));background:linear-gradient(135deg,color-mix(in srgb,var(--dsw-alias-brand-primary) 11%,var(--dsw-alias-bg-layer-1)) 0%,var(--dsw-alias-bg-layer-1) 56%,var(--dsw-alias-bg-layer-2) 100%);overflow:hidden}
.bc-hero:after{content:"";position:absolute;right:-40px;top:-70px;width:200px;height:200px;border-radius:50%;background:color-mix(in srgb,var(--dsw-alias-brand-primary) 8%,transparent);pointer-events:none}
.bc-hero-copy{position:relative;z-index:1;display:flex;align-items:center;gap:13px;min-width:230px;flex:1}
.bc-root .bc-logo{width:48px;height:48px;border-radius:14px;background:var(--dsw-alias-brand-primary);color:var(--dsw-alias-bg-layer-2);box-shadow:0 7px 18px color-mix(in srgb,var(--dsw-alias-brand-primary) 25%,transparent)}
.bc-root .bc-title{font-size:21px;line-height:28px;letter-spacing:-.2px;font-weight:700}
.bc-root .bc-subtitle{margin-top:4px;font-size:12px;line-height:18px}
.bc-link{position:relative;z-index:1;display:flex;align-items:center;gap:8px;padding:7px 9px;border-radius:16px;background:color-mix(in srgb,var(--dsw-alias-bg-layer-2) 78%,transparent);border:1px solid color-mix(in srgb,var(--dsw-alias-border-l2) 78%,transparent)}
.bc-node{display:flex;flex-direction:column;align-items:center;gap:3px;min-width:48px}
.bc-node-icon{display:grid;place-items:center;width:40px;height:40px;border-radius:12px;background:var(--dsw-alias-bg-layer-1);border:1px solid var(--dsw-alias-border-l2);color:var(--dsw-alias-label-primary)}
.bc-node:last-child .bc-node-icon{color:var(--dsw-alias-brand-primary);border-color:color-mix(in srgb,var(--dsw-alias-brand-primary) 36%,var(--dsw-alias-border-l2));background:var(--dsw-alias-brand-subtle)}
.bc-node-label{font-size:10px;color:var(--dsw-alias-label-secondary);line-height:14px}
.bc-link-line{display:flex;align-items:center;gap:4px;padding:0 2px;margin-bottom:15px}
.bc-link-line i{display:block;width:5px;height:5px;border-radius:50%;background:var(--dsw-alias-brand-primary);opacity:.35}
.bc-link-line i:nth-child(2){opacity:.7}
.bc-link-line i:nth-child(3){opacity:1}
.bc-link-line:before,.bc-link-line:after{content:"";display:block;width:14px;height:1px;background:color-mix(in srgb,var(--dsw-alias-brand-primary) 45%,transparent)}
.bc-root .bc-tabs{align-self:flex-start;display:inline-flex;gap:3px;padding:4px;border:1px solid var(--dsw-alias-border-l2);border-radius:12px;background:var(--dsw-alias-bg-layer-1)}
.bc-root .bc-tab{display:inline-flex;align-items:center;justify-content:center;gap:6px;min-height:32px;padding:0 15px;border:none;border-radius:9px;color:var(--dsw-alias-label-secondary);font-size:12px;font-weight:600}
.bc-root .bc-tab:hover{color:var(--dsw-alias-label-primary);background:color-mix(in srgb,var(--dsw-alias-interactive-bg-hover) 60%,transparent)}
.bc-root .bc-tab[aria-selected="true"]{color:var(--dsw-alias-brand-primary);background:var(--dsw-alias-bg-layer-2);box-shadow:var(--dsw-shadow-lv1)}
.bc-root .bc-body{gap:14px}
.bc-warn{display:flex;align-items:flex-start;gap:9px;padding:11px 13px;border-radius:12px;background:color-mix(in srgb,var(--dsw-alias-bg-layer-1) 86%,var(--dsw-alias-brand-primary) 3%);border-color:var(--dsw-alias-border-l2);line-height:19px}
.bc-warn-icon{flex:none;display:grid;place-items:center;width:17px;height:17px;margin-top:1px;border-radius:50%;background:var(--dsw-alias-brand-subtle);color:var(--dsw-alias-brand-primary);font-size:11px;font-weight:800;line-height:17px}
.bc-error{padding:10px 13px;border-radius:11px;border:1px solid color-mix(in srgb,var(--dsw-alias-danger-primary) 24%,transparent);line-height:19px}
.bc-stats{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:10px}
.bc-stat{display:flex;align-items:center;gap:11px;min-width:0;padding:12px 14px;border-radius:14px;border:1px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-layer-1)}
.bc-stat-icon{flex:none;display:grid;place-items:center;width:36px;height:36px;border-radius:11px;background:var(--dsw-alias-brand-subtle);color:var(--dsw-alias-brand-primary)}
.bc-stat[data-tone="muted"] .bc-stat-icon{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-secondary)}
.bc-stat-copy{display:flex;flex-direction:column;min-width:0}
.bc-stat-num{font-size:20px;line-height:24px;font-weight:700;font-variant-numeric:tabular-nums}
.bc-stat-label{font-size:11px;color:var(--dsw-alias-label-secondary);line-height:16px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.bc-section-head{display:flex;align-items:flex-end;justify-content:space-between;gap:12px;flex-wrap:wrap}
.bc-section-title{margin:0;font-size:14px;line-height:20px;font-weight:650}
.bc-section-sub{margin:3px 0 0;font-size:11px;color:var(--dsw-alias-label-secondary);line-height:16px}
.bc-toolbar{gap:7px}
.bc-btn{display:inline-flex;align-items:center;justify-content:center;gap:5px;min-height:34px;padding:0 14px;border-radius:10px;font-size:12px;font-weight:600;transition:background-color .14s,border-color .14s,color .14s,opacity .14s}
.bc-btn-primary{border-color:var(--dsw-alias-brand-primary);background:var(--dsw-alias-brand-primary);color:var(--dsw-alias-bg-layer-2);box-shadow:0 4px 12px color-mix(in srgb,var(--dsw-alias-brand-primary) 20%,transparent)}
.bc-btn-primary:hover:not(:disabled){background:var(--dsw-alias-brand-primary);opacity:.93}
.bc-btn-danger{color:var(--dsw-alias-danger-primary);border-color:color-mix(in srgb,var(--dsw-alias-danger-primary) 22%,var(--dsw-alias-border-l2));background:transparent}
.bc-btn-danger:hover:not(:disabled){background:var(--dsw-alias-danger-subtle);border-color:color-mix(in srgb,var(--dsw-alias-danger-primary) 36%,var(--dsw-alias-border-l2))}
.bc-btn-small{min-height:28px;padding:0 10px;font-size:11px;border-radius:8px}
.bc-btn svg{flex:none}
.bc-list{gap:9px}
.bc-device{gap:12px;padding:13px 14px;border-radius:14px;transition:border-color .14s,background-color .14s}
.bc-device:hover{border-color:color-mix(in srgb,var(--dsw-alias-brand-primary) 24%,var(--dsw-alias-border-l2))}
.bc-device-icon{flex:none;display:grid;place-items:center;width:42px;height:42px;border-radius:13px;background:var(--dsw-alias-brand-subtle);color:var(--dsw-alias-brand-primary);border:1px solid color-mix(in srgb,var(--dsw-alias-brand-primary) 14%,transparent)}
.bc-device[data-online="false"] .bc-device-icon{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-secondary);border-color:transparent}
.bc-device[data-revoked="true"] .bc-device-icon{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-secondary);border-color:transparent}
.bc-device-title{gap:6px;font-size:13px}
.bc-dot{width:7px;height:7px;flex:none;box-shadow:0 0 0 3px color-mix(in srgb,currentColor 10%,transparent)}
.bc-dot[data-online="true"]{background:var(--dsw-alias-brand-primary);color:var(--dsw-alias-brand-primary)}
.bc-badge{font-weight:600;white-space:nowrap}
.bc-empty{display:flex;flex-direction:column;align-items:center;gap:8px;padding:28px 16px 30px;border-style:dashed;border-radius:16px;background:color-mix(in srgb,var(--dsw-alias-bg-layer-1) 58%,transparent)}
.bc-empty-art{display:flex;align-items:center;gap:8px;margin-bottom:3px}
.bc-empty-node{display:grid;place-items:center;width:50px;height:50px;border-radius:15px;border:1px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-secondary)}
.bc-empty-node:last-child{color:var(--dsw-alias-brand-primary);background:var(--dsw-alias-brand-subtle);border-color:color-mix(in srgb,var(--dsw-alias-brand-primary) 25%,transparent)}
.bc-empty-title{font-size:13px;font-weight:650;color:var(--dsw-alias-label-primary)}
.bc-empty-desc{max-width:330px;font-size:12px;line-height:19px}
.bc-pair{gap:16px;padding:18px;border-radius:18px;border:1px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-layer-1)}
.bc-pair-head{display:flex;align-items:center;gap:9px}
.bc-pair-title{margin:0;font-size:15px;font-weight:650}
.bc-pair-sub{margin:2px 0 0;font-size:11px;color:var(--dsw-alias-label-secondary)}
.bc-pair-grid{gap:24px;align-items:center}
.bc-qr{width:232px;height:232px;padding:8px;border-radius:18px;background:#fff;box-shadow:var(--dsw-shadow-lv1);border-color:var(--dsw-alias-border-l2)}
.bc-pair-info{gap:11px}
.bc-state-row{display:flex;align-items:center;gap:9px;flex-wrap:wrap}
.bc-pair-state{font-size:16px;font-weight:650;line-height:24px}
.bc-count{display:inline-flex;align-items:center;gap:5px;align-self:flex-start;padding:3px 9px;border-radius:999px;background:var(--dsw-alias-brand-subtle);color:var(--dsw-alias-brand-primary);font-size:11px;font-weight:600}
.bc-sas-box{display:flex;flex-direction:column;gap:4px;align-self:flex-start;padding:12px 16px 10px;border-radius:14px;border:1px solid color-mix(in srgb,var(--dsw-alias-brand-primary) 25%,var(--dsw-alias-border-l2));background:var(--dsw-alias-bg-layer-2)}
.bc-sas-label{font-size:10px;font-weight:600;letter-spacing:.6px;color:var(--dsw-alias-label-secondary)}
.bc-root .bc-sas{font-size:36px;line-height:44px;letter-spacing:7px}
.bc-kv{display:flex;align-items:center;gap:7px;padding:9px 11px;border-radius:10px;background:var(--dsw-alias-bg-layer-2);border:1px solid var(--dsw-alias-border-l2);color:var(--dsw-alias-label-primary)}
.bc-approvals{gap:14px}
.bc-card{padding:15px;border-radius:16px;border:1px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-layer-1);display:flex;flex-direction:column;gap:11px}
.bc-sessions{max-height:236px;padding:5px;border-radius:12px;background:var(--dsw-alias-bg-layer-2)}
.bc-session{gap:9px;padding:9px 10px;border-radius:9px;border-left:2px solid transparent;transition:background-color .12s,border-color .12s}
.bc-session[aria-selected="true"]{border-left-color:var(--dsw-alias-brand-primary);background:var(--dsw-alias-brand-subtle)}
.bc-session-title{font-weight:600}
.bc-owner{gap:13px;padding:16px;border-radius:16px;background:var(--dsw-alias-bg-layer-1)}
.bc-owner-head{display:flex;align-items:center;gap:11px}
.bc-owner-icon{flex:none;display:grid;place-items:center;width:40px;height:40px;border-radius:12px;background:var(--dsw-alias-brand-subtle);color:var(--dsw-alias-brand-primary)}
.bc-owner-title{font-size:14px;font-weight:650;line-height:20px}
.bc-owner-desc{margin:2px 0 0;font-size:11px;color:var(--dsw-alias-label-secondary);line-height:17px}
.bc-owner .bc-switch-row{padding:11px 12px;border-radius:12px;background:var(--dsw-alias-bg-layer-2);border:1px solid var(--dsw-alias-border-l2)}
.bc-switch{width:42px;height:24px}
.bc-switch:before{width:18px;height:18px}
.bc-switch[aria-checked="true"]:before{transform:translateX(18px)}
.bc-select{min-height:32px;padding:0 10px;border-radius:9px;font-weight:550}
.bc-loading{display:inline-flex;align-items:center;gap:6px}
@media (max-width:560px){.bc-stats{grid-template-columns:1fr}.bc-link{display:none}.bc-pair-grid{justify-content:center}.bc-root .bc-title{font-size:19px}}
@media (prefers-reduced-motion:reduce){.bc-root *{transition:none!important}}
.bc-steps{display:flex;flex-direction:column;gap:9px;margin-top:2px}
.bc-step{display:flex;align-items:flex-start;gap:9px;padding:10px 11px;border-radius:12px;border:1px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-layer-2)}
.bc-step-num{flex:none;display:grid;place-items:center;width:20px;height:20px;margin-top:1px;border-radius:50%;background:var(--dsw-alias-brand-subtle);color:var(--dsw-alias-brand-primary);font-size:11px;font-weight:700}
.bc-step-body{flex:1;min-width:0;display:flex;flex-direction:column;gap:5px}
.bc-step-title{font-size:12px;font-weight:650;line-height:18px}
.bc-step-desc{margin:0;font-size:11px;line-height:17px;color:var(--dsw-alias-label-secondary)}
.bc-code-row{display:flex;align-items:center;gap:10px;flex-wrap:wrap}
.bc-root .bc-code-row .bc-sas{font-size:26px;line-height:32px;letter-spacing:5px}
.bc-copy-row{display:flex;align-items:center;gap:8px}
.bc-copy-value{flex:1;min-width:0;padding:5px 8px;border-radius:8px;border:1px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-layer-1);font-family:var(--dsw-font-mono,ui-monospace,monospace);font-size:11px;overflow-wrap:anywhere;user-select:all}
.bc-token-box{display:flex;align-items:flex-start;gap:8px}
.bc-token-value{flex:1;min-width:0;max-height:56px;overflow:auto;padding:6px 8px;border-radius:8px;border:1px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-layer-1);font-family:var(--dsw-font-mono,ui-monospace,monospace);font-size:10px;line-height:15px;overflow-wrap:anywhere;word-break:break-all;user-select:all}
.bc-connected{display:flex;align-items:center;gap:14px;padding:18px;border-radius:16px;border:1px solid color-mix(in srgb,var(--dsw-alias-brand-primary) 25%,var(--dsw-alias-border-l2));background:linear-gradient(135deg,var(--dsw-alias-brand-subtle),var(--dsw-alias-bg-layer-2))}
.bc-connected-icon{flex:none;display:grid;place-items:center;width:52px;height:52px;border-radius:16px;background:var(--dsw-alias-brand-primary);color:var(--dsw-alias-bg-layer-2)}
.bc-connected-main{flex:1;min-width:0;display:flex;flex-direction:column;gap:7px}
.bc-connected-title{font-size:16px;line-height:22px;font-weight:700}
.bc-connected-check{flex:none;display:grid;place-items:center;width:28px;height:28px;border-radius:50%;background:var(--dsw-alias-brand-subtle);color:var(--dsw-alias-brand-primary);font-size:15px;font-weight:800}
.bc-connected-check.big{width:46px;height:46px;font-size:24px}
.bc-alert-overlay{position:fixed;inset:0;z-index:1400;display:flex;align-items:center;justify-content:center;color:var(--dsw-alias-label-primary);font-family:var(--dsw-font-sans,ui-sans-serif,system-ui,sans-serif)}
.bc-alert-mask{position:absolute;inset:0;background:var(--dsw-alias-bg-mask-1);backdrop-filter:var(--dsw-mask-blur,blur(6px))}
.bc-alert-card{position:relative;z-index:1;width:360px;max-width:calc(100vw - 36px);padding:26px 24px 22px;border-radius:22px;border:1px solid color-mix(in srgb,var(--dsw-alias-brand-primary) 26%,var(--dsw-alias-border-l2));background:var(--dsw-alias-bg-layer-2);box-shadow:var(--dsw-shadow-lv3);display:flex;flex-direction:column;align-items:center;gap:10px;text-align:center}
.bc-alert-icon{display:grid;place-items:center;width:54px;height:54px;border-radius:17px;background:var(--dsw-alias-brand-subtle);color:var(--dsw-alias-brand-primary)}
.bc-alert-title{font-size:18px;line-height:26px;font-weight:700;margin-top:3px}
.bc-alert-desc{font-size:12px;line-height:19px;color:var(--dsw-alias-label-secondary)}
.bc-alert-code{margin:6px 0 2px;padding:10px 18px 8px;border-radius:14px;border:1px solid color-mix(in srgb,var(--dsw-alias-brand-primary) 26%,var(--dsw-alias-border-l2));background:var(--dsw-alias-bg-layer-1);font-family:var(--dsw-font-mono,ui-monospace,monospace);font-size:40px;line-height:48px;font-weight:750;letter-spacing:9px;color:var(--dsw-alias-brand-primary)}
.bc-alert-actions{display:flex;justify-content:center;gap:8px;margin-top:8px}
.bc-root .bc-confirm{width:420px;max-width:calc(100vw - 36px);height:auto;max-height:none;padding:22px;gap:12px;overflow:visible}
.bc-confirm-title{margin:0;font-size:16px;line-height:24px;font-weight:650}
.bc-confirm-text{margin:0;font-size:12px;line-height:20px;color:var(--dsw-alias-label-secondary)}
`

    async function api(method, path, body) {
      const init = { method, credentials: 'same-origin', headers: {} }
      if (body !== undefined) {
        init.headers['content-type'] = 'application/json'
        init.body = JSON.stringify(body)
      }
      const res = await fetch(API + path, init)
      let data
      try { data = await res.json() } catch { throw new Error('服务返回了无法解析的响应（HTTP ' + res.status + '）') }
      if (!data || data.ok !== true) {
        const e = new Error(data?.error?.message || data?.error?.code || ('请求失败（HTTP ' + res.status + '）'))
        e.code = data?.error?.code
        e.status = res.status
        throw e
      }
      return data.result
    }

    function fmtTime(ms) {
      if (!Number.isFinite(ms) || ms <= 0) return '—'
      try { return new Date(ms).toLocaleString('zh-CN', { hour12: false }) } catch { return new Date(ms).toISOString() }
    }
    function fmtCount(ms) {
      const s = Math.max(0, Math.ceil(ms / 1000))
      return String(Math.floor(s / 60)).padStart(2, '0') + ':' + String(s % 60).padStart(2, '0')
    }
    function formatOfferSize(bytes) {
      const n = Number(bytes) || 0
      if (n >= 1073741824) return (n / 1073741824).toFixed(2) + ' GB'
      if (n >= 1048576) return (n / 1048576).toFixed(2) + ' MB'
      if (n >= 1024) return (n / 1024).toFixed(1) + ' KB'
      return n + ' B'
    }
    function Logo({ size = 20 }) {
      return h('svg', { width: size, height: size, viewBox: '0 0 800 800', fill: 'none', 'aria-hidden': 'true', style: { display: 'block', flex: 'none' } },
        h('g', { stroke: 'currentColor', strokeWidth: 46, strokeLinecap: 'round', strokeLinejoin: 'round' },
          h('path', { d: 'M 380 131.55 Q 400 120 420 131.55 L 622.49 248.45 Q 642.49 260 642.49 283.09 L 642.49 516.91 Q 642.49 540 622.49 551.55 L 420 668.45 Q 400 680 380 668.45 L 177.51 551.55 Q 157.51 540 157.51 516.91 L 157.51 283.09 Q 157.51 260 177.51 248.45 Z' }),
          h('circle', { cx: 400, cy: 400, r: 78 }),
          h('path', { d: 'M 637.13 263.09 L 480.54 353.50 M 400 673.81 L 400 493 M 162.87 263.09 L 319.46 353.50' })))
    }
    function PhoneIcon({ size = 20 }) {
      return h('svg', { width: size, height: size, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 1.5, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': 'true', style: { display: 'block', flex: 'none' } },
        h('path', { d: 'M10 3.4 H14 A2.4 2.4 0 0 1 16.4 5.8 V18.2 A2.4 2.4 0 0 1 14 20.6 H10 A2.4 2.4 0 0 1 7.6 18.2 V5.8 A2.4 2.4 0 0 1 10 3.4 Z' }),
        h('path', { d: 'M11.2 17.8 L12.8 17.8' }))
    }
    function PcIcon({ size = 20 }) {
      return h('svg', { width: size, height: size, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 1.5, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': 'true', style: { display: 'block', flex: 'none' } },
        h('path', { d: 'M5.1 5.4 H18.9 A1.7 1.7 0 0 1 20.6 7.1 V15.3 A1.7 1.7 0 0 1 18.9 17 H5.1 A1.7 1.7 0 0 1 3.4 15.3 V7.1 A1.7 1.7 0 0 1 5.1 5.4 Z' }),
        h('path', { d: 'M12 17 L12 19.6' }),
        h('path', { d: 'M8.6 19.6 L15.4 19.6' }))
    }
    function PlusIcon({ size = 14 }) {
      return h('svg', { width: size, height: size, viewBox: '0 0 16 16', fill: 'none', stroke: 'currentColor', strokeWidth: 1.7, strokeLinecap: 'round', 'aria-hidden': 'true', style: { display: 'block' } },
        h('path', { d: 'M8 3.2v9.6M3.2 8h9.6' }))
    }
    function RefreshIcon({ size = 13 }) {
      return h('svg', { width: size, height: size, viewBox: '0 0 16 16', fill: 'none', stroke: 'currentColor', strokeWidth: 1.5, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': 'true', style: { display: 'block' } },
        h('path', { d: 'M13 6.2A5.2 5.2 0 1 0 13 9.8M13 2.8v3.6H9.4' }))
    }

    function Entry() {
      const open = true
      const [tab, setTab] = useState('devices')
      const [devices, setDevices] = useState([])
      const [devicesLoading, setDevicesLoading] = useState(false)
      const [error, setError] = useState('')
      const [busy, setBusy] = useState('')
      const [pair, setPair] = useState(null)
      const [nowTick, setNowTick] = useState(Date.now())
      const [sessions, setSessions] = useState([])
      const [sessionsLoading, setSessionsLoading] = useState(false)
      const [selectedSession, setSelectedSession] = useState('')
      const [owner, setOwner] = useState(null)
      const [ownerLoading, setOwnerLoading] = useState(false)
      const [ownerBusy, setOwnerBusy] = useState(false)
      const [selectedDevice, setSelectedDevice] = useState('')
      const [copied, setCopied] = useState('')
      const [confirmBox, setConfirmBox] = useState(null)
      const aliveRef = useRef(true)
      useEffect(() => () => { aliveRef.current = false }, [])

      const loadDevices = useCallback(async () => {
        setDevicesLoading(true)
        try {
          const r = await api('GET', '/devices?includeRevoked=true')
          if (aliveRef.current) setDevices(Array.isArray(r.devices) ? r.devices : [])
        } catch (e) { if (aliveRef.current) setError(e.message) }
        finally { if (aliveRef.current) setDevicesLoading(false) }
      }, [])

      useEffect(() => {
        if (!open) return
        setError('')
        void loadDevices()
        const id = setInterval(() => { void loadDevices() }, 4000)
        return () => clearInterval(id)
      }, [open, loadDevices])

      const loadSessions = useCallback(async () => {
        setSessionsLoading(true)
        try {
          const r = await api('GET', '/sessions')
          if (!aliveRef.current) return
          const items = Array.isArray(r.items) ? r.items : []
          setSessions(items)
          setSelectedSession(prev => (prev && items.some(i => i.sessionId === prev)) ? prev : (items[0]?.sessionId || ''))
        } catch (e) { if (aliveRef.current) setError(e.message) }
        finally { if (aliveRef.current) setSessionsLoading(false) }
      }, [])

      useEffect(() => {
        if (!open || tab !== 'approvals') return
        void loadSessions()
      }, [open, tab, loadSessions])

      useEffect(() => {
        if (!open || tab !== 'approvals' || !selectedSession) { if (!selectedSession) setOwner(null); return }
        let alive = true
        setOwnerLoading(true)
        api('GET', '/sessions/' + encodeURIComponent(selectedSession) + '/approval-owner')
          .then(r => { if (alive) setOwner(r.approvalOwner) })
          .catch(e => { if (alive) { setOwner(null); setError(e.message) } })
          .finally(() => { if (alive) setOwnerLoading(false) })
        return () => { alive = false }
      }, [open, tab, selectedSession])

      useEffect(() => {
        if (!pair) return
        setNowTick(Date.now())
        const id = setInterval(() => setNowTick(Date.now()), 500)
        return () => clearInterval(id)
      }, [pair?.pairId])

      useEffect(() => {
        if (!pair?.pairId) return
        let alive = true
        const pairId = pair.pairId
        const id = setInterval(async () => {
          try {
            const r = await api('GET', '/pairings/' + encodeURIComponent(pairId))
            if (!alive) return
            setPair(prev => prev && prev.pairId === pairId ? { ...prev, ...r } : prev)
            if (r.state === 'completed') void loadDevices()
          } catch (e) {
            if (alive && e.code === 'pair/not_found') setPair(prev => prev ? { ...prev, state: 'expired' } : prev)
          }
        }, 1000)
        return () => { alive = false; clearInterval(id) }
      }, [pair?.pairId, loadDevices])

      useEffect(() => {
        if (!owner || owner.mode !== 'remote') return
        if (!devices.some(d => d.deviceId === selectedDevice && d.revokedAt === null)) {
          const first = devices.find(d => d.deviceId === owner.deviceId && d.revokedAt === null) || devices.find(d => d.revokedAt === null)
          if (first) setSelectedDevice(first.deviceId)
        }
      }, [owner, devices, selectedDevice])

      async function startPairing() {
        if (busy) return
        setBusy('pair'); setError('')
        try { const r = await api('POST', '/pairings', {}); setPair(r) }
        catch (e) { setError(e.message) }
        finally { setBusy('') }
      }
      async function cancelPair() {
        if (!pair) return
        const p = pair
        setPair(null)
        if (p.state === 'awaiting_scan' || p.state === 'pending_confirmation') {
          try { await api('DELETE', '/pairings/' + encodeURIComponent(p.pairId)) } catch {}
        }
        void loadDevices()
      }
      async function confirmPair() {
        if (!pair || busy) return
        setBusy('confirm'); setError('')
        try {
          const r = await api('POST', '/pairings/' + encodeURIComponent(pair.pairId) + '/confirm', { deviceId: pair.device.deviceId, sas: pair.sas })
          setPair(prev => ({ ...prev, ...r }))
          void loadDevices()
        } catch (e) { setError(e.message) }
        finally { setBusy('') }
      }
      async function rejectPair() {
        if (!pair || busy) return
        setBusy('reject'); setError('')
        try {
          const r = await api('POST', '/pairings/' + encodeURIComponent(pair.pairId) + '/reject', { deviceId: pair.device?.deviceId })
          setPair(prev => ({ ...prev, ...r }))
        } catch (e) { setError(e.message) }
        finally { setBusy('') }
      }
      async function revokeDevice(d) {
        if (busy) return
        if (!(await askConfirm('解除配对？', '确定解除“' + d.name + '”的配对？该设备的 token 将永久失效，需要重新连接。', '解除配对'))) return
        setBusy('revoke:' + d.tokenId); setError('')
        try { await api('POST', '/devices/' + encodeURIComponent(d.deviceId) + '/revoke', {}); await loadDevices() }
        catch (e) { setError(e.message) }
        finally { setBusy('') }
      }
      async function rotateDevice(d) {
        if (busy) return
        if (!(await askConfirm('解除并更换 token？', '将解除“' + d.name + '”的旧 token 并生成新的配对凭据。旧 token 会立即失效。', '继续'))) return
        setBusy('rotate:' + d.tokenId); setError('')
        let revoked = false
        try {
          await api('POST', '/devices/' + encodeURIComponent(d.deviceId) + '/revoke', {})
          revoked = true
          await loadDevices()
          const r = await api('POST', '/pairings', {})
          setPair(r)
        } catch (e) {
          setError(revoked
            ? '旧 token 已经撤销（无法回滚），但新的配对二维码创建失败：' + e.message + '。请点击“添加设备”重试。'
            : e.message)
        }
        finally { setBusy('') }
      }
      async function revokeAll() {
        if (busy) return
        const active = devices.filter(d => d.revokedAt === null)
        if (active.length === 0) return
        if (!(await askConfirm('解除全部配对？', '确定解除全部 ' + active.length + ' 台设备的配对？所有旧 token 会立刻失效。', '解除全部'))) return
        setBusy('revoke-all'); setError('')
        try { await api('POST', '/devices/revoke-all', {}); await loadDevices() }
        catch (e) { setError(e.message) }
        finally { setBusy('') }
      }
      async function applyOwner(sessionId, nextOwner) {
        if (!sessionId || ownerBusy) return
        setOwnerBusy(true); setError('')
        try {
          const r = await api('PUT', '/sessions/' + encodeURIComponent(sessionId) + '/approval-owner', nextOwner)
          setOwner(r.approvalOwner)
        } catch (e) {
          setError(e.message)
          try { const r = await api('GET', '/sessions/' + encodeURIComponent(sessionId) + '/approval-owner'); setOwner(r.approvalOwner) } catch {}
        } finally { setOwnerBusy(false) }
      }
      async function toggleOwner() {
        if (!selectedSession || ownerBusy) return
        if (owner?.mode === 'remote') { await applyOwner(selectedSession, { mode: 'desktop' }); return }
        const active = devices.find(d => d.revokedAt === null && d.deviceId === selectedDevice) || devices.find(d => d.revokedAt === null)
        if (!active) { setError('请先在“设备”页配对并选择一台 active 设备。'); return }
        setSelectedDevice(active.deviceId)
        await applyOwner(selectedSession, { mode: 'remote', deviceId: active.deviceId })
      }
      function changeApprovalDevice(deviceId) {
        setSelectedDevice(deviceId)
        if (owner?.mode === 'remote') void applyOwner(selectedSession, { mode: 'remote', deviceId })
      }
      async function copyValue(key, text) {
        if (!text) return
        let ok = false
        try {
          if (navigator.clipboard?.writeText) { await navigator.clipboard.writeText(text); ok = true }
        } catch {}
        if (!ok) {
          try {
            const ta = document.createElement('textarea')
            ta.value = text
            ta.style.position = 'fixed'
            ta.style.opacity = '0'
            document.body.appendChild(ta)
            ta.select()
            ok = document.execCommand('copy')
            ta.remove()
          } catch {}
        }
        if (ok) {
          setCopied(key)
          setTimeout(() => setCopied(prev => prev === key ? '' : prev), 1600)
        } else setError('复制失败，请手动选择文本复制。')
      }
      function askConfirm(title, message, confirmLabel) {
        return new Promise(resolve => setConfirmBox({ title, message, confirmLabel, resolve }))
      }
      function resolveConfirm(ok) {
        const box = confirmBox
        setConfirmBox(null)
        try { box?.resolve?.(ok) } catch {}
      }
      function renderPairing() {
        const remaining = Math.max(0, (pair.expiresAt || 0) - nowTick)
        const state = pair.state
        const canShowQr = (state === 'awaiting_scan' || state === 'pending_confirmation') && pair.qrSvg
        let parsed = {}
        try { parsed = JSON.parse(pair.qrPayload || '{}') } catch {}
        const pairingToken = pair.pairingToken || parsed.tok || ''
        const hosts = Array.isArray(pair.hosts) ? pair.hosts : (Array.isArray(parsed.hosts) ? parsed.hosts : [])
        const code = pair.sas || pair.code || ''
        const stateText = state === 'awaiting_scan' ? '等待手机连接'
          : state === 'pending_confirmation' ? '等待在电脑上确认'
            : state === 'confirmed' ? '手机已连接' : state === 'completed' ? '配对完成'
              : state === 'rejected' ? '已拒绝' : state === 'cancelled' ? '已取消' : '连接已过期'
        return h('div', { className: 'bc-pair' },
          h('div', { className: 'bc-pair-head' },
            h('div', { className: 'bc-owner-icon', 'aria-hidden': 'true' }, h(PhoneIcon, { size: 21 })),
            h('div', null,
              h('h3', { className: 'bc-pair-title' }, '连接手机'),
              h('p', { className: 'bc-pair-sub' }, '三种方式任选其一 · 临时凭据 3 分钟内有效'))),
          (state === 'awaiting_scan' || state === 'pending_confirmation') ? h('div', { className: 'bc-pair-grid' },
            canShowQr ? h('div', { className: 'bc-qr', dangerouslySetInnerHTML: { __html: pair.qrSvg } }) : null,
            h('div', { className: 'bc-pair-info' },
              h('div', { className: 'bc-state-row' },
                h('span', { className: 'bc-pair-state' }, stateText),
                h('span', { className: 'bc-count' }, '剩余 ' + fmtCount(remaining))),
              h('div', { className: 'bc-steps' },
                h('div', { className: 'bc-step' },
                  h('span', { className: 'bc-step-num' }, '1'),
                  h('div', { className: 'bc-step-body' },
                    h('div', { className: 'bc-step-title' }, '扫码直接连接'),
                    h('p', { className: 'bc-step-desc' }, '打开手机 App 扫描左侧二维码，确认连接即可。'))),
                h('div', { className: 'bc-step' },
                  h('span', { className: 'bc-step-num' }, '2'),
                  h('div', { className: 'bc-step-body' },
                    h('div', { className: 'bc-step-title' }, '局域网搜索 · 输入验证码'),
                    h('p', { className: 'bc-step-desc' }, '手机与电脑在同一局域网时，搜索到这台电脑后输入：'),
                    h('div', { className: 'bc-code-row' },
                      h('div', { className: 'bc-sas', 'aria-label': '验证码 ' + pair.sas }, code),
                      h('button', { className: 'bc-btn bc-btn-small', onClick: () => copyValue('code', code) }, copied === 'code' ? '已复制' : '复制验证码')))),
                h('div', { className: 'bc-step' },
                  h('span', { className: 'bc-step-num' }, '3'),
                  h('div', { className: 'bc-step-body' },
                    h('div', { className: 'bc-step-title' }, '手动 Token + 地址'),
                    h('p', { className: 'bc-step-desc' }, '手机选择「手动连接」，填写地址和临时 Token（可用于异地/公网转发，勿泄露）：'),
                    hosts.map((host, i) => h('div', { className: 'bc-copy-row', key: 'host' + i },
                      h('code', { className: 'bc-copy-value' }, host),
                      h('button', { className: 'bc-btn bc-btn-small', onClick: () => copyValue('host' + i, host) }, copied === 'host' + i ? '已复制' : '复制地址'))),
                    h('div', { className: 'bc-token-box' },
                      h('code', { className: 'bc-token-value' }, pairingToken),
                      h('button', { className: 'bc-btn bc-btn-small', onClick: () => copyValue('token', pairingToken) }, copied === 'token' ? '已复制' : '复制临时 Token'))))),
              state === 'pending_confirmation' && pair.device ? h('div', { className: 'bc-note' }, '等待桌面确认：' + pair.device.name) : null,
              h('p', { className: 'bc-note' }, '凭据仅本次配对有效，连接完成后请勿继续分享；随时可在设备列表解除。'))) : null,
          (state === 'confirmed' || state === 'completed') ? h('div', { className: 'bc-connected' },
            h('div', { className: 'bc-connected-icon', 'aria-hidden': 'true' }, h(PhoneIcon, { size: 27 })),
            h('div', { className: 'bc-connected-main' },
              h('div', { className: 'bc-connected-title' }, state === 'completed' ? '配对完成' : '手机已连接'),
              h('div', { className: 'bc-kv' },
                h(PhoneIcon, { size: 17 }),
                h('span', null, pair.device ? pair.device.name + ' · ' + pair.device.platform + (pair.device.model ? ' · ' + pair.device.model : '') + ' · 客户端 ' + pair.device.appVersion : '设备已取得访问凭据')),
              h('p', { className: 'bc-note' }, state === 'completed' ? '设备已保存凭据，现在可以在“设备”页看到它并开启手机审批。' : '访问凭据已签发，手机取回并确认保存后会自动变为“配对完成”。')),
            h('div', { className: 'bc-connected-check', 'aria-hidden': 'true' }, '✓')) : null,
          (state === 'rejected' || state === 'cancelled' || state === 'expired') ? h('div', { className: 'bc-empty', style: { padding: '22px 14px' } },
            h('span', { className: 'bc-empty-title' }, stateText),
            h('span', { className: 'bc-empty-desc' }, '该临时凭据已失效，如需继续请关闭后重新点击“添加设备”。')) : null,
          (state === 'confirmed' || state === 'rejected' || state === 'cancelled' || state === 'expired' || state === 'completed')
            ? h('div', { className: 'bc-toolbar' }, h('button', { className: 'bc-btn' + (state === 'confirmed' || state === 'completed' ? ' bc-btn-primary' : ''), onClick: cancelPair }, state === 'confirmed' || state === 'completed' ? '完成' : '关闭')) : null)
      }

      function renderDevices() {
        const activeDevices = devices.filter(d => d.revokedAt === null)
        const activeCount = activeDevices.length
        const onlineCount = activeDevices.filter(d => d.connected === true).length
        return h(React.Fragment, null,
          h('p', { className: 'bc-warn' },
            h('span', { className: 'bc-warn-icon', 'aria-hidden': 'true' }, '!'),
            h('span', null, 'v1 传输为明文 HTTP，仅限可信私有局域网。请勿在公共 Wi-Fi 使用，也不要在路由器上转发 18396 / 28814 端口；它不防范同网段嗅探。')),
          h('div', { className: 'bc-stats', 'aria-label': '设备概览' },
            h('div', { className: 'bc-stat' },
              h('div', { className: 'bc-stat-icon', 'aria-hidden': 'true' }, h(PhoneIcon, { size: 20 })),
              h('div', { className: 'bc-stat-copy' }, h('span', { className: 'bc-stat-num' }, onlineCount), h('span', { className: 'bc-stat-label' }, '在线设备'))),
            h('div', { className: 'bc-stat' },
              h('div', { className: 'bc-stat-icon', 'aria-hidden': 'true' }, h(PcIcon, { size: 20 })),
              h('div', { className: 'bc-stat-copy' }, h('span', { className: 'bc-stat-num' }, activeCount), h('span', { className: 'bc-stat-label' }, '已配对设备'))),
            null),
          h('div', { className: 'bc-section-head' },
            h('div', null,
              h('h3', { className: 'bc-section-title' }, '已配对设备'),
              h('p', { className: 'bc-section-sub' }, '管理可连接这台电脑的手机，在线状态取决于是否保持 SSE 连接')),
            h('div', { className: 'bc-toolbar' },
              h('button', { className: 'bc-btn bc-btn-primary', disabled: Boolean(busy), onClick: startPairing }, h(PlusIcon, { size: 14 }), busy === 'pair' ? '正在生成…' : '添加设备'),
              h('button', { className: 'bc-btn bc-btn-danger', disabled: Boolean(busy) || activeCount === 0, onClick: revokeAll }, '解除全部'),
              h('button', { className: 'bc-btn', disabled: devicesLoading, onClick: () => { setError(''); void loadDevices() } }, h(RefreshIcon, { size: 13 }), devicesLoading ? '刷新中…' : '刷新'))),
          h('div', { className: 'bc-list' },
            devices.length === 0 && !devicesLoading ? h('div', { className: 'bc-empty' },
              h('div', { className: 'bc-empty-art', 'aria-hidden': 'true' },
                h('span', { className: 'bc-empty-node' }, h(PcIcon, { size: 25 })),
                h('span', { className: 'bc-link-line' }, h('i'), h('i'), h('i')),
                h('span', { className: 'bc-empty-node' }, h(PhoneIcon, { size: 25 }))),
              h('span', { className: 'bc-empty-title' }, '还没有配对设备'),
              h('span', { className: 'bc-empty-desc' }, '点击上方“添加设备”生成二维码，再用 Android 客户端扫码并在电脑上确认验证码。')) : null,
            devices.map(d => {
              const revoked = d.revokedAt !== null
              return h('div', { key: d.tokenId, className: 'bc-device', 'data-revoked': String(revoked), 'data-online': String(d.connected === true) },
                h('div', { className: 'bc-device-icon', 'aria-hidden': 'true' }, h(PhoneIcon, { size: 22 })),
                h('div', { className: 'bc-device-main' },
                  h('div', { className: 'bc-device-title' },
                    h('span', { className: 'bc-dot', 'data-online': String(d.connected === true), title: d.connected ? '在线（有 SSE 连接）' : '离线' }),
                    h('span', null, d.name),
                    h('span', { className: 'bc-badge' + (revoked ? ' bc-badge-muted' : '') }, revoked ? '历史 · 已撤销' : (d.connected ? '当前 · 在线' : '当前 · 离线'))),
                  h('div', { className: 'bc-device-meta' }, [d.platform, d.model, d.appVersion ? 'v' + d.appVersion : '', 'token ' + d.tokenId].filter(Boolean).join(' · ')),
                  h('div', { className: 'bc-device-meta' }, '配对 ' + fmtTime(d.pairedAt) + ' · 最近活动 ' + fmtTime(d.lastSeenAt) + (revoked ? ' · 撤销 ' + fmtTime(d.revokedAt) : ''))),
                revoked ? null : h('div', { className: 'bc-actions' },
                  h('button', { className: 'bc-btn bc-btn-small', disabled: Boolean(busy), onClick: () => rotateDevice(d) }, busy === 'rotate:' + d.tokenId ? '处理中…' : '解除并更换 token'),
                  h('button', { className: 'bc-btn bc-btn-small bc-btn-danger', disabled: Boolean(busy), onClick: () => revokeDevice(d) }, busy === 'revoke:' + d.tokenId ? '解除中…' : '解除配对')))
            })))
      }

      function renderApprovals() {
        const activeDevices = devices.filter(d => d.revokedAt === null)
        const isRemote = owner?.mode === 'remote'
        return h('div', { className: 'bc-approvals' },
          h('p', { className: 'bc-warn' },
            h('span', { className: 'bc-warn-icon', 'aria-hidden': 'true' }, '!'),
            h('span', null, '手机审批开启时，桌面不会弹出审批确认；若手机离线，审批将在超时后失败（不会自动允许）。切换归属只影响此后新到达的审批，已在等待的审批保持原归属。')),
          h('div', { className: 'bc-card' },
            h('div', { className: 'bc-section-head' },
              h('div', null,
                h('h3', { className: 'bc-section-title' }, '选择会话'),
                h('p', { className: 'bc-section-sub' }, '为单个会话指定由哪台已配对设备处理工具调用审批')),
              h('button', { className: 'bc-btn bc-btn-small', disabled: sessionsLoading, onClick: () => { setError(''); void loadSessions() } }, h(RefreshIcon, { size: 12 }), sessionsLoading ? '读取中…' : '刷新会话')),
            sessions.length === 0 && !sessionsLoading ? h('div', { className: 'bc-empty', style: { padding: '22px 14px' } },
              h('span', { className: 'bc-empty-title' }, '没有可设置的会话'),
              h('span', { className: 'bc-empty-desc' }, '先在 DSH 中新建或打开一个会话，再回来开启手机审批。')) : null,
            sessions.length > 0 ? h('div', { className: 'bc-sessions', role: 'listbox', 'aria-label': '会话列表' }, sessions.map(s =>
              h('button', { key: s.sessionId, type: 'button', className: 'bc-session', role: 'option', 'aria-selected': String(selectedSession === s.sessionId), onClick: () => { setSelectedSession(s.sessionId); setOwner(null) } },
                h('span', { className: 'bc-dot', 'data-online': String(s.running === true), title: s.running ? '运行中' : '空闲' }),
                h('span', { className: 'bc-session-title' }, s.title || '新会话'),
                s.waitingForInput ? h('span', { className: 'bc-badge' }, '等待输入') : null,
                h('span', { className: 'bc-device-meta' }, fmtTime(s.updatedAt))))) : null),
          selectedSession ? h('div', { className: 'bc-owner' },
            h('div', { className: 'bc-owner-head' },
              h('div', { className: 'bc-owner-icon', 'aria-hidden': 'true' }, h(PhoneIcon, { size: 21 })),
              h('div', null,
                h('div', { className: 'bc-owner-title' }, '手机审批'),
                h('p', { className: 'bc-owner-desc' }, '开启后，新到达的审批只发送给所选手机，桌面不会收到确认弹窗。'))),
            ownerLoading ? h('div', { className: 'bc-loading' }, '正在读取审批归属…') : h(React.Fragment, null,
              h('div', { className: 'bc-switch-row' },
                h('button', { type: 'button', className: 'bc-switch', role: 'switch', 'aria-checked': String(isRemote), 'aria-label': '手机审批', disabled: ownerLoading || ownerBusy || (!isRemote && activeDevices.length === 0), onClick: toggleOwner }),
                h('span', { style: { fontSize: 13, fontWeight: 650 } }, isRemote ? '由手机审批' : '由桌面审批'),
                h('span', { className: 'bc-badge' + (isRemote ? '' : ' bc-badge-muted') }, isRemote ? '已开启' : '已关闭'),
                ownerBusy ? h('span', { className: 'bc-loading' }, '正在保存…') : null),
              isRemote ? h('div', { className: 'bc-switch-row' },
                h(PhoneIcon, { size: 16 }),
                h('span', { className: 'bc-note' }, '审批设备'),
                h('select', { className: 'bc-select', value: selectedDevice || owner.deviceId || '', disabled: ownerBusy || activeDevices.length === 0, 'aria-label': '审批设备', onChange: e => changeApprovalDevice(e.target.value) },
                  activeDevices.map(d => h('option', { key: d.tokenId, value: d.deviceId }, d.name + (d.connected ? '（在线）' : '（离线）'))))) : null,
              activeDevices.length === 0 && !isRemote ? h('p', { className: 'bc-note' }, '还没有可用的已配对设备。请先在“设备”页添加设备。') : null,
              h('p', { className: 'bc-note' }, '手机离线时不会自动允许，超时后审批失败关闭。若设备被解除配对，本会话的远程归属会自动回到桌面，未决审批以 unavailable 结束。'))) : null)
      }

      return h('div', { className: 'bc-root' },
        h('style', null, STYLE),
        h('div', { className: 'bc-hero' },
          h('div', { className: 'bc-hero-copy' },
            h('div', { className: 'bc-logo', 'aria-hidden': 'true' }, h(Logo, { size: 27 })),
            h('div', { className: 'bc-heading' },
              h('h2', { className: 'bc-title' }, 'Boost Connecter'),
              h('p', { className: 'bc-subtitle' }, '让电脑与手机，在可信局域网内协同工作'))),
          h('div', { className: 'bc-link', role: 'img', 'aria-label': '电脑与手机通过局域网连接' },
            h('div', { className: 'bc-node' },
              h('div', { className: 'bc-node-icon' }, h(PcIcon, { size: 22 })),
              h('span', { className: 'bc-node-label' }, '电脑')),
            h('span', { className: 'bc-link-line', 'aria-hidden': 'true' }, h('i'), h('i'), h('i')),
            h('div', { className: 'bc-node' },
              h('div', { className: 'bc-node-icon' }, h(PhoneIcon, { size: 22 })),
              h('span', { className: 'bc-node-label' }, '手机')))),
        pair ? null : h('div', { className: 'bc-tabs', role: 'tablist' },
          h('button', { type: 'button', role: 'tab', className: 'bc-tab', 'aria-selected': String(tab === 'devices'), onClick: () => { setError(''); setTab('devices') } }, h(PhoneIcon, { size: 15 }), '设备'),
          h('button', { type: 'button', role: 'tab', className: 'bc-tab', 'aria-selected': String(tab === 'approvals'), onClick: () => { setError(''); setTab('approvals') } }, h(PcIcon, { size: 15 }), '手机审批')),
        h('div', { className: 'bc-body' },
          error ? h('p', { className: 'bc-error', role: 'alert' }, error) : null,
          pair ? renderPairing() : (tab === 'devices' ? renderDevices() : renderApprovals())),
        pair ? null : h(DirectFilePanel),
        confirmBox ? h('div', { className: 'bc-overlay', role: 'presentation' },
          h('div', { className: 'bc-mask', onClick: () => resolveConfirm(false) }),
          h('div', { className: 'bc-panel bc-confirm', role: 'dialog', 'aria-modal': 'true', 'aria-label': confirmBox.title },
            h('h3', { className: 'bc-confirm-title' }, confirmBox.title),
            h('p', { className: 'bc-confirm-text' }, confirmBox.message),
            h('div', { className: 'bc-actions' },
              h('button', { type: 'button', className: 'bc-btn', onClick: () => resolveConfirm(false) }, '取消'),
              h('button', { type: 'button', className: 'bc-btn bc-btn-primary', onClick: () => resolveConfirm(true) }, confirmBox.confirmLabel || '确认')))) : null)
    }

    /**
     * Global verification-code popup (shell.overlay). It polls the owner-only
     * DSH bridge and opens whenever a phone initiates a pairing, regardless of
     * which page the user is currently viewing in DSH.
     */
    /** Desktop -> phone direct file offer picker (workspace files). */
    function DirectFilePanel() {
      const [roots, setRoots] = useState([])
      const [rootId, setRootId] = useState('')
      const [dir, setDir] = useState('')
      const [entries, setEntries] = useState([])
      const [busy, setBusy] = useState(false)
      const [error, setError] = useState('')
      const [sent, setSent] = useState(null)
      const load = useCallback(async (rid, p) => {
        if (!rid) return
        try {
          setError('')
          const r = await api('GET', '/file-offer/files?rootId=' + encodeURIComponent(rid) + '&path=' + encodeURIComponent(p || ''))
          setEntries(Array.isArray(r.entries) ? r.entries : [])
        } catch (e) { setError(e.message) }
      }, [])
      useEffect(() => {
        let alive = true
        void (async () => {
          try {
            const r = await api('GET', '/file-offer/roots')
            if (!alive) return
            const list = Array.isArray(r.roots) ? r.roots : []
            setRoots(list)
            if (list[0]) { setRootId(list[0].rootId); void load(list[0].rootId, '') }
          } catch (e) { if (alive) setError(e.message) }
        })()
        return () => { alive = false }
      }, [load])
      async function send(entry) {
        setBusy(true); setError(''); setSent(null)
        try {
          const r = await api('POST', '/file-offer/send', { rootId, path: entry.path })
          setSent(r.offer)
        } catch (e) { setError(e.message) }
        finally { setBusy(false) }
      }
      const parent = dir.includes('/') ? dir.slice(0, dir.lastIndexOf('/')) : ''
      return h('div', { className: 'bc-card', style: { marginTop: 12 } },
        h('div', { className: 'bc-section-head' },
          h('div', null,
            h('h3', { className: 'bc-section-title' }, '发送文件到手机'),
            h('p', { className: 'bc-section-sub' }, '从电脑工作区选择文件，手机端会置顶弹出接收窗口；手机同意后文件传到手机的下载文件夹。')),
          sent ? h('span', { className: 'bc-badge' }, '已发送接收申请') : null),
        error ? h('p', { className: 'bc-error', role: 'alert' }, error) : null,
        h('div', { style: { display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' } },
          h('select', { className: 'bc-select', value: rootId, onChange: e => {
            const rid = e.target.value; setRootId(rid); setDir(''); setSent(null); void load(rid, '')
          } },
            roots.map(r => h('option', { key: r.rootId, value: r.rootId }, r.label || r.rootId))),
          h('span', { className: 'bc-note' }, dir ? '当前目录：' + dir : '当前目录：根目录'),
          dir ? h('button', { type: 'button', className: 'bc-btn bc-btn-small', disabled: busy, onClick: () => {
            setDir(parent); setSent(null); void load(rootId, parent)
          } }, '返回上级') : null),
        h('div', { style: { maxHeight: 260, overflow: 'auto', display: 'flex', flexDirection: 'column', gap: 4 } },
          entries.length === 0 ? h('div', { className: 'bc-empty', style: { padding: 12 } }, '这个目录没有可发送的文件') :
            entries.map(entry => h('div', { key: entry.path, style: { display: 'flex', alignItems: 'center', gap: 8, padding: '4px 0' } },
              h('span', { style: { flex: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, (entry.type === 'dir' ? '📁 ' : '📄 ') + entry.name),
              entry.type === 'dir'
                ? h('button', { type: 'button', className: 'bc-btn bc-btn-small', disabled: busy, onClick: () => {
                    setDir(entry.path); setSent(null); void load(rootId, entry.path)
                  } }, '打开')
                : h('button', { type: 'button', className: 'bc-btn bc-btn-small bc-btn-primary', disabled: busy || !rootId, onClick: () => { void send(entry) } }, '发送到手机'))),
          sent ? h('p', { className: 'bc-note' }, '已发送接收申请：' + sent.name + '（等待手机点击接收）') : null))
    }

    function AlertOverlay() {
      const [ticket, setTicket] = useState(null)
      const [dismissed, setDismissed] = useState('')
      const [now, setNow] = useState(Date.now())
      const [offer, setOffer] = useState(null)
      const [offerKeep, setOfferKeep] = useState(false)
      const [offerBusy, setOfferBusy] = useState(false)
      const [offerError, setOfferError] = useState('')
      const offerIdRef = useRef('')
      const dismissedRef = useRef('')
      dismissedRef.current = dismissed
      useEffect(() => {
        let alive = true
        const poll = async () => {
          try {
            const r = await api('GET', '/pairing-alert')
            if (!alive) return
            const t = r?.ticket || null
            if (!t || (t.pairId && t.pairId === dismissedRef.current)) {
              setTicket(prev => prev ? null : prev)
            } else {
              setTicket(prev => (prev && prev.pairId === t.pairId && prev.state === t.state) ? prev : t)
            }
            const f = await api('GET', '/file-offer')
            if (!alive) return
            const o = f?.offer || null
            if (!o) {
              if (offerIdRef.current) { offerIdRef.current = ''; setOffer(null); setOfferError('') }
            } else if (offerIdRef.current !== o.offerId) {
              offerIdRef.current = o.offerId
              setOffer(o)
              setOfferKeep(f.keepDirectory === true)
              setOfferError('')
            }
          } catch {}
        }
        void poll()
        const pollTimer = setInterval(() => { void poll() }, 800)
        const tickTimer = setInterval(() => setNow(Date.now()), 500)
        return () => { alive = false; clearInterval(pollTimer); clearInterval(tickTimer) }
      }, [])
      if (!ticket && !offer) return null
      const confirmed = ticket?.state === 'confirmed'
      const remaining = Math.max(0, ((ticket?.expiresAt) || 0) - now)
      function dismiss() {
        dismissedRef.current = ticket.pairId
        setDismissed(ticket.pairId)
        setTicket(null)
      }
      return h(React.Fragment, null,
        h('style', null, STYLE),
        ticket ? h('div', { className: 'bc-alert-overlay', role: 'presentation' },
          h('div', { className: 'bc-alert-mask' }),
          h('div', { className: 'bc-alert-card', role: 'dialog', 'aria-modal': 'true', 'aria-label': 'Boost Connecter 配对验证码' },
            h('div', { className: 'bc-alert-icon', 'aria-hidden': 'true' }, confirmed ? h(Logo, { size: 27 }) : h(PhoneIcon, { size: 26 })),
            h('div', { className: 'bc-alert-title' }, confirmed ? '手机已连接' : '手机正在请求连接'),
            confirmed
              ? h(React.Fragment, null,
                h('div', { className: 'bc-connected-check big', 'aria-hidden': 'true' }, '✓'),
                h('div', { className: 'bc-alert-desc' }, ticket.device ? ticket.device.name + ' 已完成配对，可以开始使用。' : '设备已完成配对。'))
              : h(React.Fragment, null,
                h('div', { className: 'bc-alert-desc' }, '请在手机上输入下面的 6 位验证码：'),
                h('div', { className: 'bc-alert-code', 'aria-label': '验证码 ' + ticket.code }, ticket.code),
                h('div', { className: 'bc-alert-desc' }, (ticket.device ? ticket.device.name + ' · ' : '局域网新设备 · ') + '剩余 ' + fmtCount(remaining))),
            h('div', { className: 'bc-alert-actions' },
              h('button', { type: 'button', className: 'bc-btn' + (confirmed ? ' bc-btn-primary' : ''), onClick: dismiss }, confirmed ? '知道了' : '关闭')))) : null,
        offer ? h('div', { className: 'bc-alert-overlay', role: 'presentation' },
          h('div', { className: 'bc-alert-mask' }),
          h('div', { className: 'bc-alert-card', role: 'dialog', 'aria-modal': 'true', 'aria-label': '接收文件' },
            h('div', { className: 'bc-alert-icon', 'aria-hidden': 'true' }, h(PcIcon, { size: 27 })),
            h('div', { className: 'bc-alert-title' }, '接收文件？'),
            h('div', { className: 'bc-alert-desc' }, offer.fromDeviceName + ' 想发送文件到这台电脑：'),
            h('div', { className: 'bc-alert-title', style: { fontSize: 15, wordBreak: 'break-all' } }, offer.name),
            h('div', { className: 'bc-alert-desc' }, formatOfferSize(offer.size) + ' · 默认保存到电脑的下载文件夹'),
            offer.relativeDir ? h('label', { style: { display: 'flex', gap: 6, alignItems: 'center', fontSize: 12 } },
              h('input', { type: 'checkbox', checked: offerKeep, disabled: offerBusy, onChange: async e => {
                const v = e.target.checked; setOfferKeep(v)
                try { await api('POST', '/file-settings', { keepDirectory: v }) } catch {}
              } }),
              h('span', null, '保持原目录结构（并记住此默认）')) : null,
            offer.relativeDir && offerKeep ? h('div', { className: 'bc-alert-desc' }, '保存到：下载/' + offer.relativeDir) : null,
            offerError ? h('div', { className: 'bc-error', role: 'alert' }, offerError) : null,
            h('div', { className: 'bc-alert-actions' },
              h('button', { type: 'button', className: 'bc-btn', disabled: offerBusy, onClick: async () => {
                setOfferBusy(true); setOfferError('')
                try { await api('POST', '/file-offer/reject', { offerId: offer.offerId }); offerIdRef.current = ''; setOffer(null) }
                catch (e) { setOfferError(e.message) } finally { setOfferBusy(false) }
              } }, '拒绝'),
              h('button', { type: 'button', className: 'bc-btn bc-btn-primary', disabled: offerBusy, onClick: async () => {
                setOfferBusy(true); setOfferError('')
                try { await api('POST', '/file-offer/accept', { offerId: offer.offerId, keepDirectory: offerKeep }); offerIdRef.current = ''; setOffer(null) }
                catch (e) { setOfferError(e.message) } finally { setOfferBusy(false) }
              } }, offerBusy ? '处理中…' : '接收')))) : null)
    }

    function SectionIcon(props) {
      return h(Logo, { size: props?.size ?? 18 })
    }

    function apply(ctx) {
      ctx.slots.inject('settings.section', () => {
        let dispose
        try {
          dispose = ctx.slots.register({
            name: 'settings.section', id: 'boost-connecter', order: 37, label: 'Boost Connecter',
          }, Entry)
        } catch { dispose = undefined }
        return () => { if (dispose) dispose() }
      })
      ctx.slots.inject('settings.section.icon', () => {
        let dispose
        try {
          dispose = ctx.slots.register({ name: 'settings.section.icon', id: 'boost-connecter' }, SectionIcon)
        } catch { dispose = undefined }
        return () => { if (dispose) dispose() }
      })
      ctx.slots.inject('shell.overlay', () => {
        let dispose
        try {
          dispose = ctx.slots.register({ name: 'shell.overlay', id: 'boost-connecter-pairing-alert', order: 100 }, AlertOverlay)
        } catch { dispose = undefined }
        return () => { if (dispose) dispose() }
      })
    }

    return { inject: ['slots'], apply }
  },
})
