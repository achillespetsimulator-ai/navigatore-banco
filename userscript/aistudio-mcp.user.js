// ==UserScript==
// @name         Google AI Studio MCP Bridge (Vivaldi Pro)
// @namespace    local.aistudio-mcp-nico
// @version      5.2.1
// @description  Multi-endpoint HTTP MCP bridge for Google AI Studio: resilient parallel calls, self-updating tool list, tool & chat image rendering, compact cards, transcript export, and quick panel.
// @match        https://aistudio.google.com/*
// @noframes
// @sandbox      DOM
// @run-at       document-idle
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_setClipboard
// @grant        GM_registerMenuCommand
// @grant        GM_xmlhttpRequest
// @grant        GM_addElement
// @connect      *
// @updateURL    https://raw.githubusercontent.com/achillespetsimulator-ai/navigatore-banco/main/userscript/aistudio-mcp.user.js
// @downloadURL  https://raw.githubusercontent.com/achillespetsimulator-ai/navigatore-banco/main/userscript/aistudio-mcp.user.js
// ==/UserScript==

(() => {
  'use strict';

  const VERSION = '5.2.1';
  const CFG_KEY = 'mcp-cfg-v3';
  const LOG_KEY = 'mcp-log-v4';
  const PREFS_KEY = 'mcp-prefs-v5';
  const SYS_KEY = 'mcp-sys-v5';
  const DECLSYNC_KEY = 'mcp-declsync-v5';
  const NOT_FOUND_RE = /not found|unknown tool|non (?:trovat|esist)|inesistent|sconosciut/i;
  const VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26'];
  const FN_NAME = /^[A-Za-z_][A-Za-z0-9_.:-]{0,63}$/;
  const SLOW_TOOL = /^(apri|browser_|youtube|gemini|exec|run)/i;
  const MUTATING_TOOL = /^(browser_|modifica|chiavi|scrivi|crea|elimina|delete|write|edit|update|insert|remove|exec|run)/i;
  const READONLY_TOOL = /^(cerca|cerca_immagini|apri|youtube_guarda|libri|leggi)$/i;
  const CHAT_SESSION = 'ms-chat-session';
  const CHAT_TURN = 'ms-chat-turn';
  const CALL_CARD = 'ms-function-call-chunk';
  const ACTION_ATTR = 'data-mcp-call-action';
  const GROUP_EV = 'aistudio-mcp:group-results';
  const IMG_EV = 'aistudio-mcp:attach-images';
  const READY_EV = 'aistudio-mcp:page-ready';
  const PLOG_EV = 'aistudio-mcp:page-log';
  const DIAG_EV = 'aistudio-mcp:diag';
  const FAULT_EV = 'aistudio-mcp:fault';
  const RESP_INPUT = 'input[aria-label="Enter a function response"]';
  const SUBMIT_BTN = 'button[type="submit"]';
  const NATIVE_SW = 'mat-slide-toggle button[role="switch"][aria-label="Function calling"]';
  const NATIVE_PILL = 'ms-prompt-box-tools [aria-label="Remove Function calling"]';
  const EDIT_BTN = '[aria-label="Edit function declarations"]';
  const SAVE_BTN = '[aria-label="Save the current function declarations"]';
  const CLOSE_SEL = 'button[aria-label="close" i], button[aria-label="chiudi" i], button.close-button, button[mat-dialog-close]';
  const STUDIO_ERR = 'mat-dialog-content > .error';
  const MODES = ['Allow', 'Ask', 'Deny', 'Delist'];
  const MAX_PARALLEL = 5;

  const isObj = v => v !== null && typeof v === 'object' && !Array.isArray(v);
  const clone = v => JSON.parse(JSON.stringify(v));
  const TYPES = new Set(['string', 'number', 'integer', 'boolean', 'array', 'object']);
  const ANNOT = new Set(['$schema', '$id', '$comment', 'title', 'default', 'examples', 'readOnly', 'writeOnly', 'deprecated']);
  const FIELDS = {
    format: 'string', description: 'string', nullable: 'boolean', pattern: 'string',
    minItems: 'number', maxItems: 'number', minProperties: 'number', maxProperties: 'number',
    minimum: 'number', maximum: 'number', minLength: 'number', maxLength: 'number',
  };
  const STR_LISTS = new Set(['required', 'enum', 'propertyOrdering']);
  const COMBINATORS = new Set(['oneOf', 'anyOf', 'allOf']);

  const el = (tag, cls, text) => {
    const n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text !== undefined) n.textContent = text;
    return n;
  };
  const errTxt = e => (e instanceof Error ? e.message : String(e));
  const nextFrame = () => new Promise(r => requestAnimationFrame(r));
  const shortHost = u => { try { return new URL(u).hostname.replace(/\.vercel\.app$/, ''); } catch { return 'mcp'; } };
  const toolPrefix = u => {
    const base = shortHost(u).replace(/[^A-Za-z0-9]+/g, '_').replace(/^_+|_+$/g, '');
    return /^[A-Za-z_]/.test(base) ? base : `mcp_${base || 'ep'}`;
  };
  function prefixedToolName(ep, rawName, used) {
    const pref = toolPrefix(ep);
    const maxPref = Math.max(1, 63 - rawName.length);
    let base = `${pref.slice(0, maxPref)}_${rawName}`.slice(0, 64);
    if (!FN_NAME.test(base)) base = `mcp_${rawName}`.slice(0, 64);
    let name = base;
    for (let n = 2; used.has(name); n++) {
      const suf = `_${n}`;
      name = `${base.slice(0, 64 - suf.length)}${suf}`;
    }
    return name;
  }
  const isUserTurn = turn => Boolean(turn.querySelector('.user-prompt-container, [data-turn-role="User"]'));

  const defaultPrefs = () => ({ autoCollapse: true, renderChatImages: true, autoSysPrompt: false, pageBridge: true });
  let prefs = (() => {
    try { return { ...defaultPrefs(), ...(GM_getValue(PREFS_KEY, {}) || {}) }; }
    catch { return defaultPrefs(); }
  })();
  const savePrefs = () => { try { GM_setValue(PREFS_KEY, prefs); } catch {} };

  let sysPreset = (() => { try { return String(GM_getValue(SYS_KEY, '') || ''); } catch { return ''; } })();
  const saveSysPreset = v => { sysPreset = String(v || ''); try { GM_setValue(SYS_KEY, sysPreset); } catch {} };

  let logLines = (() => {
    try { const v = GM_getValue(LOG_KEY, []); return Array.isArray(v) ? clone(v) : []; } catch { return []; }
  })();
  let logTimer;
  const lastStateLog = new Map();
  function flushLog() {
    clearTimeout(logTimer);
    logTimer = null;
    try { GM_setValue(LOG_KEY, logLines.slice(-400)); } catch {}
  }
  function log(cat, msg, urgent = false) {
    const t = new Date().toTimeString().slice(0, 8);
    const safe = String(msg).replace(/\/mcp\/[^\s"'`]+/g, '/mcp/***').replace(/Bearer\s+\S+/gi, 'Bearer ***');
    logLines.push(`[${t}] [${cat}] ${safe}`);
    if (logLines.length > 400) logLines = logLines.slice(-400);
    if (urgent) flushLog();
    else if (!logTimer) logTimer = setTimeout(flushLog, 350);
  }
  function logOnce(key, cat, msg) {
    if (lastStateLog.get(key) === msg) return;
    lastStateLog.set(key, msg);
    log(cat, msg);
  }

  function copyText(text) {
    try { if (typeof GM_setClipboard === 'function') { GM_setClipboard(text, 'text'); return true; } } catch {}
    try {
      const tmp = el('textarea');
      tmp.value = text;
      tmp.style.cssText = 'position:fixed;opacity:0;pointer-events:none;';
      document.body.append(tmp);
      tmp.focus();
      tmp.select();
      const ok = document.execCommand('copy');
      tmp.remove();
      if (ok) return true;
    } catch {}
    try { navigator.clipboard?.writeText(text); return true; } catch {}
    return false;
  }

  function downloadFile(filename, text, mime = 'text/plain;charset=utf-8') {
    const blob = new Blob([text], { type: mime });
    const url = URL.createObjectURL(blob);
    const a = el('a');
    a.href = url;
    a.download = filename;
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 5000);
  }

  const turnTimestamps = new WeakMap();
  function ensureTurnTime(turn) {
    if (!turnTimestamps.has(turn)) turnTimestamps.set(turn, new Date().toISOString());
    return turnTimestamps.get(turn);
  }

  function collectTranscript() {
    const chatId = location.pathname.replace(/^\/prompts\//, '') || 'new_chat';
    const rawTitle = document.title.replace(/\s*\|\s*Google AI Studio\s*$/, '').trim() || 'Playground';
    const modelEl = document.querySelector('ms-run-settings .model-name, ms-run-settings [class*="model-id"]');
    const model = modelEl?.textContent?.trim() || 'gemini';
    const turns = [];
    let num = 0;

    for (const t of document.querySelectorAll(CHAT_TURN)) {
      const ts = ensureTurnTime(t);
      if (isUserTurn(t)) {
        const txt = [...t.querySelectorAll('ms-text-chunk')].map(c => c.innerText.trim()).filter(Boolean).join('\n\n');
        if (!txt) continue;
        turns.push({ turn: ++num, role: 'nico', ts, chatId, title: rawTitle, text: txt });
        continue;
      }
      const card = t.querySelector(CALL_CARD);
      if (card) {
        const name = card.querySelector('ms-code-block .title-text')?.textContent?.trim() || 'tool';
        const args = card.querySelector('ms-code-block pre code')?.textContent?.trim() || '{}';
        const resp = card.querySelector(RESP_INPUT)?.value || '';
        const prev = turns.at(-1);
        if (prev && prev.role === 'ai' && !prev.text && Array.isArray(prev.tools)) {
          prev.tools.push({ name, args, response: resp });
        } else {
          turns.push({ turn: ++num, role: 'ai', ts, chatId, model, tools: [{ name, args, response: resp }], text: '' });
        }
        continue;
      }
      const chunks = [...t.querySelectorAll('ms-text-chunk')].map(c => {
        const cloneEl = c.cloneNode(true);
        cloneEl.querySelectorAll('.amcp-chat-imgs').forEach(x => x.remove());
        return cloneEl.innerText.trim();
      }).filter(Boolean).join('\n\n');
      if (!chunks) continue;
      const prev = turns.at(-1);
      if (prev && prev.role === 'ai' && !prev.text && Array.isArray(prev.tools)) {
        prev.text = chunks;
        prev.ts = ts;
      } else {
        turns.push({ turn: ++num, role: 'ai', ts, chatId, model, text: chunks });
      }
    }
    return { chatId, title: rawTitle, turns };
  }

  function formatTranscriptJsonl(data) {
    return data.turns.map(t => JSON.stringify(t)).join('\n') + (data.turns.length ? '\n' : '');
  }

  function formatTranscriptMarkdown(data) {
    const lines = [`# ${data.title} (${data.chatId})`, ''];
    for (const t of data.turns) {
      const hhmm = (t.ts || '').slice(0, 16).replace('T', ' ');
      lines.push(`### Turno ${t.turn} · ${t.role} · ${hhmm}`);
      if (t.tools?.length) {
        for (const tl of t.tools) {
          lines.push(`- **${tl.name}**(\`${tl.args.replace(/\s+/g, ' ').slice(0, 180)}\`)`);
        }
      }
      if (t.text) lines.push('', t.text);
      lines.push('');
    }
    return lines.join('\n');
  }

  function describeTurns() {
    return [...document.querySelectorAll(CHAT_TURN)].map((t, i) => {
      if (isUserTurn(t)) return `${i}:U`;
      const c = t.querySelector(CALL_CARD);
      if (c) {
        const f = c.querySelector(RESP_INPUT);
        const nm = c.querySelector('ms-code-block .title-text')?.textContent?.trim() || '?';
        const st = f?.disabled ? 'dis' : (f?.value ? 'val' : 'open');
        const sb = f?.closest('form')?.querySelector(SUBMIT_BTN) ? 'S' : '-';
        return `${i}:C(${nm},${st},${sb})`;
      }
      return `${i}:M(${t.textContent.trim().length}c)`;
    }).join(' ');
  }

  function openLogViewer() {
    flushLog();
    document.getElementById('amcp-log-overlay')?.remove();
    const box = el('div', 'amcp-modal');
    box.id = 'amcp-log-overlay';
    const head = el('div', 'amcp-modal-head', `Log MCP Bridge v${VERSION} (${logLines.length} righe)`);
    const ta = el('textarea', 'amcp-log-ta');
    const gen = studioGenerating();
    const tok = document.querySelector('.token-count, [class*="token"]')?.textContent?.trim() || '';
    const summary = [
      '--- STATO ---',
      `v=${VERSION} path=${location.pathname} vw=${innerWidth}x${innerHeight} enabled=${prompt?.state?.enabled} eps=${(prompt?.state?.endpoints || []).map(shortHost).join(',')} tools=${prompt?.state?.tools?.length || 0}`,
      `page=${pageState} (${pageDetail}) fault=${bridgeFault ? bridgeFault.msg : '-'} gen=${gen} tok=${tok} editorOpen=${!!editor} req=${!!editorReq} active=${activeCalls.size}`,
      `offline=[${(prompt?.state?.offline || []).map(shortHost).join(',')}] turns=[${describeTurns()}]`,
      `impronta=${prompt?.state?.enabled ? declHash(prompt.state) : '-'} chat=${declSync[prompt?.path] || 'mai'} controllo=${bgDisc.okAt ? new Date(bgDisc.okAt).toTimeString().slice(0, 8) : 'mai'} sending=${sendingBatches}`,
      '--- EVENTI ---',
      ...logLines,
    ].join('\n');
    ta.value = summary;
    ta.readOnly = true;
    const row = el('div', 'amcp-modal-row');
    const cp = el('button', 'amcp-btn amcp-btn-green', 'Copia tutto');
    cp.type = 'button';
    cp.addEventListener('click', () => {
      const ok = copyText(ta.value);
      cp.textContent = ok ? 'Copiato!' : 'Seleziona a mano';
      if (!ok) { ta.focus(); ta.select(); }
    });
    const clr = el('button', 'amcp-btn amcp-btn-warn', 'Svuota');
    clr.type = 'button';
    clr.addEventListener('click', () => { logLines = []; lastStateLog.clear(); flushLog(); ta.value = '(log svuotato)'; });
    const cl = el('button', 'amcp-btn amcp-btn-dark', 'Chiudi');
    cl.type = 'button';
    cl.addEventListener('click', () => box.remove());
    row.append(cp, clr, cl);
    box.append(head, ta, row);
    document.body.append(box);
  }

  function endpointUrl(input) {
    try {
      const u = new URL(input.trim());
      if (!['http:', 'https:'].includes(u.protocol) || u.username || u.password || u.hash) throw 0;
      return u.href;
    } catch {
      throw new Error(`Indirizzo MCP non valido: ${input.trim()}`);
    }
  }

  function parseEndpoints(raw) {
    const out = [], seen = new Set();
    for (const line of String(raw || '').split(/\r?\n/).map(s => s.trim()).filter(Boolean)) {
      const href = endpointUrl(line);
      if (!seen.has(href)) { seen.add(href); out.push(href); }
    }
    return out;
  }

  const configFor = endpoint => ({ endpoint, token: GM_getValue(`mcp-token:${endpoint}`, '') });

  function getHeader(res, name) {
    for (const line of (res.responseHeaders ?? '').split(/\r?\n/)) {
      const i = line.indexOf(':');
      if (i > 0 && line.slice(0, i).toLowerCase() === name) return line.slice(i + 1).trim();
    }
    return '';
  }

  function parseSse(body, expectedId) {
    let data = [];
    const flush = () => {
      if (!data.length) return undefined;
      const payload = data.join('\n').trim();
      data = [];
      if (!payload) return undefined;
      try {
        const ev = JSON.parse(payload);
        if (ev.id === expectedId && (Object.hasOwn(ev, 'result') || Object.hasOwn(ev, 'error'))) return ev;
      } catch {}
      return undefined;
    };
    for (const line of body.split(/\r?\n/)) {
      if (line === '') {
        const hit = flush();
        if (hit) return hit;
      } else if (line.startsWith('data:')) {
        data.push(line.slice(5).replace(/^ /, ''));
      }
    }
    return flush();
  }

  let reqSeq = 0;
  function request(cfg, method, headers, msg, timeoutMs = 25_000) {
    const rid = ++reqSeq;
    const host = shortHost(cfg.endpoint);
    const label = msg?.method || method;
    const t0 = performance.now();
    log('HTTP', `#${rid} -> ${host} ${label} (to=${Math.round(timeoutMs / 1000)}s)`);
    return new Promise((resolve, reject) => {
      let settled = false;
      GM_xmlhttpRequest({
        url: cfg.endpoint, method, anonymous: true, timeout: timeoutMs,
        headers: {
          Accept: 'application/json, text/event-stream',
          ...(msg && { 'Content-Type': 'application/json' }),
          ...(cfg.token && { Authorization: `Bearer ${cfg.token}` }),
          ...headers,
        },
        data: msg && JSON.stringify(msg),
        onload: res => {
          if (settled) return;
          settled = true;
          const ms = Math.round(performance.now() - t0);
          try {
            if (res.finalUrl && new URL(res.finalUrl).href !== cfg.endpoint) throw new Error('MCP endpoint redirected.');
            if (res.status < 200 || res.status >= 300) throw new Error(`HTTP ${res.status} da ${host}`);
            if (msg?.id === undefined) {
              log('HTTP', `#${rid} <- ${host} ${label} ${res.status} ${ms}ms`);
              resolve({ response: res });
              return;
            }
            const type = getHeader(res, 'content-type').split(';')[0].trim().toLowerCase();
            const body = res.responseText ?? res.response ?? '';
            const reply = type === 'text/event-stream' ? parseSse(body, msg.id) : JSON.parse(body);
            if (reply?.jsonrpc !== '2.0' || reply.id !== msg.id) throw new Error(`Risposta JSON-RPC non valida (ct=${type} len=${body.length}).`);
            if (reply.error) {
              const rpcErr = new Error(`MCP ${msg.method} fallito (${reply.error.code}): ${reply.error.message}`);
              rpcErr.rpc = { method: msg.method, code: reply.error.code, message: String(reply.error.message ?? '') };
              throw rpcErr;
            }
            if (!Object.hasOwn(reply, 'result')) throw new Error('Risposta MCP senza result.');
            log('HTTP', `#${rid} <- ${host} ${label} ${res.status} ${type} len=${body.length} ${ms}ms`);
            resolve({ response: res, result: reply.result });
          } catch (e) {
            log('ERR', `HTTP #${rid} ${host} ${label} (${ms}ms): ${errTxt(e)}`, true);
            reject(e);
          }
        },
        onerror: r => {
          if (settled) return;
          settled = true;
          const m = `Errore rete #${rid} su ${host} (st=${r?.status ?? '?'})`;
          log('ERR', m, true);
          reject(new Error(m));
        },
        ontimeout: () => {
          if (settled) return;
          settled = true;
          const m = `Timeout #${rid} (${Math.round(timeoutMs / 1000)}s) su ${host} ${label}`;
          log('ERR', m, true);
          reject(new Error(m));
        },
        onabort: () => {
          if (settled) return;
          settled = true;
          log('ERR', `Abort #${rid} su ${host} ${label}`, true);
          reject(new Error('Richiesta MCP annullata.'));
        },
      });
    });
  }

  let activeParallel = 0;
  const parallelWaiters = [];
  const epQueues = new Map();
  function acquireParallel() {
    if (activeParallel < MAX_PARALLEL) { activeParallel++; return Promise.resolve(); }
    return new Promise(r => parallelWaiters.push(r));
  }
  function releaseParallel() {
    const next = parallelWaiters.shift();
    if (next) next();
    else activeParallel = Math.max(0, activeParallel - 1);
  }

  function runMcpSession(cfg, action, callTimeoutMs = 60_000, parallel = false) {
    const exec = async () => {
      let id = 0;
      const headers = {};
      const rpc = (method, params, to = 25_000) => request(cfg, 'POST', headers, { jsonrpc: '2.0', id: ++id, method, params }, to);
      try {
        const { response, result } = await rpc('initialize', {
          protocolVersion: VERSIONS[0], capabilities: {},
          clientInfo: { name: 'aistudio-mcp-bridge', version: VERSION },
        }, 25_000);
        const sid = getHeader(response, 'mcp-session-id');
        if (sid) headers['Mcp-Session-Id'] = sid;
        if (!VERSIONS.includes(result?.protocolVersion)) throw new Error('Versione protocollo MCP non supportata.');
        headers['MCP-Protocol-Version'] = result.protocolVersion;
        if (!isObj(result.capabilities?.tools)) throw new Error('Endpoint MCP senza strumenti.');
        await request(cfg, 'POST', headers, { jsonrpc: '2.0', method: 'notifications/initialized' }, 15_000);
        return await action(async (m, p) => (await rpc(m, p, callTimeoutMs)).result);
      } finally {
        if (headers['Mcp-Session-Id']) request(cfg, 'DELETE', headers, undefined, 10_000).catch(() => {});
      }
    };

    if (parallel) {
      return (async () => {
        await acquireParallel();
        try { return await exec(); }
        finally { releaseParallel(); }
      })();
    }
    const prev = epQueues.get(cfg.endpoint) || Promise.resolve();
    const next = prev.then(exec, exec);
    epQueues.set(cfg.endpoint, next.catch(() => {}));
    return next;
  }

  async function listTools(rpc) {
    const tools = [], seen = new Set();
    let cursor;
    do {
      const page = await rpc('tools/list', cursor === undefined ? undefined : { cursor });
      if (!Array.isArray(page?.tools)) throw new Error('tools/list non valido.');
      tools.push(...page.tools);
      cursor = page.nextCursor;
      if (cursor === undefined) break;
      if (typeof cursor !== 'string' || seen.has(cursor)) throw new Error('Cursore paginazione non valido.');
      seen.add(cursor);
    } while (true);
    return tools;
  }

  function isReadOnlyTool(tool, args) {
    if (tool.readOnly === true) return true;
    if (tool.readOnly === false) return false;
    const n = tool.remoteName || tool.name;
    if (n === 'registro') return !(isObj(args) && typeof args.leggi === 'string' && args.leggi.trim());
    if (n === 'gemini_subagent') return isObj(args) && (args.stato === true || typeof args.risultato === 'string');
    if (READONLY_TOOL.test(n)) return true;
    if (MUTATING_TOOL.test(n)) return false;
    return false;
  }

  function addStyles() {
    document.getElementById('amcp-styles')?.remove();
    const s = el('style');
    s.id = 'amcp-styles';
    s.textContent = `
      .amcp-cfg{display:grid;grid-template-columns:minmax(0,1fr) auto;align-items:end;gap:8px 14px;margin:4px 0 14px}
      .amcp-cfg label{display:grid;gap:6px;min-width:0}
      .amcp-cfg textarea{box-sizing:border-box;width:100%;min-height:66px;padding:8px 10px;border-radius:8px;resize:vertical;background:transparent;color:inherit;border:1px solid var(--color-v3-outline,#555);font:inherit;font-size:13px;line-height:1.35}
      .amcp-cfg input{box-sizing:border-box;width:100%}
      .amcp-cfg>mat-slide-toggle{align-self:end;margin-bottom:6px}
      .amcp-cfg :is(.amcp-delay,.amcp-tools,.amcp-status){grid-column:1/-1}
      .amcp-delay{display:grid;grid-template-columns:minmax(0,1fr) 5.5rem;align-items:end;gap:10px}
      .amcp-delay input[type="range"]{margin:0;height:30px;accent-color:var(--color-v3-text,currentColor)}
      .amcp-tools{max-block-size:min(240px,34vh);overflow:auto}
      .amcp-tool{display:flex;flex-wrap:wrap;justify-content:space-between;align-items:center;gap:6px 10px;padding:6px 2px;border-top:1px solid var(--color-v3-outline,#444)}
      .amcp-tool>span{overflow-wrap:anywhere}
      .amcp-src{font-size:11px;opacity:.65;margin-left:6px}
      .amcp-modes{display:inline-flex;white-space:nowrap}
      .amcp-modes>button.ms-button-filter-chip{min-width:0;height:auto;min-height:30px;padding:4px 9px;border-radius:0}
      .amcp-modes>button:first-child{border-radius:12px 0 0 12px}
      .amcp-modes>button:last-child{border-radius:0 12px 12px 0}
      .amcp-modes>button+button{margin-left:-1px}
      .amcp-status{margin:0;font-size:13px}
      .amcp-status[data-error]{color:#ff8a80}
      [data-mcp-locked]{opacity:.5}
      [data-mcp-pill-switch]{margin-left:6px;display:inline-flex;align-items:center}
      [data-mcp-sync-dialog]{visibility:hidden}
      [data-mcp-hidden-send] ${SUBMIT_BTN}{display:none!important}
      button[${ACTION_ATTR}].ms-button-primary{flex:none;white-space:nowrap}
      .amcp-err{font-size:12px;color:#ff8a80;margin:6px 0 0;white-space:pre-wrap}
      .amcp-err-alt{display:block;margin:8px 0 2px;padding:5px 12px;border-radius:999px;border:1px solid #ef5350;background:transparent;color:#ff8a80;font-size:12px;font-weight:500;cursor:pointer}
      .amcp-imgs{display:flex;flex-wrap:wrap;gap:8px;margin-top:8px}
      .amcp-imgs img{max-width:100%;max-height:220px;border-radius:8px;border:1px solid rgba(255,255,255,.2);background:#000;object-fit:contain;cursor:pointer}
      .amcp-card-badge{display:inline-flex;align-items:center;gap:5px;padding:2px 9px;border-radius:999px;font-size:11px;font-weight:500;line-height:1.4;border:1px solid rgba(255,255,255,.16);background:rgba(255,255,255,.07);color:inherit;margin-right:4px;white-space:nowrap;max-width:165px;overflow:hidden;text-overflow:ellipsis}
      .amcp-card-badge[data-kind="act"]{background:#1a73e8;border-color:#4285f4;color:#fff;cursor:pointer}
      .amcp-card-badge[data-kind="err"]{background:rgba(244,67,54,.22);border-color:#ef5350;color:#ff8a80;cursor:pointer}
      .amcp-card-badge[data-kind="ok"]{background:rgba(76,175,80,.16);border-color:rgba(129,199,132,.4);color:#a5d6a7}
      .amcp-card-badge[data-kind="run"]{background:rgba(255,193,7,.16);border-color:rgba(255,213,79,.4);color:#ffe082}
      #amcp-top-btn{position:relative;display:inline-flex;align-items:center;justify-content:center;gap:4px;height:30px;padding:0 8px;border-radius:999px;border:1px solid rgba(255,255,255,.16);background:rgba(255,255,255,.06);color:inherit;font-size:11px;font-weight:600;cursor:pointer;flex:none;margin-right:2px}
      #amcp-top-btn .amcp-dot{width:7px;height:7px;border-radius:50%;background:#888}
      #amcp-top-btn[data-st="ok"] .amcp-dot{background:#66bb6a}
      #amcp-top-btn[data-st="warn"] .amcp-dot{background:#ffa726}
      #amcp-top-btn[data-st="err"] .amcp-dot{background:#ef5350}
      .amcp-modal{position:fixed;inset:10px;z-index:999999;background:#16171a;color:#eef1f4;padding:14px;border:1px solid #3c4043;border-radius:14px;display:flex;flex-direction:column;gap:10px;max-width:560px;margin:auto;max-height:92vh;overflow:auto;box-shadow:0 12px 40px rgba(0,0,0,.6)}
      .amcp-modal-head{display:flex;justify-content:space-between;align-items:center;font-size:14px;font-weight:600;gap:8px}
      .amcp-log-ta{flex:1;min-height:240px;background:#101113;color:#b9f6ca;font-family:monospace;font-size:11px;padding:8px;border:1px solid #333;border-radius:8px}
      .amcp-modal-row{display:flex;flex-wrap:wrap;gap:8px}
      .amcp-btn{padding:9px 12px;border:0;border-radius:9px;font-size:13px;font-weight:500;cursor:pointer;color:#fff;background:#2d3138;flex:1 1 auto;text-align:center;text-decoration:none}
      .amcp-btn-green{background:#2e7d32}
      .amcp-btn-blue{background:#1565c0}
      .amcp-btn-warn{background:#6d4c41}
      .amcp-btn-dark{background:#3c4043}
      .amcp-qbox{display:flex;flex-direction:column;gap:8px;padding:10px;border-radius:10px;background:rgba(255,255,255,.04);border:1px solid rgba(255,255,255,.08)}
      .amcp-qrow{display:flex;justify-content:space-between;align-items:center;gap:10px;font-size:13px}
      .amcp-chat-imgs{display:flex;flex-direction:column;gap:8px;margin-top:8px}
      .amcp-chat-img-wrap{display:inline-flex;flex-direction:column;gap:4px;max-width:100%}
      .amcp-chat-img-wrap img{max-width:100%;max-height:380px;width:auto;height:auto;border-radius:10px;border:1px solid rgba(255,255,255,.15);background:#0d0e10;object-fit:contain;cursor:zoom-in;align-self:flex-start}
      .amcp-chat-img-cap{font-size:11px;opacity:.7;display:flex;gap:10px;align-items:center}
      .amcp-chat-img-cap a{color:#8ab4f8;text-decoration:none}
      #amcp-lightbox{position:fixed;inset:0;z-index:1000000;background:rgba(0,0,0,.92);display:flex;flex-direction:column;align-items:center;justify-content:center;padding:14px;gap:12px}
      #amcp-lightbox img{max-width:100%;max-height:82vh;object-fit:contain;border-radius:8px}
      .amcp-toast{position:fixed;left:10px;right:10px;bottom:84px;z-index:1000001;max-width:560px;margin:0 auto;padding:10px 14px;border-radius:12px;font-size:13px;line-height:1.4;color:#fff;background:#5d4037;border:1px solid #ffa726;box-shadow:0 8px 28px rgba(0,0,0,.5);cursor:pointer}
      .amcp-toast[data-kind="err"]{background:#7f1d1d;border-color:#ef5350}
    `;
    document.head.append(s);
  }

  let switchTpl;
  const rememberSwitch = () => { if (!switchTpl) switchTpl = document.querySelector(NATIVE_SW)?.closest('mat-slide-toggle'); };

  function makeSwitch(label, onClick) {
    const toggle = switchTpl?.cloneNode(true) ?? el('mat-slide-toggle', 'mat-mdc-slide-toggle mat-accent');
    if (!switchTpl) {
      const b = el('button', 'mdc-switch');
      b.append(el('div', 'mat-mdc-slide-toggle-touch-target'), el('span', 'mdc-switch__track'));
      const f = el('div', 'mdc-form-field mat-internal-form-field');
      f.append(b);
      toggle.append(f);
    }
    toggle.removeAttribute('id');
    toggle.removeAttribute('jslog');
    toggle.querySelector('label')?.remove();
    const button = toggle.querySelector('button');
    button.removeAttribute('id');
    button.removeAttribute('aria-describedby');
    button.type = 'button';
    button.setAttribute('role', 'switch');
    button.setAttribute('aria-label', label);
    button.addEventListener('click', onClick);
    return { toggle, button };
  }

  function paintSwitch({ toggle, button }, checked, disabled) {
    toggle.classList.toggle('mat-mdc-slide-toggle-checked', checked);
    toggle.classList.toggle('mat-mdc-slide-toggle-disabled', disabled);
    button.classList.toggle('mdc-switch--selected', checked);
    button.classList.toggle('mdc-switch--checked', checked);
    button.classList.toggle('mdc-switch--unselected', !checked);
    button.classList.toggle('mdc-switch--disabled', disabled);
    button.setAttribute('aria-checked', String(checked));
    button.disabled = disabled;
    button.tabIndex = disabled ? -1 : 0;
  }

  let prompt, editor, pill, editorReq, sysAppliedPath = '';
  const callStates = new WeakMap();
  const callForms = new WeakMap();
  const callBatches = new WeakMap();
  let activeCalls = new Set();

  const emptyCfg = (endpoints = []) => ({ endpoints, enabled: false, tools: [], toolModes: {}, delaySeconds: 0, offline: [] });
  const loadCfg = () => {
    try {
      const saved = GM_getValue(CFG_KEY, null);
      if (saved) {
        const c = { delaySeconds: 0, offline: [], toolModes: {}, ...clone(saved) };
        for (const t of c.tools || []) if (t.name && t.mode) c.toolModes[t.name] = t.mode;
        return c;
      }
    } catch (e) { log('ERR', `loadCfg: ${errTxt(e)}`, true); }
    const fresh = emptyCfg([]);
    GM_setValue(CFG_KEY, fresh);
    return fresh;
  };

  // Impronta delle dichiarazioni che il modello vede (stessa forma scritta in AI Studio).
  const canon = v => {
    if (Array.isArray(v)) return `[${v.map(canon).join(',')}]`;
    if (isObj(v)) return `{${Object.keys(v).sort().map(k => `${JSON.stringify(k)}:${canon(v[k])}`).join(',')}}`;
    return JSON.stringify(v) ?? 'null';
  };
  const hashStr = str => {
    let h = 0x811c9dc5;
    for (let i = 0; i < str.length; i++) { h ^= str.charCodeAt(i); h = Math.imul(h, 0x01000193); }
    return (h >>> 0).toString(16).padStart(8, '0');
  };
  const declHash = state => hashStr(canon(state?.enabled ? listedFunctions(state) : []));
  const toolsSig = state => canon((state?.tools || []).map(({ mode, ...t }) => t));
  const sameDecls = (text, wanted) => { try { return canon(JSON.parse(text || '[]')) === canon(wanted); } catch { return false; } };

  // Per ogni chat: impronta dell'elenco strumenti scritto l'ultima volta dallo script.
  let declSync = (() => {
    try { const v = GM_getValue(DECLSYNC_KEY, {}); return isObj(v) ? clone(v) : {}; } catch { return {}; }
  })();
  function saveDeclSync() {
    const keys = Object.keys(declSync);
    for (const k of keys.slice(0, Math.max(0, keys.length - 300))) delete declSync[k];
    try { GM_setValue(DECLSYNC_KEY, declSync); } catch {}
  }
  function markDeclSynced(path, state) {
    if (!path || !state?.enabled) return;
    const h = declHash(state);
    delete declSync[path];
    declSync[path] = h;
    saveDeclSync();
    log('SYNC', `chat ${path.slice(-12)} allineata (impronta ${h}, ${listedFunctions(state).length} strumenti)`);
  }
  const chatInSync = () => Boolean(prompt?.state?.enabled) && declSync[prompt.path] === declHash(prompt.state);

  function refreshPrompt() {
    const path = location.pathname;
    if (prompt?.path === path) return;
    const prevPath = prompt?.path || '';
    const fromNew = prevPath === '/prompts/new_chat' && path.startsWith('/prompts/') && path !== '/prompts/new_chat';
    const state = loadCfg();
    const sync = fromNew ? null : (state.enabled && path === '/prompts/new_chat' ? 'restore' : null);
    if (fromNew && declSync[prevPath]) { declSync[path] = declSync[prevPath]; delete declSync[prevPath]; saveDeclSync(); }
    else if (path === '/prompts/new_chat' && declSync[path]) { delete declSync[path]; saveDeclSync(); }
    prompt = { path, state, sync, autoSyncTried: '' };
    if (state.enabled) queueMicrotask(() => void backgroundDiscover(prevPath ? 'chat aperta' : 'apertura pagina'));
    log('NAV', `${prevPath || '(start)'} -> ${path} | fromNew=${fromNew} sync=${sync || 'none'} enabled=${state.enabled} tools=${state.tools.length}`);
  }

  function persistState(cleanState) {
    const clean = clone(cleanState);
    GM_setValue(CFG_KEY, clean);
    prompt.state = clean;
    log('CFG', `saved enabled=${clean.enabled} eps=${clean.endpoints.map(shortHost).join(',')} tools=${clean.tools.length} delay=${clean.delaySeconds}s`);
  }

  function saveCfg(view) {
    const { configuration } = view;
    if (JSON.stringify(configuration) === JSON.stringify(prompt.state)) return;
    persistState(configuration);
  }

  function studioParams(schema) {
    if (!isObj(schema) || !TYPES.has(schema.type)) return null;
    const p = { type: schema.type };
    for (const [k, v] of Object.entries(schema)) {
      if (k === 'type' || k === 'const' || ANNOT.has(k)) continue;
      if (k === 'additionalProperties' && typeof v === 'boolean') continue;
      if (k === 'properties' && isObj(v)) {
        const entries = Object.entries(v).map(([n, c]) => [n, studioParams(c)]);
        if (entries.some(([, c]) => c === null)) return null;
        p.properties = Object.fromEntries(entries);
      } else if (k === 'items' || k === 'not') {
        const c = studioParams(v);
        if (!c) return null;
        p[k] = c;
      } else if (COMBINATORS.has(k) && Array.isArray(v)) {
        const cs = v.map(studioParams);
        if (cs.includes(null)) return null;
        p[k] = cs;
      } else if (STR_LISTS.has(k) && Array.isArray(v) && v.every(i => typeof i === 'string')) {
        if (k !== 'required' || v.length) p[k] = v;
      } else if (k === 'example' || (Object.hasOwn(FIELDS, k) && typeof v === FIELDS[k])) {
        p[k] = v;
      } else return null;
    }
    if (schema.type === 'array' && !p.items) return null;
    if (p.required?.some(n => !Object.hasOwn(p.properties ?? {}, n))) return null;
    if (Object.hasOwn(schema, 'const')) {
      if (schema.type !== 'string' || typeof schema.const !== 'string') return null;
      if (p.enum && !p.enum.includes(schema.const)) return null;
      p.enum = [schema.const];
    }
    return p;
  }

  function listedFunctions(state) {
    if (!state.enabled) return [];
    return state.tools.filter(t => t.mode !== 'Delist').map(({ mode, parameters, endpoint, readOnly, remoteName, ...decl }) => ({
      ...decl,
      parameters: studioParams(parameters) ?? {
        type: 'object',
        properties: {
          arguments_json: {
            type: 'string',
            description: `Encode the complete argument object as JSON following this MCP schema:\n${JSON.stringify(parameters)}`,
          },
        },
        required: ['arguments_json'],
      },
    }));
  }

  function mcpArgs(tool, args) {
    if (!isObj(args)) throw new Error('Argomenti non validi.');
    if (studioParams(tool.parameters)) return args;
    if (typeof args.arguments_json !== 'string') throw new Error('Atteso arguments_json.');
    const dec = JSON.parse(args.arguments_json);
    if (!isObj(dec)) throw new Error('arguments_json deve essere un oggetto JSON.');
    return dec;
  }

  async function discover(endpoints, state) {
    if (!endpoints.length) throw new Error('Inserisci almeno un indirizzo MCP.');
    const t0 = performance.now();
    const prev = { ...(state.toolModes || {}) };
    for (const t of state.tools || []) if (t.name && t.mode) prev[t.name] = t.mode;

    const collected = [], offline = [];
    const results = await Promise.allSettled(endpoints.map(async ep => ({
      ep, tools: await runMcpSession(configFor(ep), listTools, 25_000, true),
    })));
    for (let i = 0; i < endpoints.length; i++) {
      const ep = endpoints[i];
      const r = results[i];
      const epSeen = new Set();
      if (r.status === 'rejected') {
        offline.push(ep);
        // Server momentaneamente irraggiungibile: tengo i suoi strumenti già noti, così l'elenco non cambia per un problema di rete.
        const cached = (state.tools || []).filter(t => t.endpoint === ep && typeof t.name === 'string');
        let kept = 0;
        for (const t of cached) {
          const rawName = (typeof t.remoteName === 'string' && FN_NAME.test(t.remoteName)) ? t.remoteName : t.name;
          if (!FN_NAME.test(rawName) || epSeen.has(rawName)) continue;
          epSeen.add(rawName);
          collected.push({ ep, rawName, cached: t });
          kept++;
        }
        log('WARN', `discover offline ${shortHost(ep)}: ${errTxt(r.reason)} (tengo ${kept} strumenti già noti)`, true);
        continue;
      }
      log('DISC', `${shortHost(ep)} -> ${r.value.tools.length} tools`);
      for (const t of r.value.tools) {
        if (typeof t?.name !== 'string' || !FN_NAME.test(t.name) || !isObj(t.inputSchema) || epSeen.has(t.name)) continue;
        epSeen.add(t.name);
        collected.push({ ep, rawName: t.name, raw: t });
      }
    }

    const rawCounts = new Map();
    for (const item of collected) rawCounts.set(item.rawName, (rawCounts.get(item.rawName) || 0) + 1);

    // Prima riserva i nomi univoci (senza collisione) così nessun prefisso può scontrarsi con un nome base esistente.
    const used = new Set();
    for (const item of collected) {
      if (rawCounts.get(item.rawName) === 1) used.add(item.rawName);
    }

    const decls = [];
    const renamed = new Map();
    for (const item of collected) {
      const collides = rawCounts.get(item.rawName) > 1;
      const name = collides ? prefixedToolName(item.ep, item.rawName, used) : item.rawName;
      used.add(name);
      if (collides) {
        if (!renamed.has(item.rawName)) renamed.set(item.rawName, []);
        renamed.get(item.rawName).push(name);
      }
      if (item.cached) {
        const mode = prev[name] ?? item.cached.mode ?? 'Allow';
        prev[name] = mode;
        const nextTool = { ...clone(item.cached), name, mode };
        if (name !== item.rawName) nextTool.remoteName = item.rawName;
        else delete nextTool.remoteName;
        decls.push(nextTool);
      } else {
        const t = item.raw;
        const mode = prev[name] ?? 'Allow';
        prev[name] = mode;
        decls.push({
          name,
          ...(name !== item.rawName ? { remoteName: item.rawName } : {}),
          description: typeof t.description === 'string' && t.description ? t.description : item.rawName,
          parameters: t.inputSchema,
          endpoint: item.ep,
          mode,
          ...(typeof t.annotations?.readOnlyHint === 'boolean' ? { readOnly: t.annotations.readOnlyHint } : {}),
        });
      }
    }
    if (!decls.length) throw new Error(offline.length ? `Server non raggiungibili: ${offline.map(shortHost).join(', ')}` : 'Nessuno strumento MCP trovato.');
    if (renamed.size) {
      const summary = [...renamed.entries()].map(([k, vs]) => `${k} -> ${vs.join(', ')}`).join('; ');
      log('DISC', `collisioni nomi risolte: ${summary}`, true);
    }
    log('DISC', `totale ${decls.length} tools (${offline.length} offline) in ${Math.round(performance.now() - t0)}ms`);
    return { decls, offline, toolModes: prev };
  }

  function findSaveBtn(dlg) {
    return dlg.querySelector(SAVE_BTN) || [...dlg.querySelectorAll('button')].find(b => /^(Save|Salva)$/i.test(b.textContent.trim())) || null;
  }

  function closeDialog(dlg) {
    dlg?.querySelector(CLOSE_SEL)?.click();
  }

  function nativeDialog() {
    const dlgs = [...document.querySelectorAll('mat-dialog-container')];
    for (let i = dlgs.length - 1; i >= 0; i--) {
      const d = dlgs[i];
      if (findSaveBtn(d) && (d.querySelector('ms-tab-group') || d.textContent.includes('Function declarations'))) return d;
    }
    return null;
  }

  function waitFor(container, find, ms = 2_000) {
    const c = find();
    if (c) return Promise.resolve(c);
    return new Promise(resolve => {
      const obs = new MutationObserver(() => { const x = find(); if (x) done(x); });
      const t = setTimeout(() => done(null), ms);
      function done(x) { obs.disconnect(); clearTimeout(t); resolve(x); }
      obs.observe(container, { childList: true, subtree: true, attributes: true });
    });
  }

  async function declInput(view) {
    const { tabs, dialog } = view;
    const codeTab = await waitFor(dialog, () => [...dialog.querySelectorAll('button[role="tab"]')].find(t => t.textContent.trim() === 'Code Editor'));
    if (!codeTab) throw new Error('Code Editor non trovato.');
    if (codeTab.getAttribute('aria-selected') !== 'true') codeTab.click();
    const ta = await waitFor(dialog, () => codeTab.getAttribute('aria-selected') === 'true'
      && (tabs.querySelector('ms-text-editor textarea') || [...dialog.querySelectorAll('textarea')].find(x => !x.closest('.amcp-cfg'))));
    if (!ta || !dialog.isConnected) throw new Error('Textarea dichiarazioni non trovata.');
    return ta;
  }

  const setDefs = (ta, decls) => { ta.value = JSON.stringify(decls, null, 2); ta.dispatchEvent(new Event('input', { bubbles: true })); };
  const writeDefs = async (view, decls) => setDefs(await declInput(view), decls);

  function setMsg(view, txt, isErr = true) {
    view.error.textContent = txt;
    view.error.hidden = !txt;
    view.error.toggleAttribute('data-error', isErr);
  }

  function paintEditor(view) {
    const { enabled } = view.state;
    paintSwitch(view.control, enabled, view.busy);
    view.url.disabled = enabled || view.busy;
    view.delayRange.disabled = view.delay.disabled = view.busy;
    view.tabs.inert = enabled || view.busy;
    view.tabs.toggleAttribute('data-mcp-locked', enabled || view.busy);
    if (view.reset) view.reset.disabled = enabled || view.busy;
    view.save.disabled = view.busy;
    view.tools.hidden = !enabled;
    view.tools.inert = view.busy;
    if (view.owner === prompt) paintPill();
  }

  async function updateEditor(view, fn) {
    if (view.busy) return null;
    view.busy = true;
    paintEditor(view);
    try { return await fn(); }
    catch (e) { log('ERR', `editor: ${errTxt(e)}`, true); setMsg(view, errTxt(e)); return null; }
    finally { view.busy = false; paintEditor(view); }
  }

  function drawPolicies(view) {
    view.tools.replaceChildren();
    for (const tool of view.state.tools) {
      const row = el('div', 'amcp-tool');
      const label = el('span', '', tool.name);
      label.title = tool.description;
      if (view.state.endpoints.length > 1) label.append(el('span', 'amcp-src', shortHost(tool.endpoint)));
      const grp = el('div', 'amcp-modes');
      const btns = MODES.map(mode => {
        const b = el('button', 'ms-button-filter-chip', mode);
        b.type = 'button';
        b.setAttribute('ms-button', '');
        b.addEventListener('click', async () => {
          const prev = tool.mode;
          if (prev === mode || view.busy) return;
          tool.mode = mode;
          if (view.state.toolModes) view.state.toolModes[tool.name] = mode;
          if (prev === 'Delist' || mode === 'Delist') {
            const ok = await updateEditor(view, async () => { await writeDefs(view, listedFunctions(view.state)); return true; });
            if (!ok) {
              tool.mode = prev;
              if (view.state.toolModes) view.state.toolModes[tool.name] = prev;
              return;
            }
          }
          setMsg(view, '');
          paintGrp();
        });
        return b;
      });
      function paintGrp() {
        btns.forEach((b, i) => {
          const sel = MODES[i] === tool.mode;
          b.setAttribute('aria-checked', String(sel));
          b.classList.toggle('ms-button-active', sel);
        });
      }
      paintGrp();
      grp.append(...btns);
      row.append(label, grp);
      view.tools.append(row);
    }
  }

  async function toggleEnabled(view) {
    if (view.busy) return false;
    setMsg(view, '');
    const prev = view.state;
    const enable = !prev.enabled;
    let endpoints = prev.endpoints;
    try { if (enable) endpoints = parseEndpoints(view.url.value); }
    catch (e) { setMsg(view, errTxt(e)); view.url.focus(); return false; }
    if (enable) setMsg(view, `Connessione a ${endpoints.length} server MCP…`, false);
    return updateEditor(view, async () => {
      const disc = enable ? await discover(endpoints, prev) : { decls: prev.tools, offline: [], toolModes: prev.toolModes };
      if (!view.dialog.isConnected || view.owner !== prompt) return false;
      const next = { ...prev, endpoints, enabled: enable, tools: disc.decls, offline: disc.offline, toolModes: disc.toolModes };
      await writeDefs(view, listedFunctions(next));
      view.state = next;
      view.url.value = endpoints.join('\n');
      if (enable) drawPolicies(view);
      const offMsg = disc.offline.length ? ` (offline: ${disc.offline.map(shortHost).join(', ')})` : '';
      setMsg(view, enable ? `Caricati ${disc.decls.length} strumenti${offMsg}.` : '', false);
      return true;
    });
  }

  function stageCfg(view, ev) {
    view.configuration = null;
    if (view.syncing || view.busy || view.save.getAttribute('aria-disabled') === 'true') return;
    try {
      const endpoints = parseEndpoints(view.url.value);
      const delaySeconds = view.delay.valueAsNumber;
      if (!Number.isFinite(delaySeconds) || delaySeconds < 0) throw new Error('Ritardo non valido.');
      const same = endpoints.join('\n') === view.state.endpoints.join('\n');
      const base = same ? view.state : emptyCfg(endpoints);
      view.configuration = { ...base, delaySeconds };
    } catch (e) {
      ev.preventDefault();
      ev.stopImmediatePropagation();
      setMsg(view, errTxt(e));
    }
  }

  function setupEditor(dialog) {
    const tabs = dialog.querySelector('ms-tab-group') || dialog.querySelector('[role="tablist"]')?.parentElement;
    const save = findSaveBtn(dialog);
    if (!tabs || !save) { log('UI', `setupEditor skip tabs=${!!tabs} save=${!!save}`); return null; }
    dialog.querySelector('.amcp-cfg')?.remove();
    const panel = el('div', 'amcp-cfg');
    const label = el('label', null, 'MCP endpoints (uno per riga)');
    const url = el('textarea');
    url.placeholder = 'https://navigatore.vercel.app/mcp/...\nhttps://memoria-2-bridge.vercel.app/mcp/...';
    url.spellcheck = false;
    const control = makeSwitch('MCP tools', e => { if (e.isTrusted) void toggleEnabled(view); });
    const delayRange = el('input');
    Object.assign(delayRange, { type: 'range', min: '0', max: '15', step: '1' });
    const delay = el('input');
    Object.assign(delay, { type: 'number', min: '0', step: 'any' });
    delay.setAttribute('ms-input', '');
    const rl = el('label', null, 'Function call delay'); rl.append(delayRange);
    const dl = el('label', null, 'Seconds'); dl.append(delay);
    const delayBox = el('div', 'amcp-delay'); delayBox.append(rl, dl);
    const tools = el('div', 'amcp-tools');
    const error = el('p', 'amcp-status'); error.hidden = true;
    const view = {
      dialog, panel, url, control, delayRange, delay, tools, error, owner: prompt,
      state: clone(prompt.state), busy: false, configuration: null, tabs, save,
      reset: dialog.querySelector('[aria-label="Reset the function declarations"]') || [...dialog.querySelectorAll('button')].find(b => b.textContent.trim() === 'Reset'),
    };
    url.value = view.state.endpoints.join('\n');
    delayRange.value = delay.value = String(view.state.delaySeconds);
    delayRange.addEventListener('input', () => { delay.value = delayRange.value; setMsg(view, ''); });
    delay.addEventListener('input', () => { if (Number.isFinite(delay.valueAsNumber)) delayRange.value = delay.value; setMsg(view, ''); });
    url.addEventListener('input', () => setMsg(view, ''));
    label.append(url);
    panel.append(label, control.toggle, delayBox, error, tools);
    tabs.before(panel);
    save.addEventListener('click', e => stageCfg(view, e), { capture: true });
    dialog.querySelector(CLOSE_SEL)?.addEventListener('click', () => { view.configuration = null; }, { capture: true });
    if (view.state.enabled) {
      drawPolicies(view);
      if (!editorReq) {
        void updateEditor(view, async () => {
          const ta = await declInput(view);
          const wanted = listedFunctions(view.state);
          if (!sameDecls(ta.value, wanted)) {
            setDefs(ta, wanted);
            setMsg(view, `Pronti ${wanted.length} strumenti MCP — tocca Save.`, false);
            log('UI', `auto-filled ${wanted.length} MCP tools in manual Edit`);
          }
          return true;
        });
      }
    }
    paintEditor(view);
    log('UI', `setupEditor ok enabled=${view.state.enabled} tools=${view.state.tools.length}`);
    return view;
  }

  function restoreSettingsPanel(req) {
    if (req.expandedTools?.isConnected) req.expandedTools.click();
    if (req.openedSettings) {
      const closeBtn = document.querySelector('[aria-label="Close run settings panel"]')
        || [...document.querySelectorAll('ms-run-settings button')].find(b => b.textContent.trim() === 'close');
      closeBtn?.click();
    }
  }

  async function applyEditorReq(view) {
    const req = editorReq;
    editorReq = null;
    if (!req || req.owner !== view.owner) return;
    restoreSettingsPanel(req);
    if (!req.restore && !view.state.enabled && !view.state.endpoints.length) { requestAnimationFrame(() => view.url.focus()); return; }
    if (req.manualOnly) return;
    view.dialog.setAttribute('data-mcp-sync-dialog', '');
    view.syncing = req.restore;
    let changed = false;
    if (req.restore) {
      changed = await updateEditor(view, async () => {
        if (req.rediscover && view.state.enabled && view.state.endpoints.length) {
          const disc = await discover(view.state.endpoints, view.state);
          view.state = { ...view.state, tools: disc.decls, offline: disc.offline, toolModes: disc.toolModes };
          if (view.owner === prompt) persistState(view.state);
        }
        const field = await declInput(view);
        if (view.owner !== prompt) return null;
        const wanted = view.state.enabled ? listedFunctions(view.state) : [];
        if (sameDecls(field.value, wanted)) return 'same';
        setDefs(field, wanted);
        log('SYNC', `restore (${req.auto || 'manuale'}) wrote ${wanted.length} tools`);
        return true;
      });
    } else {
      changed = await toggleEnabled(view);
    }
    if (changed === 'same') {
      log('SYNC', `restore (${req.auto || 'manuale'}): elenco già aggiornato`);
      markDeclSynced(view.owner.path, view.state);
      closeDialog(view.dialog);
      return;
    }
    if (view.owner !== prompt || (req.restore && changed === false) || (req.auto && !changed)) { closeDialog(view.dialog); return; }
    await nextFrame();
    if (changed && view.owner === prompt && view.dialog.isConnected && view.save.getAttribute('aria-disabled') !== 'true') {
      view.save.click();
      await nextFrame();
      const err = view.dialog.querySelector(STUDIO_ERR)?.textContent.trim();
      if (!err) {
        log('SYNC', 'auto-restore Save ok');
        if (req.restore) markDeclSynced(view.owner.path, view.state);
        return;
      }
      log('ERR', `auto-restore Save err: ${err}`, true);
    }
    if (req.auto) { log('SYNC', `restore (${req.auto}) non salvato -> chiudo`); closeDialog(view.dialog); return; }
    view.syncing = false;
    view.dialog.removeAttribute('data-mcp-sync-dialog');
  }

  function findSettingsToggle() {
    return document.querySelector('[aria-label="Toggle run settings panel"], button[aria-label*="run settings" i]')
      || [...document.querySelectorAll('button')].find(b => b.textContent.trim() === 'tune')
      || null;
  }

  async function openNativeEditor(req) {
    req.opening = true;
    for (let i = 0; i < 3; i++) {
      await nextFrame();
      if (editorReq !== req || req.owner !== prompt) return;
      const edit = document.querySelector(EDIT_BTN);
      if (edit?.getAttribute('aria-disabled') !== 'false') { req.opening = false; return; }
      edit.click();
      if (await waitFor(document.body, nativeDialog, 2_000)) return;
    }
    if (editorReq === req) { log('SYNC', 'openNativeEditor timeout'); editorReq = null; paintPill(); }
  }

  function openRequestedEditor() {
    const req = editorReq;
    if (!req || req.opening) return;
    if (Date.now() - req.startedAt > 15_000) {
      log('SYNC', 'editorReq timeout (15s) -> cancel');
      restoreSettingsPanel(req);
      editorReq = null;
      paintPill();
      return;
    }
    const edit = document.querySelector(EDIT_BTN);
    if (edit?.getAttribute('aria-disabled') === 'false') { void openNativeEditor(req); return; }
    const settings = document.querySelector('ms-run-settings');
    if (!settings && !req.openedSettings) {
      const t = findSettingsToggle();
      if (t) {
        log('SYNC', `click settings toggle (${t.getAttribute('aria-label') || t.textContent.trim()})`);
        req.openedSettings = true;
        t.click();
      }
      return;
    }
    const exp = settings?.querySelector('[aria-label="Expand or collapse tools"]');
    if (!edit && exp && !req.expandedTools) { req.expandedTools = exp; exp.click(); return; }
    const nat = req.owner.state.enabled && settings?.querySelector(NATIVE_SW);
    if (nat?.getAttribute('aria-checked') === 'false') {
      if (nat.disabled || nat.getAttribute('aria-disabled') === 'true') {
        log('SYNC', 'native Function calling disabled on this model');
        editorReq = null;
        restoreSettingsPanel(req);
      } else {
        log('SYNC', 'enabling native Function calling');
        nat.click();
      }
    }
  }

  function paintPill() {
    if (pill) {
      const view = editor?.owner === prompt && editor.dialog.isConnected ? editor : null;
      paintSwitch(pill.control, (view?.state ?? prompt.state).enabled, Boolean(editorReq || view?.busy));
    }
    paintTopButton();
  }

  function refreshPill() {
    const rm = document.querySelector(NATIVE_PILL);
    if (pill?.rm !== rm) {
      pill?.control.toggle.remove();
      pill = null;
      if (rm) {
        const control = makeSwitch('MCP function calling', e => {
          if (!e.isTrusted || editorReq || nativeDialog()) return;
          editorReq = { owner: prompt, startedAt: Date.now() };
          openRequestedEditor();
          paintPill();
        });
        control.toggle.setAttribute('data-mcp-pill-switch', '');
        rm.before(control.toggle);
        pill = { rm, control };
      }
    }
    paintPill();
  }

  function paintTopButton() {
    const btn = document.getElementById('amcp-top-btn');
    if (!btn) return;
    const enabled = !!prompt?.state?.enabled;
    const offline = prompt?.state?.offline?.length || 0;
    let st = 'off';
    if (pageState === 'failed' || bridgeFault) st = 'err';
    else if (enabled && (offline || pageState === 'off')) st = 'warn';
    else if (enabled) st = 'ok';
    btn.setAttribute('data-st', st);
    const cnt = prompt?.state?.tools?.length || 0;
    btn.title = `MCP Bridge v${VERSION} · ${enabled ? cnt + ' strumenti' : 'spento'} · bridge=${pageState}${bridgeFault ? ' · GUASTO: ' + bridgeFault.msg : ''}`;
  }

  function refreshTopButton() {
    const right = document.querySelector('.toolbar-right');
    if (!right) return;
    let btn = document.getElementById('amcp-top-btn');
    if (!btn || btn.parentElement !== right) {
      btn?.remove();
      btn = el('button');
      btn.id = 'amcp-top-btn';
      btn.type = 'button';
      btn.append(el('span', 'amcp-dot'), el('span', '', 'MCP'));
      btn.addEventListener('click', openQuickPanel);
      right.prepend(btn);
    }
    paintTopButton();
  }

  async function applySysInstructions(text, silent = false) {
    if (!text?.trim()) return false;
    let openedSettings = false;
    if (!document.querySelector('ms-run-settings')) {
      const t = findSettingsToggle();
      if (t) { openedSettings = true; t.click(); }
    }
    const btn = await waitFor(document.body, () => [...document.querySelectorAll('button')].find(b => b.textContent.trim().startsWith('System instructions')), 2_500);
    if (!btn) { if (openedSettings) restoreSettingsPanel({ openedSettings }); return false; }
    btn.click();
    const ta = await waitFor(document.body, () => document.querySelector('textarea[aria-label="System instructions"]'), 2_500);
    if (!ta) { if (openedSettings) restoreSettingsPanel({ openedSettings }); return false; }
    if (!silent || !ta.value.trim()) {
      ta.value = text;
      ta.dispatchEvent(new Event('input', { bubbles: true }));
      await new Promise(r => setTimeout(r, 250));
    }
    closeDialog(ta.closest('mat-dialog-container'));
    if (openedSettings) restoreSettingsPanel({ openedSettings });
    log('SYS', `applied preset (${text.length}c)`);
    return true;
  }

  async function readCurrentSysInstructions() {
    let openedSettings = false;
    if (!document.querySelector('ms-run-settings')) {
      const t = findSettingsToggle();
      if (t) { openedSettings = true; t.click(); }
    }
    const btn = await waitFor(document.body, () => [...document.querySelectorAll('button')].find(b => b.textContent.trim().startsWith('System instructions')), 2_500);
    if (!btn) return null;
    btn.click();
    const ta = await waitFor(document.body, () => document.querySelector('textarea[aria-label="System instructions"]'), 2_500);
    const val = ta?.value ?? null;
    closeDialog(ta?.closest('mat-dialog-container'));
    if (openedSettings) restoreSettingsPanel({ openedSettings });
    return val;
  }

  function openQuickPanel() {
    document.getElementById('amcp-quick-overlay')?.remove();
    const box = el('div', 'amcp-modal');
    box.id = 'amcp-quick-overlay';
    const closeBtn = el('button', 'amcp-btn amcp-btn-dark', 'Chiudi');
    closeBtn.type = 'button';
    closeBtn.style.flex = '0 0 auto';
    closeBtn.addEventListener('click', () => box.remove());
    const head = el('div', 'amcp-modal-head');
    head.append(el('span', '', `MCP Bridge v${VERSION}`), closeBtn);

    const st = prompt?.state || emptyCfg([]);
    const offline = st.offline?.length ? ` · Offline: ${st.offline.map(shortHost).join(', ')}` : '';
    const bridgeTxt = bridgeFault
      ? `Ponte: GUASTO alle ${new Date(bridgeFault.at).toTimeString().slice(0, 5)} — ${bridgeFault.msg} (AI Studio ha usato il formato originale)`
      : pageState === 'ready' ? 'Parallele e immagini: OK' : `Bridge: ${pageState} (${pageDetail})`;
    const statusBox = el('div', 'amcp-qbox');
    const hhmm = t => (t ? new Date(t).toTimeString().slice(0, 5) : 'mai');
    statusBox.append(
      el('div', 'amcp-qrow', `Stato: ${st.enabled ? `Attivo (${st.tools.length} strumenti)` : 'Spento'}${offline}`),
      el('div', 'amcp-qrow', bridgeTxt),
      ...(st.enabled ? [el('div', 'amcp-qrow', `Elenco controllato sul server: ${hhmm(bgDisc.okAt)} · questa chat: ${chatInSync() ? 'aggiornata' : 'da aggiornare'}`)] : []),
    );

    const actions = el('div', 'amcp-modal-row');
    const reloadBtn = el('button', 'amcp-btn amcp-btn-blue', '⚡ Aggiorna strumenti');
    reloadBtn.type = 'button';
    reloadBtn.addEventListener('click', () => {
      box.remove();
      editorReq = !prompt?.state?.enabled
        ? { owner: prompt, startedAt: Date.now() }
        : { owner: prompt, restore: true, rediscover: true, startedAt: Date.now() };
      openRequestedEditor();
    });
    const editBtn = el('button', 'amcp-btn', '⚙️ Modifica / Endpoint');
    editBtn.type = 'button';
    editBtn.addEventListener('click', () => {
      box.remove();
      editorReq = { owner: prompt, manualOnly: true, startedAt: Date.now() };
      openRequestedEditor();
    });
    actions.append(reloadBtn, editBtn);

    const optsBox = el('div', 'amcp-qbox');
    const mkChk = (labelTxt, key, onChange) => {
      const row = el('label', 'amcp-qrow');
      const chk = el('input');
      chk.type = 'checkbox';
      chk.checked = !!prefs[key];
      chk.addEventListener('change', () => { prefs[key] = chk.checked; savePrefs(); onChange?.(); });
      row.append(el('span', '', labelTxt), chk);
      return row;
    };
    optsBox.append(
      mkChk('Collassa schede strumenti (1 riga)', 'autoCollapse', () => refreshCalls()),
      mkChk('Mostra immagini nelle risposte', 'renderChatImages', () => scheduleImgScan()),
      mkChk('Applica System Instructions su nuova chat', 'autoSysPrompt'),
      mkChk('Ponte pagina (parallele, immagini, diagnosi) — vale dopo ricarica', 'pageBridge'),
    );

    const sysBox = el('div', 'amcp-qbox');
    sysBox.append(el('div', 'amcp-qrow', 'Preset System Instructions'));
    const sysTa = el('textarea');
    sysTa.value = sysPreset;
    sysTa.placeholder = 'Incolla qui le istruzioni di sistema predefinite…';
    sysTa.style.cssText = 'width:100%;min-height:64px;background:#101113;color:#fff;border:1px solid #333;border-radius:8px;padding:6px;font-size:12px;';
    sysTa.addEventListener('input', () => saveSysPreset(sysTa.value));
    const sysRow = el('div', 'amcp-modal-row');
    const grabSys = el('button', 'amcp-btn', 'Leggi da chat');
    grabSys.type = 'button';
    grabSys.addEventListener('click', async () => {
      const cur = await readCurrentSysInstructions();
      if (cur !== null) { sysTa.value = cur; saveSysPreset(cur); }
    });
    const putSys = el('button', 'amcp-btn amcp-btn-green', 'Applica ora');
    putSys.type = 'button';
    putSys.addEventListener('click', async () => {
      box.remove();
      await applySysInstructions(sysTa.value, false);
    });
    sysRow.append(grabSys, putSys);
    sysBox.append(sysTa, sysRow);

    const trBox = el('div', 'amcp-qbox');
    trBox.append(el('div', 'amcp-qrow', 'Trascrizione chat corrente'));
    const trRow = el('div', 'amcp-modal-row');
    const cpMd = el('button', 'amcp-btn', '📋 Copia Markdown');
    cpMd.type = 'button';
    cpMd.addEventListener('click', () => {
      const data = collectTranscript();
      const ok = copyText(formatTranscriptMarkdown(data));
      cpMd.textContent = ok ? `Copiati ${data.turns.length} turni!` : 'Errore copia';
    });
    const dlJsonl = el('button', 'amcp-btn amcp-btn-blue', '📥 Scarica .jsonl');
    dlJsonl.type = 'button';
    dlJsonl.addEventListener('click', () => {
      const data = collectTranscript();
      const day = new Date().toISOString().slice(0, 10);
      downloadFile(`${day}_aistudio_${data.chatId.slice(0, 12)}.jsonl`, formatTranscriptJsonl(data), 'application/x-ndjson');
    });
    trRow.append(cpMd, dlJsonl);
    trBox.append(trRow);

    const bottomRow = el('div', 'amcp-modal-row');
    const logBtn = el('button', 'amcp-btn amcp-btn-dark', `📋 Log (${logLines.length})`);
    logBtn.type = 'button';
    logBtn.addEventListener('click', () => { box.remove(); openLogViewer(); });
    const tokBtn = el('button', 'amcp-btn amcp-btn-dark', '🔑 Bearer token');
    tokBtn.type = 'button';
    tokBtn.addEventListener('click', () => {
      const ep = window.prompt('URL completo dell’endpoint MCP:');
      if (!ep) return;
      try {
        const href = endpointUrl(ep);
        const tok = window.prompt('Bearer token (lascia vuoto per rimuovere):');
        if (tok !== null) GM_setValue(`mcp-token:${href}`, tok.trim());
      } catch (e) { window.alert(errTxt(e)); }
    });
    bottomRow.append(logBtn, tokBtn);

    box.append(head, statusBox, actions, optsBox, sysBox, trBox, bottomRow);
    document.body.append(box);
  }

  const nativeResp = (field, val) => { field.value = val; field.dispatchEvent(new Event('input', { bubbles: true })); };

  function installPageBridge(groupEv, imgEv, readyEv, plogEv, diagEv, faultEv) {
    const storagePrefix = 'aistudio-mcp:parallel:';
    const registered = new Map();
    const saved = new Map();
    const imgById = new Map();
    const imgByIdentity = new Map();
    let installed = false;
    let installedInfo = 'pending';
    const CALL_PART = 10;
    const RESP_PART = 11;
    const SIG_PART = 14;
    const DUMMY_SIG = btoa('signature-4774817b-1a4b-4590-81df-f8f6d9f4737a');
    const wire = m => JSON.parse(m.serialize());
    const plog = msg => { try { document.dispatchEvent(new CustomEvent(plogEv, { detail: String(msg) })); } catch {} };
    // Guasto del ponte: lo script ha lasciato fare ad AI Studio da solo, ma lo deve dire.
    const faultSeen = new Map();
    const fault = (where, e) => {
      const msg = `${where}: ${e?.message || e}`;
      const now = Date.now();
      if (now - (faultSeen.get(msg) || 0) < 60_000) return;
      faultSeen.set(msg, now);
      plog(`GUASTO ${msg}${e?.stack ? ' | ' + String(e.stack).split('\n').slice(1, 3).join(' ').replace(/\s+/g, ' ').slice(0, 200) : ''}`);
      try { document.dispatchEvent(new CustomEvent(faultEv, { detail: msg })); } catch {}
    };
    // Errori della pagina stessa (AI Studio): finiscono nel log, così se il modello non parte si vede perché.
    const pageErrSeen = new Map();
    const notePageErr = (kind, err) => {
      try {
        const m = String(err?.message || err || '?').replace(/\s+/g, ' ').slice(0, 220);
        const now = Date.now();
        if (now - (pageErrSeen.get(m) || 0) < 30_000) return;
        pageErrSeen.set(m, now);
        plog(`PAGEERR ${kind}: ${m}`);
      } catch {}
    };
    window.addEventListener('error', e => notePageErr('error', e.error || e.message));
    window.addEventListener('unhandledrejection', e => notePageErr('rejection', e.reason));

    // <diag> Diagnosi dell'errore «missing a thought_signature»: quando l'errore
    // compare, scrive nel log la forma (senza testi) dei pezzi della chat, dei
    // contenuti preparati per Google e, se intercettata, della richiesta inviata.
    // Ogni parte è un gettone: C:nome chiamata, R:nome risposta, T<n> testo di n
    // caratteri, IMG immagine, P altro; .k = altri campi pieni; ~S firma vera,
    // ~D firma sostitutiva di AI Studio, niente = senza firma.
    let diagSchema = null, diagLast = null, diagReq = null;
    const partTok = p => {
      if (!Array.isArray(p)) return '?';
      let base = 'P', used = -1;
      if (p[CALL_PART]) { base = 'C:' + (p[CALL_PART][0] ?? '?'); used = CALL_PART; }
      else if (p[RESP_PART]) { base = 'R:' + (p[RESP_PART][0] ?? '?'); used = RESP_PART; }
      else if (Array.isArray(p[2])) { base = 'IMG'; used = 2; }
      else if (typeof p[1] === 'string') { base = 'T' + p[1].length; used = 1; }
      const extra = [];
      p.forEach((v, k) => {
        if (k === used || k === SIG_PART || v == null || v === '' || (Array.isArray(v) && !v.length)) return;
        extra.push(k);
      });
      const sg = p[SIG_PART];
      const sig = sg == null || sg === '' ? '' : sg === DUMMY_SIG ? '~D' : '~S';
      return base + (extra.length ? '.' + extra.join('.') : '') + sig;
    };
    const contentToks = list => (list || []).map((c, i) => {
      try {
        const w = Array.isArray(c) ? c : wire(c);
        return `${i}${String(w[1] ?? '?')[0]}[${(Array.isArray(w[0]) ? w[0] : []).map(partTok).join('|')}]`;
      } catch { return `${i}!`; }
    });
    const chunkToks = list => (list || []).map((ch, i) => {
      try {
        const kind = String(ch?.[diagSchema?.kindField] ?? '?').replace('function_call', 'fc').slice(0, 6);
        const res = ch?.[diagSchema?.resultField];
        const fc = res?.functionCall;
        const parts = [];
        for (const v of Object.values(ch || {})) {
          if (!Array.isArray(v)) continue;
          for (const x of v) if (typeof x?.serialize === 'function') { try { parts.push(partTok(wire(x))); } catch { parts.push('!'); } }
        }
        const txt = typeof ch?.text === 'string' ? `T${ch.text.length}` : '';
        // firme salvate fuori dalle parti (campo del pezzo con un valore lungo in base64)
        for (const [k, v] of Object.entries(ch || {})) {
          if (typeof v === 'string' && v.length >= 40 && /^[A-Za-z0-9+/=_-]+$/.test(v)) parts.push(`~s:${k}${v === DUMMY_SIG ? 'D' : ''}`);
        }
        return `${i}${String(ch?.role ?? '?')[0]}:${kind}${ch?.thought ? '/th' : ''}${fc ? `(${fc.name ?? '?'}${res.response != null ? '+r' : ''})` : ''}${txt}[${parts.join('|')}]`;
      } catch { return `${i}!`; }
    });
    const plogList = (prefix, toks) => {
      let line = '';
      for (const t of toks) {
        if (line && line.length + t.length > 600) { plog(`${prefix} ${line}`); line = ''; }
        line += (line ? ' ' : '') + t;
      }
      if (line) plog(`${prefix} ${line}`);
    };
    function findContents(x, depth = 0) {
      if (!Array.isArray(x) || depth > 4) return null;
      if (x.length && x.every(c => Array.isArray(c) && Array.isArray(c[0]) && (c[1] === 'user' || c[1] === 'model'))) return x;
      for (const y of x) { const r = findContents(y, depth + 1); if (r) return r; }
      return null;
    }
    function findModel(x, depth = 0) {
      if (typeof x === 'string') return /^models\//.test(x) ? x : null;
      if (!Array.isArray(x) || depth > 3) return null;
      for (const y of x) { const r = findModel(y, depth + 1); if (r) return r; }
      return null;
    }
    function noteRequest(url, body) {
      try {
        if (!/GenerateContent/.test(url) || /CountTokens/.test(url) || typeof body !== 'string' || body[0] !== '[') return;
        diagReq = { at: Date.now(), body };
      } catch {}
    }
    function parseReq() {
      if (!diagReq?.body || diagReq.toks || diagReq.err) return;
      try {
        const j = JSON.parse(diagReq.body);
        const contents = findContents(j);
        diagReq.model = findModel(j);
        diagReq.toks = contents ? contentToks(contents) : null;
      } catch (e) { diagReq.err = e.message; }
      diagReq.body = null;
    }
    try {
      const xo = XMLHttpRequest.prototype.open, xs = XMLHttpRequest.prototype.send;
      XMLHttpRequest.prototype.open = function (m, url, ...r) { try { this.__amcpUrl = String(url); } catch {} return xo.call(this, m, url, ...r); };
      XMLHttpRequest.prototype.send = function (body) { try { noteRequest(this.__amcpUrl || '', body); } catch {} return xs.call(this, body); };
      const fo = window.fetch;
      window.fetch = function (input, init) {
        try { noteRequest(typeof input === 'string' ? input : String(input?.url || ''), init?.body); } catch {}
        return fo.apply(this, arguments);
      };
    } catch (e) { plog(`diag hook err: ${e.message}`); }
    document.addEventListener(diagEv, ev => {
      try {
        plog(`DIAG errore: ${String(ev.detail || '').replace(/\s+/g, ' ').slice(0, 260)}`);
        if (!diagLast) { plog('DIAG nessuna richiesta vista dal ponte (ricarica la pagina e riprova)'); return; }
        parseReq();
        const out = contentToks(diagLast.out);
        plog(`DIAG modello=${diagLast.model || '?'} pezzi=${diagLast.chunks?.length ?? '?'} contenuti=${out.length} rete=${diagReq ? (diagReq.toks ? `${diagReq.toks.length} contenuti, ${diagReq.model || '?'}, ${Math.round((Date.now() - diagReq.at) / 1000)}s fa` : `errore ${diagReq.err || 'contenuti non trovati'}`) : 'non vista'}`);
        plogList('CH', chunkToks(diagLast.chunks));
        plogList('OUT', out);
        if (diagReq?.toks && diagReq.toks.join(' ') !== out.join(' ')) plogList('REQ', diagReq.toks);
        else if (diagReq?.toks) plog('REQ uguale a OUT');
      } catch (e) { plog(`DIAG err: ${e.message}`); }
    });
    // </diag>

    function group(contents, count) {
      const modelParts = [], replies = [];
      for (const c of contents) {
        const [parts, role] = wire(c);
        if (role === 'model') modelParts.push(...parts);
        else if (role === 'user' && parts.every(p => p[RESP_PART]?.[0])) replies.push(...parts);
        else throw new Error('Unexpected function-call parts.');
      }
      const calls = modelParts.map(p => p[CALL_PART]).filter(Boolean);
      if (calls.length !== count || replies.length !== count) throw new Error('Incomplete tool serialization.');
      return { modelParts, replies, calls };
    }

    function identify(studio) {
      const dummyCtx = new Proxy({}, { get: () => new Proxy(() => false, { get: () => () => false }) });
      const cands = Object.entries(studio ?? {}).filter(([, fn]) => {
        if (typeof fn !== 'function') return false;
        const s = Function.prototype.toString.call(fn);
        return s.includes('.flatMap(') && s.includes('.parts.push(') && /\{role:[^}]+,part:/.test(s);
      });
      for (const [exportName, serialize] of cands) {
        for (const chunkArgIdx of [1, 0, 2]) {
          const callWith = chunks => {
            const args = [];
            args[0] = chunkArgIdx === 0 ? chunks : dummyCtx;
            args[chunkArgIdx] = chunks;
            if (chunkArgIdx === 2 && args[1] === undefined) args[1] = dummyCtx;
            return serialize.apply(studio, args);
          };
          const fieldsRead = rec => {
            const fs = new Set();
            try {
              callWith([new Proxy(rec, {
                get(t, k) { if (typeof k === 'string' && !(k in t)) fs.add(k); return t[k]; }
              })]);
            } catch {}
            return [...fs];
          };
          const ids = ['mcp-p1', 'mcp-p2'];
          const base = { id: ids[0], role: 'model' };
          for (const kindField of fieldsRead(base)) {
            const call = { ...base, [kindField]: 'function_call' };
            const fields = fieldsRead(call);
            for (const resultField of fields) {
              try {
                const recs = ids.map(id => ({ ...call, id, [resultField]: { functionCall: { id, name: 'mcpProbe' }, response: '{}' } }));
                const nat = callWith(recs);
                if (!Array.isArray(nat) || !nat.length) continue;
                const { modelParts, calls } = group(nat, recs.length);
                if (calls.some(([n, , id], i) => n !== 'mcpProbe' || id !== ids[i])) continue;
                const Content = nat[0].constructor;
                if (JSON.stringify(wire(new Content([modelParts, 'model']))) !== JSON.stringify([modelParts, 'model'])) continue;
                return { exportName, serialize, Content, kindField, resultField, fields, chunkArgIdx };
              } catch {}
            }
          }
        }
      }
      return null;
    }

    function install(studio) {
      if (!studio) return false;
      const schema = identify(studio);
      if (!schema) {
        installedInfo = 'identify failed';
        plog('identify failed');
        return false;
      }
      const { exportName, serialize, Content, kindField, resultField, fields, chunkArgIdx } = schema;
      installedInfo = `${exportName}[arg=${chunkArgIdx},${kindField}/${resultField}]`;
      plog(`hooked ${installedInfo}`);
      const isCall = ch => ch && ch[kindField] === 'function_call';
      diagSchema = { kindField, resultField };

      function identity(ch) {
        let id = ch[resultField]?.functionCall?.id || null;
        if (!id) {
          for (const f of fields) {
            const arr = ch[f];
            if (!Array.isArray(arr)) continue;
            for (const x of arr) {
              if (typeof x?.serialize === 'function') {
                const cid = wire(x)?.[CALL_PART]?.[2];
                if (cid) { id = cid; break; }
              }
            }
            if (id) break;
          }
        }
        if (!id && !Number.isSafeInteger(ch.timestamp)) return null;
        return JSON.stringify([ch.timestamp, id]);
      }

      function getImages(ch) {
        const byId = imgById.get(ch.id);
        const key = identity(ch);
        if (byId && key && !imgByIdentity.has(key)) imgByIdentity.set(key, byId);
        return byId || (key ? imgByIdentity.get(key) : null) || null;
      }

      function grouping(key) {
        if (!saved.has(key)) {
          try { saved.set(key, JSON.parse(localStorage.getItem(storagePrefix + key))); }
          catch { saved.set(key, null); }
        }
        return saved.get(key);
      }

      function appendImageParts(replies, siblings) {
        let added = 0;
        for (const s of siblings) {
          const imgs = getImages(s);
          if (!imgs?.length) continue;
          for (const img of imgs) { replies.push([null, null, [img.mimeType, img.data]]); added++; }
        }
        return added;
      }

      // Risposta messa al posto di quella mancante: una chiamata rimasta senza
      // risposta rende la richiesta invalida per sempre (Gemini vuole una
      // risposta per ogni chiamata dello stesso passo).
      const ORPHAN_RESP = JSON.stringify({ error: 'Chiamata non eseguita: la sua risposta non è mai arrivata ad AI Studio. Se ti serve ancora, ripetila.' });
      const sigCache = new WeakMap();
      let lastOrphanLog = '';

      // Il ponte non deve MAI impedire ad AI Studio di partire: qualsiasi errore qui dentro
      // fa usare il serializzatore originale (stesso risultato di AI Studio senza script) e viene segnalato.
      studio[exportName] = function (...argsIn) {
        if (!Array.isArray(argsIn[chunkArgIdx])) return serialize.apply(this, argsIn);
        try {
          return customSerialize.call(this, argsIn);
        } catch (e) {
          fault('serializzatore (uso quello originale di AI Studio)', e);
          return serialize.apply(this, argsIn);
        }
      };

      function customSerialize(argsIn) {
        const args = [...argsIn];
        const chunks = args[chunkArgIdx];
        const orphanNames = [];
        let modelName = '';
        try { modelName = String(args.find(a => typeof a?.getName === 'function')?.getName() || ''); } catch {}
        const diagEntry = { chunks, model: modelName, out: null };
        if (chunks.length > 1 || !diagLast) diagLast = diagEntry;
        const contents = [];
        let start = 0, injectedImgs = 0, groupedCount = 0, sigGroups = 0;
        let repliesAt = -1;

        const serSlice = slice => {
          const a = [...args];
          a[chunkArgIdx] = slice;
          return serialize.apply(this, a);
        };
        // Firma della chiamata: 'real' (firma vera di Gemini), 'dummy' (quella
        // sostitutiva di AI Studio) o 'none'.
        // Ogni pezzo-chiamata serializzato da solo: parti del modello, risposte,
        // firma. Una chiamata mai risposta non produce la risposta.
        const callInfo = ch => {
          const cached = sigCache.get(ch);
          if (cached && cached.ref === ch[resultField] && cached.resp === ch[resultField]?.response) return cached;
          const info = { ref: ch[resultField], resp: ch[resultField]?.response, sig: 'none', modelParts: [], replies: [], callPart: null, ok: true };
          try {
            for (const c of serSlice([ch])) {
              const [parts, role] = wire(c);
              if (role === 'model') {
                info.modelParts.push(...parts);
                const p = parts.find(x => x?.[CALL_PART]);
                if (p && !info.callPart) {
                  info.callPart = p;
                  info.sig = p[SIG_PART] === DUMMY_SIG ? 'dummy' : (typeof p[SIG_PART] === 'string' && p[SIG_PART] ? 'real' : 'none');
                }
              } else if (role === 'user' && parts.every(x => x?.[RESP_PART]?.[0])) info.replies.push(...parts);
              else info.ok = false;
            }
          } catch { info.ok = false; }
          if (!info.callPart) info.ok = false;
          sigCache.set(ch, info);
          return info;
        };
        const callSig = ch => callInfo(ch).sig;
        // Risposta d'errore costruita dal serializzatore stesso (come nella prova
        // di riconoscimento), così ha esattamente il formato giusto.
        const orphanReply = callPart => {
          const [name, , id] = callPart[CALL_PART];
          const probe = { id: 'amcp-orphan', role: 'model', [kindField]: 'function_call', [resultField]: { functionCall: { id, name }, response: ORPHAN_RESP } };
          for (const c of serSlice([probe])) {
            const [parts, role] = wire(c);
            if (role === 'user') { const p = parts.find(x => x?.[RESP_PART]); if (p) return p; }
          }
          throw new Error('risposta sostitutiva non costruita');
        };
        // Passo completo da più pezzi-chiamata: parti del modello in ordine e una
        // risposta per ogni chiamata, nello stesso ordine.
        const buildStep = sibs => {
          const modelParts = [], replies = [];
          for (const ch of sibs) {
            const info = callInfo(ch);
            if (!info.ok) throw new Error('Unexpected function-call parts.');
            modelParts.push(...info.modelParts.map(p => [...p]));
            if (info.replies.length) replies.push(...info.replies.map(p => [...p]));
            else { replies.push(orphanReply(info.callPart)); orphanNames.push(info.callPart[CALL_PART][0] || '?'); }
          }
          return { modelParts, replies };
        };
        // Aggiunge contenuti nativi; se il primo è dell'utente e subito prima c'è
        // una risposta di strumenti costruita qui, li unisce come fa AI Studio.
        const pushNative = list => {
          if (!list.length) return;
          if (repliesAt === contents.length - 1 && repliesAt >= 0) {
            const w0 = wire(list[0]);
            if (w0[1] === 'user') {
              const wl = wire(contents[repliesAt]);
              contents[repliesAt] = new Content([[...wl[0], ...w0[0]], 'user']);
              list = list.slice(1);
            }
          }
          contents.push(...list);
          repliesAt = -1;
        };
        const pushStep = (i, modelParts, replies) => {
          if (i > start) pushNative(serSlice(chunks.slice(start, i)));
          const prev = contents.length ? wire(contents.at(-1)) : [];
          if (prev[1] === 'model') { contents.pop(); modelParts.unshift(...prev[0]); }
          contents.push(new Content([modelParts, 'model']), new Content([replies, 'user']));
          repliesAt = contents.length - 1;
        };

        for (let i = 0; i < chunks.length; i++) {
          const ch = chunks[i];
          if (!isCall(ch)) continue;
          let siblings = null, end = i + 1, fromIds = null, key = null;
          // 2. Passo parallelo riconosciuto dalle firme: Gemini firma solo la
          //    prima chiamata di ogni passo, quindi le chiamate senza firma vera
          //    che seguono appartengono allo stesso passo.
          const head = callSig(ch);
          if (head === 'real') {
            while (end < chunks.length && chunks[end]?.role === 'model' && isCall(chunks[end]) && callSig(chunks[end]) !== 'real') end++;
            if (end - i >= 2) { siblings = chunks.slice(i, end); sigGroups++; }
            else if (!callInfo(ch).replies.length) siblings = [ch];
          } else {
            // Modelli senza firme: raggruppamento ricordato dallo script.
            const ids = registered.get(ch.id);
            key = identity(ch);
            const keys = ids || !key ? null : grouping(key);
            const size = ids?.length ?? (Array.isArray(keys) ? keys.length : 0);
            if (size >= 2 && i < chunks.length - 1 && chunks[i + 1]?.role === 'model') {
              const sib = [ch];
              for (; end < chunks.length && sib.length < size && chunks[end]?.role === 'model'; end++) {
                if (isCall(chunks[end])) sib.push(chunks[end]);
              }
              if (sib.length === size && !sib.some((x, off) => (ids ? x.id !== ids[off] : identity(x) !== keys[off]))) { siblings = sib; fromIds = ids; }
            }
          }

          if (siblings) {
            try {
              const { modelParts, replies } = buildStep(siblings);
              let firstCall = false;
              for (const p of modelParts) {
                if (p?.[CALL_PART]) {
                  if (firstCall && p[SIG_PART] === DUMMY_SIG) p[SIG_PART] = null;
                  firstCall = true;
                }
              }
              injectedImgs += appendImageParts(replies, siblings);
              groupedCount += siblings.length;
              pushStep(i, modelParts, replies);
              start = end;
              i = start - 1;
              if (fromIds && key) {
                const idents = siblings.map(identity);
                if (idents.every(Boolean) && !Array.isArray(saved.get(key))) {
                  saved.set(key, idents);
                  try { localStorage.setItem(storagePrefix + key, JSON.stringify(idents)); } catch {}
                }
              }
              continue;
            } catch (e) { plog(`group err: ${e.message}`); }
          }

          const singleImgs = getImages(ch);
          if (singleImgs?.length) {
            try {
              const { modelParts, replies } = group(serSlice([ch]), 1);
              injectedImgs += appendImageParts(replies, [ch]);
              pushStep(i, modelParts, replies);
              start = i + 1;
            } catch (e) { plog(`singleImg err: ${e.message}`); }
          }
        }
        const orphanMsg = orphanNames.length ? `orfane=${orphanNames.length} (${orphanNames.join(',')})` : '';
        if (orphanMsg && orphanMsg !== lastOrphanLog) plog(`chiamate senza risposta, inviate come non eseguite: ${orphanMsg}`);
        lastOrphanLog = orphanMsg;
        if (injectedImgs || groupedCount) plog(`serialize chunks=${chunks.length} grouped=${groupedCount} (firme ${sigGroups} passi) imgs=${injectedImgs}${orphanMsg ? ' ' + orphanMsg : ''}`);
        if (!start) return (diagEntry.out = serialize.apply(this, args));
        if (start < chunks.length) pushNative(serSlice(chunks.slice(start)));
        return (diagEntry.out = contents);
      }
      return true;
    }

    const notify = () => document.dispatchEvent(new CustomEvent(readyEv, { detail: { ok: installed, info: installedInfo } }));
    const tryInstall = () => {
      if (installed) return true;
      if (!window.default_MakerSuite) return false;
      try { installed = install(window.default_MakerSuite); }
      catch (e) { installed = false; installedInfo = `install err: ${e.message}`; plog(installedInfo); }
      if (installed) notify();
      return installed;
    };

    if (!tryInstall()) {
      let tries = 0;
      const iv = setInterval(() => {
        tries++;
        if (tryInstall() || tries >= 25) {
          clearInterval(iv);
          if (!installed) {
            if (!window.default_MakerSuite) installedInfo = 'no default_MakerSuite';
            notify();
          }
        }
      }, 200);
      window.addEventListener('load', tryInstall, { once: true });
    }

    document.addEventListener(groupEv, ev => {
      tryInstall();
      if (!installed) { plog('groupEv: not installed'); return; }
      try {
        const ids = JSON.parse(ev.detail);
        if (Array.isArray(ids) && ids.length >= 2) { registered.set(ids[0], ids); plog(`groupEv registered ${ids.length}`); ev.preventDefault(); }
      } catch {}
    });

    document.addEventListener(imgEv, ev => {
      tryInstall();
      if (!installed) { plog('imgEv: not installed'); return; }
      try {
        const { id, images } = JSON.parse(ev.detail);
        if (id && Array.isArray(images) && images.length) { imgById.set(id, images); plog(`imgEv stored ${images.length} for ${id.slice(0, 8)}`); ev.preventDefault(); }
      } catch {}
    });
  }

  let pageState = 'idle';
  let pageDetail = '';
  let bridgeFault = null;
  const pageErrors = [];
  document.addEventListener(PLOG_EV, e => {
    const d = String(e.detail || '');
    log('PAGE', d, /^(GUASTO|PAGEERR)/.test(d));
    if (d.startsWith('PAGEERR ')) { pageErrors.push({ at: Date.now(), msg: d.slice(8) }); if (pageErrors.length > 5) pageErrors.shift(); }
  });
  document.addEventListener(FAULT_EV, e => {
    const msg = String(e.detail || 'errore sconosciuto');
    const first = !bridgeFault;
    bridgeFault = { at: Date.now(), msg };
    paintTopButton();
    if (first) toast(`Ponte MCP: errore interno, AI Studio ha usato il suo formato originale. Chiamate parallele e immagini possono non andare. Tocca per il log.`, 'warn', openLogViewer);
  });
  document.addEventListener(READY_EV, e => {
    const ok = !!e.detail?.ok;
    pageDetail = e.detail?.info || '';
    pageState = ok ? 'ready' : 'failed';
    log('PAGE', `bridge ${pageState}: ${pageDetail}`, !ok);
    paintTopButton();
  });

  async function loadPageBridge() {
    if (!prefs.pageBridge) { pageState = 'off'; pageDetail = 'spento nelle impostazioni'; paintTopButton(); return; }
    if (pageState === 'loading' || pageState === 'ready') return;
    pageState = 'loading';
    try {
      await new Promise(resolve => {
        let sc;
        const t = setTimeout(done, 6_000);
        function done() { clearTimeout(t); document.removeEventListener(READY_EV, onReady); sc?.remove(); resolve(); }
        function onReady() { done(); }
        document.addEventListener(READY_EV, onReady, { once: true });
        try {
          const nonce = [...document.scripts].find(n => n.nonce)?.nonce;
          sc = GM_addElement('script', {
            type: 'module',
            ...(nonce && { nonce }),
            textContent: `;(${installPageBridge})(${JSON.stringify(GROUP_EV)},${JSON.stringify(IMG_EV)},${JSON.stringify(READY_EV)},${JSON.stringify(PLOG_EV)},${JSON.stringify(DIAG_EV)},${JSON.stringify(FAULT_EV)});`,
          });
          if (sc) sc.addEventListener('error', done, { once: true });
          else done();
        } catch (e) { log('ERR', `loadPageBridge: ${errTxt(e)}`, true); done(); }
      });
    } finally {
      if (pageState === 'loading') { pageState = 'failed'; pageDetail = 'timeout'; log('PAGE', 'bridge timeout', true); }
      refresh();
    }
  }

  const groupToolResults = (calls = []) => !document.dispatchEvent(new CustomEvent(GROUP_EV, {
    cancelable: true, detail: JSON.stringify(calls.map(s => s.id)),
  }));
  const attachToolImages = (id, images) => !document.dispatchEvent(new CustomEvent(IMG_EV, {
    cancelable: true, detail: JSON.stringify({ id, images }),
  }));

  function syncCardBadge(card, text, kind = '', onClick = null) {
    const actions = card?.querySelector('mat-expansion-panel-header .actions-container');
    if (!actions) return;
    let badge = actions.querySelector('.amcp-card-badge');
    if (!text) { badge?.remove(); return; }
    if (!badge) {
      badge = el('button', 'amcp-card-badge');
      badge.type = 'button';
      badge.addEventListener('click', e => {
        e.preventDefault();
        e.stopPropagation();
        badge._amcpClick?.();
      });
      actions.prepend(badge);
    }
    badge._amcpClick = onClick;
    badge.setAttribute('data-kind', kind);
    if (badge.textContent !== text) badge.textContent = text;
  }

  function applyCardCollapse(card) {
    const hdr = card?.querySelector('mat-expansion-panel-header');
    if (!hdr) return;
    if (!hdr.dataset.amcpHooked) {
      hdr.dataset.amcpHooked = '1';
      hdr.addEventListener('click', e => {
        if (e.isTrusted && !e.target?.closest('.amcp-card-badge')) card.dataset.amcpUserToggled = '1';
      }, true);
    }
    if (!prefs.autoCollapse || card.dataset.amcpUserToggled === '1') return;
    if (card.dataset.amcpCollapsedOnce === '1') return;
    if (hdr.getAttribute('aria-expanded') === 'true') {
      const btn = card.querySelector('button[aria-label="Collapse code snippet"]');
      if (btn) {
        card.dataset.amcpCollapsedOnce = '1';
        btn.click();
      }
    }
  }

  function showAction(state, label, { disabled = false, err = '', badgeKind = 'run', badgeText = '', alt = '' } = {}) {
    if (!state.control) {
      const b = el('button', 'ms-button-primary');
      b.type = 'button';
      b.setAttribute('ms-button', '');
      b.addEventListener('click', e => {
        if (!e.isTrusted) return;
        if (state.skipDelay) state.skipDelay();
        else state.run?.();
      });
      state.control = b;
      state.form.append(b);
    }
    if (state.control.disabled !== disabled) state.control.disabled = disabled;
    if (state.control.textContent !== label) { state.control.textContent = label; state.control.setAttribute(ACTION_ATTR, label); }
    state.form.setAttribute('data-mcp-hidden-send', '');
    if (!state.field.readOnly) { state.locked = true; state.field.readOnly = true; }
    if (err) {
      if (!state.errEl) {
        state.errEl = el('div', 'amcp-err');
        state.errTxt = el('span');
        state.errEl.append(state.errTxt);
        state.card.append(state.errEl);
      }
      if (state.errTxt.textContent !== err) state.errTxt.textContent = err;
      if (alt) {
        if (!state.altBtn) {
          const b = el('button', 'amcp-err-alt');
          b.type = 'button';
          b.addEventListener('click', e => { if (e.isTrusted) state.alt?.(); });
          state.errEl.append(b);
          state.altBtn = b;
        }
        if (state.altBtn.textContent !== alt) state.altBtn.textContent = alt;
      } else if (state.altBtn) {
        state.altBtn.remove();
        state.altBtn = null;
      }
    } else if (state.errEl) {
      state.errEl.remove();
      state.errEl = state.errTxt = state.altBtn = null;
    }
    const clickFn = disabled ? null : () => { if (state.skipDelay) state.skipDelay(); else state.run?.(); };
    syncCardBadge(state.card, badgeText || label, err ? 'err' : badgeKind, clickFn);
    applyCardCollapse(state.card);
  }

  function clearAction(state, doneBadge = '') {
    if (!state) return;
    state.control?.remove(); state.control = null;
    state.errEl?.remove(); state.errEl = state.errTxt = state.altBtn = null;
    state.form?.removeAttribute('data-mcp-hidden-send');
    if (state.locked) { state.field.readOnly = false; state.locked = false; }
    if (doneBadge) syncCardBadge(state.card, doneBadge, 'ok', null);
    else if (!state.submitted) syncCardBadge(state.card, '', '', null);
  }

  function openLightbox(src, downloadName = 'immagine.png') {
    document.getElementById('amcp-lightbox')?.remove();
    const lb = el('div');
    lb.id = 'amcp-lightbox';
    const im = el('img');
    im.src = src;
    const row = el('div', 'amcp-modal-row');
    const dl = el('a', 'amcp-btn amcp-btn-blue', 'Scarica');
    dl.href = src;
    dl.download = downloadName;
    const op = el('a', 'amcp-btn', 'Apri scheda');
    op.href = src;
    op.target = '_blank';
    op.rel = 'noopener';
    const cl = el('button', 'amcp-btn amcp-btn-dark', 'Chiudi');
    cl.type = 'button';
    cl.addEventListener('click', () => lb.remove());
    lb.addEventListener('click', e => { if (e.target === lb) lb.remove(); });
    row.append(dl, op, cl);
    lb.append(im, row);
    document.body.append(lb);
  }

  function renderPreviews(card, images) {
    card.querySelector('.amcp-imgs')?.remove();
    if (!images?.length) return;
    const box = el('div', 'amcp-imgs');
    for (const img of images) {
      const im = el('img');
      im.src = `data:${img.mimeType};base64,${img.data}`;
      im.addEventListener('click', () => openLightbox(im.src));
      box.append(im);
    }
    card.append(box);
  }

  function unwrapUrl(href) {
    try {
      const u = new URL(href);
      if (u.hostname === 'www.google.com' && u.pathname === '/url') {
        const q = u.searchParams.get('q') || u.searchParams.get('url');
        if (q) return q;
      }
      return href;
    } catch { return href; }
  }

  const IMG_URL_RE = /^https?:\/\/.+(?:\.(?:png|jpe?g|webp|gif|avif)(?:[?#].*)?$|\/file\/[^/\s]+\/[^/\s]+$)/i;
  const MD_IMG_RE = /!\[([^\]]*)\]\((https?:\/\/[^\s)]+)\)/g;

  function fetchImageViaGm(url, imgEl, wrap) {
    GM_xmlhttpRequest({
      url, method: 'GET', anonymous: true, responseType: 'blob', timeout: 15_000,
      onload: res => {
        const ct = getHeader(res, 'content-type').toLowerCase();
        if (res.status >= 200 && res.status < 300 && res.response && ct.startsWith('image/')) {
          imgEl.src = URL.createObjectURL(res.response);
        } else {
          wrap.remove();
        }
      },
      onerror: () => wrap.remove(),
      ontimeout: () => wrap.remove(),
    });
  }

  function scanChatImages() {
    if (!prefs.renderChatImages) {
      document.querySelectorAll('.amcp-chat-imgs').forEach(x => x.remove());
      return;
    }
    if (studioGenerating()) return;
    for (const chunk of document.querySelectorAll('.model-prompt-container ms-text-chunk')) {
      const wrapRoot = chunk.querySelector('.markdown-wrapper');
      if (!wrapRoot) continue;
      const found = [];
      const seen = new Set();
      const addUrl = (rawUrl, alt = '') => {
        const url = unwrapUrl(rawUrl);
        if (!/^https?:\/\//i.test(url) || seen.has(url)) return;
        seen.add(url);
        found.push({ url, alt });
      };

      const cloneNode = wrapRoot.cloneNode(true);
      cloneNode.querySelectorAll('pre, code').forEach(x => x.remove());
      const plainText = cloneNode.textContent || '';
      let m;
      MD_IMG_RE.lastIndex = 0;
      while ((m = MD_IMG_RE.exec(plainText)) !== null) addUrl(m[2], m[1]);

      for (const a of wrapRoot.querySelectorAll('a[href]')) {
        if (a.closest('pre, code')) continue;
        const real = unwrapUrl(a.href);
        if (IMG_URL_RE.test(real)) addUrl(real, a.textContent?.trim() || '');
      }

      const sig = found.map(x => x.url).join('|');
      if (chunk.dataset.amcpImgsSig === sig) continue;
      chunk.dataset.amcpImgsSig = sig;
      chunk.querySelector('.amcp-chat-imgs')?.remove();
      if (!found.length) continue;

      const box = el('div', 'amcp-chat-imgs');
      for (const item of found) {
        const w = el('div', 'amcp-chat-img-wrap');
        const im = el('img');
        im.loading = 'lazy';
        im.referrerPolicy = 'no-referrer';
        im.alt = item.alt || 'Immagine';
        im.src = item.url;
        let triedGm = false;
        im.addEventListener('error', () => {
          if (triedGm) { w.remove(); return; }
          triedGm = true;
          fetchImageViaGm(item.url, im, w);
        });
        im.addEventListener('click', () => openLightbox(im.src, item.url.split('/').pop()?.split('?')[0] || 'immagine.png'));
        const cap = el('div', 'amcp-chat-img-cap');
        if (item.alt) cap.append(el('span', '', item.alt));
        const link = el('a', '', 'Apri originale');
        link.href = item.url; link.target = '_blank'; link.rel = 'noopener';
        cap.append(link);
        w.append(im, cap);
        box.append(w);
      }
      chunk.append(box);
    }
  }

  let imgScanTimer;
  const scheduleImgScan = () => {
    clearTimeout(imgScanTimer);
    imgScanTimer = setTimeout(scanChatImages, 250);
  };

  function splitResult(result) {
    const cleanContent = [], images = [];
    for (const item of result.content || []) {
      if (item?.type === 'image' && typeof item.data === 'string' && item.data) {
        const mimeType = typeof item.mimeType === 'string' && item.mimeType ? item.mimeType : 'image/jpeg';
        const data = item.data.replace(/^data:[^;]+;base64,/, '');
        images.push({ mimeType, data });
        cleanContent.push({ type: 'text', text: `[Immagine #${images.length} allegata in formato binario (${mimeType})]` });
      } else if (item?.type === 'audio' && typeof item.data === 'string') {
        cleanContent.push({ type: 'text', text: `[Audio omesso dal testo (${item.mimeType || 'audio'})]` });
      } else cleanContent.push(item);
    }
    const { structuredContent, isError } = result;
    return { textResponse: JSON.stringify({ content: cleanContent, structuredContent, isError }), images };
  }

  const callDeadline = (s, cfg) => s.shownAt + cfg.delaySeconds * 1_000;
  const nextTickMs = rem => Math.max(1, rem - (Math.ceil(rem / 1_000) - 1) * 1_000);

  async function waitDelay(state, deadline, allowSkip, canRun) {
    while (canRun()) {
      const rem = deadline - performance.now();
      if (rem <= 0) return true;
      const sec = Math.ceil(rem / 1_000);
      showAction(state, allowSkip ? `Allow now (${sec}s)` : `Waiting ${sec}s…`, {
        disabled: !allowSkip,
        badgeKind: allowSkip ? 'act' : 'run',
        badgeText: allowSkip ? `Allow (${sec}s)` : `⏳ ${sec}s`,
      });
      const skipped = await new Promise(r => {
        const t = setTimeout(r, nextTickMs(rem));
        if (allowSkip) state.skipDelay = () => { clearTimeout(t); r(true); };
      });
      state.skipDelay = null;
      if (skipped) return canRun();
    }
    return false;
  }

  const batchCurrent = b => prompt === b.owner && location.pathname === b.owner.path && b.session.isConnected
    && callBatches.get(b.session) === b && b.owner.state.enabled;
  const cfgTool = s => s.batch.owner.state.tools.find(t => t.name === s.name);

  async function executeCall(state, tool) {
    const { batch, card } = state;
    const whyNot = () => {
      if (state.batch !== batch) return 'batchChanged';
      if (!batchCurrent(batch)) return 'batchNotCurrent';
      if (batch.blocked) return 'batchBlocked';
      if (!activeCalls.has(state)) return 'notActive';
      if (!state.field.isConnected) return 'fieldDisconnected';
      if (state.field.disabled) return 'fieldDisabled';
      if (state.field.value) return 'fieldHasValue';
      const m = cfgTool(state)?.mode;
      if (!(m === 'Allow' || (m === 'Ask' && tool.mode === 'Ask'))) return `mode=${m}`;
      return '';
    };
    const canRun = () => !whyNot();
    if (state.running || state.response || state.failure || !canRun()) return;
    state.running = true;
    state.error = '';
    const t0 = performance.now();
    let ticker;
    try {
      if (!await waitDelay(state, callDeadline(state, batch.owner.state), tool.mode === 'Ask', canRun)) {
        log('CALL', `${tool.name} cancelled during delay (${whyNot()})`);
        return;
      }
      showAction(state, `Running ${tool.name}…`, { disabled: true, badgeKind: 'run', badgeText: '⏳ Running…' });
      ticker = setInterval(() => {
        if (!state.running || !state.control) return;
        const sec = Math.floor((performance.now() - t0) / 1_000);
        if (sec >= 1) showAction(state, `Running ${tool.name} ${sec}s…`, { disabled: true, badgeKind: 'run', badgeText: `⏳ ${sec}s` });
      }, 1_000);
      const args = mcpArgs(tool, JSON.parse(card.querySelector('ms-code-block pre code')?.textContent.trim() || '{}'));
      const ep = tool.endpoint || batch.owner.state.endpoints[0];
      const remoteName = tool.remoteName || tool.name;
      const readOnly = isReadOnlyTool(tool, args);
      const toMs = SLOW_TOOL.test(remoteName) ? 240_000 : 60_000;
      const runOnce = () => runMcpSession(configFor(ep), rpc => {
        const r = whyNot();
        if (r || studioGenerating()) { log('CALL', `${tool.name} skipped before rpc (${r || 'generating'})`); return; }
        return rpc('tools/call', { name: remoteName, arguments: args });
      }, toMs, readOnly);
      log('CALL', `${tool.name}${remoteName !== tool.name ? ` (${remoteName})` : ''} (${readOnly ? 'parallel' : 'serial'}) -> ${shortHost(ep)} (to=${Math.round(toMs / 1000)}s)`);
      let result;
      try {
        result = await runOnce();
      } catch (firstErr) {
        if (readOnly && canRun() && /Timeout|Errore rete/.test(errTxt(firstErr))) {
          log('CALL', `${tool.name} auto-retry dopo: ${errTxt(firstErr)}`);
          result = await runOnce();
        } else throw firstErr;
      }
      if (result === undefined) return;
      if (!isObj(result) || !Array.isArray(result.content)) throw new Error('Risultato tools/call non valido.');
      const { textResponse, images } = splitResult(result);
      state.response = textResponse;
      state.images = images;
      state.elapsedSec = ((performance.now() - t0) / 1_000).toFixed(1);
      if (images.length) renderPreviews(card, images);
      log('CALL', `${tool.name} ok ${Math.round(performance.now() - t0)}ms text=${textResponse.length}c imgs=${images.length}`);
    } catch (e) {
      if (e?.rpc?.method === 'tools/call') {
        // Il server ha risposto con un errore definitivo: riprovare uguale non cambia niente, quindi l'errore va all'AI.
        const notFound = e.rpc.code === -32602 && NOT_FOUND_RE.test(e.rpc.message);
        state.failure = { kind: 'rpc', code: e.rpc.code, message: e.rpc.message, notFound };
        if (!notFound) state.failure.text = failureText(state);
        log('CALL', `${tool.name} errore MCP ${e.rpc.code}: ${e.rpc.message} -> ${notFound ? 'aggiorno elenco strumenti, poi ' : ''}passo l'errore all'AI`, true);
      } else {
        state.error = errTxt(e);
        log('ERR', `call ${tool.name}: ${state.error}`, true);
      }
    } finally {
      clearInterval(ticker);
      state.running = false;
      if (activeCalls.has(state)) refreshCalls();
    }
  }

  const readySend = form => {
    const b = form.querySelector(SUBMIT_BTN);
    return b && !b.disabled && b.getAttribute('aria-disabled') !== 'true' ? b : null;
  };
  const studioGenerating = () => [...document.querySelectorAll('ms-run-button button')].some(b =>
    b.querySelector('.spin') || b.getAttribute('aria-label')?.startsWith('Stop') || b.lastElementChild?.textContent.trim().startsWith('Stop'));

  function findPendingTail(session) {
    const allTurns = [...session.querySelectorAll(CHAT_TURN)];
    for (let i = allTurns.length - 1; i >= 0; i--) {
      const turn = allTurns[i];
      if (isUserTurn(turn)) break;
      const card = turn.querySelector(CALL_CARD);
      if (!card) continue;
      const field = card.querySelector(RESP_INPUT);
      const state = callStates.get(turn);
      if (state?.submitted) break;
      if (field && (!field.value || state) && (field.closest('form')?.querySelector(SUBMIT_BTN) || state)) {
        return { allTurns, tailIdx: i, tail: turn };
      }
      break;
    }
    return { allTurns, tailIdx: -1, tail: null };
  }

  function readBatch(session, owner) {
    const { allTurns, tailIdx, tail } = findPendingTail(session);
    const epKey = owner.state.endpoints.join('\n');
    let batch = callBatches.get(session);
    if (!batch || batch.tail !== tail || batch.owner !== owner || batch.epKey !== epKey) {
      batch = { tail, owner, epKey, session };
      callBatches.set(session, batch);
    }
    const calls = [];
    let blocked = false;
    let blockReason = '';
    for (let i = tailIdx; i >= 0; i--) {
      const turn = allTurns[i];
      if (isUserTurn(turn)) break;
      const card = turn.querySelector(CALL_CARD);
      const field = card?.querySelector(RESP_INPUT);
      const form = field?.closest('form');
      let state = callStates.get(turn);
      if (state?.submitted) break;
      const inBatch = state?.batch === batch;
      if (!form || (!inBatch && !form.querySelector(SUBMIT_BTN))) {
        if (inBatch || (card && !field?.value)) { blocked = true; blockReason = `noFormOrSubmit(inBatch=${inBatch},card=${!!card})`; break; }
        if (!card && calls.length) {
          const mp = turn.querySelector('.model-prompt-container');
          const ht = !turn.firstElementChild && turn.matches('.text-chunk-host:not(.thought-activity-host)');
          blocked = Boolean(mp?.querySelector('.virtual-scroll-container:empty') && !turn.matches('.text-chunk-host, .tool-activity-host'));
          if (blocked) { blockReason = 'virtualScrollEmpty'; break; }
          if (mp || ht) continue;
        }
        break;
      }
      if (field.value && !state) break;
      const id = turn.id.startsWith('turn-') ? turn.id.slice(5) : '';
      const name = card.querySelector('ms-code-block .title-text')?.textContent.trim();
      if (!id || !name) { blocked = true; blockReason = `missingIdOrName(id=${!!id},name=${name || ''})`; break; }
      if (!state) { state = { id, name, epKey, shownAt: performance.now() }; callStates.set(turn, state); }
      if (state.epKey !== epKey) { blocked = true; blockReason = 'epKeyMismatch'; break; }
      if (state.form !== form || state.field !== field) clearAction(state);
      Object.assign(state, { batch, turn, card, field, form });
      callForms.set(form, state);
      calls.push(state);
    }
    batch.calls = calls.reverse();
    batch.blocked = blocked;
    if (blocked && calls.length) logOnce('batch-blocked', 'BATCH', `blocked=${blockReason} calls=${calls.map(c => c.name).join('+')}`);
    return batch;
  }

  const availableToolNames = state => (state?.tools || []).filter(t => t.mode !== 'Delist').map(t => t.name);

  function failureText(s) {
    const f = s.failure || {};
    const list = availableToolNames(s.batch?.owner?.state).join(', ') || '(nessuno)';
    if (f.kind === 'unknown') {
      return `Errore: lo strumento "${s.name}" non esiste sul server MCP (probabilmente è stato rinominato o rimosso). `
        + `${f.synced ? "L'elenco degli strumenti di questa chat è appena stato aggiornato. " : ''}Strumenti disponibili ora: ${list}.`;
    }
    if (f.kind === 'rpc') {
      return `Errore MCP ${f.code} dal server per "${s.name}": ${f.message}`
        + (f.notFound ? ` — ${f.synced ? "l'elenco degli strumenti di questa chat è appena stato aggiornato; " : ''}strumenti disponibili ora: ${list}.` : '');
    }
    return `Errore di collegamento con il server MCP durante "${s.name}": ${f.message}. La chiamata non è andata a buon fine; puoi riprovarla.`;
  }
  const errorResult = text => JSON.stringify({ content: [{ type: 'text', text }], isError: true });

  function callResult(state) {
    if (state.failure) return state.failure.text ? errorResult(state.failure.text) : undefined;
    const t = cfgTool(state);
    if (!t) return state.manualResponse ?? state.response ?? undefined;
    if (t.mode === 'Deny' || t.mode === 'Delist') return JSON.stringify({ isError: true, error: `MCP tool ${state.name} ${t.mode}.` });
    return state.response;
  }

  const respEditor = (s, lbl) => {
    const b = s.turn.querySelector(`button[aria-label="${lbl}"]`);
    return b && !b.disabled ? b : null;
  };
  const respCommitted = ({ field, form }, r) => field.disabled && field.value === r && !form.querySelector(SUBMIT_BTN);

  async function stageResp(state, resp, needsSend, stillCurrent) {
    const { field, form } = state;
    if (!needsSend && respCommitted(state, resp)) return true;
    if (field.disabled || !form.querySelector(SUBMIT_BTN)) {
      const ed = respEditor(state, 'Edit');
      if (!ed) { log('ERR', `stageResp ${state.name}: Edit btn missing`, true); return false; }
      ed.click();
      if (!await waitFor(form, () => !field.disabled && form.querySelector(SUBMIT_BTN)) || !stillCurrent()) return false;
    }
    const ready = () => field.value === resp && readySend(form);
    if (ready()) return true;
    if (readySend(form)) {
      nativeResp(field, '');
      if (!await waitFor(form, () => form.querySelector(SUBMIT_BTN)?.disabled) || !stillCurrent()) return false;
    }
    nativeResp(field, resp);
    const ok = Boolean(await waitFor(form, ready, 2_500));
    log('SEND', `stageResp ${state.name} len=${resp.length} -> ok=${ok} sendReady=${!!readySend(form)}`);
    return ok;
  }

  async function sendBatch(batch, responses) {
    const { calls } = batch;
    const fields = calls.map(s => s.field);
    const tail = calls.at(-1);
    const siblings = calls.slice(0, -1);
    const committed = (s, i) => respCommitted(s, responses[i]);
    const stillCurrent = () => batchCurrent(batch) && !batch.blocked && !studioGenerating()
      && findPendingTail(batch.session).tail === batch.tail && batch.calls.length === calls.length
      && calls.every((s, i) => s === batch.calls[i] && s.field === fields[i] && s.field.isConnected && callResult(s) === responses[i]);
    batch.sending = true;
    sendingBatches++;
    log('SEND', `start calls=${calls.map(c => c.name).join('+')}`);
    try {
      for (const s of calls) showAction(s, 'Sending…', { disabled: true, badgeKind: 'run', badgeText: '📤 Invio…' });
      const hasImages = calls.some(s => s.images?.length);
      if ((calls.length > 1 || hasImages) && pageState !== 'ready') await loadPageBridge();
      for (const s of calls) {
        if (s.images?.length) {
          const ok = attachToolImages(s.id, s.images);
          log('SEND', `attachImages ${s.name} (${s.images.length}) -> ${ok}`);
        }
      }
      const staged = await Promise.all(calls.map((s, i) => stageResp(s, responses[i], s === tail, stillCurrent)));
      if (!stillCurrent()) { log('SEND', 'aborted: not stillCurrent'); return; }
      if (!staged.every(Boolean)) throw new Error('AI Studio non ha accettato la risposta dello strumento.');
      const eds = siblings.filter((s, i) => !committed(s, i)).map(s => respEditor(s, 'Stop editing'));
      if (eds.some(b => !b)) throw new Error('Impossibile chiudere gli editor fratelli.');
      eds.forEach(b => b.click());
      if (siblings.length) {
        const closed = await waitFor(batch.session, () => siblings.every(committed), 2_500);
        log('SEND', `siblings closed=${!!closed} (${siblings.length})`);
        if (!closed || !stillCurrent()) throw new Error('Impossibile confermare le risposte.');
      }
      const send = readySend(tail.form);
      if (!send || tail.field.disabled || tail.field.value !== responses.at(-1)) throw new Error('Pulsante Send non pronto.');
      if (calls.length > 1) {
        const grouped = groupToolResults(calls);
        log('SEND', `groupToolResults(${calls.length}) -> ${grouped}`);
        if (!grouped) throw new Error(pageState === 'off'
          ? 'Ponte pagina spento nelle impostazioni MCP: le chiamate parallele non si possono inviare insieme. Riaccendilo e ricarica.'
          : `Bridge parallelo non agganciato (${pageDetail || pageState}). Ricarica la pagina.`);
      }
      const continued = waitFor(batch.session, () => (
        !tail.form.querySelector(SUBMIT_BTN) || tail.field.disabled || studioGenerating() ? true : null
      ), 5_000);
      batch.submitForm = tail.form;
      armRunWatch(`risposte ${calls.map(c => c.name).join('+')}`);
      send.click();
      batch.submitForm = null;
      if (!await continued) throw new Error('AI Studio non ha continuato dopo Send.');
      for (const s of calls) {
        s.submitted = true;
        const doneLabel = s.failure ? '⚠ errore inviato' : (s.elapsedSec ? `✓ ${s.elapsedSec}s` : '✓ ok');
        s.response = null;
        s.manualResponse = null;
        clearAction(s, doneLabel);
      }
      const tok = document.querySelector('.token-count, [class*="token"]')?.textContent?.trim() || '';
      log('SEND', `ok (${calls.length} calls) ${tok}`);
    } catch (e) {
      batch.error = errTxt(e);
      log('ERR', `sendBatch: ${batch.error}`, true);
    } finally {
      batch.submitForm = null;
      batch.sending = false;
      sendingBatches = Math.max(0, sendingBatches - 1);
      if (batchCurrent(batch)) refreshCalls();
    }
  }

  function stageManual(s) {
    if (s.control || !readySend(s.form) || !s.field.value) return;
    if (!cfgTool(s)) s.manualResponse = s.field.value;
    s.batch.continueRequested = true;
    refreshCalls();
  }

  let askTimer;
  let sendingBatches = 0;
  const syncBusy = () => Boolean(editorReq || editor?.syncing);

  // Aggiorna l'elenco strumenti scritto in questa chat (dialog nascosto, come per le nuove chat).
  function requestToolSync(owner, auto, rediscover) {
    if (editorReq || nativeDialog() || owner !== prompt || !owner.state.enabled) return false;
    editorReq = { owner, restore: true, rediscover, auto, startedAt: Date.now() };
    log('SYNC', `queued ${auto} (rediscover=${rediscover})`);
    openRequestedEditor();
    return true;
  }

  // Chiamate a strumenti che il server non ha (più): prima si aggiorna l'elenco della chat, poi l'errore va all'AI.
  function handleStaleCalls(batch, owner) {
    const stale = batch.calls.filter(s => !s.running && !s.submitted && (
      (s.failure?.notFound && !s.failure.text)
      || (!s.failure && !cfgTool(s) && s.manualResponse == null && s.response == null)
    ));
    if (!stale.length) return false;
    if (!batch.staleSync) {
      // Prima si riscarica l'elenco dal server (fuori dal dialog, così una rete lenta non blocca la pagina), poi lo si scrive nella chat.
      batch.staleSync = 'discover';
      const names = [...new Set(stale.map(s => s.name))].join(', ');
      log('CALL', `strumenti non trovati: ${names} -> aggiorno l'elenco della chat`, true);
      void Promise.resolve(backgroundDiscover('strumenti non trovati')).finally(() => {
        batch.staleSync = 'sync';
        requestToolSync(owner, `strumenti non trovati: ${names}`, false);
        scheduleRefresh();
      });
    }
    if (batch.staleSync === 'discover' || syncBusy()) {
      for (const s of stale) showAction(s, 'Aggiorno elenco strumenti…', { disabled: true, badgeKind: 'run', badgeText: '⏳ Strumenti…' });
      return true;
    }
    const synced = chatInSync();
    for (const s of stale) {
      if (!s.failure) s.failure = { kind: 'unknown' };
      s.failure.synced = synced;
      s.failure.text = failureText(s);
      log('CALL', `${s.name}: rispondo all'AI con errore (elenco chat aggiornato=${synced})`);
    }
    return false;
  }

  function refreshCalls() {
    clearTimeout(askTimer);
    let nextTick = Infinity;
    const owner = prompt;
    const prev = activeCalls;
    activeCalls = new Set();
    if (owner.state.enabled) {
      const gen = studioGenerating();
      logOnce('gen-state', 'GEN', `studioGenerating=${gen}`);
      for (const sess of document.querySelectorAll(CHAT_SESSION)) {
        const batch = readBatch(sess, owner);
        if (!batch.calls.length) continue;
        logOnce('batch-seen', 'BATCH', `seen=${batch.calls.map(c => c.name).join('+')} blocked=${batch.blocked} gen=${gen}`);
        batch.calls.forEach(s => activeCalls.add(s));
        if (!batch.listChecked) { batch.listChecked = true; void backgroundDiscover('chiamata strumenti'); }
        if (batch.sending) continue;
        const waitingSync = !batch.blocked && !gen && handleStaleCalls(batch, owner);
        const responses = batch.calls.map(callResult);
        const cont = batch.continueRequested || batch.calls.some((s, i) => responses[i] && (s.failure || (s.response && s.response === responses[i])));
        for (const [i, s] of batch.calls.entries()) {
          const tool = cfgTool(s);
          if (s.running) { if (!s.control) showAction(s, `Running ${s.name}…`, { disabled: true, badgeKind: 'run', badgeText: '⏳ Running…' }); continue; }
          if (responses[i]) {
            if (batch.error) {
              s.run = () => { batch.error = ''; refreshCalls(); };
              showAction(s, 'Retry send', { err: batch.error, badgeKind: 'err', badgeText: '↻ Retry' });
            } else if (s.response || s.manualResponse || cont) {
              showAction(s, s.failure ? 'Errore → AI' : 'Waiting for tools…', { disabled: true, badgeKind: 'run', badgeText: s.failure ? '⚠ Errore → AI' : '⏳ Attesa…' });
            } else {
              clearAction(s);
              if (!s.field.disabled && s.field.value !== responses[i]) nativeResp(s.field, responses[i]);
            }
          } else if (!tool || s.failure) {
            if (!waitingSync) clearAction(s);
          } else {
            s.run = () => void executeCall(s, tool);
            s.alt = () => {
              // Vale per tutte le chiamate fallite dello stesso gruppo: l'AI riceve le risposte tutte insieme.
              for (const x of batch.calls) {
                if (!x.error || x.running || x.failure) continue;
                x.failure = { kind: 'net', message: x.error };
                x.failure.text = failureText(x);
                x.error = '';
                log('CALL', `${x.name}: errore di rete passato all'AI su richiesta`);
              }
              refreshCalls();
            };
            if (s.error) showAction(s, 'Retry MCP', { err: s.error, badgeKind: 'err', badgeText: '↻ Retry MCP', alt: "Invia l'errore all'AI" });
            else if (batch.blocked || gen) showAction(s, batch.blocked ? 'Show earlier tools' : 'Waiting for AI Studio…', { disabled: true, badgeKind: 'run', badgeText: '⏳ AI Studio…' });
            else if (tool.mode === 'Allow') s.run();
            else {
              const rem = callDeadline(s, owner.state) - performance.now();
              const sec = Math.ceil(rem / 1_000);
              showAction(s, rem > 0 ? `Allow in ${sec}s` : 'Allow now', { badgeKind: 'act', badgeText: rem > 0 ? `Allow ${sec}s` : 'Allow now' });
              if (rem > 0) nextTick = Math.min(nextTick, nextTickMs(rem));
            }
          }
        }
        if (cont && !batch.error && !batch.blocked && !gen && responses.every(Boolean)) {
          // Se nel frattempo l'elenco sul server è cambiato, la chat viene aggiornata prima che l'AI riceva i risultati.
          if (!batch.preSync && bgDisc.firstDone && !bgDisc.running && !chatInSync() && document.querySelector(NATIVE_PILL)) {
            batch.preSync = true;
            if (requestToolSync(owner, 'elenco cambiato durante le chiamate', false)) continue;
          }
          if (syncBusy()) continue;
          void sendBatch(batch, responses);
        }
      }
    }
    for (const s of prev) if (!activeCalls.has(s)) clearAction(s);
    if (prefs.autoCollapse) {
      document.querySelectorAll(CALL_CARD).forEach(card => applyCardCollapse(card));
    }
    if (Number.isFinite(nextTick)) askTimer = setTimeout(refresh, Math.ceil(nextTick));
  }

  // Controllo dell'elenco strumenti sui server MCP, fatto nei momenti in cui conta: apertura pagina o chat,
  // ritorno alla scheda, ogni giro di chiamate agli strumenti e quando uno strumento risulta inesistente.
  const bgDisc = { okAt: 0, running: false, firstDone: false, promise: null, retry: '' };
  function backgroundDiscover(reason) {
    if (bgDisc.running) return bgDisc.promise;
    const st = prompt?.state;
    if (!st?.enabled || !st.endpoints?.length) return Promise.resolve();
    if (editor) { bgDisc.retry = reason; return Promise.resolve(); }
    bgDisc.running = true;
    bgDisc.promise = runBackgroundDiscover(st, reason);
    return bgDisc.promise;
  }
  async function runBackgroundDiscover(st, reason) {
    try {
      const disc = await discover(st.endpoints, st);
      const cur = prompt.state;
      if (!cur.enabled || cur.endpoints.join('\n') !== st.endpoints.join('\n')) return;
      if (editor) { bgDisc.retry = reason; return; }
      const next = { ...cur, tools: disc.decls, offline: disc.offline, toolModes: disc.toolModes };
      const toolsChanged = toolsSig(next) !== toolsSig(cur);
      const offChanged = canon(next.offline || []) !== canon(cur.offline || []);
      if (toolsChanged || offChanged) persistState(next);
      bgDisc.okAt = Date.now();
      const removed = (cur.tools || []).map(t => t.name).filter(n => !next.tools.some(t => t.name === n));
      const added = next.tools.map(t => t.name).filter(n => !(cur.tools || []).some(t => t.name === n));
      log('DISC', `controllo ${reason}: ${toolsChanged ? `elenco CAMBIATO${added.length ? ` +[${added.join(',')}]` : ''}${removed.length ? ` -[${removed.join(',')}]` : ''}` : 'elenco invariato'}${disc.offline.length ? ` · offline: ${disc.offline.map(shortHost).join(',')}` : ''}`, toolsChanged);
    } catch (e) {
      log('WARN', `controllo strumenti (${reason}) fallito: ${errTxt(e)}`, true);
    } finally {
      bgDisc.running = false;
      bgDisc.firstDone = true;
      paintTopButton();
    }
  }

  // Chat già aperta con function calling attivo ma elenco strumenti diverso da quello attuale -> va riscritto.
  function visitSyncWanted() {
    const st = prompt?.state;
    if (!st?.enabled || !bgDisc.firstDone || bgDisc.running) return false;
    if (!prompt.path.startsWith('/prompts/') || !document.querySelector(NATIVE_PILL)) return false;
    if (studioGenerating() || sendingBatches || [...activeCalls].some(s => s.running)) return false;
    const h = declHash(st);
    return declSync[prompt.path] !== h && prompt.autoSyncTried !== h;
  }

  // Avviso breve in basso: ogni guasto deve essere visibile, non solo scritto nel log.
  function toast(text, kind = 'warn', onTap = null) {
    try {
      document.getElementById('amcp-toast')?.remove();
      const t = el('div', 'amcp-toast', text);
      t.id = 'amcp-toast';
      t.setAttribute('data-kind', kind);
      const close = () => t.remove();
      t.addEventListener('click', () => { close(); onTap?.(); });
      document.body.append(t);
      setTimeout(close, 12_000);
    } catch {}
  }

  // Guardiano «il modello non è partito»: dopo un Run o un invio di risposte, se entro
  // RUN_WATCH_MS AI Studio non genera e non compare una nuova risposta, lo dice.
  const RUN_WATCH_MS = 12_000;
  let runWatch = null;
  const modelTurnCount = () => [...document.querySelectorAll(CHAT_TURN)].filter(t => !isUserTurn(t)).length;
  const studioErrorText = () => [...document.querySelectorAll('mat-snack-bar-container, .mat-mdc-snack-bar-container, [role="alert"]')]
    .map(x => x.textContent.replace(/\s+/g, ' ').trim()).filter(Boolean).join(' | ').slice(0, 200);
  function armRunWatch(source) {
    runWatch = { at: Date.now(), source, turns: modelTurnCount(), started: false };
    log('WATCH', `armato (${source}) turni modello=${runWatch.turns}`);
  }
  function watchdogTick() {
    try {
      if (runWatch) {
        const w = runWatch;
        if (studioGenerating() || modelTurnCount() > w.turns) {
          log('WATCH', `ok (${w.source}): partito dopo ${Date.now() - w.at}ms`);
          runWatch = null;
        } else if (Date.now() - w.at > RUN_WATCH_MS) {
          runWatch = null;
          const recent = pageErrors.filter(x => x.at >= w.at - 2_000).map(x => x.msg);
          const studioErr = studioErrorText();
          const why = studioErr || recent.at(-1) || (bridgeFault && bridgeFault.at >= w.at - 2_000 ? bridgeFault.msg : '') || 'nessun errore visibile';
          log('ERR', `modello NON partito (${w.source}) dopo ${RUN_WATCH_MS / 1000}s · motivo: ${why} · bridge=${pageState} · turns=[${describeTurns()}]`, true);
          toast(`Il modello non è partito dopo ${RUN_WATCH_MS / 1000} s. Motivo: ${why.slice(0, 140)}. Tocca per il log.`, 'err', openLogViewer);
        }
      }
      // Dialog di sincronizzazione rimasto aperto e nascosto: lo rendo visibile invece di lasciare la pagina bloccata.
      const hidden = document.querySelector('[data-mcp-sync-dialog]');
      if (!hidden) syncHiddenSince = 0;
      else if (!syncHiddenSince) syncHiddenSince = Date.now();
      else if (Date.now() - syncHiddenSince > 10_000) {
        hidden.removeAttribute('data-mcp-sync-dialog');
        if (editor?.dialog === hidden) editor.syncing = false;
        syncHiddenSince = 0;
        log('ERR', 'aggiornamento automatico strumenti bloccato da 10s: mostro il dialog', true);
        toast('Aggiornamento automatico degli strumenti non concluso: ti mostro la finestra, controlla e premi Save o chiudi.', 'warn');
      }
    } catch (e) { log('ERR', `watchdog: ${errTxt(e)}`, true); }
  }
  let syncHiddenSince = 0;

  // Quando AI Studio mostra l'errore della firma mancante, chiede al ponte di
  // scrivere nel log la forma della richiesta (vedi <diag>).
  let sigErrLast = '';
  function checkSigError() {
    const turns = document.querySelectorAll(CHAT_TURN);
    const spots = [turns[turns.length - 1], ...document.querySelectorAll('mat-snack-bar-container, .mat-mdc-snack-bar-container, [role="alert"]')];
    for (const el of spots) {
      const m = (el?.textContent || '').replace(/\s+/g, ' ').match(/missing a thought_signature.{0,400}?position \d+/i);
      if (!m) continue;
      const key = `${turns.length}|${m[0]}`;
      if (key === sigErrLast) return;
      sigErrLast = key;
      log('ERR', `firma mancante (${m[0].match(/`[^`]+`\s*,\s*position \d+/)?.[0] || '?'})`, true);
      document.dispatchEvent(new CustomEvent(DIAG_EV, { detail: m[0] }));
      return;
    }
  }

  function refresh() {
    try {
      refreshPrompt();
      checkSigError();
      for (const t of document.querySelectorAll(CHAT_TURN)) ensureTurnTime(t);
      if (editorReq && editorReq.owner !== prompt) editorReq = null;
      rememberSwitch();
      if (editor?.configuration && editor.dialog.querySelector(STUDIO_ERR)?.textContent.trim()) editor.configuration = null;
      if (editor && !editor.dialog.isConnected) {
        if (editor.configuration) {
          saveCfg(editor);
          if (editor.configuration.enabled && editor.configuration.tools?.length) markDeclSynced(editor.owner.path, editor.configuration);
        }
        editor = null;
      }
      if (!editor && bgDisc.retry) { const r = bgDisc.retry; bgDisc.retry = ''; void backgroundDiscover(r); }
      const dlg = nativeDialog();
      if (dlg && editor?.dialog !== dlg) {
        editor = setupEditor(dlg);
        if (editor && editorReq) void applyEditorReq(editor);
      } else if (!dlg) {
        if (prompt.sync && !editorReq && (document.querySelector(NATIVE_PILL) || (prompt.sync === 'restore' && document.querySelector('ms-prompt-box')))) {
          prompt.sync = null;
          editorReq = { owner: prompt, restore: true, startedAt: Date.now() };
          log('SYNC', 'queued auto-restore');
        } else if (!prompt.sync && !editorReq && visitSyncWanted()) {
          prompt.autoSyncTried = declHash(prompt.state);
          editorReq = { owner: prompt, restore: true, auto: 'chat con elenco vecchio', startedAt: Date.now() };
          log('SYNC', `queued visit-sync ${prompt.path.slice(-12)} (era ${declSync[prompt.path] || 'mai'} -> ${prompt.autoSyncTried})`);
        }
        openRequestedEditor();
      }
      if (prefs.autoSysPrompt && sysPreset.trim() && location.pathname === '/prompts/new_chat' && sysAppliedPath !== location.pathname && document.querySelector('ms-prompt-box')) {
        sysAppliedPath = location.pathname;
        void applySysInstructions(sysPreset, true);
      }
      refreshPill();
      refreshTopButton();
      if (!editor?.syncing) refreshCalls();
      scheduleImgScan();
    } catch (e) {
      log('ERR', `refresh: ${errTxt(e)}`, true);
    }
  }

  GM_registerMenuCommand('⚡ Pannello rapido MCP', openQuickPanel);
  GM_registerMenuCommand('📋 Copia log MCP', openLogViewer);
  GM_registerMenuCommand('⚡ Carica strumenti MCP ora', () => {
    if (!prompt?.state?.enabled) { window.alert('Attiva prima MCP dentro Function calling → Edit.'); return; }
    editorReq = { owner: prompt, restore: true, rediscover: true, startedAt: Date.now() };
    log('SYNC', 'manual restore triggered');
    openRequestedEditor();
  });
  GM_registerMenuCommand('Imposta Bearer token MCP', () => {
    const ep = window.prompt('URL completo dell’endpoint MCP:');
    if (!ep) return;
    try {
      const href = endpointUrl(ep);
      const tok = window.prompt('Bearer token (lascia vuoto per rimuovere):');
      if (tok !== null) GM_setValue(`mcp-token:${href}`, tok.trim());
    } catch (e) { window.alert(errTxt(e)); }
  });

  document.addEventListener('click', e => {
    const b = e.target?.closest?.('ms-run-button button');
    if (!b || !e.isTrusted || b.disabled || b.getAttribute('aria-disabled') === 'true' || studioGenerating()) return;
    armRunWatch('Run');
  }, true);
  document.addEventListener('keydown', e => {
    if (e.key !== 'Enter' || !(e.ctrlKey || e.metaKey) || e.isComposing || !e.target?.closest?.('ms-prompt-box') || studioGenerating()) return;
    armRunWatch('Ctrl+Enter');
  }, true);
  setInterval(watchdogTick, 1_000);

  window.addEventListener('error', e => log('WINERR', `${e.message} @${e.lineno}:${e.colno}`, true));
  window.addEventListener('unhandledrejection', e => log('REJ', errTxt(e.reason), true));

  document.addEventListener('submit', e => {
    const s = callForms.get(e.target);
    if (!activeCalls.has(s) || s.form !== e.target || s.batch.submitForm === s.form) return;
    e.preventDefault(); e.stopImmediatePropagation();
    if (e.isTrusted) stageManual(s);
  }, true);
  document.addEventListener('keydown', e => {
    if (e.key !== 'Enter' || e.isComposing) return;
    const s = callForms.get(e.target?.form);
    if (!activeCalls.has(s) || s.field !== e.target) return;
    e.preventDefault(); e.stopImmediatePropagation();
    if (e.isTrusted) stageManual(s);
  }, true);

  addStyles();
  void loadPageBridge();
  const relevant = `mat-dialog-container, ms-prompt-box-tools, ms-run-settings, ms-run-button, .toolbar-right, ${CALL_CARD}`;
  const mounted = `${relevant}, ${CHAT_TURN}, ms-text-chunk`;
  let refTimer;
  const scheduleRefresh = () => { if (!refTimer) refTimer = setTimeout(() => { refTimer = 0; refresh(); }, 50); };
  new MutationObserver(recs => {
    if (location.pathname !== prompt?.path || recs.some(({ target, addedNodes, removedNodes }) => (
      (target instanceof Element && !target.closest(`[${ACTION_ATTR}],.amcp-err,.amcp-imgs,.amcp-chat-imgs,.amcp-card-badge,#amcp-top-btn,#amcp-log-overlay,#amcp-quick-overlay,#amcp-lightbox`) && target.closest(relevant))
      || [...addedNodes, ...removedNodes].some(n => n instanceof Element && !n.matches(`[${ACTION_ATTR}],.amcp-err,.amcp-imgs,.amcp-chat-imgs,.amcp-card-badge,#amcp-top-btn,#amcp-log-overlay,#amcp-quick-overlay,#amcp-lightbox`) && (n.matches(mounted) || n.querySelector(mounted)))
    ))) scheduleRefresh();
  }).observe(document.body, { childList: true, subtree: true });
  setInterval(() => { if (!document.hidden && prompt?.state?.enabled) refresh(); }, 800);
  document.addEventListener('visibilitychange', () => { if (!document.hidden) void backgroundDiscover('ritorno alla pagina'); });
  refresh();
})();
